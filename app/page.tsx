"use client";

import { type CSSProperties, type FormEvent, type MouseEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useAnimationFrame, useMotionValue, useSpring, useTransform } from "framer-motion";
import { ArrowLeft, ArrowLeftRight, ArrowRight, Check, ChevronRight, CircleHelp, Copy, Crown, Eye, EyeOff, Flame, Gamepad2, Layers, Link2, Loader2, LogOut, Menu, MessageCircle, Mic, Palette, Play, RotateCcw, RotateCw, Settings, Share2, Shield, Shuffle, Sparkles, Timer, Trophy, Users, Volume2, WifiOff, X, Zap } from "lucide-react";
import { activePlayer, adminPickCard, canDeclareUno, canDraw, canEndTurn, canPlay, Card, chooseColor as chooseGameColor, chooseHandSwapTarget, Color, confirmHandRotation, declareUno, DEFAULT_RULES, displayCard, drawCards, endTurn, GameState, getEligibleSwapTargets, getRotationInfo, HouseRules, keepHand, MAX_PLAYERS, MERCY_HAND_LIMIT, MIN_PLAYERS, playCard, roomCode, skipHandRotation, startGame, timeoutTurn, UnoPlayer } from "../lib/uno-engine";
import { extractOnlineErrorMessage, isLargeTableMode } from "../lib/online-game";
import { applyOnlinePresenceToPlayers, applyRoomBroadcastToState, classifyBroadcastEvent, filterActiveDrawFlights, isMaskedDeckState, planDrawFlights, predictOptimisticAction, shouldApplySyncSnapshot, type ClientGameAction } from "../lib/optimistic-uno";
import { generateRandomProfile, LEGACY_MOJIBAKE_AVATARS, normalizePlayerAvatar, PLAYER_AVATARS, resolveStoredProfile, type PlayerProfile } from "../lib/player-profile";
import { buildTableReactionBroadcast, isTableReactionBroadcast, roomChannelName, sanitizeReactionContent, type RoomActionBroadcast, type TableReactionBroadcast, type TableReactionKind } from "../lib/realtime-broadcast";
import { findTableSticker, PROFILE_QUICK_TEXTS, TABLE_QUICK_EMOJIS, TABLE_QUICK_PHRASES, TABLE_STICKERS } from "../lib/table-reactions";
import { supabase } from "../lib/supabase";
import { VoiceSessionController, createVoiceSnapshot, type VoiceControlEvent, type VoiceSnapshot } from "../lib/voice-chat";
import { LargeTableRoster } from "../components/LargeTableRoster";
import { VoiceControlBar } from "../components/VoiceControlBar";

type View = "home" | "create" | "join" | "lobby" | "game";
type Profile = PlayerProfile;
type RoomPlayer = Profile & { ready: boolean; host?: boolean; connected?: boolean };
type CardFlight = { card: Card; id: number; kind: "play" | "draw" | "neutral-draw" | "deal" | "win"; targetId?: string; sourceId?: string; delay?: number; durationSec?: number; showFace?: boolean; totalCount?: number; batchIndex?: number };
type OnlineSnapshot = { sessionId: string; version: number; turnStartedAt: string; state: GameState; adminAccess?: boolean };
type ActionPerfRecord = {
  actionId: string;
  action: ClientGameAction;
  clickTimestamp: number;
  optimisticUpdateTimestamp: number;
  animationStartTimestamp: number;
  serverResponseTimestamp?: number;
  reconciledTimestamp?: number;
  optimisticMs: number;
  serverRttMs?: number;
  totalReconcileMs?: number;
  status: "pending" | "confirmed" | "rejected";
};

function recordPerfMetric(entry: ActionPerfRecord) {
  if (typeof window === "undefined") return;
  const host = window as Window & { __unoPerf?: ActionPerfRecord[] };
  if (!host.__unoPerf) host.__unoPerf = [];
  const existingIdx = host.__unoPerf.findIndex((item) => item.actionId === entry.actionId);
  if (existingIdx >= 0) {
    host.__unoPerf[existingIdx] = entry;
  } else {
    host.__unoPerf.push(entry);
    if (host.__unoPerf.length > 40) host.__unoPerf.splice(0, host.__unoPerf.length - 40);
  }
}

function recordTelemetryEvent(event: string, detail: Record<string, unknown>) {
  if (typeof window === "undefined") return;
  const host = window as Window & {
    __unoTelemetry?: Array<{ event: string; at: number } & Record<string, unknown>>;
  };
  if (!host.__unoTelemetry) host.__unoTelemetry = [];
  host.__unoTelemetry.push({ event, at: Date.now(), ...detail });
  if (host.__unoTelemetry.length > 60) {
    host.__unoTelemetry.splice(0, host.__unoTelemetry.length - 60);
  }
}

function createActionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `act-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const ACTIVE_ROOM_STORAGE_KEY = "uno-arena-active-room";

type StoredRoomPointer = {
  roomId: string;
  room: string;
  roomHostId: string;
  maxPlayers: number;
  startingCards: number;
  roomRules: HouseRules;
  teamMode: boolean;
};

function saveActiveRoomPointer(pointer: StoredRoomPointer | null) {
  if (typeof window === "undefined") return;
  try {
    if (!pointer) window.sessionStorage.removeItem(ACTIVE_ROOM_STORAGE_KEY);
    else window.sessionStorage.setItem(ACTIVE_ROOM_STORAGE_KEY, JSON.stringify(pointer));
  } catch {
    // Ignore storage quota / privacy mode restrictions cleanly.
  }
}

function readActiveRoomPointer(): StoredRoomPointer | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_ROOM_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredRoomPointer>;
    if (!parsed.roomId || !parsed.room || !parsed.roomHostId) return null;
    return parsed as StoredRoomPointer;
  } catch {
    return null;
  }
}

async function ensureOnlineProfile(profile: Profile): Promise<Profile> {
  if (!supabase) throw new Error("Add your Supabase project URL and publishable key to .env.local, then restart the app.");
  let { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    const { data, error } = await supabase.auth.signInAnonymously();
    if (error) throw new Error("Enable Anonymous sign-ins in Supabase Auth: " + error.message);
    session = data.session;
  }
  if (!session?.user) throw new Error("Supabase could not create a guest player session.");
  const cleanedName = profile.name.trim();
  const identity = {
    ...profile,
    id: session.user.id,
    name: cleanedName.length >= 2 ? cleanedName.slice(0, 18) : generateRandomProfile({ existingId: session.user.id, excludeAvatar: profile.avatar }).name,
  };
  const { error } = await supabase.from("player_profiles").upsert({
    id: identity.id,
    username: identity.name,
    avatar: identity.avatar,
  }, { onConflict: "id" });
  if (error) throw new Error("Could not save your player profile: " + error.message);
  return identity;
}

async function onlineRequest<T>(path: string, body?: unknown): Promise<T> {
  if (!supabase) throw new Error("Add your Supabase project URL and publishable key to .env.local, then restart the app.");
  const { data: { session }, error } = await supabase.auth.getSession();
  if (error || !session) throw new Error("Your guest session expired. Reload the page and try again.");
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    headers: { Authorization: "Bearer " + session.access_token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "The online game request failed.");
  return result as T;
}

type DisplayNameResult = {
  mode: "unlocked" | "profile";
  adminAccess?: boolean;
  updatedName?: string;
  sessionId?: string;
  version?: number;
  turnStartedAt?: string;
  state?: GameState;
};

async function submitDisplayNameInput(input: string, sessionId: string | null): Promise<DisplayNameResult> {
  if (supabase && sessionId) {
    return onlineRequest<DisplayNameResult>("/api/game/display-name", { sessionId, input });
  }
  const response = await fetch("/api/game/display-name", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ input }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Could not update display name.");
  return result as DisplayNameResult;
}

async function fetchRoomPlayers(roomId: string, hostId: string): Promise<RoomPlayer[]> {
  if (!supabase) return [];
  const { data: seats, error: seatError } = await supabase.from("room_players")
    .select("player_id, ready, connected, joined_at").eq("room_id", roomId).order("joined_at", { ascending: true });
  if (seatError) throw seatError;
  const ids = (seats || []).map((seat) => seat.player_id);
  if (!ids.length) return [];
  const { data: profiles, error: profileError } = await supabase.from("player_profiles")
    .select("id, username, avatar").in("id", ids);
  if (profileError) throw profileError;
  return (seats || []).flatMap((seat) => {
    const player = (profiles || []).find((item) => item.id === seat.player_id);
    return player ? [{
      id: player.id,
      name: player.username,
      avatar: player.avatar,
      ready: seat.ready,
      connected: seat.connected,
      host: player.id === hostId,
    }] : [];
  });
}

const avatars = [...PLAYER_AVATARS];
const migratedAvatars: Record<string, string> = LEGACY_MOJIBAKE_AVATARS;
const colors: { key: Exclude<Color, "wild">; label: string }[] = [
  { key: "red", label: "Red" }, { key: "blue", label: "Blue" }, { key: "green", label: "Green" }, { key: "yellow", label: "Yellow" },
];
const TURN_TIMEOUT_MS = 12000;

function normalizeAvatar(avatar: unknown): string {
  return normalizePlayerAvatar(avatar, avatars[0]);
}

function initialProfile(): Profile {
  if (typeof window === "undefined") {
    return { id: "guest", name: "Player One", avatar: avatars[0], customSaved: false };
  }
  return resolveStoredProfile(localStorage.getItem("uno-arena-profile"));
}

function cardGlyph(card: Card): string | number {
  if (card.kind === "number") return card.value ?? "";
  return { skip: "\u2298", skipAll: "\u27f3", reverse: "\u21c4", draw2: "+2", draw4: "+4", draw6: "+6", draw10: "+10", drawAll: "ALL", drawPile: "PICK", wild: "W", wild4: "+4" }[card.kind];
}

const COLOR_HEX: Record<Exclude<Color, "wild">, { light: string; main: string; dark: string }> = {
  red: { light: "#ff4e5d", main: "#e4172d", dark: "#9e091b" },
  blue: { light: "#53a7ff", main: "#1770d8", dark: "#0a4396" },
  green: { light: "#4ae073", main: "#16a046", dark: "#08662e" },
  yellow: { light: "#ffed69", main: "#ffc617", dark: "#d68a00" },
};

function WildMarkSvg({ className = "" }: { className?: string }) {
  const uid = useId().replace(/:/g, "");
  return (
    <svg className={`card-wild-svg ${className}`} viewBox="0 0 100 100" aria-hidden="true">
      <defs>
        <linearGradient id={`w-r-${uid}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ff4958" />
          <stop offset="100%" stopColor="#cf0e24" />
        </linearGradient>
        <linearGradient id={`w-b-${uid}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#4da3ff" />
          <stop offset="100%" stopColor="#105bc2" />
        </linearGradient>
        <linearGradient id={`w-y-${uid}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ffec63" />
          <stop offset="100%" stopColor="#eda700" />
        </linearGradient>
        <linearGradient id={`w-g-${uid}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#43dc6f" />
          <stop offset="100%" stopColor="#0f8d3c" />
        </linearGradient>
      </defs>
      <circle cx="50" cy="50" r="44" fill="#ffffff" />
      <path d="M50 50 L50 9 A41 41 0 0 0 9 50 Z" fill={`url(#w-r-${uid})`} />
      <path d="M50 50 L91 50 A41 41 0 0 0 50 9 Z" fill={`url(#w-b-${uid})`} />
      <path d="M50 50 L9 50 A41 41 0 0 0 50 91 Z" fill={`url(#w-y-${uid})`} />
      <path d="M50 50 L50 91 A41 41 0 0 0 91 50 Z" fill={`url(#w-g-${uid})`} />
      <line x1="50" y1="8" x2="50" y2="92" stroke="#ffffff" strokeWidth="3.5" />
      <line x1="8" y1="50" x2="92" y2="50" stroke="#ffffff" strokeWidth="3.5" />
      <path d="M22 28 A34 34 0 0 1 68 18" fill="none" stroke="rgba(255,255,255,0.42)" strokeWidth="4.5" strokeLinecap="round" />
      <circle cx="50" cy="50" r="42" fill="none" stroke="#ffffff" strokeWidth="4.5" />
    </svg>
  );
}

function WildPowerCardSvg({ kind }: { kind: "wild4" | "draw6" | "draw10" }) {
  const uid = useId().replace(/:/g, "");
  const isSix = kind === "draw6";
  const isTen = kind === "draw10";
  const label = isTen ? "+10" : isSix ? "+6" : "+4";

  const miniCards = isTen
    ? [
        { x: 16, y: 31, rot: -26, fill: "#8f132a", accent: "#ff9b42" },
        { x: 56, y: 27, rot: 25, fill: "#133d8f", accent: "#60c5ff" },
        { x: 20, y: 38, rot: -17, fill: "#e8192e", accent: "#ff727c" },
        { x: 32, y: 24, rot: -6, fill: "#1873d8", accent: "#6fb6ff" },
        { x: 46, y: 22, rot: 7, fill: "#ffca18", accent: "#fff18b" },
        { x: 56, y: 34, rot: 18, fill: "#19a54a", accent: "#6ef097" },
      ]
    : isSix
      ? [
          { x: 16, y: 36, rot: -23, fill: "#7a1496", accent: "#df78ff" },
          { x: 56, y: 32, rot: 22, fill: "#0e5c82", accent: "#56dcff" },
          { x: 22, y: 40, rot: -14, fill: "#e8192e", accent: "#ff737d" },
          { x: 34, y: 25, rot: -4, fill: "#1873d8", accent: "#71b8ff" },
          { x: 48, y: 25, rot: 8, fill: "#ffca18", accent: "#fff28e" },
          { x: 54, y: 41, rot: 17, fill: "#19a54a", accent: "#70f099" },
        ]
      : [
          { x: 22, y: 42, rot: -15, fill: "#e8192e", accent: "#ff7580" },
          { x: 35, y: 27, rot: -3, fill: "#1873d8", accent: "#70b8ff" },
          { x: 48, y: 29, rot: 9, fill: "#ffca18", accent: "#fff08a" },
          { x: 55, y: 43, rot: 18, fill: "#19a54a", accent: "#6ff098" },
        ];

  return (
    <svg className={`card-wild-power-svg ${kind}`} viewBox="0 0 100 140" aria-hidden="true">
      <defs>
        <radialGradient id={`aura-${uid}`} cx="50%" cy="48%" r="50%">
          <stop offset="0%" stopColor={isTen ? "#ffbe2e" : isSix ? "#c64dff" : "#ffffff"} stopOpacity={isTen ? "0.48" : isSix ? "0.42" : "0.24"} />
          <stop offset="65%" stopColor={isTen ? "#ff3849" : isSix ? "#2fd8ff" : "#3a88ff"} stopOpacity="0.16" />
          <stop offset="100%" stopColor="#090b10" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`ring-${uid}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ff4655" />
          <stop offset="34%" stopColor="#ffcf29" />
          <stop offset="68%" stopColor="#2de069" />
          <stop offset="100%" stopColor="#3c9cff" />
        </linearGradient>
        <linearGradient id={`txt-${uid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="72%" stopColor={isTen ? "#ffe782" : isSix ? "#d8f6ff" : "#f4f7ff"} />
          <stop offset="100%" stopColor={isTen ? "#ffa81b" : isSix ? "#7be3ff" : "#dce5f8"} />
        </linearGradient>
      </defs>

      <ellipse cx="50" cy="64" rx="43" ry="52" fill={`url(#aura-${uid})`} />

      {isTen && (
        <g opacity="0.52" stroke="#ffd859" strokeWidth="1.8" strokeLinecap="round">
          <line x1="50" y1="10" x2="50" y2="22" />
          <line x1="20" y1="24" x2="28" y2="33" />
          <line x1="80" y1="24" x2="72" y2="33" />
          <line x1="12" y1="54" x2="22" y2="56" />
          <line x1="88" y1="54" x2="78" y2="56" />
          <circle cx="22" cy="18" r="2.2" fill="#ffe66d" stroke="none" />
          <circle cx="80" cy="19" r="2" fill="#ff5b69" stroke="none" />
          <circle cx="84" cy="86" r="2" fill="#4ce278" stroke="none" />
        </g>
      )}

      {isSix && (
        <g opacity="0.72">
          <ellipse cx="50" cy="59" rx="37" ry="44" fill="none" stroke={`url(#ring-${uid})`} strokeWidth="2.4" strokeDasharray="7 5" transform="rotate(-16 50 59)" />
          <circle cx="20" cy="24" r="2.1" fill="#70f0ff" />
          <circle cx="82" cy="29" r="2" fill="#ff73da" />
        </g>
      )}

      {(isSix || isTen) && (
        <ellipse cx="50" cy="59" rx="34" ry="40" fill="rgba(7, 9, 14, 0.42)" stroke={`url(#ring-${uid})`} strokeWidth={isTen ? "3" : "2"} opacity="0.88" transform="rotate(-18 50 59)" />
      )}

      {miniCards.map((item, idx) => (
        <g key={idx} transform={`translate(${item.x} ${item.y}) rotate(${item.rot} 13 19)`}>
          <rect x="2" y="3" width="26" height="38" rx="4.5" fill="rgba(0,0,0,0.45)" />
          <rect x="0" y="0" width="26" height="38" rx="4.5" fill={item.fill} stroke="#ffffff" strokeWidth="2.4" />
          <ellipse cx="13" cy="19" rx="8.5" ry="13.5" fill="none" stroke={item.accent} strokeWidth="1.4" opacity="0.9" transform="rotate(-18 13 19)" />
          <rect x="4" y="4" width="18" height="7" rx="3" fill="rgba(255,255,255,0.2)" />
        </g>
      ))}

      <g transform="translate(50 109)">
        <text
          x="1.5"
          y="3"
          textAnchor="middle"
          fill="#05060a"
          stroke="#05060a"
          strokeWidth="8.5"
          paintOrder="stroke"
          fontFamily="Arial Black, Impact, Arial, sans-serif"
          fontSize={isTen ? "34" : isSix ? "37" : "35"}
          fontWeight="900"
          letterSpacing={isTen ? "-2.6" : "-1.8"}
        >
          {label}
        </text>
        <text
          x="0"
          y="0"
          textAnchor="middle"
          fill={`url(#txt-${uid})`}
          stroke="#0c0f16"
          strokeWidth="6.2"
          paintOrder="stroke"
          fontFamily="Arial Black, Impact, Arial, sans-serif"
          fontSize={isTen ? "34" : isSix ? "37" : "35"}
          fontWeight="900"
          letterSpacing={isTen ? "-2.6" : "-1.8"}
        >
          {label}
        </text>
        {isSix && <line x1="-2" y1="6.5" x2="17" y2="6.5" stroke="#0c0f16" strokeWidth="4.6" strokeLinecap="round" />}
        {isSix && <line x1="-2" y1="6.5" x2="17" y2="6.5" stroke="#d8f6ff" strokeWidth="2.2" strokeLinecap="round" />}
      </g>
    </svg>
  );
}

function SkipAllCenterSvg() {
  return (
    <svg className="card-action-svg card-skip-all-svg" viewBox="0 0 100 100" aria-hidden="true">
      <path
        d="M74.5 72.1 A33 33 0 1 1 82.9 47.1 L89.8 45.8 L76.2 58.5 L65.0 49.2 L71.9 48.1 A22 22 0 1 0 66.3 64.7 Z"
        fill="#ffffff"
        stroke="#13171f"
        strokeWidth="3.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SkipAllCornerSvg() {
  return (
    <svg className="corner-icon-svg" viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M18.2 17.6 A8.4 8.4 0 1 1 20.4 11.3 L22.4 10.9 L18.9 14.3 L15.7 11.7 L17.4 11.5 A5.2 5.2 0 1 0 16.0 15.6 Z"
        fill="#ffffff"
        stroke="#13171f"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function AllDropCenterSvg() {
  const fan = [
    { x: 43, y: 26, rot: -15 },
    { x: 52, y: 23, rot: -3 },
    { x: 61, y: 24, rot: 9 },
    { x: 70, y: 28, rot: 21 },
  ];
  return (
    <svg className="card-all-drop-svg" viewBox="0 0 100 136" aria-hidden="true">
      {fan.map((item, idx) => (
        <g key={idx} transform={`translate(${item.x} ${item.y}) rotate(${item.rot} 9 14)`}>
          <rect x="1.2" y="1.8" width="18" height="27" rx="3" fill="rgba(0,0,0,0.28)" />
          <rect x="0" y="0" width="18" height="27" rx="3" fill="#ffffff" stroke="#13171f" strokeWidth="2.3" />
        </g>
      ))}
      <path
        d="M66 56 C64 67, 56 74, 46 77 L48 82 L37 78 L44 68 L45 73 C53 70, 59 64, 61 55 Z"
        fill="#13171f"
        stroke="rgba(255,255,255,0.72)"
        strokeWidth="1.3"
        strokeLinejoin="round"
        paintOrder="stroke"
      />
      <g transform="translate(15 71) rotate(-14 15 19)">
        <rect x="-1.5" y="7.5" width="29" height="36" rx="3.5" fill="#cfd6e2" stroke="#13171f" strokeWidth="2" />
        <rect x="-0.5" y="5" width="29" height="36" rx="3.5" fill="#dfe5ef" stroke="#13171f" strokeWidth="2" />
        <rect x="0.8" y="2.5" width="29" height="36" rx="3.5" fill="#eff3f8" stroke="#13171f" strokeWidth="2" />
        <rect x="2" y="0" width="29" height="36" rx="3.5" fill="#ffffff" stroke="#13171f" strokeWidth="2.4" />
      </g>
    </svg>
  );
}

function AllDropCornerSvg() {
  return (
    <svg className="corner-icon-svg" viewBox="0 0 28 24" aria-hidden="true">
      <g transform="translate(3 7) rotate(-14 4 7)">
        <rect width="8" height="12" rx="1.6" fill="#ffffff" stroke="#13171f" strokeWidth="1.4" />
      </g>
      <g transform="translate(7.5 6) rotate(-2 4 7)">
        <rect width="8" height="12" rx="1.6" fill="#ffffff" stroke="#13171f" strokeWidth="1.4" />
      </g>
      <g transform="translate(12 6.5) rotate(11 4 7)">
        <rect width="8" height="12" rx="1.6" fill="#ffffff" stroke="#13171f" strokeWidth="1.4" />
      </g>
      <path
        d="M11 3.6 C18 2.2, 23 6.2, 23.6 12.2 L26 11.4 L22.6 16 L19.4 12 L21.4 12.2 C20.8 7.5, 16.8 4.4, 11 5.2 Z"
        fill="#13171f"
        stroke="rgba(255,255,255,0.75)"
        strokeWidth="0.9"
        strokeLinejoin="round"
        paintOrder="stroke"
      />
    </svg>
  );
}

function WildSpecialArtSvg({ kind }: { kind: "drawPile" }) {
  const uid = useId().replace(/:/g, "");
  return (
    <svg className="card-wild-power-svg" viewBox="0 0 100 140" aria-hidden="true">
      <defs>
        <linearGradient id={`sp-ring-${uid}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ff4655" />
          <stop offset="33%" stopColor="#ffd12f" />
          <stop offset="66%" stopColor="#2cd463" />
          <stop offset="100%" stopColor="#3594ff" />
        </linearGradient>
      </defs>
      <circle cx="50" cy="60" r="34" fill="rgba(8,10,16,0.75)" stroke={`url(#sp-ring-${uid})`} strokeWidth="5.5" />
      {kind === "drawPile" && (
        <g>
          <rect x="34" y="40" width="22" height="32" rx="4" fill="#1873d8" stroke="#fff" strokeWidth="2.2" transform="rotate(-12 45 56)" />
          <rect x="44" y="44" width="22" height="32" rx="4" fill="#19a54a" stroke="#fff" strokeWidth="2.2" transform="rotate(10 55 60)" />
          <text x="50" y="106" textAnchor="middle" fill="#ffffff" stroke="#0c0f16" strokeWidth="5.5" paintOrder="stroke" fontFamily="Arial Black, Arial, sans-serif" fontSize="20" fontWeight="900">PICK</text>
        </g>
      )}
    </svg>
  );
}

function ColoredDrawArtSvg({ color, kind }: { color: Exclude<Color, "wild">; kind: "draw2" | "draw4" }) {
  const palette = COLOR_HEX[color];
  const cards = kind === "draw4"
    ? [
        { x: 21, y: 40, rot: -14 },
        { x: 33, y: 27, rot: -4 },
        { x: 46, y: 29, rot: 7 },
        { x: 54, y: 41, rot: 16 },
      ]
    : [
        { x: 29, y: 38, rot: -11 },
        { x: 47, y: 28, rot: 11 },
      ];
  const numText = kind === "draw4" ? "+4" : "+2";
  const textFill = color === "yellow" ? "#1f1b15" : "#ffffff";
  const textStroke = color === "yellow" ? "#fff7cf" : "#0b0d13";

  return (
    <svg className="card-colored-draw-svg" viewBox="0 0 100 136" aria-hidden="true">
      {cards.map((item, idx) => (
        <g key={idx} transform={`translate(${item.x} ${item.y}) rotate(${item.rot} 14 21)`}>
          <rect x="2" y="3" width="28" height="41" rx="5" fill="rgba(0,0,0,0.34)" />
          <rect x="0" y="0" width="28" height="41" rx="5" fill={idx % 2 === 0 ? palette.main : palette.light} stroke="#ffffff" strokeWidth="2.8" />
          <ellipse cx="14" cy="20.5" rx="9" ry="14" fill="none" stroke="rgba(255,255,255,0.68)" strokeWidth="1.5" transform="rotate(-18 14 20.5)" />
        </g>
      ))}
      <text
        x="50"
        y="107"
        textAnchor="middle"
        fill={textFill}
        stroke={textStroke}
        strokeWidth="6.5"
        paintOrder="stroke"
        fontFamily="Arial Black, Impact, Arial, sans-serif"
        fontSize="31"
        fontWeight="900"
        letterSpacing="-1.6"
      >
        {numText}
      </text>
    </svg>
  );
}

function CardCenterArt({ card }: { card: Card }) {
  if (card.kind === "skipAll") {
    return <SkipAllCenterSvg />;
  }
  if (card.kind === "drawAll") {
    return <AllDropCenterSvg />;
  }
  if (card.color === "wild") {
    if (card.kind === "wild4" || card.kind === "draw6" || card.kind === "draw10") {
      return <WildPowerCardSvg kind={card.kind} />;
    }
    if (card.kind === "drawPile") {
      return <WildSpecialArtSvg kind={card.kind} />;
    }
    return (
      <span className="wild-oval-wrap">
        <WildMarkSvg />
      </span>
    );
  }
  if (card.kind === "skip") {
    return (
      <svg className="card-action-svg" viewBox="0 0 80 80" aria-hidden="true">
        <circle cx="40" cy="40" r="24" fill="none" stroke="currentColor" strokeWidth="8.5" />
        <line x1="23" y1="57" x2="57" y2="23" stroke="currentColor" strokeWidth="8.5" strokeLinecap="round" />
      </svg>
    );
  }
  if (card.kind === "reverse") {
    return (
      <svg className="card-action-svg reverse-svg" viewBox="0 0 90 90" aria-hidden="true">
        <path d="M22 40 C22 25 36 19 52 24 L52 14 L70 29 L50 40 L52 32 C39 29 31 33 31 41 Z" fill="currentColor" />
        <path d="M68 50 C68 65 54 71 38 66 L38 76 L20 61 L40 50 L38 58 C51 61 59 57 59 49 Z" fill="currentColor" />
      </svg>
    );
  }
  if (card.kind === "draw2" || card.kind === "draw4") {
    return <ColoredDrawArtSvg color={card.color} kind={card.kind} />;
  }
  const underline = card.kind === "number" && (card.value === 6 || card.value === 9);
  return <span className={`card-symbol ${underline ? "underlined" : ""}`}>{cardGlyph(card)}</span>;
}

function CardCornerBadge({ card, bottom = false }: { card: Card; bottom?: boolean }) {
  if (card.kind === "wild") {
    return (
      <span className={`card-corner corner-wild ${bottom ? "bottom" : ""}`}>
        <WildMarkSvg className="corner-wild-svg" />
      </span>
    );
  }
  if (card.kind === "skipAll") {
    return (
      <span className={`card-corner corner-icon ${bottom ? "bottom" : ""}`}>
        <SkipAllCornerSvg />
      </span>
    );
  }
  if (card.kind === "drawAll") {
    return (
      <span className={`card-corner corner-icon corner-all-drop ${bottom ? "bottom" : ""}`}>
        <AllDropCornerSvg />
      </span>
    );
  }
  const isDoubleDigit = card.kind === "draw10";
  return (
    <span className={`card-corner ${isDoubleDigit ? "corner-wide" : ""} ${bottom ? "bottom" : ""}`}>
      {cardGlyph(card)}
    </span>
  );
}

function CardView({ card, playable, onClick, small = false }: { card: Card; playable?: boolean; onClick?: () => void; small?: boolean }) {
  if (card.id.startsWith("hidden-")) {
    return (
      <motion.div className={`uno-card pending-hidden-card pending-neutral-card ${small ? "small" : ""}`} aria-hidden="true">
        <span className="pending-neutral-sheen" />
      </motion.div>
    );
  }
  const wild = card.color === "wild";
  const drawCard = ["draw2", "draw4", "wild4", "draw6", "draw10"].includes(card.kind);
  const wildDrawCard = wild && drawCard;
  const className = `uno-card ${card.color} kind-${card.kind} ${wildDrawCard ? "draw-card wild-draw-card" : drawCard ? "colored-draw-card" : ""} ${playable ? "playable" : ""} ${small ? "small" : ""}`;
  const content = (
    <>
      <CardCornerBadge card={card} />
      <CardCenterArt card={card} />
      <CardCornerBadge card={card} bottom />
    </>
  );
  if (!onClick) {
    return (
      <motion.div className={className} aria-hidden="true">
        {content}
      </motion.div>
    );
  }
  return (
    <motion.button
      type="button"
      whileHover={{ y: -16, scale: 1.04 }}
      whileTap={{ scale: 0.96 }}
      onClick={onClick}
      className={className}
      aria-label={`${displayCard(card)} ${card.color} card${playable ? ", playable now" : ""}`}
    >
      {content}
    </motion.button>
  );
}

function UnoCardBackArt() {
  return (
    <svg className="uno-back-art" viewBox="0 0 100 150" aria-hidden="true">
      <rect width="100" height="150" fill="#090b10" />
      <ellipse cx="50" cy="75" rx="36" ry="62" fill="none" stroke="rgba(255,255,255,0.22)" strokeWidth="1.6" />
      <g transform="rotate(-17 50 75)">
        <ellipse cx="50" cy="75" rx="39" ry="22" fill="#e91b2d" stroke="#ffd832" strokeWidth="4.2" />
        <ellipse cx="50" cy="75" rx="34.5" ry="18" fill="none" stroke="#fff3a8" strokeWidth="1" opacity=".8" />
        <text
          x="50"
          y="84"
          textAnchor="middle"
          fill="#ffe42d"
          stroke="#920f1b"
          strokeWidth="2.2"
          paintOrder="stroke"
          fontFamily="Arial Black, Impact, Arial, sans-serif"
          fontSize="24"
          fontWeight="900"
          fontStyle="italic"
          letterSpacing="-1.6"
        >
          UNO
        </text>
      </g>
    </svg>
  );
}

function CardBack({ className = "", style, onClick }: { className?: string; style?: CSSProperties; onClick?: () => void }) {
  return (
    <div
      className={`uno-card-back ${onClick ? "admin-card-trigger" : ""} ${className}`}
      style={style}
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      } : undefined}
      aria-hidden={!onClick}
      aria-label={onClick ? "Toggle opponent cards" : undefined}
    >
      <UnoCardBackArt />
    </div>
  );
}

type FanCardStyle = CSSProperties & {
  "--fan-x"?: string;
  "--fan-x-mobile"?: string;
  "--fan-y"?: string;
  "--fan-y-mobile"?: string;
  "--fan-angle"?: string;
  "--fan-angle-mobile"?: string;
  "--fan-ry"?: string;
  "--fan-scale"?: string;
  "--fan-scale-mobile"?: string;
  zIndex?: number;
};

function opponentCardTransform(index: number, count: number, seat: number): FanCardStyle {
  const pos = count <= 1 ? 0 : index / (count - 1) - 0.5;
  if (seat === 1) {
    const spread = Math.min(185, Math.max(0, (count - 1) * 30));
    const mobileSpread = Math.min(110, Math.max(0, (count - 1) * 18));
    const angleSpan = Math.min(22, Math.max(8, (count - 1) * 3.4));
    const arch = Math.pow(Math.abs(pos) * 2, 1.8) * 10;
    const mobileArch = Math.pow(Math.abs(pos) * 2, 1.8) * 5;
    return {
      "--fan-x": `${pos * spread}px`,
      "--fan-x-mobile": `${pos * mobileSpread}px`,
      "--fan-y": `${arch}px`,
      "--fan-y-mobile": `${mobileArch}px`,
      "--fan-angle": `${pos * angleSpan}deg`,
      "--fan-angle-mobile": `${pos * angleSpan * 0.85}deg`,
      zIndex: index + 1,
    };
  }
  const spread = Math.min(276, Math.max(0, (count - 1) * 42));
  const mobileSpread = Math.min(126, Math.max(0, (count - 1) * 20));
  const arch = Math.pow(Math.abs(pos) * 2, 1.8) * 15;
  const mobileArch = Math.pow(Math.abs(pos) * 2, 1.8) * 7;
  const angleSpan = Math.min(24, Math.max(6, (count - 1) * 3.8));
  return {
    "--fan-x": `${(pos * spread).toFixed(1)}px`,
    "--fan-x-mobile": `${(pos * mobileSpread).toFixed(1)}px`,
    "--fan-y": `${arch.toFixed(1)}px`,
    "--fan-y-mobile": `${mobileArch.toFixed(1)}px`,
    "--fan-angle": `${(pos * angleSpan).toFixed(1)}deg`,
    "--fan-angle-mobile": `${(pos * angleSpan * 0.8).toFixed(1)}deg`,
    zIndex: index + 1,
  };
}

type SeatedOpponent = { player: UnoPlayer; seat: 1 | 2 | 3 };

function getOpponentSeats(players: UnoPlayer[], profileId: string): SeatedOpponent[] {
  const playerCount = players.length;
  const localIndex = players.findIndex((player) => player.id === profileId);
  if (localIndex < 0) return [];
  if (playerCount < 2 || playerCount > 4) return [];

  // Clockwise from the local seat: left (2), opposite (1), then right (3).
  return players.flatMap((player, index) => {
    const offset = (index - localIndex + playerCount) % playerCount;
    if (offset === 0) return [];

    let seat: 1 | 2 | 3;
    if (playerCount === 2) seat = 1;
    else if (playerCount === 3) seat = offset === 1 ? 2 : 3;
    else if (offset === 1) seat = 2;
    else if (offset === 2) seat = 1;
    else seat = 3;

    return [{ player, seat }];
  });
}

function Brand({ compact = false }: { compact?: boolean }) {
  return <div className={`brand ${compact ? "compact" : ""}`}><span className="brand-mark"><span>U</span><span>N</span><span>O</span></span><span className="brand-name">UNO <em>ARENA</em></span></div>;
}

function TurnTimerFrame({ turnKey, durationSec }: { turnKey: string; durationSec: number }) {
  return (
    <div className="turn-timer-wrap" aria-hidden="true">
      <svg key={turnKey} className="turn-timer-svg" viewBox="0 0 100 100">
        <defs>
          <linearGradient id="turn-gold-grad" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#fff799" />
            <stop offset="50%" stopColor="#ffdd33" />
            <stop offset="100%" stopColor="#ff9f1c" />
          </linearGradient>
        </defs>
        <rect className="turn-timer-track" x="4" y="4" width="92" height="92" rx="22" pathLength={100} />
        <rect
          className="turn-timer-progress"
          x="4"
          y="4"
          width="92"
          height="92"
          rx="22"
          pathLength={100}
          style={{ animationDuration: `${durationSec}s` }}
        />
      </svg>
      <span className="turn-sparkle s1" />
      <span className="turn-sparkle s2" />
    </div>
  );
}

function PlayerPill({
  profile,
  active = false,
  turnKey = "",
  turnDurationSec = TURN_TIMEOUT_MS / 1000,
  count,
  saidUno = false,
  host = false,
  connected = true,
  eliminated = false,
  placement,
  peekActive = false,
  topReaction = null,
  pickerOpen = false,
  hintTitle,
  onClick,
  className = "",
}: {
  profile: Profile;
  active?: boolean;
  turnKey?: string;
  turnDurationSec?: number;
  count?: number;
  saidUno?: boolean;
  host?: boolean;
  connected?: boolean;
  eliminated?: boolean;
  placement?: number;
  peekActive?: boolean;
  topReaction?: TableReactionBroadcast | null;
  pickerOpen?: boolean;
  hintTitle?: string;
  onClick?: () => void;
  className?: string;
}) {
  const topSticker = topReaction?.kind === "sticker" ? findTableSticker(topReaction.stickerId) : undefined;
  return (
    <div
      className={`game-player-pill ${active && !eliminated ? "active" : ""} ${eliminated ? "eliminated" : ""} ${onClick ? "peek-clickable profile-clickable" : ""} ${peekActive ? "peek-active" : ""} ${pickerOpen ? "picker-open" : ""} ${topReaction ? "has-top-reaction" : ""} ${className}`}
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      aria-expanded={onClick && pickerOpen ? true : undefined}
      aria-label={onClick ? (hintTitle ?? `Send emoji or text to ${profile.name}`) : undefined}
      onKeyDown={onClick ? (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      } : undefined}
      title={
        hintTitle ??
        (eliminated
          ? `${profile.name} (Out · #${placement ?? "Last"})`
          : count !== undefined
            ? `${profile.name} (${count} cards)`
            : profile.name)
      }
    >
      <div className="game-avatar-shell">
        <AnimatePresence>
          {topReaction && (
            <motion.div
              key={topReaction.reactionId}
              className={`profile-top-reaction kind-${topReaction.kind}`}
              initial={{ opacity: 0, scale: 0.55, x: "-50%", y: 10 }}
              animate={{ opacity: 1, scale: [0.55, 1.12, 1], x: "-50%", y: 0 }}
              exit={{ opacity: 0, scale: 0.72, x: "-50%", y: -12 }}
              transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
              role="status"
              aria-label={`${topReaction.actorName} sent ${topReaction.content} to ${profile.name}`}
            >
              <span className="profile-top-reaction-from" title={`From ${topReaction.actorName}`}>
                {topReaction.actorAvatar}
              </span>
              {topReaction.kind === "emoji" ? (
                <span className="profile-top-reaction-emoji">{topReaction.content}</span>
              ) : topReaction.kind === "sticker" ? (
                <span className={`profile-top-reaction-sticker tone-${topSticker?.tone ?? "gold"}`}>
                  <b>{topSticker?.badge ?? "\u2728"}</b>
                  <span>{topReaction.content}</span>
                </span>
              ) : (
                <span className="profile-top-reaction-text">{topReaction.content}</span>
              )}
            </motion.div>
          )}
        </AnimatePresence>
        {active && !eliminated && <TurnTimerFrame turnKey={turnKey} durationSec={turnDurationSec} />}
        <div className="game-avatar">{profile.avatar}</div>
        {saidUno && !eliminated && <span className="uno-shout-badge">UNO!</span>}
        {eliminated && <span className="uno-out-badge">{placement ? `#${placement} LAST` : "OUT"}</span>}
        {!connected && <span className="offline-dot" />}
      </div>
      <div className="game-player-copy">
        <strong>{profile.name}</strong>
        {host && <Crown size={12} className="gold" />}
      </div>
    </div>
  );
}

function buildTaperedArcArrow(
  cx: number,
  cy: number,
  radius: number,
  startDeg: number,
  sweepDeg: number,
  headLenDeg: number,
  clockwise: boolean,
) {
  const dir = clockwise ? 1 : -1;
  const steps = 32;
  const outerPts: string[] = [];
  const innerPts: string[] = [];

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const rad = ((startDeg + dir * sweepDeg * t) * Math.PI) / 180;
    const halfW = 0.6 + 8.8 * Math.pow(t, 1.35);
    const ox = cx + (radius + halfW) * Math.cos(rad);
    const oy = cy + (radius + halfW) * Math.sin(rad);
    const ix = cx + (radius - halfW) * Math.cos(rad);
    const iy = cy + (radius - halfW) * Math.sin(rad);
    outerPts.push(`${i === 0 ? "M" : "L"}${ox.toFixed(2)} ${oy.toFixed(2)}`);
    innerPts.unshift(`L${ix.toFixed(2)} ${iy.toFixed(2)}`);
  }

  const startRad = (startDeg * Math.PI) / 180;
  const barbRad = ((startDeg + dir * (sweepDeg - 3.5)) * Math.PI) / 180;
  const tipRad = ((startDeg + dir * (sweepDeg + headLenDeg)) * Math.PI) / 180;
  const outerBarbX = cx + (radius + 21) * Math.cos(barbRad);
  const outerBarbY = cy + (radius + 21) * Math.sin(barbRad);
  const tipX = cx + radius * Math.cos(tipRad);
  const tipY = cy + radius * Math.sin(tipRad);
  const innerBarbX = cx + (radius - 21) * Math.cos(barbRad);
  const innerBarbY = cy + (radius - 21) * Math.sin(barbRad);

  return {
    d: [
      ...outerPts,
      `L${outerBarbX.toFixed(2)} ${outerBarbY.toFixed(2)}`,
      `L${tipX.toFixed(2)} ${tipY.toFixed(2)}`,
      `L${innerBarbX.toFixed(2)} ${innerBarbY.toFixed(2)}`,
      ...innerPts,
      "Z",
    ].join(" "),
    x1: cx + radius * Math.cos(startRad),
    y1: cy + radius * Math.sin(startRad),
    x2: tipX,
    y2: tipY,
  };
}

function DirectionOrbit({ direction, color }: { direction: GameState["direction"]; color: Color }) {
  const rotation = useMotionValue(0);
  const targetDirection = useMotionValue<number>(direction);
  const smoothDirection = useSpring(targetDirection, { stiffness: 120, damping: 24, mass: 0.55 });
  const [reversePulse, setReversePulse] = useState(false);
  const prevDirectionRef = useRef(direction);

  useEffect(() => {
    targetDirection.set(direction);
    if (prevDirectionRef.current !== direction) {
      prevDirectionRef.current = direction;
      setReversePulse(true);
      const timer = window.setTimeout(() => setReversePulse(false), 680);
      return () => window.clearTimeout(timer);
    }
  }, [direction, targetDirection]);

  const updateRotation = useCallback((_time: number, delta: number) => {
    const frameDelta = Math.min(delta, 50);
    rotation.set((rotation.get() + smoothDirection.get() * frameDelta * 360 / 13500 + 360) % 360);
  }, [rotation, smoothDirection]);

  useAnimationFrame(updateRotation);

  const cwArrows = useMemo(() => [
    buildTaperedArcArrow(150, 150, 126, -78, 108, 22, true),
    buildTaperedArcArrow(150, 150, 126, 102, 108, 22, true),
  ], []);

  const ccwArrows = useMemo(() => [
    buildTaperedArcArrow(150, 150, 126, 258, 108, 22, false),
    buildTaperedArcArrow(150, 150, 126, 78, 108, 22, false),
  ], []);

  const isClockwise = direction === 1;
  const activeArrows = isClockwise ? cwArrows : ccwArrows;

  return (
    <div className={`direction-orbit-position ${reversePulse ? "reversing" : ""}`}>
      <motion.svg
        className={`direction-orbit color-${color} ${isClockwise ? "clockwise" : "counterclockwise"}`}
        style={{ rotate: rotation }}
        viewBox="0 0 300 300"
        role="img"
        aria-label={`${isClockwise ? "Clockwise" : "Counterclockwise"} direction of play`}
      >
        <defs>
          <linearGradient id="dir-grad-1" x1={activeArrows[0].x1} y1={activeArrows[0].y1} x2={activeArrows[0].x2} y2={activeArrows[0].y2} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--orbit-tail)" stopOpacity="0.24" />
            <stop offset="45%" stopColor="var(--orbit-mid)" stopOpacity="0.92" />
            <stop offset="100%" stopColor="var(--orbit-head)" stopOpacity="1" />
          </linearGradient>
          <linearGradient id="dir-grad-2" x1={activeArrows[1].x1} y1={activeArrows[1].y1} x2={activeArrows[1].x2} y2={activeArrows[1].y2} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--orbit-tail)" stopOpacity="0.24" />
            <stop offset="45%" stopColor="var(--orbit-mid)" stopOpacity="0.92" />
            <stop offset="100%" stopColor="var(--orbit-head)" stopOpacity="1" />
          </linearGradient>
        </defs>
        <g className="direction-arrows-active">
          <path className="direction-tapered-arrow" d={activeArrows[0].d} fill="url(#dir-grad-1)" />
          <path className="direction-tapered-arrow" d={activeArrows[1].d} fill="url(#dir-grad-2)" />
        </g>
        <g className="direction-sparkles">
          <path className="orbit-star star-1" d="M266 102 L268 108 L274 110 L268 112 L266 118 L264 112 L258 110 L264 108 Z" />
          <path className="orbit-star star-2" d="M248 202 L250 207 L255 209 L250 211 L248 216 L246 211 L241 209 L246 207 Z" />
          <path className="orbit-star star-3" d="M34 198 L36 192 L42 190 L36 188 L34 182 L32 188 L26 190 L32 192 Z" />
          <path className="orbit-star star-4" d="M52 98 L54 93 L59 91 L54 89 L52 84 L50 89 L45 91 L50 93 Z" />
        </g>
      </motion.svg>
    </div>
  );
}

export default function Home() {
  const [view, setView] = useState<View>("home");
  // Keep the first render identical on the server and browser. The saved guest
  // profile is restored in an effect after hydration to avoid a mismatch.
  const [profile, setProfile] = useState<Profile>({ id: "guest", name: "Player One", avatar: avatars[0] });
  const [profileReady, setProfileReady] = useState(false);
  const [draftName, setDraftName] = useState(profile.name);
  const [selectedAvatar, setSelectedAvatar] = useState(profile.avatar);
  const [room, setRoom] = useState("");
  const [roomId, setRoomId] = useState<string | null>(null);
  const [roomHostId, setRoomHostId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const sessionVersionRef = useRef(0);
  const [joinCode, setJoinCode] = useState("");
  const [createPending, setCreatePending] = useState(false);
  const [joinPending, setJoinPending] = useState(false);
  const [startPending, setStartPending] = useState(false);
  const [lobbyStarting, setLobbyStarting] = useState(false);
  const [maxPlayers, setMaxPlayers] = useState(4);
  const [startingCards, setStartingCards] = useState(7);
  const [roomRules, setRoomRules] = useState<HouseRules>({ ...DEFAULT_RULES });
  const [teamMode, setTeamMode] = useState(false);
  const [roundStartedAt, setRoundStartedAt] = useState<number | null>(null);
  const [copied, setCopied] = useState("");
  const [players, setPlayers] = useState<RoomPlayer[]>([]);
  const [game, setGame] = useState<GameState | null>(null);
  const gameRef = useRef<GameState | null>(null);
  const [selectedCard, setSelectedCard] = useState<Card | null>(null);
  const [cardFlight, setCardFlight] = useState<CardFlight | null>(null);
  const [drawFlights, setDrawFlights] = useState<CardFlight[]>([]);
  const flightIdRef = useRef(0);
  const [dealPhase, setDealPhase] = useState(false);
  const [notice, setNotice] = useState("");
  const [muted, setMuted] = useState(false);
  const [adminAccess, setAdminAccess] = useState(false);
  const [serverTurnStartedAt, setServerTurnStartedAt] = useState<string | null>(null);
  const [pendingActionCount, setPendingActionCount] = useState(0);

  type QueuedMove = {
    actionId: string;
    action: ClientGameAction;
    extra: { cardId?: string; color?: Exclude<Color, "wild">; targetPlayerId?: string };
    playedCard?: Card;
    perf?: ActionPerfRecord;
  };

  const viewRef = useRef(view);
  viewRef.current = view;
  const roomIdRef = useRef(roomId);
  roomIdRef.current = roomId;
  const roomHostIdRef = useRef(roomHostId);
  roomHostIdRef.current = roomHostId;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const teamModeRef = useRef(teamMode);
  teamModeRef.current = teamMode;
  const adminAccessRef = useRef(adminAccess);
  adminAccessRef.current = adminAccess;
  const profileRef = useRef(profile);
  profileRef.current = profile;
  const playersRef = useRef(players);
  playersRef.current = players;

  const confirmedSnapshotRef = useRef<OnlineSnapshot | null>(null);
  const moveQueueRef = useRef<QueuedMove[]>([]);
  const moveInFlightRef = useRef(false);
  const inFlightActionRef = useRef<QueuedMove | null>(null);
  const syncInFlightRef = useRef<Promise<void> | null>(null);
  const animatedBroadcastDrawVersionRef = useRef(-1);
  const pendingRecoveryVersionRef = useRef(0);
  const [connectionState, setConnectionState] = useState<"online" | "reconnecting" | "offline">("online");
  const [voiceSnapshot, setVoiceSnapshot] = useState<VoiceSnapshot>(() => createVoiceSnapshot());
  const voiceControllerRef = useRef<VoiceSessionController | null>(null);
  const voiceChannelRef = useRef<ReturnType<NonNullable<typeof supabase>["channel"]> | null>(null);
  const roomChannelRef = useRef<ReturnType<NonNullable<typeof supabase>["channel"]> | null>(null);
  const remoteAudioElsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const [tableReactions, setTableReactions] = useState<TableReactionBroadcast[]>([]);
  const reactionTimersRef = useRef<Map<string, number>>(new Map());
  const seenReactionIdsRef = useRef<Set<string>>(new Set());
  const lastReactionSentAtRef = useRef(0);

  const [drawPendingCount, setDrawPendingCount] = useState(0);
  const drawPending = drawPendingCount > 0;
  const [deckReshuffling, setDeckReshuffling] = useState(false);
  const [landingHiddenCardIds, setLandingHiddenCardIds] = useState<string[]>([]);

  const clearTableReactions = useCallback(() => {
    reactionTimersRef.current.forEach((timerId) => window.clearTimeout(timerId));
    reactionTimersRef.current.clear();
    seenReactionIdsRef.current.clear();
    setTableReactions([]);
  }, []);

  const pushTableReaction = useCallback((reaction: TableReactionBroadcast) => {
    if (seenReactionIdsRef.current.has(reaction.reactionId)) return;
    seenReactionIdsRef.current.add(reaction.reactionId);
    if (seenReactionIdsRef.current.size > 64) {
      const oldest = seenReactionIdsRef.current.values().next().value;
      if (oldest) seenReactionIdsRef.current.delete(oldest);
    }
    setTableReactions((prev) => {
      if (prev.some((item) => item.reactionId === reaction.reactionId)) return prev;
      const next = [...prev, reaction].sort((a, b) => a.createdAt - b.createdAt);
      if (next.length > 6) {
        const dropped = next.shift();
        if (dropped) {
          const oldTimer = reactionTimersRef.current.get(dropped.reactionId);
          if (oldTimer) window.clearTimeout(oldTimer);
          reactionTimersRef.current.delete(dropped.reactionId);
        }
      }
      return next;
    });
    if (typeof window !== "undefined") {
      const existing = reactionTimersRef.current.get(reaction.reactionId);
      if (existing) window.clearTimeout(existing);
      const timer = window.setTimeout(() => {
        reactionTimersRef.current.delete(reaction.reactionId);
        setTableReactions((prev) => prev.filter((item) => item.reactionId !== reaction.reactionId));
      }, 6500);
      reactionTimersRef.current.set(reaction.reactionId, timer);
    }
  }, []);

  useEffect(() => () => {
    reactionTimersRef.current.forEach((timerId) => window.clearTimeout(timerId));
    reactionTimersRef.current.clear();
  }, []);

  const commitGame = (next: GameState) => {
    setDrawFlights((current) => filterActiveDrawFlights(current, next));
    if (next.players.find((player) => player.id === profileRef.current.id)?.eliminated) {
      setLandingHiddenCardIds([]);
    }
    gameRef.current = next;
    setGame(next);
  };

  const resetOnlineSessionState = (clearStoredRoom = true) => {
    moveQueueRef.current = [];
    moveInFlightRef.current = false;
    inFlightActionRef.current = null;
    confirmedSnapshotRef.current = null;
    syncInFlightRef.current = null;
    sessionVersionRef.current = 0;
    animatedBroadcastDrawVersionRef.current = -1;
    pendingRecoveryVersionRef.current = 0;
    clearTableReactions();
    setConnectionState("online");
    setPendingActionCount(0);
    setDrawPendingCount(0);
    setDeckReshuffling(false);
    setLandingHiddenCardIds([]);
    setSessionId(null);
    setRoom("");
    setRoomId(null);
    setRoomHostId(null);
    setCreatePending(false);
    setJoinPending(false);
    setStartPending(false);
    setLobbyStarting(false);
    setServerTurnStartedAt(null);
    setGame(null);
    gameRef.current = null;
    setPlayers([]);
    setSelectedCard(null);
    setCardFlight(null);
    setDrawFlights([]);
    if (clearStoredRoom) saveActiveRoomPointer(null);
  };

  const leaveToHome = () => {
    resetOnlineSessionState(true);
    setView("home");
  };

  useEffect(() => {
    const savedProfile = initialProfile();
    setProfile(savedProfile);
    localStorage.setItem("uno-arena-profile", JSON.stringify(savedProfile));
    setProfileReady(true);
    const sharedRoom = new URLSearchParams(window.location.search).get("room")?.toUpperCase();
    if (sharedRoom && /^[A-Z0-9]{6}$/.test(sharedRoom)) {
      saveActiveRoomPointer(null);
      setJoinCode(sharedRoom);
      setView("join");
      return;
    }

    const storedRoom = readActiveRoomPointer();
    if (!storedRoom || !supabase) return;
    let cancelled = false;
    void (async () => {
      try {
        const { data: { session } } = await supabase!.auth.getSession();
        if (!session?.user || cancelled) return;
        const identity: Profile = {
          id: session.user.id,
          name: savedProfile.name,
          avatar: savedProfile.avatar,
        };
        const result = await onlineRequest<OnlineSnapshot | { state: null }>(
          "/api/game/state?roomId=" + encodeURIComponent(storedRoom.roomId),
        );
        if (cancelled) return;
        setProfile(identity);
        setRoomId(storedRoom.roomId);
        setRoom(storedRoom.room);
        setRoomHostId(storedRoom.roomHostId);
        setMaxPlayers(storedRoom.maxPlayers);
        setStartingCards(storedRoom.startingCards);
        setRoomRules({ ...DEFAULT_RULES, ...(storedRoom.roomRules || {}) });
        setTeamMode(Boolean(storedRoom.teamMode));

        if (result.state) {
          const snapshot = result as OnlineSnapshot;
          confirmedSnapshotRef.current = snapshot;
          sessionVersionRef.current = snapshot.version;
          setSessionId(snapshot.sessionId);
          setAdminAccess(Boolean(snapshot.adminAccess));
          setServerTurnStartedAt(snapshot.turnStartedAt);
          gameRef.current = snapshot.state;
          setGame(snapshot.state);
          setRoundStartedAt(Date.now());
          setDealPhase(false);
          setView("game");
        } else {
          const roomPlayers = await fetchRoomPlayers(storedRoom.roomId, storedRoom.roomHostId);
          if (cancelled || !roomPlayers.some((p) => p.id === identity.id)) {
            saveActiveRoomPointer(null);
            return;
          }
          setPlayers(roomPlayers);
          setView("lobby");
        }
      } catch {
        if (!cancelled) saveActiveRoomPointer(null);
      }
    })();
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    if (!roomId || !supabase || (view !== "lobby" && view !== "game")) return;
    let active = true;
    let reconnectTimer: number | null = null;
    let reconnectAttempts = 0;
    let presenceSyncedOnce = false;

    const refreshPlayers = async () => {
      if (!active || !roomIdRef.current) return;
      try {
        const current = await fetchRoomPlayers(roomIdRef.current, roomHostIdRef.current || "");
        if (active) setPlayers(current);
      } catch (error) {
        if (active && viewRef.current === "lobby") {
          setNotice(error instanceof Error ? error.message : "Could not refresh the room.");
        }
      }
    };

    const topic = roomChannelName(roomId);
    const channel = supabase
      .channel(topic, {
        config: {
          broadcast: { self: false },
          presence: { key: profileRef.current.id },
        },
      })
      .on("broadcast", { event: "room_players" }, () => {
        if (active) void refreshPlayers();
      })
      .on("broadcast", { event: "game_started" }, () => {
        if (active) {
          if (viewRef.current === "lobby") setLobbyStarting(true);
          void syncOnlineGame();
        }
      })
      .on("broadcast", { event: "game_action" }, ({ payload }) => {
        if (active && payload) handleBroadcastAction(payload as RoomActionBroadcast);
      })
      .on("broadcast", { event: "table_reaction" }, ({ payload }) => {
        if (!active || !isTableReactionBroadcast(payload)) return;
        if (payload.roomId !== roomIdRef.current) return;
        const isRoomMember =
          playersRef.current.some((player) => player.id === payload.actorId) ||
          Boolean(gameRef.current?.players.some((player) => player.id === payload.actorId));
        if (!isRoomMember) return;
        pushTableReaction(payload);
      })
      .on("presence", { event: "sync" }, () => {
        if (!active || !presenceSyncedOnce) return;
        const raw = channel.presenceState<Record<string, unknown>>();
        const onlineSet = new Set<string>(Object.keys(raw));
        onlineSet.add(profileRef.current.id);
        setPlayers((prev) => applyOnlinePresenceToPlayers(prev, onlineSet));
        const currentGame = gameRef.current;
        if (currentGame) {
          const nextPlayers = applyOnlinePresenceToPlayers(currentGame.players, onlineSet);
          if (nextPlayers !== currentGame.players) {
            const nextState = { ...currentGame, players: nextPlayers };
            gameRef.current = nextState;
            setGame(nextState);
          }
        }
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "room_players", filter: "room_id=eq." + roomId }, () => {
        if (active) void refreshPlayers();
      })
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "game_sessions", filter: "room_id=eq." + roomId }, () => {
        if (active) {
          if (viewRef.current === "lobby") setLobbyStarting(true);
          void syncOnlineGame();
        }
      })
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "game_sessions", filter: "room_id=eq." + roomId }, (payload) => {
        const changed = payload.new as { id?: string; version?: number };
        if (!active || changed.id !== sessionIdRef.current || typeof changed.version !== "number") return;
        if (changed.version <= sessionVersionRef.current) return;
        if (moveInFlightRef.current || moveQueueRef.current.length > 0) return;
        pendingRecoveryVersionRef.current = Math.max(pendingRecoveryVersionRef.current, changed.version);
        void syncOnlineGame({ recovery: changed.version });
      })
      .subscribe((status) => {
        if (!active) return;
        if (status === "SUBSCRIBED") {
          const wasReconnect = reconnectAttempts > 0;
          reconnectAttempts = 0;
          setConnectionState(typeof navigator !== "undefined" && !navigator.onLine ? "offline" : "online");
          if (wasReconnect) {
            recordTelemetryEvent("realtime_reconnected", { roomId, view: viewRef.current });
          }
          void channel.track({ playerId: profileRef.current.id, name: profileRef.current.name, onlineAt: Date.now() }).then(() => {
            presenceSyncedOnce = true;
          }).catch(() => {});
          void refreshPlayers();
          if (viewRef.current === "lobby") {
            void channel.send({
              type: "broadcast",
              event: "room_players",
              payload: { type: "room_players", roomId, actorId: profileRef.current.id },
            });
          }
          if (viewRef.current === "game" || sessionIdRef.current) {
            void syncOnlineGame({ recovery: Math.max(sessionVersionRef.current, pendingRecoveryVersionRef.current) });
          }
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          setConnectionState("reconnecting");
          recordTelemetryEvent("realtime_disconnected", { roomId, status, attempt: reconnectAttempts });
          if (reconnectTimer) window.clearTimeout(reconnectTimer);
          const delayMs = Math.min(5000, 600 * Math.pow(1.6, reconnectAttempts));
          reconnectAttempts += 1;
          reconnectTimer = window.setTimeout(() => {
            if (!active) return;
            if (viewRef.current === "lobby") void refreshPlayers();
            if (viewRef.current === "game" || sessionIdRef.current) {
              void syncOnlineGame({ recovery: Math.max(sessionVersionRef.current, pendingRecoveryVersionRef.current) });
            }
            channel.subscribe();
          }, delayMs);
        }
      });
    roomChannelRef.current = channel;

    const handleOffline = () => {
      if (!active) return;
      setConnectionState("offline");
      recordTelemetryEvent("network_offline", { roomId });
    };

    const handleRecover = () => {
      if (!active || document.visibilityState === "hidden") return;
      setConnectionState(typeof navigator !== "undefined" && !navigator.onLine ? "offline" : "online");
      recordTelemetryEvent("session_resumed", { roomId, view: viewRef.current });
      if (viewRef.current === "lobby") void refreshPlayers();
      if (viewRef.current === "game" || sessionIdRef.current) {
        void syncOnlineGame({ recovery: Math.max(sessionVersionRef.current, pendingRecoveryVersionRef.current) });
      }
      if (voiceControllerRef.current?.getSnapshot().joined) {
        void voiceControllerRef.current.reconnect();
      }
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleRecover);
    document.addEventListener("visibilitychange", handleRecover);

    if (viewRef.current === "lobby") void refreshPlayers();
    else void syncOnlineGame();

    return () => {
      active = false;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleRecover);
      document.removeEventListener("visibilitychange", handleRecover);
      if (roomChannelRef.current === channel) roomChannelRef.current = null;
      void supabase?.removeChannel(channel);
    };
  }, [roomId, view === "lobby" || view === "game"]);

  // Optional SFU-backed WebRTC voice controller & separate control channel (zero audio data over Supabase).
  useEffect(() => {
    if (!roomId || (view !== "lobby" && view !== "game")) {
      void voiceControllerRef.current?.leave();
      voiceControllerRef.current = null;
      setVoiceSnapshot(createVoiceSnapshot());
      if (voiceChannelRef.current && supabase) {
        void supabase.removeChannel(voiceChannelRef.current);
        voiceChannelRef.current = null;
      }
      remoteAudioElsRef.current.forEach((audio) => {
        audio.pause();
        audio.srcObject = null;
      });
      remoteAudioElsRef.current.clear();
      return;
    }

    let active = true;
    const voiceChannel = supabase
      ? supabase
          .channel(`voice:${roomId}`, { config: { broadcast: { self: false } } })
          .on("broadcast", { event: "voice_control" }, ({ payload }) => {
            if (active && payload) voiceControllerRef.current?.applyRemoteControlEvent(payload as VoiceControlEvent);
          })
          .subscribe()
      : null;
    voiceChannelRef.current = voiceChannel;

    const controller = new VoiceSessionController({
      fetchToken: async (targetRoomId) => {
        if (!supabase) {
          return { enabled: false, reason: "Voice chat requires an online room connection." };
        }
        return onlineRequest("/api/voice/token", {
          roomId: targetRoomId,
          playerName: profileRef.current.name,
        });
      },
      emitControl: (event) => {
        if (!voiceChannelRef.current) return;
        void voiceChannelRef.current.send({
          type: "broadcast",
          event: "voice_control",
          payload: event,
        });
      },
      onRemoteTrack: (remotePlayerId, stream) => {
        if (typeof document === "undefined") return;
        let audio = remoteAudioElsRef.current.get(remotePlayerId);
        if (!audio) {
          audio = document.createElement("audio");
          audio.autoplay = true;
          remoteAudioElsRef.current.set(remotePlayerId, audio);
        }
        audio.srcObject = stream;
        void audio.play().catch(() => {});
      },
      onRemoteTrackEnded: (remotePlayerId) => {
        const audio = remoteAudioElsRef.current.get(remotePlayerId);
        if (audio) {
          audio.pause();
          audio.srcObject = null;
          remoteAudioElsRef.current.delete(remotePlayerId);
        }
      },
    });
    voiceControllerRef.current = controller;
    const unsubscribe = controller.subscribe((snap) => {
      if (active) setVoiceSnapshot(snap);
    });
    void controller.checkAvailability(roomId);

    return () => {
      active = false;
      unsubscribe();
      void controller.leave();
      if (voiceControllerRef.current === controller) voiceControllerRef.current = null;
      if (voiceChannel && supabase) void supabase.removeChannel(voiceChannel);
      if (voiceChannelRef.current === voiceChannel) voiceChannelRef.current = null;
      remoteAudioElsRef.current.forEach((audio) => {
        audio.pause();
        audio.srcObject = null;
      });
      remoteAudioElsRef.current.clear();
    };
  }, [roomId, view === "lobby" || view === "game"]);
  useEffect(() => { if (profileReady) localStorage.setItem("uno-arena-profile", JSON.stringify(profile)); }, [profile, profileReady]);
  useEffect(() => { if (profileReady) { setDraftName(profile.name); setSelectedAvatar(profile.avatar); } }, [profile.id, profileReady]);
  useEffect(() => { if (notice) { const timer = setTimeout(() => setNotice(""), 2600); return () => clearTimeout(timer); } }, [notice]);
  useEffect(() => { if (typeof window !== "undefined") window.scrollTo(0, 0); }, [view]);

  const saveProfile = () => {
    const trimmed = draftName.trim();
    const name = trimmed.length >= 2
      ? trimmed.slice(0, 18)
      : generateRandomProfile({ existingId: profile.id, excludeAvatar: selectedAvatar }).name;
    setDraftName(name);
    setProfile({ ...profile, name, avatar: selectedAvatar, customSaved: true });
    setNotice(`Welcome to the arena, ${name}.`);
  };

  const randomizeProfile = () => {
    const rolled = generateRandomProfile({
      existingId: profile.id,
      excludeName: draftName,
      excludeAvatar: selectedAvatar,
    });
    setDraftName(rolled.name);
    setSelectedAvatar(rolled.avatar);
    setProfile(rolled);
  };

  const handleSendReaction = (
    kind: TableReactionKind,
    content: string,
    stickerId?: string,
    target?: { id: string; name: string },
  ) => {
    const now = Date.now();
    if (now - lastReactionSentAtRef.current < 380) return;
    const sanitized = sanitizeReactionContent(content, 32);
    if (!sanitized) return;
    lastReactionSentAtRef.current = now;
    const payload = buildTableReactionBroadcast({
      roomId: roomIdRef.current ?? (room || "local"),
      actorId: profileRef.current.id,
      actorName: profileRef.current.name,
      actorAvatar: profileRef.current.avatar,
      targetId: target?.id,
      targetName: target?.name,
      kind,
      content: sanitized,
      stickerId,
      createdAt: now,
    });
    pushTableReaction(payload);
    if (roomChannelRef.current && roomIdRef.current) {
      void roomChannelRef.current.send({
        type: "broadcast",
        event: "table_reaction",
        payload,
      });
    }
    if (roomIdRef.current && supabase) {
      void onlineRequest<{ ok: boolean }>("/api/game/reaction", payload).catch(() => {});
    }
  };

  const createRoom = () => {
    if (createPending) return;
    if (!supabase) {
      setRoomId(null);
      setRoomHostId(profile.id);
      setSessionId(null);
      setRoom(roomCode());
      setPlayers(
        practicePlayers.slice(0, Math.min(Math.max(MIN_PLAYERS, maxPlayers), MAX_PLAYERS)).map((player, index) => ({
          ...player,
          ready: true,
          host: index === 0,
          connected: true,
        })),
      );
      setView("lobby");
      return;
    }
    setCreatePending(true);
    void (async () => {
      try {
        const identity = await ensureOnlineProfile(profile);
        if (viewRef.current !== "create") return;
        const { data, error } = await supabase!.rpc("create_room", {
          room_max_players: maxPlayers,
          room_starting_cards: startingCards,
          room_rules: roomRules,
          room_team_mode: teamMode,
        });
        if (error || !data) throw error || new Error("Supabase did not create the room.");
        const created = (Array.isArray(data) ? data[0] : data) as { id: string; code: string; host_id: string };
        resetOnlineSessionState(false);
        setProfile(identity);
        sessionVersionRef.current = 0;
        setRoomId(created.id);
        setRoomHostId(created.host_id);
        setRoom(created.code);
        setSessionId(null);
        saveActiveRoomPointer({
          roomId: created.id,
          room: created.code,
          roomHostId: created.host_id,
          maxPlayers,
          startingCards,
          roomRules,
          teamMode,
        });
        const roomPlayers = await fetchRoomPlayers(created.id, created.host_id);
        if (viewRef.current !== "create") return;
        setPlayers(roomPlayers);
        setView("lobby");
      } catch (error) {
        setNotice(extractOnlineErrorMessage(error, "Could not create the room."));
      } finally {
        setCreatePending(false);
      }
    })();
  };

  const joinRoom = () => {
    if (joinPending) return;
    const code = joinCode.trim().toUpperCase();
    if (code.length !== 6) { setNotice("Enter a six-character room code."); return; }
    if (!supabase) { setNotice("Online room joining requires a live connection."); return; }
    setJoinPending(true);
    void (async () => {
      try {
        const identity = await ensureOnlineProfile(profile);
        if (viewRef.current !== "join") return;
        const { data, error } = await supabase!.rpc("join_room", { room_code: code });
        if (error || !data) throw error || new Error("No room was returned.");
        const joined = (Array.isArray(data) ? data[0] : data) as { id: string; code: string; host_id: string; max_players: number; starting_cards: number; house_rules: HouseRules; team_mode: boolean };
        const joinedRules = { ...DEFAULT_RULES, ...(joined.house_rules || {}) };
        resetOnlineSessionState(false);
        setProfile(identity);
        sessionVersionRef.current = 0;
        setRoomId(joined.id);
        setRoomHostId(joined.host_id);
        setRoom(joined.code);
        setMaxPlayers(joined.max_players);
        setStartingCards(joined.starting_cards);
        setRoomRules(joinedRules);
        setTeamMode(joined.team_mode);
        setSessionId(null);
        saveActiveRoomPointer({
          roomId: joined.id,
          room: joined.code,
          roomHostId: joined.host_id,
          maxPlayers: joined.max_players,
          startingCards: joined.starting_cards,
          roomRules: joinedRules,
          teamMode: joined.team_mode,
        });
        const roomPlayers = await fetchRoomPlayers(joined.id, joined.host_id);
        if (viewRef.current !== "join") return;
        setPlayers(roomPlayers);
        setView("lobby");
      } catch (error) {
        setNotice(extractOnlineErrorMessage(error, "Could not join that room."));
      } finally {
        setJoinPending(false);
      }
    })();
  };

  const practicePlayers = useMemo((): Omit<UnoPlayer, "hand" | "saidUno">[] => {
    const botNames = [
      "Nova", "Pixel", "Rally", "Blaze", "Echo", "Orbit", "Spark", "Drift",
      "Comet", "Blitz", "Prism", "Vortex", "Kite", "Jolt", "Turbo", "Flux",
      "Pulse", "Nimbus", "Sable", "Zest", "Quill", "Cipher", "Vector", "Dash",
    ];
    return [
      { id: profile.id, name: profile.name, avatar: profile.avatar },
      ...botNames.map((name, idx) => ({
        id: `bot-${idx + 1}`,
        name,
        avatar: avatars[(idx + 1) % avatars.length],
      })),
    ];
  }, [profile]);

  const animateInitialDeal = (initial: GameState) => {
    const flights: CardFlight[] = [];
    const rounds = Math.min(4, Math.max(1, ...initial.players.map((p) => p.hand.length)));
    let step = 0;
    for (let r = 0; r < rounds; r++) {
      for (const player of initial.players) {
        const card = player.hand[r];
        if (!card) continue;
        flights.push({
          card,
          id: ++flightIdRef.current,
          kind: "deal",
          targetId: player.id,
          delay: (step * 55) / 1000,
        });
        step++;
      }
    }
    if (flights.length === 0) return;
    setDrawFlights(flights);
    const ids = new Set(flights.map((f) => f.id));
    window.setTimeout(() => {
      setDrawFlights((current) => current.filter((flight) => !ids.has(flight.id)));
    }, step * 55 + 850);
  };

  const startRound = () => {
    if (roomId) {
      if (startPending) return;
      setStartPending(true);
      void (async () => {
        try {
          const result = await onlineRequest<OnlineSnapshot>("/api/game/start", { roomId });
          sessionVersionRef.current = result.version;
          setSessionId(result.sessionId);
          setAdminAccess(Boolean(result.adminAccess));
          setServerTurnStartedAt(result.turnStartedAt);
          confirmedSnapshotRef.current = result;
          moveQueueRef.current = [];
          moveInFlightRef.current = false;
          inFlightActionRef.current = null;
          setPendingActionCount(0);
          gameRef.current = result.state;
          setGame(result.state);
          setSelectedCard(null);
          setCardFlight(null);
          setDrawFlights([]);
          setLandingHiddenCardIds([]);
          setRoundStartedAt(Date.now());
          setDealPhase(false);
          setView("game");
        } catch (error) {
          setNotice(error instanceof Error ? error.message : "Could not start the online game.");
        } finally {
          setStartPending(false);
        }
      })();
      return;
    }
    const selectedPlayers = practicePlayers.slice(0, Math.min(Math.max(MIN_PLAYERS, maxPlayers), MAX_PLAYERS));
    const roundPlayers = teamMode && selectedPlayers.length === 4
      ? selectedPlayers.slice(0, 1).concat(selectedPlayers.slice(2, 3), selectedPlayers.slice(1, 2), selectedPlayers.slice(3, 4))
      : selectedPlayers;
    const initial = startGame(roundPlayers, startingCards, roomRules);
    commitGame(initial);
    setSelectedCard(null);
    setCardFlight(null);
    setDrawFlights([]);
    setLandingHiddenCardIds([]);
    setRoundStartedAt(Date.now());
    const useQuickDeal = selectedPlayers.length > 4;
    setDealPhase(!useQuickDeal);
    if (!useQuickDeal) animateInitialDeal(initial);
    window.setTimeout(() => setDealPhase(false), useQuickDeal ? 50 : 1200);
    setView("game");
  };

  const animateCard = (card: Card, kind: CardFlight["kind"], sourceId?: string) => {
    const flight = { card, id: ++flightIdRef.current, kind, sourceId };
    setCardFlight(flight);
    const duration = kind === "win" ? 480 : 240;
    window.setTimeout(() => setCardFlight((current) => current?.id === flight.id ? null : current), duration);
  };

  const triggerNeutralDrawCue = (targetId: string, expectedCount: number) => {
    const flight: CardFlight = {
      card: { id: `neutral-draw-${Date.now()}`, color: "wild", kind: "wild", value: null },
      id: ++flightIdRef.current,
      kind: "neutral-draw",
      targetId,
      delay: 0,
      durationSec: 0.42,
      showFace: false,
      totalCount: Math.max(1, expectedCount),
      batchIndex: 0,
    };
    setDrawFlights((current) => [
      ...current.filter((item) => item.kind !== "neutral-draw"),
      flight,
    ]);
    window.setTimeout(() => {
      setDrawFlights((current) => current.filter((item) => item.id !== flight.id));
    }, 520);
  };

  const animateAddedCards = (before: GameState, after: GameState, initialDelay = 0) => {
    if (before.discardPile.length > 1 && after.discardPile.length === 1 && after.drawPile.length > 0) {
      setDeckReshuffling(true);
      window.setTimeout(() => setDeckReshuffling(false), 450);
    }
    const rawAddedCount = after.players.reduce((total, afterPlayer) => {
      if (afterPlayer.eliminated) return total;
      const prevPlayer = before.players.find((item) => item.id === afterPlayer.id);
      return total + Math.max(0, afterPlayer.hand.length - (prevPlayer?.hand.length ?? 0));
    }, 0);
    const staggerMs = rawAddedCount >= 6 ? 46 : 60;
    const flightDurationSec = rawAddedCount >= 6 ? 0.3 : 0.33;
    const planned = planDrawFlights(before, after, profileRef.current.id, initialDelay, staggerMs);
    if (planned.length === 0) {
      setDrawFlights((current) => filterActiveDrawFlights(current, after));
      return;
    }
    const flights: CardFlight[] = planned.map((plan) => ({
      card: plan.card,
      id: ++flightIdRef.current,
      kind: "draw",
      targetId: plan.targetId,
      delay: plan.delaySec,
      durationSec: flightDurationSec,
      showFace: plan.showFace,
      totalCount: plan.totalCount,
      batchIndex: plan.batchIndex,
    }));

    const localRevealPlans = planned.filter(
      (plan) => plan.showFace && !plan.card.id.startsWith("hidden-"),
    );
    if (localRevealPlans.length > 0) {
      const revealIds = localRevealPlans.map((plan) => plan.card.id);
      setLandingHiddenCardIds((current) => Array.from(new Set([...current, ...revealIds])));
      localRevealPlans.forEach((plan) => {
        const revealAtMs = Math.max(
          110,
          Math.round(plan.delaySec * 1000 + flightDurationSec * 1000 - 45),
        );
        window.setTimeout(() => {
          setLandingHiddenCardIds((current) =>
            current.includes(plan.card.id)
              ? current.filter((id) => id !== plan.card.id)
              : current,
          );
        }, revealAtMs);
      });
    }

    setDrawFlights((current) => [
      ...filterActiveDrawFlights(
        current.filter((item) => item.kind !== "neutral-draw"),
        after,
      ),
      ...flights,
    ]);
    const maxDelayMs = Math.max(...planned.map((plan) => Math.round(plan.delaySec * 1000)));
    const ids = new Set(flights.map((flight) => flight.id));
    const revealSet = new Set(localRevealPlans.map((plan) => plan.card.id));
    window.setTimeout(() => {
      setDrawFlights((current) => current.filter((flight) => !ids.has(flight.id)));
      if (revealSet.size > 0) {
        setLandingHiddenCardIds((current) => current.filter((id) => !revealSet.has(id)));
      }
    }, maxDelayMs + Math.round(flightDurationSec * 1000) + 90);
  };

  const handleDraw = () => {
    const clickAt = performance.now();
    const current = gameRef.current;
    if (!current || !canDraw(current, profile.id)) return;
    if (roomId && sessionId) {
      enqueueOnlineMove("draw", {}, undefined, clickAt);
      return;
    }
    const nextGame = drawCards(current, 1, profile.id);
    animateAddedCards(current, nextGame);
    commitGame(nextGame);
  };

  useEffect(() => {
    if (roomId || !game || dealPhase || game.status !== "playing" || activePlayer(game).id === profile.id) return;
    const timer = setTimeout(() => {
      const current = gameRef.current;
      if (!current || current.status !== "playing" || activePlayer(current).id === profile.id) return;
      const bot = activePlayer(current);
      if (canDeclareUno(current, bot.id)) {
        commitGame(declareUno(current, bot.id));
        return;
      }
      if (current.pendingColorSelection?.playerId === bot.id) {
        const colored = chooseGameColor(current, bot.id, colors[Math.floor(Math.random() * colors.length)].key);
        animateAddedCards(current, colored);
        commitGame(colored);
        return;
      }
      if (current.pendingHandSwap?.playerId === bot.id) {
        const targets = getEligibleSwapTargets(current, bot.id);
        const lowest = targets.reduce<UnoPlayer | null>((best, cand) => (!best || cand.hand.length < best.hand.length ? cand : best), null);
        const res = lowest && lowest.hand.length < bot.hand.length
          ? chooseHandSwapTarget(current, bot.id, lowest.id)
          : keepHand(current, bot.id);
        if (res.state) commitGame(res.state);
        return;
      }
      if (current.pendingHandRotation?.playerId === bot.id) {
        const activeOpponents = current.players.filter((p) => !p.eliminated && p.id !== bot.id);
        const minOppCount = activeOpponents.reduce((m, p) => Math.min(m, p.hand.length), Infinity);
        const res = minOppCount < bot.hand.length
          ? confirmHandRotation(current, bot.id)
          : skipHandRotation(current, bot.id);
        if (res.state) commitGame(res.state);
        return;
      }
      const playable = bot.hand.find((card) => canPlay(card, current, bot.id));
      if (playable) {
        const result = playCard(current, playable.id, undefined, bot.id);
        if (result.state) {
          animateCard(playable, result.state.status === "won" ? "win" : "play", bot.id);
          animateAddedCards(current, result.state, 180);
          commitGame(result.state);
          if (result.state.pendingColorSelection?.playerId === bot.id) {
            const colorPendingState = result.state;
            window.setTimeout(() => {
              const pending = gameRef.current;
              if (pending === colorPendingState && pending.pendingColorSelection?.playerId === bot.id) {
                const colored = chooseGameColor(pending, bot.id, colors[Math.floor(Math.random() * colors.length)].key);
                animateAddedCards(pending, colored);
                commitGame(colored);
              }
            }, 450);
          }
        }
      } else {
        const next = drawCards(current, 1, bot.id);
        animateAddedCards(current, next);
        commitGame(next);
      }
    }, 1150);
    return () => clearTimeout(timer);
  }, [game, profile.id, dealPhase, roomId]);

  const copy = async (value: string, label: string) => { await navigator.clipboard?.writeText(value); setCopied(label); setTimeout(() => setCopied(""), 1600); };

  const syncOnlineGame = async (options: { force?: boolean; rollback?: boolean; recovery?: number } = {}): Promise<void> => {
    const activeRoomId = roomIdRef.current;
    if (!activeRoomId) return;
    if (syncInFlightRef.current && !options.rollback) return syncInFlightRef.current;

    const syncStartedAt = performance.now();
    const task = (async () => {
      try {
        const result = await onlineRequest<OnlineSnapshot | { state: null }>("/api/game/state?roomId=" + encodeURIComponent(activeRoomId));
        if (!result.state) return;
        const snapshot = result as OnlineSnapshot;
        const isNewSession = snapshot.sessionId !== sessionIdRef.current;
        const recoveryNeeded = Boolean(options.recovery || pendingRecoveryVersionRef.current > 0);
        if (
          !shouldApplySyncSnapshot({
            isNewSession,
            incomingVersion: snapshot.version,
            currentVersion: sessionVersionRef.current,
            hasPendingMoves: moveInFlightRef.current || moveQueueRef.current.length > 0,
            rollback: options.rollback,
            needsRecovery: recoveryNeeded,
          })
        ) {
          return;
        }
        if (isNewSession) {
          moveQueueRef.current = [];
          moveInFlightRef.current = false;
          inFlightActionRef.current = null;
          setPendingActionCount(0);
          setDrawPendingCount(0);
          setLandingHiddenCardIds([]);
          sessionVersionRef.current = -1;
          animatedBroadcastDrawVersionRef.current = -1;
        }
        pendingRecoveryVersionRef.current = 0;

        const prevGame = gameRef.current;
        confirmedSnapshotRef.current = snapshot;
        sessionVersionRef.current = snapshot.version;
        setSessionId(snapshot.sessionId);
        setAdminAccess(Boolean(snapshot.adminAccess));
        setServerTurnStartedAt(snapshot.turnStartedAt);
        if (!isNewSession && prevGame && animatedBroadcastDrawVersionRef.current < snapshot.version) {
          animatedBroadcastDrawVersionRef.current = snapshot.version;
          animateAddedCards(prevGame, snapshot.state, 0);
        }
        setDrawFlights((current) => filterActiveDrawFlights(current, snapshot.state));
        gameRef.current = snapshot.state;
        setGame(snapshot.state);
        if (recoveryNeeded || options.rollback) {
          recordTelemetryEvent("state_resynced", {
            version: snapshot.version,
            roundTripMs: Math.round(performance.now() - syncStartedAt),
            rollback: Boolean(options.rollback),
          });
        }
        if (isNewSession) {
          setSelectedCard(null);
          setRoundStartedAt(Date.now());
        } else {
          if (!snapshot.state.pendingColorSelection || snapshot.state.pendingColorSelection.playerId !== profileRef.current.id) {
            setSelectedCard(null);
          }
          setRoundStartedAt((current) => current ?? Date.now());
        }
        setDealPhase(false);
        setView("game");
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Could not sync the online game.");
      } finally {
        setLobbyStarting(false);
      }
    })();

    syncInFlightRef.current = task.finally(() => {
      if (syncInFlightRef.current === task) syncInFlightRef.current = null;
    });
    return syncInFlightRef.current;
  };

  const handleBroadcastAction = (event: RoomActionBroadcast) => {
    if (event.roomId !== roomIdRef.current) return;
    if (event.sessionId !== sessionIdRef.current) {
      void syncOnlineGame({ force: true });
      return;
    }
    const kind = classifyBroadcastEvent(sessionVersionRef.current, event.version);
    if (kind === "duplicate") {
      recordTelemetryEvent("broadcast_duplicate", { version: event.version, actorId: event.actorId });
      return;
    }
    if (kind === "gap") {
      recordTelemetryEvent("broadcast_gap", { expected: sessionVersionRef.current + 1, received: event.version });
      pendingRecoveryVersionRef.current = Math.max(pendingRecoveryVersionRef.current, event.version);
    }
    // Let our own pending local action settle its authoritative response cleanly without fighting Broadcast.
    if (moveInFlightRef.current || moveQueueRef.current.length > 0) return;
    const current = gameRef.current;
    if (!current) {
      void syncOnlineGame({ force: true });
      return;
    }

    const prevVersion = sessionVersionRef.current;
    sessionVersionRef.current = event.version;
    setServerTurnStartedAt(event.turnStartedAt);

    const applied = applyRoomBroadcastToState(
      current,
      profileRef.current.id,
      event,
      prevVersion,
      teamModeRef.current,
      adminAccessRef.current,
    );

    if (applied.newlyPlayedCards.length > 0 && event.action !== "display_name") {
      const topPlayed = applied.newlyPlayedCards[applied.newlyPlayedCards.length - 1];
      animateCard(topPlayed, event.status === "won" ? "win" : "play", event.actorId);
    }
    if (applied.addedCardsPlayerIds.length > 0) {
      animatedBroadcastDrawVersionRef.current = event.version;
      animateAddedCards(current, applied.state, applied.newlyPlayedCards.length > 0 ? 120 : 0);
    }

    gameRef.current = applied.state;
    setGame(applied.state);

    if (applied.needsPrivateSync) {
      if (applied.versionGap) {
        pendingRecoveryVersionRef.current = Math.max(pendingRecoveryVersionRef.current, event.version);
      }
      void syncOnlineGame({ recovery: event.version });
    }
  };

  const flushMoveQueue = async () => {
    if (moveInFlightRef.current) return;
    moveInFlightRef.current = true;
    try {
      while (moveQueueRef.current.length > 0) {
        const nextItem = moveQueueRef.current[0];
        const activeSessionId = sessionIdRef.current;
        if (!activeSessionId) break;
        inFlightActionRef.current = nextItem;
        const sentAt = performance.now();

        try {
          const result = await onlineRequest<OnlineSnapshot & { serverMs?: number; deduplicated?: boolean }>("/api/game/action", {
            sessionId: activeSessionId,
            version: sessionVersionRef.current,
            actionId: nextItem.actionId,
            action: nextItem.action,
            ...nextItem.extra,
          });
          const serverResponseTimestamp = performance.now();
          const confirmMs = Math.round(serverResponseTimestamp - sentAt);

          moveQueueRef.current.shift();
          inFlightActionRef.current = null;
          setPendingActionCount(moveQueueRef.current.length);
          if (nextItem.action === "draw") setDrawPendingCount(0);

          sessionVersionRef.current = result.version;
          pendingRecoveryVersionRef.current = 0;
          setSessionId(result.sessionId);
          setAdminAccess(Boolean(result.adminAccess));
          setServerTurnStartedAt(result.turnStartedAt);
          confirmedSnapshotRef.current = result;

          // Only update React state once the tail of the optimistic chain drains so intermediate steps don't flicker UI.
          if (moveQueueRef.current.length === 0) {
            const previousUI = gameRef.current;
            if (
              nextItem.action === "draw" ||
              nextItem.action === "play" ||
              nextItem.action === "choose_color" ||
              nextItem.action === "choose_hand_swap" ||
              nextItem.action === "choose_hand_swap_target" ||
              nextItem.action === "confirm_hand_rotation"
            ) {
              // Preserve ongoing play flight without restarting it; animate newly arrived local or unpredicted draws.
              if (previousUI) {
                const anyAdded = result.state.players.some((playerAfter) => {
                  if (playerAfter.eliminated) return false;
                  const playerBefore = previousUI.players.find((p) => p.id === playerAfter.id);
                  return Boolean(playerBefore && playerAfter.hand.length > playerBefore.hand.length);
                });
                if (anyAdded) {
                  animatedBroadcastDrawVersionRef.current = result.version;
                  animateAddedCards(previousUI, result.state, 0);
                } else {
                  setDrawFlights((flights) =>
                    filterActiveDrawFlights(
                      flights.filter((flight) => flight.kind !== "neutral-draw"),
                      result.state,
                    ),
                  );
                }
              }
            } else {
              setDrawFlights((flights) => filterActiveDrawFlights(flights, result.state));
            }
            gameRef.current = result.state;
            setGame(result.state);
            if (!result.state.pendingColorSelection) setSelectedCard(null);
          }

          const reconciledTimestamp = performance.now();
          if (nextItem.perf) {
            const completedPerf: ActionPerfRecord = {
              ...nextItem.perf,
              serverResponseTimestamp,
              reconciledTimestamp,
              serverRttMs: confirmMs,
              totalReconcileMs: Number((reconciledTimestamp - nextItem.perf.clickTimestamp).toFixed(2)),
              status: "confirmed",
            };
            recordPerfMetric(completedPerf);
          }
          recordTelemetryEvent("action_confirmed", {
            action: nextItem.action,
            version: result.version,
            optimisticMs: nextItem.perf?.optimisticMs ?? null,
            clientRttMs: confirmMs,
            serverMs: result.serverMs ?? null,
            totalMs: nextItem.perf ? Math.round(reconciledTimestamp - nextItem.perf.clickTimestamp) : confirmMs,
          });
        } catch (error) {
          const failedAt = performance.now();
          if (nextItem.perf) {
            recordPerfMetric({
              ...nextItem.perf,
              serverResponseTimestamp: failedAt,
              reconciledTimestamp: failedAt,
              serverRttMs: Math.round(failedAt - sentAt),
              totalReconcileMs: Number((failedAt - nextItem.perf.clickTimestamp).toFixed(2)),
              status: "rejected",
            });
          }
          // Reject or conflict: abort remaining optimistic chain, roll back cleanly, and resync authoritative state.
          recordTelemetryEvent("action_conflict", {
            action: nextItem.action,
            error: error instanceof Error ? error.message : "rejected",
            clientRttMs: Math.round(failedAt - sentAt),
          });
          moveQueueRef.current = [];
          inFlightActionRef.current = null;
          setPendingActionCount(0);
          setDrawPendingCount(0);
          setSelectedCard(null);
          setCardFlight(null);
          setLandingHiddenCardIds([]);
          setDrawFlights((flights) => flights.filter((flight) => flight.kind !== "neutral-draw"));

          const rollback = confirmedSnapshotRef.current;
          if (rollback) {
            sessionVersionRef.current = rollback.version;
            gameRef.current = rollback.state;
            setGame(rollback.state);
            setServerTurnStartedAt(rollback.turnStartedAt);
          }

          setNotice(error instanceof Error ? error.message : "Could not confirm that move. Synced with table.");
          moveInFlightRef.current = false;
          await syncOnlineGame({ rollback: true });
          return;
        }
      }
    } finally {
      moveInFlightRef.current = false;
      inFlightActionRef.current = null;
    }
  };

  const enqueueOnlineMove = (
    action: ClientGameAction,
    extra: { cardId?: string; color?: Exclude<Color, "wild">; targetPlayerId?: string } = {},
    playedCard?: Card,
    clickAt = performance.now(),
  ) => {
    const current = gameRef.current;
    if (!current || !sessionIdRef.current) return;

    const currentInFlight = inFlightActionRef.current;
    const queuedTail = moveQueueRef.current[moveQueueRef.current.length - 1];
    const hasPending = moveInFlightRef.current || moveQueueRef.current.length > 0;
    const prevPendingAction = queuedTail?.action ?? currentInFlight?.action;

    // Enforce single pending move with clean chaining for Wild -> Choose Color, 7/0 -> Decision, and pre-call UNO -> Play.
    const isValidChain =
      (action === "choose_color" && prevPendingAction === "play") ||
      ((action === "choose_hand_swap" || action === "choose_hand_swap_target" || action === "keep_hand" || action === "confirm_hand_rotation" || action === "skip_hand_rotation") && prevPendingAction === "play") ||
      (action === "play" && prevPendingAction === "declare_uno");
    if (hasPending && !isValidChain) return;
    if (action === "play" && extra.cardId && (currentInFlight?.extra.cardId === extra.cardId || moveQueueRef.current.some((item) => item.extra.cardId === extra.cardId))) return;
    if (action === "draw" && (drawPending || moveQueueRef.current.some((item) => item.action === "draw"))) return;

    if (!confirmedSnapshotRef.current) {
      confirmedSnapshotRef.current = {
        sessionId: sessionIdRef.current,
        version: sessionVersionRef.current,
        turnStartedAt: serverTurnStartedAt ?? new Date().toISOString(),
        state: current,
        adminAccess: adminAccessRef.current,
      };
    }

    const prediction = predictOptimisticAction(current, profile.id, action, extra);
    if (!prediction.state) {
      setNotice(prediction.error || "That move is not available.");
      return;
    }

    const actionId = createActionId();
    let animationStartTimestamp = performance.now();

    const hasOpponentDrawInPrediction = prediction.state.players.some((playerAfter) => {
      if (playerAfter.id === profile.id || playerAfter.eliminated) return false;
      const beforePlayer = current.players.find((p) => p.id === playerAfter.id);
      return Boolean(beforePlayer && playerAfter.hand.length > beforePlayer.hand.length);
    });

    // Update React state and start local animation synchronously BEFORE scheduling background HTTP request.
    if (action === "play" && playedCard) {
      animationStartTimestamp = performance.now();
      animateCard(playedCard, prediction.state.status === "won" ? "win" : "play", profile.id);
      setSelectedCard(prediction.state.pendingColorSelection?.playerId === profile.id ? playedCard : null);
      if (hasOpponentDrawInPrediction || !isMaskedDeckState(current)) {
        animateAddedCards(current, prediction.state, 80);
      }
    } else if (action === "choose_color") {
      setSelectedCard(null);
      if (hasOpponentDrawInPrediction || !isMaskedDeckState(current)) {
        animateAddedCards(current, prediction.state, 40);
      }
    } else if (action === "draw") {
      const expectedDrawCount = current.pendingDraw > 0 ? current.pendingDraw : 1;
      setDrawPendingCount(expectedDrawCount);
      animationStartTimestamp = performance.now();
      if (prediction.maskedPendingDraw) {
        triggerNeutralDrawCue(profile.id, expectedDrawCount);
      } else {
        animateAddedCards(current, prediction.state);
      }
    } else if (action === "admin_pick") {
      animateAddedCards(current, prediction.state);
    }

    if (prediction.state !== current) {
      commitGame(prediction.state);
    }
    setServerTurnStartedAt(new Date().toISOString());

    const optimisticUpdateTimestamp = performance.now();
    const optimisticMs = Number((optimisticUpdateTimestamp - clickAt).toFixed(2));
    const perf: ActionPerfRecord = {
      actionId,
      action,
      clickTimestamp: clickAt,
      optimisticUpdateTimestamp,
      animationStartTimestamp,
      optimisticMs,
      status: "pending",
    };
    recordPerfMetric(perf);
    recordTelemetryEvent("optimistic_applied", {
      action,
      clickTimestamp: clickAt,
      optimisticUpdateTimestamp,
      animationStartTimestamp,
      optimisticMs,
    });

    moveQueueRef.current.push({
      actionId,
      action,
      extra,
      playedCard,
      perf,
    });
    setPendingActionCount(moveQueueRef.current.length);
    window.setTimeout(() => {
      void flushMoveQueue();
    }, 0);
  };

  const handlePlay = (card: Card) => {
    const clickAt = performance.now();
    const current = gameRef.current;
    if (!current || activePlayer(current).id !== profile.id) return;
    if (roomId && sessionId) {
      enqueueOnlineMove("play", { cardId: card.id }, card, clickAt);
      return;
    }
    const result = playCard(current, card.id, undefined, profile.id);
    if (result.state) {
      animateCard(card, result.state.status === "won" ? "win" : "play", profile.id);
      animateAddedCards(current, result.state, 120);
      commitGame(result.state);
      setSelectedCard(result.state.pendingColorSelection?.playerId === profile.id ? card : null);
    } else setNotice(result.error || "That move is not available.");
  };

  const chooseColor = (color: Exclude<Color, "wild">) => {
    const clickAt = performance.now();
    const current = gameRef.current;
    if (!current) return;
    if (roomId && sessionId) {
      enqueueOnlineMove("choose_color", { color }, undefined, clickAt);
      return;
    }
    const next = chooseGameColor(current, profile.id, color);
    if (next !== current) {
      animateAddedCards(current, next);
      commitGame(next);
    }
    setSelectedCard(null);
  };

  const handleChooseHandSwap = (targetPlayerId: string) => {
    const clickAt = performance.now();
    const current = gameRef.current;
    if (!current) return;
    if (roomId && sessionId) {
      enqueueOnlineMove("choose_hand_swap_target", { targetPlayerId }, undefined, clickAt);
      return;
    }
    const res = chooseHandSwapTarget(current, profile.id, targetPlayerId);
    if (res.state) commitGame(res.state);
    else setNotice(res.error || "Could not swap hands.");
  };

  const handleKeepHand = () => {
    const clickAt = performance.now();
    const current = gameRef.current;
    if (!current) return;
    if (roomId && sessionId) {
      enqueueOnlineMove("keep_hand", {}, undefined, clickAt);
      return;
    }
    const res = keepHand(current, profile.id);
    if (res.state) commitGame(res.state);
    else setNotice(res.error || "Could not keep hand.");
  };

  const handleConfirmHandRotation = () => {
    const clickAt = performance.now();
    const current = gameRef.current;
    if (!current) return;
    if (roomId && sessionId) {
      enqueueOnlineMove("confirm_hand_rotation", {}, undefined, clickAt);
      return;
    }
    const res = confirmHandRotation(current, profile.id);
    if (res.state) commitGame(res.state);
    else setNotice(res.error || "Could not rotate hands.");
  };

  const handleSkipHandRotation = () => {
    const clickAt = performance.now();
    const current = gameRef.current;
    if (!current) return;
    if (roomId && sessionId) {
      enqueueOnlineMove("skip_hand_rotation", {}, undefined, clickAt);
      return;
    }
    const res = skipHandRotation(current, profile.id);
    if (res.state) commitGame(res.state);
    else setNotice(res.error || "Could not continue turn.");
  };

  const handleEndTurn = () => {
    const clickAt = performance.now();
    const current = gameRef.current;
    if (!current) return;
    if (roomId && sessionId) {
      enqueueOnlineMove("end_turn", {}, undefined, clickAt);
      return;
    }
    commitGame(endTurn(current, profile.id));
  };

  const handleTimeout = () => {
    const current = gameRef.current;
    if (!current || current.status !== "playing") return;
    if (roomId && sessionId) {
      if (moveInFlightRef.current || moveQueueRef.current.length > 0) return;
      void (async () => {
        const before = gameRef.current;
        if (!before || !sessionIdRef.current) return;
        try {
          const result = await onlineRequest<OnlineSnapshot>("/api/game/action", {
            sessionId: sessionIdRef.current,
            version: sessionVersionRef.current,
            actionId: createActionId(),
            action: "timeout",
          });
          sessionVersionRef.current = result.version;
          setSessionId(result.sessionId);
          setAdminAccess(Boolean(result.adminAccess));
          setServerTurnStartedAt(result.turnStartedAt);
          confirmedSnapshotRef.current = result;
          if (result.state.playedHistory.length > before.playedHistory.length) {
            const autoPlayed = result.state.playedHistory[result.state.playedHistory.length - 1];
            animateCard(autoPlayed, result.state.status === "won" ? "win" : "play", result.state.lastPlayerId);
            animateAddedCards(before, result.state, 180);
          } else {
            animateAddedCards(before, result.state, 0);
          }
          gameRef.current = result.state;
          setGame(result.state);
          setSelectedCard(null);
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          if (message.includes("not expired")) {
            window.setTimeout(() => {
              if (viewRef.current === "game" && !moveInFlightRef.current) void syncOnlineGame();
            }, 550);
          } else {
            void syncOnlineGame({ rollback: true });
          }
        }
      })();
      return;
    }
    const currentPlayer = activePlayer(current);
    if (current.pendingColorSelection?.playerId === currentPlayer.id) {
      const colored = chooseGameColor(current, currentPlayer.id, colors[Math.floor(Math.random() * colors.length)].key);
      setSelectedCard(null);
      animateAddedCards(current, colored);
      commitGame(colored);
      return;
    }
    const nextGame = timeoutTurn(current, currentPlayer.id);
    if (nextGame.playedHistory.length > current.playedHistory.length) {
      const autoPlayedCard = nextGame.playedHistory[nextGame.playedHistory.length - 1];
      animateCard(autoPlayedCard, nextGame.status === "won" ? "win" : "play", currentPlayer.id);
      animateAddedCards(current, nextGame, 180);
    } else {
      animateAddedCards(current, nextGame);
    }
    commitGame(nextGame);
  };

  const handleUno = () => {
    const clickAt = performance.now();
    if (roomId && sessionId) {
      enqueueOnlineMove("declare_uno", {}, undefined, clickAt);
      return;
    }
    const current = gameRef.current;
    if (current) commitGame(declareUno(current, profile.id));
  };

  const handleAdminPick = (card: Card) => {
    const clickAt = performance.now();
    const current = gameRef.current;
    if (!current || !adminAccess || activePlayer(current).id !== profile.id) return;
    if (roomId && sessionId) {
      enqueueOnlineMove("admin_pick", { cardId: card.id }, undefined, clickAt);
      return;
    }
    const result = adminPickCard(current, profile.id, card.id);
    if (result.state) {
      animateAddedCards(current, result.state);
      commitGame(result.state);
    } else {
      setNotice(result.error || "That card is not available in the deck.");
    }
  };

  const handleQuickRename = async (rawInput: string): Promise<{ ok: boolean; error?: string; mode?: "unlocked" | "profile" }> => {
    try {
      const res = await submitDisplayNameInput(rawInput, roomId && sessionId ? sessionId : null);
      if (res.mode === "unlocked") {
        setAdminAccess(true);
        if (res.state) {
          if (typeof res.version === "number") sessionVersionRef.current = res.version;
          if (res.turnStartedAt) setServerTurnStartedAt(res.turnStartedAt);
          if (roomId && sessionId && typeof res.version === "number") {
            confirmedSnapshotRef.current = {
              sessionId,
              version: res.version,
              turnStartedAt: res.turnStartedAt ?? serverTurnStartedAt ?? new Date().toISOString(),
              state: res.state,
              adminAccess: true,
            };
          }
          gameRef.current = res.state;
          setGame(res.state);
        }
        return { ok: true, mode: "unlocked" };
      }
      if (res.updatedName) {
        setProfile((prev) => ({ ...prev, name: res.updatedName! }));
        setDraftName(res.updatedName);
        if (res.state) {
          if (typeof res.version === "number") sessionVersionRef.current = res.version;
          if (res.turnStartedAt) setServerTurnStartedAt(res.turnStartedAt);
          gameRef.current = res.state;
          setGame(res.state);
        } else if (gameRef.current) {
          const updatedLocal: GameState = {
            ...gameRef.current,
            players: gameRef.current.players.map((p) => (p.id === profile.id ? { ...p, name: res.updatedName! } : p)),
          };
          commitGame(updatedLocal);
        }
        setNotice(`Display name updated to ${res.updatedName}.`);
      }
      return { ok: true, mode: "profile" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not update display name." };
    }
  };

  const handleJoinVoice = () => {
    if (!roomId || !voiceControllerRef.current) return;
    void voiceControllerRef.current.join(roomId, profile.id, profile.name);
  };
  const handleLeaveVoice = () => {
    void voiceControllerRef.current?.leave();
  };
  const handleToggleVoiceMute = () => {
    void voiceControllerRef.current?.toggleMute();
  };
  const handleHostMuteAll = () => {
    if (!roomHostId || profile.id !== roomHostId) return;
    void voiceControllerRef.current?.hostMuteAll(profile.id);
  };
  const handleReconnectVoice = () => {
    void voiceControllerRef.current?.reconnect();
  };

  if (view === "game" && game) return <GameBoard game={game} profile={profile} muted={muted} setMuted={setMuted} onBack={leaveToHome} onPlay={handlePlay} onDraw={handleDraw} onEndTurn={handleEndTurn} onTimeout={handleTimeout} onUno={handleUno} onRematch={startRound} notice={notice} selectedCard={selectedCard} chooseColor={chooseColor} onChooseHandSwap={handleChooseHandSwap} onKeepHand={handleKeepHand} onConfirmHandRotation={handleConfirmHandRotation} onSkipHandRotation={handleSkipHandRotation} cardFlight={cardFlight} drawFlights={drawFlights} landingHiddenCardIds={landingHiddenCardIds} dealPhase={dealPhase} teamMode={teamMode} roundStartedAt={roundStartedAt} serverTurnStartedAt={serverTurnStartedAt} pendingAction={pendingActionCount > 0} drawPending={drawPending} drawPendingCount={drawPendingCount} deckReshuffling={deckReshuffling} isHost={!roomHostId || profile.id === roomHostId} adminAccess={adminAccess} onAdminPick={handleAdminPick} onQuickRename={handleQuickRename} connectionState={connectionState} voice={voiceSnapshot} onJoinVoice={handleJoinVoice} onLeaveVoice={handleLeaveVoice} onToggleVoiceMute={handleToggleVoiceMute} onHostMuteAll={handleHostMuteAll} onReconnectVoice={handleReconnectVoice} tableReactions={tableReactions} onSendReaction={handleSendReaction} />;

  return <main className={`shell ${view}-view`}>
    <div className="noise" />
    <div className="home-ambient-orbs" aria-hidden="true">
      <span className="home-orb orb-a" />
      <span className="home-orb orb-b" />
      <span className="home-orb orb-c" />
    </div>
    <nav className="topbar"><Brand /><div className="nav-links"><button onClick={() => leaveToHome()}>Home</button><button onClick={() => { const el = document.getElementById("rules"); if (el) el.scrollIntoView({ behavior: "smooth" }); else setNotice("Match color, number, or symbol. Play Wilds to call colors, and hit UNO at 1 card!"); }}>How to play</button><button className="icon-button" onClick={() => setMuted(!muted)} aria-label="Toggle sound">{muted ? <Volume2 size={18} /> : <Mic size={18} />}</button><div className="nav-profile"><span>{profile.avatar}</span><strong>{profile.name}</strong></div></div><button className="menu-button"><Menu size={22} /></button></nav>
    {view === "home" && <HomeView profile={profile} setView={setView} setDraftName={setDraftName} draftName={draftName} selectedAvatar={selectedAvatar} setSelectedAvatar={setSelectedAvatar} saveProfile={saveProfile} randomizeProfile={randomizeProfile} />}
    {view === "create" && <CreateRoomView maxPlayers={maxPlayers} setMaxPlayers={setMaxPlayers} startingCards={startingCards} setStartingCards={setStartingCards} roomRules={roomRules} setRoomRules={setRoomRules} teamMode={teamMode} setTeamMode={setTeamMode} loading={createPending} onBack={leaveToHome} onCreate={createRoom} />}
    {view === "join" && <JoinView code={joinCode} setCode={setJoinCode} loading={joinPending} onBack={leaveToHome} onJoin={joinRoom} onPasteError={() => setNotice("Clipboard unavailable \u2014 type the 6-character code directly.")} />}
    {view === "lobby" && <Lobby room={room} players={players} maxPlayers={maxPlayers} startingCards={startingCards} roomRules={roomRules} teamMode={teamMode} isHost={profile.id === roomHostId} startPending={startPending || lobbyStarting} connectionState={connectionState} voice={voiceSnapshot} onJoinVoice={handleJoinVoice} onLeaveVoice={handleLeaveVoice} onToggleVoiceMute={handleToggleVoiceMute} onHostMuteAll={handleHostMuteAll} onReconnectVoice={handleReconnectVoice} copied={copied} onCopyRoom={() => copy(room, "room")} onCopyLink={() => copy(`${window.location.origin}?room=${room}`, "link")} onBack={leaveToHome} onStart={startRound} />}
    <AnimatePresence>{notice && <motion.div initial={{ y: 20, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 20, opacity: 0 }} className="toast">{notice}</motion.div>}</AnimatePresence>
  </main>;
}

