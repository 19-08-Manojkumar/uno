export type Color = "red" | "blue" | "green" | "yellow" | "wild";
export type CardKind =
  | "number"
  | "skip"
  | "skipAll"
  | "reverse"
  | "draw2"
  | "draw4"
  | "draw6"
  | "draw10"
  | "drawAll"
  | "drawPile"
  | "wild"
  | "wild4";

export type HouseRules = {
  stacking: boolean;
  stackWild4: boolean;
  skipAll: boolean;
  drawAll: boolean;
  draw6: boolean;
  draw10: boolean;
  drawUntilPlayable: boolean;
  forcedPlay: boolean;
  sevenZero: boolean;
  unoPenalty: boolean;
};

export const DEFAULT_RULES: HouseRules = {
  stacking: false,
  stackWild4: false,
  skipAll: false,
  drawAll: false,
  draw6: false,
  draw10: false,
  drawUntilPlayable: false,
  forcedPlay: false,
  sevenZero: false,
  unoPenalty: true,
};

export const MERCY_HAND_LIMIT = 24;
export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 25;

export type Card = { id: string; color: Color; kind: CardKind; value: number | null };
export type UnoPlayer = {
  id: string;
  name: string;
  avatar: string;
  hand: Card[];
  saidUno: boolean;
  connected?: boolean;
  eliminated?: boolean;
  placement?: number;
};
export type GameState = {
  players: UnoPlayer[];
  drawPile: Card[];
  /** Cards still available to be recycled into the draw pile. */
  discardPile: Card[];
  /** Persistent history used by the table UI, including cards recycled later. */
  playedHistory: Card[];
  currentColor: Color;
  turnIndex: number;
  direction: 1 | -1;
  pendingDraw: number;
  pendingKind?: CardKind;
  pendingColorSelection?: { playerId: string; cardId: string };
  pendingHandSwap?: { playerId: string; cardId: string };
  pendingHandRotation?: { playerId: string; cardId: string };
  pendingWinnerId?: string;
  /** A drawn playable card is the only card that may be played this turn. */
  drawnCardId?: string;
  /** House rule: a playable drawn card cannot be declined. */
  forcedCardId?: string;
  lastPlayerId?: string;
  unoPendingPlayerId?: string;
  rules: HouseRules;
  status: "playing" | "won";
  winnerId?: string;
  lastAction: string;
  /** Server-side list of players who unlocked stealth admin mode in this session; stripped from public/non-admin payloads. */
  adminPlayerIds?: string[];
  /** Server-side recent actionId log for idempotent duplicate protection; stripped from client payloads. */
  recentActionIds?: Array<{ actionId: string; actorId: string; version: number }>;
};

export type PlayValidation = { valid: boolean; error?: string; requiresColor?: boolean };

const COLORS: Exclude<Color, "wild">[] = ["red", "blue", "green", "yellow"];
const PENALTY_KINDS: CardKind[] = ["draw2", "draw4", "wild4", "draw6", "draw10", "drawPile"];

function buildSingleDeck(rules: HouseRules = DEFAULT_RULES, deckCopyIndex = 0): Card[] {
  const suffix = deckCopyIndex === 0 ? "" : `-d${deckCopyIndex + 1}`;
  const cards: Card[] = [];
  COLORS.forEach((color) => {
    cards.push({ id: `${color}-0${suffix}`, color, kind: "number", value: 0 });
    for (let n = 1; n <= 9; n++) {
      cards.push({ id: `${color}-${n}-a${suffix}`, color, kind: "number", value: n });
      cards.push({ id: `${color}-${n}-b${suffix}`, color, kind: "number", value: n });
    }
    (["skip", "reverse", "draw2"] as const).forEach((kind) => {
      cards.push({ id: `${color}-${kind}-a${suffix}`, color, kind, value: null });
      cards.push({ id: `${color}-${kind}-b${suffix}`, color, kind, value: null });
    });
    // One fixed-color +4 per color. Unlike Wild +4, these keep their color.
    cards.push({ id: `${color}-draw4${suffix}`, color, kind: "draw4", value: null });
    if (rules.skipAll) cards.push({ id: `${color}-skipAll${suffix}`, color, kind: "skipAll", value: null });
    if (rules.drawAll) cards.push({ id: `${color}-drawAll${suffix}`, color, kind: "drawAll", value: null });
  });
  for (let i = 0; i < 4; i++) {
    cards.push({ id: `wild-${i}${suffix}`, color: "wild", kind: "wild", value: null });
    cards.push({ id: `wild4-${i}${suffix}`, color: "wild", kind: "wild4", value: null });
  }
  const optionalWildCards: Array<[keyof HouseRules, CardKind]> = [
    ["draw6", "draw6"],
    ["draw10", "draw10"],
    ["drawUntilPlayable", "drawPile"],
  ];
  optionalWildCards.forEach(([rule, kind]) => {
    if (!rules[rule]) return;
    for (let i = 0; i < 4; i++) cards.push({ id: `${kind}-${i}${suffix}`, color: "wild", kind, value: null });
  });
  return cards;
}

export function makeDeck(rules: HouseRules = DEFAULT_RULES, copies = 1): Card[] {
  const deckCount = Math.max(1, Math.floor(copies));
  const cards: Card[] = [];
  for (let copyIndex = 0; copyIndex < deckCount; copyIndex++) {
    cards.push(...buildSingleDeck(rules, copyIndex));
  }
  return cards;
}

export function shuffle<T>(items: T[], random = Math.random): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

const nextIndexFor = (index: number, direction: 1 | -1, count: number, steps = 1) =>
  (index + direction * steps % count + count) % count;

function activePlayerCount(state: GameState): number {
  return state.players.filter((player) => !player.eliminated).length;
}

export function nextIndexFrom(state: GameState, fromIndex: number, steps = 1): number {
  const count = state.players.length;
  if (count === 0) return 0;
  if (activePlayerCount(state) <= 1) return nextIndexFor(fromIndex, state.direction, count, steps);
  let cursor = fromIndex;
  let remaining = Math.max(1, steps);
  while (remaining > 0) {
    for (let guard = 0; guard < count; guard++) {
      cursor = nextIndexFor(cursor, state.direction, count, 1);
      if (!state.players[cursor]?.eliminated) break;
    }
    remaining--;
  }
  return cursor;
}

