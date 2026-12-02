-- UNO Arena persistence layer.
-- Enable anonymous auth in Supabase Auth for guest play. The browser never receives
-- the service-role key; all writes below are guarded by auth.uid().

create extension if not exists pgcrypto;

create table if not exists public.player_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null check (char_length(username) between 2 and 18),
  avatar text not null default '🦊',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.game_rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[A-Z0-9]{6}$'),
  host_id uuid not null references public.player_profiles(id),
  max_players smallint not null default 4 check (max_players between 2 and 4),
  starting_cards smallint not null default 7 check (starting_cards between 5 and 9),
  status text not null default 'lobby' check (status in ('lobby', 'playing', 'complete', 'expired')),
  public_state jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '12 hours')
);

create table if not exists public.room_players (
  room_id uuid not null references public.game_rooms(id) on delete cascade,
  player_id uuid not null references public.player_profiles(id) on delete cascade,
  ready boolean not null default false,
  connected boolean not null default true,
  joined_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  primary key (room_id, player_id)
);

create table if not exists public.game_sessions (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.game_rooms(id) on delete cascade,
  version bigint not null default 0,
  status text not null default 'playing',
  active_player_id uuid references public.player_profiles(id),
  direction smallint not null default 1 check (direction in (-1, 1)),
  current_color text not null default 'red',
  discard_pile jsonb not null default '[]'::jsonb,
  draw_pile jsonb not null default '[]'::jsonb,
  started_at timestamptz not null default now(),
  ended_at timestamptz
);

create table if not exists public.player_hands (
  session_id uuid not null references public.game_sessions(id) on delete cascade,
  player_id uuid not null references public.player_profiles(id) on delete cascade,
  cards jsonb not null default '[]'::jsonb,
  said_uno boolean not null default false,
  primary key (session_id, player_id)
);

create table if not exists public.game_history (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.game_sessions(id) on delete cascade,
  actor_id uuid references public.player_profiles(id),
  action text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists room_players_player_idx on public.room_players(player_id);
create index if not exists game_sessions_room_idx on public.game_sessions(room_id, version desc);
create index if not exists game_history_session_idx on public.game_history(session_id, created_at desc);

alter table public.player_profiles enable row level security;
alter table public.game_rooms enable row level security;
alter table public.room_players enable row level security;
alter table public.game_sessions enable row level security;
alter table public.player_hands enable row level security;
alter table public.game_history enable row level security;

create or replace function public.is_room_member(target_room uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.room_players where room_id = target_room and player_id = auth.uid());
$$;

create policy "profiles are visible to authenticated players" on public.player_profiles for select to authenticated using (true);
create policy "players manage their own profile" on public.player_profiles for all to authenticated using (id = auth.uid()) with check (id = auth.uid());
create policy "members can view rooms" on public.game_rooms for select to authenticated using (public.is_room_member(id) or host_id = auth.uid());
create policy "members can view room players" on public.room_players for select to authenticated using (public.is_room_member(room_id) or player_id = auth.uid());
create policy "members can view public session state" on public.game_sessions for select to authenticated using (public.is_room_member(room_id));
create policy "members can view their own hand" on public.player_hands for select to authenticated using (player_id = auth.uid() and exists (select 1 from public.game_sessions s where s.id = session_id and public.is_room_member(s.room_id)));
create policy "members can view history" on public.game_history for select to authenticated using (exists (select 1 from public.game_sessions s where s.id = session_id and public.is_room_member(s.room_id)));

create or replace function public.create_room(room_max_players smallint default 4, room_starting_cards smallint default 7)
returns public.game_rooms language plpgsql security definer set search_path = public as $$
declare created public.game_rooms;
declare new_code text;
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;
  insert into public.player_profiles (id, username) values (auth.uid(), 'Player') on conflict (id) do nothing;
  loop
    new_code := upper(substr(encode(gen_random_bytes(8), 'hex'), 1, 6));
    exit when not exists (select 1 from public.game_rooms where code = new_code);
  end loop;
  insert into public.game_rooms (code, host_id, max_players, starting_cards) values (new_code, auth.uid(), room_max_players, room_starting_cards) returning * into created;
  insert into public.room_players (room_id, player_id, ready) values (created.id, auth.uid(), true);
  return created;
end;
$$;

create or replace function public.join_room(room_code text)
returns public.game_rooms language plpgsql security definer set search_path = public as $$
declare found_room public.game_rooms;
declare member_count integer;
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;
  select * into found_room from public.game_rooms where code = upper(trim(room_code)) and status = 'lobby' and expires_at > now() for update;
  if not found_room.id is not null then raise exception 'room not found or already started'; end if;
  select count(*) into member_count from public.room_players where room_id = found_room.id;
  if member_count >= found_room.max_players then raise exception 'room is full'; end if;
  insert into public.player_profiles (id, username) values (auth.uid(), 'Player') on conflict (id) do nothing;
  insert into public.room_players (room_id, player_id) values (found_room.id, auth.uid()) on conflict do nothing;
  return found_room;
end;
$$;

-- State-changing moves belong behind a single transactional RPC. The application
-- should validate card ownership, turn ownership, matching rules, and version in
-- this function, then update public state and the actor's private hand together.
-- Keeping the version check here prevents duplicate or simultaneous submissions.
create or replace function public.submit_game_action(target_session uuid, expected_version bigint, action_name text, action_payload jsonb)
returns public.game_sessions language plpgsql security definer set search_path = public as $$
declare updated_session public.game_sessions;
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;
  update public.game_sessions s set version = s.version + 1
    where s.id = target_session
      and s.version = expected_version
      and public.is_room_member(s.room_id)
      and (s.active_player_id = auth.uid() or action_name in ('declare_uno', 'refresh'))
  returning * into updated_session;
  if updated_session.id is null then raise exception 'stale state or invalid turn'; end if;
  insert into public.game_history(session_id, actor_id, action, payload) values (target_session, auth.uid(), action_name, action_payload);
  return updated_session;
end;
$$;

grant execute on function public.create_room(smallint, smallint) to authenticated;
grant execute on function public.join_room(text) to authenticated;
grant execute on function public.submit_game_action(uuid, bigint, text, jsonb) to authenticated;

alter publication supabase_realtime add table public.game_rooms, public.room_players, public.game_sessions, public.player_hands, public.game_history;
