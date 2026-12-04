import { hiddenCards } from "./online-game";
import type { RoomActionBroadcast } from "./realtime-broadcast";
import {
  activePlayer,
  adminPickCard,
  canDraw,
  canEndTurn,
  chooseColor,
  declareUno,
  drawCards,
  endTurn,
  nextIndexFrom,
  playCard,
  type Card,
  type Color,
  type GameState,
} from "./uno-engine";

export type ClientGameAction = "draw" | "play" | "choose_color" | "end_turn" | "declare_uno" | "admin_pick";

export function shouldApplySyncSnapshot(params: {
  isNewSession: boolean;
  incomingVersion: number;
  currentVersion: number;
  hasPendingMoves: boolean;
  rollback?: boolean;
}): boolean {
  const { isNewSession, incomingVersion, currentVersion, hasPendingMoves, rollback } = params;
  if (isNewSession || rollback) return true;
  if (hasPendingMoves) return false;
  return incomingVersion > currentVersion;
}

export function isMaskedDeckState(state: GameState): boolean {
  return state.drawPile.some((card) => card.id.startsWith("hidden-"));
}

/**
 * Predicts the immediate UI state locally using lib/uno-engine.ts so clicks update instantly.
 * Handles masked deck/opponent hands cleanly so dummy hidden cards never flash inside the user's hand.
 */
export function predictOptimisticAction(
  state: GameState,
  playerId: string,
  action: ClientGameAction,
  extra: { cardId?: string; color?: Exclude<Color, "wild"> } = {},
): { state?: GameState; error?: string; suppressFlight?: boolean } {
  const masked = isMaskedDeckState(state);

  switch (action) {
    case "play": {
      if (!extra.cardId) return { error: "Choose a card to play." };
      if (extra.cardId.startsWith("hidden-")) return { error: "Syncing your new cards..." };
      const player = state.players.find((item) => item.id === playerId);
      const played = player?.hand.find((item) => item.id === extra.cardId);
      // With a masked opponent hand, skip temporary hand swapping on 7/0 locally; server returns exact swapped hand cleanly.
      const needsSafeSevenZeroMask =
        masked &&
        state.rules.sevenZero &&
        played?.kind === "number" &&
        (played.value === 7 || played.value === 0);
      const baseState = needsSafeSevenZeroMask
        ? { ...state, rules: { ...state.rules, sevenZero: false } }
        : state;
      const result = playCard(baseState, extra.cardId, undefined, playerId);
      if (!result.state) return { error: result.error };
      if (needsSafeSevenZeroMask) {
        result.state = {
          ...result.state,
          rules: state.rules,
          lastAction: `${player?.name || "You"} played ${played.value}. Syncing hands...`,
        };
      }
      return { state: result.state };
    }

    case "choose_color": {
      if (!extra.color) return { error: "Choose a color." };
      const pending = state.pendingColorSelection;
      if (state.status !== "playing" || !pending || pending.playerId !== playerId) {
        return { error: "There is no color choice waiting for you." };
      }
      const pendingCard = state.discardPile.find((card) => card.id === pending.cardId);
      // Wild Pick (drawPile) loops until an actual card of chosenColor appears; masked deck only holds 'wild' stubs.
      if (masked && pendingCard?.kind === "drawPile") {
        const actorIndex = state.players.findIndex((p) => p.id === playerId);
        const targetIndex = nextIndexFrom(state, actorIndex, 1);
        const nextTurnIndex = nextIndexFrom(state, targetIndex, 1);
        const next: GameState = {
          ...state,
          pendingColorSelection: undefined,
          currentColor: extra.color,
          turnIndex: nextTurnIndex,
          drawnCardId: undefined,
          forcedCardId: undefined,
          lastAction: `${state.players[actorIndex]?.name || "You"} chose ${extra.color}.`,
        };
        return { state: next };
      }
      const next = chooseColor(state, playerId, extra.color);
      if (next === state) return { error: "Could not apply color choice." };
      return { state: next };
    }

    case "draw": {
      if (!canDraw(state, playerId)) return { error: "You cannot draw right now." };
      if (!masked) {
        return { state: drawCards(state, 1, playerId) };
      }
      // On masked online decks, advance turn immediately on penalty draws without injecting fake 'hidden-' Wild stubs.
      if (state.pendingDraw > 0) {
        const nextTurn = nextIndexFrom(state, state.turnIndex, 1);
        return {
          state: {
            ...state,
            pendingDraw: 0,
            pendingKind: undefined,
            drawnCardId: undefined,
            forcedCardId: undefined,
            turnIndex: nextTurn,
            lastAction: `${activePlayer(state)?.name || "You"} drew ${state.pendingDraw} penalty cards.`,
          },
        };
      }
      // Regular single/until-playable draw: keep board responsive and let server deliver the true drawn card cleanly.
      return { state };
    }

    case "end_turn": {
      if (!canEndTurn(state, playerId)) return { error: "You cannot end this turn yet." };
      return { state: endTurn(state, playerId) };
    }

    case "declare_uno": {
      const next = declareUno(state, playerId);
      if (next === state) return { error: "You cannot call UNO right now." };
      return { state: next };
    }

    case "admin_pick": {
      if (!extra.cardId) return { error: "Choose a card from the deck." };
      return adminPickCard(state, playerId, extra.cardId);
    }
  }
}

