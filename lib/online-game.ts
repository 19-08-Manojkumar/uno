import type { GameState, UnoPlayer } from "./uno-engine";

export const MIN_ROOM_PLAYERS = 2;
export const MAX_ROOM_PLAYERS = 25;
export const ROOM_FULL_MESSAGE = "Room is full";

export function isLargeTableMode(playerCount: number): boolean {
  return playerCount > 4;
}

export function validateRoomJoinCapacity(params: {
  memberCount: number;
  maxPlayers: number;
  alreadyMember: boolean;
}): { ok: true } | { ok: false; error: string } {
  const { memberCount, maxPlayers, alreadyMember } = params;
  if (alreadyMember) return { ok: true };
  const cap = Math.max(MIN_ROOM_PLAYERS, Math.min(MAX_ROOM_PLAYERS, Math.floor(maxPlayers || MAX_ROOM_PLAYERS)));
  if (memberCount >= cap) {
    return { ok: false, error: ROOM_FULL_MESSAGE };
  }
  return { ok: true };
}

export function extractOnlineErrorMessage(error: unknown, fallback: string): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error && typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : fallback;
  if (/room is full/i.test(raw)) return ROOM_FULL_MESSAGE;
  if (/player count must be 2 to 4/i.test(raw)) {
    return "Run supabase/migrations/202612070001_twenty_five_players.sql in Supabase SQL Editor to enable 5-25 player rooms.";
  }
  return raw || fallback;
}

export function hiddenCards(playerId: string, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: "hidden-" + playerId + "-" + index,
    color: "wild" as const,
    kind: "wild" as const,
    value: null,
  }));
}

export function playerGameView(state: GameState, playerId: string, teamMode = false, revealAll = false): GameState {
  const { adminPlayerIds: _ignoredAdminIds, recentActionIds: _ignoredActions, ...safeBase } = state;
  const ownIndex = state.players.findIndex((player) => player.id === playerId);
  const partnerId = teamMode && state.players.length === 4 && ownIndex >= 0
    ? state.players[(ownIndex + 2) % 4]?.id
    : undefined;
  return {
    ...safeBase,
    drawPile: revealAll ? state.drawPile : hiddenCards("draw-pile", state.drawPile.length),
    players: state.players.map((player) => ({
      ...player,
      hand: revealAll || player.id === playerId || player.id === partnerId
        ? player.hand
        : hiddenCards(player.id, player.hand.length),
    })),
  };
}

export function publicGameView(
  state: GameState,
): Omit<GameState, "drawPile" | "adminPlayerIds" | "recentActionIds"> & { drawPile: []; players: UnoPlayer[] } {
  const { adminPlayerIds: _ignoredAdminIds, recentActionIds: _ignoredActions, ...safeBase } = state;
  return {
    ...safeBase,
    drawPile: [],
    players: state.players.map((player) => ({ ...player, hand: [] })),
  };
}
