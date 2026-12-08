export const TABLE_QUICK_EMOJIS = [
  { id: "smile", emoji: "\u{1F60A}", label: "Smile" },
  { id: "joy", emoji: "\u{1F602}", label: "Laugh" },
  { id: "wink", emoji: "\u{1F609}", label: "Wink" },
  { id: "fire", emoji: "\u{1F525}", label: "Fire" },
  { id: "party", emoji: "\u{1F973}", label: "Party" },
  { id: "cool", emoji: "\u{1F60E}", label: "Cool" },
  { id: "cry", emoji: "\u{1F62D}", label: "Crying" },
  { id: "angry", emoji: "\u{1F621}", label: "Salty" },
  { id: "clap", emoji: "\u{1F44F}", label: "Clap" },
  { id: "shock", emoji: "\u{1F631}", label: "Shocked" },
] as const;

export const PROFILE_QUICK_TEXTS = [
  "Hi!",
  "Nice move!",
  "Gotcha!",
  "Hurry up!",
] as const;

export type StickerTone = "lime" | "red" | "blue" | "gold" | "green" | "violet";

export type TableStickerDefinition = {
  id: string;
  title: string;
  badge: string;
  subtitle: string;
  tone: StickerTone;
};

export const TABLE_STICKERS: readonly TableStickerDefinition[] = [
  { id: "uno-fire", title: "UNO!", badge: "\u{1F525}", subtitle: "ONE LEFT", tone: "gold" },
  { id: "no-u", title: "NO U!", badge: "\u21c4", subtitle: "REVERSED", tone: "blue" },
  { id: "rip-plus4", title: "+4 RIP", badge: "\u{1F480}", subtitle: "GOOD LUCK", tone: "red" },
  { id: "gg-crown", title: "GG EZ", badge: "\u{1F451}", subtitle: "CROWNED", tone: "lime" },
  { id: "nice-zap", title: "NICE!", badge: "\u26a1", subtitle: "CLEAN PLAY", tone: "green" },
  { id: "panic-sos", title: "PANIC!", badge: "\u{1F631}", subtitle: "HELP ME", tone: "red" },
  { id: "hurry-up", title: "HURRY!", badge: "\u23f1\uFE0F", subtitle: "YOUR MOVE", tone: "blue" },
  { id: "big-vibe", title: "VIBE", badge: "\u{1F49C}", subtitle: "LOVE IT", tone: "violet" },
];

export const TABLE_QUICK_PHRASES = [
  "Nice move!",
  "Oops!",
  "Good game!",
  "UNO!",
] as const;

const STICKER_MAP = new Map(TABLE_STICKERS.map((sticker) => [sticker.id, sticker]));

export function findTableSticker(stickerId: string | undefined): TableStickerDefinition | undefined {
  if (!stickerId) return undefined;
  return STICKER_MAP.get(stickerId);
}
