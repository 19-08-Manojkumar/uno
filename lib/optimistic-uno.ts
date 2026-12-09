import { hiddenCards } from "./online-game";
import type { RoomActionBroadcast } from "./realtime-broadcast";
import {
  activePlayer,
  adminPickCard,
  canDraw,
  canEndTurn,
  chooseColor,
  chooseHandSwapTarget,
  confirmHandRotation,
  declareUno,
  drawCards,
  endTurn,
  keepHand,
  nextIndexFrom,
  playCard,
  skipHandRotation,
  type Card,
  type Color,
  type GameState,
  type UnoPlayer,
} from "./uno-engine";

export type ClientGameAction =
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
  | "admin_pick";

export type DrawFlightTargetKind = "self" | "opponent" | "large-roster";

export type PlannedDrawCard = {
  card: Card;
  targetId: string;
  targetKind: DrawFlightTargetKind;
  delaySec: number;
  showFace: boolean;
  totalCount: number;
  batchIndex: number;
};

function dedupeCards(cards: Card[]): Card[] {
  const seen = new Set<string>();
  const unique: Card[] = [];
  for (const card of cards) {
    if (seen.has(card.id)) continue;
    seen.add(card.id);
    unique.push(card);
  }
  return unique;
}

/**
 * Builds sequential multi-card draw animations without blocking state updates,
 * duplicating cards, leaking opponent faces, or flying cards to eliminated players.
 */
export function planDrawFlights(
  before: GameState,
  after: GameState,
  localPlayerId: string,
  initialDelayMs = 0,
  staggerMs = 85,
): PlannedDrawCard[] {
  const plans: PlannedDrawCard[] = [];
  let offsetMs = initialDelayMs;
  const isLarge = after.players.length > 4;

  for (const afterPlayer of after.players) {
    if (afterPlayer.eliminated) continue;
    const prevPlayer = before.players.find((item) => item.id === afterPlayer.id);
    const prevHand = prevPlayer?.hand ?? [];
    const prevIds = new Set(prevHand.map((card) => card.id));
    let added = dedupeCards(afterPlayer.hand).filter((card) => !prevIds.has(card.id));
    const deltaCount = Math.max(0, afterPlayer.hand.length - prevHand.length);
    if (deltaCount === 0) continue;
    if (added.length > deltaCount) {
      added = added.slice(-deltaCount);
    }
    const isSelf = afterPlayer.id === localPlayerId;
    if (isSelf) {
      added = added.filter((card) => !card.id.startsWith("hidden-"));
    }
    if (added.length === 0) continue;

    const targetKind: DrawFlightTargetKind = isSelf
      ? "self"
      : isLarge
        ? "large-roster"
        : "opponent";

    added.forEach((card, index) => {
      plans.push({
        card,
        targetId: afterPlayer.id,
        targetKind,
        delaySec: Number(((offsetMs + index * staggerMs) / 1000).toFixed(3)),
        showFace: isSelf && !card.id.startsWith("hidden-"),
        totalCount: added.length,
        batchIndex: index,
      });
    });

    offsetMs += added.length * staggerMs;
  }

  return plans;
}

/** Filters active card draw flights so eliminated players stop receiving cards immediately. */
export function filterActiveDrawFlights<T extends { targetId?: string }>(
  flights: T[],
  state: GameState | null,
): T[] {
  if (!state || flights.length === 0) return flights;
  const eliminatedIds = new Set(
    state.players.filter((player) => player.eliminated).map((player) => player.id),
  );
  if (eliminatedIds.size === 0) return flights;
  return flights.filter((flight) => !flight.targetId || !eliminatedIds.has(flight.targetId));
}

export type BroadcastClassification = "duplicate" | "in_order" | "gap";

export function classifyBroadcastEvent(currentVersion: number, incomingVersion: number): BroadcastClassification {
  if (incomingVersion <= currentVersion) return "duplicate";
  if (incomingVersion === currentVersion + 1) return "in_order";
  return "gap";
}

export function shouldApplySyncSnapshot(params: {
  isNewSession: boolean;
  incomingVersion: number;
  currentVersion: number;
  hasPendingMoves: boolean;
  rollback?: boolean;
  needsRecovery?: boolean;
}): boolean {
  const { isNewSession, incomingVersion, currentVersion, hasPendingMoves, rollback, needsRecovery } = params;
  if (isNewSession || rollback) return true;
  if (hasPendingMoves) return false;
  if (needsRecovery) return incomingVersion >= currentVersion;
  return incomingVersion > currentVersion;
}

