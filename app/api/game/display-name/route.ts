import { NextRequest } from "next/server";
import {
  buildAdminCookieHeader,
  isAdminSecretMatch,
  isHttpsRequest,
  isSessionAdmin,
} from "../../../../lib/admin-auth";
import { authorizeRequest, jsonError } from "../../../../lib/supabase-server";
import { playerGameView, publicGameView } from "../../../../lib/online-game";
import { buildRoomActionBroadcast, publishRoomBroadcast } from "../../../../lib/realtime-broadcast";
import type { GameState } from "../../../../lib/uno-engine";

export const runtime = "nodejs";

type DisplayNameBody = {
  sessionId?: string;
  input?: string;
};

export async function POST(request: NextRequest) {
  let body: DisplayNameBody;
  try { body = await request.json(); } catch { return jsonError("Invalid request body."); }
  if (typeof body.input !== "string") return jsonError("Please enter a display name.");

  const cookieHeader = request.headers.get("cookie");
  const secure = isHttpsRequest(request.headers, request.nextUrl.protocol);

  // Offline / local bot practice mode (or unauthenticated profile check without an online session).
  if (!body.sessionId) {
    const authorized = request.headers.get("authorization") ? await authorizeRequest(request) : null;
    const viewerId = authorized?.user.id ?? "local";
    if (isAdminSecretMatch(body.input)) {
      const cookie = buildAdminCookieHeader(viewerId, secure);
      const headers = new Headers();
      if (cookie) headers.append("Set-Cookie", cookie);
      return Response.json({ mode: "unlocked", adminAccess: true }, { headers });
    }
    const cleaned = body.input.trim().slice(0, 18);
    if (cleaned.length < 2) return jsonError("Display name must be at least 2 characters.");
    return Response.json({ mode: "profile", updatedName: cleaned });
  }

  // Live online Supabase session flow.
  const authorized = await authorizeRequest(request);
  if (!authorized) return jsonError("Supabase sign-in is missing or expired.", 401);
  const playerId = authorized.user.id;

  const { data: session, error: sessionError } = await authorized.admin.from("game_sessions")
    .select("id, room_id, version, status, turn_started_at").eq("id", body.sessionId).maybeSingle();
  if (sessionError || !session) return jsonError("Game session not found.", 404);
  const { data: room } = await authorized.admin.from("game_rooms").select("team_mode").eq("id", session.room_id).maybeSingle();
  const { data: membership } = await authorized.admin.from("room_players")
    .select("player_id").eq("room_id", session.room_id).eq("player_id", playerId).maybeSingle();
  if (!membership) return jsonError("You are not a member of this room.", 403);

  const { data: stored, error: stateError } = await authorized.admin.from("private_game_states")
    .select("state").eq("session_id", session.id).single();
  if (stateError || !stored?.state) return jsonError("Game state is unavailable.", 404);
  const canonical = stored.state as GameState;

  if (isAdminSecretMatch(body.input)) {
    const existingAdmins = canonical.adminPlayerIds ?? [];
    const nextCanonical: GameState = existingAdmins.includes(playerId)
      ? canonical
      : { ...canonical, adminPlayerIds: [...existingAdmins, playerId] };

    if (nextCanonical !== canonical) {
      await authorized.admin.from("private_game_states")
        .update({ state: nextCanonical, updated_at: new Date().toISOString() })
        .eq("session_id", session.id);
    }

    const cookie = buildAdminCookieHeader(playerId, secure);
    const headers = new Headers();
    if (cookie) headers.append("Set-Cookie", cookie);

    return Response.json({
      mode: "unlocked",
      adminAccess: true,
      sessionId: session.id,
      version: session.version,
      turnStartedAt: session.turn_started_at,
      state: playerGameView(nextCanonical, playerId, room?.team_mode === true, true),
    }, { headers });
  }

  // Regular display-name update path (behaves genuinely like a normal rename popup).
  const cleaned = body.input.trim().slice(0, 18);
  if (cleaned.length < 2) return jsonError("Display name must be at least 2 characters.");

  const { error: profileError } = await authorized.admin.from("player_profiles")
    .update({ username: cleaned }).eq("id", playerId);
  if (profileError) return jsonError("Could not update display name: " + profileError.message, 500);

  const stillAdmin = isSessionAdmin(cookieHeader, playerId, canonical.adminPlayerIds);
  const oldName = canonical.players.find((p) => p.id === playerId)?.name;
  const nextState: GameState = {
    ...canonical,
    players: canonical.players.map((p) => (p.id === playerId ? { ...p, name: cleaned } : p)),
    lastAction: oldName && oldName !== cleaned ? `${oldName} changed name to ${cleaned}.` : canonical.lastAction,
  };

  const nextPublicState = publicGameView(nextState);
  const { data: saved } = await authorized.admin.rpc("commit_game_state", {
    target_session: session.id,
    expected_version: session.version,
    next_state: nextState,
    next_public_state: nextPublicState,
    next_status: nextState.status === "won" ? "complete" : "playing",
    next_active_player: nextState.players[nextState.turnIndex].id,
    next_direction: nextState.direction,
    next_color: nextState.currentColor,
    next_discard_pile: nextState.discardPile,
  });

  if (!saved) {
    // Fallback without failing rename if another player's turn raced cleanly; client will pick up profile on sync.
    return Response.json({
      mode: "profile",
      updatedName: cleaned,
      sessionId: session.id,
      version: session.version,
      turnStartedAt: session.turn_started_at,
      state: playerGameView(nextState, playerId, room?.team_mode === true, stillAdmin),
      ...(stillAdmin ? { adminAccess: true } : {}),
    });
  }

  const savedSession = (Array.isArray(saved) ? saved[0] : saved) as { id: string; version: number; turn_started_at: string };
  await publishRoomBroadcast(
    authorized.admin,
    session.room_id,
    "game_action",
    buildRoomActionBroadcast({
      roomId: session.room_id,
      sessionId: session.id,
      version: savedSession.version,
      turnStartedAt: savedSession.turn_started_at,
      actorId: playerId,
      action: "display_name",
      beforeHistoryLength: canonical.playedHistory.length,
      nextState,
    }),
  );
  return Response.json({
    mode: "profile",
    updatedName: cleaned,
    sessionId: session.id,
    version: savedSession.version,
    turnStartedAt: savedSession.turn_started_at,
    state: playerGameView(nextState, playerId, room?.team_mode === true, stillAdmin),
    ...(stillAdmin ? { adminAccess: true } : {}),
  });
}
