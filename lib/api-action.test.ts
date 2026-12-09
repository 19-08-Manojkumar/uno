import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RULES, startGame, type GameState } from "./uno-engine";

const mockAuthorizeRequest = vi.fn();

vi.mock("./supabase-server", () => ({
  authorizeRequest: (...args: unknown[]) => mockAuthorizeRequest(...args),
  jsonError: (message: string, status = 400) => Response.json({ error: message }, { status }),
}));

import { POST } from "../app/api/game/action/route";
import { GET as GET_STATE } from "../app/api/game/state/route";
import { POST as POST_REACTION } from "../app/api/game/reaction/route";

function createFakeAdmin(initialState: GameState, initialVersion = 1, turnStartedAt = new Date(Date.now() - 2000).toISOString()) {
  let storedState: GameState = structuredClone(initialState);
  let sessionVersion = initialVersion;
  let commitCount = 0;
  const broadcasts: Array<{ topic: string; event: string; payload: unknown }> = [];

  const admin = {
    from(tableName: string) {
      return {
        select() {
          const filters: Record<string, unknown> = {};
          const builder = {
            eq(col: string, val: unknown) {
              filters[col] = val;
              return builder;
            },
            async maybeSingle() {
              if (tableName === "game_sessions") {
                return {
                  data: {
                    id: filters.id ?? "sess-1",
                    room_id: "room-1",
                    version: sessionVersion,
                    turn_started_at: turnStartedAt,
                  },
                  error: null,
                };
              }
              if (tableName === "game_rooms") {
                return { data: { active_session_id: "sess-1", team_mode: false }, error: null };
              }
              if (tableName === "player_profiles") {
                const found = storedState.players.find((p) => p.id === filters.id);
                return { data: found ? { username: found.name, avatar: found.avatar } : null, error: null };
              }
              if (tableName === "room_players") {
                const pid = filters.player_id;
                const isMember = storedState.players.some((p) => p.id === pid);
                return { data: isMember ? { player_id: pid } : null, error: null };
              }
              return { data: null, error: null };
            },
            async single() {
              if (tableName === "private_game_states") {
                return { data: { state: storedState }, error: null };
              }
              return { data: null, error: new Error("missing") };
            },
          };
          return builder;
        },
      };
    },
    async rpc(fnName: string, params: Record<string, unknown>) {
      if (fnName === "commit_game_state") {
        if (params.expected_version !== sessionVersion) {
          return { data: null, error: { message: "stale game state" } };
        }
        commitCount += 1;
        sessionVersion += 1;
        storedState = structuredClone(params.next_state as GameState);
        return {
          data: {
            id: params.target_session,
            version: sessionVersion,
            turn_started_at: new Date().toISOString(),
          },
          error: null,
        };
      }
      return { data: null, error: { message: "unknown rpc" } };
    },
    channel(topic: string) {
      return {
        async httpSend(event: string, payload: unknown) {
          broadcasts.push({ topic, event, payload });
          return { success: true as const };
        },
      };
    },
    async removeChannel() {
      return "ok";
    },
  };

  return {
    admin,
    getState: () => storedState,
    getVersion: () => sessionVersion,
    getCommitCount: () => commitCount,
    getBroadcasts: () => broadcasts,
  };
}

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/game/action", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/game/action authoritative handler", () => {
  beforeEach(() => {
    mockAuthorizeRequest.mockReset();
  });

  it("commits valid moves, broadcasts safe room:{roomId} metadata, and deduplicates retried actionIds", async () => {
    const game = startGame(
      [
        { id: "p1", name: "Alice", avatar: "A" },
        { id: "p2", name: "Bob", avatar: "B" },
      ],
      0,
      DEFAULT_RULES,
    );
    const playable = { id: "card-r7", color: "red" as const, kind: "number" as const, value: 7 };
    const secretP1 = { id: "card-p1-secret", color: "green" as const, kind: "number" as const, value: 9 };
    const secretP2 = { id: "card-p2-secret", color: "blue" as const, kind: "number" as const, value: 2 };
    const secretDeck = { id: "deck-secret-x", color: "yellow" as const, kind: "number" as const, value: 4 };
    game.discardPile = [{ id: "top-r3", color: "red", kind: "number", value: 3 }];
    game.playedHistory = [...game.discardPile];
    game.currentColor = "red";
    game.turnIndex = 0;
    game.direction = 1;
    game.pendingDraw = 0;
    game.pendingKind = undefined;
    game.pendingColorSelection = undefined;
    game.players[0].hand = [playable, secretP1];
    game.players[1].hand = [secretP2];
    game.drawPile = [secretDeck];

    const fake = createFakeAdmin(game, 4);
    mockAuthorizeRequest.mockResolvedValue({ user: { id: "p1" }, admin: fake.admin });

    const res1 = await POST(
      makeRequest({ sessionId: "sess-1", version: 4, actionId: "act-uuid-1", action: "play", cardId: playable.id }),
    );
    expect(res1.status).toBe(200);
    const json1 = await res1.json();
    expect(json1.version).toBe(5);
    expect(json1.state.players[0].hand).toEqual([secretP1]);
    expect(json1.state.players[1].hand[0].id).toMatch(/^hidden-/);
    expect(json1.state.drawPile[0].id).toMatch(/^hidden-/);
    expect(fake.getCommitCount()).toBe(1);

    // Broadcast contains only safe metadata, zero hidden hands or deck card IDs.
    expect(fake.getBroadcasts()).toHaveLength(1);
    const broadcast = fake.getBroadcasts()[0];
    expect(broadcast.topic).toBe("room:room-1");
    expect(broadcast.event).toBe("game_action");
    const wire = JSON.stringify(broadcast.payload);
    expect(wire).not.toContain("card-p1-secret");
    expect(wire).not.toContain("card-p2-secret");
    expect(wire).not.toContain("deck-secret-x");

    // Duplicate retry of the exact same actionId and stale version returns idempotent 200 without double commit.
    const resRetry = await POST(
      makeRequest({ sessionId: "sess-1", version: 4, actionId: "act-uuid-1", action: "play", cardId: playable.id }),
    );
    expect(resRetry.status).toBe(200);
    const jsonRetry = await resRetry.json();
    expect(jsonRetry.deduplicated).toBe(true);
    expect(jsonRetry.version).toBe(5);
    expect(fake.getCommitCount()).toBe(1);

    // Different actionId with stale version is rejected cleanly with 409 conflict.
    const resStale = await POST(
      makeRequest({ sessionId: "sess-1", version: 4, actionId: "act-uuid-2", action: "play", cardId: secretP1.id }),
    );
    expect(resStale.status).toBe(409);
  });

  it("rejects out-of-turn moves, premature timeouts, and invalid cards", async () => {
    const game = startGame(
      [
        { id: "p1", name: "Alice", avatar: "A" },
        { id: "p2", name: "Bob", avatar: "B" },
      ],
      0,
      DEFAULT_RULES,
    );
    game.turnIndex = 0;
    game.discardPile = [{ id: "top-r3", color: "red", kind: "number", value: 3 }];
    game.playedHistory = [...game.discardPile];
    game.currentColor = "red";
    game.players[0].hand = [{ id: "p1-blue-8", color: "blue", kind: "number", value: 8 }];
    game.players[1].hand = [{ id: "p2-red-5", color: "red", kind: "number", value: 5 }];

    const fake = createFakeAdmin(game, 1, new Date(Date.now() - 1000).toISOString());
    mockAuthorizeRequest.mockResolvedValue({ user: { id: "p2" }, admin: fake.admin });

    const outOfTurn = await POST(
      makeRequest({ sessionId: "sess-1", version: 1, actionId: "a1", action: "play", cardId: "p2-red-5" }),
    );
    expect(outOfTurn.status).toBe(403);

    const earlyTimeout = await POST(
      makeRequest({ sessionId: "sess-1", version: 1, actionId: "a2", action: "timeout" }),
    );
    expect(earlyTimeout.status).toBe(409);

    mockAuthorizeRequest.mockResolvedValue({ user: { id: "p1" }, admin: fake.admin });
    const illegalCard = await POST(
      makeRequest({ sessionId: "sess-1", version: 1, actionId: "a3", action: "play", cardId: "p1-blue-8" }),
    );
    expect(illegalCard.status).toBe(409);
    expect(fake.getCommitCount()).toBe(0);
  });

  it("handles 25-player rooms over single-round-trip RPC context with strict opponent hand masking and Server-Timing", async () => {
    const players25 = Array.from({ length: 25 }, (_, i) => ({
      id: `p-${i + 1}`,
      name: `Player${i + 1}`,
      avatar: "A",
    }));
    const game = startGame(players25, 5, DEFAULT_RULES);
    game.turnIndex = 0;
    game.discardPile = [{ id: "top-g3", color: "green", kind: "number", value: 3 }];
    game.playedHistory = [...game.discardPile];
    game.currentColor = "green";
    const cardToPlay = { id: "p1-g9-custom", color: "green" as const, kind: "number" as const, value: 9 };
    const p1Keep = { id: "p1-keep-secret", color: "yellow" as const, kind: "number" as const, value: 2 };
    game.players[0].hand = [cardToPlay, p1Keep];

    let storedState = structuredClone(game);
    let version = 10;
    const broadcasts: Array<{ topic: string; event: string; payload: unknown }> = [];
    const rpcAdmin = {
      async rpc(fnName: string, params: Record<string, unknown>) {
        if (fnName === "get_game_action_context") {
          return {
            data: {
              session_id: params.target_session,
              room_id: "room-25",
              version,
              turn_started_at: new Date().toISOString(),
              team_mode: false,
              max_players: 25,
              is_member: storedState.players.some((p) => p.id === params.actor_id),
              state: storedState,
            },
            error: null,
          };
        }
        if (fnName === "commit_game_state") {
          if (params.expected_version !== version) return { data: null, error: { message: "stale game state" } };
          version += 1;
          storedState = structuredClone(params.next_state as GameState);
          return {
            data: { id: params.target_session, version, turn_started_at: new Date().toISOString() },
            error: null,
          };
        }
        return { data: null, error: { message: "unexpected rpc" } };
      },
      channel(topic: string) {
        return {
          async httpSend(event: string, payload: unknown) {
            broadcasts.push({ topic, event, payload });
            return { success: true as const };
          },
        };
      },
      async removeChannel() {
        return "ok";
      },
    };

    mockAuthorizeRequest.mockResolvedValue({ user: { id: "p-1" }, admin: rpcAdmin });
    const res = await POST(
      makeRequest({ sessionId: "sess-25", version: 10, actionId: "act-25-1", action: "play", cardId: cardToPlay.id }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Server-Timing")).toContain("action;dur=");
    const json = await res.json();
    expect(json.version).toBe(11);
    expect(typeof json.serverMs).toBe("number");
    expect(json.state.players).toHaveLength(25);
    expect(json.state.players[0].hand).toEqual([p1Keep]);
    for (let i = 1; i < 25; i++) {
      expect(json.state.players[i].hand.every((c: { id: string }) => c.id.startsWith("hidden-"))).toBe(true);
    }

    expect(broadcasts).toHaveLength(1);
    const wire = JSON.stringify(broadcasts[0].payload);
    expect(wire).not.toContain("p1-keep-secret");
    expect(wire).not.toContain(game.players[24].hand[0].id);
  });

  it("handles 7/0 decisions on server, excludes eliminated targets, preserves decision on reconnect, and broadcasts room messages safely", async () => {
    const game = startGame(
      [
        { id: "p1", name: "Alice", avatar: "A" },
        { id: "p2", name: "Bob", avatar: "B" },
        { id: "p3", name: "Cara", avatar: "C" },
      ],
      0,
      { ...DEFAULT_RULES, sevenZero: true },
    );
    const r7 = { id: "p1-r7", color: "red" as const, kind: "number" as const, value: 7 };
    const p1Zero = { id: "p1-r0", color: "red" as const, kind: "number" as const, value: 0 };
    const p3Card = { id: "p3-b5", color: "blue" as const, kind: "number" as const, value: 5 };
    game.discardPile = [{ id: "top-r1", color: "red", kind: "number", value: 1 }];
    game.playedHistory = [...game.discardPile];
    game.currentColor = "red";
    game.turnIndex = 0;
    game.direction = 1;
    game.pendingDraw = 0;
    game.pendingKind = undefined;
    game.pendingColorSelection = undefined;
    game.players[0].hand = [r7, p1Zero];
    game.players[1].eliminated = true;
    game.players[1].placement = 3;
    game.players[1].hand = [];
    game.players[2].hand = [p3Card];

    const fake = createFakeAdmin(game, 2);

    mockAuthorizeRequest.mockResolvedValue({ user: { id: "p1" }, admin: fake.admin });

    // Step 1: Non-final 7 creates pendingHandSwap
    const playSevenRes = await POST(
      makeRequest({ sessionId: "sess-1", version: 2, actionId: "act-7-play", action: "play", cardId: r7.id }),
    );
    expect(playSevenRes.status).toBe(200);
    const playSevenJson = await playSevenRes.json();
    expect(playSevenJson.version).toBe(3);
    expect(playSevenJson.state.pendingHandSwap).toEqual({ playerId: "p1", cardId: r7.id });

    // Reconnect via GET /api/game/state preserves pendingHandSwap while protecting opponent cards
    const stateRes = await GET_STATE(
      new NextRequest("http://localhost/api/game/state?roomId=room-1", {
        headers: { Authorization: "Bearer test-token" },
      }),
    );
    expect(stateRes.status).toBe(200);
    const stateJson = await stateRes.json();
    expect(stateJson.state.pendingHandSwap).toEqual({ playerId: "p1", cardId: r7.id });
    expect(stateJson.state.players[2].hand[0].id).toMatch(/^hidden-/);

    // Eliminated target p2 is rejected cleanly with 409
    const badSwap = await POST(
      makeRequest({ sessionId: "sess-1", version: 3, actionId: "act-7-bad", action: "choose_hand_swap", targetPlayerId: "p2" }),
    );
    expect(badSwap.status).toBe(409);

    // Swap with active player p3 commits atomically using explicit choose_hand_swap_target action
    const goodSwap = await POST(
      makeRequest({ sessionId: "sess-1", version: 3, actionId: "act-7-swap", action: "choose_hand_swap_target", targetPlayerId: "p3" }),
    );
    expect(goodSwap.status).toBe(200);
    const goodSwapJson = await goodSwap.json();
    expect(goodSwapJson.version).toBe(4);
    expect(goodSwapJson.state.pendingHandSwap).toBeUndefined();
    expect(goodSwapJson.state.players[0].hand).toEqual([p3Card]);

    // Stale version swap decision is rejected
    const staleSwap = await POST(
      makeRequest({ sessionId: "sess-1", version: 3, actionId: "act-7-stale", action: "keep_hand" }),
    );
    expect(staleSwap.status).toBe(409);

    // Step 2: Re-test non-final 0 pendingHandRotation -> confirm_hand_rotation (acting as p3)
    const p3Zero = { id: "p3-r0", color: "red" as const, kind: "number" as const, value: 0 };
    const storedAfterSwap = fake.getState();
    storedAfterSwap.players[2].hand = [p3Zero, { id: "p3-extra", color: "green", kind: "number", value: 4 }];
    mockAuthorizeRequest.mockResolvedValue({ user: { id: "p3" }, admin: fake.admin });
    const playZeroRes = await POST(
      makeRequest({ sessionId: "sess-1", version: 4, actionId: "act-0-play", action: "play", cardId: p3Zero.id }),
    );
    expect(playZeroRes.status).toBe(200);
    const playZeroJson = await playZeroRes.json();
    expect(playZeroJson.state.pendingHandRotation).toEqual({ playerId: "p3", cardId: p3Zero.id });

    // Reconnect via GET /api/game/state preserves pendingHandRotation while shielding other players' cards
    const zeroStateRes = await GET_STATE(
      new NextRequest("http://localhost/api/game/state?roomId=room-1", {
        headers: { Authorization: "Bearer test-token" },
      }),
    );
    expect(zeroStateRes.status).toBe(200);
    const zeroStateJson = await zeroStateRes.json();
    expect(zeroStateJson.state.pendingHandRotation).toEqual({ playerId: "p3", cardId: p3Zero.id });
    expect(zeroStateJson.state.players[0].hand[0].id).toMatch(/^hidden-/);

    // Rejected invalid draw during pendingHandRotation returns 409 without mutating canonical state
    const badDrawDuringZero = await POST(
      makeRequest({ sessionId: "sess-1", version: 5, actionId: "act-0-bad-draw", action: "draw" }),
    );
    expect(badDrawDuringZero.status).toBe(409);

    // Confirm rotation swaps hands cleanly and updates server state
    const rotateRes = await POST(
      makeRequest({ sessionId: "sess-1", version: 5, actionId: "act-0-rot", action: "confirm_hand_rotation" }),
    );
    expect(rotateRes.status).toBe(200);
    const rotateJson = await rotateRes.json();
    expect(rotateJson.state.pendingHandRotation).toBeUndefined();
    expect(rotateJson.state.turnIndex).toBe(0);

    // Public reaction endpoint broadcasts sanitized "Hi" to room, rejects non-members, and rate-limits spam
    mockAuthorizeRequest.mockResolvedValue({ user: { id: "p1" }, admin: fake.admin });
    const rxnOk = await POST_REACTION(
      new NextRequest("http://localhost/api/game/reaction", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
        body: JSON.stringify({ roomId: "room-1", kind: "text", content: "<b>Hi</b>", targetId: "p3", targetName: "Cara" }),
      }),
    );
    expect(rxnOk.status).toBe(200);
    const rxnBroadcast = fake.getBroadcasts().at(-1)!;
    expect(rxnBroadcast.event).toBe("table_reaction");
    expect((rxnBroadcast.payload as { content: string; actorName: string }).content).toBe("Hi");
    expect((rxnBroadcast.payload as { content: string; actorName: string }).actorName).toBe("Alice");

    const rxnSpam = await POST_REACTION(
      new NextRequest("http://localhost/api/game/reaction", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
        body: JSON.stringify({ roomId: "room-1", kind: "text", content: "Spam" }),
      }),
    );
    expect(rxnSpam.status).toBe(429);

    mockAuthorizeRequest.mockResolvedValue({ user: { id: "outsider-99" }, admin: fake.admin });
    const rxnOutsider = await POST_REACTION(
      new NextRequest("http://localhost/api/game/reaction", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
        body: JSON.stringify({ roomId: "room-1", kind: "text", content: "Hey" }),
      }),
    );
    expect(rxnOutsider.status).toBe(403);
  });

  it("validates +2/+4/+6/+10 draw stacking on server, preserves draw stack on reconnect, and pays complete stack without duplicates", async () => {
    const game = startGame(
      [
        { id: "p1", name: "Alice", avatar: "A" },
        { id: "p2", name: "Bob", avatar: "B" },
        { id: "p3", name: "Cara", avatar: "C" },
      ],
      0,
      { ...DEFAULT_RULES, stacking: true, stackWild4: false, draw6: true, draw10: true, unoPenalty: false },
    );
    const p1Plus2 = { id: "p1-y2", color: "yellow" as const, kind: "draw2" as const, value: null };
    const p2InvalidNum = { id: "p2-y5", color: "yellow" as const, kind: "number" as const, value: 5 };
    const p2InvalidWild = { id: "p2-wild", color: "wild" as const, kind: "wild" as const, value: null };
    const p2Wild4 = { id: "p2-w4", color: "wild" as const, kind: "wild4" as const, value: null };
    const p3Wild6 = { id: "p3-w6", color: "wild" as const, kind: "draw6" as const, value: null };
    game.discardPile = [{ id: "top-y1", color: "yellow", kind: "number", value: 1 }];
    game.playedHistory = [...game.discardPile];
    game.currentColor = "yellow";
    game.turnIndex = 0;
    game.direction = 1;
    game.pendingDraw = 0;
    game.pendingKind = undefined;
    game.pendingColorSelection = undefined;
    game.players[0].hand = [p1Plus2, { id: "p1-keep", color: "green", kind: "number", value: 3 }];
    game.players[1].hand = [p2InvalidNum, p2InvalidWild, p2Wild4, { id: "p2-keep", color: "red", kind: "number", value: 4 }];
    game.players[2].hand = [p3Wild6, { id: "p3-keep", color: "blue", kind: "number", value: 8 }];
    game.drawPile = Array.from({ length: 18 }, (_, i) => ({
      id: `stack-deck-${i}`,
      color: "blue" as const,
      kind: "number" as const,
      value: i % 10,
    }));

    const fake = createFakeAdmin(game, 1);

    // 1. p1 plays Yellow +2 -> pendingDraw = 2
    mockAuthorizeRequest.mockResolvedValue({ user: { id: "p1" }, admin: fake.admin });
    const r1 = await POST(makeRequest({ sessionId: "sess-1", version: 1, actionId: "stk-1", action: "play", cardId: p1Plus2.id }));
    expect(r1.status).toBe(200);
    const j1 = await r1.json();
    expect(j1.state.pendingDraw).toBe(2);
    expect(j1.state.pendingKind).toBe("draw2");

    // 2. p2 tries invalid number card & ordinary wild during stack -> 409 rejected cleanly
    mockAuthorizeRequest.mockResolvedValue({ user: { id: "p2" }, admin: fake.admin });
    const badNum = await POST(makeRequest({ sessionId: "sess-1", version: 2, actionId: "stk-bad-num", action: "play", cardId: p2InvalidNum.id }));
    expect(badNum.status).toBe(409);
    const badWild = await POST(makeRequest({ sessionId: "sess-1", version: 2, actionId: "stk-bad-wild", action: "play", cardId: p2InvalidWild.id }));
    expect(badWild.status).toBe(409);

    // 3. p2 responds with Wild +4 on +2 -> choose color -> pendingDraw becomes 6, pendingKind = wild4
    const r2 = await POST(makeRequest({ sessionId: "sess-1", version: 2, actionId: "stk-2", action: "play", cardId: p2Wild4.id }));
    expect(r2.status).toBe(200);
    const r3 = await POST(makeRequest({ sessionId: "sess-1", version: 3, actionId: "stk-3", action: "choose_color", color: "blue" }));
    expect(r3.status).toBe(200);
    const j3 = await r3.json();
    expect(j3.state.pendingDraw).toBe(6);
    expect(j3.state.pendingKind).toBe("wild4");
    expect(j3.state.currentColor).toBe("blue");

    // 4. p3 stacks Wild +6 on top -> choose color -> pendingDraw becomes 12, pendingKind = draw6
    mockAuthorizeRequest.mockResolvedValue({ user: { id: "p3" }, admin: fake.admin });
    const r4 = await POST(makeRequest({ sessionId: "sess-1", version: 4, actionId: "stk-4", action: "play", cardId: p3Wild6.id }));
    expect(r4.status).toBe(200);
    const r5 = await POST(makeRequest({ sessionId: "sess-1", version: 5, actionId: "stk-5", action: "choose_color", color: "red" }));
    expect(r5.status).toBe(200);
    const j5 = await r5.json();
    expect(j5.state.pendingDraw).toBe(12);
    expect(j5.state.pendingKind).toBe("draw6");
    expect(j5.state.currentColor).toBe("red");
    const lastBroadcast = fake.getBroadcasts().at(-1)!.payload as { pendingDraw: number; pendingKind: string };
    expect(lastBroadcast.pendingDraw).toBe(12);
    expect(lastBroadcast.pendingKind).toBe("draw6");

    // 5. Reconnect during active draw stack via GET /api/game/state preserves stack and shields hands
    mockAuthorizeRequest.mockResolvedValue({ user: { id: "p1" }, admin: fake.admin });
    const recRes = await GET_STATE(
      new NextRequest("http://localhost/api/game/state?roomId=room-1", {
        headers: { Authorization: "Bearer test-token" },
      }),
    );
    expect(recRes.status).toBe(200);
    const recJson = await recRes.json();
    expect(recJson.state.pendingDraw).toBe(12);
    expect(recJson.state.pendingKind).toBe("draw6");
    expect(recJson.state.players[1].hand[0].id).toMatch(/^hidden-/);

    // 6. p1 draws the full 12-card stack cleanly without duplicate cards
    const drawRes = await POST(makeRequest({ sessionId: "sess-1", version: 6, actionId: "stk-draw", action: "draw" }));
    expect(drawRes.status).toBe(200);
    const drawJson = await drawRes.json();
    expect(drawJson.state.pendingDraw).toBe(0);
    expect(drawJson.state.pendingKind).toBeUndefined();
    const p1Hand = drawJson.state.players[0].hand as Array<{ id: string }>;
    expect(p1Hand).toHaveLength(13);
    expect(new Set(p1Hand.map((c) => c.id)).size).toBe(13);
    expect(p1Hand.some((c) => c.id.startsWith("hidden-"))).toBe(false);
  });
});
