-- Mamar Tong migration: message status (sent / delivered / seen)
-- Run once in Supabase Dashboard -> SQL Editor -> New query -> Run.
-- Safe to re-run (idempotent). The website works before this is run too:
-- it simply shows Sent/Seen until the delivered marker exists.
--
-- How it works:
--   * Seen      = another member's last_read_at is at/after the message.
--   * Delivered = another member's last_delivered_at is at/after the
--                 message. A member's device marks delivery when it loads
--                 the inbox list or opens/fetches the conversation.
--   * Sent      = neither yet.

alter table public.conversation_members
  add column if not exists last_delivered_at timestamptz;

-- Mark delivery for the caller's own membership row only. Like
-- mark_conversation_read, this is security definer because members have no
-- direct UPDATE policy on conversation_members; the WHERE clause pins the
-- update to auth.uid() so nobody can fake someone else's delivery/read state.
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

revoke execute on function public.mark_conversation_delivered(uuid) from public, anon;
grant execute on function public.mark_conversation_delivered(uuid) to authenticated;

-- Let the website receive delivered/seen changes live. RLS still decides
-- what each signed-in user actually receives. (Polling covers this too.)
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table public.conversation_members;
    exception when duplicate_object then null;
    end;
  end if;
end;
$$;
