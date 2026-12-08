import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RULES, startGame, type GameState } from "./uno-engine";

const mockAuthorizeRequest = vi.fn();

vi.mock("./supabase-server", () => ({
  authorizeRequest: (...args: unknown[]) => mockAuthorizeRequest(...args),
  jsonError: (message: string, status = 400) => Response.json({ error: message }, { status }),
}));

import { POST } from "../app/api/game/action/route";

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
                return { data: { team_mode: false }, error: null };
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
});
