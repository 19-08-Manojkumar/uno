import { describe, expect, it } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  activePlayer,
  adminPickCard,
  canDeclareUno,
  canDraw,
  canEndTurn,
  canPlay,
  chooseColor,
  declareUno,
  DEFAULT_RULES,
  displayCard,
  drawCards,
  endTurn,
  getRotationInfo,
  makeDeck,
  MAX_PLAYERS,
  MERCY_HAND_LIMIT,
  playCard,
  roomCode,
  startGame,
  timeoutTurn,
  validatePlay,
} from "./uno-engine";
import { extractOnlineErrorMessage, isLargeTableMode, playerGameView, publicGameView, ROOM_FULL_MESSAGE, validateRoomJoinCapacity } from "./online-game";
import {
  buildAdminCookieHeader,
  isAdminSecretMatch,
  isSessionAdmin,
  signAdminToken,
  verifyAdminToken,
} from "./admin-auth";
import {
  applyOnlinePresenceToPlayers,
  applyRoomBroadcastToState,
  classifyBroadcastEvent,
  predictOptimisticAction,
  shouldApplySyncSnapshot,
} from "./optimistic-uno";
import { buildRoomActionBroadcast, buildRoomStartBroadcast, buildTableReactionBroadcast, isTableReactionBroadcast, roomChannelName } from "./realtime-broadcast";
import { generateRandomProfile, PLAYER_AVATARS, resolveStoredProfile } from "./player-profile";
import { buildSiteMetadata, buildStructuredDataJsonLd, DEFAULT_SITE_URL, getSiteUrl, SITE_NAME } from "./site-seo";
import { findTableSticker, TABLE_QUICK_EMOJIS, TABLE_STICKERS } from "./table-reactions";
import { createVoiceSnapshot } from "./voice-chat";
import { LargeTableRoster } from "../components/LargeTableRoster";
import { VoiceControlBar } from "../components/VoiceControlBar";

const players = [
  { id: "human", name: "Human", avatar: "H" },
  { id: "bot", name: "Bot", avatar: "B" },
  { id: "guest", name: "Guest", avatar: "G" },
  { id: "rally", name: "Rally", avatar: "R" },
];

function card(id: string, color: "red" | "blue" | "green" | "yellow" | "wild", kind: "number" | "skip" | "skipAll" | "reverse" | "draw2" | "draw4" | "draw6" | "draw10" | "drawAll" | "drawPile" | "wild" | "wild4", value: number | null = null) {
  return { id, color, kind, value };
}

function table(options: {
  count?: number;
  rules?: Partial<typeof DEFAULT_RULES>;
  color?: "red" | "blue" | "green" | "yellow";
  top?: ReturnType<typeof card>;
  humanHand?: ReturnType<typeof card>[];
  botHand?: ReturnType<typeof card>[];
  guestHand?: ReturnType<typeof card>[];
  drawPile?: ReturnType<typeof card>[];
} = {}) {
  const roster = players.slice(0, options.count ?? 2);
  const game = startGame(roster, 0, { ...DEFAULT_RULES, ...options.rules });
  const top = options.top ?? card("top-red-3", options.color ?? "red", "number", 3);
  game.turnIndex = 0;
  game.direction = 1;
  game.discardPile = [top];
  game.playedHistory = [top];
  game.currentColor = options.color ?? "red";
  game.pendingDraw = 0;
  game.pendingKind = undefined;
  game.pendingColorSelection = undefined;
  game.pendingWinnerId = undefined;
  game.drawnCardId = undefined;
  game.forcedCardId = undefined;
  game.unoPendingPlayerId = undefined;
  game.status = "playing";
  game.winnerId = undefined;
  game.players.forEach((player) => {
    player.hand = [];
    player.saidUno = false;
    player.eliminated = false;
    player.placement = undefined;
  });
  game.players[0].hand = options.humanHand ?? [];
  game.players[1].hand = options.botHand ?? [];
  if (game.players[2]) game.players[2].hand = options.guestHand ?? [];
  game.drawPile = options.drawPile ?? Array.from({ length: 24 }, (_, i) => card(`deck-${i}`, "yellow", "number", 8));
  return game;
}