export function startGame(
  players: Omit<UnoPlayer, "hand" | "saidUno">[],
  startingCards = 7,
  roomRules: HouseRules = DEFAULT_RULES,
): GameState {
  if (players.length < MIN_PLAYERS) throw new Error("A game needs at least two players.");
  if (players.length > MAX_PLAYERS) throw new Error(`A room supports at most ${MAX_PLAYERS} players.`);
  const rules = { ...DEFAULT_RULES, ...roomRules };
  const handSize = Math.max(0, Math.min(Math.floor(startingCards), 20));
  const singleDeckLength = Math.max(1, buildSingleDeck(rules, 0).length);
  // Scale multi-deck copies automatically so up to 25 players can be dealt full hands plus draw headroom.
  const deckCopies = Math.max(1, Math.ceil((players.length * handSize + 44) / singleDeckLength));
  let deck = shuffle(makeDeck(rules, deckCopies));
  const fullPlayers: UnoPlayer[] = players.map((player) => ({
    ...player,
    hand: [],
    saidUno: false,
    connected: player.connected ?? true,
    eliminated: false,
    placement: undefined,
  }));
  for (let cardIndex = 0; cardIndex < handSize; cardIndex++) {
    fullPlayers.forEach((player) => {
      const card = deck.pop();
      if (card) player.hand.push(card);
    });
  }

  let first = deck.pop();
  if (!first) throw new Error("The deck could not provide a starting discard.");
  const excludedOpeningCards: CardKind[] = ["wild4", "draw4", "draw6", "draw10", "drawAll", "skipAll", "drawPile"];
  while (excludedOpeningCards.includes(first.kind)) {
    deck.unshift(first);
    deck = shuffle(deck);
    first = deck.pop();
    if (!first) throw new Error("The deck could not provide a starting discard.");
  }

  const state: GameState = {
    players: fullPlayers,
    drawPile: deck,
    discardPile: [first],
    playedHistory: [first],
    currentColor: first.color === "wild" ? COLORS[Math.floor(Math.random() * COLORS.length)] : first.color,
    turnIndex: 0,
    direction: 1,
    pendingDraw: 0,
    rules,
    status: "playing",
    lastAction: "The arena is live. Match the color, number, or symbol.",
  };

  if (first.kind === "reverse") {
    state.direction = -1;
    // In a two-player game Reverse behaves like Skip.
    state.turnIndex = players.length === 2 ? 1 : players.length - 1;
  } else if (first.kind === "skip") {
    state.turnIndex = 1;
  } else if (first.kind === "draw2" || first.kind === "draw4") {
    drawPenalty(state, 0, first.kind === "draw2" ? 2 : 4);
    state.turnIndex = 1;
    state.lastAction = `${players[0].name} draws ${first.kind === "draw2" ? 2 : 4} to start and loses the turn.`;
  }
  return state;
}

export type RotationEntry = {
  player: UnoPlayer;
  seatIndex: number;
  isCurrent: boolean;
  isNext: boolean;
  isPrevious: boolean;
  isSelf: boolean;
};

export type RotationInfo = {
  direction: 1 | -1;
  activeCount: number;
  activeIndex: number;
  nextIndex: number;
  previousIndex: number;
  activePlayer?: UnoPlayer;
  nextPlayer?: UnoPlayer;
  previousPlayer?: UnoPlayer;
  entries: RotationEntry[];
};

/** Computes exact seat rotation state, skipping eliminated players cleanly in the active direction. */
export function getRotationInfo(state: GameState, viewerId?: string): RotationInfo {
  const count = state.players.length;
  if (count === 0) {
    return {
      direction: state.direction,
      activeCount: 0,
      activeIndex: 0,
      nextIndex: 0,
      previousIndex: 0,
      entries: [],
    };
  }
  const activeCount = activePlayerCount(state);
  const activeIndex = Math.max(0, Math.min(count - 1, state.turnIndex));
  const canAdvance = state.status === "playing" && activeCount > 1;
  const nextIndex = canAdvance ? nextIndexFrom(state, activeIndex, 1) : -1;
  let previousIndex = -1;
  if (canAdvance) {
    for (let step = 1; step <= count; step++) {
      const candidate = nextIndexFor(activeIndex, (state.direction * -1) as 1 | -1, count, step);
      if (candidate !== activeIndex && !state.players[candidate]?.eliminated) {
        previousIndex = candidate;
        break;
      }
    }
  }
  const startOffset = (() => {
    if (!viewerId) return 0;
    const idx = state.players.findIndex((player) => player.id === viewerId);
    return idx >= 0 ? idx : 0;
  })();

  const entries: RotationEntry[] = [];
  for (let offset = 0; offset < count; offset++) {
    const seatIndex = (startOffset + offset) % count;
    const player = state.players[seatIndex];
    entries.push({
      player,
      seatIndex,
      isCurrent: seatIndex === activeIndex && state.status === "playing" && !player.eliminated,
      isNext: seatIndex === nextIndex,
      isPrevious: seatIndex === previousIndex && previousIndex !== nextIndex,
      isSelf: viewerId ? player.id === viewerId : false,
    });
  }

  return {
    direction: state.direction,
    activeCount,
    activeIndex,
    nextIndex,
    previousIndex,
    activePlayer: state.players[activeIndex],
    nextPlayer: nextIndex >= 0 ? state.players[nextIndex] : undefined,
    previousPlayer: previousIndex >= 0 ? state.players[previousIndex] : undefined,
    entries,
  };
}

export function activePlayer(state: GameState): UnoPlayer {
  return state.players[state.turnIndex];
}

export function isDrawCard(card: Card): boolean {
  return PENALTY_KINDS.includes(card.kind);
}

