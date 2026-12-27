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