export function isMaskedDeckState(state: GameState): boolean {
  return state.drawPile.some((card) => card.id.startsWith("hidden-"));
}

export function applyOnlinePresenceToPlayers<T extends Pick<UnoPlayer, "id" | "connected">>(
  players: T[],
  onlineIds: ReadonlySet<string>,
): T[] {
  let changed = false;
  const next = players.map((player) => {
    const isOnline = onlineIds.has(player.id);
    if (player.connected === isOnline) return player;
    changed = true;
    return { ...player, connected: isOnline };
  });
  return changed ? next : players;
}

/**
 * Predicts the immediate UI state locally using lib/uno-engine.ts so clicks update instantly.
 * Handles masked deck/opponent hands cleanly so dummy hidden cards render as safe card backs until confirmed.
 */
export function predictOptimisticAction(
  state: GameState,
  playerId: string,
  action: ClientGameAction,
  extra: { cardId?: string; color?: Exclude<Color, "wild">; targetPlayerId?: string } = {},
): { state?: GameState; error?: string; suppressFlight?: boolean; maskedPendingDraw?: boolean } {
  const masked = isMaskedDeckState(state);

  switch (action) {
    case "play": {
      if (!extra.cardId) return { error: "Choose a card to play." };
      if (extra.cardId.startsWith("hidden-")) return { error: "Syncing your new cards..." };
      const result = playCard(state, extra.cardId, undefined, playerId);
      if (!result.state) return { error: result.error };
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

    case "choose_hand_swap_target":
    case "choose_hand_swap": {
      if (!extra.targetPlayerId) return { error: "Choose a player to swap hands with." };
      if (!masked) {
        return chooseHandSwapTarget(state, playerId, extra.targetPlayerId);
      }
      const pending = state.pendingHandSwap;
      if (state.status !== "playing" || !pending || pending.playerId !== playerId) {
        return { error: "There is no hand swap waiting right now." };
      }
      const actorIndex = state.players.findIndex((p) => p.id === playerId && !p.eliminated);
      const target = state.players.find((p) => p.id === extra.targetPlayerId && !p.eliminated && p.id !== playerId && p.hand.length > 0);
      if (actorIndex < 0 || !target) {
        return { error: "Choose an active opponent to swap hands with." };
      }
      // Preserve real known cards cleanly in masked mode instead of putting dummy UNO card-backs into local hand.
      const nextPlayers = state.players.map((p) => ({ ...p, hand: [...p.hand] }));
      nextPlayers[actorIndex].saidUno = false;
      const nextTurn = nextIndexFrom(state, actorIndex, 1);
      return {
        state: {
          ...state,
          players: nextPlayers,
          pendingHandSwap: undefined,
          unoPendingPlayerId: undefined,
          turnIndex: nextTurn,
          lastAction: `${state.players[actorIndex].name} swapped hands with ${target.name}.`,
        },
      };
    }

    case "keep_hand": {
      return keepHand(state, playerId);
    }

    case "confirm_hand_rotation": {
      if (!masked) {
        return confirmHandRotation(state, playerId);
      }
      const pending = state.pendingHandRotation;
      if (state.status !== "playing" || !pending || pending.playerId !== playerId) {
        return { error: "There is no hand rotation waiting right now." };
      }
      const actorIndex = state.players.findIndex((p) => p.id === playerId && !p.eliminated);
      if (actorIndex < 0) return { error: "Only active players can rotate hands." };
      // Preserve visible cards cleanly without inserting card-back stubs while server confirms exact rotated hand.
      const nextPlayers = state.players.map((p) => ({ ...p, hand: [...p.hand], saidUno: false }));
      const nextTurn = nextIndexFrom(state, actorIndex, 1);
      return {
        state: {
          ...state,
          players: nextPlayers,
          pendingHandRotation: undefined,
          unoPendingPlayerId: undefined,
          turnIndex: nextTurn,
          lastAction: `${state.players[actorIndex].name} rotated hands around the table.`,
        },
      };
    }

    case "skip_hand_rotation": {
      return skipHandRotation(state, playerId);
    }

    case "draw": {
      if (!canDraw(state, playerId)) return { error: "You cannot draw right now." };
      if (!masked) {
        return { state: drawCards(state, 1, playerId) };
      }
      const actorIndex = state.players.findIndex((player) => player.id === playerId);
      if (actorIndex < 0) return { error: "Player not found." };
      const actor = state.players[actorIndex];
      const nextPlayers = state.players.map((player) => ({ ...player, hand: [...player.hand] }));

      if (state.pendingDraw > 0) {
        const penalty = state.pendingDraw;
        const placeholderCount = Math.min(penalty, Math.max(0, state.drawPile.length || penalty));
        nextPlayers[actorIndex].saidUno = false;
        const nextTurn = nextIndexFrom(state, state.turnIndex, 1);
        return {
          maskedPendingDraw: true,
          state: {
            ...state,
            players: nextPlayers,
            drawPile: state.drawPile.slice(0, Math.max(0, state.drawPile.length - placeholderCount)),
            pendingDraw: 0,
            pendingKind: undefined,
            drawnCardId: undefined,
            forcedCardId: undefined,
            turnIndex: nextTurn,
            lastAction: `${actor.name} drawing ${penalty} penalty card${penalty === 1 ? "" : "s"}...`,
          },
        };
      }

      // Masked online draw: NEVER append fake 'hidden-' UNO card-backs into the local player's hand.
      // Preserve hand cleanly until the authoritative server response delivers the actual revealed card.
      nextPlayers[actorIndex].saidUno = false;
      return {
        maskedPendingDraw: true,
        state: {
          ...state,
          players: nextPlayers,
          drawPile: state.drawPile.slice(0, Math.max(0, state.drawPile.length - 1)),
          lastAction: `${actor.name} is drawing a card...`,
        },
      };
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
  handChangedOnServer: boolean,
  playedCardsDelta: Card[],
  isViewer: boolean,
  version: number,
): Card[] {
  if (handChangedOnServer) {
    // Keep viewer's current real cards briefly without showing fake UNO card-backs until /api/game/state resolves.
    return isViewer ? existingHand : hiddenCards(`${playerId}-sync-${version}`, targetCount);
  }
  const playedIds = new Set(playedCardsDelta.map((card) => card.id));
  const surviving = dedupeCards(existingHand).filter((card) => !playedIds.has(card.id));
  if (surviving.length === targetCount) {
    return surviving;
  }
  if (surviving.length < targetCount) {
    // Never inject fake hidden card-backs into the local viewer's hand; sync real faces via /api/game/state.
    if (isViewer) return surviving;
    return [
      ...surviving,
      ...hiddenCards(`${playerId}-pending-${version}`, targetCount - surviving.length),
    ];
  }
  return isViewer ? surviving : hiddenCards(`${playerId}-sync-${version}`, targetCount);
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
): { state: GameState; needsPrivateSync: boolean; versionGap: boolean; addedCardsPlayerIds: string[]; newlyPlayedCards: Card[] } {
  const viewerBefore = current.players.find((player) => player.id === viewerId);
  const viewerMeta = event.players.find((player) => player.id === viewerId);
  const versionGap = event.version > currentVersion + 1;
  const selfCountChanged = !!viewerBefore && !!viewerMeta && viewerBefore.hand.length !== viewerMeta.cardCount;
  const sevenZeroHandsShifted =
    event.action === "choose_hand_swap" ||
    event.action === "choose_hand_swap_target" ||
    event.action === "confirm_hand_rotation";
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
      connected: meta.connected ?? existing.connected,
      eliminated: meta.eliminated,
      placement: meta.placement,
      hand: meta.eliminated
        ? []
        : isVisibleHand
          ? mergeVisibleBroadcastHand(
              existing.hand,
              existing.id,
              meta.cardCount,
              sevenZeroHandsShifted,
              event.playedCardsDelta,
              existing.id === viewerId,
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
    sevenZeroHandsShifted ||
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
    pendingHandSwap: event.pendingHandSwap,
    pendingHandRotation: event.pendingHandRotation,
    unoPendingPlayerId: event.unoPendingPlayerId,
    lastPlayerId: event.lastPlayerId,
    status: event.status,
    winnerId: event.winnerId,
    lastAction: event.lastAction,
  };

  return { state: nextState, needsPrivateSync, versionGap, addedCardsPlayerIds, newlyPlayedCards };
}
