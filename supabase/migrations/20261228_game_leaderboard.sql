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
