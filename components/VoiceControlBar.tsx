"use client";

import { Headphones, Loader2, Mic, MicOff, PhoneOff, RefreshCw, ShieldAlert, Volume2, VolumeX } from "lucide-react";
import type { VoiceSnapshot } from "../lib/voice-chat";

type VoiceControlBarProps = {
  voice: VoiceSnapshot;
  isHost: boolean;
  compact?: boolean;
  onJoin: () => void;
  onLeave: () => void;
  onToggleMute: () => void;
  onHostMuteAll: () => void;
  onReconnect: () => void;
};

export function VoiceControlBar({
  voice,
  isHost,
  compact = false,
  onJoin,
  onLeave,
  onToggleMute,
  onHostMuteAll,
  onReconnect,
}: VoiceControlBarProps) {
  const joinedCount = Object.values(voice.participants).filter((p) => p.joined).length;

  if (voice.status === "disabled") {
    return (
      <div
        className={`voice-bar disabled ${compact ? "compact" : ""}`}
        title={voice.disabledReason || "Voice chat unavailable"}
      >
        <VolumeX size={13} />
        <span>Voice off</span>
      </div>
    );
  }

  if (voice.status === "error") {
    return (
      <div className={`voice-bar error ${compact ? "compact" : ""}`} role="status">
        <ShieldAlert size={13} />
        <span className="voice-error-copy" title={voice.error || "Voice error"}>
          {voice.permissionDenied ? "Mic blocked" : "Voice error"}
        </span>
        <button type="button" className="voice-btn retry" onClick={voice.joined ? onReconnect : onJoin}>
          <RefreshCw size={12} /> Retry
        </button>
      </div>
    );
  }

  if (voice.status === "idle") {
    return (
      <div className={`voice-bar idle ${compact ? "compact" : ""}`}>
        <button type="button" className="voice-btn join" onClick={onJoin}>
          <Headphones size={13} />
          <span>Join voice</span>
          {joinedCount > 0 && <small className="voice-joined-badge">{joinedCount}</small>}
        </button>
      </div>
    );
  }

  if (voice.status === "connecting" || voice.status === "reconnecting") {
    return (
      <div className={`voice-bar connecting ${compact ? "compact" : ""}`} role="status">
        <Loader2 size={13} className="spin-icon" />
        <span>{voice.status === "reconnecting" ? "Reconnecting voice..." : "Joining voice..."}</span>
        {voice.joined && (
          <button type="button" className="voice-btn leave" onClick={onLeave} title="Leave voice">
            <PhoneOff size={12} />
          </button>
        )}
      </div>
    );
  }

  return (
    <div className={`voice-bar connected ${voice.speaking ? "speaking" : ""} ${compact ? "compact" : ""}`}>
      <span className={`voice-live-indicator ${voice.speaking ? "speaking" : ""}`} title={voice.speaking ? "Speaking" : "Connected to voice"}>
        <Volume2 size={13} />
        <span>{voice.speaking ? "Speaking" : `${Math.max(1, joinedCount)} in voice`}</span>
      </span>

      <button
        type="button"
        className={`voice-btn mute ${voice.muted ? "is-muted" : ""}`}
        onClick={onToggleMute}
        aria-pressed={voice.muted}
        title={voice.muted ? "Unmute microphone" : "Mute microphone"}
      >
        {voice.muted ? <MicOff size={13} /> : <Mic size={13} />}
        <span>{voice.muted ? "Unmute" : "Mute"}</span>
      </button>

      {isHost && (
        <button
          type="button"
          className="voice-btn mute-all"
          onClick={onHostMuteAll}
          title="Mute all other players in voice"
        >
          <VolumeX size={13} />
          <span>Mute all</span>
        </button>
      )}

      <button
        type="button"
        className="voice-btn leave"
        onClick={onLeave}
        title="Leave voice chat"
        aria-label="Leave voice"
      >
        <PhoneOff size={13} />
      </button>
    </div>
  );
}
