-- Expand UNO Arena to support 2-25 player tables, faster single-round-trip action context, and clean reconnect handling.

do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.game_rooms'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%max_players%'
  loop
    execute format('alter table public.game_rooms drop constraint if exists %I', c.conname);
  end loop;
end $$;

alter table public.game_rooms
  add constraint game_rooms_max_players_check check (max_players between 2 and 25);

drop function if exists public.create_room(smallint, smallint);
drop function if exists public.create_room(smallint, smallint, jsonb, boolean);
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
  if room_max_players not between 2 and 25 then raise exception 'player count must be 2 to 25'; end if;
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
  insert into public.room_players (room_id, player_id, ready, connected) values (created.id, auth.uid(), true, true);
  return created;
end;
$$;
grant execute on function public.create_room(smallint, smallint, jsonb, boolean) to authenticated;

create or replace function public.join_room(room_code text)
returns public.game_rooms language plpgsql security definer set search_path = public as $$
declare found_room public.game_rooms;
declare member_count integer;
declare already_member boolean;
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;
  select * into found_room
    from public.game_rooms
    where code = upper(trim(room_code))
      and expires_at > now()
    for update;
  if found_room.id is null then raise exception 'room not found'; end if;

  select exists (
    select 1 from public.room_players where room_id = found_room.id and player_id = auth.uid()
  ) into already_member;

  -- Existing seated members can safely reconnect to their seat in both lobby and active play, even at 25/25.
  if already_member then
    if found_room.status not in ('lobby', 'playing') then
      raise exception 'this room has already ended';
    end if;
    update public.room_players
      set connected = true, last_seen_at = now()
      where room_id = found_room.id and player_id = auth.uid();
    return found_room;
  end if;

  if found_room.status <> 'lobby' then raise exception 'room not found or already started'; end if;
  select count(*) into member_count from public.room_players where room_id = found_room.id;
  if member_count >= least(found_room.max_players, 25) then raise exception 'Room is full'; end if;

  insert into public.player_profiles (id, username) values (auth.uid(), 'Player') on conflict (id) do nothing;
  insert into public.room_players (room_id, player_id, connected)
    values (found_room.id, auth.uid(), true)
    on conflict (room_id, player_id) do update set connected = true, last_seen_at = now();
  return found_room;
end;
$$;
grant execute on function public.join_room(text) to authenticated;

create or replace function public.get_game_action_context(
  target_session uuid,
  actor_id uuid
) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'session_id', s.id,
    'room_id', s.room_id,
    'version', s.version,
    'turn_started_at', s.turn_started_at,
    'team_mode', r.team_mode,
    'max_players', r.max_players,
    'is_member', exists (
      select 1 from public.room_players rp
      where rp.room_id = s.room_id and rp.player_id = actor_id
    ),
    'state', p.state
  )
  from public.game_sessions s
  join public.game_rooms r on r.id = s.room_id
  join public.private_game_states p on p.session_id = s.id
  where s.id = target_session;
$$;
revoke all on function public.get_game_action_context(uuid, uuid) from public, anon, authenticated;
grant execute on function public.get_game_action_context(uuid, uuid) to service_role;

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
  if next_status = 'complete' then
    update public.game_rooms set status = 'complete' where id = saved.room_id;
  end if;
  return saved;
end;
$$;
revoke all on function public.commit_game_state(uuid, bigint, jsonb, jsonb, text, uuid, smallint, text, jsonb) from public, anon, authenticated;
grant execute on function public.commit_game_state(uuid, bigint, jsonb, jsonb, text, uuid, smallint, text, jsonb) to service_role;

notify pgrst, 'reload schema';