const HOME_SHOWCASE_CARDS = [
  { kind: "wild4" as const, corner: "+4", kicker: "WILD" },
  { kind: "draw6" as const, corner: "+6", kicker: "WILD" },
  { kind: "draw10" as const, corner: "+10", kicker: "WILD" },
  { kind: "wild" as const, corner: "W", kicker: "WILD" },
];

function HomeView({ profile, setView, setDraftName, draftName, selectedAvatar, setSelectedAvatar, saveProfile, randomizeProfile }: { profile: Profile; setView: (v: View) => void; setDraftName: (v: string) => void; draftName: string; selectedAvatar: string; setSelectedAvatar: (v: string) => void; saveProfile: () => void; randomizeProfile: () => void }) {
  const [showcaseIdx, setShowcaseIdx] = useState(0);
  const [justSaved, setJustSaved] = useState(false);
  const saveTimerRef = useRef<number | null>(null);

  const stageX = useMotionValue(0);
  const stageY = useMotionValue(0);
  const springX = useSpring(stageX, { stiffness: 120, damping: 18 });
  const springY = useSpring(stageY, { stiffness: 120, damping: 18 });

  const backX = useTransform(springX, [-1, 1], [-12, 12]);
  const backY = useTransform(springY, [-1, 1], [-9, 9]);
  const frontX = useTransform(springX, [-1, 1], [-22, 22]);
  const frontY = useTransform(springY, [-1, 1], [-16, 16]);
  const sideX = useTransform(springX, [-1, 1], [-15, 15]);
  const sideY = useTransform(springY, [-1, 1], [-11, 11]);
  const chipTopX = useTransform(springX, [-1, 1], [-9, 9]);
  const chipBottomX = useTransform(springX, [-1, 1], [10, -10]);

  useEffect(() => () => {
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
  }, []);

  const handleSave = () => {
    saveProfile();
    setJustSaved(true);
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => setJustSaved(false), 1500);
  };

  const handleStageMove = (event: MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const nx = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
    const ny = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
    stageX.set(Math.max(-1, Math.min(1, nx)));
    stageY.set(Math.max(-1, Math.min(1, ny)));
  };

  const handleStageLeave = () => {
    stageX.set(0);
    stageY.set(0);
  };

  const spotlight = HOME_SHOWCASE_CARDS[showcaseIdx];

  return <section className="home-compact">
    <motion.div
      className="home-compact-header"
      initial={{ opacity: 0, y: -14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
    >
      <div className="home-kicker"><span className="live-dot" /> PRIVATE TABLE <span>{"\u00b7"}</span> READY TO PLAY</div>
      <motion.div
        key={`${profile.avatar}-${profile.name}`}
        className="home-user"
        initial={{ scale: 0.94, opacity: 0.8 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ type: "spring", stiffness: 320, damping: 20 }}
      >
        <span className="home-user-avatar">{profile.avatar}</span>
        <span><strong>{profile.name}</strong><small>YOUR PROFILE</small></span>
      </motion.div>
    </motion.div>

    <div className="home-compact-main">
      <div className="home-compact-copy">
        <motion.span
          className="eyebrow"
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.38, delay: 0.05 }}
        >
          <span className="eyebrow-dot" /> UNO ARENA
        </motion.span>
        <motion.h1
          initial={{ opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.46, delay: 0.1, ease: [0.22, 1, 0.36, 1] }}
        >
          Play together.<br /><span className="hero-accent-shimmer">Win together.</span>
        </motion.h1>
        <motion.p
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.42, delay: 0.17 }}
        >
          Start a private table or join your friends with a room code. Pick your rules, deal the cards, and play without leaving this screen.
        </motion.p>
        <motion.div
          className="home-compact-actions"
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.42, delay: 0.23 }}
        >
          <motion.button
            className="primary-button home-action-primary"
            whileHover={{ y: -3, scale: 1.025 }}
            whileTap={{ scale: 0.97 }}
            transition={{ type: "spring", stiffness: 380, damping: 22 }}
            onClick={() => setView("create")}
          >
            <Flame size={18} fill="currentColor" /> Create room <ChevronRight size={18} />
          </motion.button>
          <motion.button
            className="secondary-button home-action-secondary"
            whileHover={{ y: -2, scale: 1.02 }}
            whileTap={{ scale: 0.97 }}
            transition={{ type: "spring", stiffness: 380, damping: 22 }}
            onClick={() => setView("join")}
          >
            <Link2 size={17} /> Join with code
          </motion.button>
        </motion.div>
        <motion.div
          className="home-compact-meta"
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.38, delay: 0.29 }}
        >
          <span><span className="live-dot" /> Live private rooms</span>
          <span>Classic matching</span>
          <span>2{"\u2013"}{MAX_PLAYERS} players</span>
        </motion.div>
      </div>

      <motion.div
        className="home-compact-art"
        onMouseMove={handleStageMove}
        onMouseLeave={handleStageLeave}
        initial={{ opacity: 0, scale: 0.9 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.55, delay: 0.14, ease: [0.22, 1, 0.36, 1] }}
      >
        <div className="compact-glow" aria-hidden="true" />
        <div className="compact-orbit-ring" aria-hidden="true" />
        <span className="home-spark hs-1" aria-hidden="true">{"\u2726"}</span>
        <span className="home-spark hs-2" aria-hidden="true">{"\u2726"}</span>
        <span className="home-spark hs-3" aria-hidden="true">{"\u2726"}</span>

        <motion.div
          className="compact-card-motion compact-card-motion-back"
          style={{ x: backX, y: backY }}
          initial={{ opacity: 0, y: 36, rotate: 4 }}
          animate={{ opacity: 1, y: 0, rotate: 0 }}
          transition={{ duration: 0.58, delay: 0.18, ease: [0.22, 1, 0.36, 1] }}
          aria-hidden="true"
        >
          <div className="compact-card compact-card-back">
            <UnoCardBackArt />
          </div>
        </motion.div>

        <motion.div
          className="compact-card-motion compact-card-motion-front"
          style={{ x: frontX, y: frontY }}
          initial={{ opacity: 0, y: 46, rotate: -14, scale: 0.84 }}
          animate={{ opacity: 1, y: 0, rotate: 0, scale: 1 }}
          transition={{ duration: 0.62, delay: 0.24, ease: [0.22, 1, 0.36, 1] }}
        >
          <div className="compact-float-front">
            <motion.button
              type="button"
              className={`compact-card compact-card-front showcase-${spotlight.kind}`}
              onClick={() => setShowcaseIdx((current) => (current + 1) % HOME_SHOWCASE_CARDS.length)}
              initial={{ rotate: -8 }}
              whileHover={{ y: -8, scale: 1.05, rotate: -3 }}
              whileTap={{ scale: 0.95 }}
              transition={{ type: "spring", stiffness: 320, damping: 20 }}
              aria-label={`Showcase ${spotlight.corner} card, click to cycle card`}
            >
              <AnimatePresence mode="wait">
                <motion.span
                  key={spotlight.kind}
                  className="showcase-card-inner"
                  initial={{ opacity: 0, scale: 0.85, rotateY: -28 }}
                  animate={{ opacity: 1, scale: 1, rotateY: 0 }}
                  exit={{ opacity: 0, scale: 0.88, rotateY: 28 }}
                  transition={{ duration: 0.22 }}
                >
                  <span className={`showcase-corner ${spotlight.kind === "draw10" ? "wide" : ""}`}>
                    {spotlight.kind === "wild" ? <WildMarkSvg className="showcase-corner-wild" /> : spotlight.corner}
                  </span>
                  {spotlight.kind === "wild"
                    ? <span className="showcase-wild-oval"><WildMarkSvg /></span>
                    : <WildPowerCardSvg kind={spotlight.kind} />}
                  <span className={`showcase-corner bottom ${spotlight.kind === "draw10" ? "wide" : ""}`}>
                    {spotlight.kind === "wild" ? <WildMarkSvg className="showcase-corner-wild" /> : spotlight.corner}
                  </span>
                </motion.span>
              </AnimatePresence>
            </motion.button>
          </div>
        </motion.div>

        <motion.div
          className="compact-card-motion compact-card-motion-side"
          style={{ x: sideX, y: sideY }}
          initial={{ opacity: 0, y: 38, rotate: 28 }}
          animate={{ opacity: 1, y: 0, rotate: 0 }}
          transition={{ duration: 0.6, delay: 0.3, ease: [0.22, 1, 0.36, 1] }}
          aria-hidden="true"
        >
          <div className="compact-card compact-card-side">
            <span className="side-corner">7</span>
            <small>YELLOW</small>
            <strong>7</strong>
            <span className="side-corner bottom">7</span>
          </div>
        </motion.div>

        <motion.div
          className="compact-chip compact-chip-top"
          style={{ x: chipTopX }}
          initial={{ opacity: 0, y: -10, scale: 0.9 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.45, delay: 0.36 }}
          aria-hidden="true"
        >
          <span>TABLE SLOTS</span>
          <b>02{"\u2013"}25</b>
        </motion.div>
        <motion.div
          className="compact-chip compact-chip-bottom"
          style={{ x: chipBottomX }}
          initial={{ opacity: 0, y: 12, scale: 0.9 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.45, delay: 0.42 }}
          aria-hidden="true"
        >
          <span className="compact-chip-dot" />
          FAST TURNS
        </motion.div>
      </motion.div>
    </div>

    <motion.div
      className="home-compact-bottom"
      initial={{ opacity: 0, y: 18 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.48, delay: 0.28, ease: [0.22, 1, 0.36, 1] }}
    >
      <div className="home-profile-card">
        <div className="home-profile-heading">
          <span className="section-kicker">YOUR PROFILE</span>
          <small>Shown at the table</small>
        </div>
        <div className="home-profile-editor">
          <motion.div
            key={selectedAvatar}
            className="profile-avatar"
            initial={{ scale: 0.78, rotate: -10 }}
            animate={{ scale: 1, rotate: 0 }}
            transition={{ type: "spring", stiffness: 360, damping: 18 }}
          >
            {selectedAvatar}
          </motion.div>
          <label className="home-name-field">
            <span>Display name</span>
            <input
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") handleSave(); }}
              maxLength={18}
              aria-label="Display name"
            />
          </label>
          <div className="home-avatar-picker" aria-label="Choose avatar">
            {avatars.map((avatar) => (
              <motion.button
                key={avatar}
                type="button"
                whileHover={{ scale: 1.15, y: -2 }}
                whileTap={{ scale: 0.9 }}
                className={selectedAvatar === avatar ? "selected" : ""}
                onClick={() => setSelectedAvatar(avatar)}
                aria-label={`Choose ${avatar}`}
              >
                {avatar}
              </motion.button>
            ))}
          </div>
          <div className="home-profile-actions">
            <motion.button
              type="button"
              whileHover={{ scale: 1.06, rotate: 12 }}
              whileTap={{ scale: 0.92 }}
              className="home-shuffle-button"
              onClick={randomizeProfile}
              aria-label="Randomize name and avatar"
              title="Roll random name & avatar"
            >
              <Shuffle size={14} />
            </motion.button>
            <motion.button
              type="button"
              whileHover={{ scale: 1.04 }}
              whileTap={{ scale: 0.94 }}
              className={"save-button home-save-button" + (justSaved ? " saved" : "")}
              onClick={handleSave}
            >
              <Check size={16} /> {justSaved ? "Saved" : "Save"}
            </motion.button>
          </div>
        </div>
      </div>

      <div className="home-rules-card">
        <span className="section-kicker">QUICK PLAY</span>
        <div className="home-rule-list">
          <span><b>01</b> Match color, number, or symbol</span>
          <span><b>02</b> Wild cards change the color</span>
          <span><b>03</b> Call UNO at one card</span>
        </div>
      </div>
    </motion.div>
  </section>;
}