function cardEnabled(card: Card, rules: HouseRules): boolean {
  if (card.kind === "skipAll") return rules.skipAll;
  if (card.kind === "drawAll") return rules.drawAll;
  if (card.kind === "draw6") return rules.draw6;
  if (card.kind === "draw10") return rules.draw10;
  if (card.kind === "drawPile") return rules.drawUntilPlayable;
  return true;
}

function penaltyForKind(kind?: CardKind): number {
  if (kind === "draw2") return 2;
  if (kind === "draw4" || kind === "wild4") return 4;
  if (kind === "draw6") return 6;
  if (kind === "draw10") return 10;
  return 0;
}

function drawKindFamily(kind: CardKind): CardKind {
  return kind === "draw4" || kind === "wild4" ? "draw4" : kind;
}

function canStack(card: Card, state: GameState): boolean {
  if (!state.rules.stacking || !isDrawCard(card)) return false;
  const incoming = penaltyForKind(card.kind);
  const current = penaltyForKind(state.pendingKind ?? "draw2");
  if (incoming <= 0 || current <= 0 || incoming < current) return false;
  if (current === 4 && incoming === 4) {
    return state.rules.stackWild4;
  }
  return true;
}

function hasPendingDecision(state: GameState): boolean {
  return Boolean(state.pendingColorSelection || state.pendingHandSwap || state.pendingHandRotation);
}

function canMatchCard(card: Card, state: GameState): boolean {
  if (card.id.startsWith("hidden-")) return false;
  if (state.status !== "playing" || hasPendingDecision(state) || !cardEnabled(card, state.rules)) return false;
  if (state.forcedCardId && card.id !== state.forcedCardId) return false;
  if (state.drawnCardId && card.id !== state.drawnCardId) return false;
  if (state.pendingDraw > 0) return canStack(card, state);

  const top = state.discardPile[state.discardPile.length - 1];
  if (!top) return false;
  const sameAction = card.kind !== "number" && top.kind !== "number" &&
    drawKindFamily(card.kind) === drawKindFamily(top.kind);
  const sameNumber = card.kind === "number" && top.kind === "number" && card.value === top.value;
  return card.color === "wild" || card.color === state.currentColor || sameAction || sameNumber;
}

/** Central validation used by both the UI and the state transition. */
export function validatePlay(state: GameState, playerId: string, cardId: string): PlayValidation {
  if (state.status !== "playing") return { valid: false, error: "This round is already over." };
  if (state.pendingColorSelection) return { valid: false, error: "Choose a color before the next action." };
  if (state.pendingHandSwap) return { valid: false, error: "Choose a player to swap hands with or keep your hand first." };
  if (state.pendingHandRotation) return { valid: false, error: "Confirm whether to rotate hands around the table first." };
  const player = activePlayer(state);
  if (!player || player.eliminated || player.id !== playerId) return { valid: false, error: "It is not your turn." };
  const card = player.hand.find((item) => item.id === cardId);
  if (!card) return { valid: false, error: "That card is not in your hand." };
  if (!canMatchCard(card, state)) {
    if (state.pendingDraw > 0) {
      return { valid: false, error: `Stack a valid draw card (+2/+4/+6/+10) or draw ${state.pendingDraw}.` };
    }
    return { valid: false, error: "Match the active color, number, or symbol." };
  }
  return { valid: true, requiresColor: card.color === "wild" };
}

export function canPlay(card: Card, state: GameState, playerId = activePlayer(state)?.id): boolean {
  const active = activePlayer(state);
  if (!playerId || !active || active.eliminated || playerId !== active.id) return false;
  return canMatchCard(card, state);
}

function nextIndex(state: GameState, steps = 1): number {
  return nextIndexFrom(state, state.turnIndex, steps);
}

function refillIfNeeded(state: GameState): void {
  if (state.drawPile.length > 0 || state.discardPile.length <= 1) return;
  const top = state.discardPile[state.discardPile.length - 1];
  state.drawPile = shuffle(state.discardPile.slice(0, -1));
  state.discardPile = [top];
}

function penaltyFor(card: Card): number {
  if (card.kind === "draw2") return 2;
  if (card.kind === "draw4" || card.kind === "wild4") return 4;
  if (card.kind === "draw6") return 6;
  if (card.kind === "draw10") return 10;
  return 0;
}

function cloneState(state: GameState): GameState {
  return {
    ...state,
    players: state.players.map((player) => ({ ...player, hand: [...player.hand] })),
    drawPile: [...state.drawPile],
    discardPile: [...state.discardPile],
    playedHistory: [...state.playedHistory],
    pendingColorSelection: state.pendingColorSelection ? { ...state.pendingColorSelection } : undefined,
    pendingHandSwap: state.pendingHandSwap ? { ...state.pendingHandSwap } : undefined,
    pendingHandRotation: state.pendingHandRotation ? { ...state.pendingHandRotation } : undefined,
    adminPlayerIds: state.adminPlayerIds ? [...state.adminPlayerIds] : undefined,
    recentActionIds: state.recentActionIds ? state.recentActionIds.map((entry) => ({ ...entry })) : undefined,
  };
}

function drawOne(next: GameState, playerIndex: number): Card | undefined {
  refillIfNeeded(next);
  const card = next.drawPile.pop();
  if (card) {
    next.players[playerIndex].hand.push(card);
    next.players[playerIndex].saidUno = false;
  }
  return card;
}

function drawPenalty(next: GameState, playerIndex: number, amount: number): number {
  let drawn = 0;
  for (let i = 0; i < amount; i++) {
    if (drawOne(next, playerIndex)) drawn++;
    else break;
  }
  return drawn;
}

function applyMercyIfOverLimit(next: GameState, playerIndex: number): string {
  const player = next.players[playerIndex];
  if (!player || player.eliminated || player.hand.length <= MERCY_HAND_LIMIT) return "";
  const placement = activePlayerCount(next);
  player.eliminated = true;
  player.placement = placement;
  player.saidUno = false;
  if (next.unoPendingPlayerId === player.id) next.unoPendingPlayerId = undefined;
  if (next.turnIndex === playerIndex) {
    next.drawnCardId = undefined;
    next.forcedCardId = undefined;
  }
  if (player.hand.length > 0) {
    next.drawPile.unshift(...shuffle(player.hand));
    player.hand = [];
  }
  return `${player.name} exceeded ${MERCY_HAND_LIMIT} cards and is out (#${placement} Last).`;
}

