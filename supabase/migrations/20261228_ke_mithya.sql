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
