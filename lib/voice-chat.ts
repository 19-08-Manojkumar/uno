export type VoiceConnectionStatus =
  | "disabled"
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export type VoiceParticipantState = {
  playerId: string;
  joined: boolean;
  muted: boolean;
  hostMuted?: boolean;
  speaking: boolean;
};

export type VoiceControlEvent =
  | { type: "participant_state"; roomId: string; playerId: string; joined: boolean; muted: boolean; speaking: boolean; hostMuted?: boolean }
  | { type: "host_mute_all"; roomId: string; hostId: string; timestamp: number };

export type VoiceTokenResponse = {
  enabled: boolean;
  provider?: string;
  sfuUrl?: string;
  token?: string;
  roomName?: string;
  maxParticipants?: number;
  reason?: string;
};

export type VoiceConnectOptions = {
  roomId: string;
  playerId: string;
  playerName: string;
  sfuUrl: string;
  token: string;
  stream: MediaStream;
  onRemoteTrack?: (playerId: string, stream: MediaStream) => void;
  onRemoteTrackEnded?: (playerId: string) => void;
  onConnectionStateChange?: (status: "connected" | "reconnecting" | "error", reason?: string) => void;
};

export interface VoiceSfuAdapter {
  readonly kind: string;
  connect(options: VoiceConnectOptions): Promise<void>;
  disconnect(): Promise<void>;
  setLocalAudioEnabled(enabled: boolean): Promise<void>;
  reconnect?(options: VoiceConnectOptions): Promise<void>;
  requestMuteAll?(): Promise<void>;
}

/**
 * Standard WebRTC SFU signaling + peer transport adapter.
 * Audio RTP media flows strictly over RTCPeerConnection to the SFU — never via game state or Supabase Broadcast.
 */
export class WebRtcSfuAdapter implements VoiceSfuAdapter {
  readonly kind: string;
  private pc: RTCPeerConnection | null = null;
  private socket: WebSocket | null = null;
  private localStream: MediaStream | null = null;

  constructor(kind = "sfu-webrtc") {
    this.kind = kind;
  }

  async connect(options: VoiceConnectOptions): Promise<void> {
    await this.disconnect();
    if (typeof RTCPeerConnection === "undefined") {
      throw new Error("WebRTC is not supported in this browser.");
    }
    this.localStream = options.stream;
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });
    this.pc = pc;

    options.stream.getAudioTracks().forEach((track) => {
      pc.addTrack(track, options.stream);
    });

    pc.ontrack = (event) => {
      const remoteStream = event.streams[0];
      if (!remoteStream) return;
      const remotePlayerId = event.transceiver?.mid || remoteStream.id;
      options.onRemoteTrack?.(remotePlayerId, remoteStream);
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === "connected") {
        options.onConnectionStateChange?.("connected");
      } else if (state === "disconnected") {
        options.onConnectionStateChange?.("reconnecting", "Voice connection interrupted. Reconnecting...");
      } else if (state === "failed") {
        options.onConnectionStateChange?.("error", "Voice SFU connection failed.");
      }
    };

    if (typeof WebSocket === "undefined") {
      throw new Error("WebSocket signaling is unavailable.");
    }

    const baseWs = options.sfuUrl.replace(/^http/i, "ws").replace(/\/+$/, "");
    const signalingUrl = `${baseWs}${baseWs.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(options.token)}`;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(signalingUrl);
      this.socket = ws;
      const timeoutId = globalThis.setTimeout(() => {
        ws.close();
        reject(new Error("Voice server timed out while connecting."));
      }, 6500);

      ws.onopen = async () => {
        try {
          const offer = await pc.createOffer({ offerToReceiveAudio: true });
          await pc.setLocalDescription(offer);
          ws.send(JSON.stringify({
            type: "join",
            roomId: options.roomId,
            playerId: options.playerId,
            sdp: offer.sdp,
          }));
          globalThis.clearTimeout(timeoutId);
          resolve();
        } catch (err) {
          globalThis.clearTimeout(timeoutId);
          reject(err instanceof Error ? err : new Error("Could not initialize voice offer."));
        }
      };

      ws.onmessage = async (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as { type?: string; sdp?: string; candidate?: RTCIceCandidateInit };
          if (parsed.type === "answer" && parsed.sdp) {
            await pc.setRemoteDescription({ type: "answer", sdp: parsed.sdp });
          } else if (parsed.type === "ice" && parsed.candidate) {
            await pc.addIceCandidate(parsed.candidate);
          }
        } catch {
          // Ignore malformed non-fatal signaling messages cleanly.
        }
      };

      ws.onerror = () => {
        globalThis.clearTimeout(timeoutId);
        reject(new Error("Could not reach the voice server."));
      };

      ws.onclose = () => {
        if (this.pc === pc && pc.connectionState !== "closed") {
          options.onConnectionStateChange?.("reconnecting", "Voice signaling disconnected. Reconnecting...");
        }
      };
    });
  }

  async setLocalAudioEnabled(enabled: boolean): Promise<void> {
    if (!this.localStream) return;
    this.localStream.getAudioTracks().forEach((track) => {
      track.enabled = enabled;
    });
  }

  async disconnect(): Promise<void> {
    if (this.socket) {
      try { this.socket.close(); } catch { /* ignore */ }
      this.socket = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch { /* ignore */ }
      this.pc = null;
    }
    this.localStream = null;
  }
}

