"use client";

import { ArrowLeftRight, Mic, MicOff, RotateCcw, RotateCw, Volume2, Wifi, WifiOff } from "lucide-react";
import type { GameState, RotationInfo, UnoPlayer } from "../lib/uno-engine";
import type { TableReactionBroadcast } from "../lib/realtime-broadcast";
import { findTableSticker } from "../lib/table-reactions";
import type { VoiceParticipantState } from "../lib/voice-chat";

type LargeTableRosterProps = {
  game: GameState;
  localPlayerId: string;
  rotation: RotationInfo;
  voiceParticipants?: Record<string, VoiceParticipantState>;
  activeReactions?: Record<string, TableReactionBroadcast>;
  targetedReactions?: Record<string, TableReactionBroadcast>;
  drawingCounts?: Record<string, number>;
  onSelectPlayer?: (player: UnoPlayer) => void;
  adminAccess?: boolean;
  revealedOpponentIds?: string[];
  onToggleRevealOpponent?: (playerId: string) => void;
};

function playerSeatLabel(player: UnoPlayer): string {
  if (player.eliminated) return player.placement ? `#${player.placement} OUT` : "OUT";
  return `${player.hand.length}`;
}

export function LargeTableRoster({
  game,
  localPlayerId,
  rotation,
  voiceParticipants = {},
  activeReactions = {},
  targetedReactions = {},
  drawingCounts = {},
  onSelectPlayer,
  adminAccess = false,
  revealedOpponentIds = [],
  onToggleRevealOpponent,
}: LargeTableRosterProps) {
  const isClockwise = rotation.direction === 1;
  const current = rotation.activePlayer;
  const next = rotation.nextPlayer;
  const prev = rotation.previousPlayer;
  const showPrevious = Boolean(prev && prev.id !== current?.id && prev.id !== next?.id);

  return (
    <section
      className="large-table-roster-shell"
      aria-label={`Table rotation for ${game.players.length} players`}
    >
      <div className="large-turn-strip">
        <div
          className={`large-direction-pill ${isClockwise ? "cw" : "ccw"}`}
          title={isClockwise ? "Clockwise turn direction" : "Counterclockwise turn direction"}
        >
          {isClockwise ? <RotateCw size={13} /> : <RotateCcw size={13} />}
          <span>{isClockwise ? "Clockwise" : "Counterclockwise"}</span>
        </div>

        <div className="large-turn-pointers">
          {showPrevious && prev && (
            <div className="turn-pointer prev" title={`Previous player: ${prev.name}`}>
              <small>PREV</small>
              <span>{prev.avatar} {prev.name}</span>
            </div>
          )}
          {current && !current.eliminated && (
            <div className="turn-pointer current" title={`Current turn: ${current.name}`}>
              <small>NOW</small>
              <span>{current.avatar} {current.name}</span>
            </div>
          )}
          {next && (
            <div className="turn-pointer next" title={`Next valid player: ${next.name}`}>
              <small>NEXT</small>
              <span>{next.avatar} {next.name}</span>
            </div>
          )}
        </div>

        <div className="large-table-count-pill">
          <ArrowLeftRight size={12} />
          <span>{rotation.activeCount}/{game.players.length} in</span>
        </div>
      </div>

      <div className="large-player-grid" role="list" aria-label="Players in turn rotation">
        {rotation.entries.map(({ player, seatIndex, isCurrent, isNext, isPrevious, isSelf }) => {
          const isEliminated = Boolean(player.eliminated);
          const isConnected = player.connected !== false;
          const voice = voiceParticipants[player.id];
          const reaction = activeReactions[player.id];
          const targeted = targetedReactions[player.id];
          const displayReaction = targeted ?? reaction;
          const stickerMeta = displayReaction?.kind === "sticker" ? findTableSticker(displayReaction.stickerId) : undefined;
          const canAdminPeek = adminAccess && !isSelf && !isEliminated && Boolean(onToggleRevealOpponent);
          const isPeeked = canAdminPeek && revealedOpponentIds.includes(player.id);
          const incomingDrawCount = !isEliminated ? (drawingCounts[player.id] ?? 0) : 0;
          const handleTileClick = onSelectPlayer
            ? () => onSelectPlayer(player)
            : canAdminPeek
              ? () => onToggleRevealOpponent?.(player.id)
              : undefined;

          return (
            <div
              key={player.id}
              data-player-tile-id={player.id}
              role="listitem"
              onClick={handleTileClick}
              className={[
                "large-player-tile",
                isCurrent ? "is-current" : "",
                isNext ? "is-next" : "",
                isPrevious ? "is-previous" : "",
                isSelf ? "is-self" : "",
                isEliminated ? "is-eliminated" : "",
                !isConnected ? "is-offline" : "",
                voice?.speaking ? "is-speaking" : "",
                displayReaction ? "is-reacting" : "",
                targeted ? "has-targeted-reaction" : "",
                incomingDrawCount > 0 ? "is-drawing" : "",
                handleTileClick ? "is-peekable" : "",
                isPeeked ? "is-peeked" : "",
              ].filter(Boolean).join(" ")}
              title={`${player.name} · Seat ${seatIndex + 1} · ${isEliminated ? `Eliminated (#${player.placement ?? "Last"})` : `${player.hand.length} cards`}${isConnected ? " · Online" : " · Reconnecting"}${handleTileClick ? " · Click to react" : ""}`}
            >
              {targeted && (
                <div className={`large-tile-targeted-bubble kind-${targeted.kind}`}>
                  <span className="large-targeted-from">{targeted.actorAvatar}</span>
                  <span>{stickerMeta ? `${stickerMeta.badge} ${stickerMeta.title}` : targeted.content}</span>
                </div>
              )}
              <div className="large-tile-avatar-wrap">
                <span className="large-tile-avatar" aria-hidden="true">{player.avatar}</span>
                {displayReaction && (
                  <span className={`large-tile-reaction kind-${displayReaction.kind}`} title={`${displayReaction.actorName}: ${displayReaction.content}`}>
                    {stickerMeta ? stickerMeta.badge : displayReaction.kind === "emoji" ? displayReaction.content : "\u{1F4AC}"}
                  </span>
                )}
                <span
                  className={`large-conn-dot ${isConnected ? "online" : "offline"}`}
                  title={isConnected ? "Connected" : "Disconnected / reconnecting"}
                  aria-label={isConnected ? "Connected" : "Disconnected"}
                >
                  {isConnected ? <Wifi size={8} /> : <WifiOff size={8} />}
                </span>
              </div>

              <div className="large-tile-info">
                <div className="large-tile-name-row">
                  <span className="large-tile-seat">#{seatIndex + 1}</span>
                  <strong className="large-tile-name">{player.name}</strong>
                </div>
                <div className="large-tile-meta-row">
                  {isCurrent && <span className="large-role-badge now">NOW</span>}
                  {!isCurrent && isNext && <span className="large-role-badge next">NEXT</span>}
                  {!isCurrent && !isNext && isPrevious && <span className="large-role-badge prev">PREV</span>}
                  {isSelf && <span className="large-role-badge self">YOU</span>}
                  {player.saidUno && !isEliminated && <span className="large-role-badge uno">UNO!</span>}
                  {!isConnected && <span className="large-role-badge offline">OFFLINE</span>}
                </div>
              </div>

              <div className="large-tile-right">
                {incomingDrawCount > 0 && (
                  <span className="large-draw-badge" aria-label={`Drawing ${incomingDrawCount} cards`}>
                    +{incomingDrawCount}
                  </span>
                )}
                <span
                  className={`large-card-count ${isEliminated ? "out" : player.hand.length === 1 ? "uno" : ""}`}
                  aria-label={isEliminated ? `Out (${playerSeatLabel(player)})` : `${player.hand.length} cards`}
                >
                  {playerSeatLabel(player)}
                </span>
                {voice?.joined && (
                  <span
                    className={`large-voice-pill ${voice.speaking ? "speaking" : voice.muted ? "muted" : "live"}`}
                    title={voice.muted ? (voice.hostMuted ? "Muted by host" : "Mic muted") : voice.speaking ? "Speaking" : "In voice"}
                  >
                    {voice.muted ? <MicOff size={10} /> : voice.speaking ? <Volume2 size={10} /> : <Mic size={10} />}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