describe("UNO engine and table rules", () => {
  it("builds the standard deck with fixed-color +4s and optional house cards", () => {
    expect(makeDeck()).toHaveLength(112);
    expect(makeDeck()).toHaveLength(112);
    expect(makeDeck({ ...DEFAULT_RULES, draw6: true, draw10: true, skipAll: true })).toHaveLength(124);
    expect(makeDeck({ ...DEFAULT_RULES, draw6: true, draw10: true, skipAll: true, drawAll: true, drawUntilPlayable: true })).toHaveLength(132);
    const fullDeck = makeDeck({ ...DEFAULT_RULES, skipAll: true, drawAll: true });
    for (const color of ["red", "blue", "green", "yellow"] as const) {
      expect(makeDeck().some((item) => item.id === `${color}-draw4` && item.color === color)).toBe(true);
      expect(fullDeck.some((item) => item.id === `${color}-skipAll` && item.color === color)).toBe(true);
      expect(fullDeck.some((item) => item.id === `${color}-drawAll` && item.color === color)).toBe(true);
    }
  });

  it("creates six-character room codes and deals the requested hand", () => {
    expect(roomCode(() => 0)).toHaveLength(6);
    const game = startGame(players.slice(0, 2), 5);
    expect(game.players.map((player) => player.hand)).toHaveLength(2);
    expect([5, 7]).toContain(game.players[0].hand.length);
    if (game.players[0].hand.length === 7) expect(game.discardPile[0].kind).toBe("draw2");
    expect(game.players[1].hand).toHaveLength(5);
  });

  it("matches the active color, number, action, and wild cards", () => {
    const game = table({ humanHand: [card("red-7", "red", "number", 7)] });
    expect(canPlay(card("red-7", "red", "number", 7), game)).toBe(true);
    expect(canPlay(card("blue-3", "blue", "number", 3), game)).toBe(true);
    expect(canPlay(card("blue-4", "blue", "number", 4), game)).toBe(false);
    expect(canPlay(card("blue-skip", "blue", "skip"), game)).toBe(false);
    expect(canPlay(card("wild-0", "wild", "wild"), game)).toBe(true);
  });

  it.each(["red", "blue", "green", "yellow"] as const)("plays a fixed-color %s +2 and makes the next player draw two", (color) => {
    const plusTwo = card(`${color}-draw2`, color, "draw2");
    const game = table({ color, humanHand: [plusTwo, card("human-spare", "blue", "number", 9)] });
    expect(displayCard(plusTwo)).toBe("+2");
    const next = playCard(game, plusTwo.id, undefined, "human").state!;
    expect(next.players[1].hand).toHaveLength(2);
    expect(next.pendingDraw).toBe(0);
    expect(next.turnIndex).toBe(0);
  });

  it.each(["red", "blue", "green", "yellow"] as const)("plays a fixed-color %s +4 and makes the next player draw four", (color) => {
    const plusFour = card(`${color}-draw4`, color, "draw4");
    const game = table({ color, humanHand: [plusFour, card("human-spare", "blue", "number", 9)] });
    expect(displayCard(plusFour)).toBe("+4");
    expect(canPlay(plusFour, game)).toBe(true);
    const next = playCard(game, plusFour.id, undefined, "human").state!;
    expect(next.players[1].hand).toHaveLength(4);
    expect(next.turnIndex).toBe(0);
  });

  it("requires a chosen color before a Wild can advance the turn", () => {
    const wild = card("wild-0", "wild", "wild");
    const game = table({ humanHand: [wild, card("human-spare", "green", "number", 8)] });
    expect(validatePlay(game, "human", wild.id)).toMatchObject({ valid: true, requiresColor: true });
    const pending = playCard(game, wild.id, undefined, "human").state!;
    expect(pending.pendingColorSelection?.playerId).toBe("human");
    expect(pending.turnIndex).toBe(0);
    expect(canPlay(pending.players[0].hand[0], pending)).toBe(false);
    const resolved = chooseColor(pending, "human", "blue");
    expect(resolved.currentColor).toBe("blue");
    expect(resolved.pendingColorSelection).toBeUndefined();
    expect(resolved.turnIndex).toBe(1);
  });

  it("allows Wild +4 with a matching-color card and applies its penalty", () => {
    const wildFour = card("wild4-0", "wild", "wild4");
    const game = table({ humanHand: [wildFour, card("red-match", "red", "number", 9)] });
    expect(canPlay(wildFour, game)).toBe(true);
    const pending = playCard(game, wildFour.id, undefined, "human").state!;
    const resolved = chooseColor(pending, "human", "green");
    expect(resolved.currentColor).toBe("green");
    expect(resolved.players[1].hand).toHaveLength(4);
    expect(resolved.turnIndex).toBe(0);
  });

  it.each([
    { kind: "draw6" as const, amount: 6 },
    { kind: "draw10" as const, amount: 10 },
  ])("applies optional Wild $kind penalties", ({ kind, amount }) => {
    const game = table({
      rules: { draw6: true, draw10: true },
      humanHand: [card(`special-${kind}`, "wild", kind), card("human-spare", "blue", "number", 7)],
    });
    const pending = playCard(game, `special-${kind}`, undefined, "human").state!;
    const resolved = chooseColor(pending, "human", "yellow");
    expect(resolved.players[1].hand).toHaveLength(amount);
    expect(resolved.turnIndex).toBe(0);
  });

  it("reverses direction and chooses the next seat in the new direction", () => {
    const game = table({ count: 3, humanHand: [card("reverse", "red", "reverse"), card("spare", "blue", "number", 7)] });
    const next = playCard(game, "reverse", undefined, "human").state!;
    expect(next.direction).toBe(-1);
    expect(activePlayer(next).id).toBe("guest");
  });

  it("lets the same player act after Reverse in a two-player game", () => {
    const game = table({ humanHand: [card("reverse", "red", "reverse"), card("spare", "blue", "number", 7)] });
    const next = playCard(game, "reverse", undefined, "human").state!;
    expect(next.direction).toBe(-1);
    expect(activePlayer(next).id).toBe("human");
  });

  it("reverses counterclockwise gameplay back to clockwise", () => {
    const game = table({ count: 3, humanHand: [card("reverse", "red", "reverse"), card("spare", "blue", "number", 7)] });
    game.direction = -1;
    const next = playCard(game, "reverse", undefined, "human").state!;
    expect(next.direction).toBe(1);
    expect(activePlayer(next).id).toBe("bot");
  });

  it.each([1, -1] as const)("skips exactly one player with direction %s", (direction) => {
    const game = table({ count: 3, humanHand: [card("skip", "red", "skip"), card("spare", "blue", "number", 7)] });
    game.direction = direction;
    const next = playCard(game, "skip", undefined, "human").state!;
    expect(activePlayer(next).id).toBe(direction === 1 ? "guest" : "bot");
  });

  it.each([1, -1] as const)("skips the adjacent seat in a four-player table with direction %s", (direction) => {
    const game = table({ count: 4, humanHand: [card("skip", "red", "skip"), card("spare", "blue", "number", 7)] });
    game.direction = direction;
    const next = playCard(game, "skip", undefined, "human").state!;
    expect(next.lastAction).toContain(direction === 1 ? "Bot is skipped" : "Rally is skipped");
    expect(activePlayer(next).id).toBe("guest");
  });

  it("accumulates matching +2 stacks and applies the full mandatory penalty", () => {
    const game = table({
      rules: { stacking: true },
      humanHand: [card("human-plus-two", "red", "draw2"), card("human-spare", "blue", "number", 7)],
      botHand: [card("bot-plus-two", "blue", "draw2"), card("bot-spare", "green", "number", 8)],
    });
    const firstUncalled = playCard(game, "human-plus-two", undefined, "human").state!;
    const first = declareUno(firstUncalled, "human");
    expect(first.pendingDraw).toBe(2);
    const second = playCard(first, "bot-plus-two", undefined, "bot").state!;
    expect(second.pendingDraw).toBe(4);
    expect(second.pendingKind).toBe("draw2");
    expect(canDraw(second, "human")).toBe(true);
    const paid = drawCards(second, 1, "human");
    expect(paid.players[0].hand).toHaveLength(5);
    expect(paid.pendingDraw).toBe(0);
    expect(activePlayer(paid).id).toBe("bot");
  });

  it("accumulates +4 penalties when the Stack +4 house rule is enabled", () => {
    const game = table({
      rules: { stacking: true, stackWild4: true },
      humanHand: [card("human-plus-four", "red", "draw4"), card("human-spare", "blue", "number", 7)],
      botHand: [card("bot-wild-four", "wild", "wild4"), card("bot-spare", "green", "number", 8)],
    });
    const firstUncalled = playCard(game, "human-plus-four", undefined, "human").state!;
    const first = declareUno(firstUncalled, "human");
    expect(first.pendingDraw).toBe(4);
    expect(canPlay(first.players[1].hand[0], first, "bot")).toBe(true);
    const colorChoice = playCard(first, "bot-wild-four", undefined, "bot").state!;
    const stacked = chooseColor(colorChoice, "bot", "yellow");
    expect(stacked.pendingDraw).toBe(8);
    const paid = drawCards(stacked, 1, "human");
    expect(paid.players[0].hand).toHaveLength(9);
    expect(paid.pendingDraw).toBe(0);
  });

  it("blocks unrelated cards during a penalty and draws the required count", () => {
    const game = table({ humanHand: [card("red-4", "red", "number", 4)] });
    game.pendingDraw = 2;
    game.pendingKind = "draw2";
    expect(canPlay(game.players[0].hand[0], game)).toBe(false);
    expect(canDraw(game, "human")).toBe(true);
    const paid = drawCards(game, 1, "human");
    expect(paid.players[0].hand).toHaveLength(3);
    expect(activePlayer(paid).id).toBe("bot");
  });

  it("allows only the newly drawn playable card and lets the player end their turn", () => {
    const playable = card("drawn-red-9", "red", "number", 9);
    const game = table({
      humanHand: [card("held-red-4", "red", "number", 4)],
      drawPile: [playable],
    });
    const drawn = drawCards(game, 1, "human");
    expect(drawn.drawnCardId).toBe(playable.id);
    expect(canPlay(drawn.players[0].hand[0], drawn, "human")).toBe(false);
    expect(canPlay(playable, drawn, "human")).toBe(true);
    expect(canEndTurn(drawn, "human")).toBe(true);
    const ended = endTurn(drawn, "human");
    expect(activePlayer(ended).id).toBe("bot");
    expect(ended.drawnCardId).toBeUndefined();
  });

  it("forces a playable draw when the forced-play rule is enabled", () => {
    const playable = card("forced-red-9", "red", "number", 9);
    const game = table({
      rules: { forcedPlay: true },
      humanHand: [card("held-red-4", "red", "number", 4)],
      drawPile: [playable],
    });
    const drawn = drawCards(game, 1, "human");
    expect(drawn.forcedCardId).toBe(playable.id);
    expect(canEndTurn(drawn, "human")).toBe(false);
    expect(canPlay(drawn.players[0].hand[0], drawn, "human")).toBe(false);
    expect(canPlay(playable, drawn, "human")).toBe(true);
  });

  it("passes the turn when a regular draw is not playable", () => {
    const game = table({
      humanHand: [],
      drawPile: [card("drawn-blue-8", "blue", "number", 8)],
    });
    const next = drawCards(game, 1, "human");
    expect(next.players[0].hand).toHaveLength(1);
    expect(next.drawnCardId).toBeUndefined();
    expect(activePlayer(next).id).toBe("bot");
  });

  it("draws one card and passes the turn when a player times out with no playable cards", () => {
    const timedOutCard = card("timeout-red-8", "red", "number", 8);
    const unplayable = card("held-blue-5", "blue", "number", 5);
    const game = table({ humanHand: [unplayable], drawPile: [timedOutCard] });
    const next = timeoutTurn(game, "human");
    expect(next.players[0].hand).toEqual([unplayable, timedOutCard]);
    expect(next.drawnCardId).toBeUndefined();
    expect(activePlayer(next).id).toBe("bot");
    expect(next.lastAction).toContain("ran out of time");
    expect(timeoutTurn(game, "bot")).toBe(game);
  });

  it("auto-plays a playable card without drawing from the deck when a turn times out", () => {
    const wildCard = card("held-wild", "wild", "wild");
    const matchingCard = card("held-red-7", "red", "number", 7);
    const spareBlue = card("held-blue-2", "blue", "number", 2);
    const game = table({
      humanHand: [wildCard, matchingCard, spareBlue],
      drawPile: [card("deck-untouched", "green", "number", 9)],
    });
    const deckBefore = game.drawPile.length;
    const next = timeoutTurn(game, "human");
    expect(next.drawPile).toHaveLength(deckBefore);
    expect(next.discardPile[next.discardPile.length - 1]).toEqual(matchingCard);
    expect(next.players[0].hand).toEqual([wildCard, spareBlue]);
    expect(activePlayer(next).id).toBe("bot");
    expect(next.lastAction).toContain("auto-played");
  });

  it("auto-plays a Wild card and selects a color automatically on timeout", () => {
    const wildCard = card("held-wild", "wild", "wild");
    const greenA = card("held-green-1", "green", "number", 1);
    const greenB = card("held-green-4", "green", "number", 4);
    const game = table({
      humanHand: [wildCard, greenA, greenB],
      drawPile: [card("deck-untouched", "yellow", "number", 9)],
    });
    const next = timeoutTurn(game, "human");
    expect(next.drawPile).toHaveLength(1);
    expect(next.pendingColorSelection).toBeUndefined();
    expect(next.currentColor).toBe("green");
    expect(next.discardPile[next.discardPile.length - 1]).toEqual(wildCard);
    expect(next.players[0].hand).toEqual([greenA, greenB]);
    expect(activePlayer(next).id).toBe("bot");
  });

  it("wins the round automatically if the timed-out player's final card is playable", () => {
    const finalPlayable = card("last-red-9", "red", "number", 9);
    const game = table({ humanHand: [finalPlayable] });
    const next = timeoutTurn(game, "human");
    expect(next.status).toBe("won");
    expect(next.winnerId).toBe("human");
    expect(next.players[0].hand).toHaveLength(0);
  });

  it("opens a post-play UNO call window for the player holding one card", () => {
    const game = table({ humanHand: [card("red-4", "red", "number", 4), card("spare", "blue", "number", 7)] });
    const played = playCard(game, "red-4", undefined, "human").state!;
    expect(canDeclareUno(played, "human")).toBe(true);
    expect(canDeclareUno(played, "bot")).toBe(false);
    expect(declareUno(played, "bot").unoPendingPlayerId).toBe("human");
    const called = declareUno(played, "human");
    expect(called.players[0].saidUno).toBe(true);
    expect(called.unoPendingPlayerId).toBeUndefined();
  });

  it("allows calling UNO with two cards before playing down to one", () => {
    const game = table({ humanHand: [card("red-4", "red", "number", 4), card("spare", "blue", "number", 7)] });
    expect(canDeclareUno(game, "human")).toBe(true);
    expect(canDeclareUno(game, "bot")).toBe(false);

    const called = declareUno(game, "human");
    expect(called.players[0].saidUno).toBe(true);
    expect(canDeclareUno(called, "human")).toBe(false);

    const played = playCard(called, "red-4", undefined, "human").state!;
    expect(played.players[0].hand).toHaveLength(1);
    expect(played.players[0].saidUno).toBe(true);
    expect(played.unoPendingPlayerId).toBeUndefined();
  });

  it("keeps a pre-called UNO through a Wild color choice", () => {
    const game = table({ humanHand: [card("wild", "wild", "wild"), card("spare", "blue", "number", 7)] });
    const called = declareUno(game, "human");
    const colorPending = playCard(called, "wild", undefined, "human").state!;
    expect(colorPending.unoPendingPlayerId).toBeUndefined();

    const played = chooseColor(colorPending, "human", "blue");
    expect(played.players[0].hand).toHaveLength(1);
    expect(played.players[0].saidUno).toBe(true);
    expect(played.unoPendingPlayerId).toBeUndefined();
  });

  it("penalizes a missed UNO call with two cards when the rule is enabled", () => {
    const game = table({
      humanHand: [card("red-4", "red", "number", 4), card("spare", "blue", "number", 7)],
      botHand: [card("bot-red-5", "red", "number", 5), card("bot-spare", "yellow", "number", 8)],
    });
    const oneLeft = playCard(game, "red-4", undefined, "human").state!;
    const missed = playCard(oneLeft, "bot-red-5", undefined, "bot").state!;
    expect(missed.players[0].hand).toHaveLength(3);
    expect(missed.unoPendingPlayerId).toBe("bot");
    expect(missed.lastAction).toContain("draws 2");
  });

  it("can disable the missed UNO penalty for a custom room", () => {
    const game = table({
      rules: { unoPenalty: false },
      humanHand: [card("red-4", "red", "number", 4), card("spare", "blue", "number", 7)],
      botHand: [card("bot-red-5", "red", "number", 5), card("bot-spare", "yellow", "number", 8)],
    });
    const oneLeft = playCard(game, "red-4", undefined, "human").state!;
    const missed = playCard(oneLeft, "bot-red-5", undefined, "bot").state!;
    expect(missed.players[0].hand).toHaveLength(1);
    expect(missed.unoPendingPlayerId).toBe("bot");
  });

  it("declares the winner after a final card and rejects later actions", () => {
    const game = table({ humanHand: [card("winning-red-4", "red", "number", 4)] });
    const won = playCard(game, "winning-red-4", undefined, "human").state!;
    expect(won.status).toBe("won");
    expect(won.winnerId).toBe("human");
    expect(playCard(won, "missing", undefined, "human").state).toBeUndefined();
    expect(drawCards(won, 1, "bot")).toBe(won);
  });

  it("preserves the newest discard and visual play history when recycling cards", () => {
    const oldA = card("old-a", "blue", "number", 1);
    const oldB = card("old-b", "green", "number", 2);
    const top = card("kept-top", "red", "number", 3);
    const game = table({ humanHand: [], drawPile: [] });
    game.discardPile = [oldA, oldB, top];
    game.playedHistory = [oldA, oldB, top];
    const next = drawCards(game, 1, "human");
    expect(next.discardPile).toEqual([top]);
    expect(next.playedHistory).toEqual([oldA, oldB, top]);
    expect(next.players[0].hand).toHaveLength(1);
  });

  it("uses the same turn and card legality for a human or AI seat", () => {
    const game = table({
      humanHand: [card("human-red-4", "red", "number", 4), card("human-spare", "blue", "number", 7)],
      botHand: [card("bot-red-5", "red", "number", 5)],
    });
    expect(playCard(game, "bot-red-5", undefined, "bot").error).toContain("not your turn");
    const humanMove = playCard(game, "human-red-4", undefined, "human").state!;
    expect(activePlayer(humanMove).id).toBe("bot");
    expect(canPlay(humanMove.players[1].hand[0], humanMove, "bot")).toBe(true);
    const aiMove = playCard(humanMove, "bot-red-5", undefined, "bot").state!;
    expect(activePlayer(aiMove).id).toBe("human");
  });

  it("keeps the turn on the same player with the card color after Skip All", () => {
    const redSkipAll = card("red-skipAll", "red", "skipAll");
    const redMatch = card("red-7", "red", "number", 7);
    const blueOther = card("blue-9", "blue", "number", 9);
    const game = table({
      count: 3,
      color: "red",
      rules: { skipAll: true },
      humanHand: [redSkipAll, redMatch, blueOther],
    });
    expect(displayCard(redSkipAll)).toBe("Skip All");
    const next = playCard(game, redSkipAll.id, undefined, "human").state!;
    expect(next.pendingColorSelection).toBeUndefined();
    expect(next.currentColor).toBe("red");
    expect(activePlayer(next).id).toBe("human");
    expect(canPlay(redMatch, next, "human")).toBe(true);
    expect(canPlay(blueOther, next, "human")).toBe(false);
    const followUp = playCard(next, redMatch.id, undefined, "human").state!;
    expect(activePlayer(followUp).id).toBe("bot");
  });

  it("drops all cards of the same color when playing All Drop", () => {
    const greenAllDrop = card("green-drawAll", "green", "drawAll");
    const greenA = card("green-2", "green", "number", 2);
    const greenB = card("green-skip", "green", "skip");
    const blueKeep = card("blue-5", "blue", "number", 5);
    const game = table({
      count: 3,
      color: "green",
      rules: { drawAll: true },
      humanHand: [greenAllDrop, greenA, greenB, blueKeep],
      botHand: [card("bot-card", "red", "number", 1)],
    });
    expect(displayCard(greenAllDrop)).toBe("All Drop");
    const next = playCard(game, greenAllDrop.id, undefined, "human").state!;
    expect(next.pendingColorSelection).toBeUndefined();
    expect(next.currentColor).toBe("green");
    expect(next.players[0].hand).toEqual([blueKeep]);
    expect(next.players[1].hand).toHaveLength(1);
    expect(next.discardPile.slice(-3)).toEqual([greenA, greenB, greenAllDrop]);
    expect(activePlayer(next).id).toBe("bot");
    expect(next.unoPendingPlayerId).toBe("human");
  });

  it("wins immediately when All Drop clears every remaining card of that color", () => {
    const greenAllDrop = card("green-drawAll", "green", "drawAll");
    const greenOnly = card("green-8", "green", "number", 8);
    const game = table({
      count: 2,
      color: "green",
      rules: { drawAll: true },
      humanHand: [greenAllDrop, greenOnly],
    });
    const won = playCard(game, greenAllDrop.id, undefined, "human").state!;
    expect(won.status).toBe("won");
    expect(won.winnerId).toBe("human");
    expect(won.players[0].hand).toHaveLength(0);
  });

  it("draws until a legal card is found and requires that card to be played", () => {
    const legal = card("last-red-9", "red", "number", 9);
    const game = table({
      rules: { drawUntilPlayable: true },
      humanHand: [card("held-blue-2", "blue", "number", 2)],
      drawPile: [legal, card("first-blue-8", "blue", "number", 8)],
    });
    const drawn = drawCards(game, 1, "human");
    expect(drawn.players[0].hand).toHaveLength(3);
    expect(drawn.drawnCardId).toBe(legal.id);
    expect(drawn.forcedCardId).toBe(legal.id);
    expect(canEndTurn(drawn, "human")).toBe(false);
  });

  it("clears pending effects and history when a fresh round starts", () => {
    const old = table({ humanHand: [card("wild", "wild", "wild")] });
    old.pendingDraw = 8;
    old.pendingColorSelection = { playerId: "human", cardId: "wild" };
    old.unoPendingPlayerId = "human";
    const fresh = startGame(players.slice(0, 2), 5);
    expect(fresh.status).toBe("playing");
    expect(fresh.pendingDraw).toBe(0);
    expect(fresh.pendingColorSelection).toBeUndefined();
    expect(fresh.unoPendingPlayerId).toBeUndefined();
    expect(fresh.playedHistory).toHaveLength(1);
    expect([5, 7]).toContain(fresh.players[0].hand.length);
    if (fresh.players[0].hand.length === 7) expect(fresh.discardPile[0].kind).toBe("draw2");
  });

  it("eliminates players holding more than 24 cards in last place and skips them on future turns", () => {
    const game = table({
      count: 3,
      color: "red",
      rules: { stacking: false },
      humanHand: [card("h-red-5", "red", "number", 5), card("h-blue-7", "blue", "number", 7)],
      botHand: Array.from({ length: MERCY_HAND_LIMIT }, (_, i) => card(`bot-${i}`, "blue", "number", i % 9)),
      guestHand: [card("g-red-9", "red", "number", 9), card("g-green-4", "green", "number", 4)],
      drawPile: [card("deck-a", "green", "number", 1), card("deck-b", "yellow", "number", 2)],
    });

    // Exactly 24 cards is still safe on Bot's turn.
    game.turnIndex = 1;
    expect(canPlay(card("b-ok", "red", "number", 1), { ...game, players: game.players.map((p, i) => i === 1 ? { ...p, hand: [...p.hand.slice(0, 23), card("b-ok", "red", "number", 1)] } : p) }, "bot")).toBe(true);

    // Drawing a 25th card knocks Bot out into last place (#3) and advances turn to Guest.
    const next = drawCards(game, 1, "bot");
    expect(next.players[1].eliminated).toBe(true);
    expect(next.players[1].placement).toBe(3);
    expect(next.players[1].hand).toHaveLength(0);
    expect(next.status).toBe("playing");
    expect(activePlayer(next).id).toBe("guest");
    expect(canDraw(next, "bot")).toBe(false);
    expect(canDeclareUno(next, "bot")).toBe(false);
    expect(validatePlay(next, "bot", "bot-0").valid).toBe(false);

    // Guest plays green? No, top is red 3 so Guest plays red 9 -> turn wraps back to Human, skipping eliminated Bot.
    const afterGuest = playCard(next, "g-red-9", undefined, "guest").state!;
    expect(activePlayer(afterGuest).id).toBe("human");
  });

  it("crowns the sole surviving player when Mercy elimination leaves one player", () => {
    const plusTwo = card("h-draw2", "red", "draw2");
    const game = table({
      count: 2,
      color: "red",
      rules: { stacking: false },
      humanHand: [plusTwo, card("h-keep", "blue", "number", 2)],
      botHand: Array.from({ length: 23 }, (_, i) => card(`b-${i}`, "yellow", "number", i % 9)),
      drawPile: [card("d1", "green", "number", 1), card("d2", "blue", "number", 2)],
    });
    const won = playCard(game, plusTwo.id, undefined, "human").state!;
    expect(won.players[1].eliminated).toBe(true);
    expect(won.players[1].placement).toBe(2);
    expect(won.status).toBe("won");
    expect(won.winnerId).toBe("human");
    expect(won.players[0].placement).toBe(1);
  });

  it("skips eliminated seats when applying 7 hand swaps", () => {
    const seven = card("h-red-7", "red", "number", 7);
    const guestCard = card("guest-only", "blue", "number", 6);
    const game = table({
      count: 4,
      color: "red",
      rules: { sevenZero: true },
      humanHand: [seven, card("h-keep", "green", "number", 4)],
      guestHand: [guestCard, card("g-two", "yellow", "number", 1)],
    });
    game.players[1].eliminated = true;
    game.players[1].placement = 4;
    game.players[3].hand = [card("r-1", "red", "number", 8)];

    const afterSeven = playCard(game, seven.id, undefined, "human").state!;
    expect(afterSeven.players[0].hand.some((c) => c.id === guestCard.id)).toBe(true);
    expect(afterSeven.players[2].hand.some((c) => c.id === "h-keep")).toBe(true);
    expect(activePlayer(afterSeven).id).toBe("guest");
  });

  it("forces the next player to draw until getting the chosen color for Wild Pick", () => {
    const wildPick = card("wild-pick-1", "wild", "drawPile");
    const redMatch = card("target-red-4", "red", "number", 4);
    const wildIgnored = card("mid-wild", "wild", "wild");
    const blueSkip = card("mid-blue", "blue", "number", 7);
    const yellowFirst = card("first-yellow", "yellow", "number", 2);
    const untouched = card("untouched-green", "green", "number", 9);
    const game = table({
      count: 3,
      color: "blue",
      rules: { drawUntilPlayable: true },
      humanHand: [wildPick, card("h-keep", "green", "number", 5)],
      botHand: [card("bot-start", "blue", "number", 1)],
      guestHand: [card("guest-start", "yellow", "number", 3)],
      drawPile: [untouched, redMatch, wildIgnored, blueSkip, yellowFirst],
    });

    expect(displayCard(wildPick)).toBe("Wild Pick");
    const pending = playCard(game, wildPick.id, undefined, "human").state!;
    expect(pending.pendingColorSelection?.cardId).toBe(wildPick.id);

    const resolved = chooseColor(pending, "human", "red");
    expect(resolved.pendingColorSelection).toBeUndefined();
    expect(resolved.currentColor).toBe("red");
    expect(resolved.players[1].hand.map((c) => c.id)).toEqual([
      "bot-start",
      yellowFirst.id,
      blueSkip.id,
      wildIgnored.id,
      redMatch.id,
    ]);
    expect(resolved.drawPile.map((c) => c.id)).toEqual([untouched.id]);
    expect(activePlayer(resolved).id).toBe("guest");
  });

  it("knocks out a player in last place if Wild Pick draws push them over 24 cards", () => {
    const wildPick = card("wild-pick-2", "wild", "drawPile");
    const game = table({
      count: 3,
      color: "green",
      rules: { drawUntilPlayable: true },
      humanHand: [wildPick, card("h-keep", "red", "number", 2)],
      botHand: Array.from({ length: 23 }, (_, i) => card(`b-${i}`, "blue", "number", i % 9)),
      guestHand: [card("g-1", "green", "number", 5)],
      drawPile: [card("d-red", "red", "number", 9), card("d-yellow", "yellow", "number", 3), card("d-blue", "blue", "number", 4)],
    });

    const pending = playCard(game, wildPick.id, undefined, "human").state!;
    const resolved = chooseColor(pending, "human", "red");
    expect(resolved.players[1].eliminated).toBe(true);
    expect(resolved.players[1].placement).toBe(3);
    expect(resolved.players[1].hand).toHaveLength(0);
    expect(resolved.status).toBe("playing");
    expect(activePlayer(resolved).id).toBe("guest");
  });

  it("lets an admin pick any specific card remaining in the deck and play immediately on their turn", () => {
    const redSeven = card("pick-red-7", "red", "number", 7);
    const wildPlusTen = card("pick-wild-10", "wild", "draw10");
    const game = table({
      count: 3,
      color: "red",
      rules: { draw10: true, stacking: true },
      humanHand: [card("h-blue-2", "blue", "number", 2)],
      botHand: [card("b-1", "green", "number", 1)],
      guestHand: [card("g-1", "yellow", "number", 5)],
      drawPile: [card("d-blue-9", "blue", "number", 9), redSeven, wildPlusTen],
    });

    const picked = adminPickCard(game, "human", redSeven.id);
    expect(picked.error).toBeUndefined();
    const stateAfterPick = picked.state!;
    expect(stateAfterPick.players[0].hand.map((c) => c.id)).toEqual(["h-blue-2", redSeven.id]);
    expect(stateAfterPick.drawPile.map((c) => c.id)).toEqual(["d-blue-9", wildPlusTen.id]);
    expect(activePlayer(stateAfterPick).id).toBe("human");
    expect(stateAfterPick.lastAction).toBe("Human drew a card.");
    expect(canPlay(redSeven, stateAfterPick, "human")).toBe(true);

    // Pick a +10 card as well and play it right away on the same turn.
    const pickedTen = adminPickCard(stateAfterPick, "human", wildPlusTen.id).state!;
    expect(pickedTen.players[0].hand.some((c) => c.id === wildPlusTen.id)).toBe(true);
    const afterPlay = playCard(pickedTen, wildPlusTen.id, "blue", "human").state!;
    expect(afterPlay.pendingDraw).toBe(10);
    expect(afterPlay.currentColor).toBe("blue");
  });

  it("rejects deck picks out of turn or for cards missing from the deck and recycles discards when empty", () => {
    const recycledTarget = card("recycled-red-9", "red", "number", 9);
    const topCard = card("top-blue-5", "blue", "number", 5);
    const game = table({
      count: 2,
      color: "blue",
      humanHand: [card("h-1", "yellow", "number", 1)],
      botHand: [card("b-1", "green", "number", 2)],
      drawPile: [],
    });
    game.discardPile = [recycledTarget, topCard];

    expect(adminPickCard(game, "bot", recycledTarget.id).error).toBe("Wait for your turn to take a card.");
    expect(adminPickCard(game, "human", "nonexistent-id").error).toBe("That card is no longer available in the deck.");

    const recycled = adminPickCard(game, "human", recycledTarget.id).state!;
    expect(recycled.players[0].hand.map((c) => c.id)).toEqual(["h-1", recycledTarget.id]);
    expect(recycled.discardPile).toEqual([topCard]);
  });

  it("filters opponent hands and drawPile for normal viewers while exposing them only when revealAll is enabled", () => {
    const botCard = card("bot-secret-1", "red", "number", 6);
    const deckCard = card("deck-secret-2", "wild", "wild4");
    const game = table({
      count: 3,
      humanHand: [card("h-1", "blue", "number", 4)],
      botHand: [botCard],
      guestHand: [card("g-1", "green", "number", 8)],
      drawPile: [deckCard],
    });
    game.adminPlayerIds = ["human"];

    const pub = publicGameView(game);
    expect("adminPlayerIds" in pub).toBe(false);
    expect(pub.drawPile).toHaveLength(0);
    expect(pub.players.every((p) => p.hand.length === 0)).toBe(true);

    const botView = playerGameView(game, "bot", false, false);
    expect("adminPlayerIds" in botView).toBe(false);
    expect(botView.drawPile[0].id).toMatch(/^hidden-/);
    expect(botView.players[0].hand[0].id).toMatch(/^hidden-/);
    expect(botView.players[1].hand).toEqual([botCard]);

    const adminView = playerGameView(game, "human", false, true);
    expect("adminPlayerIds" in adminView).toBe(false);
    expect(adminView.drawPile).toEqual([deckCard]);
    expect(adminView.players[1].hand).toEqual([botCard]);
  });

  it("validates admin passphrase strictly from UNO_ADMIN_SECRET and binds signed session cookies to user id", () => {
    const prev = process.env.UNO_ADMIN_SECRET;
    try {
      delete process.env.UNO_ADMIN_SECRET;
      expect(isAdminSecretMatch("anything")).toBe(false);

      const dynamicSecret = ["unit", "secret", "pass"].join("-");
      process.env.UNO_ADMIN_SECRET = dynamicSecret;
      expect(isAdminSecretMatch(dynamicSecret)).toBe(true);
      expect(isAdminSecretMatch("NormalPlayerName")).toBe(false);

      const token = signAdminToken("user-123");
      expect(token).toBeTruthy();
      expect(verifyAdminToken(token!, "user-123")).toBe(true);
      expect(verifyAdminToken(token!, "other-user")).toBe(false);
      expect(verifyAdminToken(token! + "tamper", "user-123")).toBe(false);

      const cookieHeader = buildAdminCookieHeader("user-123", false);
      expect(cookieHeader).toContain("HttpOnly");
      expect(isSessionAdmin(cookieHeader, "user-123", [])).toBe(true);
      expect(isSessionAdmin(cookieHeader, "other-user", [])).toBe(false);
      expect(isSessionAdmin(null, "user-123", ["user-123"])).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.UNO_ADMIN_SECRET;
      else process.env.UNO_ADMIN_SECRET = prev;
    }
  });

  it("predicts instant Wild and Wild+4 optimistic moves over masked online state without leaking or stalling", () => {
    const wildPlus4 = card("h-wild4", "wild", "wild4");
    const canonical = table({
      count: 3,
      color: "red",
      rules: { stacking: true, stackWild4: true },
      humanHand: [wildPlus4, card("h-keep", "red", "number", 2)],
      botHand: [card("bot-secret-1", "blue", "number", 4), card("bot-secret-2", "green", "number", 8)],
      guestHand: [card("guest-secret-1", "yellow", "number", 5)],
      drawPile: [card("d-top-1", "green", "number", 9), card("d-top-2", "blue", "number", 3)],
    });

    const maskedForHuman = playerGameView(canonical, "human", false, false);
    const stepPlay = predictOptimisticAction(maskedForHuman, "human", "play", { cardId: wildPlus4.id });
    expect(stepPlay.error).toBeUndefined();
    expect(stepPlay.state!.pendingColorSelection?.cardId).toBe(wildPlus4.id);
    expect(stepPlay.state!.discardPile.at(-1)?.id).toBe(wildPlus4.id);

    const stepColor = predictOptimisticAction(stepPlay.state!, "human", "choose_color", { color: "blue" });
    expect(stepColor.error).toBeUndefined();
    expect(stepColor.state!.pendingColorSelection).toBeUndefined();
    expect(stepColor.state!.currentColor).toBe("blue");
    expect(stepColor.state!.pendingDraw).toBe(4);
    expect(activePlayer(stepColor.state!).id).toBe("bot");
  });

  it("prevents dummy hidden wild stubs during masked online draws and Wild Pick / 7-0 moves", () => {
    const redSeven = card("h-red-7", "red", "number", 7);
    const wildPick = card("h-pick", "wild", "drawPile");
    const keepGreen = card("h-green-3", "green", "number", 3);
    const canonical = table({
      count: 3,
      color: "red",
      rules: { sevenZero: true, drawUntilPlayable: true },
      humanHand: [redSeven, wildPick, keepGreen],
      botHand: [card("bot-1", "blue", "number", 5), card("bot-2", "yellow", "number", 1)],
      guestHand: [card("guest-1", "green", "number", 6)],
      drawPile: [card("real-red-4", "red", "number", 4), card("real-blue-8", "blue", "number", 8)],
    });

    const masked = playerGameView(canonical, "human", false, false);

    // Penalty draw on masked deck clears pendingDraw and advances turn without placing 'hidden-' stubs in player hand.
    const penaltyState = { ...masked, pendingDraw: 2, pendingKind: "draw2" as const };
    const afterPenaltyDraw = predictOptimisticAction(penaltyState, "human", "draw").state!;
    expect(afterPenaltyDraw.pendingDraw).toBe(0);
    expect(activePlayer(afterPenaltyDraw).id).toBe("bot");
    expect(afterPenaltyDraw.players[0].hand.some((c) => c.id.startsWith("hidden-"))).toBe(false);

    // Wild Pick choose_color on masked deck advances cleanly without false Mercy knockout.
    const afterPlayPick = predictOptimisticAction(masked, "human", "play", { cardId: wildPick.id }).state!;
    const afterPickColor = predictOptimisticAction(afterPlayPick, "human", "choose_color", { color: "blue" }).state!;
    expect(afterPickColor.currentColor).toBe("blue");
    expect(afterPickColor.players[1].eliminated).not.toBe(true);
    expect(activePlayer(afterPickColor).id).toBe("guest");

    // 7 swap on masked deck removes played 7 cleanly without putting 'hidden-' cards in user hand.
    const afterSeven = predictOptimisticAction(masked, "human", "play", { cardId: redSeven.id }).state!;
    expect(afterSeven.players[0].hand.some((c) => c.id.startsWith("hidden-"))).toBe(false);
    expect(afterSeven.players[0].hand.map((c) => c.id)).toEqual([wildPick.id, keepGreen.id]);
    expect(activePlayer(afterSeven).id).toBe("bot");
  });

  it("builds card-safe room:{roomId} Broadcast payloads without exposing hands, drawPile, or internal action logs", () => {
    const secretHumanCard = card("human-secret-1", "red", "number", 6);
    const playedRed5 = card("bot-played-5", "red", "number", 5);
    const secretDeckCard = card("deck-secret-top", "wild", "draw10");
    const game = table({
      count: 3,
      color: "red",
      humanHand: [secretHumanCard],
      botHand: [playedRed5, card("bot-hidden-2", "green", "number", 9)],
      guestHand: [card("guest-hidden-1", "yellow", "number", 1)],
      drawPile: [secretDeckCard],
    });
    game.turnIndex = 1;
    game.adminPlayerIds = ["human"];
    game.recentActionIds = [{ actionId: "act-1", actorId: "bot", version: 2 }];

    const afterBotPlay = playCard(game, playedRed5.id, undefined, "bot").state!;
    expect(roomChannelName("room-uuid-1")).toBe("room:room-uuid-1");

    const broadcast = buildRoomActionBroadcast({
      roomId: "room-uuid-1",
      sessionId: "session-uuid-1",
      version: 2,
      turnStartedAt: "2026-12-04T10:00:00.000Z",
      actorId: "bot",
      action: "play",
      actionId: "act-1",
      beforeHistoryLength: game.playedHistory.length,
      nextState: afterBotPlay,
    });
    const startEvent = buildRoomStartBroadcast({
      roomId: "room-uuid-1",
      sessionId: "session-uuid-1",
      version: 0,
      turnStartedAt: "2026-12-04T10:00:00.000Z",
      actorId: "human",
    });
    expect(startEvent.type).toBe("game_started");

    const serialized = JSON.stringify(broadcast);
    expect(serialized).not.toContain(secretHumanCard.id);
    expect(serialized).not.toContain("bot-hidden-2");
    expect(serialized).not.toContain("guest-hidden-1");
    expect(serialized).not.toContain(secretDeckCard.id);
    expect(serialized).not.toContain("adminPlayerIds");
    expect(serialized).not.toContain("recentActionIds");
    expect(broadcast.playedCardsDelta.map((c) => c.id)).toEqual([playedRed5.id]);
    expect(broadcast.players.find((p) => p.id === "bot")?.cardCount).toBe(1);

    // Strip internal logs in online view helpers too.
    expect("recentActionIds" in publicGameView(afterBotPlay)).toBe(false);
    expect("recentActionIds" in playerGameView(afterBotPlay, "human", false, false)).toBe(false);

    // Applying safe Broadcast on Human's view keeps Human's own hand intact without needing a private hand fetch!
    const humanViewBefore = playerGameView(game, "human", false, false);
    const applied = applyRoomBroadcastToState(humanViewBefore, "human", broadcast, 1, false, false);
    expect(applied.needsPrivateSync).toBe(false);
    expect(applied.newlyPlayedCards.map((c) => c.id)).toEqual([playedRed5.id]);
    expect(applied.state.players[0].hand).toEqual([secretHumanCard]);
    expect(applied.state.players[1].hand).toHaveLength(1);
    expect(activePlayer(applied.state).id).toBe("guest");
  });

  it("flags needsPrivateSync when an opponent move changes viewer's card count via draw penalty or version gap", () => {
    const plusTwo = card("bot-plus2", "red", "draw2");
    const canonical = table({
      count: 2,
      color: "red",
      rules: { stacking: false },
      humanHand: [card("h-1", "blue", "number", 2)],
      botHand: [plusTwo, card("b-2", "green", "number", 4)],
      drawPile: [card("d-1", "yellow", "number", 8), card("d-2", "red", "number", 9)],
    });
    canonical.turnIndex = 1;
    const humanViewBefore = playerGameView(canonical, "human", false, false);
    const afterPenalty = playCard(canonical, plusTwo.id, undefined, "bot").state!;

    const broadcast = buildRoomActionBroadcast({
      roomId: "room-1",
      sessionId: "sess-1",
      version: 2,
      turnStartedAt: "2026-12-04T10:00:00.000Z",
      actorId: "bot",
      action: "play",
      beforeHistoryLength: canonical.playedHistory.length,
      nextState: afterPenalty,
    });

    const applied = applyRoomBroadcastToState(humanViewBefore, "human", broadcast, 1, false, false);
    expect(applied.needsPrivateSync).toBe(true);
    expect(applied.addedCardsPlayerIds).toEqual(["human"]);
    const humanAfter = applied.state.players.find((player) => player.id === "human");
    expect(humanAfter?.hand.slice(0, humanViewBefore.players[0].hand.length).map((c) => c.id)).toEqual(
      humanViewBefore.players[0].hand.map((c) => c.id),
    );
    expect(humanAfter?.hand.slice(humanViewBefore.players[0].hand.length).every((c) => c.id.startsWith("hidden-"))).toBe(true);
    expect(
      humanAfter?.hand
        .filter((card) => card.id.startsWith("hidden-"))
        .some((card) => canPlay(card, applied.state, "human")),
    ).toBe(false);

    // Version gap should also force private resync cleanly.
    const gapped = applyRoomBroadcastToState(humanViewBefore, "human", { ...broadcast, version: 5 }, 1, false, false);
    expect(gapped.needsPrivateSync).toBe(true);
  });

  it("never lets stale or duplicate same-session sync snapshots overwrite newer optimistic state", () => {
    expect(
      shouldApplySyncSnapshot({ isNewSession: false, incomingVersion: 0, currentVersion: 0, hasPendingMoves: false }),
    ).toBe(false);
    expect(
      shouldApplySyncSnapshot({ isNewSession: false, incomingVersion: 0, currentVersion: 1, hasPendingMoves: false }),
    ).toBe(false);
    expect(
      shouldApplySyncSnapshot({ isNewSession: false, incomingVersion: 2, currentVersion: 1, hasPendingMoves: true }),
    ).toBe(false);
    expect(
      shouldApplySyncSnapshot({ isNewSession: false, incomingVersion: 2, currentVersion: 1, hasPendingMoves: false }),
    ).toBe(true);
    expect(
      shouldApplySyncSnapshot({ isNewSession: true, incomingVersion: 0, currentVersion: 6, hasPendingMoves: false }),
    ).toBe(true);
    expect(
      shouldApplySyncSnapshot({
        isNewSession: false,
        incomingVersion: 1,
        currentVersion: 1,
        hasPendingMoves: true,
        rollback: true,
      }),
    ).toBe(true);
    expect(
      shouldApplySyncSnapshot({
        isNewSession: false,
        incomingVersion: 5,
        currentVersion: 5,
        hasPendingMoves: false,
        needsRecovery: true,
      }),
    ).toBe(true);
  });

  it("supports up to 25 players with scaled decks, rejects the 26th player with Room is full, and protects private hands", () => {
    const twentyFive = Array.from({ length: MAX_PLAYERS }, (_, i) => ({
      id: `p-${i + 1}`,
      name: `Player_${i + 1}`,
      avatar: "U",
    }));
    const largeGame = startGame(twentyFive, 9, DEFAULT_RULES);
    expect(largeGame.players).toHaveLength(25);
    const openingDraw = largeGame.discardPile[0]?.kind === "draw2" ? 2 : largeGame.discardPile[0]?.kind === "draw4" ? 4 : 0;
    expect(largeGame.players[0].hand).toHaveLength(9 + openingDraw);
    expect(largeGame.players.slice(1).every((p) => p.hand.length === 9)).toBe(true);
    expect(largeGame.drawPile.length).toBeGreaterThanOrEqual(40);
    expect(isLargeTableMode(largeGame.players.length)).toBe(true);

    // Every dealt and remaining card keeps a globally unique ID across scaled deck copies.
    const allIds = [
      ...largeGame.drawPile.map((c) => c.id),
      ...largeGame.discardPile.map((c) => c.id),
      ...largeGame.players.flatMap((p) => p.hand.map((c) => c.id)),
    ];
    expect(new Set(allIds).size).toBe(allIds.length);

    // 26th player cannot start or join a full 25-player room.
    expect(() => startGame([...twentyFive, { id: "p-26", name: "Extra26", avatar: "U" }], 7, DEFAULT_RULES)).toThrow();
    expect(validateRoomJoinCapacity({ memberCount: 25, maxPlayers: 25, alreadyMember: false })).toEqual({
      ok: false,
      error: ROOM_FULL_MESSAGE,
    });
    // Existing seated player can always reconnect even at 25/25.
    expect(validateRoomJoinCapacity({ memberCount: 25, maxPlayers: 25, alreadyMember: true })).toEqual({ ok: true });
    expect(
      extractOnlineErrorMessage({ code: "P0001", details: null, hint: null, message: "room is full" }, "fallback"),
    ).toBe(ROOM_FULL_MESSAGE);
    expect(
      extractOnlineErrorMessage(
        { code: "P0001", details: null, hint: null, message: "player count must be 2 to 4" },
        "fallback",
      ),
    ).toContain("202612070001_twenty_five_players.sql");

    // Private view hides all 24 other hands while keeping seat count accurate.
    const p1View = playerGameView(largeGame, "p-1", false, false);
    expect(p1View.players[0].hand.every((c) => !c.id.startsWith("hidden-"))).toBe(true);
    for (let i = 1; i < 25; i++) {
      expect(p1View.players[i].hand).toHaveLength(9);
      expect(p1View.players[i].hand.every((c) => c.id.startsWith("hidden-"))).toBe(true);
      expect(p1View.players[i].hand.some((c) => canPlay(c, p1View, `p-${i + 1}`))).toBe(false);
    }
  });

  it("tracks rotation order across clockwise, counterclockwise, reverse, skip, skip-all, and eliminated players", () => {
    const seats = Array.from({ length: 6 }, (_, i) => ({ id: `u-${i + 1}`, name: `User${i + 1}`, avatar: "A" }));
    const game = startGame(seats, 0, { ...DEFAULT_RULES, skipAll: true });
    game.discardPile = [{ id: "top-r5", color: "red", kind: "number", value: 5 }];
    game.playedHistory = [...game.discardPile];
    game.currentColor = "red";
    game.turnIndex = 0;
    game.direction = 1;
    game.players[1].eliminated = true;
    game.players[1].placement = 6;
    game.players[0].hand = [
      { id: "r-rev", color: "red", kind: "reverse", value: null },
      { id: "r-skipall", color: "red", kind: "skipAll", value: null },
      { id: "r-9", color: "red", kind: "number", value: 9 },
    ];
    game.players[2].hand = [{ id: "r-skip", color: "red", kind: "skip", value: null }];
    game.players[3].hand = [{ id: "r-3", color: "red", kind: "number", value: 3 }];
    game.players[4].hand = [{ id: "r-4", color: "red", kind: "number", value: 4 }];
    game.players[5].hand = [{ id: "r-6", color: "red", kind: "number", value: 6 }];

    const cwInfo = getRotationInfo(game, "u-1");
    expect(cwInfo.direction).toBe(1);
    expect(cwInfo.activePlayer?.id).toBe("u-1");
    expect(cwInfo.nextPlayer?.id).toBe("u-3"); // Skips eliminated u-2
    expect(cwInfo.previousPlayer?.id).toBe("u-6");

    // SkipAll keeps u-1 active again.
    const afterSkipAll = playCard(game, "r-skipall", undefined, "u-1").state!;
    expect(activePlayer(afterSkipAll).id).toBe("u-1");

    // Reverse flips direction to -1 and moves cleanly to u-6.
    const afterReverse = playCard(afterSkipAll, "r-rev", undefined, "u-1").state!;
    expect(afterReverse.direction).toBe(-1);
    expect(activePlayer(afterReverse).id).toBe("u-6");
    const ccwInfo = getRotationInfo(afterReverse, "u-1");
    expect(ccwInfo.direction).toBe(-1);
    expect(ccwInfo.activePlayer?.id).toBe("u-6");
    expect(ccwInfo.nextPlayer?.id).toBe("u-5");
    expect(ccwInfo.previousPlayer?.id).toBe("u-1");
  });

  it("supports optimistic masked draw, duplicate/out-of-order broadcast classification, and presence reconnect", () => {
    const seats = [
      { id: "p1", name: "Alice", avatar: "A" },
      { id: "p2", name: "Bob", avatar: "B" },
      { id: "p3", name: "Cara", avatar: "C" },
    ];
    const canonical = startGame(seats, 0, DEFAULT_RULES);
    canonical.turnIndex = 0;
    canonical.discardPile = [{ id: "d-b7", color: "blue", kind: "number", value: 7 }];
    canonical.playedHistory = [...canonical.discardPile];
    canonical.currentColor = "blue";
    canonical.players[0].hand = [{ id: "p1-r4", color: "red", kind: "number", value: 4 }];
    canonical.players[1].hand = [{ id: "p2-b2", color: "blue", kind: "number", value: 2 }];
    canonical.players[2].hand = [{ id: "p3-g8", color: "green", kind: "number", value: 8 }];
    canonical.drawPile = [
      { id: "deck-y1", color: "yellow", kind: "number", value: 1 },
      { id: "deck-g2", color: "green", kind: "number", value: 2 },
    ];

    const p1View = playerGameView(canonical, "p1", false, false);
    const drawPred = predictOptimisticAction(p1View, "p1", "draw");
    expect(drawPred.state).toBeDefined();
    expect(drawPred.state!.players[0].hand).toHaveLength(2);
    expect(drawPred.state!.players[0].hand[1].id.startsWith("hidden-")).toBe(true);
    expect(canPlay(drawPred.state!.players[0].hand[1], drawPred.state!, "p1")).toBe(false);

    // Duplicate & out-of-order broadcast classification.
    expect(classifyBroadcastEvent(5, 5)).toBe("duplicate");
    expect(classifyBroadcastEvent(5, 4)).toBe("duplicate");
    expect(classifyBroadcastEvent(5, 6)).toBe("in_order");
    expect(classifyBroadcastEvent(5, 8)).toBe("gap");

    // Presence keeps disconnected players in their seat and reconnects cleanly without reordering.
    const offlineOnlineSet = new Set(["p1", "p3"]);
    const withOffline = applyOnlinePresenceToPlayers(p1View.players, offlineOnlineSet);
    expect(withOffline).toHaveLength(3);
    expect(withOffline[1].id).toBe("p2");
    expect(withOffline[1].connected).toBe(false);
    const reconnectedSet = new Set(["p1", "p2", "p3"]);
    const restored = applyOnlinePresenceToPlayers(withOffline, reconnectedSet);
    expect(restored[1].connected).toBe(true);
  });

  it("renders a 25-player large-room rotation UI with hidden opponent cards and optional voice controls", () => {
    const players25 = Array.from({ length: 25 }, (_, i) => ({
      id: `seat-${i + 1}`,
      name: `Racer${i + 1}`,
      avatar: "U",
    }));
    const canonical = startGame(players25, 5, DEFAULT_RULES);
    canonical.players[4].eliminated = true;
    canonical.players[4].placement = 25;
    canonical.players[2].connected = false;
    canonical.players[1].saidUno = true;
    const maskedView = playerGameView(canonical, "seat-1", false, false);
    const secretOpponentCardId = canonical.players[3].hand[0].id;
    const rotation = getRotationInfo(maskedView, "seat-1");

    const rosterHtml = renderToStaticMarkup(
      React.createElement(LargeTableRoster, {
        game: maskedView,
        localPlayerId: "seat-1",
        rotation,
        voiceParticipants: {
          "seat-1": { playerId: "seat-1", joined: true, muted: false, speaking: true },
          "seat-2": { playerId: "seat-2", joined: true, muted: true, speaking: false },
        },
      }),
    );

    expect(rosterHtml).toContain("Racer1");
    expect(rosterHtml).toContain("Racer25");
    expect(rosterHtml).toContain("#25 OUT");
    expect(rosterHtml).toContain("OFFLINE");
    expect(rosterHtml).toContain("UNO!");
    expect(rosterHtml).toContain("NOW");
    expect(rosterHtml).toContain("NEXT");
    expect(rosterHtml).not.toContain("opponent-face-card");
    expect(rosterHtml).not.toContain(secretOpponentCardId);

    const disabledVoiceHtml = renderToStaticMarkup(
      React.createElement(VoiceControlBar, {
        voice: createVoiceSnapshot({ status: "disabled", disabledReason: "No SFU" }),
        isHost: true,
        onJoin: () => {},
        onLeave: () => {},
        onToggleMute: () => {},
        onHostMuteAll: () => {},
        onReconnect: () => {},
      }),
    );
    expect(disabledVoiceHtml).toContain("Voice off");

    const connectedVoiceHtml = renderToStaticMarkup(
      React.createElement(VoiceControlBar, {
        voice: createVoiceSnapshot({
          status: "connected",
          joined: true,
          speaking: true,
          participants: { "seat-1": { playerId: "seat-1", joined: true, muted: false, speaking: true } },
        }),
        isHost: true,
        onJoin: () => {},
        onLeave: () => {},
        onToggleMute: () => {},
        onHostMuteAll: () => {},
        onReconnect: () => {},
      }),
    );
    expect(connectedVoiceHtml).toContain("Mute all");
    expect(connectedVoiceHtml).toContain("Speaking");
  });
});