function mergeVisibleBroadcastHand(
  existingHand: Card[],
  playerId: string,
  targetCount: number,
  sevenZeroActiveSwap: boolean,
  playedCardsDelta: Card[],
  version: number,
): Card[] {
  if (sevenZeroActiveSwap) {
    return hiddenCards(`${playerId}-sync-${version}`, targetCount);
  }
  const playedIds = new Set(playedCardsDelta.map((card) => card.id));
  const surviving = existingHand.filter((card) => !playedIds.has(card.id));
  if (surviving.length === targetCount) {
    return surviving;
  }
  if (surviving.length < targetCount) {
    // Preserve known hand faces while showing unrevealed backs for newly drawn cards until /api/game/state arrives.
    return [
      ...surviving,
      ...hiddenCards(`${playerId}-pending-${version}`, targetCount - surviving.length),
    ];
  }
  return hiddenCards(`${playerId}-sync-${version}`, targetCount);
}

/**
 * Applies a card-safe Realtime Broadcast update cleanly to the receiving browser's GameState
 * while preserving the viewer's own real hand and indicating when /api/game/state should refresh private cards.
 */
export function applyRoomBroadcastToState(
  current: GameState,
  viewerId: string,
  event: RoomActionBroadcast,
  currentVersion: number,
  teamMode: boolean,
  adminAccess: boolean,
): { state: GameState; needsPrivateSync: boolean; addedCardsPlayerIds: string[]; newlyPlayedCards: Card[] } {
  const viewerBefore = current.players.find((player) => player.id === viewerId);
  const viewerMeta = event.players.find((player) => player.id === viewerId);
  const versionGap = event.version > currentVersion + 1;
  const selfCountChanged = !!viewerBefore && !!viewerMeta && viewerBefore.hand.length !== viewerMeta.cardCount;
  const sevenZeroActiveSwap =
    event.action === "play" &&
    current.rules.sevenZero &&
    event.playedCardsDelta.some((card) => card.kind === "number" && (card.value === 7 || card.value === 0));
  const ownIndex = current.players.findIndex((player) => player.id === viewerId);
  const partnerId = teamMode && current.players.length === 4 && ownIndex >= 0
    ? current.players[(ownIndex + 2) % 4]?.id
    : undefined;
  const partnerCountChanged = !!partnerId && (() => {
    const beforeP = current.players.find((p) => p.id === partnerId);
    const metaP = event.players.find((p) => p.id === partnerId);
    return !!beforeP && !!metaP && beforeP.hand.length !== metaP.cardCount;
  })();

  const existingHistoryIds = new Set(current.playedHistory.map((card) => card.id));
  const newlyPlayedCards = event.playedCardsDelta.filter((card) => !existingHistoryIds.has(card.id));

  const nextPlayedHistory = newlyPlayedCards.length > 0
    ? [...current.playedHistory, ...newlyPlayedCards]
    : current.playedHistory;

  const existingDiscardIds = new Set(current.discardPile.map((card) => card.id));
  const newlyAddedToDiscard = event.playedCardsDelta.filter((card) => !existingDiscardIds.has(card.id));
  let nextDiscardPile = newlyAddedToDiscard.length > 0
    ? [...current.discardPile, ...newlyAddedToDiscard]
    : current.discardPile;
  if (event.discardCount === 1 && event.topDiscard) {
    nextDiscardPile = [event.topDiscard];
  } else if (event.topDiscard && nextDiscardPile[nextDiscardPile.length - 1]?.id !== event.topDiscard.id) {
    nextDiscardPile = [...nextDiscardPile, event.topDiscard];
  }

  const addedCardsPlayerIds: string[] = [];
  const nextPlayers = current.players.map((existing) => {
    const meta = event.players.find((item) => item.id === existing.id);
    if (!meta) return existing;
    if (meta.cardCount > existing.hand.length && !meta.eliminated) {
      addedCardsPlayerIds.push(existing.id);
    }
    const isVisibleHand = existing.id === viewerId || existing.id === partnerId;
    return {
      ...existing,
      name: meta.name,
      avatar: meta.avatar,
      saidUno: meta.saidUno,
      connected: meta.connected,
      eliminated: meta.eliminated,
      placement: meta.placement,
      hand: meta.eliminated
        ? []
        : isVisibleHand
          ? mergeVisibleBroadcastHand(
              existing.hand,
              existing.id,
              meta.cardCount,
              sevenZeroActiveSwap,
              event.playedCardsDelta,
              event.version,
            )
          : hiddenCards(existing.id, meta.cardCount),
    };
  });

  const resolvedTurnIndex = Math.max(
    0,
    nextPlayers.findIndex((player) => player.id === event.activePlayerId),
  );

  const needsPrivateSync =
    versionGap ||
    selfCountChanged ||
    partnerCountChanged ||
    sevenZeroActiveSwap ||
    adminAccess;

  const nextState: GameState = {
    ...current,
    players: nextPlayers,
    drawPile: adminAccess ? current.drawPile : hiddenCards("draw-pile", event.drawPileCount),
    discardPile: nextDiscardPile,
    playedHistory: nextPlayedHistory,
    turnIndex: event.activePlayerId ? resolvedTurnIndex : event.turnIndex,
    direction: event.direction,
    currentColor: event.currentColor,
    pendingDraw: event.pendingDraw,
    pendingKind: event.pendingKind,
    pendingColorSelection: event.pendingColorSelection,
    unoPendingPlayerId: event.unoPendingPlayerId,
    lastPlayerId: event.lastPlayerId,
    status: event.status,
    winnerId: event.winnerId,
    lastAction: event.lastAction,
  };

  return { state: nextState, needsPrivateSync, addedCardsPlayerIds, newlyPlayedCards };
}
