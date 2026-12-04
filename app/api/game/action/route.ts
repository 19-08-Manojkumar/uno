import { NextRequest } from "next/server";
import { isSessionAdmin } from "../../../../lib/admin-auth";
import { authorizeRequest, jsonError } from "../../../../lib/supabase-server";
import { playerGameView, publicGameView } from "../../../../lib/online-game";
import { buildRoomActionBroadcast, publishRoomBroadcast } from "../../../../lib/realtime-broadcast";
import {
  activePlayer,
  adminPickCard,
  canDeclareUno,
  canDraw,
  canEndTurn,
  canPlay,
  chooseColor,
  declareUno,
  drawCards,
  endTurn,
  playCard,
  timeoutTurn,
  type Color,
  type GameState,
} from "../../../../lib/uno-engine";

export const runtime = "nodejs";

type ActionBody = {
  sessionId?: string;
  version?: number;
  actionId?: string;
  action?: "draw" | "play" | "choose_color" | "end_turn" | "declare_uno" | "timeout" | "admin_pick";
  cardId?: string;
  color?: Exclude<Color, "wild">;
};

export async function POST(request: NextRequest) {
  const authorized = await authorizeRequest(request);
  if (!authorized) return jsonError("Supabase sign-in is missing or expired.", 401);
  let body: ActionBody;
  try { body = await request.json(); } catch { return jsonError("Invalid request body."); }
  if (!body.sessionId || typeof body.version !== "number" || !body.action) return jsonError("The game action is incomplete.");

  const { data: session, error: sessionError } = await authorized.admin.from("game_sessions")
    .select("id, room_id, version, turn_started_at").eq("id", body.sessionId).maybeSingle();
  if (sessionError || !session) return jsonError("Game session not found.", 404);
  const { data: room } = await authorized.admin.from("game_rooms").select("team_mode").eq("id", session.room_id).maybeSingle();
  const { data: membership } = await authorized.admin.from("room_players")
    .select("player_id").eq("room_id", session.room_id).eq("player_id", authorized.user.id).maybeSingle();
  if (!membership) return jsonError("You are not a member of this room.", 403);

  const { data: stored, error: stateError } = await authorized.admin.from("private_game_states")
    .select("state").eq("session_id", session.id).single();
  if (stateError || !stored?.state) return jsonError("Game state is unavailable.", 404);
  const current = stored.state as GameState;
  const playerId = authorized.user.id;
  const isAdmin = isSessionAdmin(request.headers.get("cookie"), playerId, current.adminPlayerIds);
  const actionId = typeof body.actionId === "string" && body.actionId.trim() ? body.actionId.trim().slice(0, 80) : undefined;

  if (actionId && current.recentActionIds?.some((entry) => entry.actionId === actionId && entry.actorId === playerId)) {
    return Response.json({
      sessionId: session.id,
      version: session.version,
      turnStartedAt: session.turn_started_at,
      state: playerGameView(current, playerId, room?.team_mode === true, isAdmin),
      deduplicated: true,
      ...(isAdmin ? { adminAccess: true } : {}),
    });
  }

  if (session.version !== body.version) return jsonError("The game has changed. Syncing the latest turn now.", 409);

  const active = activePlayer(current);
  let next: GameState = current;

  if (body.action !== "timeout" && body.action !== "declare_uno" && active?.id !== playerId) {
    return jsonError("It is not your turn.", 403);
  }
  switch (body.action) {
    case "draw":
      if (!canDraw(current, playerId)) return jsonError("You cannot draw right now.", 409);
      next = drawCards(current, 1, playerId);
      break;
    case "admin_pick": {
      if (!isAdmin) return jsonError("Unsupported game action.", 403);
      if (!body.cardId) return jsonError("Choose a card from the deck.");
      const result = adminPickCard(current, playerId, body.cardId);
      if (!result.state) return jsonError(result.error || "That card is not available in the deck.", 409);
      next = result.state;
      break;
    }
    case "play": {
      if (!body.cardId) return jsonError("Choose a card to play.");
      const heldCard = current.players.find((player) => player.id === playerId)?.hand.find((card) => card.id === body.cardId);
      if (!heldCard || !canPlay(heldCard, current, playerId)) {
        return jsonError("That card cannot be played now.", 409);
      }
      const result = playCard(current, body.cardId, undefined, playerId);
      if (!result.state) return jsonError(result.error || "That card cannot be played now.", 409);
      next = result.state;
      break;
    }
    case "choose_color":
      if (!body.color || !["red", "blue", "green", "yellow"].includes(body.color)) return jsonError("Choose a valid UNO color.");
      next = chooseColor(current, playerId, body.color);
      if (next === current) return jsonError("There is no color choice waiting for you.", 409);
      break;
    case "end_turn":
      if (!canEndTurn(current, playerId)) return jsonError("You cannot end this turn yet.", 409);
      next = endTurn(current, playerId);
      break;
    case "declare_uno":
      if (!canDeclareUno(current, playerId)) return jsonError("You cannot call UNO right now.", 409);
      next = declareUno(current, playerId);
      break;
    case "timeout": {
      const elapsedMs = Date.now() - new Date(session.turn_started_at).getTime();
      if (elapsedMs < 12000) return jsonError("The turn timer has not expired yet.", 409);
      if (!active?.id) return jsonError("There is no active player.", 409);
      if (current.pendingColorSelection) {
        const colorPlayer = current.players.find((player) => player.id === current.pendingColorSelection?.playerId);
        const counts = { red: 0, blue: 0, green: 0, yellow: 0 };
        colorPlayer?.hand.forEach((card) => { if (card.color !== "wild") counts[card.color] += 1; });
        let chosen: Exclude<Color, "wild"> = "red";
        for (const color of ["red", "blue", "green", "yellow"] as const) {
          if (counts[color] > counts[chosen]) chosen = color;
        }
        next = chooseColor(current, current.pendingColorSelection.playerId, chosen);
      } else {
        next = timeoutTurn(current, active.id);
      }
      if (next === current) return jsonError("The turn cannot time out yet.", 409);
      break;
    }
    default:
      return jsonError("Unsupported game action.");
  }

  if (isAdmin && !(next.adminPlayerIds ?? []).includes(playerId)) {
    next = { ...next, adminPlayerIds: [...(next.adminPlayerIds ?? []), playerId] };
  }
  if (actionId) {
    const nextActionLog = [...(next.recentActionIds ?? []), { actionId, actorId: playerId, version: session.version + 1 }].slice(-24);
    next = { ...next, recentActionIds: nextActionLog };
  }

  const nextPublicState = publicGameView(next);
  const { data: saved, error: saveError } = await authorized.admin.rpc("commit_game_state", {
    target_session: session.id,
    expected_version: session.version,
    next_state: next,
    next_public_state: nextPublicState,
    next_status: next.status === "won" ? "complete" : "playing",
    next_active_player: next.players[next.turnIndex].id,
    next_direction: next.direction,
    next_color: next.currentColor,
    next_discard_pile: next.discardPile,
  });
  if (saveError || !saved) return jsonError(saveError?.message || "That move was already submitted. Syncing the table.", 409);
  const savedSession = (Array.isArray(saved) ? saved[0] : saved) as { id: string; version: number; turn_started_at: string };

  const broadcast = buildRoomActionBroadcast({
    roomId: session.room_id,
    sessionId: session.id,
    version: savedSession.version,
    turnStartedAt: savedSession.turn_started_at,
    actorId: playerId,
    action: body.action,
    actionId,
    beforeHistoryLength: current.playedHistory.length,
    nextState: next,
  });
  await publishRoomBroadcast(authorized.admin, session.room_id, "game_action", broadcast);

  return Response.json({
    sessionId: session.id,
    version: savedSession.version,
    turnStartedAt: savedSession.turn_started_at,
    state: playerGameView(next, playerId, room?.team_mode === true, isAdmin),
    ...(isAdmin ? { adminAccess: true } : {}),
  });
}
