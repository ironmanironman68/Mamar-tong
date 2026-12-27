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