function enforceUnoCall(next: GameState): string {
  if (!next.unoPendingPlayerId) return "";
  const missedIndex = next.players.findIndex((player) => player.id === next.unoPendingPlayerId);
  next.unoPendingPlayerId = undefined;
  if (missedIndex < 0 || !next.rules.unoPenalty || next.players[missedIndex].eliminated) return "";
  drawPenalty(next, missedIndex, 2);
  next.players[missedIndex].saidUno = false;
  const mercyNote = applyMercyIfOverLimit(next, missedIndex);
  return `${next.players[missedIndex].name} missed UNO and draws 2.${mercyNote ? ` ${mercyNote}` : ""}`;
}

function canDrawState(state: GameState, playerId: string): boolean {
  const active = activePlayer(state);
  if (state.status !== "playing" || !active || active.eliminated || active.id !== playerId ||
    hasPendingDecision(state) || state.forcedCardId || state.drawnCardId) return false;
  if (state.pendingDraw > 0 || !state.rules.drawUntilPlayable) return true;
  const hand = active.hand;
  return !hand.some((held) => canMatchCard(held, state));
}

export function canDraw(state: GameState, playerId: string): boolean {
  return canDrawState(state, playerId);
}

function finishWinner(state: GameState, winnerId?: string): GameState {
  if (!winnerId) return state;
  const winnerIndex = state.players.findIndex((player) => player.id === winnerId);
  if (winnerIndex < 0) return state;
  const players = state.players.map((player, index) =>
    index === winnerIndex ? { ...player, placement: 1 } : player,
  );
  const winner = players[winnerIndex];
  return {
    ...state,
    players,
    status: "won",
    winnerId,
    pendingWinnerId: undefined,
    pendingDraw: 0,
    pendingKind: undefined,
    pendingColorSelection: undefined,
    pendingHandSwap: undefined,
    pendingHandRotation: undefined,
    drawnCardId: undefined,
    forcedCardId: undefined,
    lastAction: `${winner.name} wins the round!`,
  };
}

function finalizeAfterEliminations(next: GameState, note = ""): GameState {
  if (next.pendingWinnerId) {
    const won = finishWinner(next, next.pendingWinnerId);
    if (note) won.lastAction = `${note} ${won.lastAction}`;
    return won;
  }
  const survivors = next.players.filter((player) => !player.eliminated);
  if (survivors.length === 1) {
    const won = finishWinner(next, survivors[0].id);
    if (note) won.lastAction = `${note} ${won.lastAction}`;
    return won;
  }
  return next;
}

function activeNonEliminatedIndices(state: GameState): number[] {
  return state.players
    .map((player, idx) => ({ player, idx }))
    .filter(({ player }) => !player.eliminated)
    .map(({ idx }) => idx);
}

export function getEligibleSwapTargets(state: GameState, actorId: string): UnoPlayer[] {
  return state.players.filter(
    (player) => player.id !== actorId && !player.eliminated && player.hand.length > 0,
  );
}

function resolveCardEffect(next: GameState, actorIndex: number, card: Card): GameState {
  const actorNow = next.players[actorIndex];

  // Evaluate immediate empty-hand win BEFORE optional 7/0 effects (7 and 0 are never draw-stack cards).
  if (actorNow && !actorNow.eliminated && actorNow.hand.length === 0 && !isDrawCard(card)) {
    return finishWinner(next, actorNow.id);
  }

  if (actorNow && !actorNow.eliminated && actorNow.hand.length === 1 && !actorNow.saidUno) {
    next.unoPendingPlayerId = actorNow.id;
    actorNow.saidUno = false;
  }

  if (next.rules.sevenZero && card.kind === "number" && actorNow && !actorNow.eliminated && actorNow.hand.length > 0) {
    if (card.value === 7 && getEligibleSwapTargets(next, actorNow.id).length > 0) {
      next.pendingHandSwap = { playerId: actorNow.id, cardId: card.id };
      next.turnIndex = actorIndex;
      next.lastAction += ` Choose a player to swap hands with or keep your hand.`;
      return finalizeAfterEliminations(next);
    }
    if (card.value === 0 && activeNonEliminatedIndices(next).length > 1) {
      next.pendingHandRotation = { playerId: actorNow.id, cardId: card.id };
      next.turnIndex = actorIndex;
      next.lastAction += ` Choose whether to rotate hands or keep current hands.`;
      return finalizeAfterEliminations(next);
    }
  }

  if (card.kind === "reverse") {
    next.direction = (next.direction * -1) as 1 | -1;
    const liveCount = activePlayerCount(next);
    next.turnIndex = nextIndexFrom(next, actorIndex, liveCount === 2 ? 2 : 1);
    next.lastAction += liveCount === 2 ? " Direction reversed; in a two-player game you play again." : " Direction reversed.";
  } else if (card.kind === "skip") {
    const skippedIndex = nextIndexFrom(next, actorIndex, 1);
    next.turnIndex = nextIndexFrom(next, actorIndex, 2);
    next.lastAction += ` ${next.players[skippedIndex].name} is skipped.`;
  } else if (card.kind === "skipAll") {
    next.turnIndex = actorIndex;
    next.lastAction += ` Everyone else is skipped — play ${next.currentColor} again!`;
  } else if (isDrawCard(card)) {
    const targetIndex = nextIndexFrom(next, actorIndex, 1);
    const targetPlayer = next.players[targetIndex];
    if (card.kind === "drawPile") {
      const targetColor = next.currentColor === "wild" ? "red" : next.currentColor;
      let drawnCount = 0;
      let matchedColor = false;
      while (targetPlayer.hand.length <= MERCY_HAND_LIMIT) {
        const drawn = drawOne(next, targetIndex);
        if (!drawn) break;
        drawnCount++;
        if (drawn.color === targetColor) {
          matchedColor = true;
          break;
        }
      }
      const mercyNote = applyMercyIfOverLimit(next, targetIndex);
      next.turnIndex = nextIndexFrom(next, targetIndex, 1);
      if (mercyNote) {
        next.lastAction += ` ${targetPlayer.name} drew ${drawnCount} card${drawnCount === 1 ? "" : "s"} for ${targetColor}. ${mercyNote}`;
      } else if (drawnCount === 0) {
        next.lastAction += ` ${targetPlayer.name} could not draw from the empty deck; the turn passes.`;
      } else {
        next.lastAction += matchedColor
          ? ` ${targetPlayer.name} drew ${drawnCount} card${drawnCount === 1 ? "" : "s"} until getting ${targetColor} and lost the turn.`
          : ` ${targetPlayer.name} drew ${drawnCount} card${drawnCount === 1 ? "" : "s"} and lost the turn.`;
      }
      if (actorNow.hand.length === 0) return finishWinner(next, actorNow.id);
      if (mercyNote) return finalizeAfterEliminations(next, mercyNote);
    } else {
      const penalty = penaltyFor(card);
      const isActiveStack = next.pendingDraw > 0;
      const canStackPenalty = isActiveStack || (
        next.rules.stacking && penalty > 0 &&
        (drawKindFamily(card.kind) !== "draw4" || next.rules.stackWild4)
      );
      if (canStackPenalty) {
        next.pendingDraw += penalty;
        next.pendingKind = card.kind;
        next.turnIndex = targetIndex;
        next.lastAction += ` Stack another ${displayCard(card)} or draw ${next.pendingDraw}.`;
      } else {
        const drawn = drawPenalty(next, targetIndex, penalty);
        const mercyNote = applyMercyIfOverLimit(next, targetIndex);
        next.turnIndex = nextIndexFrom(next, targetIndex, 1);
        next.lastAction += penalty > 0
          ? ` ${targetPlayer.name} draws ${drawn} and loses the turn.${mercyNote ? ` ${mercyNote}` : ""}`
          : ` ${targetPlayer.name} loses the turn.`;
        if (actorNow.hand.length === 0) return finishWinner(next, actorNow.id);
        if (mercyNote) return finalizeAfterEliminations(next, mercyNote);
      }
    }
  } else {
    next.turnIndex = nextIndexFrom(next, actorIndex, 1);
  }

  if (actorNow.hand.length === 0 && !actorNow.eliminated) {
    if (next.pendingDraw > 0) {
      next.pendingWinnerId = actorNow.id;
    } else {
      return finishWinner(next, actorNow.id);
    }
  }
  return finalizeAfterEliminations(next);
}

