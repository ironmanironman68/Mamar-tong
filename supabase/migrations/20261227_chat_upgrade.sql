-- Mamar Tong migration: chat upgrade
-- Run once in Supabase Dashboard -> SQL Editor -> New query -> Run.
-- Safe to re-run (idempotent). The website degrades gracefully before this
-- is run: ordinary chat keeps working, while message reactions, quoted
-- replies, nicknames, themes, renaming and removing group members show a
-- friendly "not set up yet" message.
--
-- Permission choices (enforced here, not only in the website):
--   * Message reactions: conversation members only, and only on messages
--     they are allowed to read (joined_at history rule included).
--   * Quoted replies must point to a readable message in the same chat.
--   * Any conversation member may change the chat theme, rename a group,
--     and set any member's nickname in that conversation (Messenger-style).
--   * Only the group creator may remove another member. Anyone may leave
--     through the existing leave_conversation() function.

-- ----------------------------------------------------------------------------
-- 1. Columns: chat theme, member nickname, quoted reply
-- ----------------------------------------------------------------------------

alter table public.conversations
  add column if not exists theme text not null default 'default';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'conversations_theme_check'
      and conrelid = 'public.conversations'::regclass
  ) then
    alter table public.conversations
      add constraint conversations_theme_check
      check (theme in (
        'default', 'love', 'friends', 'ocean', 'purple', 'dark', 'sunset'
      ));
  end if;
end;
$$;

alter table public.conversation_members
  add column if not exists nickname text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'conversation_members_nickname_check'
      and conrelid = 'public.conversation_members'::regclass
  ) then
    alter table public.conversation_members
      add constraint conversation_members_nickname_check
      check (nickname is null or char_length(trim(nickname)) between 1 and 40);
  end if;
end;
$$;

alter table public.messages
  add column if not exists reply_to_id uuid
    references public.messages (id) on delete set null;

create index if not exists messages_reply_to_idx
  on public.messages (reply_to_id);

-- A quoted reply must stay inside its own conversation, and the sender must
-- have been a member when the quoted message was sent. This stops someone
-- quoting a message from another chat or from before they joined a group.
create or replace function public.validate_message_reply()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  original public.messages%rowtype;
begin
  if new.reply_to_id is null then
    return new;
  end if;

  select * into original
  from public.messages
  where id = new.reply_to_id;

  if not found then
    raise exception 'The message you are replying to no longer exists';
  end if;
  if original.conversation_id <> new.conversation_id then
    raise exception 'You can only reply to a message in the same chat';
  end if;
  if not exists (
    select 1
    from public.conversation_members m
    where m.conversation_id = new.conversation_id
      and m.user_id = new.sender_id
      and m.joined_at <= original.created_at
  ) then
    raise exception 'You cannot reply to a message from before you joined';
  end if;
  return new;
end;
$$;

drop trigger if exists messages_validate_reply on public.messages;
create trigger messages_validate_reply
  before insert or update of reply_to_id, conversation_id
  on public.messages
  for each row execute function public.validate_message_reply();

revoke execute on function public.validate_message_reply()
  from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. Message reactions
-- ----------------------------------------------------------------------------

create table if not exists public.message_reactions (
  message_id uuid not null references public.messages (id) on delete cascade,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  reaction   text not null check (reaction in ('❤️', '😆', '😮', '😢', '😡', '👍')),
  created_at timestamptz not null default now(),
  primary key (message_id, user_id)
);

create index if not exists message_reactions_user_idx
  on public.message_reactions (user_id, created_at desc);

alter table public.message_reactions enable row level security;

-- The EXISTS subquery is also subject to the messages policy. The explicit
-- can_read_message() check makes the joined-at history rule obvious and
-- protects the policy if the messages policy changes later.
drop policy if exists message_reactions_select on public.message_reactions;
create policy message_reactions_select on public.message_reactions
  for select to authenticated
  using (
    exists (
      select 1 from public.messages m
      where m.id = message_reactions.message_id
        and public.can_read_message(m.conversation_id, m.created_at)
    )
  );

drop policy if exists message_reactions_insert on public.message_reactions;
create policy message_reactions_insert on public.message_reactions
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and exists (
      select 1 from public.messages m
      where m.id = message_reactions.message_id
        and public.can_read_message(m.conversation_id, m.created_at)
    )
  );

drop policy if exists message_reactions_update on public.message_reactions;
create policy message_reactions_update on public.message_reactions
  for update to authenticated
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and exists (
      select 1 from public.messages m
      where m.id = message_reactions.message_id
        and public.can_read_message(m.conversation_id, m.created_at)
    )
  );

drop policy if exists message_reactions_delete on public.message_reactions;
create policy message_reactions_delete on public.message_reactions
  for delete to authenticated
  using (user_id = auth.uid());