export type VoiceSnapshot = {
  status: VoiceConnectionStatus;
  joined: boolean;
  muted: boolean;
  hostMuted: boolean;
  speaking: boolean;
  permissionDenied: boolean;
  error: string | null;
  disabledReason: string | null;
  participants: Record<string, VoiceParticipantState>;
};

export type VoiceControllerDeps = {
  fetchToken: (roomId: string) => Promise<VoiceTokenResponse>;
  createAdapter?: (provider?: string) => VoiceSfuAdapter;
  requestMicrophone?: () => Promise<MediaStream>;
  emitControl?: (event: VoiceControlEvent) => void;
  onRemoteTrack?: (playerId: string, stream: MediaStream) => void;
  onRemoteTrackEnded?: (playerId: string) => void;
};

export function createVoiceSnapshot(overrides: Partial<VoiceSnapshot> = {}): VoiceSnapshot {
  return {
    status: "idle",
    joined: false,
    muted: false,
    hostMuted: false,
    speaking: false,
    permissionDenied: false,
    error: null,
    disabledReason: null,
    participants: {},
    ...overrides,
  };
}

export function classifyMicrophoneError(err: unknown): { permissionDenied: boolean; message: string } {
  const name = typeof err === "object" && err && "name" in err ? String((err as { name: unknown }).name) : "";
  const rawMessage = err instanceof Error ? err.message : String(err || "");
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || /permission|denied/i.test(rawMessage)) {
    return {
      permissionDenied: true,
      message: "Microphone permission was denied. Allow mic access to join voice.",
    };
  }
  if (name === "NotFoundError" || /device not found|no microphone/i.test(rawMessage)) {
    return {
      permissionDenied: false,
      message: "No microphone was found on this device.",
    };
  }
  return {
    permissionDenied: false,
    message: rawMessage || "Could not connect to voice chat.",
  };
}

/**
 * Manages optional WebRTC SFU voice lifecycle independently from game moves.
 * All audio tracks travel over the SFU WebRTC adapter; only tiny status metadata changes emit via emitControl.
 */
export class VoiceSessionController {
  private snapshot: VoiceSnapshot = createVoiceSnapshot();
  private listeners = new Set<(snap: VoiceSnapshot) => void>();
  private adapter: VoiceSfuAdapter | null = null;
  private localStream: MediaStream | null = null;
  private activeRoomId = "";
  private activePlayerId = "";
  private activePlayerName = "";
  private activeTokenInfo: VoiceTokenResponse | null = null;
  private meterTimer: ReturnType<typeof setInterval> | null = null;
  private audioContext: AudioContext | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;

  constructor(private readonly deps: VoiceControllerDeps) {}