function applyAllDrop(next: GameState, actorIndex: number, card: Card, dropColor: Exclude<Color, "wild">): Card[] {
  const actor = next.players[actorIndex];
  const extraDrops = actor.hand.filter((item) => item.id !== card.id && item.color === dropColor);
  if (extraDrops.length === 0) return [];
  actor.hand = actor.hand.filter((item) => item.id !== card.id && item.color !== dropColor);
  if (actor.hand.length === 0) {
    actor.saidUno = false;
    next.unoPendingPlayerId = undefined;
  }
  return extraDrops;
}

export function playCard(
  state: GameState,
  cardId: string,
  chosenColor?: Exclude<Color, "wild">,
  playerId = activePlayer(state)?.id,
): { state?: GameState; error?: string } {
  const validation = playerId ? validatePlay(state, playerId, cardId) : { valid: false, error: "No active player." };
  if (!validation.valid) return { error: validation.error };
  const actorIndex = state.turnIndex;
  const player = state.players[actorIndex];
  const card = player.hand.find((item) => item.id === cardId)!;
  const calledUnoBeforePlay = player.hand.length === 2 && player.saidUno;
  if (validation.requiresColor && !chosenColor) {
    const next = cloneState(state);
    const missedUnoMessage = enforceUnoCall(next);
    if (activePlayerCount(next) === 1) {
      return { state: finalizeAfterEliminations(next, missedUnoMessage) };
    }
    next.players[actorIndex].hand = next.players[actorIndex].hand.filter((item) => item.id !== cardId);
    next.players[actorIndex].saidUno = calledUnoBeforePlay;
    next.discardPile.push(card);
    next.playedHistory.push(card);
    next.pendingColorSelection = { playerId: player.id, cardId };
    next.drawnCardId = undefined;
    next.forcedCardId = undefined;
    next.lastPlayerId = player.id;
    next.lastAction = `${player.name} played ${displayCard(card)}. Choose a color.${missedUnoMessage ? ` ${missedUnoMessage}` : ""}`;
    if (next.players[actorIndex].hand.length === 1 && !calledUnoBeforePlay) next.unoPendingPlayerId = player.id;
    return { state: next };
  }
  if (validation.requiresColor && !COLORS.includes(chosenColor!)) return { error: "Choose red, blue, green, or yellow." };

  const next = cloneState(state);
  const missedUnoMessage = enforceUnoCall(next);
  const resolvedColor = card.color === "wild" ? chosenColor! : card.color;
  next.players[actorIndex].hand = next.players[actorIndex].hand.filter((item) => item.id !== cardId);
  next.players[actorIndex].saidUno = calledUnoBeforePlay;
  const extraDrops = card.kind === "drawAll" ? applyAllDrop(next, actorIndex, card, resolvedColor) : [];
  next.discardPile.push(...extraDrops, card);
  next.playedHistory.push(...extraDrops, card);
  next.currentColor = resolvedColor;
  next.lastAction = extraDrops.length > 0
    ? `${player.name} played ${displayCard(card)} and dropped ${extraDrops.length} ${resolvedColor} card${extraDrops.length === 1 ? "" : "s"}.${missedUnoMessage ? ` ${missedUnoMessage}` : ""}`
    : `${player.name} played ${displayCard(card)}.${missedUnoMessage ? ` ${missedUnoMessage}` : ""}`;
  next.drawnCardId = undefined;
  next.forcedCardId = undefined;
  next.lastPlayerId = player.id;
  return { state: resolveCardEffect(next, actorIndex, card) };
}