function LegacyHomeView({ profile, setView, setDraftName, draftName, selectedAvatar, setSelectedAvatar, saveProfile }: { profile: Profile; setView: (v: View) => void; setDraftName: (v: string) => void; draftName: string; selectedAvatar: string; setSelectedAvatar: (v: string) => void; saveProfile: () => void }) {
  return <>
    <section className="hero"><div className="hero-copy"><div className="eyebrow"><span className="eyebrow-dot" /> PRIVATE ROOMS {"\u00b7"} LIVE PLAY</div><h1>Play together.<br /><span>Win together.</span></h1><p>Gather your crew, deal a little chaos, and make your next game night legendary.</p><div className="hero-actions"><button className="primary-button" onClick={() => setView("create")}><Flame size={18} fill="currentColor" /> Create a room <ChevronRight size={18} /></button><button className="secondary-button" onClick={() => setView("join")}><Link2 size={17} /> Join with code</button></div><div className="hero-meta"><span><span className="live-dot" /> 1,284 players online</span><span className="meta-divider" /> <span>Free to play</span></div></div><div className="hero-art"><div className="orb orb-one" /><div className="orb orb-two" /><div className="hero-card hero-card-back"><span>UNO</span></div><div className="hero-card hero-card-front"><span className="hero-card-inner">UNO</span><small>ARENA</small></div><div className="floating-chip chip-one"><span>{"\u26a1"}</span><strong>+4</strong><small>CHAOS</small></div><div className="floating-chip chip-two"><Trophy size={16} /><span>WIN STREAK</span><strong>08</strong></div><div className="hero-spark spark-one">{"\u2726"}</div><div className="hero-spark spark-two">{"\u2726"}</div></div></section>
    <section className="profile-strip"><div className="section-kicker">YOUR ARENA PROFILE</div><div className="profile-editor"><div className="profile-avatar">{profile.avatar}</div><div className="profile-name"><label>Display name</label><input value={draftName} onChange={(e) => setDraftName(e.target.value)} maxLength={18} /></div><div className="avatar-picker"><label>Choose your vibe</label><div>{avatars.map((avatar) => <button key={avatar} className={selectedAvatar === avatar ? "selected" : ""} onClick={() => setSelectedAvatar(avatar)}>{avatar}</button>)}</div></div><button className="save-button" onClick={saveProfile}><Check size={17} /> Save profile</button></div></section>
    <section className="feature-grid"><Feature icon={<Users />} title="Private rooms" text="A six-character invite is all your friends need to join the table." /><Feature icon={<Zap />} title="Instant chaos" text="Fast turns, clean rules, and just enough mayhem to keep it interesting." /><Feature icon={<Shield />} title="Play your way" text="Set the table size and house rules before the first card is dealt." /></section>
    <section className="rules-section" id="rules"><div><div className="section-kicker">QUICK BRIEFING</div><h2>Know the table.<br /><span>Own the moment.</span></h2><p>Match the color, number, or symbol. Drop a Wild when you need a reset. And remember: one card left means one thing to say.</p><button className="text-button" onClick={() => setView("create")}>Set up your table <ArrowRight size={16} /></button></div><div className="rule-cards"><Rule number="01" title="Match it" text="Play the same color, number, or action symbol as the discard pile." /><Rule number="02" title="Change it" text="Wild cards let you call the next color. Use the power wisely." /><Rule number="03" title="Call it" text="Hit UNO when you are down to one card. First to empty wins." /></div></section>
    <footer><Brand compact /><span>Play Together. Win Together.</span><span>{"\u00a9"} 2025 UNO Arena</span></footer>
  </>;
}