describe("random default profiles and live table reactions", () => {
  it("generates unique-style random identities and upgrades legacy uncustomized Player One storage", () => {
    const generated = Array.from({ length: 10 }, () => generateRandomProfile());
    const distinctNames = new Set(generated.map((p) => p.name));
    expect(distinctNames.size).toBeGreaterThan(5);

    for (const profile of generated) {
      expect(profile.name).not.toBe("Player One");
      expect(profile.name.length).toBeGreaterThanOrEqual(2);
      expect(profile.name.length).toBeLessThanOrEqual(18);
      expect(PLAYER_AVATARS).toContain(profile.avatar);
      expect(profile.customSaved).toBe(false);
    }

    const nullResolved = resolveStoredProfile(null);
    expect(nullResolved.name).not.toBe("Player One");
    expect(PLAYER_AVATARS).toContain(nullResolved.avatar);

    const legacyDefault = resolveStoredProfile(JSON.stringify({ id: "u-legacy", name: "Player One", avatar: PLAYER_AVATARS[0] }));
    expect(legacyDefault.id).toBe("u-legacy");
    expect(legacyDefault.name).not.toBe("Player One");
    expect(legacyDefault.name.length).toBeGreaterThanOrEqual(2);

    const customSaved = resolveStoredProfile(JSON.stringify({
      id: "u-custom",
      name: "CaptainNova",
      avatar: PLAYER_AVATARS[3],
      customSaved: true,
    }));
    expect(customSaved).toEqual({
      id: "u-custom",
      name: "CaptainNova",
      avatar: PLAYER_AVATARS[3],
      customSaved: true,
    });
  });

  it("builds and validates card-safe table reactions and renders them on large roster tiles", () => {
    const sticker = TABLE_STICKERS[0];
    expect(findTableSticker(sticker.id)?.title).toBe("UNO!");

    const stickerBroadcast = buildTableReactionBroadcast({
      roomId: "room-rxn",
      actorId: "seat-1",
      actorName: "Racer1",
      actorAvatar: PLAYER_AVATARS[1],
      kind: "sticker",
      content: sticker.title,
      stickerId: sticker.id,
    });
    expect(isTableReactionBroadcast(stickerBroadcast)).toBe(true);
    expect("hand" in stickerBroadcast).toBe(false);
    expect("drawPile" in stickerBroadcast).toBe(false);
    expect(isTableReactionBroadcast({ type: "table_reaction", content: "" })).toBe(false);

    const rosterPlayers = Array.from({ length: 6 }, (_, idx) => ({
      id: `seat-${idx + 1}`,
      name: `Player${idx + 1}`,
      avatar: PLAYER_AVATARS[idx % PLAYER_AVATARS.length],
    }));
    const state = startGame(rosterPlayers);
    const rotation = getRotationInfo(state, "seat-1");
    const html = renderToStaticMarkup(
      React.createElement(LargeTableRoster, {
        game: playerGameView(state, "seat-1"),
        localPlayerId: "seat-1",
        rotation,
        activeReactions: { "seat-1": stickerBroadcast },
      }),
    );

    expect(html).toContain("is-reacting");
    expect(html).toContain(sticker.badge);
  });

  it("supports direct click-on-profile targeted emojis and text rendered atop the target profile", () => {
    const smile = TABLE_QUICK_EMOJIS.find((item) => item.id === "smile");
    expect(smile?.emoji).toBe("\u{1F60A}");

    const targetedText = buildTableReactionBroadcast({
      roomId: "room-target",
      actorId: "seat-1",
      actorName: "Racer1",
      actorAvatar: PLAYER_AVATARS[0],
      targetId: "seat-3",
      targetName: "Player3",
      kind: "text",
      content: "Gotcha!",
    });

    expect(targetedText.targetId).toBe("seat-3");
    expect(targetedText.targetName).toBe("Player3");
    expect(isTableReactionBroadcast(targetedText)).toBe(true);
    expect(isTableReactionBroadcast({ ...targetedText, targetId: "" })).toBe(false);

    const rosterPlayers = Array.from({ length: 6 }, (_, idx) => ({
      id: `seat-${idx + 1}`,
      name: `Player${idx + 1}`,
      avatar: PLAYER_AVATARS[idx % PLAYER_AVATARS.length],
    }));
    const state = startGame(rosterPlayers);
    const rotation = getRotationInfo(state, "seat-1");
    const html = renderToStaticMarkup(
      React.createElement(LargeTableRoster, {
        game: playerGameView(state, "seat-1"),
        localPlayerId: "seat-1",
        rotation,
        targetedReactions: { "seat-3": targetedText },
      }),
    );

    expect(html).toContain("has-targeted-reaction");
    expect(html).toContain("large-tile-targeted-bubble");
    expect(html).toContain("Gotcha!");
  });
});