/** Completes the mandatory color choice created when a wild is played. */
export function chooseColor(
  state: GameState,
  playerId: string,
  color: Exclude<Color, "wild">,
): GameState {
  const pending = state.pendingColorSelection;
  if (state.status !== "playing" || !pending || pending.playerId !== playerId || !COLORS.includes(color)) return state;
  const next = cloneState(state);
  const actorIndex = next.players.findIndex((player) => player.id === playerId);
  const card = next.discardPile.find((item) => item.id === pending.cardId);
  if (actorIndex < 0 || !card) return state;
  next.pendingColorSelection = undefined;
  next.currentColor = color;
  const extraDrops = card.kind === "drawAll" ? applyAllDrop(next, actorIndex, card, color) : [];
  if (extraDrops.length > 0) {
    const idx = next.discardPile.findIndex((item) => item.id === card.id);
    if (idx >= 0) next.discardPile.splice(idx, 0, ...extraDrops);
    const hIdx = next.playedHistory.findIndex((item) => item.id === card.id);
    if (hIdx >= 0) next.playedHistory.splice(hIdx, 0, ...extraDrops);
    next.lastAction = `${next.players[actorIndex].name} chose ${color} and dropped ${extraDrops.length} ${color} card${extraDrops.length === 1 ? "" : "s"}.`;
  } else {
    next.lastAction = `${next.players[actorIndex].name} chose ${color}.`;
  }
  return resolveCardEffect(next, actorIndex, card);
}

/** Resolves a pending 7 hand-swap by exchanging hands with a chosen active opponent. */
export function chooseHandSwapTarget(
  state: GameState,
  playerId: string,
  targetPlayerId: string,
): { state?: GameState; error?: string } {
  const pending = state.pendingHandSwap;
  if (state.status !== "playing" || !pending) {
    return { error: "There is no hand swap waiting right now." };
  }
  if (pending.playerId !== playerId) {
    return { error: "Wait for your turn to choose a swap target." };
  }
  if (state.pendingColorSelection || state.pendingHandRotation) {
    return { error: "Complete the active choice first." };
  }
  const actorIndex = state.players.findIndex((player) => player.id === playerId && !player.eliminated);
  if (actorIndex < 0) return { error: "Only active players can swap hands." };
  if (targetPlayerId === playerId) return { error: "Choose another active player or keep your hand." };

  const targetIndex = state.players.findIndex((player) => player.id === targetPlayerId);
  const target = targetIndex >= 0 ? state.players[targetIndex] : undefined;
  if (!target || target.eliminated || target.hand.length === 0) {
    return { error: "You cannot swap hands with an eliminated or inactive player." };
  }

  const next = cloneState(state);
  next.pendingHandSwap = undefined;
  const nextActor = next.players[actorIndex];
  const nextTarget = next.players[targetIndex];
  [nextActor.hand, nextTarget.hand] = [nextTarget.hand, nextActor.hand];
  nextActor.saidUno = false;
  nextTarget.saidUno = false;
  if (next.unoPendingPlayerId === nextActor.id || next.unoPendingPlayerId === nextTarget.id) {
    next.unoPendingPlayerId = undefined;
  }
  next.turnIndex = nextIndexFrom(next, actorIndex, 1);
  next.lastAction = `${nextActor.name} swapped hands with ${nextTarget.name}.`;
  return { state: finalizeAfterEliminations(next) };
}

/** Resolves a pending 7 decision by keeping the current hand without swapping. */
export function keepHand(state: GameState, playerId: string): { state?: GameState; error?: string } {
  const pending = state.pendingHandSwap;
  if (state.status !== "playing" || !pending) {
    return { error: "There is no hand swap waiting right now." };
  }
  if (pending.playerId !== playerId) {
    return { error: "Wait for your turn to finish this choice." };
  }
  const actorIndex = state.players.findIndex((player) => player.id === playerId && !player.eliminated);
  if (actorIndex < 0) return { error: "Only active players can complete this choice." };

  const next = cloneState(state);
  next.pendingHandSwap = undefined;
  next.turnIndex = nextIndexFrom(next, actorIndex, 1);
  next.lastAction = `${next.players[actorIndex].name} kept their hand.`;
  return { state: finalizeAfterEliminations(next) };
}

/** Resolves a pending 0 decision by rotating all active non-eliminated hands in turn direction. */
export function confirmHandRotation(state: GameState, playerId: string): { state?: GameState; error?: string } {
  const pending = state.pendingHandRotation;
  if (state.status !== "playing" || !pending) {
    return { error: "There is no hand rotation waiting right now." };
  }
  if (pending.playerId !== playerId) {
    return { error: "Wait for your turn to confirm table rotation." };
  }
  if (state.pendingColorSelection || state.pendingHandSwap) {
    return { error: "Complete the active choice first." };
  }
  const actorIndex = state.players.findIndex((player) => player.id === playerId && !player.eliminated);
  if (actorIndex < 0) return { error: "Only active players can rotate hands." };

  const next = cloneState(state);
  next.pendingHandRotation = undefined;
  const activeIndices = activeNonEliminatedIndices(next);
  if (activeIndices.length > 1) {
    const hands = activeIndices.map((idx) => next.players[idx].hand);
    activeIndices.forEach((targetIdx, pos) => {
      const sourcePos = (pos - next.direction + activeIndices.length) % activeIndices.length;
      next.players[targetIdx].hand = hands[sourcePos];
      next.players[targetIdx].saidUno = false;
    });
    next.unoPendingPlayerId = undefined;
  }
  next.turnIndex = nextIndexFrom(next, actorIndex, 1);
  next.lastAction = `${next.players[actorIndex].name} rotated all active hands ${next.direction === 1 ? "clockwise" : "counterclockwise"}.`;
  return { state: finalizeAfterEliminations(next) };
}

