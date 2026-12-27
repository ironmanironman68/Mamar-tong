-- Mamar Tong — active status (online presence) + on/off toggle.
--
-- Run once in Supabase -> SQL Editor -> Run. Safe to re-run (idempotent).
-- Fresh installs get the same thing from supabase/schema.sql.
--
-- Privacy model (Messenger-style, reciprocal, enforced in the database):
--   * profiles.last_active_at / show_active are NOT selectable through the
--     API at all (column-level grants below replace the old table-level
--     SELECT grant; the website selects an explicit public column list).
--   * Presence is only exposed through get_presence(), which returns a
--     person's last-active time only when BOTH that person and the
--     requester have active status turned on. Turn yours off and nobody
--     sees you — and you stop seeing everybody else.
--   * Even then, timestamps older than 48 hours are never returned.
--   * heartbeat() records activity for the signed-in user only. It still
--     records while the toggle is off (so turning it back on is accurate),
--     but nothing is ever shown to anyone while it is off.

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
