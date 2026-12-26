-- ============================================================================
-- Mamar Tong — media upgrade (photo/video posts, media + voice messages)
-- ============================================================================
-- Run once in the Supabase SQL Editor. Idempotent: safe to re-run.
-- The same upgrade is folded into supabase/schema.sql for fresh installs.
--
-- Design:
--   * One photo OR video per post; one photo, video, or voice/audio clip
--     per message (v1). Text/caption is optional when media is attached.
--   * Files live in two PRIVATE Supabase Storage buckets. The website
--     only ever shows them through short-lived signed URLs (1 hour).
--   * post-media path:  <author_id>/<random>.<ext>
--     chat-media path:  <conversation_id>/<sender_id>/<random>.<ext>
--   * Storage RLS:
--       - upload only into your own folder (chat: only into a chat you
--         are a member of);
--       - post media readable only when the post itself is readable
--         (everyone post, own post, or friends-only post of a friend),
--         so friends-only photos stay friends-only;
--       - chat media readable only by members who may read that message
--         (the joined_at history rule applies to media too);
--       - delete only your own uploads.
--   * Bucket limits are the hard ceiling (Supabase free storage is 1 GB
--     total, so they matter): images are also capped at 10 MB by the
--     website and shrunk before upload; videos at 50 MB.
--   * Triggers stop a post/message row from pointing at someone else's
--     uploaded file.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Columns
-- ----------------------------------------------------------------------------

alter table public.posts
  add column if not exists media_path text,
  add column if not exists media_type text;

alter table public.messages
  add column if not exists media_path text,
  add column if not exists media_type text,
  add column if not exists media_duration_seconds numeric;

-- Messages could not be empty before; media-only messages need a default.
alter table public.messages
  alter column content set default '';

-- ----------------------------------------------------------------------------
-- 2. Constraints (drop the old unnamed content checks, add named ones)
-- ----------------------------------------------------------------------------

do $$
declare
  con record;
begin
  -- Old posts check: content non-empty OR a share. Replaced below with a
  -- version that also allows a photo/video post with no caption.
  for con in
    select conname
    from pg_constraint
    where conrelid = 'public.posts'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%shared_post_id%'
      and pg_get_constraintdef(oid) ilike '%content%'
      and conname <> 'posts_content_or_media_check'
  loop
    execute format('alter table public.posts drop constraint %I', con.conname);
  end loop;

  -- Old messages check: content length between 1 and 4000. Replaced below
  -- with a version that allows empty text when media is attached.
  for con in
    select conname
    from pg_constraint
    where conrelid = 'public.messages'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%content%'
      and pg_get_constraintdef(oid) ilike '%4000%'
      and conname <> 'messages_content_or_media_check'
  loop
    execute format('alter table public.messages drop constraint %I', con.conname);
  end loop;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'posts_media_type_check'
      and conrelid = 'public.posts'::regclass
  ) then
    alter table public.posts
      add constraint posts_media_type_check
      check (media_type is null or media_type in ('image', 'video'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'posts_media_pair_check'
      and conrelid = 'public.posts'::regclass
  ) then
    alter table public.posts
      add constraint posts_media_pair_check
      check ((media_path is null) = (media_type is null));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'posts_media_path_check'
      and conrelid = 'public.posts'::regclass
  ) then
    alter table public.posts
      add constraint posts_media_path_check
      check (
        media_path is null
        or (char_length(media_path) between 10 and 300
            and media_path !~ '\.\.'
            and media_path ~ '^[0-9a-fA-F-]{36}/[A-Za-z0-9._-]+$')
      );
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'posts_content_or_media_check'
      and conrelid = 'public.posts'::regclass
  ) then
    alter table public.posts
      add constraint posts_content_or_media_check
      check (
        char_length(trim(content)) > 0
        or shared_post_id is not null
        or media_path is not null
      );
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'messages_media_type_check'
      and conrelid = 'public.messages'::regclass
  ) then
    alter table public.messages
      add constraint messages_media_type_check
      check (media_type is null or media_type in ('image', 'video', 'audio'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'messages_media_pair_check'
      and conrelid = 'public.messages'::regclass
  ) then
    alter table public.messages
      add constraint messages_media_pair_check
      check ((media_path is null) = (media_type is null));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'messages_media_path_check'
      and conrelid = 'public.messages'::regclass
  ) then
    alter table public.messages
      add constraint messages_media_path_check
      check (
        media_path is null
        or (char_length(media_path) between 10 and 300
            and media_path !~ '\.\.'
            and media_path ~
              '^[0-9a-fA-F-]{36}/[0-9a-fA-F-]{36}/[A-Za-z0-9._-]+$')
      );
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'messages_media_duration_check'
      and conrelid = 'public.messages'::regclass
  ) then
    alter table public.messages
      add constraint messages_media_duration_check
      check (
        media_duration_seconds is null
        or (media_type = 'audio'
            and media_duration_seconds > 0
            and media_duration_seconds <= 600)
      );
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'messages_content_or_media_check'
      and conrelid = 'public.messages'::regclass
  ) then
    alter table public.messages
      add constraint messages_content_or_media_check
      check (
        char_length(content) <= 4000
        and (char_length(trim(content)) > 0 or media_path is not null)
      );
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 3. A row may only point at its author's / sender's own upload folder.
-- ----------------------------------------------------------------------------

