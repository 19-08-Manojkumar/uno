import type { AuthorizedRequest } from "./supabase-server";
import type { Card, GameState } from "./uno-engine";

export type BroadcastGameActionKind =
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
  pendingHandSwap?: GameState["pendingHandSwap"];
  pendingHandRotation?: GameState["pendingHandRotation"];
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

export type TableReactionKind = "emoji" | "sticker" | "text";

/** Ephemeral card-safe emoji, sticker, or quick-chat broadcast over room:{roomId}. */
export type TableReactionBroadcast = {
  type: "table_reaction";
  reactionId: string;
  roomId: string;
  actorId: string;
  actorName: string;
  actorAvatar: string;
  targetId?: string;
  targetName?: string;
  kind: TableReactionKind;
  content: string;
  stickerId?: string;
  createdAt: number;
};

export function roomChannelName(roomId: string): string {
  return `room:${roomId}`;
}

export function sanitizeReactionContent(raw: string, maxLength = 32): string {
  return raw
    .replace(/<\/?[a-zA-Z!/?][^>]*>/g, "")
    .replace(/[\u0000-\u001F\u007F<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function buildTableReactionBroadcast(params: {
  roomId: string;
  actorId: string;
  actorName: string;
  actorAvatar: string;
  targetId?: string;
  targetName?: string;
  kind: TableReactionKind;
  content: string;
  stickerId?: string;
  reactionId?: string;
  createdAt?: number;
}): TableReactionBroadcast {
  const targetId = typeof params.targetId === "string" && params.targetId.trim()
    ? params.targetId.trim().slice(0, 64)
    : undefined;
  const targetName = targetId && typeof params.targetName === "string" && params.targetName.trim()
    ? sanitizeReactionContent(params.targetName, 18) || undefined
    : undefined;
  return {
    type: "table_reaction",
    reactionId: params.reactionId ?? `rxn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    roomId: params.roomId,
    actorId: params.actorId,
    actorName: sanitizeReactionContent(params.actorName, 18) || "Player",
    actorAvatar: params.actorAvatar,
    targetId,
    targetName,
    kind: params.kind,
    content: sanitizeReactionContent(params.content, 32),
    stickerId: params.stickerId ? params.stickerId.slice(0, 24) : undefined,
    createdAt: typeof params.createdAt === "number" && Number.isFinite(params.createdAt) ? params.createdAt : Date.now(),
  };
}

export function isTableReactionBroadcast(payload: unknown): payload is TableReactionBroadcast {
  if (!payload || typeof payload !== "object") return false;
  const candidate = payload as Partial<TableReactionBroadcast>;
  const validTargetId = candidate.targetId === undefined || (typeof candidate.targetId === "string" && candidate.targetId.length > 0 && candidate.targetId.length <= 64);
  const validTargetName = candidate.targetName === undefined || typeof candidate.targetName === "string";
  const cleaned = typeof candidate.content === "string" ? sanitizeReactionContent(candidate.content, 32) : "";
  return (
    candidate.type === "table_reaction" &&
    typeof candidate.roomId === "string" &&
    candidate.roomId.length > 0 &&
    typeof candidate.reactionId === "string" &&
    candidate.reactionId.length > 0 &&
    typeof candidate.actorId === "string" &&
    candidate.actorId.length > 0 &&
    typeof candidate.actorName === "string" &&
    typeof candidate.actorAvatar === "string" &&
    typeof candidate.createdAt === "number" &&
    Number.isFinite(candidate.createdAt) &&
    cleaned.length > 0 &&
    validTargetId &&
    validTargetName &&
    (candidate.kind === "emoji" || candidate.kind === "sticker" || candidate.kind === "text")
  );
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
    pendingHandSwap: nextState.pendingHandSwap ? { ...nextState.pendingHandSwap } : undefined,
    pendingHandRotation: nextState.pendingHandRotation ? { ...nextState.pendingHandRotation } : undefined,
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
 * so serverless invocations push updates immediately without holding a persistent WebSocket.
 */
export async function publishRoomBroadcast(
  admin: AuthorizedRequest["admin"],
  roomId: string,
  eventName: "game_action" | "game_started" | "room_players" | "table_reaction",
  payload: RoomActionBroadcast | RoomStartBroadcast | RoomPlayersBroadcast | TableReactionBroadcast,
): Promise<void> {
  const topic = roomChannelName(roomId);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Prefer direct keep-alive batch REST in production so we avoid allocating/tearing down a channel object per move.
  if (url && secretKey && !process.env.VITEST) {
    try {
      const response = await fetch(`${url.replace(/\/+$/, "")}/realtime/v1/api/broadcast`, {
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
      if (response.ok) return;
    } catch {
      // Fall through cleanly to SDK httpSend fallback.
    }
  }

  const channel = admin.channel(topic);
  try {
    const result = await channel.httpSend(eventName, payload);
    if (result.success) return;
  } catch {
    // Non-fatal: canonical database state & postgres_changes remain active as fallback.
  } finally {
    await admin.removeChannel(channel).catch(() => {});
  }
}
