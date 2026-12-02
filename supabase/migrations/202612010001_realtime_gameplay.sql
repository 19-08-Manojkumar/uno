-- Realtime room options and server-only canonical state.
alter table public.game_rooms
  add column if not exists house_rules jsonb not null default '{"stacking":false,"stackWild4":false,"skipAll":false,"drawAll":false,"draw6":false,"draw10":false,"drawUntilPlayable":false,"forcedPlay":false,"sevenZero":false,"unoPenalty":true}'::jsonb,
  add column if not exists team_mode boolean not null default false,
  add column if not exists active_session_id uuid;
alter table public.game_sessions
  add column if not exists turn_started_at timestamptz not null default now(),
  add column if not exists public_state jsonb not null default '{}'::jsonb;

create table if not exists public.private_game_states (
  session_id uuid primary key references public.game_sessions(id) on delete cascade,
  state jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.private_game_states enable row level security;
revoke all on public.private_game_states from anon, authenticated;
grant all on public.private_game_states to service_role;

drop function if exists public.create_room(smallint, smallint);
create function public.create_room(
  room_max_players smallint default 4,
  room_starting_cards smallint default 7,
  room_rules jsonb default '{"stacking":false,"stackWild4":false,"skipAll":false,"drawAll":false,"draw6":false,"draw10":false,"drawUntilPlayable":false,"forcedPlay":false,"sevenZero":false,"unoPenalty":true}'::jsonb,
  room_team_mode boolean default false
) returns public.game_rooms
language plpgsql security definer set search_path = public as $$
declare created public.game_rooms;
declare new_code text;
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;
  if room_max_players not between 2 and 4 then raise exception 'player count must be 2 to 4'; end if;
  if room_starting_cards not between 5 and 9 then raise exception 'starting hand must be 5 to 9 cards'; end if;
  if room_team_mode and room_max_players <> 4 then raise exception 'team mode requires four players'; end if;
  insert into public.player_profiles (id, username) values (auth.uid(), 'Player') on conflict (id) do nothing;
  loop
    new_code := upper(substr(encode(extensions.gen_random_bytes(8), 'hex'), 1, 6));
    exit when not exists (select 1 from public.game_rooms where code = new_code);
  end loop;
  insert into public.game_rooms (code, host_id, max_players, starting_cards, house_rules, team_mode)
    values (new_code, auth.uid(), room_max_players, room_starting_cards, room_rules, room_team_mode)
    returning * into created;
  insert into public.room_players (room_id, player_id, ready) values (created.id, auth.uid(), true);
  return created;
end;
$$;
grant execute on function public.create_room(smallint, smallint, jsonb, boolean) to authenticated;

create or replace function public.start_game_session(
  target_room uuid,
  initial_state jsonb,
  initial_public_state jsonb,
  initial_active_player uuid,
  initial_direction smallint,
  initial_color text,
  initial_discard_pile jsonb
) returns public.game_sessions
language plpgsql security definer set search_path = public as $$
declare created public.game_sessions;
declare room_status text;
begin
  select status into room_status from public.game_rooms where id = target_room for update;
  if room_status is null then raise exception 'room not found'; end if;
  if room_status not in ('lobby', 'complete') then raise exception 'game is already in progress'; end if;
  insert into public.game_sessions (room_id, version, status, active_player_id, direction, current_color, discard_pile, draw_pile, public_state)
    values (target_room, 0, 'playing', initial_active_player, initial_direction, initial_color, initial_discard_pile, '[]'::jsonb, initial_public_state)
    returning * into created;
  insert into public.private_game_states(session_id, state) values (created.id, initial_state);
  insert into public.player_hands(session_id, player_id, cards, said_uno)
    select created.id, (player->>'id')::uuid, player->'hand', coalesce((player->>'saidUno')::boolean, false)
    from jsonb_array_elements(initial_state->'players') as rows(player)
    on conflict (session_id, player_id) do update set cards = excluded.cards, said_uno = excluded.said_uno;
  update public.game_rooms set status = 'playing', active_session_id = created.id where id = target_room;
  return created;
end;
$$;

create or replace function public.commit_game_state(
  target_session uuid,
  expected_version bigint,
  next_state jsonb,
  next_public_state jsonb,
  next_status text,
  next_active_player uuid,
  next_direction smallint,
  next_color text,
  next_discard_pile jsonb
) returns public.game_sessions
language plpgsql security definer set search_path = public as $$
declare saved public.game_sessions;
begin
  update public.game_sessions set
    version = version + 1,
    status = next_status,
    active_player_id = next_active_player,
    direction = next_direction,
    current_color = next_color,
    discard_pile = next_discard_pile,
    draw_pile = '[]'::jsonb,
    public_state = next_public_state,
    turn_started_at = now(),
    ended_at = case when next_status = 'complete' then now() else null end
    where id = target_session and version = expected_version
    returning * into saved;
  if saved.id is null then raise exception 'stale game state'; end if;
  update public.private_game_states set state = next_state, updated_at = now() where session_id = target_session;
  if not found then raise exception 'private game state is missing'; end if;
  delete from public.player_hands where session_id = target_session;
  insert into public.player_hands(session_id, player_id, cards, said_uno)
    select target_session, (player->>'id')::uuid, player->'hand', coalesce((player->>'saidUno')::boolean, false)
    from jsonb_array_elements(next_state->'players') as rows(player);
  if next_status = 'complete' then
    update public.game_rooms set status = 'complete' where id = saved.room_id;
  end if;
  return saved;
end;
$$;

revoke all on function public.start_game_session(uuid, jsonb, jsonb, uuid, smallint, text, jsonb) from public, anon, authenticated;
revoke all on function public.commit_game_state(uuid, bigint, jsonb, jsonb, text, uuid, smallint, text, jsonb) from public, anon, authenticated;
revoke all on function public.submit_game_action(uuid, bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.start_game_session(uuid, jsonb, jsonb, uuid, smallint, text, jsonb) to service_role;
grant execute on function public.commit_game_state(uuid, bigint, jsonb, jsonb, text, uuid, smallint, text, jsonb) to service_role;