create or replace function public.validate_post_media()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.media_path is not null
     and split_part(new.media_path, '/', 1) <> new.author_id::text then
    raise exception 'Post media must be uploaded to your own folder';
  end if;
  return new;
end;
$$;

drop trigger if exists posts_validate_media on public.posts;
create trigger posts_validate_media
  before insert or update of media_path, author_id
  on public.posts
  for each row execute function public.validate_post_media();

create or replace function public.validate_message_media()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.media_path is not null and (
    split_part(new.media_path, '/', 1) <> new.conversation_id::text
    or split_part(new.media_path, '/', 2) <> new.sender_id::text
  ) then
    raise exception 'Chat media must be uploaded to this chat, in your own folder';
  end if;
  return new;
end;
$$;

drop trigger if exists messages_validate_media on public.messages;
create trigger messages_validate_media
  before insert or update of media_path, conversation_id, sender_id
  on public.messages
  for each row execute function public.validate_message_media();

revoke execute on function public.validate_post_media()
  from public, anon, authenticated;
revoke execute on function public.validate_message_media()
  from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. Private storage buckets with size + type ceilings.
--    52428800 bytes = 50 MB (video ceiling; the website caps images at
--    10 MB and voice notes are far smaller).
-- ----------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'post-media', 'post-media', false, 52428800,
  array[
    'image/jpeg', 'image/png', 'image/webp', 'image/gif',
    'video/mp4', 'video/webm', 'video/quicktime'
  ]
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'chat-media', 'chat-media', false, 52428800,
  array[
    'image/jpeg', 'image/png', 'image/webp', 'image/gif',
    'video/mp4', 'video/webm', 'video/quicktime',
    'audio/webm', 'audio/ogg', 'audio/mp4', 'audio/x-m4a',
    'audio/mpeg', 'audio/wav', 'audio/x-wav'
  ]
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- ----------------------------------------------------------------------------
-- 5. Storage RLS policies (storage.objects already has RLS enabled).
-- ----------------------------------------------------------------------------

-- Post media: upload into your own folder only.
drop policy if exists post_media_insert on storage.objects;
create policy post_media_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'post-media'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- Post media: readable exactly when a post using it is readable (the
-- EXISTS runs under the posts policy, so friends-only stays friends-only),
-- or by the uploader themselves (e.g. before the post row exists).
drop policy if exists post_media_select on storage.objects;
create policy post_media_select on storage.objects
  for select to authenticated
  using (
    bucket_id = 'post-media'
    and (
      (storage.foldername(name))[1] = auth.uid()::text
      or exists (
        select 1 from public.posts p
        where p.media_path = storage.objects.name
      )
    )
  );

-- Post media: delete only your own uploads.
drop policy if exists post_media_delete on storage.objects;
create policy post_media_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'post-media'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- Chat media: upload only into a conversation you belong to, in your
-- own sub-folder. The uuid-shape guard keeps the cast safe on odd paths.
drop policy if exists chat_media_insert on storage.objects;
create policy chat_media_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'chat-media'
    and name ~ '^[0-9a-fA-F-]{36}/[0-9a-fA-F-]{36}/[A-Za-z0-9._-]+$'
    and (storage.foldername(name))[2] = auth.uid()::text
    and public.is_conversation_member(
          ((storage.foldername(name))[1])::uuid)
  );

-- Chat media: readable by members who may read the message that uses it
-- (joined_at history rule included), or by the uploader themselves.
drop policy if exists chat_media_select on storage.objects;
create policy chat_media_select on storage.objects
  for select to authenticated
  using (
    bucket_id = 'chat-media'
    and (
      (storage.foldername(name))[2] = auth.uid()::text
      or exists (
        select 1 from public.messages m
        where m.media_path = storage.objects.name
          and public.can_read_message(m.conversation_id, m.created_at)
      )
    )
  );

-- Chat media: delete only your own uploads.
drop policy if exists chat_media_delete on storage.objects;
create policy chat_media_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'chat-media'
    and (storage.foldername(name))[2] = auth.uid()::text
  );
