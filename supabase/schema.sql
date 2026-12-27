-- ============================================================================
-- Mamar Tong — Supabase database schema
-- ============================================================================
-- Run this whole file once in your Supabase project:
--   Supabase dashboard -> SQL Editor -> New query -> paste -> Run.
--
-- Security model:
--   * The website only ever uses the public "anon / publishable" key.
--   * Every table has Row Level Security (RLS) turned ON.
--   * Anonymous (logged-out) visitors cannot read any table.
--   * Friends-only posts are readable only by their author and accepted
--     friends of the author.
--   * Private and group messages are readable only by members of that
--     conversation.
--   * Sensitive state changes (accepting a friend request, creating a
--     conversation, adding/leaving group members, marking things read) go
--     through small SECURITY DEFINER functions that check auth.uid() first,
--     instead of loose UPDATE/INSERT policies.
--   * Admin statistics/reports are only returned by admin_* RPC functions
--     that check profiles.is_admin first; members cannot set that flag.
--   * NEVER put the service-role key in the website. It bypasses RLS.
-- ============================================================================

-- gen_random_uuid() is built into Postgres 13+, so no extension is needed.

-- ----------------------------------------------------------------------------
-- Tables
-- ----------------------------------------------------------------------------

create table if not exists public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  username     text not null unique
               check (username ~ '^[a-z0-9_]{3,30}$'),
  display_name text not null check (char_length(trim(display_name)) between 1 and 80),
  bio          text not null default '' check (char_length(bio) <= 300),
  hometown     text not null default '' check (char_length(hometown) <= 80),
  avatar_color text not null default '#0e7a4f'
               check (avatar_color ~ '^#[0-9a-fA-F]{6}$'),
  cover_color  text not null default '#f2a541'
               check (cover_color ~ '^#[0-9a-fA-F]{6}$'),
  -- Uploaded profile picture / cover photo (private 'profile-media'
  -- bucket; see the profile-media section near the end of this file) and
  -- built-in boy/girl character avatar preset id.
  avatar_path   text,
  cover_path    text,
  avatar_preset text,
  -- Owner/admin flag. Only the SQL editor / service-role key can set it
  -- (see the admin section near the end of this file).
  is_admin     boolean not null default false,
  created_at   timestamptz not null default now()
);

create table if not exists public.friendships (
  requester_id uuid not null references public.profiles (id) on delete cascade,
  addressee_id uuid not null references public.profiles (id) on delete cascade,
  status       text not null default 'pending'
               check (status in ('pending', 'accepted')),
  created_at   timestamptz not null default now(),
  primary key (requester_id, addressee_id),
  check (requester_id <> addressee_id)
);

-- One row per pair of people, whichever direction the request was sent.
create unique index if not exists friendships_pair_unique
  on public.friendships (
    least(requester_id, addressee_id),
    greatest(requester_id, addressee_id)
  );

create table if not exists public.posts (
  id             uuid primary key default gen_random_uuid(),
  author_id      uuid not null references public.profiles (id) on delete cascade,
  content        text not null default '' check (char_length(content) <= 5000),
  visibility     text not null default 'everyone'
                 check (visibility in ('everyone', 'friends')),
  shared_post_id uuid references public.posts (id) on delete set null,
  -- One photo or video per post (private 'post-media' bucket; see the
  -- media section near the end of this file).
  media_path     text,
  media_type     text check (media_type is null
                             or media_type in ('image', 'video')),
  created_at     timestamptz not null default now(),
  check (char_length(trim(content)) > 0 or shared_post_id is not null
         or media_path is not null)
);

create index if not exists posts_created_at_idx on public.posts (created_at desc);
create index if not exists posts_author_idx on public.posts (author_id, created_at desc);

create table if not exists public.reactions (
  post_id    uuid not null references public.posts (id) on delete cascade,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  reaction   text not null check (reaction in ('like', 'love', 'haha', 'wow', 'sad', 'angry')),
  created_at timestamptz not null default now(),
  primary key (post_id, user_id)
);

create table if not exists public.comments (
  id         uuid primary key default gen_random_uuid(),
  post_id    uuid not null references public.posts (id) on delete cascade,
  author_id  uuid not null references public.profiles (id) on delete cascade,
  content    text not null check (char_length(trim(content)) between 1 and 2000),
  created_at timestamptz not null default now()
);

create index if not exists comments_post_idx on public.comments (post_id, created_at);

create table if not exists public.conversations (
  id         uuid primary key default gen_random_uuid(),
  is_group   boolean not null default false,
  name       text check (name is null or char_length(trim(name)) between 1 and 80),
  theme      text not null default 'default'
             check (theme in ('default', 'love', 'friends', 'ocean',
                              'purple', 'dark', 'sunset')),
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  check ((is_group and name is not null) or (not is_group))
);

create table if not exists public.conversation_members (
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  user_id         uuid not null references public.profiles (id) on delete cascade,
  joined_at         timestamptz not null default now(),
  last_read_at      timestamptz not null default now(),
  -- Set when the member's device loads the inbox / opens the chat.
  -- Powers the Delivered tick (Seen uses last_read_at).
  last_delivered_at timestamptz,
  nickname   text check (nickname is null or
                         char_length(trim(nickname)) between 1 and 40),
  primary key (conversation_id, user_id)
);

alter table public.conversation_members
  add column if not exists last_delivered_at timestamptz;

create index if not exists conversation_members_user_idx
  on public.conversation_members (user_id);

create table if not exists public.messages (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  sender_id       uuid not null references public.profiles (id) on delete cascade,
  content         text not null default ''
                  check (char_length(content) <= 4000),
  reply_to_id     uuid references public.messages (id) on delete set null,
  -- One photo, video, or voice/audio clip per message (private
  -- 'chat-media' bucket; see the media section near the end).
  media_path      text,
  media_type      text check (media_type is null
                              or media_type in ('image', 'video', 'audio')),
  media_duration_seconds numeric,
  check (char_length(trim(content)) > 0 or media_path is not null),
  created_at      timestamptz not null default now()
);

create index if not exists messages_conversation_idx
  on public.messages (conversation_id, created_at);

create table if not exists public.notifications (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references public.profiles (id) on delete cascade,
  actor_id        uuid references public.profiles (id) on delete cascade,
  type            text not null check (type in (
                    'friend_request', 'friend_accepted',
                    'comment', 'reaction', 'message'
                  )),
  post_id         uuid references public.posts (id) on delete cascade,
  conversation_id uuid references public.conversations (id) on delete cascade,
  is_read         boolean not null default false,
  created_at      timestamptz not null default now()
);

create index if not exists notifications_user_idx
  on public.notifications (user_id, created_at desc);

-- ----------------------------------------------------------------------------
-- Helper functions (SECURITY DEFINER so policies can check membership /
-- friendship without infinite RLS recursion on the same tables).
-- Each one only ever answers about the currently signed-in user.
-- ----------------------------------------------------------------------------

create or replace function public.is_friend(other_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.friendships f
    where f.status = 'accepted'
      and (
        (f.requester_id = auth.uid() and f.addressee_id = other_id)
        or (f.requester_id = other_id and f.addressee_id = auth.uid())
      )
  );
$$;

create or replace function public.is_conversation_member(conv_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.conversation_members m
    where m.conversation_id = conv_id
      and m.user_id = auth.uid()
  );
$$;

