import { NextRequest } from "next/server";
import { isSessionAdmin } from "../../../../lib/admin-auth";
import { authorizeRequest, jsonError } from "../../../../lib/supabase-server";
import { MAX_ROOM_PLAYERS, MIN_ROOM_PLAYERS, ROOM_FULL_MESSAGE, playerGameView, publicGameView } from "../../../../lib/online-game";
import { buildRoomStartBroadcast, publishRoomBroadcast } from "../../../../lib/realtime-broadcast";
import { DEFAULT_RULES, startGame, type GameState } from "../../../../lib/uno-engine";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  const authorized = await authorizeRequest(request);
  if (!authorized) return jsonError("Supabase sign-in is missing or expired.", 401);
  let body: { roomId?: string };
  try { body = await request.json(); } catch { return jsonError("Invalid request body."); }
  if (!body.roomId) return jsonError("A room id is required.");

  const { data: room, error: roomError } = await authorized.admin.from("game_rooms")
    .select("id, host_id, max_players, starting_cards, house_rules, team_mode, status")
    .eq("id", body.roomId).maybeSingle();
  if (roomError || !room) return jsonError("Room not found.", 404);
  if (room.host_id !== authorized.user.id) return jsonError("Only the host can start this game.", 403);
  if (room.status !== "lobby" && room.status !== "complete") return jsonError("This game is already in progress.", 409);

  const { data: seats, error: seatsError } = await authorized.admin.from("room_players")
    .select("player_id, joined_at").eq("room_id", room.id).order("joined_at", { ascending: true });
  if (seatsError || !seats || seats.length < MIN_ROOM_PLAYERS) return jsonError("At least two players must join before the host can start.");
  const roomLimit = Math.max(MIN_ROOM_PLAYERS, Math.min(MAX_ROOM_PLAYERS, Number(room.max_players) || MAX_ROOM_PLAYERS));
  if (seats.length > roomLimit) return jsonError(`${ROOM_FULL_MESSAGE}: limit is ${roomLimit} players.`, 409);

  const ids = seats.map((seat) => seat.player_id);
  const { data: profiles, error: profilesError } = await authorized.admin.from("player_profiles")
    .select("id, username, avatar").in("id", ids);
  if (profilesError || !profiles || profiles.length !== ids.length) return jsonError("A player profile is missing.", 409);
  let players = seats.map((seat) => {
    const profile = profiles.find((item) => item.id === seat.player_id)!;
    return { id: profile.id, name: profile.username, avatar: profile.avatar, connected: true };
  });
  if (room.team_mode && players.length === 4) {
    players = [players[0], players[2], players[1], players[3]];
  }

  const isAdmin = isSessionAdmin(request.headers.get("cookie"), authorized.user.id);
  let initial: GameState;
  try {
    initial = startGame(players, room.starting_cards, { ...DEFAULT_RULES, ...(room.house_rules || {}) });
    if (isAdmin) initial = { ...initial, adminPlayerIds: [authorized.user.id] };
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Could not start the game.");
  }
  const publicState = publicGameView(initial);
  const { data: session, error } = await authorized.admin.rpc("start_game_session", {
    target_room: room.id,
    initial_state: initial,
    initial_public_state: publicState,
    initial_active_player: initial.players[initial.turnIndex].id,
    initial_direction: initial.direction,
    initial_color: initial.currentColor,
    initial_discard_pile: initial.discardPile,
  });
  if (error || !session) return jsonError(error?.message || "Could not create the game session.", 500);
  const createdSession = (Array.isArray(session) ? session[0] : session) as { id: string; version: number; turn_started_at: string };

  await publishRoomBroadcast(
    authorized.admin,
    room.id,
    "game_started",
    buildRoomStartBroadcast({
      roomId: room.id,
      sessionId: createdSession.id,
      version: createdSession.version,
      turnStartedAt: createdSession.turn_started_at,
      actorId: authorized.user.id,
    }),
  );

  return Response.json({
    sessionId: createdSession.id,
    version: createdSession.version,
    turnStartedAt: createdSession.turn_started_at,
    state: playerGameView(initial, authorized.user.id, room.team_mode, isAdmin),
    ...(isAdmin ? { adminAccess: true } : {}),
  });
}