describe("site SEO and metadata helpers", () => {
  it("normalizes canonical URL, metadata, and structured VideoGame JSON-LD cleanly", () => {
    expect(getSiteUrl({} as NodeJS.ProcessEnv)).toBe(DEFAULT_SITE_URL);
    expect(getSiteUrl({ NEXT_PUBLIC_SITE_URL: "https://example.com/" } as unknown as NodeJS.ProcessEnv)).toBe("https://example.com");
    expect(getSiteUrl({ VERCEL_PROJECT_PRODUCTION_URL: "uno-forge.vercel.app" } as unknown as NodeJS.ProcessEnv)).toBe("https://uno-forge.vercel.app");

    const metadata = buildSiteMetadata({} as NodeJS.ProcessEnv);
    expect(metadata.metadataBase?.toString()).toBe(`${DEFAULT_SITE_URL}/`);
    expect(metadata.applicationName).toBe(SITE_NAME);
    expect(metadata.openGraph?.siteName).toBe(SITE_NAME);
    expect((metadata.twitter as { card?: string } | undefined)?.card).toBe("summary_large_image");

    const parsedSchema = JSON.parse(buildStructuredDataJsonLd({} as NodeJS.ProcessEnv)) as {
      "@type": string;
      name: string;
      numberOfPlayers: { minValue: number; maxValue: number };
    };
    expect(parsedSchema["@type"]).toBe("VideoGame");
    expect(parsedSchema.name).toBe(SITE_NAME);
    expect(parsedSchema.numberOfPlayers).toEqual({ "@type": "QuantitativeValue", minValue: 2, maxValue: 25 });
  });
});
