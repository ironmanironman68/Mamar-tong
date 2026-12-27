-- Mamar Tong — comment replies + comment reactions.
-- Run once in Supabase → SQL Editor → Run. Idempotent and additive:
-- the previous frontend keeps working before and after this runs
-- (plain comments are unchanged; new columns/table are simply unused).
--
-- Replies are one level deep (Facebook-style): a reply's parent must be
-- a top-level comment on the same post. Replying to a reply attaches to
-- the top-level parent and records who was answered in reply_to_user_id
-- so they get notified. Comment reactions mirror post reactions.

-- ----------------------------------------------------------------------------
-- 1. Threaded replies on comments
-- ----------------------------------------------------------------------------

alter table public.comments
  add column if not exists parent_id uuid
    references public.comments (id) on delete cascade;
alter table public.comments
  add column if not exists reply_to_user_id uuid
    references public.profiles (id) on delete set null;

create index if not exists comments_parent_idx
  on public.comments (parent_id, created_at);

-- A reply must hang under a top-level comment on the same post, and the
-- person being answered must actually be in that thread. Immutable
-- fields cannot be changed by an edit.
create or replace function public.validate_comment_reply()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  parent_row public.comments%rowtype;
begin
  if tg_op = 'UPDATE' then
    if new.post_id is distinct from old.post_id
       or new.author_id is distinct from old.author_id
       or new.parent_id is distinct from old.parent_id
       or new.reply_to_user_id is distinct from old.reply_to_user_id
       or new.created_at is distinct from old.created_at then
      raise exception 'A comment can only have its text edited.';
    end if;
    return new;
  end if;

  if new.parent_id is null then
    if new.reply_to_user_id is not null then
      raise exception 'Only a reply can answer another commenter.';
    end if;
    return new;
  end if;

  select * into parent_row from public.comments where id = new.parent_id;
  if not found then
    raise exception 'That comment no longer exists.';
  end if;
  if parent_row.post_id <> new.post_id then
    raise exception 'A reply must belong to the same post as its parent.';
  end if;
  if parent_row.parent_id is not null then
    raise exception 'Replies attach to the top-level comment.';
  end if;
  if new.reply_to_user_id is not null
     and new.reply_to_user_id <> parent_row.author_id
     and not exists (
       select 1 from public.comments c
       where c.parent_id = new.parent_id
         and c.author_id = new.reply_to_user_id
     ) then
    raise exception 'You can only answer someone in this thread.';
  end if;
  return new;
end;
$$;

drop trigger if exists comments_validate_reply on public.comments;
create trigger comments_validate_reply
  before insert or update on public.comments
  for each row execute function public.validate_comment_reply();

revoke execute on function public.validate_comment_reply()
  from public, anon, authenticated;

-- Editing your own comment/reply (text only; the trigger above guards
-- everything else). Visibility still follows the post via comments_select.
drop policy if exists comments_update on public.comments;
create policy comments_update on public.comments
  for update to authenticated
  using (author_id = auth.uid())
  with check (
    author_id = auth.uid()
    and exists (select 1 from public.posts p where p.id = comments.post_id)
  );

grant update on public.comments to authenticated;

-- ----------------------------------------------------------------------------
-- 2. Comment reactions (same six as post reactions)
-- ----------------------------------------------------------------------------

create table if not exists public.comment_reactions (
  comment_id uuid not null references public.comments (id) on delete cascade,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  reaction   text not null
             check (reaction in ('like', 'love', 'haha', 'wow', 'sad', 'angry')),
  created_at timestamptz not null default now(),
  primary key (comment_id, user_id)
);

create index if not exists comment_reactions_user_idx
  on public.comment_reactions (user_id, created_at desc);

alter table public.comment_reactions enable row level security;

-- The EXISTS subquery runs under the comments policy, which in turn
-- follows the post's visibility — so reactions on a friends-only post's
-- comments stay friends-only too.
drop policy if exists comment_reactions_select on public.comment_reactions;
create policy comment_reactions_select on public.comment_reactions
  for select to authenticated
  using (exists (
    select 1 from public.comments c
    where c.id = comment_reactions.comment_id
  ));

drop policy if exists comment_reactions_insert on public.comment_reactions;
create policy comment_reactions_insert on public.comment_reactions
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and exists (
      select 1 from public.comments c
      where c.id = comment_reactions.comment_id
    )
  );