/** Resolves a pending 0 decision by skipping rotation and continuing with current hands. */
export function skipHandRotation(state: GameState, playerId: string): { state?: GameState; error?: string } {
  const pending = state.pendingHandRotation;
  if (state.status !== "playing" || !pending) {
    return { error: "There is no hand rotation waiting right now." };
  }
  if (pending.playerId !== playerId) {
    return { error: "Wait for your turn to finish this choice." };
  }
  const actorIndex = state.players.findIndex((player) => player.id === playerId && !player.eliminated);
  if (actorIndex < 0) return { error: "Only active players can complete this choice." };

  const next = cloneState(state);
  next.pendingHandRotation = undefined;
  next.turnIndex = nextIndexFrom(next, actorIndex, 1);
  next.lastAction = `${next.players[actorIndex].name} kept everyone's current hands.`;
  return { state: finalizeAfterEliminations(next) };
}

export function drawCards(state: GameState, count = 1, playerId = activePlayer(state)?.id): GameState {
  const current = activePlayer(state);
  if (state.status !== "playing" || !playerId || !current || current.eliminated || playerId !== current.id || hasPendingDecision(state)) return state;
  if (state.pendingDraw <= 0 && (state.forcedCardId || state.drawnCardId)) return state;

  const next = cloneState(state);
  const currentIdx = next.turnIndex;
  const player = next.players[currentIdx];
  const missedUnoMessage = enforceUnoCall(next);
  player.saidUno = false;
  if (next.pendingDraw > 0) {
    const penalty = next.pendingDraw;
    const drawn = drawPenalty(next, currentIdx, penalty);
    next.pendingDraw = 0;
    next.pendingKind = undefined;
    next.forcedCardId = undefined;
    next.drawnCardId = undefined;
    const mercyNote = applyMercyIfOverLimit(next, currentIdx);
    next.turnIndex = nextIndexFrom(next, currentIdx, 1);
    next.lastAction = `${player.name} drew ${drawn} penalty cards and lost the turn.${missedUnoMessage ? ` ${missedUnoMessage}` : ""}${mercyNote ? ` ${mercyNote}` : ""}`;
    if (mercyNote || next.pendingWinnerId) return finalizeAfterEliminations(next, mercyNote);
    return next;
  }

  const hand = next.players[currentIdx].hand;
  let drawn = 0;
  let lastDrawn: Card | undefined;
  if (next.rules.drawUntilPlayable) {
    // The house rule only triggers when the player has no legal card.
    if (hand.some((card) => canMatchCard(card, next))) return state;
    do {
      lastDrawn = drawOne(next, currentIdx);
      if (lastDrawn) drawn++;
    } while (lastDrawn && !canMatchCard(lastDrawn, next) && player.hand.length <= MERCY_HAND_LIMIT);
  } else {
    const drawCount = Math.max(1, Math.floor(count));
    for (let i = 0; i < drawCount; i++) {
      lastDrawn = drawOne(next, currentIdx);
      if (lastDrawn) drawn++;
      else break;
    }
  }

  const mercyNote = applyMercyIfOverLimit(next, currentIdx);
  if (mercyNote) {
    next.drawnCardId = undefined;
    next.forcedCardId = undefined;
    next.turnIndex = nextIndexFrom(next, currentIdx, 1);
    next.lastAction = `${player.name} drew ${drawn === 1 ? "a card" : `${drawn} cards`}. ${mercyNote}${missedUnoMessage ? ` ${missedUnoMessage}` : ""}`;
    return finalizeAfterEliminations(next, mercyNote);
  }

  const playable = lastDrawn && canMatchCard(lastDrawn, next);
  if (playable && lastDrawn) {
    next.drawnCardId = lastDrawn.id;
    if (next.rules.forcedPlay || next.rules.drawUntilPlayable) next.forcedCardId = lastDrawn.id;
  } else {
    next.drawnCardId = undefined;
    next.forcedCardId = undefined;
    next.turnIndex = nextIndexFrom(next, currentIdx, 1);
  }
  next.lastAction = drawn === 0
    ? `${player.name} could not draw; the turn passes.`
    : `${player.name} drew ${drawn === 1 ? "a card" : `${drawn} cards`}${playable ? " — playable card found." : "."}${missedUnoMessage ? ` ${missedUnoMessage}` : ""}`;
  return finalizeAfterEliminations(next);
}

/** Picks a specific available card from the live draw pile into the active player's hand on their turn. */
export function adminPickCard(
  state: GameState,
  playerId: string,
  cardId: string,
): { state?: GameState; error?: string } {
  if (state.status !== "playing") return { error: "This round is already over." };
  if (hasPendingDecision(state)) return { error: "Complete the active choice first." };
  const current = activePlayer(state);
  if (!current || current.eliminated || current.id !== playerId) return { error: "Wait for your turn to take a card." };

  const next = cloneState(state);
  refillIfNeeded(next);
  const deckIndex = next.drawPile.findIndex((card) => card.id === cardId);
  if (deckIndex < 0) return { error: "That card is no longer available in the deck." };

  const actorIndex = next.turnIndex;
  const actor = next.players[actorIndex];
  const missedUnoMessage = enforceUnoCall(next);
  if (activePlayerCount(next) === 1) {
    return { state: finalizeAfterEliminations(next, missedUnoMessage) };
  }

  const [pickedCard] = next.drawPile.splice(deckIndex, 1);
  actor.hand.push(pickedCard);
  actor.saidUno = false;
  next.drawnCardId = undefined;
  next.forcedCardId = undefined;

  const mercyNote = applyMercyIfOverLimit(next, actorIndex);
  if (mercyNote) {
    next.turnIndex = nextIndexFrom(next, actorIndex, 1);
    next.lastAction = `${actor.name} drew a card. ${mercyNote}${missedUnoMessage ? ` ${missedUnoMessage}` : ""}`;
    return { state: finalizeAfterEliminations(next, mercyNote) };
  }

  next.turnIndex = actorIndex;
  next.lastAction = `${actor.name} drew a card.${missedUnoMessage ? ` ${missedUnoMessage}` : ""}`;
  return { state: next };
}