  getSnapshot(): VoiceSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (snap: VoiceSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private update(patch: Partial<VoiceSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((listener) => listener(this.snapshot));
  }

  async checkAvailability(roomId: string): Promise<VoiceTokenResponse> {
    try {
      const tokenRes = await this.deps.fetchToken(roomId);
      if (!tokenRes.enabled) {
        this.update({
          status: "disabled",
          disabledReason: tokenRes.reason || "Voice chat is disabled for this server.",
          error: null,
        });
      } else if (this.snapshot.status === "disabled") {
        this.update({ status: "idle", disabledReason: null });
      }
      return tokenRes;
    } catch {
      this.update({
        status: "disabled",
        disabledReason: "Voice service is currently unavailable.",
      });
      return { enabled: false, reason: "Voice service is currently unavailable." };
    }
  }

  async join(roomId: string, playerId: string, playerName: string): Promise<void> {
    if (this.snapshot.joined || this.snapshot.status === "connecting") return;
    this.activeRoomId = roomId;
    this.activePlayerId = playerId;
    this.activePlayerName = playerName;
    this.update({ status: "connecting", error: null, permissionDenied: false, disabledReason: null });

    let tokenRes: VoiceTokenResponse;
    try {
      tokenRes = await this.deps.fetchToken(roomId);
    } catch (err) {
      this.update({
        status: "error",
        error: err instanceof Error ? err.message : "Could not reach voice service.",
      });
      return;
    }

    if (!tokenRes.enabled || !tokenRes.sfuUrl || !tokenRes.token) {
      this.update({
        status: "disabled",
        joined: false,
        disabledReason: tokenRes.reason || "Voice server is not configured.",
        error: null,
      });
      return;
    }

    this.activeTokenInfo = tokenRes;

    let stream: MediaStream;
    try {
      if (this.deps.requestMicrophone) {
        stream = await this.deps.requestMicrophone();
      } else if (typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia) {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      } else {
        throw new Error("Microphone access is not available in this browser.");
      }
    } catch (err) {
      const classified = classifyMicrophoneError(err);
      this.update({
        status: "error",
        joined: false,
        permissionDenied: classified.permissionDenied,
        error: classified.message,
      });
      return;
    }

    this.localStream = stream;
    const adapter = this.deps.createAdapter ? this.deps.createAdapter(tokenRes.provider) : new WebRtcSfuAdapter(tokenRes.provider);
    this.adapter = adapter;

    try {
      await adapter.connect({
        roomId,
        playerId,
        playerName,
        sfuUrl: tokenRes.sfuUrl,
        token: tokenRes.token,
        stream,
        onRemoteTrack: this.deps.onRemoteTrack,
        onRemoteTrackEnded: this.deps.onRemoteTrackEnded,
        onConnectionStateChange: (nextStatus, reason) => {
          if (!this.snapshot.joined) return;
          if (nextStatus === "connected") {
            this.reconnectAttempts = 0;
            this.update({ status: "connected", error: null });
          } else if (nextStatus === "reconnecting") {
            this.update({ status: "reconnecting", error: reason || "Reconnecting voice..." });
            this.scheduleReconnect();
          } else {
            this.update({ status: "error", error: reason || "Voice connection error." });
          }
        },
      });
    } catch (err) {
      this.stopLocalMedia();
      this.adapter = null;
      this.update({
        status: "error",
        joined: false,
        error: err instanceof Error ? err.message : "Could not connect to voice server.",
      });
      return;
    }

    this.reconnectAttempts = 0;
    this.startSpeakingMonitor(stream);
    const nextParticipants = {
      ...this.snapshot.participants,
      [playerId]: { playerId, joined: true, muted: false, hostMuted: false, speaking: false },
    };
    this.update({
      status: "connected",
      joined: true,
      muted: false,
      hostMuted: false,
      speaking: false,
      error: null,
      participants: nextParticipants,
    });
    this.deps.emitControl?.({
      type: "participant_state",
      roomId,
      playerId,
      joined: true,
      muted: false,
      speaking: false,
    });
  }

  async setMuted(muted: boolean, hostTriggered = false): Promise<void> {
    if (!this.snapshot.joined) return;
    await this.adapter?.setLocalAudioEnabled(!muted);
    this.localStream?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
    const speaking = muted ? false : this.snapshot.speaking;
    const hostMuted = hostTriggered ? true : muted ? this.snapshot.hostMuted : false;
    const existing = this.snapshot.participants[this.activePlayerId];
    const nextParticipants = this.activePlayerId
      ? {
          ...this.snapshot.participants,
          [this.activePlayerId]: {
            ...(existing || { playerId: this.activePlayerId, joined: true }),
            playerId: this.activePlayerId,
            joined: true,
            muted,
            hostMuted,
            speaking,
          },
        }
      : this.snapshot.participants;
    this.update({ muted, hostMuted, speaking, participants: nextParticipants });
    if (this.activeRoomId && this.activePlayerId) {
      this.deps.emitControl?.({
        type: "participant_state",
        roomId: this.activeRoomId,
        playerId: this.activePlayerId,
        joined: true,
        muted,
        hostMuted,
        speaking,
      });
    }
  }

  async toggleMute(): Promise<void> {
    await this.setMuted(!this.snapshot.muted, false);
  }

  async hostMuteAll(hostId: string): Promise<void> {
    if (!this.activeRoomId) return;
    await this.adapter?.requestMuteAll?.();
    const updatedParticipants: Record<string, VoiceParticipantState> = {};
    for (const [id, entry] of Object.entries(this.snapshot.participants)) {
      if (entry.joined && id !== hostId) {
        updatedParticipants[id] = { ...entry, muted: true, hostMuted: true, speaking: false };
      } else {
        updatedParticipants[id] = entry;
      }
    }
    this.update({ participants: updatedParticipants });
    this.deps.emitControl?.({
      type: "host_mute_all",
      roomId: this.activeRoomId,
      hostId,
      timestamp: Date.now(),
    });
  }

  applyRemoteControlEvent(event: VoiceControlEvent): void {
    if (event.roomId && this.activeRoomId && event.roomId !== this.activeRoomId) return;
    if (event.type === "host_mute_all") {
      if (this.snapshot.joined && this.activePlayerId && this.activePlayerId !== event.hostId) {
        void this.setMuted(true, true);
      }
      const nextParticipants: Record<string, VoiceParticipantState> = {};
      for (const [id, entry] of Object.entries(this.snapshot.participants)) {
        nextParticipants[id] = entry.joined && id !== event.hostId
          ? { ...entry, muted: true, hostMuted: true, speaking: false }
          : entry;
      }
      this.update({ participants: nextParticipants });
      return;
    }

    if (event.type === "participant_state") {
      if (!event.joined) {
        const nextParticipants = { ...this.snapshot.participants };
        delete nextParticipants[event.playerId];
        this.update({ participants: nextParticipants });
      } else {
        this.update({
          participants: {
            ...this.snapshot.participants,
            [event.playerId]: {
              playerId: event.playerId,
              joined: true,
              muted: event.muted,
              hostMuted: event.hostMuted,
              speaking: event.muted ? false : event.speaking,
            },
          },
        });
      }
    }
  }

  async reconnect(): Promise<void> {
    if (!this.snapshot.joined || !this.activeRoomId || !this.activePlayerId || !this.localStream || !this.adapter) return;
    this.update({ status: "reconnecting", error: null });
    try {
      const freshToken = await this.deps.fetchToken(this.activeRoomId);
      if (!freshToken.enabled || !freshToken.sfuUrl || !freshToken.token) {
        this.update({
          status: "error",
          error: freshToken.reason || "Voice server unavailable during reconnect.",
        });
        return;
      }
      this.activeTokenInfo = freshToken;
      const connectOpts: VoiceConnectOptions = {
        roomId: this.activeRoomId,
        playerId: this.activePlayerId,
        playerName: this.activePlayerName,
        sfuUrl: freshToken.sfuUrl,
        token: freshToken.token,
        stream: this.localStream,
        onRemoteTrack: this.deps.onRemoteTrack,
        onRemoteTrackEnded: this.deps.onRemoteTrackEnded,
        onConnectionStateChange: (nextStatus, reason) => {
          if (!this.snapshot.joined) return;
          if (nextStatus === "connected") {
            this.reconnectAttempts = 0;
            this.update({ status: "connected", error: null });
          } else if (nextStatus === "reconnecting") {
            this.update({ status: "reconnecting", error: reason || "Reconnecting voice..." });
          } else {
            this.update({ status: "error", error: reason || "Voice connection error." });
          }
        },
      };
      if (this.adapter.reconnect) await this.adapter.reconnect(connectOpts);
      else await this.adapter.connect(connectOpts);
      this.reconnectAttempts = 0;
      this.update({ status: "connected", error: null });
    } catch (err) {
      this.update({
        status: "error",
        error: err instanceof Error ? err.message : "Could not reconnect voice.",
      });
    }
  }

  private scheduleReconnect() {
    if (this.reconnectTimer || !this.snapshot.joined || this.reconnectAttempts >= 3) return;
    const delayMs = 900 * Math.pow(2, this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.reconnectTimer = globalThis.setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, delayMs);
  }

  private startSpeakingMonitor(stream: MediaStream) {
    this.stopSpeakingMonitor();
    if (typeof window === "undefined") return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx || typeof stream.getAudioTracks !== "function" || stream.getAudioTracks().length === 0) return;

    try {
      const ctx = new AudioCtx();
      this.audioContext = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);

      this.meterTimer = globalThis.setInterval(() => {
        if (!this.snapshot.joined || this.snapshot.muted) {
          if (this.snapshot.speaking) this.setSpeaking(false);
          return;
        }
        analyser.getByteFrequencyData(data);
        let peak = 0;
        for (let i = 0; i < data.length; i++) {
          if (data[i] > peak) peak = data[i];
        }
        const isSpeaking = peak > 24;
        if (isSpeaking !== this.snapshot.speaking) {
          this.setSpeaking(isSpeaking);
        }
      }, 180);
    } catch {
      // Ignore AudioContext restriction cleanly without failing voice connection.
    }
  }

  private setSpeaking(speaking: boolean) {
    const existing = this.snapshot.participants[this.activePlayerId];
    const nextParticipants = this.activePlayerId && existing
      ? { ...this.snapshot.participants, [this.activePlayerId]: { ...existing, speaking } }
      : this.snapshot.participants;
    this.update({ speaking, participants: nextParticipants });
    if (this.activeRoomId && this.activePlayerId) {
      this.deps.emitControl?.({
        type: "participant_state",
        roomId: this.activeRoomId,
        playerId: this.activePlayerId,
        joined: true,
        muted: this.snapshot.muted,
        hostMuted: this.snapshot.hostMuted,
        speaking,
      });
    }
  }

  private stopSpeakingMonitor() {
    if (this.meterTimer) {
      globalThis.clearInterval(this.meterTimer);
      this.meterTimer = null;
    }
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
  }

  private stopLocalMedia() {
    this.stopSpeakingMonitor();
    if (this.localStream && typeof this.localStream.getTracks === "function") {
      this.localStream.getTracks().forEach((track) => {
        try { track.stop(); } catch { /* ignore */ }
      });
    }
    this.localStream = null;
  }

  async leave(): Promise<void> {
    if (this.reconnectTimer) {
      globalThis.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    const roomId = this.activeRoomId;
    const playerId = this.activePlayerId;
    const wasJoined = this.snapshot.joined;

    await this.adapter?.disconnect().catch(() => {});
    this.adapter = null;
    this.stopLocalMedia();

    const nextParticipants = { ...this.snapshot.participants };
    if (playerId) delete nextParticipants[playerId];

    const nextStatus: VoiceConnectionStatus = this.activeTokenInfo && !this.activeTokenInfo.enabled ? "disabled" : "idle";
    this.update({
      status: nextStatus,
      joined: false,
      muted: false,
      hostMuted: false,
      speaking: false,
      error: null,
      participants: nextParticipants,
    });

    if (wasJoined && roomId && playerId) {
      this.deps.emitControl?.({
        type: "participant_state",
        roomId,
        playerId,
        joined: false,
        muted: false,
        speaking: false,
      });
    }
  }
}
