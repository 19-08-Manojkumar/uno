import type { AuthorizedRequest } from "./supabase-server";
import type { Card, GameState } from "./uno-engine";

export type BroadcastGameActionKind =
  | "draw"
  | "play"
  | "choose_color"
  | "end_turn"
  | "declare_uno"
  | "timeout"
  | "admin_pick"
  | "display_name";

export type BroadcastPlayerSummary = {
  id: string;
  name: string;
  avatar: string;
  cardCount: number;
  saidUno: boolean;
  connected?: boolean;
  eliminated?: boolean;
  placement?: number;
};

/** Strictly public, card-safe event pushed over Supabase Realtime Broadcast room:{roomId}. */
export type RoomActionBroadcast = {
  type: "game_action";
  actionId?: string;
  actorId: string;
  action: BroadcastGameActionKind;
  roomId: string;
  sessionId: string;
  version: number;
  turnStartedAt: string;
  status: GameState["status"];
  winnerId?: string;
  turnIndex: number;
  activePlayerId: string;
  direction: GameState["direction"];
  currentColor: GameState["currentColor"];
  pendingDraw: number;
  pendingKind?: GameState["pendingKind"];
  pendingColorSelection?: GameState["pendingColorSelection"];
  unoPendingPlayerId?: string;
  lastPlayerId?: string;
  topDiscard?: Card;
  discardCount: number;
  recentDiscards: Card[];
  playedCardsDelta: Card[];
  drawPileCount: number;
  lastAction: string;
  players: BroadcastPlayerSummary[];
};

export type RoomStartBroadcast = {
  type: "game_started";
  roomId: string;
  sessionId: string;
  version: number;
  turnStartedAt: string;
  actorId: string;
};

export type RoomPlayersBroadcast = {
  type: "room_players";
  roomId: string;
  actorId: string;
};

export function roomChannelName(roomId: string): string {
  return `room:${roomId}`;
}

function summarizePlayers(players: GameState["players"]): BroadcastPlayerSummary[] {
  return players.map((player) => ({
    id: player.id,
    name: player.name,
    avatar: player.avatar,
    cardCount: player.hand.length,
    saidUno: player.saidUno,
    connected: player.connected,
    eliminated: player.eliminated,
    placement: player.placement,
  }));
}

export function buildRoomActionBroadcast(params: {
  roomId: string;
  sessionId: string;
  version: number;
  turnStartedAt: string;
  actorId: string;
  action: BroadcastGameActionKind;
  actionId?: string;
  beforeHistoryLength: number;
  nextState: GameState;
}): RoomActionBroadcast {
  const { roomId, sessionId, version, turnStartedAt, actorId, action, actionId, beforeHistoryLength, nextState } = params;
  const active = nextState.players[nextState.turnIndex];
  const playedCardsDelta = nextState.playedHistory.slice(Math.max(0, beforeHistoryLength));
  return {
    type: "game_action",
    actionId,
    actorId,
    action,
    roomId,
    sessionId,
    version,
    turnStartedAt,
    status: nextState.status,
    winnerId: nextState.winnerId,
    turnIndex: nextState.turnIndex,
    activePlayerId: active?.id ?? "",
    direction: nextState.direction,
    currentColor: nextState.currentColor,
    pendingDraw: nextState.pendingDraw,
    pendingKind: nextState.pendingKind,
    pendingColorSelection: nextState.pendingColorSelection ? { ...nextState.pendingColorSelection } : undefined,
    unoPendingPlayerId: nextState.unoPendingPlayerId,
    lastPlayerId: nextState.lastPlayerId,
    topDiscard: nextState.discardPile[nextState.discardPile.length - 1],
    discardCount: nextState.discardPile.length,
    recentDiscards: nextState.playedHistory.slice(-3),
    playedCardsDelta,
    drawPileCount: nextState.drawPile.length,
    lastAction: nextState.lastAction,
    players: summarizePlayers(nextState.players),
  };
}

export function buildRoomStartBroadcast(params: {
  roomId: string;
  sessionId: string;
  version: number;
  turnStartedAt: string;
  actorId: string;
}): RoomStartBroadcast {
  return {
    type: "game_started",
    roomId: params.roomId,
    sessionId: params.sessionId,
    version: params.version,
    turnStartedAt: params.turnStartedAt,
    actorId: params.actorId,
  };
}

/**
 * Publishes an authoritative server Broadcast to room:{roomId} over Supabase Realtime HTTP API
 * so Vercel serverless invocations push updates immediately without holding a persistent WebSocket.
 */
export async function publishRoomBroadcast(
  admin: AuthorizedRequest["admin"],
  roomId: string,
  eventName: "game_action" | "game_started" | "room_players",
  payload: RoomActionBroadcast | RoomStartBroadcast | RoomPlayersBroadcast,
): Promise<void> {
  const topic = roomChannelName(roomId);
  const channel = admin.channel(topic);
  try {
    const result = await channel.httpSend(eventName, payload);
    if (result.success) return;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!message.includes("404")) return;
  } finally {
    await admin.removeChannel(channel).catch(() => {});
  }

  // Fallback for Realtime servers prior to v2.97.0 where per-event httpSend returns 404.
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !secretKey) return;
  try {
    await fetch(`${url.replace(/\/+$/, "")}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: {
        apikey: secretKey,
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messages: [{ topic, event: eventName, payload }],
      }),
    });
  } catch {
    // Non-fatal: canonical database state & postgres_changes remain active as fallback.
  }
}