function pickBestAutoColor(hand: Card[], fallback: Color): Exclude<Color, "wild"> {
  const counts: Record<Exclude<Color, "wild">, number> = { red: 0, blue: 0, green: 0, yellow: 0 };
  for (const card of hand) {
    if (card.color !== "wild") counts[card.color]++;
  }
  let best: Exclude<Color, "wild"> = fallback === "wild" ? "red" : fallback;
  let maxCount = -1;
  for (const color of COLORS) {
    if (counts[color] > maxCount) {
      maxCount = counts[color];
      best = color;
    }
  }
  return best;
}

/** Auto-plays a legal card on timeout if available; otherwise draws one card and passes. */
export function timeoutTurn(state: GameState, playerId = activePlayer(state)?.id): GameState {
  const player = activePlayer(state);
  if (state.status !== "playing" || !playerId || !player || player.eliminated || player.id !== playerId || state.pendingColorSelection) return state;
  if (state.pendingHandSwap) {
    if (state.pendingHandSwap.playerId !== playerId) return state;
    const kept = keepHand(state, playerId).state;
    return kept ? { ...kept, lastAction: `${player.name} ran out of time and kept their hand.` } : state;
  }
  if (state.pendingHandRotation) {
    if (state.pendingHandRotation.playerId !== playerId) return state;
    const skipped = skipHandRotation(state, playerId).state;
    return skipped ? { ...skipped, lastAction: `${player.name} ran out of time and skipped hand rotation.` } : state;
  }

  const autoCard =
    player.hand.find((card) => card.color !== "wild" && canMatchCard(card, state)) ??
    player.hand.find((card) => canMatchCard(card, state));

  if (autoCard) {
    const chosenColor = autoCard.color === "wild"
      ? pickBestAutoColor(player.hand.filter((item) => item.id !== autoCard.id), state.currentColor)
      : undefined;
    const result = playCard(state, autoCard.id, chosenColor, playerId);
    if (result.state) {
      let resolved = result.state;
      if (resolved.pendingHandSwap) {
        resolved = keepHand(resolved, playerId).state ?? resolved;
      } else if (resolved.pendingHandRotation) {
        resolved = skipHandRotation(resolved, playerId).state ?? resolved;
      }
      const actionSuffix = resolved.status === "won"
        ? ` ${resolved.lastAction}`
        : "";
      return {
        ...resolved,
        lastAction: `${player.name} ran out of time and auto-played ${displayCard(autoCard)}${chosenColor ? ` (${chosenColor})` : ""}.${actionSuffix}`,
      };
    }
  }

  if (state.pendingDraw > 0) return drawCards(state, 1, playerId);

  const next = cloneState(state);
  const playerIndex = next.turnIndex;
  const timedOutPlayer = next.players[playerIndex];
  const missedUnoMessage = enforceUnoCall(next);
  const drawn = drawOne(next, playerIndex);
  timedOutPlayer.saidUno = false;
  const mercyNote = applyMercyIfOverLimit(next, playerIndex);
  next.drawnCardId = undefined;
  next.forcedCardId = undefined;
  next.turnIndex = nextIndexFrom(next, playerIndex, 1);
  next.lastAction = mercyNote
    ? `${timedOutPlayer.name} ran out of time and drew a card. ${mercyNote}`
    : `${timedOutPlayer.name} ran out of time and drew ${drawn ? "a card" : "no cards"}; the turn passes.${missedUnoMessage ? ` ${missedUnoMessage}` : ""}`;
  if (mercyNote) return finalizeAfterEliminations(next, mercyNote);
  return finalizeAfterEliminations(next);
}

export function canEndTurn(state: GameState, playerId: string): boolean {
  const active = activePlayer(state);
  return state.status === "playing" && !!active && !active.eliminated && active.id === playerId &&
    !hasPendingDecision(state) && !state.pendingDraw && !!state.drawnCardId &&
    !state.forcedCardId;
}

export function endTurn(state: GameState, playerId: string): GameState {
  if (!canEndTurn(state, playerId)) return state;
  const next = cloneState(state);
  const actorIndex = next.turnIndex;
  const missedUnoMessage = enforceUnoCall(next);
  next.drawnCardId = undefined;
  next.forcedCardId = undefined;
  next.turnIndex = nextIndexFrom(next, actorIndex, 1);
  next.lastAction = `${next.players[actorIndex].name} ended the turn after drawing.${missedUnoMessage ? ` ${missedUnoMessage}` : ""}`;
  return finalizeAfterEliminations(next);
}

export function canDeclareUno(state: GameState, playerId: string): boolean {
  if (state.status !== "playing" || hasPendingDecision(state)) return false;
  const player = state.players.find((item) => item.id === playerId);
  if (!player || player.eliminated) return false;
  if (state.unoPendingPlayerId === playerId && player.hand.length === 1) return true;
  return activePlayer(state)?.id === playerId && player.hand.length === 2 && !player.saidUno;
}

export function declareUno(state: GameState, playerId = state.unoPendingPlayerId): GameState {
  if (!playerId || !canDeclareUno(state, playerId)) return state;
  const players = state.players.map((player) => ({ ...player, hand: [...player.hand] }));
  const targetIndex = players.findIndex((player) => player.id === playerId);
  players[targetIndex].saidUno = true;
  const isPreCall = players[targetIndex].hand.length === 2;
  return {
    ...state,
    players,
    unoPendingPlayerId: isPreCall ? state.unoPendingPlayerId : undefined,
    lastAction: isPreCall
      ? `${players[targetIndex].name} called UNO before playing down to one card!`
      : `${players[targetIndex].name} called UNO!`,
  };
}

export function displayCard(card: Card): string {
  if (card.kind === "number") return String(card.value);
  return {
    skip: "Skip",
    skipAll: "Skip All",
    reverse: "Reverse",
    draw2: "+2",
    draw4: "+4",
    draw6: "+6",
    draw10: "+10",
    drawAll: "All Drop",
    drawPile: "Wild Pick",
    wild: "Wild",
    wild4: "+4",
  }[card.kind];
}

export function roomCode(random = Math.random): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: 6 }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
}