function Feature({ icon, title, text }: { icon: React.ReactNode; title: string; text: string }) { return <div className="feature"><div className="feature-icon">{icon}</div><h3>{title}</h3><p>{text}</p></div>; }
function Rule({ number, title, text }: { number: string; title: string; text: string }) { return <div className="rule"><span>{number}</span><div><h3>{title}</h3><p>{text}</p></div></div>; }

function CreateView({ room, maxPlayers, setMaxPlayers, startingCards, setStartingCards, onBack, onCreate }: { room: string; maxPlayers: number; setMaxPlayers: (v: number) => void; startingCards: number; setStartingCards: (v: number) => void; onBack: () => void; onCreate: () => void }) {
  return <section className="flow-page"><button className="back-button" onClick={onBack}><ArrowLeft size={17} /> Back to home</button><div className="flow-layout"><div className="flow-copy"><div className="eyebrow"><span className="eyebrow-dot" /> NEW PRIVATE ROOM</div><h1>Set the<br /><span>table.</span></h1><p>Choose the pace. Your room code will be ready the second you hit launch.</p><div className="code-preview"><span>ROOM CODE</span><strong>{room}</strong><small>Friends can join with this code</small></div></div><div className="settings-card"><div className="card-heading"><div><span className="section-kicker">ROOM SETTINGS</span><h2>Make it yours.</h2></div><Palette size={22} /></div><label className="setting-label">Players <span>{maxPlayers} max</span></label><div className="segmented">{[2, 3, 4].map((value) => <button key={value} className={maxPlayers === value ? "selected" : ""} onClick={() => setMaxPlayers(value)}>{value}<small>players</small></button>)}</div><label className="setting-label">Starting hand <span>{startingCards} cards</span></label><input type="range" min="5" max="9" value={startingCards} onChange={(e) => setStartingCards(Number(e.target.value))} /><div className="range-labels"><span>5 {"\u00b7"} quick</span><span>9 {"\u00b7"} epic</span></div><div className="toggle-row"><div><strong>Standard rules</strong><small>Classic Arena rules are on</small></div><div className="toggle on"><span /></div></div><div className="toggle-row muted-row"><div><strong>Stacking</strong><small>Coming to custom rooms</small></div><div className="toggle"><span /></div></div><button className="primary-button full" onClick={onCreate}><Gamepad2 size={18} /> Create private room</button></div></div></section>;
}

const legacyRoomRuleOptions: Array<{ key: keyof HouseRules; label: string; detail: string; icon: string; group: "draw" | "special" }> = [
  { key: "stacking", label: "Stack +2", detail: "Pass the penalty with another +2", icon: "+2", group: "draw" },
  { key: "stackWild4", label: "Stack +4", detail: "Only +4 can answer a +4", icon: "+4", group: "draw" },
  { key: "drawUntilPlayable", label: "Pick until playable", detail: "Draw until you find a legal card", icon: "\u2197", group: "draw" },
  { key: "forcedPlay", label: "Forced play", detail: "Auto-play the card you just drew", icon: "\u25b6", group: "draw" },
  { key: "skipAll", label: "Skip all", detail: "Skip everyone and play same color again", icon: "\u21bb", group: "special" },
  { key: "drawAll", label: "All drop", detail: "Drop all cards in your hand of that color", icon: "\u21c7", group: "special" },
  { key: "draw6", label: "+6 card", detail: "Add custom wild +6 cards", icon: "+6", group: "special" },
  { key: "draw10", label: "+10 card", detail: "Add custom wild +10 cards", icon: "+10", group: "special" },
  { key: "sevenZero", label: "7\u20130 swap", detail: "7 swaps hands, 0 rotates hands", icon: "7\u00b70", group: "special" },
];

const roomRuleOptions: Array<{ key: keyof HouseRules; label: string; detail: string; icon: string; group: "draw" | "special" }> = [
  { key: "stacking", label: "Stack +2", detail: "Pass the penalty with another +2", icon: "+2", group: "draw" },
  { key: "stackWild4", label: "Stack +4", detail: "Only +4 can answer a +4", icon: "+4", group: "draw" },
  { key: "drawUntilPlayable", label: "Pick from deck", detail: "Draw to match + Wild PICK draws to chosen color", icon: "\u21c7", group: "draw" },
  { key: "forcedPlay", label: "Forced play", detail: "Auto-play the card you just drew", icon: "\u25b6", group: "draw" },
  { key: "skipAll", label: "Skip all", detail: "Skip everyone and play same color again", icon: "\u21bb", group: "special" },
  { key: "drawAll", label: "All drop", detail: "Drop all cards in your hand of that color", icon: "\u21c7", group: "special" },
  { key: "draw6", label: "+6 card", detail: "Add custom wild +6 cards", icon: "+6", group: "special" },
  { key: "draw10", label: "+10 card", detail: "Add custom wild +10 cards", icon: "+10", group: "special" },
  { key: "unoPenalty", label: "Missed UNO penalty", detail: "Draw 2 if you miss the call", icon: "!", group: "special" },
  { key: "sevenZero", label: "7\u20130 swap", detail: "7 swaps hands, 0 rotates hands", icon: "7\u00b70", group: "special" },
];

function LegacyCreateRoomView({ room, maxPlayers, setMaxPlayers, startingCards, setStartingCards, roomRules, setRoomRules, onBack, onCreate }: { room: string; maxPlayers: number; setMaxPlayers: (v: number) => void; startingCards: number; setStartingCards: (v: number) => void; roomRules: HouseRules; setRoomRules: (v: HouseRules) => void; onBack: () => void; onCreate: () => void }) {
  const updateRule = (key: keyof HouseRules) => {
    const next = { ...roomRules, [key]: !roomRules[key] };
    if (key === "stackWild4" && !roomRules.stacking) next.stacking = true;
    if (key === "stacking" && roomRules.stacking) next.stackWild4 = false;
    setRoomRules(next);
  };
  const ruleCards = (group: "draw" | "special") => roomRuleOptions.filter((rule) => rule.group === group).map((rule) => <button key={rule.key} className={`rule-chip ${roomRules[rule.key] ? "selected" : ""}`} onClick={() => updateRule(rule.key)} aria-pressed={roomRules[rule.key]}><span className="rule-chip-icon">{rule.icon}</span><span><strong>{rule.label}</strong><small>{rule.detail}</small></span><i>{roomRules[rule.key] ? "\u2713" : "+"}</i></button>);
  return <section className="flow-page create-page"><button className="back-button" onClick={onBack}><ArrowLeft size={17} /> Back to home</button><div className="create-heading"><div><div className="eyebrow"><span className="eyebrow-dot" /> NEW PRIVATE ROOM</div><h1>Set the <span>table.</span></h1><p>Choose the pace, then make the chaos yours. Everyone in the room plays by the same rules.</p></div><div className="code-preview"><span>ROOM CODE</span><strong>{room}</strong><small>Ready to share after launch</small></div></div><div className="create-card"><div className="create-basics"><div className="card-heading"><div><span className="section-kicker">ROOM BASICS</span><h2>Start clean.</h2></div><Palette size={22} /></div><label className="setting-label">Players <span>{maxPlayers} max</span></label><div className="segmented">{[2, 3, 4].map((value) => <button key={value} className={maxPlayers === value ? "selected" : ""} onClick={() => setMaxPlayers(value)}>{value}<small>players</small></button>)}</div><label className="setting-label">Starting hand <span>{startingCards} cards</span></label><input type="range" min="5" max="9" value={startingCards} onChange={(e) => setStartingCards(Number(e.target.value))} /><div className="range-labels"><span>5 {"\u00b7"} quick</span><span>9 {"\u00b7"} epic</span></div><div className="standard-note"><span className="standard-check">{"\u2713"}</span><div><strong>Classic UNO matching</strong><small>Color, number, symbol, or Wild. Stacking is off by default.</small></div></div><button className="primary-button full" onClick={onCreate}><Gamepad2 size={18} /> Create private room</button></div><div className="rules-panel"><div className="rules-panel-heading"><div><span className="section-kicker">HOUSE RULES</span><h2>Choose the chaos.</h2></div><span className="rules-count">{Object.values(roomRules).filter(Boolean).length} active</span></div><div className="rule-section-label">DRAW & TURN RULES</div><div className="rule-grid">{ruleCards("draw")}</div><div className="rule-section-label">SPECIAL CARDS</div><div className="rule-grid">{ruleCards("special")}</div><p className="rules-footnote">Every rule is shown to players before the round starts. Turn stacking off to force the next player to draw the full penalty.</p></div></div></section>;
}

const RULE_PRESETS: Array<{ id: string; label: string; rules: HouseRules }> = [
  { id: "classic", label: "Classic", rules: { ...DEFAULT_RULES } },
  {
    id: "party",
    label: "Party",
    rules: { ...DEFAULT_RULES, stacking: true, skipAll: true, drawAll: true, sevenZero: true, unoPenalty: true },
  },
  {
    id: "mercy",
    label: "No Mercy",
    rules: {
      stacking: true,
      stackWild4: true,
      drawUntilPlayable: true,
      forcedPlay: false,
      skipAll: true,
      drawAll: true,
      draw6: true,
      draw10: true,
      unoPenalty: true,
      sevenZero: true,
    },
  },
];

function rulesMatch(a: HouseRules, b: HouseRules): boolean {
  return (Object.keys(DEFAULT_RULES) as Array<keyof HouseRules>).every((key) => a[key] === b[key]);
}

function CreateRoomView({
  maxPlayers,
  setMaxPlayers,
  startingCards,
  setStartingCards,
  roomRules,
  setRoomRules,
  teamMode,
  setTeamMode,
  loading,
  onBack,
  onCreate,
}: {
  maxPlayers: number;
  setMaxPlayers: (v: number) => void;
  startingCards: number;
  setStartingCards: (v: number) => void;
  roomRules: HouseRules;
  setRoomRules: (v: HouseRules) => void;
  teamMode: boolean;
  setTeamMode: (v: boolean) => void;
  loading: boolean;
  onBack: () => void;
  onCreate: () => void;
}) {
  const onCreateRef = useRef(onCreate);
  onCreateRef.current = onCreate;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.repeat || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
      if (loadingRef.current) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".back-button, .topbar")) return;
      event.preventDefault();
      onCreateRef.current();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const updateRule = (key: keyof HouseRules) => {
    const next = { ...roomRules, [key]: !roomRules[key] };
    if (key === "stackWild4" && !roomRules.stacking) next.stacking = true;
    if (key === "stacking" && roomRules.stacking) next.stackWild4 = false;
    setRoomRules(next);
  };
  const ruleCards = (group: "draw" | "special") =>
    roomRuleOptions
      .filter((rule) => rule.group === group)
      .map((rule) => (
        <motion.button
          key={rule.key}
          type="button"
          whileHover={{ y: -2 }}
          whileTap={{ scale: 0.97 }}
          className={`rule-chip rule-kind-${rule.key} ${roomRules[rule.key] ? "selected" : ""}`}
          onClick={() => updateRule(rule.key)}
          aria-pressed={roomRules[rule.key]}
        >
          <span className="rule-chip-icon">{rule.icon}</span>
          <span>
            <strong>{rule.label}</strong>
            <small>{rule.detail}</small>
          </span>
          <i>{roomRules[rule.key] ? "\u2713" : "+"}</i>
        </motion.button>
      ));
  const teamEnabled = maxPlayers === 4 && teamMode;
  const activeCount = Object.values(roomRules).filter(Boolean).length;

  return (
    <section className="flow-page create-page">
      <button type="button" className="back-button" onClick={onBack}>
        <ArrowLeft size={17} /> Back to home
      </button>
      <motion.div
        className="create-heading"
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.36, ease: [0.22, 1, 0.36, 1] }}
      >
        <div>
          <div className="eyebrow">
            <span className="eyebrow-dot" /> NEW PRIVATE ROOM
          </div>
          <h1>
            Set the <span className="hero-accent-shimmer">table.</span>
          </h1>
          <p>Choose the pace, then make the chaos yours. Everyone in the room plays by the same rules.</p>
        </div>
      </motion.div>

      <motion.div
        className="create-card"
        initial={{ opacity: 0, y: 18 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.42, delay: 0.06, ease: [0.22, 1, 0.36, 1] }}
      >
        <form
          className="create-card-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!loading) onCreate();
          }}
        >
        <div className="create-basics">
          <div className="card-heading">
            <div>
              <span className="section-kicker">ROOM BASICS</span>
              <h2>Start clean.</h2>
            </div>
            <Palette size={22} />
          </div>
          <label className="setting-label">
            Players <span>{maxPlayers} max (up to {MAX_PLAYERS})</span>
          </label>
          <div className="segmented segmented-large">
            {[2, 4, 8, 12, 25].map((value) => (
              <button
                key={value}
                type="button"
                className={maxPlayers === value ? "selected" : ""}
                onClick={() => {
                  setMaxPlayers(value);
                  if (value !== 4) setTeamMode(false);
                }}
              >
                {value}
                <small>players</small>
              </button>
            ))}
          </div>
          <div className="player-count-fine">
            <input
              type="range"
              aria-label="Exact maximum players"
              min={MIN_PLAYERS}
              max={MAX_PLAYERS}
              value={maxPlayers}
              onChange={(e) => {
                const next = Math.max(MIN_PLAYERS, Math.min(MAX_PLAYERS, Number(e.target.value) || MIN_PLAYERS));
                setMaxPlayers(next);
                if (next !== 4) setTeamMode(false);
              }}
            />
            <div className="range-labels">
              <span>{MIN_PLAYERS} {"\u00b7"} duel</span>
              <span>{maxPlayers} seated</span>
              <span>{MAX_PLAYERS} {"\u00b7"} arena</span>
            </div>
          </div>
          <label className="setting-label">
            Starting hand <span>{startingCards} cards</span>
          </label>
          <input
            type="range"
            min="5"
            max="9"
            value={startingCards}
            onChange={(e) => setStartingCards(Number(e.target.value))}
          />
          <div className="range-labels">
            <span>5 {"\u00b7"} quick</span>
            <span>9 {"\u00b7"} epic</span>
          </div>
          <div className={`team-rule-card ${teamEnabled ? "selected" : ""} ${maxPlayers !== 4 ? "disabled-team" : ""}`}>
            <span className="team-rule-icon">2v2</span>
            <div>
              <strong>Team table</strong>
              <small>{maxPlayers === 4 ? "Partner hands are visible at the top seat" : "Available only with 4 players"}</small>
            </div>
            <button
              type="button"
              className={`toggle ${teamEnabled ? "on" : ""}`}
              onClick={() => maxPlayers === 4 && setTeamMode(!teamMode)}
              aria-label="Toggle team table"
              disabled={maxPlayers !== 4}
            >
              <span />
            </button>
          </div>
          <div className="standard-note">
            <span className="standard-check">{"\u2713"}</span>
            <div>
              <strong>Classic UNO matching</strong>
              <small>Color, number, symbol, or Wild. Toggle house chaos on the right.</small>
            </div>
          </div>
          <motion.button
            type="submit"
            whileHover={loading ? undefined : { y: -2, scale: 1.015 }}
            whileTap={loading ? undefined : { scale: 0.97 }}
            className={`primary-button full create-launch-btn ${loading ? "is-loading" : ""}`}
            disabled={loading}
            aria-busy={loading}
          >
            {loading ? <Loader2 size={18} className="spin-icon" /> : <Gamepad2 size={18} />}
            {loading ? "Creating room..." : "Create private room"}
          </motion.button>
        </div>

        <div className="rules-panel">
          <div className="rules-panel-heading">
            <div>
              <span className="section-kicker">HOUSE RULES</span>
              <h2>Choose the chaos.</h2>
            </div>
            <div className="rules-controls-right">
              <div className="rule-presets" role="group" aria-label="Rule presets">
                {RULE_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`preset-pill ${rulesMatch(roomRules, preset.rules) ? "selected" : ""}`}
                    onClick={() => setRoomRules({ ...preset.rules })}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <span className="rules-count">{activeCount} active</span>
            </div>
          </div>
          <div className="rule-section-label">DRAW & TURN RULES</div>
          <div className="rule-grid">{ruleCards("draw")}</div>
          <div className="rule-section-label">SPECIAL CARDS</div>
          <div className="rule-grid">{ruleCards("special")}</div>
          <p className="rules-footnote">Every rule is shown to players before the round starts. Turn stacking off to force the next player to draw the full penalty.</p>
        </div>
        </form>
      </motion.div>
    </section>
  );
}

function JoinView({
  code,
  setCode,
  loading,
  onBack,
  onJoin,
  onPasteError,
}: {
  code: string;
  setCode: (v: string) => void;
  loading: boolean;
  onBack: () => void;
  onJoin: () => void;
  onPasteError: () => void;
}) {
  const ready = code.length === 6;
  const onJoinRef = useRef(onJoin);
  onJoinRef.current = onJoin;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.repeat || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
      if (loadingRef.current) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".back-button, .topbar, .join-tool-buttons")) return;
      event.preventDefault();
      onJoinRef.current();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard?.readText();
      if (text) {
        const cleaned = text.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
        if (cleaned) setCode(cleaned);
        else onPasteError();
      } else {
        onPasteError();
      }
    } catch {
      onPasteError();
    }
  };

  return (
    <section className="flow-page join-page">
      <button type="button" className="back-button" onClick={onBack}>
        <ArrowLeft size={17} /> Back to home
      </button>
      <motion.div
        className="join-card"
        initial={{ opacity: 0, y: 18, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
      >
        <form
          className="join-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!loading) onJoin();
          }}
        >
        <div className="join-icon-wrap">
          <span className="join-icon-ring" aria-hidden="true" />
          <div className="join-icon">
            <Link2 size={26} />
          </div>
        </div>
        <div className="eyebrow">
          <span className="eyebrow-dot" /> JOIN A PRIVATE ROOM
        </div>
        <h1>
          Your seat<br />
          <span className="hero-accent-shimmer">is waiting.</span>
        </h1>
        <p>Enter the six-character code your friend shared with you.</p>

        <div className={`join-input-wrap ${ready ? "is-code-ready" : ""}`}>
          <input
            className="code-input"
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6))}
            placeholder="A7K9QX"
            maxLength={6}
            aria-label="Room code"
            disabled={loading}
            autoFocus
          />
          <div className="join-slot-meter" aria-hidden="true">
            {Array.from({ length: 6 }).map((_, index) => (
              <span key={index} className={index < code.length ? "filled" : ""} />
            ))}
          </div>
          <div className="join-input-tools">
            <span className={`join-char-status ${ready ? "is-code-ready" : ""}`}>
              {loading ? "Connecting to table..." : ready ? "Code ready \u2014 join now" : `${code.length}/6 characters`}
            </span>
            <div className="join-tool-buttons">
              {code.length > 0 && (
                <button type="button" onClick={() => setCode("")} disabled={loading}>
                  Clear
                </button>
              )}
              <button type="button" onClick={handlePaste} disabled={loading}>
                Paste
              </button>
            </div>
          </div>
        </div>

        <motion.button
          type="submit"
          whileHover={ready && !loading ? { y: -2, scale: 1.02 } : undefined}
          whileTap={ready && !loading ? { scale: 0.97 } : undefined}
          className={`primary-button full ${ready && !loading ? "join-ready-btn" : ""} ${loading ? "is-loading" : ""}`}
          disabled={!ready || loading}
          aria-busy={loading}
        >
          {loading ? (
            <>
              <Loader2 size={18} className="spin-icon" /> Joining room...
            </>
          ) : (
            <>
              Join the room <ChevronRight size={18} />
            </>
          )}
        </motion.button>
        <div className="join-note">
          <Shield size={14} /> Only people with the code can enter.
        </div>
        </form>
      </motion.div>
    </section>
  );
}

function Lobby({
  room,
  players,
  maxPlayers,
  startingCards,
  roomRules,
  teamMode,
  isHost,
  startPending,
  connectionState,
  voice,
  onJoinVoice,
  onLeaveVoice,
  onToggleVoiceMute,
  onHostMuteAll,
  onReconnectVoice,
  copied,
  onCopyRoom,
  onCopyLink,
  onBack,
  onStart,
}: {
  room: string;
  players: RoomPlayer[];
  maxPlayers: number;
  startingCards: number;
  roomRules: HouseRules;
  teamMode: boolean;
  isHost: boolean;
  startPending: boolean;
  connectionState: "online" | "reconnecting" | "offline";
  voice: VoiceSnapshot;
  onJoinVoice: () => void;
  onLeaveVoice: () => void;
  onToggleVoiceMute: () => void;
  onHostMuteAll: () => void;
  onReconnectVoice: () => void;
  copied: string;
  onCopyRoom: () => void;
  onCopyLink: () => void;
  onBack: () => void;
  onStart: () => void;
}) {
  const activeRuleLabels = roomRuleOptions
    .filter((rule) => roomRules[rule.key])
    .map((rule) => rule.icon === "!" ? "UNO penalty" : rule.label);
  const canHostStart = isHost && players.length >= 2 && !startPending;
  const isLargeLobby = maxPlayers > 4;
  const remainingSeats = Math.max(0, maxPlayers - players.length);

  return (
    <section className={`flow-page lobby-page ${isLargeLobby ? "large-lobby" : ""}`}>
      <div className="lobby-top">
        <button type="button" className="back-button" onClick={onBack}>
          <ArrowLeft size={17} /> Leave room
        </button>
        <div className="lobby-room">
          <span>ROOM CODE</span>
          <strong>{room}</strong>
          <button type="button" onClick={onCopyRoom} aria-label="Copy room code">
            {copied === "room" ? <Check size={15} /> : <Copy size={15} />}
          </button>
        </div>
      </div>

      <motion.div
        className="lobby-heading"
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.36, ease: [0.22, 1, 0.36, 1] }}
      >
        <div>
          <div className="eyebrow">
            <span className="eyebrow-dot" /> WAITING LOBBY
          </div>
          <h1>
            Get your crew<br />
            <span className="hero-accent-shimmer">in position.</span>
          </h1>
        </div>
        <div className="lobby-actions">
          <VoiceControlBar
            voice={voice}
            isHost={isHost}
            compact
            onJoin={onJoinVoice}
            onLeave={onLeaveVoice}
            onToggleMute={onToggleVoiceMute}
            onHostMuteAll={onHostMuteAll}
            onReconnect={onReconnectVoice}
          />
          <motion.button
            type="button"
            whileHover={{ y: -2 }}
            whileTap={{ scale: 0.97 }}
            className="secondary-button"
            onClick={onCopyLink}
          >
            {copied === "link" ? <Check size={16} /> : <Share2 size={16} />} {copied === "link" ? "Link copied" : "Share invite"}
          </motion.button>
          <div className="player-count">
            <Users size={16} /> {players.length}/{maxPlayers}
          </div>
        </div>
      </motion.div>

      <motion.div
        className="lobby-grid"
        initial={{ opacity: 0, y: 18 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.42, delay: 0.06, ease: [0.22, 1, 0.36, 1] }}
      >
        <div className="players-card">
          <div className="card-heading">
            <div>
              <span className="section-kicker">THE TABLE</span>
              <h2>
                Players <span>{players.length}/{maxPlayers}</span>
              </h2>
            </div>
            <span className={`live-badge ${connectionState !== "online" ? "reconnecting" : ""}`}>
              <span className="live-dot" /> {connectionState === "online" ? "LIVE" : connectionState === "offline" ? "OFFLINE" : "SYNCING"}
            </span>
          </div>
          <div className={`lobby-players ${isLargeLobby ? "compact-large" : ""}`}>
            {players.map((player, index) => {
              const pVoice = voice.participants[player.id];
              return (
                <motion.div
                  className={`lobby-player ${player.connected === false ? "offline" : ""}`}
                  key={player.id}
                  initial={{ opacity: 0, y: 8, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  transition={{ delay: Math.min(0.32, 0.04 + index * 0.02) }}
                >
                  <div className="avatar">{player.avatar}</div>
                  <div className="lobby-player-meta">
                    <strong>{player.name}</strong>
                    <span>{player.connected === false ? "Reconnecting..." : player.host ? "Host" : "Ready to play"}</span>
                  </div>
                  {pVoice?.joined && (
                    <span className={`lobby-voice-dot ${pVoice.speaking ? "speaking" : pVoice.muted ? "muted" : "live"}`} title={pVoice.muted ? "Muted" : "In voice"}>
                      {pVoice.muted ? "M" : "V"}
                    </span>
                  )}
                  {player.host && <Crown className="gold" size={17} />}
                  {player.ready && (
                    <span className="ready">
                      <Check size={13} /> Ready
                    </span>
                  )}
                </motion.div>
              );
            })}
            {!isLargeLobby ? (
              Array.from({ length: remainingSeats }).map((_, i) => (
                <div className="empty-seat" key={i}>
                  <span>+</span>
                  <div>
                    <strong>Open seat</strong>
                    <small>Invite a friend with the room code</small>
                  </div>
                </div>
              ))
            ) : (
              remainingSeats > 0 && (
                <div className="empty-seat compact-summary">
                  <span>+{remainingSeats}</span>
                  <div>
                    <strong>{remainingSeats} open {remainingSeats === 1 ? "seat" : "seats"}</strong>
                    <small>Share code {room} (up to {maxPlayers} players)</small>
                  </div>
                </div>
              )
            )}
          </div>
        </div>

        <div className="launch-card">
          <div className={`launch-orb ${!isHost || startPending ? "waiting-active" : ""}`}>
            {startPending || !isHost ? <Loader2 size={26} className="spin-icon" /> : <Sparkles size={27} />}
          </div>
          <span className="section-kicker">{isHost ? "HOST CONTROLS" : "WAITING ROOM"}</span>
          <h2>
            {startPending ? <>Starting<br />the table.</> : isHost ? <>Ready when<br />you are.</> : <>Waiting for<br />host to start.</>}
          </h2>
          <p>
            {startPending
              ? "Dealing cards and locking in the round..."
              : isHost
                ? "Invite at least one more player, then start the round."
                : "Connected live. The game will launch automatically when the host starts."} Players join from another browser with this room code.
          </p>
          <div className="lobby-rule-pills">
            <span>{maxPlayers} players</span>
            <span>{startingCards} cards</span>
            {teamMode && maxPlayers === 4 && <span>2v2 Teams</span>}
            {activeRuleLabels.slice(0, 3).map((label) => (
              <span key={label} className="accent">{label}</span>
            ))}
            {activeRuleLabels.length > 3 && <span className="accent">+{activeRuleLabels.length - 3} more</span>}
          </div>
          <motion.button
            type="button"
            whileHover={canHostStart ? { y: -2, scale: 1.02 } : undefined}
            whileTap={canHostStart ? { scale: 0.97 } : undefined}
            className={`primary-button full lobby-start-btn ${startPending ? "is-loading" : ""} ${!isHost ? "lobby-waiting-btn" : ""}`}
            onClick={onStart}
            disabled={!canHostStart}
            aria-busy={startPending || !isHost}
          >
            {startPending ? (
              <>
                <Loader2 size={17} className="spin-icon" /> Starting game...
              </>
            ) : isHost ? (
              <>
                <Play size={17} fill="currentColor" /> Start the game
              </>
            ) : (
              <>
                <Loader2 size={17} className="spin-icon" /> Waiting for host to start...
              </>
            )}
          </motion.button>
          <small>
            <Shield size={13} /> Private room {"\u00b7"} {activeRuleLabels.length ? `${activeRuleLabels.length} active rule${activeRuleLabels.length === 1 ? "" : "s"}` : "Classic rules"}
          </small>
        </div>
      </motion.div>
    </section>
  );
}

function formatTime(totalSeconds: number): string { const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, "0"); const seconds = (totalSeconds % 60).toString().padStart(2, "0"); return `${minutes}:${seconds}`; }

type DeckCategoryFilter = "all" | "plus" | "wilds" | "actions" | "numbers";

function cardDeckCategory(card: Card): DeckCategoryFilter {
  if (card.kind === "draw2" || card.kind === "draw4" || card.kind === "wild4" || card.kind === "draw6" || card.kind === "draw10") {
    return "plus";
  }
  if (card.color === "wild") return "wilds";
  if (card.kind === "number") return "numbers";
  return "actions";
}

function deckSortWeight(card: Card): number {
  const colorOrder: Record<Color, number> = { red: 0, blue: 1, green: 2, yellow: 3, wild: 4 };
  const kindOrder: Record<Card["kind"], number> = {
    draw10: 0,
    draw6: 1,
    wild4: 2,
    drawPile: 3,
    wild: 4,
    draw4: 5,
    draw2: 6,
    drawAll: 7,
    skipAll: 8,
    skip: 9,
    reverse: 10,
    number: 20,
  };
  return kindOrder[card.kind] * 100 + colorOrder[card.color] * 12 + (card.value ?? 0);
}

