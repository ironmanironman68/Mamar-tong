-- ============================================================================
-- Mamar Tong — profile pictures + cover photos
-- ============================================================================
-- Run once in the Supabase SQL Editor. Idempotent: safe to re-run.
-- The same upgrade is folded into supabase/schema.sql for fresh installs.
--
-- Design:
--   * profiles.avatar_path / cover_path point at files in the PRIVATE
--     'profile-media' bucket:  <user_id>/avatar-<random>.jpg
--                               <user_id>/cover-<random>.jpg
--     Shown only through short-lived signed URLs (1 hour), like post/chat
--     media. The website crops/resizes before upload (avatar 512x512,
--     cover 1600x900 JPEG), so files stay small.
--   * profiles.avatar_preset stores a built-in boy/girl character avatar
--     id (drawn by the website as inline SVG; no file needed).
--   * Priority on the website: uploaded photo > preset character >
--     initials on avatar_color. Cover photo falls back to cover_color.
--   * Storage RLS: upload/delete only in your own folder; any signed-in
--     member may read (profile pictures/covers are public within the
--     site). A trigger stops a profile pointing at someone else's upload.
--   * Column grants are extended so members can update the new fields
--     (is_admin stays blocked, as before).
--   * Admin RPCs are refreshed to include avatar_path/avatar_preset so
--     the dashboard shows real profile pictures.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Columns
-- ----------------------------------------------------------------------------

alter table public.profiles
  add column if not exists avatar_path text,
  add column if not exists cover_path text,
  add column if not exists avatar_preset text;

-- ----------------------------------------------------------------------------
-- 2. Constraints
-- ----------------------------------------------------------------------------

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'profiles_avatar_preset_check'
      and conrelid = 'public.profiles'::regclass
  ) then
    alter table public.profiles
      add constraint profiles_avatar_preset_check
      check (avatar_preset is null or avatar_preset in (
        'boy-1', 'boy-2', 'boy-3', 'boy-4', 'boy-5', 'boy-6',
        'girl-1', 'girl-2', 'girl-3', 'girl-4', 'girl-5', 'girl-6'
      ));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'profiles_avatar_path_check'
      and conrelid = 'public.profiles'::regclass
  ) then
    alter table public.profiles
      add constraint profiles_avatar_path_check
      check (
        avatar_path is null
        or (char_length(avatar_path) between 10 and 300
            and avatar_path !~ '\.\.'
            and avatar_path ~ '^[0-9a-fA-F-]{36}/[A-Za-z0-9._-]+$')
      );
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'profiles_cover_path_check'
      and conrelid = 'public.profiles'::regclass
  ) then
    alter table public.profiles
      add constraint profiles_cover_path_check
      check (
        cover_path is null
        or (char_length(cover_path) between 10 and 300
            and cover_path !~ '\.\.'
            and cover_path ~ '^[0-9a-fA-F-]{36}/[A-Za-z0-9._-]+$')
      );
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 3. A profile may only point at its owner's own upload folder.
-- ----------------------------------------------------------------------------

create or replace function public.validate_profile_media()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.avatar_path is not null
     and split_part(new.avatar_path, '/', 1) <> new.id::text then
    raise exception 'Profile picture must be uploaded to your own folder';
  end if;
  if new.cover_path is not null
     and split_part(new.cover_path, '/', 1) <> new.id::text then
    raise exception 'Cover photo must be uploaded to your own folder';
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_validate_media on public.profiles;
create trigger profiles_validate_media
  before insert or update of avatar_path, cover_path, id
  on public.profiles
  for each row execute function public.validate_profile_media();

revoke execute on function public.validate_profile_media()
  from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. Column grants: members may write the new profile fields.
--    (is_admin / created_at / id-on-update stay blocked.)
-- ----------------------------------------------------------------------------

grant insert (avatar_path, cover_path, avatar_preset)
  on public.profiles to authenticated;
grant update (avatar_path, cover_path, avatar_preset)
  on public.profiles to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Private storage bucket (10485760 bytes = 10 MB ceiling; the website
--    crops/resizes to small JPEGs, so real files are far below this).
-- ----------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'profile-media', 'profile-media', false, 10485760,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- ----------------------------------------------------------------------------
-- 6. Storage RLS policies (storage.objects already has RLS enabled).
-- ----------------------------------------------------------------------------

-- Upload only into your own folder.
drop policy if exists profile_media_insert on storage.objects;
create policy profile_media_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'profile-media'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- Profile pictures and covers are visible to every signed-in member.
drop policy if exists profile_media_select on storage.objects;
create policy profile_media_select on storage.objects
  for select to authenticated
  using (bucket_id = 'profile-media');

-- Delete only your own uploads.
drop policy if exists profile_media_delete on storage.objects;
create policy profile_media_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'profile-media'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- ----------------------------------------------------------------------------
-- 7. Admin RPCs refreshed with avatar_path / avatar_preset
--    (same functions as the admin migration, plus the new fields).
-- ----------------------------------------------------------------------------

create or replace function public.admin_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  today_start timestamptz :=
    date_trunc('day', now() at time zone 'Asia/Dhaka') at time zone 'Asia/Dhaka';
  result jsonb;
