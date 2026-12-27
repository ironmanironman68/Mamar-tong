-- ============================================================================
-- Mamar Tong — security hardening (2026-12-28 audit)
-- Run once in Supabase Dashboard -> SQL Editor -> New query -> Run.
-- Idempotent. Additive: the website works before and after this runs.
--
-- What this adds:
--   1. admin_audit_log: every admin report decision and every is_admin
--      change is recorded; only admins can read it (admin_list_audit_log).
--   2. Rate limit on post reactions (was the only reaction type without).
--   3. Immutable-field guards: a post's author/created_at/id and a post
--      reaction's post/user/created_at cannot be rewritten by an UPDATE.
--   4. Reports must be internally consistent (reported user must be the
--      reported post's author when both are given).
--   5. Conversation-creation brake (private + group) against spam bots.
--   6. Storage upload guard: per-type size ceilings enforced server-side
--      (images/audio 10 MB, video 50 MB, profile media 10 MB), extension
--      must match the declared MIME type, max 30 uploads/minute/account.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Admin audit log
-- ----------------------------------------------------------------------------

create table if not exists public.admin_audit_log (
  id          uuid primary key default gen_random_uuid(),
  actor_id    uuid references public.profiles (id) on delete set null,
  action      text not null check (char_length(action) between 1 and 80),
  target_type text check (target_type is null
                          or char_length(target_type) between 1 and 40),
  target_id   text check (target_id is null
                          or char_length(target_id) <= 80),
  details     jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);

create index if not exists admin_audit_log_created_idx
  on public.admin_audit_log (created_at desc);

alter table public.admin_audit_log enable row level security;
-- No policies at all: nobody reads or writes this table through the API.
-- Writes happen inside SECURITY DEFINER functions; reads via the admin RPC.
revoke all on public.admin_audit_log from public, anon, authenticated;

create or replace function public.log_admin_action(
  action_name text,
  target_kind text default null,
  target_ref text default null,
  action_details jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.admin_audit_log
    (actor_id, action, target_type, target_id, details)
  values (auth.uid(), action_name, target_kind, target_ref,
          coalesce(action_details, '{}'::jsonb));
end;
$$;

revoke execute on function public.log_admin_action(text, text, text, jsonb)
  from public, anon, authenticated;

-- Record admin-flag changes (actor is null when done in the SQL editor,
-- which is exactly the trail the owner wants if it ever happens).
create or replace function public.audit_is_admin_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and new.is_admin then
    insert into public.admin_audit_log (actor_id, action, target_type, target_id, details)
    values (auth.uid(), 'admin_granted_on_create', 'profile', new.id::text,
            jsonb_build_object('username', new.username));
  elsif tg_op = 'UPDATE' and new.is_admin is distinct from old.is_admin then
    insert into public.admin_audit_log (actor_id, action, target_type, target_id, details)
    values (auth.uid(),
            case when new.is_admin then 'admin_granted' else 'admin_revoked' end,
            'profile', new.id::text,
            jsonb_build_object('username', new.username));
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_audit_is_admin on public.profiles;
create trigger profiles_audit_is_admin
  after insert or update of is_admin on public.profiles
  for each row execute function public.audit_is_admin_change();

revoke execute on function public.audit_is_admin_change()
  from public, anon, authenticated;

-- Admin report decisions now write an audit row (same behaviour otherwise).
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
  old_status text;
begin
  if not public.is_admin() then
    raise exception 'Admins only' using errcode = '42501';
  end if;
  if new_status not in ('open', 'resolved', 'dismissed') then
    raise exception 'Unknown report status';
  end if;

  select status into old_status from public.reports where id = report_id;

  update public.reports
     set status = new_status
   where id = report_id
  returning * into updated;

  if not found then
    raise exception 'That report no longer exists';
  end if;

  perform public.log_admin_action(
    'report_status_changed', 'report', report_id::text,
    jsonb_build_object('from', old_status, 'to', new_status));

  return jsonb_build_object('id', updated.id, 'status', updated.status);
end;
$$;

revoke execute on function public.admin_set_report_status(uuid, text)
  from public, anon;
grant execute on function public.admin_set_report_status(uuid, text)
  to authenticated;

create or replace function public.admin_list_audit_log()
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
  select coalesce(jsonb_agg(row_to_json(a) order by a.created_at desc), '[]'::jsonb)
    into result
  from (
    select log.id, log.action, log.target_type, log.target_id,
           log.details, log.created_at,
           actor.username as actor_username,
           actor.display_name as actor_display_name
    from public.admin_audit_log log
    left join public.profiles actor on actor.id = log.actor_id
    order by log.created_at desc
    limit 200
  ) a;
  return result;
end;
$$;

revoke execute on function public.admin_list_audit_log() from public, anon;
grant execute on function public.admin_list_audit_log() to authenticated;

-- ----------------------------------------------------------------------------
-- 2. Post-reaction rate limit (60/minute, like message/comment reactions)
-- ----------------------------------------------------------------------------

create or replace function public.enforce_post_reaction_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  recent_count integer;
begin
  select count(*) into recent_count
  from public.reactions
  where user_id = new.user_id
    and created_at > now() - interval '1 minute';
  if recent_count >= 60 then
    raise exception 'Slow down a little — too many reactions in one minute.';
  end if;
  return new;
end;
$$;

drop trigger if exists reactions_rate_limit on public.reactions;
create trigger reactions_rate_limit
  before insert on public.reactions
  for each row execute function public.enforce_post_reaction_rate_limit();

revoke execute on function public.enforce_post_reaction_rate_limit()
  from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Immutable-field guards on UPDATE
-- ----------------------------------------------------------------------------

create or replace function public.guard_post_immutable()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.id is distinct from old.id
     or new.author_id is distinct from old.author_id
     or new.created_at is distinct from old.created_at then
    raise exception 'A post''s author and creation time cannot be changed.';
  end if;
  return new;
end;
$$;

drop trigger if exists posts_guard_immutable on public.posts;
create trigger posts_guard_immutable
  before update on public.posts
  for each row execute function public.guard_post_immutable();

revoke execute on function public.guard_post_immutable()
  from public, anon, authenticated;

create or replace function public.guard_reaction_immutable()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.post_id is distinct from old.post_id
     or new.user_id is distinct from old.user_id
     or new.created_at is distinct from old.created_at then
    raise exception 'Only the reaction itself can be changed.';
  end if;
  return new;
end;
$$;

drop trigger if exists reactions_guard_immutable on public.reactions;
create trigger reactions_guard_immutable
  before update on public.reactions
  for each row execute function public.guard_reaction_immutable();

revoke execute on function public.guard_reaction_immutable()
  from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. Reports must be internally consistent
-- ----------------------------------------------------------------------------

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
          and (reported_user_id is null
               or reported_user_id = p.author_id)
      )
    )
  );

