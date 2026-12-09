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
  chooseHandSwapTarget,
  confirmHandRotation,
  declareUno,
  drawCards,
  endTurn,
  keepHand,
  playCard,
  skipHandRotation,
  timeoutTurn,
  type Color,
  type GameState,
} from "../../../../lib/uno-engine";

export const runtime = "nodejs";

type ActionBody = {
  sessionId?: string;
  version?: number;
  actionId?: string;
  action?:
    | "draw"
    | "play"
    | "choose_color"
    | "choose_hand_swap"
    | "choose_hand_swap_target"
    | "keep_hand"
    | "confirm_hand_rotation"
    | "skip_hand_rotation"
    | "end_turn"
    | "declare_uno"
    | "timeout"
    | "admin_pick";
  cardId?: string;
  color?: Exclude<Color, "wild">;
  targetPlayerId?: string;
};

type ActionContextRow = {
  session_id: string;
  room_id: string;
  version: number;
  turn_started_at: string;
  team_mode: boolean;
  is_member: boolean;
  state: GameState;
};

async function loadActionContext(
  admin: NonNullable<Awaited<ReturnType<typeof authorizeRequest>>>["admin"],
  sessionId: string,
  playerId: string,
): Promise<{ context?: ActionContextRow; error?: Response }> {
  // Single-round-trip path when migration 202612070001_twenty_five_players is applied.
  if (typeof admin.rpc === "function") {
    const rpcResult = await admin.rpc("get_game_action_context", {
      target_session: sessionId,
      actor_id: playerId,
    });
    if (!rpcResult.error && rpcResult.data) {
      const row = (Array.isArray(rpcResult.data) ? rpcResult.data[0] : rpcResult.data) as Partial<ActionContextRow>;
      if (row && row.session_id && row.state) {
        if (!row.is_member) return { error: jsonError("You are not a member of this room.", 403) };
        return { context: row as ActionContextRow };
      }
      if (!row || !row.session_id) return { error: jsonError("Game session not found.", 404) };
    }
  }

  // Fallback for mocked unit tests or pre-migration databases (parallelized rather than 4 serial queries).
  const { data: session, error: sessionError } = await admin
    .from("game_sessions")
    .select("id, room_id, version, turn_started_at")
    .eq("id", sessionId)
    .maybeSingle();
  if (sessionError || !session) return { error: jsonError("Game session not found.", 404) };

  const [roomRes, memberRes, stateRes] = await Promise.all([
    admin.from("game_rooms").select("team_mode").eq("id", session.room_id).maybeSingle(),
    admin.from("room_players").select("player_id").eq("room_id", session.room_id).eq("player_id", playerId).maybeSingle(),
    admin.from("private_game_states").select("state").eq("session_id", session.id).single(),
  ]);

  if (!memberRes.data) return { error: jsonError("You are not a member of this room.", 403) };
  if (stateRes.error || !stateRes.data?.state) return { error: jsonError("Game state is unavailable.", 404) };

  return {
    context: {
      session_id: session.id,
      room_id: session.room_id,
      version: session.version,
      turn_started_at: session.turn_started_at,
      team_mode: roomRes.data?.team_mode === true,
      is_member: true,
      state: stateRes.data.state as GameState,
    },
  };
}

export async function POST(request: NextRequest) {
  const startedMs = performance.now();
  const authorized = await authorizeRequest(request);
  if (!authorized) return jsonError("Supabase sign-in is missing or expired.", 401);
  let body: ActionBody;
  try { body = await request.json(); } catch { return jsonError("Invalid request body."); }
  if (!body.sessionId || typeof body.version !== "number" || !body.action) return jsonError("The game action is incomplete.");

  const loaded = await loadActionContext(authorized.admin, body.sessionId, authorized.user.id);
  if (loaded.error || !loaded.context) return loaded.error ?? jsonError("Game session not found.", 404);

  const session = {
    id: loaded.context.session_id,
    room_id: loaded.context.room_id,
    version: loaded.context.version,
    turn_started_at: loaded.context.turn_started_at,
  };
  const teamMode = loaded.context.team_mode === true;
  const current = loaded.context.state;
  const playerId = authorized.user.id;
  const isAdmin = isSessionAdmin(request.headers.get("cookie"), playerId, current.adminPlayerIds);
  const actionId = typeof body.actionId === "string" && body.actionId.trim() ? body.actionId.trim().slice(0, 80) : undefined;

  if (actionId && current.recentActionIds?.some((entry) => entry.actionId === actionId && entry.actorId === playerId)) {
    const serverMs = Math.round(performance.now() - startedMs);
    return Response.json(
      {
        sessionId: session.id,
        version: session.version,
        turnStartedAt: session.turn_started_at,
        state: playerGameView(current, playerId, teamMode, isAdmin),
        deduplicated: true,
        serverMs,
        ...(isAdmin ? { adminAccess: true } : {}),
      },
      { headers: { "Server-Timing": `action;dur=${serverMs}` } },
    );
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
    case "choose_hand_swap_target":
    case "choose_hand_swap": {
      if (!body.targetPlayerId) return jsonError("Choose another active player to swap hands with.", 400);
      const result = chooseHandSwapTarget(current, playerId, body.targetPlayerId);
      if (!result.state) return jsonError(result.error || "That hand swap cannot be completed.", 409);
      next = result.state;
      break;
    }
    case "keep_hand": {
      const result = keepHand(current, playerId);
      if (!result.state) return jsonError(result.error || "There is no hand swap waiting for you.", 409);
      next = result.state;
      break;
    }
    case "confirm_hand_rotation": {
      const result = confirmHandRotation(current, playerId);
      if (!result.state) return jsonError(result.error || "There is no hand rotation waiting for you.", 409);
      next = result.state;
      break;
    }
    case "skip_hand_rotation": {
      const result = skipHandRotation(current, playerId);
      if (!result.state) return jsonError(result.error || "There is no hand rotation waiting for you.", 409);
      next = result.state;
      break;
    }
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

  const serverMs = Math.round(performance.now() - startedMs);
  return Response.json(
    {
      sessionId: session.id,
      version: savedSession.version,
      turnStartedAt: savedSession.turn_started_at,
      state: playerGameView(next, playerId, teamMode, isAdmin),
      serverMs,
      ...(isAdmin ? { adminAccess: true } : {}),
    },
    { headers: { "Server-Timing": `action;dur=${serverMs}` } },
  );
}