begin
  if not public.is_admin() then
    raise exception 'Admins only' using errcode = '42501';
  end if;

  select jsonb_build_object(
    'total_users',        (select count(*) from public.profiles),
    'users_today',        (select count(*) from public.profiles
                            where created_at >= today_start),
    'users_last_7_days',  (select count(*) from public.profiles
                            where created_at >= today_start - interval '6 days'),
    'signups_by_day',     coalesce((
      select jsonb_agg(
               jsonb_build_object('date', d.day::date,
                                  'count', coalesce(c.n, 0))
               order by d.day)
      from generate_series(
             (now() at time zone 'Asia/Dhaka')::date - 13,
             (now() at time zone 'Asia/Dhaka')::date,
             interval '1 day') as d(day)
      left join (
        select (created_at at time zone 'Asia/Dhaka')::date as day,
               count(*) as n
        from public.profiles
        group by 1
      ) c on c.day = d.day::date
    ), '[]'::jsonb),
    'total_posts',        (select count(*) from public.posts),
    'posts_today',        (select count(*) from public.posts
                            where created_at >= today_start),
    'total_messages',     (select count(*) from public.messages),
    'messages_today',     (select count(*) from public.messages
                            where created_at >= today_start),
    'total_comments',     (select count(*) from public.comments),
    'total_reactions',    (select count(*) from public.reactions),
    'conversations_private', (select count(*) from public.conversations
                               where not is_group),
    'conversations_group',   (select count(*) from public.conversations
                               where is_group),
    'friendships_accepted',  (select count(*) from public.friendships
                               where status = 'accepted'),
    'friendships_pending',   (select count(*) from public.friendships
                               where status = 'pending'),
    'reports_open',       (select count(*) from public.reports
                            where status = 'open'),
    'reports_total',      (select count(*) from public.reports),
    'recent_accounts',    coalesce((
      select jsonb_agg(row_to_json(a) order by a.created_at desc)
      from (
        select username, display_name, avatar_color, avatar_path, avatar_preset, is_admin, created_at
        from public.profiles
        order by created_at desc
        limit 10
      ) a
    ), '[]'::jsonb),
    'recent_posts',       coalesce((
      select jsonb_agg(row_to_json(rp) order by rp.created_at desc)
      from (
        select p.id,
               left(p.content, 160) as snippet,
               p.visibility,
               p.created_at,
               author.username as author_username,
               author.display_name as author_display_name,
               author.avatar_color as author_avatar_color,
               author.avatar_path as author_avatar_path,
               author.avatar_preset as author_avatar_preset
        from public.posts p
        join public.profiles author on author.id = p.author_id
        order by p.created_at desc
        limit 10
      ) rp
    ), '[]'::jsonb),
    'top_posters',        coalesce((
      select jsonb_agg(row_to_json(tp) order by tp.post_count desc, tp.username)
      from (
        select author.username,
               author.display_name,
               author.avatar_color,
               author.avatar_path,
               author.avatar_preset,
               count(*) as post_count
        from public.posts p
        join public.profiles author on author.id = p.author_id
        group by author.username, author.display_name, author.avatar_color,
                 author.avatar_path, author.avatar_preset
        order by count(*) desc, author.username
        limit 5
      ) tp
    ), '[]'::jsonb)
  ) into result;

  return result;
end;
$$;

create or replace function public.admin_list_users()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  result jsonb;
begin
  if not public.is_admin() then
    raise exception 'Admins only' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(row_to_json(u) order by u.created_at desc), '[]'::jsonb)
    into result
  from (
    select p.username,
           p.display_name,
           p.avatar_color,
           p.avatar_path,
           p.avatar_preset,
           p.is_admin,
           p.created_at,
           (select count(*) from public.posts po
             where po.author_id = p.id) as post_count,
           (select count(*) from public.messages m
             where m.sender_id = p.id) as message_count,
           (select count(*) from public.friendships f
             where f.status = 'accepted'
               and (f.requester_id = p.id or f.addressee_id = p.id)
           ) as friend_count
    from public.profiles p
    order by p.created_at desc
    limit 200
  ) u;

  return result;
end;
$$;

create or replace function public.admin_list_reports(
  status_filter text default 'open'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  result jsonb;
begin
  if not public.is_admin() then
    raise exception 'Admins only' using errcode = '42501';
  end if;
  if status_filter is not null
     and status_filter not in ('open', 'resolved', 'dismissed', 'all') then
    raise exception 'Unknown report status filter';
  end if;

  select coalesce(jsonb_agg(row_to_json(r) order by r.created_at desc), '[]'::jsonb)
    into result
  from (
    select rep.id,
           rep.reason,
           rep.status,
           rep.created_at,
           rep.reported_post_id,
           reporter.username as reporter_username,
           reporter.display_name as reporter_display_name,
           reporter.avatar_color as reporter_avatar_color,
           reporter.avatar_path as reporter_avatar_path,
           reporter.avatar_preset as reporter_avatar_preset,
           target.username as reported_username,
           target.display_name as reported_display_name,
           target.avatar_color as reported_avatar_color,
           left(post.content, 240) as post_snippet,
           post_author.username as post_author_username,
           post_author.display_name as post_author_display_name
    from public.reports rep
    join public.profiles reporter on reporter.id = rep.reporter_id
    left join public.profiles target on target.id = rep.reported_user_id
    left join public.posts post on post.id = rep.reported_post_id
    left join public.profiles post_author on post_author.id = post.author_id
    where status_filter is null
       or status_filter = 'all'
       or rep.status = status_filter
    order by rep.created_at desc
    limit 100
  ) r;

  return result;
end;
$$;
