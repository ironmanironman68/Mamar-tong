-- Mamar Tong migration: admin dashboard + reports
-- Run once in Supabase Dashboard -> SQL Editor -> New query -> Run.
-- Safe to re-run (idempotent). The website works before this is run too:
-- the Admin menu simply stays hidden (profiles have no is_admin column yet)
-- and the Report button shows a friendly "not set up yet" message.
--
-- Security model (enforced in the database, not just hidden in the UI):
--   * profiles.is_admin can only be changed from the SQL editor or with
--     the service-role key. Column grants stop signed-in users writing it,
--     and a trigger blocks it even if grants are ever loosened.
--   * Admin statistics are only returned by the admin_* RPC functions
--     below, and every one of them checks public.is_admin() first.
--     A normal user calling them directly gets "Admins only".
--   * Reports: members can file a report and read only their own.
--     Reading/moderating all reports goes through the admin RPCs.
--   * No RPC returns email addresses or passwords. Ever.
--
-- This migration does NOT make anyone an admin. After running it, make
-- the owner an admin with the commented UPDATE at the bottom of this file.

-- ----------------------------------------------------------------------------
-- 1. Admin flag on profiles
-- ----------------------------------------------------------------------------

alter table public.profiles
  add column if not exists is_admin boolean not null default false;

-- Column-level grants: signed-in members may write only the profile fields
-- the website edits. is_admin (and created_at / id on update) are not in
-- the list, so the API cannot set them even on your own profile row.
revoke insert, update on public.profiles from authenticated;
grant insert (id, username, display_name, bio, hometown, avatar_color, cover_color)
  on public.profiles to authenticated;
grant update (username, display_name, bio, hometown, avatar_color, cover_color)
  on public.profiles to authenticated;

-- Belt and braces: even if table grants are ever widened again, only the
-- SQL editor (postgres), Supabase internals, or the service-role key may
-- create an admin profile or flip the flag. Signed-in users (auth.role()
-- = 'authenticated') and anon are always blocked.
-- NOTE: deliberately NOT security definer. As definer, current_user would
-- always be the function owner (postgres) and the guard would always pass.
-- As invoker, current_user is the real caller: 'authenticated'/'anon' via
-- the API, 'postgres' in the SQL editor, 'service_role' with the secret key.
create or replace function public.protect_is_admin()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  privileged boolean :=
    current_user in ('postgres', 'service_role', 'supabase_admin')
    or session_user in ('postgres', 'supabase_admin')
    or coalesce(auth.role(), '') = 'service_role';
begin
  if privileged then
    return new;
  end if;
  if tg_op = 'INSERT' and new.is_admin then
    raise exception 'Only the site owner can create an admin account'
      using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and new.is_admin is distinct from old.is_admin then
    raise exception 'Only the site owner can change admin access'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_protect_is_admin on public.profiles;
create trigger profiles_protect_is_admin
  before insert or update on public.profiles
  for each row execute function public.protect_is_admin();

revoke execute on function public.protect_is_admin() from public, anon, authenticated;

-- Is the currently signed-in user an admin? Security definer so it can be
-- used inside the admin RPCs; it only ever answers about auth.uid().
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select p.is_admin from public.profiles p where p.id = auth.uid()),
    false
  );
$$;

revoke execute on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- ----------------------------------------------------------------------------
-- 2. Reports
-- ----------------------------------------------------------------------------

create table if not exists public.reports (
  id               uuid primary key default gen_random_uuid(),
  reporter_id      uuid not null references public.profiles (id) on delete cascade,
  reported_post_id uuid references public.posts (id) on delete cascade,
  reported_user_id uuid references public.profiles (id) on delete cascade,
  reason           text not null
                   check (char_length(trim(reason)) between 1 and 1000),
  status           text not null default 'open'
                   check (status in ('open', 'resolved', 'dismissed')),
  created_at       timestamptz not null default now(),
  check (reported_post_id is not null or reported_user_id is not null),
  check (reported_user_id is null or reported_user_id <> reporter_id)
);

create index if not exists reports_status_created_idx
  on public.reports (status, created_at desc);
create index if not exists reports_reporter_idx
  on public.reports (reporter_id, created_at desc);

