import { NextRequest } from "next/server";
import { isSessionAdmin } from "../../../../lib/admin-auth";
import { authorizeRequest, jsonError } from "../../../../lib/supabase-server";
import { playerGameView } from "../../../../lib/online-game";
import type { GameState } from "../../../../lib/uno-engine";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const startedMs = performance.now();
  const authorized = await authorizeRequest(request);
  if (!authorized) return jsonError("Supabase sign-in is missing or expired.", 401);
  const roomId = request.nextUrl.searchParams.get("roomId");
  if (!roomId) return jsonError("A room id is required.");

  const [memberRes, roomRes] = await Promise.all([
    authorized.admin
      .from("room_players")
      .select("room_id")
      .eq("room_id", roomId)
      .eq("player_id", authorized.user.id)
      .maybeSingle(),
    authorized.admin
      .from("game_rooms")
      .select("active_session_id, team_mode")
      .eq("id", roomId)
      .maybeSingle(),
  ]);

  if (!memberRes.data) return jsonError("You are not a member of this room.", 403);
  const room = roomRes.data;
  if (!room?.active_session_id) return Response.json({ state: null });

  const [sessionRes, stateRes] = await Promise.all([
    authorized.admin
      .from("game_sessions")
      .select("id, version, status, turn_started_at")
      .eq("id", room.active_session_id)
      .maybeSingle(),
    authorized.admin
      .from("private_game_states")
      .select("state")
      .eq("session_id", room.active_session_id)
      .single(),
  ]);

  if (sessionRes.error || !sessionRes.data) return jsonError("The active game could not be loaded.", 404);
  if (stateRes.error || !stateRes.data?.state) return jsonError("The active game state is unavailable.", 404);

  const session = sessionRes.data;
  const canonical = stateRes.data.state as GameState;
  const isAdmin = isSessionAdmin(request.headers.get("cookie"), authorized.user.id, canonical.adminPlayerIds);
  const serverMs = Math.round(performance.now() - startedMs);

  return Response.json(
    {
      sessionId: session.id,
      version: session.version,
      turnStartedAt: session.turn_started_at,
      state: playerGameView(canonical, authorized.user.id, room.team_mode, isAdmin),
      serverMs,
      ...(isAdmin ? { adminAccess: true } : {}),
    },
    { headers: { "Server-Timing": `state;dur=${serverMs}` } },
  );
}