-- ----------------------------------------------------------------------------
-- 5. Conversation-creation brake: at most 20 new conversations/hour/account
--    (existing private chats are reused and never counted).
-- ----------------------------------------------------------------------------

create or replace function public.enforce_conversation_creation_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  recent_count integer;
begin
  if new.created_by is null then
    return new;
  end if;
  select count(*) into recent_count
  from public.conversations
  where created_by = new.created_by
    and created_at > now() - interval '1 hour';
  if recent_count >= 20 then
    raise exception 'Slow down a little — too many new chats in one hour.';
  end if;
  return new;
end;
$$;

drop trigger if exists conversations_creation_limit on public.conversations;
create trigger conversations_creation_limit
  before insert on public.conversations
  for each row execute function public.enforce_conversation_creation_limit();

revoke execute on function public.enforce_conversation_creation_limit()
  from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 6. Storage upload guard (server-side, on top of bucket limits + RLS):
--    per-type size ceilings, extension must match declared MIME type,
--    and an upload-rate brake. Metadata shape is defensive: if size or
--    mimetype are absent, bucket limits and RLS still apply.
-- ----------------------------------------------------------------------------

create or replace function public.validate_storage_upload()
returns trigger
language plpgsql
security definer
set search_path = public, storage
as $$
declare
  v_size bigint;
  v_mime text;
  v_ext text;
  v_limit bigint;
  recent_count integer;
begin
  if new.bucket_id not in ('post-media', 'chat-media', 'profile-media') then
    return new;
  end if;

  v_mime := lower(coalesce(new.metadata ->> 'mimetype', ''));
  begin
    v_size := (new.metadata ->> 'size')::bigint;
  exception when others then
    v_size := null;
  end;
  v_ext := lower(coalesce(
    (regexp_match(new.name, '\.([A-Za-z0-9]+)$'))[1], ''));

  -- Extension must agree with the declared type (no stored .html/.svg).
  if v_mime <> '' and v_ext <> '' then
    if not (
      (v_mime = 'image/jpeg' and v_ext in ('jpg', 'jpeg'))
      or (v_mime = 'image/png' and v_ext = 'png')
      or (v_mime = 'image/webp' and v_ext = 'webp')
      or (v_mime = 'image/gif' and v_ext = 'gif')
      or (v_mime = 'video/mp4' and v_ext = 'mp4')
      or (v_mime = 'video/webm' and v_ext = 'webm')
      or (v_mime = 'video/quicktime' and v_ext = 'mov')
      or (v_mime = 'audio/webm' and v_ext = 'webm')
      or (v_mime = 'audio/ogg' and v_ext = 'ogg')
      or (v_mime in ('audio/mp4', 'audio/x-m4a') and v_ext in ('m4a', 'mp4'))
      or (v_mime = 'audio/mpeg' and v_ext = 'mp3')
      or (v_mime in ('audio/wav', 'audio/x-wav') and v_ext = 'wav')
    ) then
      raise exception 'File extension does not match its type.';
    end if;
  end if;

  -- Per-type size ceilings (bucket ceiling alone would allow 50 MB images).
  if v_size is not null then
    v_limit := case
      when v_mime like 'video/%' then 52428800          -- 50 MB
      when new.bucket_id = 'profile-media' then 10485760 -- 10 MB
      else 10485760                                      -- 10 MB image/audio
    end;
    if v_size > v_limit then
      raise exception 'That file is too large for its type.';
    end if;
  end if;

  -- Upload-rate brake per account.
  if new.owner is not null then
    select count(*) into recent_count
    from storage.objects
    where owner = new.owner
      and created_at > now() - interval '1 minute';
    if recent_count >= 30 then
      raise exception 'Slow down a little — too many uploads in one minute.';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists storage_validate_upload on storage.objects;
create trigger storage_validate_upload
  before insert on storage.objects
  for each row execute function public.validate_storage_upload();

revoke execute on function public.validate_storage_upload()
  from public, anon, authenticated;