-- A member can read messages sent at/after they joined. Someone added to a
-- group later does not get the earlier history, and rejoining after
-- leaving does not reveal what was said while they were away.
create or replace function public.can_read_message(
  conv_id uuid,
  message_created_at timestamptz
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.conversation_members m
    where m.conversation_id = conv_id
      and m.user_id = auth.uid()
      and m.joined_at <= message_created_at
  );
$$;

-- Lets the signup form check a username before an account exists.
-- Returns only true/false; it never exposes profile data.
create or replace function public.username_available(candidate text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select candidate ~ '^[a-z0-9_]{3,30}$'
     and not exists (
       select 1 from public.profiles p where p.username = lower(trim(candidate))
     );
$$;

-- ----------------------------------------------------------------------------
-- Profile creation on signup.
-- The website sends display_name + username in the signup metadata.
-- If the username was taken in the meantime we skip profile creation and the
-- website asks the person to pick a username on first login instead of
-- failing the whole signup.
-- ----------------------------------------------------------------------------

create or replace function public.create_profile_from_metadata(
  user_id uuid,
  metadata jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  wanted_username text := lower(trim(coalesce(metadata ->> 'username', '')));
  wanted_name     text := trim(coalesce(metadata ->> 'display_name', ''));
begin
  if wanted_username ~ '^[a-z0-9_]{3,30}$' then
    insert into public.profiles (id, username, display_name)
    values (
      user_id,
      wanted_username,
      case when wanted_name = '' then wanted_username else left(wanted_name, 80) end
    )
    on conflict do nothing;
  end if;
end;
$$;

-- Only create the public profile once the email is confirmed, so
-- unconfirmed sign-ups cannot squat usernames or pollute the directory.
-- (When email confirmation is disabled in Supabase, email_confirmed_at is
-- already set at insert; the website also has a finish-your-profile
-- fallback at first login.)
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.email_confirmed_at is not null then
    perform public.create_profile_from_metadata(new.id, new.raw_user_meta_data);
  end if;
  return new;
end;
$$;

create or replace function public.handle_user_confirmed()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.email_confirmed_at is null and new.email_confirmed_at is not null then
    perform public.create_profile_from_metadata(new.id, new.raw_user_meta_data);
  end if;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

drop trigger if exists on_auth_user_confirmed on auth.users;
create trigger on_auth_user_confirmed
  after update of email_confirmed_at on auth.users
  for each row execute function public.handle_user_confirmed();

-- ----------------------------------------------------------------------------
-- Sharing guard: you may only share a post you are allowed to see, and a
-- friends-only post may only be re-shared as friends-only (never widened
-- to "everyone").
-- ----------------------------------------------------------------------------

create or replace function public.validate_shared_post()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  original public.posts%rowtype;
begin
  if new.shared_post_id is null then
    return new;
  end if;

  select * into original from public.posts where id = new.shared_post_id;
  if not found then
    raise exception 'Shared post does not exist';
  end if;

  if original.visibility = 'friends'
     and original.author_id <> new.author_id
     and not exists (
       select 1 from public.friendships f
       where f.status = 'accepted'
         and ((f.requester_id = new.author_id and f.addressee_id = original.author_id)
           or (f.requester_id = original.author_id and f.addressee_id = new.author_id))
     ) then
    raise exception 'You cannot share a post you cannot see';
  end if;

  if original.visibility = 'friends' and new.visibility = 'everyone' then
    raise exception 'A friends-only post can only be shared with friends';
  end if;

  return new;
end;
$$;

drop trigger if exists posts_validate_shared on public.posts;
create trigger posts_validate_shared
  before insert or update of shared_post_id, visibility on public.posts
  for each row execute function public.validate_shared_post();

-- ----------------------------------------------------------------------------
-- Notification triggers
-- ----------------------------------------------------------------------------

create or replace function public.notify_friendship()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and new.status = 'pending' then
    insert into public.notifications (user_id, actor_id, type)
    values (new.addressee_id, new.requester_id, 'friend_request');
  elsif tg_op = 'UPDATE' and old.status = 'pending' and new.status = 'accepted' then
    insert into public.notifications (user_id, actor_id, type)
    values (new.requester_id, new.addressee_id, 'friend_accepted');
  end if;
  return new;
end;
$$;

drop trigger if exists friendships_notify on public.friendships;
create trigger friendships_notify
  after insert or update on public.friendships
  for each row execute function public.notify_friendship();

create or replace function public.notify_comment()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  post_author uuid;
begin
  select author_id into post_author from public.posts where id = new.post_id;
  if post_author is not null and post_author <> new.author_id
     and not exists (
       select 1 from public.notifications n
       where n.user_id = post_author and n.actor_id = new.author_id
         and n.type = 'comment' and n.post_id = new.post_id
         and n.is_read = false
     ) then
    insert into public.notifications (user_id, actor_id, type, post_id)
    values (post_author, new.author_id, 'comment', new.post_id);
  end if;
  return new;
end;
$$;

drop trigger if exists comments_notify on public.comments;
create trigger comments_notify
  after insert on public.comments
  for each row execute function public.notify_comment();

create or replace function public.notify_reaction()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  post_author uuid;
begin
  select author_id into post_author from public.posts where id = new.post_id;
  if post_author is not null and post_author <> new.user_id
     and not exists (
       select 1 from public.notifications n
       where n.user_id = post_author and n.actor_id = new.user_id
         and n.type = 'reaction' and n.post_id = new.post_id
         and n.is_read = false
     ) then
    insert into public.notifications (user_id, actor_id, type, post_id)
    values (post_author, new.user_id, 'reaction', new.post_id);
  end if;
  return new;
end;
$$;

drop trigger if exists reactions_notify on public.reactions;
create trigger reactions_notify
  after insert on public.reactions
  for each row execute function public.notify_reaction();

create or replace function public.notify_message()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.notifications (user_id, actor_id, type, conversation_id)
  select m.user_id, new.sender_id, 'message', new.conversation_id
  from public.conversation_members m
  where m.conversation_id = new.conversation_id
    and m.user_id <> new.sender_id
    and not exists (
      select 1 from public.notifications n
      where n.user_id = m.user_id and n.actor_id = new.sender_id
        and n.type = 'message' and n.conversation_id = new.conversation_id
        and n.is_read = false
    );
  return new;
end;
$$;

drop trigger if exists messages_notify on public.messages;
create trigger messages_notify
  after insert on public.messages
  for each row execute function public.notify_message();

-- ----------------------------------------------------------------------------
-- Server-set timestamps + gentle rate limits.
-- Clients cannot backdate/future-date rows (created_at is forced to now()),
-- and one account cannot flood the site: posts 10/min, comments 30/min,
-- messages 60/min, friend requests 20/min.
-- ----------------------------------------------------------------------------

create or replace function public.force_created_at()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.created_at := now();
  return new;
end;
$$;

create or replace function public.enforce_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  recent_count integer;
  max_per_minute integer;
begin
  if tg_table_name = 'posts' then
    max_per_minute := 10;
    select count(*) into recent_count from public.posts
     where author_id = new.author_id
       and created_at > now() - interval '1 minute';
  elsif tg_table_name = 'comments' then
    max_per_minute := 30;
    select count(*) into recent_count from public.comments
     where author_id = new.author_id
       and created_at > now() - interval '1 minute';
  elsif tg_table_name = 'messages' then
    max_per_minute := 60;
    select count(*) into recent_count from public.messages
     where sender_id = new.sender_id
       and created_at > now() - interval '1 minute';
  elsif tg_table_name = 'friendships' then
    max_per_minute := 20;
    select count(*) into recent_count from public.friendships
     where requester_id = new.requester_id
       and created_at > now() - interval '1 minute';
  else
    return new;
  end if;

  if recent_count >= max_per_minute then
    raise exception 'Slow down a little — too many in one minute. Try again shortly.';
  end if;
  return new;
end;
$$;

drop trigger if exists posts_force_created_at on public.posts;
create trigger posts_force_created_at
  before insert on public.posts
  for each row execute function public.force_created_at();
drop trigger if exists posts_rate_limit on public.posts;
create trigger posts_rate_limit
  before insert on public.posts
  for each row execute function public.enforce_rate_limit();

drop trigger if exists comments_force_created_at on public.comments;
create trigger comments_force_created_at
  before insert on public.comments
  for each row execute function public.force_created_at();
drop trigger if exists comments_rate_limit on public.comments;
create trigger comments_rate_limit
  before insert on public.comments
  for each row execute function public.enforce_rate_limit();

drop trigger if exists messages_force_created_at on public.messages;
create trigger messages_force_created_at
  before insert on public.messages
  for each row execute function public.force_created_at();
drop trigger if exists messages_rate_limit on public.messages;
create trigger messages_rate_limit
  before insert on public.messages
  for each row execute function public.enforce_rate_limit();

drop trigger if exists friendships_force_created_at on public.friendships;
create trigger friendships_force_created_at
  before insert on public.friendships
  for each row execute function public.force_created_at();
drop trigger if exists friendships_rate_limit on public.friendships;
create trigger friendships_rate_limit
  before insert on public.friendships
  for each row execute function public.enforce_rate_limit();

drop trigger if exists reactions_force_created_at on public.reactions;
create trigger reactions_force_created_at
  before insert on public.reactions
  for each row execute function public.force_created_at();

-- ----------------------------------------------------------------------------
-- RPC functions used by the website for state changes that must be checked
-- as a whole. All of them require a signed-in user.
-- ----------------------------------------------------------------------------

create or replace function public.accept_friend_request(from_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;

  update public.friendships
     set status = 'accepted'
   where requester_id = from_user_id
     and addressee_id = auth.uid()
     and status = 'pending';

  if not found then
    raise exception 'No pending friend request from that person';
  end if;
end;
$$;

create or replace function public.create_private_conversation(other_user_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  existing_id uuid;
  new_id uuid;
begin
  if me is null then
    raise exception 'Not signed in';
  end if;
  if other_user_id = me then
    raise exception 'You cannot start a private chat with yourself';
  end if;
  if not exists (select 1 from public.profiles where id = other_user_id) then
    raise exception 'That person is not on Mamar Tong';
  end if;

  -- Reuse the existing 1-to-1 conversation if there already is one.
  select c.id into existing_id
  from public.conversations c
  where c.is_group = false
    and exists (select 1 from public.conversation_members m
                where m.conversation_id = c.id and m.user_id = me)
    and exists (select 1 from public.conversation_members m
                where m.conversation_id = c.id and m.user_id = other_user_id)
    and (select count(*) from public.conversation_members m
         where m.conversation_id = c.id) = 2
  limit 1;

  if existing_id is not null then
    return existing_id;
  end if;

  insert into public.conversations (is_group, name, created_by)
  values (false, null, me)
  returning id into new_id;

  insert into public.conversation_members (conversation_id, user_id)
  values (new_id, me), (new_id, other_user_id);

  return new_id;
end;
$$;

create or replace function public.create_group_conversation(
  group_name text,
  member_ids uuid[]
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  clean_members uuid[];
  new_id uuid;
begin
  if me is null then
    raise exception 'Not signed in';
  end if;
  if char_length(trim(coalesce(group_name, ''))) = 0 then
    raise exception 'Give the group a name';
  end if;

  select coalesce(array_agg(distinct m), '{}')
    into clean_members
  from unnest(coalesce(member_ids, '{}')) as m
  where m <> me
    and exists (select 1 from public.profiles p where p.id = m);

  if coalesce(array_length(clean_members, 1), 0) = 0 then
    raise exception 'Add at least one person to the group';
  end if;
  if array_length(clean_members, 1) > 100 then
    raise exception 'A group can have at most 100 members';
  end if;

  insert into public.conversations (is_group, name, created_by)
  values (true, left(trim(group_name), 80), me)
  returning id into new_id;

  insert into public.conversation_members (conversation_id, user_id)
  select new_id, m from unnest(clean_members || me) as m;

  return new_id;
end;
$$;

create or replace function public.add_group_member(
  conv_id uuid,
  new_member_id uuid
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
  if not exists (
    select 1 from public.conversations c
    where c.id = conv_id and c.is_group = true
  ) then
    raise exception 'That is not a group chat';
  end if;
  if not public.is_conversation_member(conv_id) then
    raise exception 'Only group members can add people';
  end if;
  if not exists (select 1 from public.profiles where id = new_member_id) then
    raise exception 'That person is not on Mamar Tong';
  end if;

  insert into public.conversation_members (conversation_id, user_id)
  values (conv_id, new_member_id)
  on conflict do nothing;
end;
$$;

create or replace function public.leave_conversation(conv_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  delete from public.conversation_members
   where conversation_id = conv_id
     and user_id = auth.uid();

  -- Clean up conversations nobody is left in.
  delete from public.conversations c
   where c.id = conv_id
     and not exists (
       select 1 from public.conversation_members m
       where m.conversation_id = conv_id
     );
end;
$$;

create or replace function public.mark_conversation_read(conv_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  update public.conversation_members
     set last_read_at = now()
   where conversation_id = conv_id
     and user_id = auth.uid();
end;
$$;

create or replace function public.mark_conversation_delivered(conv_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  update public.conversation_members
     set last_delivered_at = now()
   where conversation_id = conv_id
     and user_id = auth.uid();
end;
$$;

create or replace function public.mark_notification_read(notification_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  update public.notifications
     set is_read = true
   where id = notification_id
     and user_id = auth.uid();
end;
$$;

create or replace function public.mark_all_notifications_read()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  update public.notifications
     set is_read = true
   where user_id = auth.uid()
     and is_read = false;
end;
$$;

-- ----------------------------------------------------------------------------
-- Row Level Security
-- ----------------------------------------------------------------------------

alter table public.profiles             enable row level security;
alter table public.friendships          enable row level security;
alter table public.posts                enable row level security;
alter table public.reactions            enable row level security;
alter table public.comments             enable row level security;
alter table public.conversations        enable row level security;
alter table public.conversation_members enable row level security;
alter table public.messages             enable row level security;
alter table public.notifications        enable row level security;

-- Profiles: visible to signed-in members (so people can find each other),
-- writable only by their owner. Logged-out visitors see nothing.
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated
  using (true);

drop policy if exists profiles_insert on public.profiles;
create policy profiles_insert on public.profiles
  for insert to authenticated
  with check (id = auth.uid());

drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- Friendships: only the two people involved can see a row. You can send a
-- request as yourself, and either side can delete the row (decline, cancel,
-- or unfriend). Accepting goes through accept_friend_request() above, so
-- nobody can rewrite a row to fake a friendship.
drop policy if exists friendships_select on public.friendships;
create policy friendships_select on public.friendships
  for select to authenticated
  using (requester_id = auth.uid() or addressee_id = auth.uid());

drop policy if exists friendships_insert on public.friendships;
create policy friendships_insert on public.friendships
  for insert to authenticated
  with check (requester_id = auth.uid() and status = 'pending');

drop policy if exists friendships_delete on public.friendships;
create policy friendships_delete on public.friendships
  for delete to authenticated
  using (requester_id = auth.uid() or addressee_id = auth.uid());

-- Posts: "everyone" posts are readable by signed-in members; "friends"
-- posts only by the author and the author's accepted friends.
drop policy if exists posts_select on public.posts;
create policy posts_select on public.posts
  for select to authenticated
  using (
    visibility = 'everyone'
    or author_id = auth.uid()
    or (visibility = 'friends' and public.is_friend(author_id))
  );

drop policy if exists posts_insert on public.posts;
create policy posts_insert on public.posts
  for insert to authenticated
  with check (author_id = auth.uid());

drop policy if exists posts_update on public.posts;
create policy posts_update on public.posts
  for update to authenticated
  using (author_id = auth.uid())
  with check (author_id = auth.uid());

drop policy if exists posts_delete on public.posts;
create policy posts_delete on public.posts
  for delete to authenticated
  using (author_id = auth.uid());

-- Reactions & comments: the EXISTS subquery runs under the posts policy,
-- so they inherit exactly the visibility of their post. A non-friend can
-- neither read nor add reactions/comments on a friends-only post.
drop policy if exists reactions_select on public.reactions;
create policy reactions_select on public.reactions
  for select to authenticated
  using (exists (select 1 from public.posts p where p.id = reactions.post_id));

drop policy if exists reactions_insert on public.reactions;
create policy reactions_insert on public.reactions
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and exists (select 1 from public.posts p where p.id = reactions.post_id)
  );

drop policy if exists reactions_update on public.reactions;
create policy reactions_update on public.reactions
  for update to authenticated
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and exists (select 1 from public.posts p where p.id = reactions.post_id)
  );

drop policy if exists reactions_delete on public.reactions;
create policy reactions_delete on public.reactions
  for delete to authenticated
  using (user_id = auth.uid());

drop policy if exists comments_select on public.comments;
create policy comments_select on public.comments
  for select to authenticated
  using (exists (select 1 from public.posts p where p.id = comments.post_id));

drop policy if exists comments_insert on public.comments;
create policy comments_insert on public.comments
  for insert to authenticated
  with check (
    author_id = auth.uid()
    and exists (select 1 from public.posts p where p.id = comments.post_id)
  );

drop policy if exists comments_delete on public.comments;
create policy comments_delete on public.comments
  for delete to authenticated
  using (
    author_id = auth.uid()
    or exists (
      select 1 from public.posts p
      where p.id = comments.post_id and p.author_id = auth.uid()
    )
  );

-- Conversations & members: readable only by members. There are deliberately
-- no direct INSERT/UPDATE/DELETE policies: creation, adding members,
-- leaving, and read-marking all go through the checked RPC functions above.
drop policy if exists conversations_select on public.conversations;
create policy conversations_select on public.conversations
  for select to authenticated
  using (public.is_conversation_member(id));

drop policy if exists conversation_members_select on public.conversation_members;
create policy conversation_members_select on public.conversation_members
  for select to authenticated
  using (public.is_conversation_member(conversation_id));

-- Messages: readable and writable only by members of that conversation,
-- and you can only send as yourself.
drop policy if exists messages_select on public.messages;
create policy messages_select on public.messages
  for select to authenticated
  using (public.can_read_message(conversation_id, created_at));

drop policy if exists messages_insert on public.messages;
create policy messages_insert on public.messages
  for insert to authenticated
  with check (
    sender_id = auth.uid()
    and public.is_conversation_member(conversation_id)
  );

drop policy if exists messages_delete on public.messages;
create policy messages_delete on public.messages
  for delete to authenticated
  using (sender_id = auth.uid());

-- Notifications: yours only. Created by triggers; marked read via RPC.
drop policy if exists notifications_select on public.notifications;
create policy notifications_select on public.notifications
  for select to authenticated
  using (user_id = auth.uid());

-- ----------------------------------------------------------------------------
-- Privileges. RLS still applies on top of these grants. Anonymous visitors
-- get no table access at all (only the username_available check).
-- ----------------------------------------------------------------------------

-- Start from zero: Supabase default privileges can otherwise leave broader
-- grants (UPDATE/DELETE/TRUNCATE) on these tables than intended.
revoke all on public.profiles, public.friendships, public.posts,
  public.reactions, public.comments, public.conversations,
  public.conversation_members, public.messages, public.notifications
  from public, anon, authenticated;

grant select, insert, update on public.profiles to authenticated;
grant select, insert, delete on public.friendships to authenticated;
grant select, insert, update, delete on public.posts to authenticated;
grant select, insert, update, delete on public.reactions to authenticated;
grant select, insert, delete on public.comments to authenticated;
grant select on public.conversations to authenticated;
grant select on public.conversation_members to authenticated;
grant select, insert, delete on public.messages to authenticated;
grant select on public.notifications to authenticated;

revoke execute on function public.is_friend(uuid) from public, anon;
revoke execute on function public.is_conversation_member(uuid) from public, anon;
revoke execute on function public.can_read_message(uuid, timestamptz) from public, anon;
grant execute on function public.is_friend(uuid) to authenticated;
grant execute on function public.is_conversation_member(uuid) to authenticated;
grant execute on function public.can_read_message(uuid, timestamptz) to authenticated;

grant execute on function public.username_available(text) to anon, authenticated;

revoke execute on function public.accept_friend_request(uuid) from public, anon;
revoke execute on function public.create_private_conversation(uuid) from public, anon;
revoke execute on function public.create_group_conversation(text, uuid[]) from public, anon;
revoke execute on function public.add_group_member(uuid, uuid) from public, anon;
revoke execute on function public.leave_conversation(uuid) from public, anon;
revoke execute on function public.mark_conversation_read(uuid) from public, anon;
revoke execute on function public.mark_conversation_delivered(uuid) from public, anon;
revoke execute on function public.mark_notification_read(uuid) from public, anon;
revoke execute on function public.mark_all_notifications_read() from public, anon;

grant execute on function public.accept_friend_request(uuid) to authenticated;
grant execute on function public.create_private_conversation(uuid) to authenticated;
grant execute on function public.create_group_conversation(text, uuid[]) to authenticated;
grant execute on function public.add_group_member(uuid, uuid) to authenticated;
grant execute on function public.leave_conversation(uuid) to authenticated;
grant execute on function public.mark_conversation_read(uuid) to authenticated;
grant execute on function public.mark_conversation_delivered(uuid) to authenticated;
grant execute on function public.mark_notification_read(uuid) to authenticated;
grant execute on function public.mark_all_notifications_read() to authenticated;

-- Trigger/helper functions are not meant to be called directly via the API.
revoke execute on function public.create_profile_from_metadata(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
revoke execute on function public.handle_user_confirmed() from public, anon, authenticated;
revoke execute on function public.force_created_at() from public, anon, authenticated;
revoke execute on function public.enforce_rate_limit() from public, anon, authenticated;
revoke execute on function public.validate_shared_post() from public, anon, authenticated;
revoke execute on function public.notify_friendship() from public, anon, authenticated;
revoke execute on function public.notify_comment() from public, anon, authenticated;
revoke execute on function public.notify_reaction() from public, anon, authenticated;
revoke execute on function public.notify_message() from public, anon, authenticated;


-- ----------------------------------------------------------------------------
-- Admin dashboard + reports (same as
-- supabase/migrations/20261227_admin_dashboard.sql; folded in here so fresh
-- installs get it from schema.sql alone). Security is enforced in the
-- database: is_admin can only be set from the SQL editor / service role,
-- and every admin_* RPC checks is_admin() before returning anything.
-- No admin RPC returns email addresses.
-- ----------------------------------------------------------------------------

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


-- ----------------------------------------------------------------------------
-- Chat upgrade (folded in; see supabase/migrations/20261227_chat_upgrade.sql)
-- ----------------------------------------------------------------------------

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
-- Media: photo/video posts, media + voice messages (same as
-- supabase/migrations/20261227_media.sql; folded in here so fresh installs
-- get it from schema.sql alone). Files live in two PRIVATE storage
-- buckets and are only shown through short-lived signed URLs; storage
-- RLS keeps friends-only post media friends-only and chat media inside
-- the conversation (joined_at history rule included).
-- ----------------------------------------------------------------------------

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



-- ----------------------------------------------------------------------------
-- Profile pictures + cover photos (same as
-- supabase/migrations/20261227_profile_media.sql; folded in here so fresh
-- installs get it from schema.sql alone).
-- ----------------------------------------------------------------------------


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
-- Active status / online presence (same as
-- supabase/migrations/20261227_active_status.sql; folded in here so fresh
-- installs get it from schema.sql alone). Reciprocal privacy is enforced
-- in the database: last_active_at / show_active are not selectable via
-- the API, and get_presence() only answers when both sides opted in.
-- ----------------------------------------------------------------------------

-- ----------------------------------------------------------------------------
-- 1. Columns
-- ----------------------------------------------------------------------------

alter table public.profiles
  add column if not exists last_active_at timestamptz,
  add column if not exists show_active boolean not null default true;

-- ----------------------------------------------------------------------------
-- 2. Column-level SELECT grants: presence fields stay private.
--    (Insert/update grants are unchanged, so the API also cannot write
--    last_active_at / show_active directly — only the RPCs below can.)
-- ----------------------------------------------------------------------------

revoke select on public.profiles from public, anon, authenticated;
grant select (
  id, username, display_name, bio, hometown, avatar_color, cover_color,
  avatar_path, cover_path, avatar_preset, is_admin, created_at
) on public.profiles to authenticated;

-- ----------------------------------------------------------------------------
-- 3. Heartbeat: "I am here now." Returns the caller's own toggle state so
--    the website can sync its menu switch. Writes are throttled server-side
--    (at most one row update per 20 seconds per user) no matter how often
--    a client calls it.
-- ----------------------------------------------------------------------------

create or replace function public.heartbeat()
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_show boolean;
begin
  if auth.uid() is null then
    raise exception 'Sign in first';
  end if;
  update public.profiles
     set last_active_at = now()
   where id = auth.uid()
     and (last_active_at is null
          or last_active_at < now() - interval '20 seconds');
  select show_active into v_show
    from public.profiles
   where id = auth.uid();
  return coalesce(v_show, true);
end;
$$;

revoke execute on function public.heartbeat() from public, anon;
grant execute on function public.heartbeat() to authenticated;

-- ----------------------------------------------------------------------------
-- 4. Read / change your own toggle. Turning it on also stamps activity so
--    you appear active straight away.
-- ----------------------------------------------------------------------------

create or replace function public.get_active_status()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select show_active from public.profiles where id = auth.uid()),
    true
  );
$$;

revoke execute on function public.get_active_status() from public, anon;
grant execute on function public.get_active_status() to authenticated;

create or replace function public.set_active_status(enabled boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in first';
  end if;
  if enabled is null then
    raise exception 'Active status must be on or off';
  end if;
  update public.profiles
     set show_active = enabled,
         last_active_at = case when enabled then now()
                               else last_active_at end
   where id = auth.uid();
  return enabled;
end;
$$;

revoke execute on function public.set_active_status(boolean) from public, anon;
grant execute on function public.set_active_status(boolean) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Presence lookup, reciprocal: a row comes back only when the target
--    AND the requester both have active status on (your own row always
--    comes back while yours is on, so your profile can show your dot).
--    People who are off, or inactive for 48+ hours, simply have no row.
-- ----------------------------------------------------------------------------

create or replace function public.get_presence(user_ids uuid[])
returns table (user_id uuid, last_active_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select p.id, p.last_active_at
    from public.profiles p
   where p.id in (
           select distinct wanted.id
             from unnest(coalesce(user_ids, array[]::uuid[])) as wanted(id)
            limit 500
         )
     and p.show_active
     and p.last_active_at is not null
     and p.last_active_at > now() - interval '48 hours'
     and (
       p.id = auth.uid()
       or coalesce(
            (select me.show_active from public.profiles me
              where me.id = auth.uid()),
            false
          )
     );
$$;

revoke execute on function public.get_presence(uuid[]) from public, anon;
grant execute on function public.get_presence(uuid[]) to authenticated;

-- ----------------------------------------------------------------------------
-- Comment replies + comment reactions (same as
-- supabase/migrations/20261227_comment_replies_reactions.sql; folded in
-- here so fresh installs get it from schema.sql alone).
-- ----------------------------------------------------------------------------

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
-- ----------------------------------------------------------------------------
-- Realtime: let the website receive new messages / notifications / posts
-- live. RLS still decides what each signed-in user actually receives.
-- ----------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table public.messages;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.notifications;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.posts;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.conversation_members;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.message_reactions;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.conversations;
    exception when duplicate_object then null;
    end;
  end if;
end;
$$;


-- ----------------------------------------------------------------------------
-- Security hardening (folded in; see
-- supabase/migrations/20261228_security_hardening.sql)
-- ----------------------------------------------------------------------------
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
-- Mamar Tong — Cha Catcher all-time leaderboard (Top 10, public).
--
-- Run once in Supabase -> SQL Editor -> Run. Safe to re-run (idempotent).
--
-- Model:
--   * Anyone (even signed out) can READ scores — it is a public leaderboard.
--   * Nobody can insert/update/delete rows directly through the API.
--     Scores only enter through submit_game_score(), which validates the
--     name, score plausibility (points vs. catches vs. game duration),
--     difficulty, and rate-limits repeat submissions for the same name.
--   * No accounts, emails, IPs or device ids are stored — just the display
--     name the player types, their score and basic game stats.

create extension if not exists pgcrypto;

create table if not exists public.game_scores (
  id          uuid primary key default gen_random_uuid(),
  player_name text not null,
  score       integer not null,
  difficulty  text not null default 'normal',
  caught      integer not null default 0,
  best_combo  integer not null default 0,
  level       integer not null default 1,
  created_at  timestamptz not null default now(),
  constraint game_scores_name_len
    check (char_length(btrim(player_name)) between 2 and 20),
  constraint game_scores_score_range
    check (score between 0 and 100000),
  constraint game_scores_difficulty
    check (difficulty in ('easy', 'normal', 'hard')),
  constraint game_scores_stats_range
    check (caught between 0 and 100000
       and best_combo between 0 and 100000
       and level between 1 and 1000)
);

create index if not exists game_scores_top_idx
  on public.game_scores (score desc, created_at asc);

alter table public.game_scores enable row level security;

drop policy if exists "game scores are public to read" on public.game_scores;
create policy "game scores are public to read"
  on public.game_scores
  for select
  to anon, authenticated
  using (true);

-- Reads only through the API; writes only through the RPC below.
revoke all on public.game_scores from public, anon, authenticated;
grant select on public.game_scores to anon, authenticated;

create or replace function public.submit_game_score(
  p_player_name text,
  p_score       integer,
  p_difficulty  text,
  p_caught      integer,
  p_best_combo  integer,
  p_level       integer,
  p_duration_ms integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name  text := regexp_replace(btrim(coalesce(p_player_name, '')), '\s+', ' ', 'g');
  v_id    uuid;
  v_rank  integer;
  v_recent integer;
begin
  if char_length(v_name) < 2 or char_length(v_name) > 20
     or v_name ~ '[<>\\/@]' then
    raise exception 'Please enter a name of 2-20 characters.';
  end if;
  if p_difficulty not in ('easy', 'normal', 'hard') then
    raise exception 'Unknown difficulty.';
  end if;
  if p_score is null or p_score <= 0 or p_score > 100000 then
    raise exception 'That score does not look right.';
  end if;
  if p_caught is null or p_caught <= 0 or p_caught > 100000
     or p_best_combo is null or p_best_combo < 0 or p_best_combo > p_caught
     or p_level is null or p_level < 1 or p_level > 1000 then
    raise exception 'Those game stats do not look right.';
  end if;
  -- Best possible catch is a golden star at x5 combo = 125 points.
  if p_score > p_caught * 125 then
    raise exception 'That score does not match the catches.';
  end if;
  -- Level is derived from score in the game (1 + score / 150).
  if abs(p_level - (1 + p_score / 150)) > 1 then
    raise exception 'That level does not match the score.';
  end if;
  -- A real game takes time: cap sustained scoring generously (high
  -- levels spawn fast and x5 combos stack), and
  -- catches cannot arrive faster than items can fall.
  if p_duration_ms is null or p_duration_ms < 5000 or p_duration_ms > 7200000
     or p_score > (p_duration_ms / 1000.0) * 80 + 200
     or p_caught > (p_duration_ms / 1000.0) * 6 + 15 then
    raise exception 'That game was too fast for that score.';
  end if;

  select count(*) into v_recent
    from public.game_scores
   where lower(player_name) = lower(v_name)
     and created_at > now() - interval '1 minute';
  if v_recent >= 3 then
    raise exception 'Slow down a little — try again in a minute.';
  end if;

  insert into public.game_scores
    (player_name, score, difficulty, caught, best_combo, level)
  values
    (v_name, p_score, p_difficulty, p_caught, p_best_combo, p_level)
  returning id into v_id;

  select count(*) + 1 into v_rank
    from public.game_scores
   where score > p_score;

  return jsonb_build_object('id', v_id, 'rank', v_rank);
end;
$$;

revoke all on function public.submit_game_score(text, integer, text, integer, integer, integer, integer)
  from public;
grant execute on function public.submit_game_score(text, integer, text, integer, integer, integer, integer)
  to anon, authenticated;
-- Mamar Tong — Cha Catcher section in the admin dashboard.
--
-- Run once in Supabase -> SQL Editor -> Run. Safe to re-run (idempotent).
-- Requires the game leaderboard migration (game_scores) and the admin
-- dashboard migration (public.is_admin()).
--
-- Security model: both functions check public.is_admin() first, exactly
-- like the other admin_* RPCs. A normal member calling them directly
-- gets "Admins only" and no data / no deletion.

create or replace function public.admin_game_overview()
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
    raise exception 'Admins only';
  end if;

  select jsonb_build_object(
    'total_scores', (select count(*) from public.game_scores),
    'players', (select count(distinct lower(player_name)) from public.game_scores),
    'best_score', coalesce((select max(score) from public.game_scores), 0),
    'best_player', (select player_name from public.game_scores
                     order by score desc, created_at asc limit 1),
    'average_score', coalesce((select round(avg(score)) from public.game_scores), 0),
    'scores_today', (select count(*) from public.game_scores
                      where created_at >= date_trunc('day', now())),
    'scores_last_7_days', (select count(*) from public.game_scores
                            where created_at >= now() - interval '7 days'),
    'by_difficulty', coalesce((
      select jsonb_agg(jsonb_build_object(
               'difficulty', d.difficulty,
               'count', coalesce(c.count, 0),
               'best', coalesce(c.best, 0))
             order by d.ord)
        from (values ('easy', 1), ('normal', 2), ('hard', 3))
             as d(difficulty, ord)
        left join (
          select difficulty, count(*) as count, max(score) as best
            from public.game_scores group by difficulty
        ) c on c.difficulty = d.difficulty
    ), '[]'::jsonb),
    'scores_by_day', coalesce((
      select jsonb_agg(jsonb_build_object(
               'date', to_char(d.day, 'YYYY-MM-DD'),
               'count', coalesce(c.count, 0))
             order by d.day)
        from generate_series(
               date_trunc('day', now()) - interval '13 days',
               date_trunc('day', now()),
               interval '1 day') as d(day)
        left join (
          select date_trunc('day', created_at) as day, count(*) as count
            from public.game_scores
           where created_at >= date_trunc('day', now()) - interval '13 days'
           group by 1
        ) c on c.day = d.day
    ), '[]'::jsonb),
    'top_scores', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.score desc, t.created_at asc)
        from (
          select id, player_name, score, difficulty, caught, best_combo,
                 level, created_at
            from public.game_scores
           order by score desc, created_at asc
           limit 10
        ) t
    ), '[]'::jsonb),
    'recent_scores', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at desc)
        from (
          select id, player_name, score, difficulty, caught, best_combo,
                 level, created_at
            from public.game_scores
           order by created_at desc
           limit 20
        ) t
    ), '[]'::jsonb)
  ) into result;

  return result;
end;
$$;

create or replace function public.admin_delete_game_score(score_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Admins only';
  end if;
  delete from public.game_scores where id = score_id;
end;
$$;

revoke execute on function public.admin_game_overview() from public, anon;
revoke execute on function public.admin_delete_game_score(uuid) from public, anon;
grant execute on function public.admin_game_overview() to authenticated;
grant execute on function public.admin_delete_game_score(uuid) to authenticated;
-- Ke Mithya? — multiplayer "who is lying" game for Mamar Tong friends.
--
-- Run once in Supabase -> SQL Editor -> Run. Safe to re-run (idempotent).
--
-- Security model: the two tables have RLS on and NO direct API grants.
-- Everything goes through the mithya_* RPC functions below, which check
-- the player's secret token. The secret word and the liar's identity are
-- only ever returned to players who are allowed to see them: the liar's
-- own state response contains no word, and nobody sees who the liar is
-- until the reveal. Rooms auto-expire after a day.

create table if not exists public.mithya_rooms (
  code        text primary key,
  phase       text not null default 'lobby'
              check (phase in ('lobby', 'clue', 'vote', 'reveal')),
  word        text,
  category    text,
  liar_id     uuid,
  round       integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists public.mithya_players (
  id          uuid primary key default gen_random_uuid(),
  room_code   text not null references public.mithya_rooms(code) on delete cascade,
  token       uuid not null default gen_random_uuid(),
  name        text not null check (char_length(btrim(name)) between 2 and 20),
  is_host     boolean not null default false,
  score       integer not null default 0,
  clue        text,
  vote_id     uuid,
  joined_at   timestamptz not null default now(),
  last_seen   timestamptz not null default now()
);
create index if not exists mithya_players_room_idx
  on public.mithya_players(room_code, joined_at);

alter table public.mithya_rooms enable row level security;
alter table public.mithya_players enable row level security;
revoke all on public.mithya_rooms from public, anon, authenticated;
revoke all on public.mithya_players from public, anon, authenticated;

-- Word bank: category|word pairs, adda-flavoured.
create or replace function public.mithya_pick_word()
returns table(category text, word text)
language sql
volatile
set search_path = public
as $$
  select split_part(w, '|', 1), split_part(w, '|', 2)
    from unnest(array[
      'Food|Biryani','Food|Fuchka','Food|Chotpoti','Food|Hilsa fish',
      'Food|Mango','Food|Singara','Food|Jhal muri','Food|Rosogolla',
      'Food|Kacchi','Food|Panta bhat','Food|Cha','Food|Biscuit',
      'Place|Cha stall','Place|Rickshaw garage','Place|Cox''s Bazar',
      'Place|Village fair','Place|School','Place|Cricket field',
      'Place|Railway station','Place|Bazaar','Place|Rooftop',
      'Place|River boat','Place|Cinema hall','Place|Barber shop',
      'Thing|Rickshaw','Thing|Umbrella','Thing|Cricket bat',
      'Thing|Mobile phone','Thing|Ceiling fan','Thing|Mosquito coil',
      'Thing|Kettle','Thing|Bicycle','Thing|Harmonium','Thing|Lantern',
      'Thing|Football','Thing|Notebook','Thing|Wallet','Thing|Chappal',
      'Animal|Cat','Animal|Goat','Animal|Crow','Animal|Cow',
      'Animal|Monkey','Animal|Duck','Animal|Snake','Animal|Elephant',
      'Job|Cha seller','Job|Rickshaw puller','Job|Teacher','Job|Doctor',
      'Job|Barber','Job|Fisherman','Job|Bus driver','Job|Tailor',
      'Nature|Monsoon rain','Nature|Full moon','Nature|Winter fog',
      'Nature|River','Nature|Banyan tree','Nature|Thunderstorm',
      'Fun|Adda','Fun|Wedding','Fun|Eid','Fun|Picnic','Fun|Kite flying',
      'Fun|Board exam','Fun|Load shedding','Fun|Traffic jam'
    ]) as w
   order by random()
   limit 1;
$$;
revoke execute on function public.mithya_pick_word() from public, anon, authenticated;

create or replace function public.mithya_clean_name(p_name text)
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  v_name text := regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g');
begin
  if char_length(v_name) < 2 or char_length(v_name) > 20
     or v_name ~ '[<>\\/@]' then
    raise exception 'Please enter a name of 2-20 characters.';
  end if;
  return v_name;
end;
$$;
revoke execute on function public.mithya_clean_name(text) from public, anon, authenticated;

create or replace function public.mithya_create_room(p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := public.mithya_clean_name(p_name);
  v_code text;
  v_token uuid;
  i integer;
begin
  delete from public.mithya_rooms where created_at < now() - interval '1 day';
  for i in 1..20 loop
    v_code := upper(substr(md5(random()::text || clock_timestamp()::text), 1, 5));
    exit when not exists (select 1 from public.mithya_rooms where code = v_code);
  end loop;
  insert into public.mithya_rooms(code) values (v_code);
  insert into public.mithya_players(room_code, name, is_host)
  values (v_code, v_name, true)
  returning token into v_token;
  return jsonb_build_object('code', v_code, 'token', v_token);
end;
$$;

create or replace function public.mithya_join_room(p_code text, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := public.mithya_clean_name(p_name);
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_phase text;
  v_count integer;
  v_token uuid;
begin
  select phase into v_phase from public.mithya_rooms where code = v_code;
  if v_phase is null then
    raise exception 'Room not found. Check the code.';
  end if;
  if v_phase <> 'lobby' then
    raise exception 'That game already started. Ask the host to go back to the lobby.';
  end if;
  select count(*) into v_count from public.mithya_players where room_code = v_code;
  if v_count >= 8 then
    raise exception 'That room is full (8 players).';
  end if;
  if exists (select 1 from public.mithya_players
              where room_code = v_code and lower(name) = lower(v_name)) then
    raise exception 'That name is taken in this room. Pick another.';
  end if;
  insert into public.mithya_players(room_code, name)
  values (v_code, v_name)
  returning token into v_token;
  update public.mithya_rooms set updated_at = now() where code = v_code;
  return jsonb_build_object('code', v_code, 'token', v_token);
end;
$$;

create or replace function public.mithya_state(p_code text, p_token uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_room public.mithya_rooms%rowtype;
  v_me public.mithya_players%rowtype;
  v_players jsonb;
  v_result jsonb := null;
begin
  select * into v_room from public.mithya_rooms where code = v_code;
  if v_room.code is null then
    raise exception 'Room not found.';
  end if;
  select * into v_me from public.mithya_players
   where room_code = v_code and token = p_token;
  if v_me.id is null then
    raise exception 'You are not in this room.';
  end if;
  update public.mithya_players set last_seen = now() where id = v_me.id;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', p.id,
           'name', p.name,
           'is_host', p.is_host,
           'is_you', p.id = v_me.id,
           'score', p.score,
           'has_clue', p.clue is not null,
           'clue', case when v_room.phase in ('vote', 'reveal') then p.clue end,
           'has_voted', p.vote_id is not null
         ) order by p.joined_at), '[]'::jsonb)
    into v_players
    from public.mithya_players p
   where p.room_code = v_code;

  if v_room.phase = 'reveal' then
    select jsonb_build_object(
             'word', v_room.word,
             'category', v_room.category,
             'liar_name', (select name from public.mithya_players
                            where id = v_room.liar_id),
             'liar_caught', (
               select count(*) from public.mithya_players
                where room_code = v_code and vote_id = v_room.liar_id
             ) > (
               select coalesce(max(c), 0) from (
                 select count(*) as c from public.mithya_players
                  where room_code = v_code and vote_id is not null
                    and vote_id <> v_room.liar_id
                  group by vote_id
               ) s
             ),
             'votes', coalesce((
               select jsonb_agg(jsonb_build_object(
                        'name', t.name, 'votes', t.c,
                        'is_liar', t.id = v_room.liar_id)
                      order by t.c desc, t.name)
                 from (
                   select p.id, p.name,
                          (select count(*) from public.mithya_players v
                            where v.room_code = v_code and v.vote_id = p.id) as c
                     from public.mithya_players p
                    where p.room_code = v_code
                 ) t
             ), '[]'::jsonb)
           )
      into v_result;
  end if;

  return jsonb_build_object(
    'code', v_room.code,
    'phase', v_room.phase,
    'round', v_room.round,
    'category', case when v_room.phase = 'lobby' then null else v_room.category end,
    'your_word', case
                   when v_room.phase in ('clue', 'vote') and v_me.id <> v_room.liar_id
                   then v_room.word end,
    'you_are_liar', case
                      when v_room.phase in ('clue', 'vote')
                      then v_me.id = v_room.liar_id end,
    'is_host', v_me.is_host,
    'players', v_players,
    'result', v_result
  );
end;
$$;

create or replace function public.mithya_start_round(p_code text, p_token uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_me public.mithya_players%rowtype;
  v_count integer;
  v_word record;
  v_liar uuid;
begin
  select * into v_me from public.mithya_players
   where room_code = v_code and token = p_token;
  if v_me.id is null or not v_me.is_host then
    raise exception 'Only the host can start the round.';
  end if;
  select count(*) into v_count from public.mithya_players where room_code = v_code;
  if v_count < 3 then
    raise exception 'Need at least 3 players to start.';
  end if;
  select * into v_word from public.mithya_pick_word();
  select id into v_liar from public.mithya_players
   where room_code = v_code order by random() limit 1;
  update public.mithya_players set clue = null, vote_id = null
   where room_code = v_code;
  update public.mithya_rooms
     set phase = 'clue', word = v_word.word, category = v_word.category,
         liar_id = v_liar, round = round + 1, updated_at = now()
   where code = v_code;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.mithya_submit_clue(p_code text, p_token uuid, p_clue text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_clue text := regexp_replace(btrim(coalesce(p_clue, '')), '\s+', ' ', 'g');
  v_me public.mithya_players%rowtype;
  v_phase text;
  v_word text;
begin
  select * into v_me from public.mithya_players
   where room_code = v_code and token = p_token;
  if v_me.id is null then
    raise exception 'You are not in this room.';
  end if;
  select phase, word into v_phase, v_word
    from public.mithya_rooms where code = v_code;
  if v_phase <> 'clue' then
    raise exception 'Clues are not open right now.';
  end if;
  if char_length(v_clue) < 1 or char_length(v_clue) > 60 then
    raise exception 'Keep your clue short (1-60 characters).';
  end if;
  if lower(v_clue) like '%' || lower(v_word) || '%' then
    raise exception 'Your clue cannot contain the secret word!';
  end if;
  update public.mithya_players set clue = v_clue where id = v_me.id;
  if not exists (select 1 from public.mithya_players
                  where room_code = v_code and clue is null) then
    update public.mithya_rooms set phase = 'vote', updated_at = now()
     where code = v_code;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.mithya_submit_vote(p_code text, p_token uuid, p_target uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_me public.mithya_players%rowtype;
  v_room public.mithya_rooms%rowtype;
  v_liar_votes integer;
  v_best_other integer;
  v_caught boolean;
begin
  select * into v_me from public.mithya_players
   where room_code = v_code and token = p_token;
  if v_me.id is null then
    raise exception 'You are not in this room.';
  end if;
  select * into v_room from public.mithya_rooms where code = v_code;
  if v_room.phase <> 'vote' then
    raise exception 'Voting is not open right now.';
  end if;
  if p_target = v_me.id then
    raise exception 'You cannot vote for yourself.';
  end if;
  if not exists (select 1 from public.mithya_players
                  where room_code = v_code and id = p_target) then
    raise exception 'That player is not in this room.';
  end if;
  update public.mithya_players set vote_id = p_target where id = v_me.id;

  if not exists (select 1 from public.mithya_players
                  where room_code = v_code and vote_id is null) then
    select count(*) into v_liar_votes from public.mithya_players
     where room_code = v_code and vote_id = v_room.liar_id;
    select coalesce(max(c), 0) into v_best_other from (
      select count(*) as c from public.mithya_players
       where room_code = v_code and vote_id is not null
         and vote_id <> v_room.liar_id
       group by vote_id
    ) s;
    v_caught := v_liar_votes > v_best_other;
    if v_caught then
      update public.mithya_players set score = score + 2
       where room_code = v_code and vote_id = v_room.liar_id
         and id <> v_room.liar_id;
    else
      update public.mithya_players set score = score + 3
       where id = v_room.liar_id;
    end if;
    update public.mithya_rooms set phase = 'reveal', updated_at = now()
     where code = v_code;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.mithya_back_to_lobby(p_code text, p_token uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_me public.mithya_players%rowtype;
begin
  select * into v_me from public.mithya_players
   where room_code = v_code and token = p_token;
  if v_me.id is null or not v_me.is_host then
    raise exception 'Only the host can do that.';
  end if;
  update public.mithya_players set clue = null, vote_id = null
   where room_code = v_code;
  update public.mithya_rooms
     set phase = 'lobby', word = null, category = null, liar_id = null,
         updated_at = now()
   where code = v_code;
  return jsonb_build_object('ok', true);
end;
$$;

revoke execute on function public.mithya_create_room(text) from public;
revoke execute on function public.mithya_join_room(text, text) from public;
revoke execute on function public.mithya_state(text, uuid) from public;
revoke execute on function public.mithya_start_round(text, uuid) from public;
revoke execute on function public.mithya_submit_clue(text, uuid, text) from public;
revoke execute on function public.mithya_submit_vote(text, uuid, uuid) from public;
revoke execute on function public.mithya_back_to_lobby(text, uuid) from public;
grant execute on function public.mithya_create_room(text) to anon, authenticated;
grant execute on function public.mithya_join_room(text, text) to anon, authenticated;
grant execute on function public.mithya_state(text, uuid) to anon, authenticated;
grant execute on function public.mithya_start_round(text, uuid) to anon, authenticated;
grant execute on function public.mithya_submit_clue(text, uuid, text) to anon, authenticated;
grant execute on function public.mithya_submit_vote(text, uuid, uuid) to anon, authenticated;
grant execute on function public.mithya_back_to_lobby(text, uuid) to anon, authenticated;
-- Find the Liar section in the Mamar Tong admin dashboard.
-- Run once in Supabase -> SQL Editor -> Run. Safe to re-run.
-- Both functions check public.is_admin() first, like the other admin RPCs.

create or replace function public.admin_liar_overview()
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
    raise exception 'Admins only';
  end if;
  select jsonb_build_object(
    'active_rooms', (select count(*) from public.mithya_rooms),
    'rooms_today', (select count(*) from public.mithya_rooms
                     where created_at >= date_trunc('day', now())),
    'players_now', (select count(*) from public.mithya_players),
    'rounds_played', coalesce((select sum(round) from public.mithya_rooms), 0),
    'rooms_by_phase', coalesce((
      select jsonb_agg(jsonb_build_object('phase', d.phase,
               'count', coalesce(c.count, 0)) order by d.ord)
        from (values ('lobby',1),('clue',2),('vote',3),('reveal',4)) as d(phase, ord)
        left join (select phase, count(*) as count from public.mithya_rooms
                    group by phase) c on c.phase = d.phase
    ), '[]'::jsonb),
    'recent_rooms', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at desc)
        from (
          select r.code, r.phase, r.round, r.created_at,
                 (select count(*) from public.mithya_players p
                   where p.room_code = r.code) as players,
                 (select string_agg(p.name, ', ' order by p.joined_at)
                    from public.mithya_players p
                   where p.room_code = r.code) as player_names
            from public.mithya_rooms r
           order by r.created_at desc
           limit 20
        ) t
    ), '[]'::jsonb),
    'top_players', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.score desc)
        from (
          select name, score from public.mithya_players
           where score > 0 order by score desc limit 10
        ) t
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

create or replace function public.admin_delete_liar_room(room_code text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Admins only';
  end if;
  delete from public.mithya_rooms where code = upper(btrim(room_code));
end;
$$;

revoke execute on function public.admin_liar_overview() from public, anon;
revoke execute on function public.admin_delete_liar_room(text) from public, anon;
grant execute on function public.admin_liar_overview() to authenticated;
grant execute on function public.admin_delete_liar_room(text) to authenticated;
