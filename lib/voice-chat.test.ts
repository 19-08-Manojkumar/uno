import { describe, expect, it, vi } from "vitest";
import {
  VoiceSessionController,
  type VoiceConnectOptions,
  type VoiceControlEvent,
  type VoiceSfuAdapter,
} from "./voice-chat";

function createFakeStream(): MediaStream {
  const track = {
    enabled: true,
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
  return {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
}

class FakeSfuAdapter implements VoiceSfuAdapter {
  readonly kind = "fake-sfu";
  lastConnectOpts: VoiceConnectOptions | null = null;
  lastAudioEnabled = true;
  disconnected = false;
  muteAllCalls = 0;

  async connect(options: VoiceConnectOptions): Promise<void> {
    this.lastConnectOpts = options;
    this.disconnected = false;
  }

  async reconnect(options: VoiceConnectOptions): Promise<void> {
    this.lastConnectOpts = options;
  }

  async setLocalAudioEnabled(enabled: boolean): Promise<void> {
    this.lastAudioEnabled = enabled;
  }

  async requestMuteAll(): Promise<void> {
    this.muteAllCalls += 1;
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
  }
}

describe("Optional WebRTC SFU VoiceSessionController", () => {
  it("stays safely disabled when SFU configuration is absent", async () => {
    const controller = new VoiceSessionController({
      fetchToken: async () => ({ enabled: false, reason: "Voice not configured." }),
    });
    await controller.checkAvailability("room-1");
    expect(controller.getSnapshot().status).toBe("disabled");
    expect(controller.getSnapshot().disabledReason).toBe("Voice not configured.");

    await controller.join("room-1", "p1", "Alice");
    expect(controller.getSnapshot().joined).toBe(false);
    expect(controller.getSnapshot().status).toBe("disabled");
  });

  it("handles microphone permission denial gracefully without crashing", async () => {
    const permissionErr = Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
    const controller = new VoiceSessionController({
      fetchToken: async () => ({
        enabled: true,
        provider: "sfu-webrtc",
        sfuUrl: "wss://sfu.example.com",
        token: "signed-jwt",
      }),
      requestMicrophone: async () => {
        throw permissionErr;
      },
    });

    await controller.join("room-1", "p1", "Alice");
    const snap = controller.getSnapshot();
    expect(snap.status).toBe("error");
    expect(snap.joined).toBe(false);
    expect(snap.permissionDenied).toBe(true);
    expect(snap.error).toContain("denied");
  });

  it("supports join, mute/unmute, speaking status, host mute-all, reconnect, and leave", async () => {
    const events: VoiceControlEvent[] = [];
    const adapter = new FakeSfuAdapter();
    const stream = createFakeStream();
    const controller = new VoiceSessionController({
      fetchToken: async () => ({
        enabled: true,
        provider: "sfu-webrtc",
        sfuUrl: "wss://sfu.example.com",
        token: "signed-jwt",
      }),
      createAdapter: () => adapter,
      requestMicrophone: async () => stream,
      emitControl: (evt) => events.push(evt),
    });

    await controller.join("room-1", "p1", "Alice");
    expect(controller.getSnapshot().status).toBe("connected");
    expect(controller.getSnapshot().joined).toBe(true);
    expect(adapter.lastConnectOpts?.sfuUrl).toBe("wss://sfu.example.com");
    expect(events[0]).toMatchObject({ type: "participant_state", playerId: "p1", joined: true, muted: false });

    await controller.toggleMute();
    expect(controller.getSnapshot().muted).toBe(true);
    expect(adapter.lastAudioEnabled).toBe(false);

    // Remote participant state + host mute-all updates non-host local client cleanly.
    controller.applyRemoteControlEvent({
      type: "participant_state",
      roomId: "room-1",
      playerId: "p2",
      joined: true,
      muted: false,
      speaking: true,
    });
    expect(controller.getSnapshot().participants["p2"]).toMatchObject({ joined: true, speaking: true, muted: false });

    await controller.toggleMute(); // Unmute self first
    expect(controller.getSnapshot().muted).toBe(false);

    controller.applyRemoteControlEvent({
      type: "host_mute_all",
      roomId: "room-1",
      hostId: "host-99",
      timestamp: Date.now(),
    });
    // Wait microtask for setMuted(true, true)
    await Promise.resolve();
    expect(controller.getSnapshot().muted).toBe(true);
    expect(controller.getSnapshot().hostMuted).toBe(true);

    // Reconnect transition and explicit recovery.
    adapter.lastConnectOpts?.onConnectionStateChange?.("reconnecting", "ICE dropped");
    expect(controller.getSnapshot().status).toBe("reconnecting");
    await controller.reconnect();
    expect(controller.getSnapshot().status).toBe("connected");

    // Host issuing mute-all invokes adapter and emits control event.
    await controller.hostMuteAll("p1");
    expect(adapter.muteAllCalls).toBe(1);
    expect(events.some((e) => e.type === "host_mute_all" && e.hostId === "p1")).toBe(true);

    await controller.leave();
    expect(controller.getSnapshot().joined).toBe(false);
    expect(controller.getSnapshot().status).toBe("idle");
    expect(adapter.disconnected).toBe(true);
  });
});
