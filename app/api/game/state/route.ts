import { NextRequest } from "next/server";
import { isSessionAdmin } from "../../../../lib/admin-auth";
import { authorizeRequest, jsonError } from "../../../../lib/supabase-server";
import { playerGameView } from "../../../../lib/online-game";
import type { GameState } from "../../../../lib/uno-engine";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const authorized = await authorizeRequest(request);
  if (!authorized) return jsonError("Supabase sign-in is missing or expired.", 401);
  const roomId = request.nextUrl.searchParams.get("roomId");
  if (!roomId) return jsonError("A room id is required.");

  const { data: membership } = await authorized.admin
    .from("room_players").select("room_id").eq("room_id", roomId).eq("player_id", authorized.user.id).maybeSingle();
  if (!membership) return jsonError("You are not a member of this room.", 403);

  const { data: room } = await authorized.admin
    .from("game_rooms").select("active_session_id, team_mode").eq("id", roomId).maybeSingle();
  if (!room?.active_session_id) return Response.json({ state: null });

  const { data: session, error: sessionError } = await authorized.admin
    .from("game_sessions").select("id, version, status, turn_started_at").eq("id", room.active_session_id).maybeSingle();
  if (sessionError || !session) return jsonError("The active game could not be loaded.", 404);
  const { data: privateState, error: stateError } = await authorized.admin
    .from("private_game_states").select("state").eq("session_id", session.id).single();
  if (stateError || !privateState?.state) return jsonError("The active game state is unavailable.", 404);

  const canonical = privateState.state as GameState;
  const isAdmin = isSessionAdmin(request.headers.get("cookie"), authorized.user.id, canonical.adminPlayerIds);

  return Response.json({
    sessionId: session.id,
    version: session.version,
    turnStartedAt: session.turn_started_at,
    state: playerGameView(canonical, authorized.user.id, room.team_mode, isAdmin),
    ...(isAdmin ? { adminAccess: true } : {}),
  });
}