revoke all on public.message_reactions from public, anon, authenticated;
grant select, insert, update, delete
  on public.message_reactions to authenticated;

-- Server-set timestamp + a gentle anti-flood limit. Switching an existing
-- reaction is an UPDATE, so it does not consume the insert budget.
drop trigger if exists message_reactions_force_created_at
  on public.message_reactions;
create trigger message_reactions_force_created_at
  before insert on public.message_reactions
  for each row execute function public.force_created_at();

create or replace function public.enforce_message_reaction_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  recent_count integer;
begin
  select count(*) into recent_count
  from public.message_reactions
  where user_id = new.user_id
    and created_at > now() - interval '1 minute';
  if recent_count >= 60 then
    raise exception 'Slow down a little — too many reactions in one minute.';
  end if;
  return new;
end;
$$;

drop trigger if exists message_reactions_rate_limit
  on public.message_reactions;
create trigger message_reactions_rate_limit
  before insert on public.message_reactions
  for each row execute function public.enforce_message_reaction_rate_limit();

revoke execute on function public.enforce_message_reaction_rate_limit()
  from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Chat settings RPCs
-- Members have no direct UPDATE policy on conversations/conversation_members,
-- so checked SECURITY DEFINER functions make these changes.
-- ----------------------------------------------------------------------------

create or replace function public.set_conversation_theme(
  conv_id uuid,
  theme_name text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  if theme_name not in (
    'default', 'love', 'friends', 'ocean', 'purple', 'dark', 'sunset'
  ) then
    raise exception 'That chat theme does not exist';
  end if;
  if not public.is_conversation_member(conv_id) then
    raise exception 'Only chat members can change the theme';
  end if;

  update public.conversations
     set theme = theme_name
   where id = conv_id;
end;
$$;

create or replace function public.rename_group_conversation(
  conv_id uuid,
  group_name text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  clean_name text := trim(coalesce(group_name, ''));
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  if char_length(clean_name) = 0 then
    raise exception 'Give the group a name';
  end if;
  if not exists (
    select 1 from public.conversations c
    where c.id = conv_id and c.is_group = true
  ) then
    raise exception 'That is not a group chat';
  end if;
  if not public.is_conversation_member(conv_id) then
    raise exception 'Only group members can rename the group';
  end if;

  update public.conversations
     set name = left(clean_name, 80)
   where id = conv_id;
end;
$$;

create or replace function public.set_member_nickname(
  conv_id uuid,
  member_id uuid,
  nickname_text text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  clean_nickname text := nullif(trim(coalesce(nickname_text, '')), '');
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  if clean_nickname is not null and char_length(clean_nickname) > 40 then
    raise exception 'Nicknames can be at most 40 characters';
  end if;
  if not public.is_conversation_member(conv_id) then
    raise exception 'Only chat members can set nicknames';
  end if;

  update public.conversation_members
     set nickname = clean_nickname
   where conversation_id = conv_id
     and user_id = member_id;

  if not found then
    raise exception 'That person is not in this chat';
  end if;
end;
$$;

create or replace function public.remove_group_member(
  conv_id uuid,
  member_id uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  creator_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;

  select c.created_by into creator_id
  from public.conversations c
  where c.id = conv_id and c.is_group = true;

  if not found then
    raise exception 'That is not a group chat';
  end if;
  if creator_id is null or creator_id <> auth.uid() then
    raise exception 'Only the group creator can remove people';
  end if;
  if member_id = auth.uid() then
    raise exception 'Use Leave group to remove yourself';
  end if;
  if member_id = creator_id then
    raise exception 'The group creator cannot be removed';
  end if;

  delete from public.conversation_members
   where conversation_id = conv_id
     and user_id = member_id;

  if not found then
    raise exception 'That person is not in this group';
  end if;
end;
$$;

revoke execute on function public.set_conversation_theme(uuid, text)
  from public, anon;
revoke execute on function public.rename_group_conversation(uuid, text)
  from public, anon;
revoke execute on function public.set_member_nickname(uuid, uuid, text)
  from public, anon;
revoke execute on function public.remove_group_member(uuid, uuid)
  from public, anon;

grant execute on function public.set_conversation_theme(uuid, text)
  to authenticated;
grant execute on function public.rename_group_conversation(uuid, text)
  to authenticated;
grant execute on function public.set_member_nickname(uuid, uuid, text)
  to authenticated;
grant execute on function public.remove_group_member(uuid, uuid)
  to authenticated;

-- ----------------------------------------------------------------------------
-- 4. Realtime for reactions, theme/name changes and membership changes.
-- RLS still decides what each signed-in user actually receives.
-- ----------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table public.message_reactions;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.conversations;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.conversation_members;
    exception when duplicate_object then null;
    end;
  end if;
end;
$$;