-- One open report per person per target, so the queue cannot be flooded
-- with duplicates of the same complaint.
create unique index if not exists reports_unique_open_post
  on public.reports (reporter_id, reported_post_id)
  where status = 'open' and reported_post_id is not null;
create unique index if not exists reports_unique_open_user
  on public.reports (reporter_id, reported_user_id)
  where status = 'open' and reported_user_id is not null;

-- Server-set timestamp + a gentle rate limit, like posts/messages.
drop trigger if exists reports_force_created_at on public.reports;
create trigger reports_force_created_at
  before insert on public.reports
  for each row execute function public.force_created_at();

create or replace function public.enforce_report_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  recent_count integer;
begin
  select count(*) into recent_count from public.reports
   where reporter_id = new.reporter_id
     and created_at > now() - interval '1 minute';
  if recent_count >= 10 then
    raise exception 'Slow down a little — too many reports in one minute. Try again shortly.';
  end if;
  return new;
end;
$$;

drop trigger if exists reports_rate_limit on public.reports;
create trigger reports_rate_limit
  before insert on public.reports
  for each row execute function public.enforce_report_rate_limit();

revoke execute on function public.enforce_report_rate_limit()
  from public, anon, authenticated;

alter table public.reports enable row level security;

-- Members file reports as themselves, about someone else, and only about
-- posts they are actually allowed to see (the EXISTS runs under the posts
-- policy). They can read back only their own reports. There is no direct
-- UPDATE/DELETE policy: moderating goes through the admin RPCs below.
drop policy if exists reports_insert on public.reports;
create policy reports_insert on public.reports
  for insert to authenticated
  with check (
    reporter_id = auth.uid()
    and status = 'open'
    and (reported_user_id is null or reported_user_id <> auth.uid())
    and (
      reported_post_id is null
      or exists (
        select 1 from public.posts p
        where p.id = reported_post_id and p.author_id <> auth.uid()
      )
    )
  );

drop policy if exists reports_select on public.reports;
create policy reports_select on public.reports
  for select to authenticated
  using (reporter_id = auth.uid());

revoke all on public.reports from public, anon, authenticated;
grant select, insert on public.reports to authenticated;

-- ----------------------------------------------------------------------------
-- 3. Admin RPCs. Every one checks is_admin() before returning anything.
--    Day boundaries use Asia/Dhaka (the owner's timezone).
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
        select username, display_name, avatar_color, is_admin, created_at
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
               author.avatar_color as author_avatar_color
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
               count(*) as post_count
        from public.posts p
        join public.profiles author on author.id = p.author_id
        group by author.username, author.display_name, author.avatar_color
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

create or replace function public.admin_set_report_status(
  report_id uuid,
  new_status text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  updated public.reports%rowtype;
begin
  if not public.is_admin() then
    raise exception 'Admins only' using errcode = '42501';
  end if;
  if new_status not in ('open', 'resolved', 'dismissed') then
    raise exception 'Unknown report status';
  end if;

  update public.reports
     set status = new_status
   where id = report_id
  returning * into updated;

  if not found then
    raise exception 'That report no longer exists';
  end if;

  return jsonb_build_object('id', updated.id, 'status', updated.status);
end;
$$;

revoke execute on function public.admin_overview() from public, anon;
revoke execute on function public.admin_list_users() from public, anon;
revoke execute on function public.admin_list_reports(text) from public, anon;
revoke execute on function public.admin_set_report_status(uuid, text)
  from public, anon;

grant execute on function public.admin_overview() to authenticated;
grant execute on function public.admin_list_users() to authenticated;
grant execute on function public.admin_list_reports(text) to authenticated;
grant execute on function public.admin_set_report_status(uuid, text)
  to authenticated;

-- ----------------------------------------------------------------------------
-- 4. Make the owner an admin (run separately, once, after this migration).
--    Replace 'your_username' with the owner's @username, remove the leading
--    dashes, and run it in the SQL Editor. Nobody is made admin by the
--    migration above, and members cannot promote themselves from the site.
--
-- update public.profiles set is_admin = true where username = 'your_username';
-- ----------------------------------------------------------------------------
