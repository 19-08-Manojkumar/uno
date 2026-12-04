import type { GameState, UnoPlayer } from "./uno-engine";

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