drop policy if exists comment_reactions_update on public.comment_reactions;
create policy comment_reactions_update on public.comment_reactions
  for update to authenticated
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and exists (
      select 1 from public.comments c
      where c.id = comment_reactions.comment_id
    )
  );

drop policy if exists comment_reactions_delete on public.comment_reactions;
create policy comment_reactions_delete on public.comment_reactions
  for delete to authenticated
  using (user_id = auth.uid());

revoke all on public.comment_reactions from public, anon, authenticated;
grant select, insert, update, delete
  on public.comment_reactions to authenticated;

drop trigger if exists comment_reactions_force_created_at
  on public.comment_reactions;
create trigger comment_reactions_force_created_at
  before insert on public.comment_reactions
  for each row execute function public.force_created_at();

create or replace function public.enforce_comment_reaction_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  recent_count integer;
begin
  select count(*) into recent_count
  from public.comment_reactions
  where user_id = new.user_id
    and created_at > now() - interval '1 minute';
  if recent_count >= 60 then
    raise exception 'Slow down a little — too many reactions in one minute.';
  end if;
  return new;
end;
$$;

drop trigger if exists comment_reactions_rate_limit
  on public.comment_reactions;
create trigger comment_reactions_rate_limit
  before insert on public.comment_reactions
  for each row execute function public.enforce_comment_reaction_rate_limit();

revoke execute on function public.enforce_comment_reaction_rate_limit()
  from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Notifications for replies + comment reactions
-- ----------------------------------------------------------------------------

alter table public.notifications
  add column if not exists comment_id uuid
    references public.comments (id) on delete cascade;

alter table public.notifications
  drop constraint if exists notifications_type_check;
alter table public.notifications
  add constraint notifications_type_check check (type in (
    'friend_request', 'friend_accepted',
    'comment', 'comment_reply', 'reaction', 'comment_reaction', 'message'
  ));

-- Top-level comment → post author (as before). Reply → the parent
-- comment's author and the person answered (reply_to_user_id), once
-- each, never yourself, deduped while an identical one is unread.
create or replace function public.notify_comment()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  post_author uuid;
  parent_author uuid;
  target uuid;
begin
  if new.parent_id is null then
    select author_id into post_author from public.posts where id = new.post_id;
    if post_author is not null and post_author <> new.author_id
       and not exists (
         select 1 from public.notifications n
         where n.user_id = post_author and n.actor_id = new.author_id
           and n.type = 'comment' and n.post_id = new.post_id
           and n.is_read = false
       ) then
      insert into public.notifications
        (user_id, actor_id, type, post_id, comment_id)
      values (post_author, new.author_id, 'comment', new.post_id, new.id);
    end if;
    return new;
  end if;

  select author_id into parent_author
  from public.comments where id = new.parent_id;

  foreach target in array array[parent_author, new.reply_to_user_id]
  loop
    if target is not null and target <> new.author_id
       and not exists (
         select 1 from public.notifications n
         where n.user_id = target and n.actor_id = new.author_id
           and n.type = 'comment_reply' and n.comment_id = new.parent_id
           and n.is_read = false
       ) then
      insert into public.notifications
        (user_id, actor_id, type, post_id, comment_id)
      values (target, new.author_id, 'comment_reply', new.post_id, new.id);
    end if;
  end loop;
  return new;
end;
$$;

-- Reacting to a comment notifies its author (insert only — switching
-- reaction does not re-notify), deduped while unread.
create or replace function public.notify_comment_reaction()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  comment_author uuid;
  target_post uuid;
begin
  select author_id, post_id into comment_author, target_post
  from public.comments where id = new.comment_id;
  if comment_author is not null and comment_author <> new.user_id
     and not exists (
       select 1 from public.notifications n
       where n.user_id = comment_author and n.actor_id = new.user_id
         and n.type = 'comment_reaction' and n.comment_id = new.comment_id
         and n.is_read = false
     ) then
    insert into public.notifications
      (user_id, actor_id, type, post_id, comment_id)
    values (comment_author, new.user_id, 'comment_reaction',
            target_post, new.comment_id);
  end if;
  return new;
end;
$$;

drop trigger if exists comment_reactions_notify on public.comment_reactions;
create trigger comment_reactions_notify
  after insert on public.comment_reactions
  for each row execute function public.notify_comment_reaction();

revoke execute on function public.notify_comment_reaction()
  from public, anon, authenticated;

-- Realtime for live comment threads (RLS still applies).
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table public.comments;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.comment_reactions;
    exception when duplicate_object then null;
    end;
  end if;
end;
$$;