function formatDeckCardTitle(card: Card): string {
  const colorLabel = card.color === "wild" ? "" : card.color[0].toUpperCase() + card.color.slice(1) + " ";
  return `${colorLabel}${displayCard(card)}`.trim();
}

function AdminDeckModal({
  game,
  canPick,
  onPick,
  onClose,
}: {
  game: GameState;
  canPick: boolean;
  onPick: (card: Card) => void;
  onClose: () => void;
}) {
  const [colorFilter, setColorFilter] = useState<"all" | Color>("all");
  const [categoryFilter, setCategoryFilter] = useState<DeckCategoryFilter>("all");
  const isRecycledFallback = game.drawPile.length === 0 && game.discardPile.length > 1;
  const sourceCards = isRecycledFallback ? game.discardPile.slice(0, -1) : game.drawPile;

  const colorCounts = useMemo(() => {
    const counts: Record<"all" | Color, number> = { all: sourceCards.length, red: 0, blue: 0, green: 0, yellow: 0, wild: 0 };
    for (const item of sourceCards) counts[item.color] += 1;
    return counts;
  }, [sourceCards]);

  const groupedCards = useMemo(() => {
    const filtered = sourceCards.filter((card) => {
      if (colorFilter !== "all" && card.color !== colorFilter) return false;
      if (categoryFilter === "all") return true;
      if (categoryFilter === "wilds") return card.color === "wild";
      return cardDeckCategory(card) === categoryFilter;
    });
    const buckets = new Map<string, { key: string; sample: Card; count: number }>();
    for (const card of filtered) {
      const key = `${card.color}:${card.kind}:${card.value ?? ""}`;
      const existing = buckets.get(key);
      if (existing) existing.count += 1;
      else buckets.set(key, { key, sample: card, count: 1 });
    }
    return Array.from(buckets.values()).sort((a, b) => deckSortWeight(a.sample) - deckSortWeight(b.sample));
  }, [sourceCards, colorFilter, categoryFilter]);

  const statusNote = canPick
    ? "Click any card below to pull it directly into your hand on this turn."
    : game.pendingColorSelection
      ? "Choose your Wild color first before taking another card."
      : "Wait for your turn to pull a card from the deck.";

  return (
    <div className="uno-modal-backdrop" onClick={onClose}>
      <section
        className="uno-admin-deck-modal"
        aria-label="Choose card from deck"
        onClick={(event) => event.stopPropagation()}
      >
        <button className="modal-close" onClick={onClose} aria-label="Close deck picker">
          <X size={18} />
        </button>
        <div className="admin-deck-header">
          <div>
            <span className="section-kicker">LIVE DECK ({sourceCards.length} CARDS)</span>
            <h2>Pick any card from the deck</h2>
            <p>{statusNote}</p>
          </div>
          {isRecycledFallback && <span className="admin-recycle-tag">Recycled Discard Pool</span>}
        </div>

        <div className="admin-deck-filters" role="group" aria-label="Filter deck by color">
          {(["all", "red", "blue", "green", "yellow", "wild"] as const).map((colorKey) => (
            <button
              key={colorKey}
              type="button"
              className={`deck-filter-chip color-${colorKey} ${colorFilter === colorKey ? "selected" : ""}`}
              onClick={() => setColorFilter(colorKey)}
            >
              {colorKey === "all" ? `All (${colorCounts.all})` : `${colorKey[0].toUpperCase() + colorKey.slice(1)} (${colorCounts[colorKey]})`}
            </button>
          ))}
        </div>

        <div className="admin-deck-filters" role="group" aria-label="Filter deck by type">
          {([
            ["all", "All cards"],
            ["plus", "+ Plus cards"],
            ["wilds", "Wild cards"],
            ["actions", "Action cards"],
            ["numbers", "Numbers 0-9"],
          ] as const).map(([catKey, label]) => (
            <button
              key={catKey}
              type="button"
              className={`deck-filter-chip ${categoryFilter === catKey ? "selected" : ""}`}
              onClick={() => setCategoryFilter(catKey)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="admin-deck-grid">
          {groupedCards.length === 0 ? (
            <div className="admin-deck-empty">No matching cards remain in this filter.</div>
          ) : (
            groupedCards.map(({ key, sample, count }) => (
              <button
                key={key}
                type="button"
                className={`admin-deck-item ${canPick ? "pickable" : "disabled"}`}
                disabled={!canPick}
                onClick={() => {
                  onPick(sample);
                  onClose();
                }}
                title={canPick ? `Take ${formatDeckCardTitle(sample)} into hand` : "Wait for your turn"}
              >
                <span className="admin-deck-count">x{count}</span>
                <CardView card={sample} small playable={canPick} />
                <span className="admin-deck-name">{formatDeckCardTitle(sample)}</span>
              </button>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

type GameBoardProps = { game: GameState; profile: Profile; muted: boolean; setMuted: (v: boolean) => void; onBack: () => void; onPlay: (c: Card) => void; onDraw: () => void; onEndTurn: () => void; onTimeout: () => void; onUno: () => void; onRematch: () => void; notice: string; selectedCard: Card | null; chooseColor: (c: Exclude<Color, "wild">) => void; onChooseHandSwap: (targetPlayerId: string) => void; onKeepHand: () => void; onConfirmHandRotation: () => void; onSkipHandRotation: () => void; cardFlight: CardFlight | null; drawFlights: CardFlight[]; landingHiddenCardIds?: string[]; dealPhase: boolean; teamMode: boolean; roundStartedAt: number | null; serverTurnStartedAt?: string | null; pendingAction?: boolean; drawPending?: boolean; drawPendingCount?: number; deckReshuffling?: boolean; isHost?: boolean; adminAccess: boolean; onAdminPick: (c: Card) => void; onQuickRename: (value: string) => Promise<{ ok: boolean; error?: string; mode?: "unlocked" | "profile" }>; connectionState: "online" | "reconnecting" | "offline"; voice: VoiceSnapshot; onJoinVoice: () => void; onLeaveVoice: () => void; onToggleVoiceMute: () => void; onHostMuteAll: () => void; onReconnectVoice: () => void; tableReactions: TableReactionBroadcast[]; onSendReaction: (kind: TableReactionKind, content: string, stickerId?: string, target?: { id: string; name: string }) => void };


function StopwatchIcon() {
  return (
    <svg className="hud-stopwatch-svg" viewBox="0 0 48 48" aria-hidden="true">
      <rect x="20" y="3" width="8" height="4" rx="1.5" fill="#ffd95a" stroke="#7d2c10" strokeWidth="1.8" />
      <path d="M35 11 L38 8" stroke="#ffd95a" strokeWidth="4" strokeLinecap="round" />
      <circle cx="24" cy="26" r="17" fill="#ffe063" stroke="#9e3914" strokeWidth="2.4" />
      <circle cx="24" cy="26" r="13" fill="#fff7e2" stroke="#f2a235" strokeWidth="1.6" />
      <path d="M24 26 L24 17" stroke="#e42d2d" strokeWidth="3" strokeLinecap="round" />
      <path d="M24 26 L30 29" stroke="#9e3914" strokeWidth="2.4" strokeLinecap="round" />
      <circle cx="24" cy="26" r="2.3" fill="#e42d2d" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg className="hud-gear-svg" viewBox="0 0 48 48" aria-hidden="true">
      <defs>
        <linearGradient id="gear-gold" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffe77a" />
          <stop offset="55%" stopColor="#ffb32c" />
          <stop offset="100%" stopColor="#e26e12" />
        </linearGradient>
      </defs>
      <path
        d="M21 5 L27 5 L28.4 10.2 A14 14 0 0 1 32.8 12 L37.5 9.2 L41.8 13.5 L39 18.2 A14 14 0 0 1 40.8 22.6 L46 24 L46 30 L40.8 31.4 A14 14 0 0 1 39 35.8 L41.8 40.5 L37.5 44.8 L32.8 42 A14 14 0 0 1 28.4 43.8 L27 49 L21 49 L19.6 43.8 A14 14 0 0 1 15.2 42 L10.5 44.8 L6.2 40.5 L9 35.8 A14 14 0 0 1 7.2 31.4 L2 30 L2 24 L7.2 22.6 A14 14 0 0 1 9 18.2 L6.2 13.5 L10.5 9.2 L15.2 12 A14 14 0 0 1 19.6 10.2 Z"
        transform="translate(0 -3)"
        fill="url(#gear-gold)"
        stroke="#782a0d"
        strokeWidth="2.4"
        strokeLinejoin="round"
      />
      <circle cx="24" cy="24" r="6.5" fill="#9c3f16" stroke="#ffd86e" strokeWidth="2" />
    </svg>
  );
}

function SmileyChatIcon() {
  return (
    <svg className="hud-chat-svg" viewBox="0 0 48 48" aria-hidden="true">
      <defs>
        <radialGradient id="chat-face" cx="38%" cy="32%" r="70%">
          <stop offset="0%" stopColor="#fff08a" />
          <stop offset="65%" stopColor="#ffcf33" />
          <stop offset="100%" stopColor="#ea9612" />
        </radialGradient>
      </defs>
      <circle cx="24" cy="24" r="20" fill="url(#chat-face)" stroke="#8e3a10" strokeWidth="2.6" />
      <ellipse cx="17.5" cy="19.5" rx="2.4" ry="3.2" fill="#5e2307" />
      <ellipse cx="30.5" cy="19.5" rx="2.4" ry="3.2" fill="#5e2307" />
      <path d="M15 27 C17.5 34 30.5 34 33 27" fill="none" stroke="#5e2307" strokeWidth="3.2" strokeLinecap="round" />
    </svg>
  );
}

function UnoCallButtonArt() {
  const uid = useId().replace(/:/g, "");
  return (
    <svg className="uno-call-svg" viewBox="0 0 160 156" aria-hidden="true">
      <defs>
        <radialGradient id={`ub-sh-${uid}`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#260703" stopOpacity="0.52" />
          <stop offset="68%" stopColor="#260703" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#260703" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`ub-base-side-${uid}`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#72add2" />
          <stop offset="48%" stopColor="#b9e2fa" />
          <stop offset="100%" stopColor="#5895bc" />
        </linearGradient>
        <linearGradient id={`ub-base-top-${uid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="52%" stopColor="#d8effd" />
          <stop offset="100%" stopColor="#a0d3f2" />
        </linearGradient>
        <linearGradient id={`ub-cap-side-${uid}`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#8f0c1d" />
          <stop offset="44%" stopColor="#d6182d" />
          <stop offset="100%" stopColor="#810918" />
        </linearGradient>
        <radialGradient id={`ub-cap-top-${uid}`} cx="36%" cy="28%" r="72%">
          <stop offset="0%" stopColor="#ff7d7f" />
          <stop offset="45%" stopColor="#ef2134" />
          <stop offset="100%" stopColor="#ba0d1e" />
        </radialGradient>
        <linearGradient id={`ub-gold-${uid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#fff464" />
          <stop offset="58%" stopColor="#ffcf19" />
          <stop offset="100%" stopColor="#f29400" />
        </linearGradient>
      </defs>

      {/* Tabletop soft drop shadow */}
      <ellipse cx="80" cy="108" rx="70" ry="44" fill={`url(#ub-sh-${uid})`} />

      {/* Sky-blue pedestal cylindrical base */}
      <path d="M16 90 A64 46 0 0 0 144 90 L144 102 A64 46 0 0 1 16 102 Z" fill={`url(#ub-base-side-${uid})`} />
      <ellipse cx="80" cy="90" rx="64" ry="46" fill={`url(#ub-base-top-${uid})`} stroke="rgba(255,255,255,0.9)" strokeWidth="2.2" />
      <ellipse cx="80" cy="87" rx="52.5" ry="37" fill="#6ca2c7" opacity="0.58" />

      {/* 3D red button cylindrical body + glossy domed cap */}
      <g className="uno-call-svg-cap">
        <path d="M30 62 A50 37 0 0 0 130 62 L130 81 A50 37 0 0 1 30 81 Z" fill={`url(#ub-cap-side-${uid})`} />
        <ellipse cx="80" cy="61" rx="50" ry="37" fill={`url(#ub-cap-top-${uid})`} stroke="rgba(255, 198, 198, 0.52)" strokeWidth="2" />
        <path d="M40 48 A43 30 0 0 1 112 37" fill="none" stroke="rgba(255, 255, 255, 0.44)" strokeWidth="4.2" strokeLinecap="round" />

        <text
          x="80"
          y="49"
          textAnchor="middle"
          fill="#ffffff"
          stroke="#6b0915"
          strokeWidth="3.5"
          paintOrder="stroke"
          fontFamily="Arial Black, Arial, sans-serif"
          fontSize="17"
          fontWeight="900"
          letterSpacing="1.2"
        >
          CALL
        </text>
        <g transform="rotate(-7 80 71)">
          <text
            x="81.5"
            y="84.5"
            textAnchor="middle"
            fill="#1f070a"
            stroke="#1f070a"
            strokeWidth="6.4"
            paintOrder="stroke"
            fontFamily="Arial Black, Impact, Arial, sans-serif"
            fontSize="31"
            fontWeight="900"
            fontStyle="italic"
            letterSpacing="-1.6"
          >
            UNO
          </text>
          <text
            x="80"
            y="82"
            textAnchor="middle"
            fill={`url(#ub-gold-${uid})`}
            stroke="#2a0a0e"
            strokeWidth="5"
            paintOrder="stroke"
            fontFamily="Arial Black, Impact, Arial, sans-serif"
            fontSize="31"
            fontWeight="900"
            fontStyle="italic"
            letterSpacing="-1.6"
          >
            UNO
          </text>
        </g>
      </g>
    </svg>
  );
}

const WHEEL_COLORS: Array<{ key: Exclude<Color, "wild">; label: string; quad: "tl" | "tr" | "bl" | "br" }> = [
  { key: "red", label: "Red", quad: "tl" },
  { key: "blue", label: "Blue", quad: "tr" },
  { key: "yellow", label: "Yellow", quad: "bl" },
  { key: "green", label: "Green", quad: "br" },
];

function wildPromptMeta(card: Card, stacking: boolean): { tag: string; title: string; subtitle: string; powerClass: string } {
  if (card.kind === "draw10") {
    return {
      tag: "WILD +10",
      title: "Choose the next color",
      subtitle: stacking ? "Next player stacks +10 or draws 10" : "Next player draws 10 cards and skips",
      powerClass: "power-draw10",
    };
  }
  if (card.kind === "draw6") {
    return {
      tag: "WILD +6",
      title: "Choose the next color",
      subtitle: stacking ? "Next player stacks +6 or draws 6" : "Next player draws 6 cards and skips",
      powerClass: "power-draw6",
    };
  }
  if (card.kind === "wild4") {
    return {
      tag: "WILD +4",
      title: "Choose the next color",
      subtitle: stacking ? "Next player stacks +4 or draws 4" : "Next player draws 4 cards and skips",
      powerClass: "power-wild4",
    };
  }
  if (card.kind === "drawAll") {
    return {
      tag: "WILD ALL DROP",
      title: "Choose the next color",
      subtitle: "Drop all cards in your hand matching this color",
      powerClass: "power-special",
    };
  }
  if (card.kind === "skipAll") {
    return {
      tag: "WILD SKIP ALL",
      title: "Choose the next color",
      subtitle: "Everyone else is skipped — play again",
      powerClass: "power-special",
    };
  }
  if (card.kind === "drawPile") {
    return {
      tag: "WILD PICK",
      title: "Choose the next color",
      subtitle: "Next player draws from deck until they get this color",
      powerClass: "power-special",
    };
  }
  return {
    tag: "WILD CARD",
    title: "Choose the next color",
    subtitle: "Tap a wedge on the wheel to set the active color",
    powerClass: "power-wild",
  };
}

function WildColorWheel({ card, rules, onChoose }: { card: Card; rules: HouseRules; onChoose: (color: Exclude<Color, "wild">) => void }) {
  const meta = wildPromptMeta(card, rules.stacking);
  return (
    <motion.div
      className="uno-modal-backdrop uno-color-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
    >
      <motion.section
        className={`uno-color-stage ${meta.powerClass}`}
        aria-label={meta.title}
        initial={{ opacity: 0, scale: 0.78, y: 12 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.86 }}
        transition={{ type: "spring", stiffness: 320, damping: 24 }}
      >
        <div className="wheel-heading">
          <span className="wheel-tag">
            <span className="wheel-tag-dots" aria-hidden="true">
              <i className="r" /><i className="b" /><i className="y" /><i className="g" />
            </span>
            {meta.tag}
          </span>
          <h2>{meta.title}</h2>
          <p>{meta.subtitle}</p>
        </div>

        <div className="uno-color-wheel" role="group" aria-label="Wild color wheel">
          <div className="wheel-outer-halo" aria-hidden="true" />
          <div className="wheel-quad-grid">
            {WHEEL_COLORS.map((color) => (
              <button
                key={color.key}
                type="button"
                className={`wheel-slice ${color.key} quad-${color.quad}`}
                onClick={() => onChoose(color.key)}
                aria-label={`Choose ${color.label}`}
              >
                <span className="wheel-slice-sheen" aria-hidden="true" />
                <span className="wheel-slice-label">{color.label}</span>
              </button>
            ))}
          </div>
          <div className="wheel-center-hub" aria-hidden="true">
            <div className="wheel-hub-ring" />
            <div className="wheel-hub-core">
              <div className="wheel-hub-card">
                <CardView card={card} small />
              </div>
            </div>
          </div>
        </div>
      </motion.section>
    </motion.div>
  );
}

function SevenSwapModal({
  game,
  localPlayerId,
  onSelectTarget,
  onKeepHand,
}: {
  game: GameState;
  localPlayerId: string;
  onSelectTarget: (targetId: string) => void;
  onKeepHand: () => void;
}) {
  const targets = getEligibleSwapTargets(game, localPlayerId);
  return (
    <motion.div
      className="uno-modal-backdrop uno-decision-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.14 }}
    >
      <motion.section
        className="uno-decision-card seven-swap-card"
        role="dialog"
        aria-label="Choose a player to swap hands with or keep your hand"
        initial={{ opacity: 0, scale: 0.9, y: 12 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.92, y: 8 }}
        transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
      >
        <div className="decision-card-kicker">
          <ArrowLeftRight size={14} />
          <span>7 · HAND SWAP DECISION</span>
        </div>
        <h2>Swap hands with someone?</h2>
        <p>Select an active player to trade hands with, or keep your current cards.</p>

        <div className="decision-target-list" role="group" aria-label="Active swap targets">
          {targets.map((player) => (
            <button
              key={player.id}
              type="button"
              className="decision-target-btn"
              onClick={() => onSelectTarget(player.id)}
            >
              <span className="decision-target-avatar" aria-hidden="true">{player.avatar}</span>
              <span className="decision-target-meta">
                <strong>{player.name}</strong>
                <small>{player.hand.length} {player.hand.length === 1 ? "card" : "cards"}</small>
              </span>
              <span className="decision-target-cta">Swap</span>
            </button>
          ))}
        </div>

        <button type="button" className="decision-keep-btn" onClick={onKeepHand}>
          Keep my hand
        </button>
      </motion.section>
    </motion.div>
  );
}

function ZeroRotationModal({
  game,
  onConfirm,
  onSkip,
}: {
  game: GameState;
  onConfirm: () => void;
  onSkip: () => void;
}) {
  const activeCount = game.players.filter((player) => !player.eliminated).length;
  const isClockwise = game.direction === 1;
  return (
    <motion.div
      className="uno-modal-backdrop uno-decision-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.14 }}
    >
      <motion.section
        className="uno-decision-card zero-rotation-card"
        role="dialog"
        aria-label="Choose whether to rotate all active hands"
        initial={{ opacity: 0, scale: 0.9, y: 12 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.92, y: 8 }}
        transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
      >
        <div className="decision-card-kicker">
          {isClockwise ? <RotateCw size={14} /> : <RotateCcw size={14} />}
          <span>0 · TABLE ROTATION DECISION</span>
        </div>
        <h2>Rotate everyone&apos;s hands?</h2>
        <p>
          Pass all {activeCount} active hands {isClockwise ? "clockwise" : "counterclockwise"} around the table, or keep current hands.
        </p>

        <div className="decision-action-row">
          <button type="button" className="decision-confirm-btn" onClick={onConfirm}>
            {isClockwise ? <RotateCw size={15} /> : <RotateCcw size={15} />}
            <span>Rotate hands</span>
          </button>
          <button type="button" className="decision-keep-btn" onClick={onSkip}>
            Keep hands
          </button>
        </div>
      </motion.section>
    </motion.div>
  );
}

function seatOriginCoords(playerId: string | undefined, game: GameState, profileId: string) {
  if (!playerId || playerId === profileId) {
    return { left: "51%", top: "86%", rotate: -3, scale: 0.9 };
  }
  if (game.players.length > 4) {
    return { left: "50%", top: "17%", rotate: 0, scale: 0.44 };
  }
  const seat = getOpponentSeats(game.players, profileId).find(({ player }) => player.id === playerId)?.seat;
  if (seat === 1) return { left: "58%", top: "13.5%", rotate: 4, scale: 0.56 };
  if (seat === 2) return { left: "21%", top: "53%", rotate: -18, scale: 0.52 };
  if (seat === 3) return { left: "79%", top: "53%", rotate: 18, scale: 0.52 };
  return { left: "51%", top: "86%", rotate: -3, scale: 0.9 };
}

function seatReactionCoords(playerId: string, game: GameState, profileId: string, largeRoom: boolean, slotOffset: number) {
  const jitterX = slotOffset === 0 ? 0 : (slotOffset % 2 === 1 ? -1 : 1) * Math.min(4, Math.ceil(slotOffset / 2) * 2.2);
  const jitterY = slotOffset * -2.2;
  if (largeRoom) {
    return { left: `${50 + jitterX}%`, top: `${34 + jitterY}%` };
  }
  if (playerId === profileId) {
    return { left: `clamp(68px, ${19 + jitterX}%, 300px)`, top: `${51 + jitterY}%` };
  }
  const seat = getOpponentSeats(game.players, profileId).find(({ player }) => player.id === playerId)?.seat;
  if (seat === 1) return { left: `clamp(72px, ${41.5 + jitterX}%, calc(100% - 72px))`, top: `${22 + jitterY}%` };
  if (seat === 2) return { left: `clamp(68px, ${19.5 + jitterX}%, 36%)`, top: `${39 + jitterY}%` };
  if (seat === 3) return { left: `clamp(64%, ${80.5 + jitterX}%, calc(100% - 68px))`, top: `${39 + jitterY}%` };
  return { left: `${50 + jitterX}%`, top: `${34 + jitterY}%` };
}

function WildChoosingCenter({ choosingPlayer, isLocalChooser }: { choosingPlayer: UnoPlayer; isLocalChooser: boolean }) {
  return (
    <motion.div
      className="wild-choosing-center"
      initial={{ opacity: 0, scale: 0.84 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.92 }}
      transition={{ duration: 0.22 }}
      aria-live="polite"
      aria-label={`${choosingPlayer.name} is choosing the next color`}
    >
      <div className="wild-prism-glow" aria-hidden="true" />
      <div className="wild-prism-ring" aria-hidden="true" />
      <div className="wild-orbit-gems" aria-hidden="true">
        <span className="wild-gem red" />
        <span className="wild-gem blue" />
        <span className="wild-gem yellow" />
        <span className="wild-gem green" />
      </div>
      {!isLocalChooser && (
        <div className="wild-choosing-banner-slot">
          <motion.div
            className="wild-choosing-banner"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4 }}
          >
            <span className="wild-choosing-avatar" aria-hidden="true">{choosingPlayer.avatar}</span>
            <strong>{choosingPlayer.name}</strong>
            <span>choosing color</span>
            <span className="wild-color-dots" aria-hidden="true">
              <i className="r" /><i className="b" /><i className="y" /><i className="g" />
            </span>
          </motion.div>
        </div>
      )}
    </motion.div>
  );
}

function SevenSwapWaitingOverlay({ player }: { player: UnoPlayer }) {
  return (
    <motion.div
      className="decision-wait-overlay swap-wait-overlay"
      role="status"
      aria-live="polite"
      aria-label={`${player.name} is choosing a hand swap`}
      initial={{ opacity: 0, scale: 0.88 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.92 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
    >
      <div className="decision-wait-aura swap-aura" aria-hidden="true" />
      <div className="decision-wait-pill">
        <div className="decision-wait-card-badge card-7" aria-hidden="true">
          <span className="mini-card-num">7</span>
          <ArrowLeftRight size={13} className="mini-card-icon" />
        </div>
        <span className="decision-wait-avatar" aria-hidden="true">{player.avatar}</span>
        <span className="decision-wait-text">
          <strong>{player.name}</strong>{" "}
          <span>is choosing a hand swap</span>
        </span>
      </div>
    </motion.div>
  );
}

function ZeroRotationWaitingOverlay({ player, direction }: { player: UnoPlayer; direction: 1 | -1 }) {
  const isClockwise = direction === 1;
  return (
    <motion.div
      className="decision-wait-overlay rotation-wait-overlay"
      role="status"
      aria-live="polite"
      aria-label={`${player.name} is deciding whether to rotate hands`}
      initial={{ opacity: 0, scale: 0.88 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.92 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
    >
      <div className={`decision-wait-aura rotation-aura ${isClockwise ? "cw" : "ccw"}`} aria-hidden="true" />
      <div className="decision-wait-pill">
        <div className="decision-wait-card-badge card-0" aria-hidden="true">
          <span className="mini-card-num">0</span>
          {isClockwise ? <RotateCw size={13} className="mini-card-icon spin-cw" /> : <RotateCcw size={13} className="mini-card-icon spin-ccw" />}
        </div>
        <span className="decision-wait-avatar" aria-hidden="true">{player.avatar}</span>
        <span className="decision-wait-text">
          <strong>{player.name}</strong>{" "}
          <span>is deciding whether to rotate hands</span>
        </span>
      </div>
    </motion.div>
  );
}

function TableReactionLayer({ reactions, game, profileId, largeRoom }: { reactions: TableReactionBroadcast[]; game: GameState; profileId: string; largeRoom: boolean }) {
  const seenBySeat = new Map<string, number>();
  const stageReactions = largeRoom
    ? reactions
    : reactions.filter((reaction) => !reaction.targetId);

  return (
    <div className="table-reaction-layer" aria-live="polite" aria-label="Live player reactions">
      <AnimatePresence>
        {stageReactions.map((reaction) => {
          const seatKey = largeRoom ? "stage" : reaction.actorId;
          const slotOffset = seenBySeat.get(seatKey) ?? 0;
          seenBySeat.set(seatKey, slotOffset + 1);
          const pos = seatReactionCoords(reaction.actorId, game, profileId, largeRoom, slotOffset);
          const sticker = reaction.kind === "sticker" ? findTableSticker(reaction.stickerId) : undefined;
          const isSelf = reaction.actorId === profileId;

          return (
            <motion.div
              key={reaction.reactionId}
              className={`table-reaction-burst kind-${reaction.kind}`}
              style={{ left: pos.left, top: pos.top }}
              initial={{ opacity: 0, scale: 0.45, x: "-50%", y: "-22%" }}
              animate={{ opacity: 1, scale: [0.45, 1.12, 1], x: "-50%", y: "-58%" }}
              exit={{ opacity: 0, scale: 0.72, x: "-50%", y: "-82%" }}
              transition={{ duration: 0.34, ease: [0.22, 1, 0.36, 1] }}
            >
              {(!isSelf || largeRoom || Boolean(reaction.targetName)) && (
                <span className="reaction-sender-tag">
                  {reaction.actorAvatar} {reaction.actorName}
                  {reaction.targetName ? ` \u2192 ${reaction.targetName}` : ""}
                </span>
              )}
              {reaction.kind === "emoji" ? (
                <motion.span
                  className="reaction-emoji-pop"
                  animate={{ rotate: [0, -10, 10, -4, 0], scale: [1, 1.14, 1] }}
                  transition={{ duration: 0.65 }}
                >
                  {reaction.content}
                </motion.span>
              ) : reaction.kind === "sticker" ? (
                <div className={`reaction-sticker-card tone-${sticker?.tone ?? "gold"}`}>
                  <span className="reaction-sticker-card-badge">{sticker?.badge ?? "\u2728"}</span>
                  <div className="reaction-sticker-card-text">
                    <strong>{sticker?.title ?? reaction.content}</strong>
                    {sticker?.subtitle && <small>{sticker.subtitle}</small>}
                  </div>
                </div>
              ) : (
                <div className="reaction-phrase-pill">{reaction.content}</div>
              )}
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
}

function ProfileReactionPicker({
  target,
  seat,
  text,
  setText,
  canPeek,
  isPeeked,
  onTogglePeek,
  onSend,
  onClose,
}: {
  target: UnoPlayer;
  seat: 1 | 2 | 3 | "self" | "large";
  text: string;
  setText: (value: string) => void;
  canPeek: boolean;
  isPeeked: boolean;
  onTogglePeek: () => void;
  onSend: (kind: TableReactionKind, content: string, stickerId?: string) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const cleaned = text.trim();
    if (!cleaned) return;
    onSend("text", cleaned);
    setText("");
  };

  return (
    <div className="profile-picker-backdrop" onClick={onClose} aria-hidden="false">
      <div className={`profile-reaction-anchor picker-seat-${seat}`} onClick={(event) => event.stopPropagation()}>
        <motion.section
          className="profile-reaction-card"
          role="dialog"
          aria-label={`Send emoji or text to ${target.name}`}
          initial={{ opacity: 0, scale: 0.9, y: 8 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.92, y: 6 }}
          transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
        >
        <div className="profile-picker-head">
          <div className="profile-picker-target">
            <span className="profile-picker-avatar" aria-hidden="true">{target.avatar}</span>
            <div>
              <small>SEND REACTION TO</small>
              <strong>{target.name}</strong>
            </div>
          </div>
          <div className="profile-picker-head-actions">
            {canPeek && (
              <button
                type="button"
                className={`profile-peek-btn ${isPeeked ? "active" : ""}`}
                onClick={() => {
                  onTogglePeek();
                  onClose();
                }}
                title={isPeeked ? "Hide opponent cards" : "Peek opponent cards (Admin)"}
              >
                {isPeeked ? <EyeOff size={13} /> : <Eye size={13} />}
                <span>{isPeeked ? "Hide" : "Peek"}</span>
              </button>
            )}
            <button type="button" className="profile-picker-close" onClick={onClose} aria-label="Close reaction picker">
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="profile-picker-emojis" role="group" aria-label="Quick emojis">
          {TABLE_QUICK_EMOJIS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="profile-emoji-btn"
              onClick={() => onSend("emoji", item.emoji)}
              aria-label={`Send ${item.label} to ${target.name}`}
              title={item.label}
            >
              {item.emoji}
            </button>
          ))}
        </div>

        <div className="profile-picker-stickers" role="group" aria-label="Stickers">
          {TABLE_STICKERS.slice(0, 6).map((sticker) => (
            <button
              key={sticker.id}
              type="button"
              className={`profile-sticker-chip tone-${sticker.tone}`}
              onClick={() => onSend("sticker", sticker.title, sticker.id)}
              title={sticker.subtitle}
            >
              <span>{sticker.badge}</span>
              <strong>{sticker.title}</strong>
            </button>
          ))}
        </div>

        <div className="profile-picker-quick-texts">
          {PROFILE_QUICK_TEXTS.map((phrase) => (
            <button
              key={phrase}
              type="button"
              className="profile-quick-text-btn"
              onClick={() => onSend("text", phrase)}
            >
              {phrase}
            </button>
          ))}
        </div>

        <form className="profile-picker-form" onSubmit={handleSubmit}>
          <input
            type="text"
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={`Send text to ${target.name}...`}
            maxLength={32}
            aria-label={`Message to ${target.name}`}
            autoFocus
          />
          <button type="submit" disabled={!text.trim()}>Send</button>
        </form>
        </motion.section>
      </div>
    </div>
  );
}

function buildCircularWinKeyframes(origin: { left: string; top: string; rotate: number; scale: number }) {
  const x0 = parseFloat(origin.left) || 51;
  const y0 = parseFloat(origin.top) || 86;
  const cx = 50;
  const cy = 49.5;
  const startAngle = Math.atan2((y0 - cy) / 0.88, x0 - cx);
  const startRadius = Math.max(24, Math.hypot(x0 - cx, (y0 - cy) / 0.88));
  const steps = 8;
  const left: string[] = [];
  const top: string[] = [];
  const scale: number[] = [];
  const rotate: number[] = [];

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const radiusEase = Math.pow(1 - t, 1.32);
    const r = startRadius * radiusEase;
    const theta = startAngle - t * Math.PI * 1.75;
    left.push(`${(cx + r * Math.cos(theta)).toFixed(2)}%`);
    top.push(`${(cy + r * 0.88 * Math.sin(theta)).toFixed(2)}%`);
    const s = i === 0 ? origin.scale : i === steps ? 1.04 : 1.18 + Math.sin(t * Math.PI) * 0.36;
    scale.push(Number(s.toFixed(3)));
    rotate.push(Math.round(origin.rotate - t * 720));
  }

  return { left, top, scale, rotate };
}

function buildPlayArcKeyframes(origin: { left: string; top: string; rotate: number; scale: number }) {
  const x0 = parseFloat(origin.left) || 51;
  const y0 = parseFloat(origin.top) || 86;
  const mx = 50 + (x0 - 50) * 0.44 + (x0 <= 50 ? 6 : -6);
  const my = 49.5 + (y0 - 49.5) * 0.44 - 7;
  return {
    left: [origin.left, `${mx.toFixed(1)}%`, "50%"],
    top: [origin.top, `${my.toFixed(1)}%`, "49.5%"],
    scale: [origin.scale, 1.15, 1],
    rotate: [origin.rotate, origin.rotate * 0.35 + 14, 0],
  };
}

const WIN_BURST_COLORS = ["#ffe44d", "#ff4757", "#2e8bff", "#2ed573", "#ffa502", "#ffffff"];

function WinImpactBurst({ color, winnerName, isLocalWinner }: { color: Color; winnerName: string; isLocalWinner: boolean }) {
  const sparks = useMemo(
    () =>
      Array.from({ length: 18 }, (_, i) => {
        const angle = (i / 18) * Math.PI * 2 + (i % 2 === 0 ? 0.08 : -0.08);
        const dist = 125 + (i % 3) * 48;
        return {
          id: i,
          tx: Math.cos(angle) * dist,
          ty: Math.sin(angle) * dist * 0.82,
          rot: (i * 47) % 360,
          color: WIN_BURST_COLORS[i % WIN_BURST_COLORS.length],
          size: 8 + (i % 3) * 4,
          delay: (i % 4) * 0.025,
        };
      }),
    [],
  );

  return (
    <div className={`win-impact-burst color-${color}`} aria-hidden="true">
      <div className="win-sunburst-rays" />
      <motion.div
        className="win-shockwave ring-outer"
        initial={{ scale: 0.25, opacity: 0.98 }}
        animate={{ scale: 2.9, opacity: 0 }}
        transition={{ duration: 0.85, ease: [0.16, 1, 0.3, 1] }}
      />
      <motion.div
        className="win-shockwave ring-inner"
        initial={{ scale: 0.2, opacity: 1 }}
        animate={{ scale: 2.15, opacity: 0 }}
        transition={{ duration: 0.62, delay: 0.06, ease: [0.16, 1, 0.3, 1] }}
      />
      {sparks.map((spark) => (
        <motion.span
          key={spark.id}
          className="win-burst-particle"
          style={{
            background: spark.color,
            width: spark.size,
            height: spark.id % 2 === 0 ? spark.size : spark.size * 0.55,
          }}
          initial={{ x: 0, y: 0, scale: 0.2, rotate: 0, opacity: 1 }}
          animate={{ x: spark.tx, y: spark.ty, scale: [0.4, 1.25, 0.8], rotate: spark.rot, opacity: [1, 1, 0] }}
          transition={{ duration: 0.88, delay: spark.delay, ease: [0.16, 1, 0.3, 1] }}
        />
      ))}
      <motion.div
        className="win-slam-banner"
        initial={{ scale: 0.35, y: 18, opacity: 0, rotate: -6 }}
        animate={{ scale: [0.35, 1.14, 1], y: -76, opacity: [0, 1, 1], rotate: -2 }}
        transition={{ duration: 0.52, ease: [0.22, 1, 0.36, 1] }}
      >
        <Crown size={20} fill="currentColor" />
        <span>{isLocalWinner ? "YOU WIN!" : `${winnerName.toUpperCase()} WINS!`}</span>
      </motion.div>
    </div>
  );
}

function VictoryModal({
  winner,
  localPlayer,
  totalPlayers,
  isLocalWinner,
  roundSeconds,
  cardsPlayed,
  onRematch,
  onBack,
}: {
  winner?: UnoPlayer;
  localPlayer?: UnoPlayer;
  totalPlayers: number;
  isLocalWinner: boolean;
  roundSeconds: number;
  cardsPlayed: number;
  onRematch: () => void;
  onBack: () => void;
}) {
  const isLocalEliminated = !!localPlayer?.eliminated;
  const localPlacement = isLocalWinner ? 1 : localPlayer?.placement;
  const isMercyVictory = !!winner && winner.hand.length > 0;
  const confetti = useMemo(
    () =>
      Array.from({ length: 26 }, (_, i) => ({
        id: i,
        left: `${(i * 3.9 + (i % 3) * 2) % 98}%`,
        delay: (i % 7) * 0.14,
        duration: 2.3 + (i % 5) * 0.35,
        drift: (i % 2 === 0 ? 1 : -1) * (24 + (i % 4) * 14),
        rotate: (i % 2 === 0 ? 1 : -1) * (240 + (i % 3) * 120),
        color: WIN_BURST_COLORS[i % WIN_BURST_COLORS.length],
        w: 8 + (i % 3) * 3,
        h: 14 + (i % 3) * 5,
      })),
    [],
  );

  return (
    <motion.div
      className="uno-modal-backdrop win-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.32 }}
    >
      <div className="victory-confetti-layer" aria-hidden="true">
        {confetti.map((piece) => (
          <motion.span
            key={piece.id}
            className="victory-confetti-piece"
            style={{
              left: piece.left,
              width: piece.w,
              height: piece.h,
              background: piece.color,
            }}
            initial={{ y: "-8vh", x: 0, rotate: 0, opacity: 0.95 }}
            animate={{ y: "108vh", x: piece.drift, rotate: piece.rotate, opacity: [0.95, 1, 0.7] }}
            transition={{
              duration: piece.duration,
              delay: piece.delay,
              repeat: Infinity,
              ease: "linear",
            }}
          />
        ))}
      </div>

      <motion.section
        className={`uno-win-card ${isLocalWinner ? "local-winner" : isLocalEliminated ? "local-eliminated" : ""}`}
        initial={{ scale: 0.65, y: 36, opacity: 0 }}
        animate={{ scale: 1, y: 0, opacity: 1 }}
        transition={{ type: "spring", stiffness: 280, damping: 20 }}
      >
        <div className="win-card-halo" aria-hidden="true" />
        <div className="win-crown-badge">
          <motion.div
            className="win-crown-float"
            animate={{ y: [0, -5, 0], rotate: [-4, 4, -4] }}
            transition={{ duration: 2.1, repeat: Infinity, ease: "easeInOut" }}
          >
            <Crown size={26} fill="currentColor" />
          </motion.div>
          <div className="win-winner-avatar">{winner?.avatar ?? "\u{1F3C6}"}</div>
        </div>
        <span className="win-ribbon">
          {isLocalWinner ? "VICTORY" : isLocalEliminated ? "MERCY KNOCKOUT" : "ROUND COMPLETE"}
        </span>
        <h2>
          {isLocalWinner
            ? "You took the table!"
            : isLocalEliminated
              ? `Placed #${localPlacement ?? totalPlayers} (Last)`
              : `${winner?.name || "A player"} wins!`}
        </h2>
        <p>
          {isLocalWinner
            ? isMercyVictory
              ? "Last player standing — rivals exceeded 24 cards!"
              : "Clean finish — your final card slammed the table."
            : isLocalEliminated
              ? `You held more than ${MERCY_HAND_LIMIT} cards and are out of this round. ${winner?.name || "A rival"} won the table.`
              : "The arena has a new champion. Ready for a rematch?"}
        </p>
        <div className="win-stats-row">
          <div>
            <small>TIME</small>
            <strong>{formatTime(roundSeconds)}</strong>
          </div>
          <div>
            <small>CARDS PLAYED</small>
            <strong>{cardsPlayed}</strong>
          </div>
          {localPlacement && (
            <div>
              <small>YOUR PLACE</small>
              <strong>{localPlacement === 1 ? "#1" : `#${localPlacement} LAST`}</strong>
            </div>
          )}
        </div>
        <div className="win-actions">
          <motion.button whileHover={{ scale: 1.04 }} whileTap={{ scale: 0.96 }} className="help-ok" onClick={onRematch}>
            <RotateCcw size={16} /> Play again
          </motion.button>
          <motion.button whileHover={{ scale: 1.04 }} whileTap={{ scale: 0.96 }} className="help-secondary" onClick={onBack}>
            Back to home
          </motion.button>
        </div>
      </motion.section>
    </motion.div>
  );
}

function GameBoard(props: GameBoardProps) {
  const { game, profile, muted, setMuted, onBack, teamMode, roundStartedAt, dealPhase } = props;
  const active = activePlayer(game);
  const user = game.players.find((player) => player.id === profile.id)!;
  const largeRoom = isLargeTableMode(game.players.length);
  const opponents = largeRoom ? [] : getOpponentSeats(game.players, profile.id);
  const rotationInfo = useMemo(() => getRotationInfo(game, profile.id), [game, profile.id]);
  const tableAreaRef = useRef<HTMLElement | null>(null);
  const drawingCountsByPlayer = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const flight of props.drawFlights) {
      if ((flight.kind !== "draw" && flight.kind !== "neutral-draw") || !flight.targetId) continue;
      const targetPlayer = game.players.find((player) => player.id === flight.targetId);
      if (targetPlayer?.eliminated) continue;
      const batchTotal = flight.totalCount ?? 1;
      counts[flight.targetId] = Math.max(counts[flight.targetId] ?? 0, batchTotal);
    }
    return counts;
  }, [props.drawFlights, game.players]);
  const landingHiddenSet = useMemo(
    () => new Set(props.landingHiddenCardIds ?? []),
    [props.landingHiddenCardIds],
  );
  const userSeatIndex = game.players.findIndex((player) => player.id === profile.id);
  const partner = !largeRoom && teamMode && game.players.length === 4 && userSeatIndex >= 0
    ? game.players[(userSeatIndex + 2) % 4]
    : null;
  const isUserOut = !!user.eliminated;
  const yourTurn = !isUserOut && active.id === profile.id && game.status === "playing";
  const canCallUno = !isUserOut && canDeclareUno(game, profile.id);
  const pendingWildCard = props.selectedCard ?? (game.pendingColorSelection?.playerId === profile.id
    ? game.discardPile.find((item) => item.id === game.pendingColorSelection?.cardId) ?? null
    : null);
  const choosingPlayer = game.status === "playing" && game.pendingColorSelection
    ? game.players.find((player) => player.id === game.pendingColorSelection?.playerId) ?? null
    : null;
  const activeReactionsByPlayer = useMemo(() => {
    const map: Record<string, TableReactionBroadcast> = {};
    for (const item of props.tableReactions) {
      if (!item.targetId) map[item.actorId] = item;
    }
    return map;
  }, [props.tableReactions]);
  const targetedReactionsByPlayer = useMemo(() => {
    const map: Record<string, TableReactionBroadcast> = {};
    for (const item of props.tableReactions) {
      if (item.targetId) map[item.targetId] = item;
    }
    return map;
  }, [props.tableReactions]);
  const handCenter = (user.hand.length - 1) / 2;
  const flightIsDraw = props.cardFlight?.kind === "draw";
  const flightIsWin = props.cardFlight?.kind === "win";
  const [roundSeconds, setRoundSeconds] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [reactionTab, setReactionTab] = useState<"stickers" | "emojis" | "phrases">("stickers");
  const [profilePickerTarget, setProfilePickerTarget] = useState<{ player: UnoPlayer; seat: 1 | 2 | 3 | "self" | "large" } | null>(null);
  const [profileReactionText, setProfileReactionText] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);
  const [actionToast, setActionToast] = useState("");
  const [winStage, setWinStage] = useState<"idle" | "flight" | "impact" | "modal">("idle");
  const [tableSlamShake, setTableSlamShake] = useState(false);
  const [landRipple, setLandRipple] = useState<{ id: number; color: Color; isWin: boolean } | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameInput, setRenameInput] = useState(profile.name);
  const [renameError, setRenameError] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [revealedOpponentIds, setRevealedOpponentIds] = useState<string[]>([]);
  const [deckPickerOpen, setDeckPickerOpen] = useState(false);
  const clockTapRef = useRef<{ count: number; lastAt: number }>({ count: 0, lastAt: 0 });
  const prevHistoryLenRef = useRef(game.playedHistory.length);
  const prevPendingColorIdRef = useRef<string | undefined>(game.pendingColorSelection?.cardId);
  const rippleIdRef = useRef(0);
  const onTimeoutRef = useRef(props.onTimeout);
  onTimeoutRef.current = props.onTimeout;

  useEffect(() => {
    setRevealedOpponentIds([]);
  }, [props.adminAccess, roundStartedAt]);

  const toggleRevealOpponent = (playerId: string) => {
    if (!props.adminAccess) return;
    setRevealedOpponentIds((current) => (current.includes(playerId) ? [] : [playerId]));
  };

  const revealableOpponentIds = (largeRoom
    ? game.players.filter((player) => player.id !== profile.id && !player.eliminated)
    : opponents.filter(({ player }) => !player.eliminated && partner?.id !== player.id).map(({ player }) => player)
  ).map((player) => player.id);
  const activeRevealedCount = revealableOpponentIds.filter((id) => revealedOpponentIds.includes(id)).length;

  const handleClockClick = () => {
    const now = Date.now();
    const withinWindow = now - clockTapRef.current.lastAt <= 2500;
    const nextCount = withinWindow ? clockTapRef.current.count + 1 : 1;
    clockTapRef.current = { count: nextCount, lastAt: now };
    if (nextCount >= 5) {
      clockTapRef.current = { count: 0, lastAt: 0 };
      setRenameInput(profile.name);
      setRenameError("");
      setRenameOpen(true);
    }
  };

  const handleRenameSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (renameBusy) return;
    setRenameBusy(true);
    setRenameError("");
    const result = await props.onQuickRename(renameInput);
    setRenameBusy(false);
    if (!result.ok) {
      setRenameError(result.error || "Could not update display name.");
      return;
    }
    setRenameOpen(false);
  };
  const pendingSwapPlayer = game.status === "playing" && game.pendingHandSwap
    ? game.players.find((player) => player.id === game.pendingHandSwap?.playerId) ?? null
    : null;
  const pendingRotatePlayer = game.status === "playing" && game.pendingHandRotation
    ? game.players.find((player) => player.id === game.pendingHandRotation?.playerId) ?? null
    : null;
  const hasAnyPendingChoice = Boolean(choosingPlayer || pendingSwapPlayer || pendingRotatePlayer);
  const turnKey = `${active.id}-${game.playedHistory.length}-${game.drawnCardId ?? ""}-${game.pendingColorSelection?.cardId ?? ""}-${game.pendingHandSwap?.cardId ?? ""}-${game.pendingHandRotation?.cardId ?? ""}-${game.pendingDraw}-${active.saidUno ? "u" : ""}`;
  const playOrigin = seatOriginCoords(props.cardFlight?.sourceId, game, profile.id);
  const winFlightKeys = useMemo(() => buildCircularWinKeyframes(playOrigin), [playOrigin.left, playOrigin.top, playOrigin.rotate, playOrigin.scale]);
  const playArcKeys = useMemo(() => buildPlayArcKeyframes(playOrigin), [playOrigin.left, playOrigin.top, playOrigin.rotate, playOrigin.scale]);
  const winner = game.players.find((player) => player.id === game.winnerId);

  useEffect(() => {
    setRoundSeconds(0);
  }, [roundStartedAt]);

  useEffect(() => {
    if (!roundStartedAt || game.status === "won") return;
    const timer = window.setInterval(() => {
      setRoundSeconds(Math.floor((Date.now() - roundStartedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [roundStartedAt, game.status]);

  useEffect(() => {
    if (game.status !== "playing" || dealPhase || props.pendingAction) return;
    let remainingMs = TURN_TIMEOUT_MS;
    if (props.serverTurnStartedAt) {
      const startedMs = Date.parse(props.serverTurnStartedAt);
      if (Number.isFinite(startedMs)) {
        const elapsedMs = Math.max(0, Date.now() - startedMs);
        const observerPad = active.id === profile.id
          ? 250
          : props.isHost
            ? 2400
            : 3600 + ((userSeatIndex >= 0 ? userSeatIndex : 1) % 6) * 550;
        remainingMs = Math.max(250, TURN_TIMEOUT_MS - elapsedMs + observerPad);
      }
    }
    const timeout = window.setTimeout(() => onTimeoutRef.current(), remainingMs);
    return () => window.clearTimeout(timeout);
  }, [turnKey, game.status, dealPhase, props.pendingAction, props.serverTurnStartedAt, active.id, profile.id]);

  useEffect(() => {
    const prevLen = prevHistoryLenRef.current;
    const nextLen = game.playedHistory.length;
    prevHistoryLenRef.current = nextLen;
    if (nextLen <= prevLen || game.status === "won") return;
    const delayMs = props.cardFlight?.kind === "play" ? 200 : 50;
    const impactTimer = window.setTimeout(() => {
      setLandRipple({ id: ++rippleIdRef.current, color: game.currentColor, isWin: false });
    }, delayMs);
    return () => window.clearTimeout(impactTimer);
  }, [game.playedHistory.length, game.currentColor, game.status, props.cardFlight?.kind]);

  useEffect(() => {
    const prevPendingId = prevPendingColorIdRef.current;
    const nextPendingId = game.pendingColorSelection?.cardId;
    prevPendingColorIdRef.current = nextPendingId;
    if (prevPendingId && !nextPendingId && game.status === "playing") {
      setLandRipple({ id: ++rippleIdRef.current, color: game.currentColor, isWin: false });
    }
  }, [game.pendingColorSelection?.cardId, game.currentColor, game.status]);

  useEffect(() => {
    if (game.status !== "won") {
      setWinStage("idle");
      setTableSlamShake(false);
      return;
    }
    const hasWinFlight = props.cardFlight?.kind === "win";
    const impactDelay = hasWinFlight ? 670 : 120;
    const modalDelay = hasWinFlight ? 1750 : 1380;
    setWinStage(hasWinFlight ? "flight" : "impact");

    const impactTimer = window.setTimeout(() => {
      setWinStage("impact");
      setTableSlamShake(true);
      setLandRipple({ id: ++rippleIdRef.current, color: game.currentColor, isWin: true });
    }, impactDelay);

    const shakeStopTimer = window.setTimeout(() => {
      setTableSlamShake(false);
    }, impactDelay + 560);

    const modalTimer = window.setTimeout(() => {
      setWinStage("modal");
    }, modalDelay);

    return () => {
      window.clearTimeout(impactTimer);
      window.clearTimeout(shakeStopTimer);
      window.clearTimeout(modalTimer);
    };
  }, [game.status, game.winnerId, roundStartedAt]);

  useEffect(() => {
    if (!game.lastAction || (game.playedHistory.length <= 1 && game.lastAction.startsWith("The arena is live"))) return;
    setActionToast(game.lastAction);
    const timer = window.setTimeout(() => setActionToast(""), 2400);
    return () => window.clearTimeout(timer);
  }, [game.lastAction, game.playedHistory.length]);

  const sendReaction = (kind: TableReactionKind, content: string, stickerId?: string) => {
    props.onSendReaction(kind, content, stickerId);
    setChatOpen(false);
  };

  const recentDiscards = game.playedHistory.slice(-3);
  const hideLatestWhileFlying = props.cardFlight?.kind === "win" || (props.cardFlight?.kind === "play" && winStage !== "modal");
  const visibleDiscards = hideLatestWhileFlying && recentDiscards.length > 1
    ? recentDiscards.slice(0, -1)
    : recentDiscards;

  return (
    <main className={"uno-game-screen" + (partner ? " team-mode" : "") + (largeRoom ? " large-room-mode" : "") + (tableSlamShake ? " table-slam-shake" : "")}>
      <div className="room-backdrop" aria-hidden="true" />
      <div className="wood-table" aria-hidden="true" />
      <header className="uno-hud">
        <div className="hud-left">
          <div className="hud-clock-row">
            <div className="round-clock" onClick={handleClockClick} title="Round time">
              <StopwatchIcon />
              <strong>{formatTime(roundSeconds)}</strong>
            </div>
            {props.connectionState !== "online" && (
              <span className="hud-connection-pill" role="status">
                <WifiOff size={12} />
                <span>{props.connectionState === "offline" ? "Offline" : "Reconnecting..."}</span>
              </span>
            )}
          </div>
          {props.adminAccess && (
            <div className="admin-hud-tools">
              <button
                type="button"
                className={"admin-tool-chip" + (activeRevealedCount > 0 ? " active" : "")}
                onClick={() => setRevealedOpponentIds(activeRevealedCount > 0 ? [] : revealableOpponentIds)}
                title={activeRevealedCount > 0 ? "Hide revealed opponent cards" : "Show opponent cards (or tap a player to peek just them)"}
              >
                {activeRevealedCount > 0 ? <EyeOff size={14} /> : <Eye size={14} />}
                <span>{activeRevealedCount > 0 ? "Hide Cards" : "Show All"}</span>
              </button>
              <button
                type="button"
                className={"admin-tool-chip deck-chip" + (yourTurn && !hasAnyPendingChoice ? " turn-ready" : "")}
                onClick={() => setDeckPickerOpen(true)}
                title="Choose any card from the live deck"
              >
                <Layers size={14} />
                <span>Deck ({game.drawPile.length})</span>
              </button>
            </div>
          )}
        </div>
        <div className="hud-voice-slot">
          <VoiceControlBar
            voice={props.voice}
            isHost={Boolean(props.isHost)}
            compact
            onJoin={props.onJoinVoice}
            onLeave={props.onLeaveVoice}
            onToggleMute={props.onToggleVoiceMute}
            onHostMuteAll={props.onHostMuteAll}
            onReconnect={props.onReconnectVoice}
          />
        </div>
        <div className="hud-actions">
          <button className="hud-icon" onClick={() => setSettingsOpen((open) => !open)} aria-label="Game settings" aria-expanded={settingsOpen}>
            <GearIcon />
          </button>
          {settingsOpen && <div className="settings-menu">
            <button onClick={() => { setMuted(!muted); setSettingsOpen(false); }}>{muted ? <Volume2 size={17} /> : <Mic size={17} />}{muted ? "Sound on" : "Mute sound"}</button>
            <button onClick={() => { setHelpOpen(true); setSettingsOpen(false); }}><CircleHelp size={17} /> How to play</button>
            <button onClick={onBack}><LogOut size={17} /> Leave table</button>
          </div>}
        </div>
      </header>

      <section className="uno-table-area" ref={tableAreaRef}>
        {largeRoom ? (
          <>
            <LargeTableRoster
              game={game}
              localPlayerId={profile.id}
              rotation={rotationInfo}
              voiceParticipants={props.voice.participants}
              activeReactions={activeReactionsByPlayer}
              targetedReactions={targetedReactionsByPlayer}
              drawingCounts={drawingCountsByPlayer}
              onSelectPlayer={(player) => {
                setChatOpen(false);
                setProfileReactionText("");
                setProfilePickerTarget((curr) => (curr?.player.id === player.id ? null : { player, seat: "large" }));
              }}
              adminAccess={props.adminAccess}
              revealedOpponentIds={revealedOpponentIds}
              onToggleRevealOpponent={toggleRevealOpponent}
            />
            {props.adminAccess && revealedOpponentIds.length === 1 && (() => {
              const peeked = game.players.find((p) => p.id === revealedOpponentIds[0] && !p.eliminated);
              if (!peeked) return null;
              return (
                <div className="large-admin-peek-bar">
                  <div className="large-admin-peek-head">
                    <strong>{peeked.avatar} {peeked.name}&apos;s hand ({peeked.hand.length})</strong>
                    <button type="button" onClick={() => setRevealedOpponentIds([])} aria-label="Hide peeked hand">
                      <X size={13} />
                    </button>
                  </div>
                  <div className="large-admin-peek-cards">
                    {peeked.hand.map((card) => (
                      <CardView key={card.id} card={card} small />
                    ))}
                  </div>
                </div>
              );
            })()}
          </>
        ) : (
        <div className="opponents">
          {opponents.map(({ player, seat }) => {
            const isSeatOut = !!player.eliminated;
            const isSeatActive = !isSeatOut && active.id === player.id && game.status === "playing";
            const isSeatWinner = game.status === "won" && game.winnerId === player.id && winStage !== "idle";
            const canTogglePeek = props.adminAccess && !isSeatOut && partner?.id !== player.id;
            const isAdminRevealed = canTogglePeek && revealedOpponentIds.includes(player.id);
            const showVisibleHand = (!isSeatOut && partner?.id === player.id) || isAdminRevealed;
            const handlePeekClick = canTogglePeek ? () => toggleRevealOpponent(player.id) : undefined;
            const topReaction = targetedReactionsByPlayer[player.id] ?? null;
            const isPickerOpen = profilePickerTarget?.player.id === player.id;
            return (
              <div
                className={`opponent-seat seat-${seat} ${isSeatActive ? "seat-active" : ""} ${isSeatWinner ? "seat-winner" : ""} ${isSeatOut ? "seat-eliminated" : ""} ${topReaction ? "has-top-reaction" : ""} ${(drawingCountsByPlayer[player.id] ?? 0) > 0 ? "is-drawing" : ""}`}
                key={player.id}
                data-seat-player-id={player.id}
              >
                {!isSeatOut && (drawingCountsByPlayer[player.id] ?? 0) > 0 && (
                  <div className="seat-draw-count-pill" aria-hidden="true">+{drawingCountsByPlayer[player.id]}</div>
                )}
                <div
                  className={`opponent-cards ${isSeatActive ? "turn-glow" : ""} ${showVisibleHand ? "team-visible-hand" : ""} ${isAdminRevealed ? "admin-visible-hand" : ""} ${canTogglePeek ? "admin-peekable" : ""}`}
                  aria-hidden={!showVisibleHand && !canTogglePeek}
                  aria-label={showVisibleHand ? `${player.name}'s visible hand` : undefined}
                >
                  <div className="opponent-cards-plane">
                    {!isSeatOut && (showVisibleHand
                      ? player.hand.map((card, cardIndex) => (
                          <div
                            className="opponent-face-card"
                            key={card.id}
                            style={opponentCardTransform(cardIndex, player.hand.length, seat)}
                            onClick={handlePeekClick}
                          >
                            <CardView card={card} small />
                          </div>
                        ))
                      : Array.from({ length: player.hand.length }, (_, cardIndex) => (
                          <CardBack
                            key={player.id + "-" + cardIndex}
                            style={opponentCardTransform(cardIndex, player.hand.length, seat)}
                            onClick={handlePeekClick}
                          />
                        )))}
                  </div>
                </div>
                <PlayerPill
                  profile={player}
                  active={isSeatActive || isSeatWinner}
                  turnKey={turnKey}
                  turnDurationSec={TURN_TIMEOUT_MS / 1000}
                  count={player.hand.length}
                  saidUno={player.saidUno}
                  connected={player.connected !== false}
                  eliminated={isSeatOut}
                  placement={player.placement}
                  peekActive={isAdminRevealed}
                  topReaction={topReaction}
                  pickerOpen={isPickerOpen}
                  hintTitle={`Send emoji or text to ${player.name}`}
                  onClick={() => {
                    setChatOpen(false);
                    setProfileReactionText("");
                    setProfilePickerTarget((curr) => (curr?.player.id === player.id ? null : { player, seat }));
                  }}
                />
              </div>
            );
          })}
        </div>
        )}

        <div className="uno-draw-station">
          {yourTurn && game.pendingDraw > 0 && <div className="draw-penalty-hint">DRAW +{game.pendingDraw}</div>}
          {props.drawPending && (
            <div className="draw-neutral-pill" role="status">
              {props.drawPendingCount && props.drawPendingCount > 1 ? `Drawing +${props.drawPendingCount}...` : "Drawing..."}
            </div>
          )}
          <button
            disabled={!canDraw(game, profile.id) || props.drawPending}
            className={"uno-draw-pile" + (yourTurn && canDraw(game, profile.id) && !props.drawPending ? " ready" : "") + (props.drawPending ? " drawing-pulse" : "") + (props.deckReshuffling ? " reshuffling" : "")}
            onClick={props.onDraw}
            title={`Draw pile (${game.drawPile.length} cards left)`}
            aria-label={game.pendingDraw ? "Draw " + game.pendingDraw + " penalty cards" : `Draw a card (${game.drawPile.length} left)`}
          >
            <span className="deck-thickness" aria-hidden="true" />
            <span className="deck-top-face" aria-hidden="true">
              <UnoCardBackArt />
            </span>
          </button>
        </div>

        <div className={"uno-discard-zone direction-" + (game.direction === 1 ? "clockwise" : "counterclockwise") + (choosingPlayer ? " is-choosing-wild" : "")}>
          <DirectionOrbit direction={game.direction} color={game.currentColor} />
          <AnimatePresence>
            {choosingPlayer && (
              <WildChoosingCenter
                key={`wild-choosing-${game.pendingColorSelection?.cardId ?? choosingPlayer.id}`}
                choosingPlayer={choosingPlayer}
                isLocalChooser={choosingPlayer.id === profile.id}
              />
            )}
            {!choosingPlayer && pendingSwapPlayer && pendingSwapPlayer.id !== profile.id && (
              <SevenSwapWaitingOverlay key={`swap-wait-${pendingSwapPlayer.id}`} player={pendingSwapPlayer} />
            )}
            {!choosingPlayer && !pendingSwapPlayer && pendingRotatePlayer && pendingRotatePlayer.id !== profile.id && (
              <ZeroRotationWaitingOverlay
                key={`rotate-wait-${pendingRotatePlayer.id}`}
                player={pendingRotatePlayer}
                direction={game.direction}
              />
            )}
          </AnimatePresence>
          {landRipple && (
            <motion.div
              key={landRipple.id}
              className={`discard-land-ripple color-${landRipple.color} ${landRipple.isWin ? "win-ripple" : ""}`}
              initial={{ scale: 0.55, opacity: 0.92 }}
              animate={{ scale: landRipple.isWin ? 2.15 : 1.48, opacity: 0 }}
              transition={{ duration: landRipple.isWin ? 0.72 : 0.44, ease: [0.16, 1, 0.3, 1] }}
            />
          )}
          <div className={`discard-wrap ${winStage === "impact" ? "win-landed" : ""}`}>
            <div className="discard-stack">
              {visibleDiscards.map((card, index) => {
                const isLatest = index === visibleDiscards.length - 1;
                const depth = visibleDiscards.length - 1 - index;
                const tilt = isLatest ? 0 : (index % 2 === 0 ? -7 : 6) * depth;
                const shiftX = isLatest ? 0 : (index % 2 === 0 ? -5 : 5) * depth;
                const shiftY = isLatest ? 0 : 3 * depth;
                return (
                  <div
                    key={card.id + "-" + index + "-" + visibleDiscards.length}
                    className={"discard-history-card" + (isLatest ? " latest" : "")}
                    style={{
                      transform: `translate(-50%, -50%) translate(${shiftX}px, ${shiftY}px) rotate(${tilt}deg)`,
                    }}
                  >
                    <motion.div
                      initial={isLatest ? { scale: winStage === "impact" ? 1.24 : 0.92, opacity: 0.9 } : false}
                      animate={{ scale: 1, opacity: 1 }}
                      transition={{ type: "spring", stiffness: 360, damping: 20 }}
                    >
                      <CardView card={card} small />
                    </motion.div>
                  </div>
                );
              })}
            </div>
          </div>
          {winStage === "impact" && (
            <WinImpactBurst
              color={game.currentColor}
              winnerName={winner?.name || "Winner"}
              isLocalWinner={game.winnerId === profile.id}
            />
          )}
        </div>

        <div className={"player-zone" + (isUserOut ? " player-out" : "")}>
          <div className={"player-hand-row" + (user.hand.length >= 9 ? " crowded" : "")}>
            <div className={"self-badge" + (targetedReactionsByPlayer[user.id] ? " has-top-reaction" : "")}>
              <PlayerPill
                profile={user}
                active={yourTurn || (game.status === "won" && game.winnerId === profile.id && winStage !== "idle")}
                turnKey={turnKey}
                turnDurationSec={TURN_TIMEOUT_MS / 1000}
                count={user.hand.length}
                saidUno={user.saidUno}
                eliminated={isUserOut}
                placement={user.placement}
                topReaction={targetedReactionsByPlayer[user.id] ?? null}
                pickerOpen={profilePickerTarget?.player.id === user.id}
                hintTitle="Set emoji or status on your profile"
                onClick={() => {
                  setChatOpen(false);
                  setProfileReactionText("");
                  setProfilePickerTarget((curr) => (curr?.player.id === user.id ? null : { player: user, seat: "self" }));
                }}
                className="self-pill"
              />
            </div>
            {!isUserOut && (drawingCountsByPlayer[profile.id] ?? 0) > 0 && (
              <div className="self-draw-count-pill" aria-hidden="true">+{drawingCountsByPlayer[profile.id]}</div>
            )}
            <div
              className={`hand ${yourTurn ? "my-turn-hand" : ""}`}
              data-self-hand-target="true"
              style={{
                "--hand-overlap": user.hand.length >= 13
                  ? "clamp(-42px, -3.2vw, -30px)"
                  : user.hand.length >= 9
                    ? "clamp(-34px, -2.5vw, -22px)"
                    : "clamp(-26px, -1.8vw, -16px)",
              } as CSSProperties}
            >
              {isUserOut ? (
                <div className="mercy-out-banner" role="status">
                  <div className="mercy-out-copy">
                    <span className="mercy-out-pill">#{user.placement ?? game.players.length} LAST &middot; KNOCKED OUT</span>
                    <strong>Over {MERCY_HAND_LIMIT} cards in hand</strong>
                    <small>You are out of this round. Remaining players continue to the finish.</small>
                  </div>
                  <div className="mercy-out-actions">
                    <button className="help-ok" onClick={props.onRematch}><RotateCcw size={14} /> Play again</button>
                    <button className="help-secondary" onClick={onBack}>Back to home</button>
                  </div>
                </div>
              ) : (
                user.hand.map((card, index) => {
                  const spreadDeg = user.hand.length >= 11 ? 1.2 : user.hand.length >= 9 ? 1.55 : 2.0;
                  const archLift = Math.pow(Math.abs(index - handCenter), 1.35) * (user.hand.length >= 11 ? 1.5 : 2.2);
                  const isLandingHidden = landingHiddenSet.has(card.id);
                  const angle = (index - handCenter) * spreadDeg;
                  return (
                    <div
                      key={card.id}
                      className={`hand-card-slot${isLandingHidden ? " is-landing-hidden" : ""}`}
                      style={{
                        zIndex: index + 1,
                        transform: `translate3d(0, ${archLift.toFixed(1)}px, 0) rotate(${angle.toFixed(2)}deg) scale(${isLandingHidden ? 0.9 : 1})`,
                      }}
                    >
                      <CardView card={card} playable={yourTurn && canPlay(card, game, profile.id)} onClick={() => props.onPlay(card)} />
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        <div className="room-public-messages" aria-live="polite" aria-label="Public room messages">
          <AnimatePresence>
            {props.tableReactions.slice(-3).map((rxn) => {
              const sticker = rxn.kind === "sticker" ? findTableSticker(rxn.stickerId) : undefined;
              const text = sticker ? `${sticker.badge} ${sticker.title}` : rxn.content;
              return (
                <motion.div
                  key={`pub-${rxn.reactionId}`}
                  className="room-public-msg-pill"
                  initial={{ opacity: 0, x: -12, scale: 0.94 }}
                  animate={{ opacity: 1, x: 0, scale: 1 }}
                  exit={{ opacity: 0, x: -10, scale: 0.94 }}
                  transition={{ duration: 0.16 }}
                >
                  <span className="room-public-msg-avatar" aria-hidden="true">{rxn.actorAvatar}</span>
                  <strong>{rxn.actorName}:</strong>{" "}
                  <span>{text}</span>
                </motion.div>
              );
            })}
          </AnimatePresence>
        </div>

        <div className="game-chat-area">
          {chatOpen && (
            <div className="quick-chat-menu reaction-tray" role="dialog" aria-label="Emojis, stickers and quick chat">
              <div className="reaction-tabs" role="tablist" aria-label="Reaction type">
                <button type="button" role="tab" aria-selected={reactionTab === "stickers"} className={reactionTab === "stickers" ? "active" : ""} onClick={() => setReactionTab("stickers")}>Stickers</button>
                <button type="button" role="tab" aria-selected={reactionTab === "emojis"} className={reactionTab === "emojis" ? "active" : ""} onClick={() => setReactionTab("emojis")}>Emojis</button>
                <button type="button" role="tab" aria-selected={reactionTab === "phrases"} className={reactionTab === "phrases" ? "active" : ""} onClick={() => setReactionTab("phrases")}>Chat</button>
              </div>
              {reactionTab === "stickers" && (
                <div className="reaction-sticker-grid">
                  {TABLE_STICKERS.map((sticker) => (
                    <button
                      key={sticker.id}
                      type="button"
                      className={`reaction-sticker-btn tone-${sticker.tone}`}
                      onClick={() => sendReaction("sticker", sticker.title, sticker.id)}
                    >
                      <span className="reaction-sticker-icon" aria-hidden="true">{sticker.badge}</span>
                      <span className="reaction-sticker-copy">
                        <strong>{sticker.title}</strong>
                        <small>{sticker.subtitle}</small>
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {reactionTab === "emojis" && (
                <div className="reaction-emoji-grid">
                  {TABLE_QUICK_EMOJIS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="reaction-emoji-btn"
                      onClick={() => sendReaction("emoji", item.emoji)}
                      aria-label={`Send ${item.label} emoji`}
                      title={item.label}
                    >
                      {item.emoji}
                    </button>
                  ))}
                </div>
              )}
              {reactionTab === "phrases" && (
                <div className="reaction-phrase-list">
                  {TABLE_QUICK_PHRASES.map((message) => (
                    <button key={message} type="button" onClick={() => sendReaction("text", message)}>
                      {message}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <button className="game-chat-button" onClick={() => setChatOpen((open) => !open)} aria-label="Emojis, stickers & quick chat" aria-expanded={chatOpen}>
            <SmileyChatIcon />
            <span>Chat</span>
          </button>
        </div>

        {canEndTurn(game, profile.id) && (
          <button className="end-turn-button" onClick={props.onEndTurn}>Keep &amp; End turn</button>
        )}

        <button className={"uno-call-button" + (canCallUno ? " call-ready" : "")} onClick={props.onUno} disabled={!canCallUno} aria-label="Call UNO">
          <span className="uno-call-halo" aria-hidden="true" />
          <UnoCallButtonArt />
        </button>

        {props.cardFlight && <AnimatePresence>
          <motion.div
            key={props.cardFlight.id}
            className={"uno-card-flight " + (flightIsDraw ? "draw-flight" : flightIsWin ? "win-flight" : "play-flight")}
            initial={flightIsDraw
              ? { left: "var(--draw-pile-x)", top: "var(--draw-pile-y)", x: "-50%", y: "-50%", scale: 0.7, rotate: 8, opacity: 0 }
              : { left: playOrigin.left, top: playOrigin.top, x: "-50%", y: "-50%", scale: playOrigin.scale, rotate: playOrigin.rotate, opacity: 0.95 }}
            animate={flightIsDraw
              ? { left: "51%", top: "86%", x: "-50%", y: "-50%", scale: 0.74, rotate: 0, opacity: 1 }
              : flightIsWin
                ? { ...winFlightKeys, x: "-50%", y: "-50%", opacity: 1 }
                : { ...playArcKeys, x: "-50%", y: "-50%", opacity: 1 }}
            exit={flightIsDraw ? { top: "88%", scale: 0.62, opacity: 0 } : { scale: 1.06, opacity: 0 }}
            transition={flightIsWin
              ? { duration: 0.48, ease: [0.32, 0.08, 0.24, 1] }
              : { duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
          >
            <CardView card={props.cardFlight.card} small />
          </motion.div>
        </AnimatePresence>}
        <DrawCardFlights flights={props.drawFlights} game={game} profileId={profile.id} tableAreaRef={tableAreaRef} />
        <GameActionEffects game={game} profileId={profile.id} />
        <TableReactionLayer reactions={props.tableReactions} game={game} profileId={profile.id} largeRoom={largeRoom} />
        <AnimatePresence>
          {profilePickerTarget && (() => {
            const liveTarget = game.players.find((p) => p.id === profilePickerTarget.player.id) ?? profilePickerTarget.player;
            const canPeekTarget = Boolean(
              props.adminAccess &&
              liveTarget.id !== profile.id &&
              !liveTarget.eliminated &&
              partner?.id !== liveTarget.id,
            );
            return (
              <ProfileReactionPicker
                key={`picker-${liveTarget.id}`}
                target={liveTarget}
                seat={profilePickerTarget.seat}
                text={profileReactionText}
                setText={setProfileReactionText}
                canPeek={canPeekTarget}
                isPeeked={revealedOpponentIds.includes(liveTarget.id)}
                onTogglePeek={() => toggleRevealOpponent(liveTarget.id)}
                onSend={(kind, content, stickerId) => {
                  props.onSendReaction(kind, content, stickerId, { id: liveTarget.id, name: liveTarget.name });
                  setProfilePickerTarget(null);
                  setProfileReactionText("");
                }}
                onClose={() => {
                  setProfilePickerTarget(null);
                  setProfileReactionText("");
                }}
              />
            );
          })()}
        </AnimatePresence>

        {(props.notice || actionToast) && (
          <motion.div className="table-toast" initial={{ opacity: 0, y: -10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -10 }}>
            {props.notice || actionToast}
          </motion.div>
        )}
        {helpOpen && <div className="uno-modal-backdrop" onClick={() => setHelpOpen(false)}><section className="uno-help-card" onClick={(event) => event.stopPropagation()}><button className="modal-close" onClick={() => setHelpOpen(false)} aria-label="Close help"><X size={18} /></button><span className="section-kicker">QUICK RULES</span><h2>Match the card.</h2><p>Play a card that matches the color, number, or symbol on the pile. Wild PICK lets you choose a color so the next player draws until they get that color. Holding more than {MERCY_HAND_LIMIT} cards knocks you out in last place.</p><button className="help-ok" onClick={() => setHelpOpen(false)}>Got it</button></section></div>}
        {renameOpen && (
          <div className="uno-modal-backdrop" onClick={() => !renameBusy && setRenameOpen(false)}>
            <section className="uno-help-card uno-rename-modal" onClick={(event) => event.stopPropagation()}>
              <button className="modal-close" onClick={() => !renameBusy && setRenameOpen(false)} aria-label="Close display name popup">
                <X size={18} />
              </button>
              <span className="section-kicker">PLAYER PROFILE</span>
              <h2>Update display name</h2>
              <p>Enter the player name shown to everyone at this table.</p>
              <form className="uno-rename-form" onSubmit={handleRenameSubmit}>
                <input
                  type="text"
                  value={renameInput}
                  onChange={(event) => setRenameInput(event.target.value)}
                  placeholder="Enter display name"
                  maxLength={40}
                  autoFocus
                />
                {renameError && <div className="uno-rename-error">{renameError}</div>}
                <div className="win-actions">
                  <button type="submit" className="help-ok" disabled={renameBusy}>
                    {renameBusy ? "Saving..." : "Save name"}
                  </button>
                  <button type="button" className="help-secondary" onClick={() => setRenameOpen(false)} disabled={renameBusy}>
                    Cancel
                  </button>
                </div>
              </form>
            </section>
          </div>
        )}
        {props.adminAccess && deckPickerOpen && (
          <AdminDeckModal
            game={game}
            canPick={yourTurn && !hasAnyPendingChoice}
            onPick={props.onAdminPick}
            onClose={() => setDeckPickerOpen(false)}
          />
        )}
        {game.status === "won" && winStage === "modal" && (
          <VictoryModal
            winner={winner}
            localPlayer={user}
            totalPlayers={game.players.length}
            isLocalWinner={game.winnerId === profile.id}
            roundSeconds={roundSeconds}
            cardsPlayed={game.playedHistory.length}
            onRematch={props.onRematch}
            onBack={onBack}
          />
        )}
        <AnimatePresence>
          {pendingWildCard && (
            <WildColorWheel card={pendingWildCard} rules={game.rules} onChoose={props.chooseColor} />
          )}
          {!pendingWildCard && game.status === "playing" && game.pendingHandSwap?.playerId === profile.id && (
            <SevenSwapModal
              game={game}
              localPlayerId={profile.id}
              onSelectTarget={props.onChooseHandSwap}
              onKeepHand={props.onKeepHand}
            />
          )}
          {!pendingWildCard && game.status === "playing" && game.pendingHandRotation?.playerId === profile.id && (
            <ZeroRotationModal
              game={game}
              onConfirm={props.onConfirmHandRotation}
              onSkip={props.onSkipHandRotation}
            />
          )}
        </AnimatePresence>
      </section>
    </main>
  );
}

function DrawCardFlights({
  flights,
  game,
  profileId,
  tableAreaRef,
}: {
  flights: CardFlight[];
  game: GameState;
  profileId: string;
  tableAreaRef?: { current: HTMLElement | null };
}) {
  const isLarge = game.players.length > 4;
  const opponents = useMemo(
    () => (isLarge ? [] : getOpponentSeats(game.players, profileId)),
    [isLarge, game.players, profileId],
  );

  const computedFlights = useMemo(() => {
    if (flights.length === 0) return [];
    const opponentFallbackRatios: Record<1 | 2 | 3, { rx: number; ry: number }> = {
      1: { rx: 0.58, ry: 0.135 },
      2: { rx: 0.21, ry: 0.53 },
      3: { rx: 0.79, ry: 0.53 },
    };

    const container = tableAreaRef?.current ?? null;
    const containerRect = container?.getBoundingClientRect();
    const hasBox = Boolean(container && containerRect && containerRect.width > 0 && containerRect.height > 0);
    const width = containerRect?.width || 1000;
    const height = containerRect?.height || 700;

    let originX = width * 0.34;
    let originY = height * 0.28;
    if (hasBox && container && containerRect) {
      const pileEl = container.querySelector(".uno-draw-pile") || container.querySelector(".uno-draw-station");
      if (pileEl) {
        const pileRect = pileEl.getBoundingClientRect();
        originX = pileRect.left + pileRect.width / 2 - containerRect.left;
        originY = pileRect.top + pileRect.height / 2 - containerRect.top;
      }
    }

    const baseTargetCache = new Map<string, { x: number; y: number } | null>();
    const resolveBaseTarget = (targetId: string | undefined, isSelf: boolean, seat?: 1 | 2 | 3) => {
      if (!targetId) return null;
      if (baseTargetCache.has(targetId)) return baseTargetCache.get(targetId) ?? null;

      let resolved: { x: number; y: number } | null = null;
      if (hasBox && container && containerRect) {
        let el: Element | null = null;
        if (isSelf) {
          el = container.querySelector('[data-self-hand-target="true"]');
        } else if (isLarge) {
          el = container.querySelector(`[data-player-tile-id="${targetId}"]`);
        } else {
          el =
            container.querySelector(`[data-seat-player-id="${targetId}"] .game-avatar-shell`) ||
            container.querySelector(`[data-seat-player-id="${targetId}"]`);
        }
        if (el) {
          const rect = el.getBoundingClientRect();
          resolved = {
            x: rect.left + rect.width / 2 - containerRect.left,
            y: rect.top + rect.height / 2 - containerRect.top,
          };
        }
      }

      if (!resolved) {
        if (isSelf) {
          resolved = { x: width * 0.51, y: height * 0.86 };
        } else if (isLarge) {
          const idx = Math.max(0, game.players.findIndex((p) => p.id === targetId));
          const cols = Math.min(5, Math.max(2, game.players.length));
          const col = idx % cols;
          const row = Math.floor(idx / cols);
          resolved = {
            x: width * (0.18 + (col / Math.max(1, cols - 1)) * 0.64),
            y: height * (0.14 + Math.min(2, row) * 0.06),
          };
        } else if (seat) {
          const fallback = opponentFallbackRatios[seat];
          resolved = { x: width * fallback.rx, y: height * fallback.ry };
        }
      }

      baseTargetCache.set(targetId, resolved);
      return resolved;
    };

    const eliminatedIds = new Set(
      game.players.filter((player) => player.eliminated).map((player) => player.id),
    );

    return flights.flatMap((flight) => {
      if (flight.targetId && eliminatedIds.has(flight.targetId)) return [];
      const isSelf = flight.targetId === profileId;
      if (isSelf && flight.kind === "draw" && flight.card.id.startsWith("hidden-")) {
        return [];
      }
      const isNeutral = flight.kind === "neutral-draw";
      const opponent = opponents.find(({ player }) => player.id === flight.targetId);
      const baseTarget = isNeutral
        ? { x: originX + 18, y: originY + 34 }
        : resolveBaseTarget(flight.targetId, isSelf, opponent?.seat);
      if (!baseTarget) return [];

      const batchTotal = Math.max(1, flight.totalCount ?? 1);
      const batchIndex = flight.batchIndex ?? 0;
      const centeredIndex = batchIndex - (batchTotal - 1) / 2;
      const fanStep = isSelf ? Math.min(18, Math.round(136 / batchTotal)) : 4;
      const targetX = baseTarget.x + (isNeutral ? 0 : centeredIndex * fanStep);
      const targetY = baseTarget.y + (isNeutral ? 0 : isSelf ? Math.abs(centeredIndex) * 2.4 : 0);

      const dx = Math.round(targetX - originX);
      const dy = Math.round(targetY - originY);
      const arcLift = isNeutral ? 14 : Math.min(48, Math.max(18, Math.abs(dy) * 0.14));
      const midX = Math.round(dx * 0.45);
      const midY = Math.round(dy * 0.42 - arcLift);
      const showFront = !isNeutral && (flight.showFace ?? (isSelf && flight.kind !== "deal" && !flight.card.id.startsWith("hidden-")));
      const endRotate = isNeutral ? -18 : isSelf ? Number((centeredIndex * 2.2).toFixed(1)) : 0;
      const midRotate = batchIndex % 2 === 0 ? -12 : -4;
      const midScale = isNeutral ? 0.96 : isSelf ? 0.98 : isLarge ? 0.62 : 0.68;
      const endScale = isNeutral ? 0.92 : isSelf ? 0.86 : isLarge ? 0.34 : 0.4;
      const duration = flight.durationSec ?? (isNeutral ? 0.4 : isSelf ? 0.31 : 0.34);

      return [{
        flight,
        originX: Math.round(originX),
        originY: Math.round(originY),
        dx,
        dy,
        midX,
        midY,
        midScale,
        endScale,
        midRotate,
        endRotate,
        duration,
        isSelf,
        isNeutral,
        showFront,
      }];
    });
  }, [flights, game.players, profileId, isLarge, opponents, tableAreaRef]);

  if (computedFlights.length === 0) return null;

  return (
    <div className="draw-flight-layer" aria-hidden="true">
      {computedFlights.map((item) => (
        <div
          key={item.flight.id}
          className="draw-flight-anchor"
          style={{ left: `${item.originX}px`, top: `${item.originY}px` }}
        >
          <motion.div
            className={`uno-card-flight draw-flight ${item.isSelf ? "draw-to-self" : isLarge ? "draw-to-roster" : "draw-to-opponent"} ${item.isNeutral ? "is-neutral" : ""}`}
            initial={{ x: 0, y: 0, scale: 0.9, rotate: -32, opacity: 0.86 }}
            animate={
              item.isNeutral
                ? {
                    x: [0, Math.round(item.dx * 0.5), item.dx],
                    y: [0, -10, item.dy],
                    scale: [0.92, 0.98, 0.92],
                    rotate: [-32, -24, -18],
                    opacity: [0.76, 0.96, 0.84],
                  }
                : {
                    x: [0, item.midX, item.dx, item.dx],
                    y: [0, item.midY, item.dy, item.dy],
                    scale: [0.9, item.midScale, item.endScale, item.endScale * 0.98],
                    rotate: [-32, item.midRotate, item.endRotate, item.endRotate],
                    opacity: [0.88, 1, 1, 0],
                  }
            }
            transition={
              item.isNeutral
                ? { duration: item.duration, ease: [0.22, 1, 0.36, 1] }
                : {
                    duration: item.duration,
                    delay: item.flight.delay ?? 0,
                    times: [0, 0.45, 0.88, 1],
                    ease: [0.22, 1, 0.36, 1],
                  }
            }
          >
            {item.isNeutral
              ? <div className="draw-flight-neutral-card" />
              : item.showFront
                ? <CardView card={item.flight.card} small />
                : <CardBack className="flight-card-back" />}
          </motion.div>
        </div>
      ))}
    </div>
  );
}

function GameActionEffects({ game, profileId }: { game: GameState; profileId: string }) {
  const lastCard = game.playedHistory[game.playedHistory.length - 1];
  const [effectCard, setEffectCard] = useState<Card | null>(null);

  useEffect(() => {
    const actionKinds = ["skip", "skipAll", "drawAll", "drawPile", "reverse", "draw2", "draw4", "wild4", "draw6", "draw10"];
    if (!lastCard || !game.lastPlayerId || game.status === "won" || game.pendingColorSelection || game.pendingHandSwap || game.pendingHandRotation || !actionKinds.includes(lastCard.kind)) {
      setEffectCard(null);
      return;
    }
    setEffectCard(lastCard);
    const timer = window.setTimeout(() => setEffectCard(null), 1600);
    return () => window.clearTimeout(timer);
  }, [lastCard?.id, game.lastPlayerId, game.status, game.pendingColorSelection, game.pendingHandSwap, game.pendingHandRotation]);

  const isCurrentEffect = !!effectCard && effectCard.id === lastCard?.id && !!game.lastPlayerId && game.status === "playing";
  const playerCount = game.players.length;
  const actorIndex = isCurrentEffect ? game.players.findIndex((player) => player.id === game.lastPlayerId) : -1;
  const actorPlayer = actorIndex >= 0 ? game.players[actorIndex] : undefined;
  let targetIndex = -1;
  if (actorIndex >= 0 && playerCount > 0) {
    for (let step = 1; step <= playerCount; step++) {
      const candidateIdx = (actorIndex + game.direction * step + playerCount * 2) % playerCount;
      const candidate = game.players[candidateIdx];
      if (!candidate.eliminated || game.lastAction.includes(candidate.name)) {
        targetIndex = candidateIdx;
        break;
      }
    }
    if (targetIndex < 0) targetIndex = (actorIndex + game.direction + playerCount) % playerCount;
  }
  const targetPlayer = targetIndex >= 0 ? game.players[targetIndex] : undefined;
  const targetSeat = targetPlayer && game.players.length <= 4
    ? getOpponentSeats(game.players, profileId).find(({ player }) => player.id === targetPlayer.id)?.seat
    : targetPlayer
      ? 1
      : undefined;
  const seat = targetPlayer?.id === profileId ? "self" : targetSeat ?? -1;
  const isDrawAction = !!effectCard && ["draw2", "draw4", "wild4", "draw6", "draw10"].includes(effectCard.kind);
  const drawLabel = effectCard?.kind === "draw2" ? "+2" : effectCard?.kind === "draw6" ? "+6" : effectCard?.kind === "draw10" ? "+10" : "+4";

  return <div className="game-action-effects" aria-hidden="true">
    <AnimatePresence>
      {isCurrentEffect && effectCard?.kind === "skip" && targetPlayer && <motion.div
        key={`skip-${effectCard.id}`}
        className={`skip-effect seat-${seat} ${effectCard.color}`}
        initial={{ opacity: 0, scale: 0.55, y: 12 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.7, y: -16 }}
        transition={{ duration: 0.28 }}
      >
        <span className="skip-symbol">{"\u2298"}</span>
        <small>{targetPlayer.name}</small>
        <b>SKIPPED</b>
      </motion.div>}
      {isCurrentEffect && effectCard?.kind === "drawPile" && targetPlayer && <motion.div
        key={`pick-${effectCard.id}`}
        className={`skip-effect draw-pop seat-${seat} ${game.currentColor}`}
        initial={{ opacity: 0, scale: 0.45, y: 14 }}
        animate={{ opacity: 1, scale: [0.45, 1.15, 1], y: 0 }}
        exit={{ opacity: 0, scale: 0.7, y: -16 }}
        transition={{ duration: 0.34 }}
      >
        <span className="skip-symbol draw-pop-num pick-pop-label">PICK</span>
        <small>{targetPlayer.name}</small>
        <b>{`UNTIL ${game.currentColor.toUpperCase()}`}</b>
      </motion.div>}
      {isCurrentEffect && isDrawAction && targetPlayer && <motion.div
        key={`draw-${effectCard.id}`}
        className={`skip-effect draw-pop seat-${seat} ${game.currentColor}`}
        initial={{ opacity: 0, scale: 0.45, y: 14 }}
        animate={{ opacity: 1, scale: [0.45, 1.15, 1], y: 0 }}
        exit={{ opacity: 0, scale: 0.7, y: -16 }}
        transition={{ duration: 0.34 }}
      >
        <span className="skip-symbol draw-pop-num">{drawLabel}</span>
        <small>{targetPlayer.name}</small>
        <b>{game.pendingDraw > 0 ? "STACK OR DRAW" : "CARDS"}</b>
      </motion.div>}
      {isCurrentEffect && effectCard?.kind === "reverse" && <motion.div
        key={`rev-${effectCard.id}`}
        className="reverse-effect"
        initial={{ opacity: 0, scale: 0.6, rotate: -90 }}
        animate={{ opacity: 1, scale: 1, rotate: 0 }}
        exit={{ opacity: 0, scale: 0.7, rotate: 90 }}
        transition={{ duration: 0.35 }}
      >
        <span>{"\u21bb"}</span>
        <small>REVERSED</small>
      </motion.div>}
      {isCurrentEffect && effectCard?.kind === "skipAll" && <motion.div
        key={`skipall-${effectCard.id}`}
        className="reverse-effect"
        initial={{ opacity: 0, scale: 0.6, rotate: -60 }}
        animate={{ opacity: 1, scale: 1, rotate: 0 }}
        exit={{ opacity: 0, scale: 0.7 }}
        transition={{ duration: 0.32 }}
      >
        <span>{"\u21bb"}</span>
        <small>{actorPlayer ? `${actorPlayer.name} PLAYS AGAIN` : "SKIP ALL"}</small>
      </motion.div>}
      {isCurrentEffect && effectCard?.kind === "drawAll" && <motion.div
        key={`alldrop-${effectCard.id}`}
        className="reverse-effect all-drop-effect"
        initial={{ opacity: 0, scale: 0.6, y: 10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.7 }}
        transition={{ duration: 0.32 }}
      >
        <span>ALL DROP</span>
        <small>{actorPlayer ? `${actorPlayer.name} DROPPED ${game.currentColor.toUpperCase()}` : "COLOR CLEARED"}</small>
      </motion.div>}
    </AnimatePresence>
  </div>;
}


