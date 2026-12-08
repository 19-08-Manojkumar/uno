export const PLAYER_AVATARS = [
  "\u{1F98A}",
  "\u{1F984}",
  "\u{1F43C}",
  "\u{1F438}",
  "\u{1F42F}",
  "\u{1F419}",
  "\u{1F989}",
  "\u{1F432}",
] as const;

export const LEGACY_MOJIBAKE_AVATARS: Record<string, string> = {
  "\u00f0\u0178\u00a6\u0160": PLAYER_AVATARS[0],
  "\u00f0\u0178\u00a6\u201e": PLAYER_AVATARS[1],
  "\u00f0\u0178\u0090\u00bc": PLAYER_AVATARS[2],
  "\u00f0\u0178\u0090\u00b8": PLAYER_AVATARS[3],
  "\u00f0\u0178\u0090\u00af": PLAYER_AVATARS[4],
  "\u00f0\u0178\u0090\u2122": PLAYER_AVATARS[5],
  "\u00f0\u0178\u00a6\u2030": PLAYER_AVATARS[6],
  "\u00f0\u0178\u0090\u00b2": PLAYER_AVATARS[7],
};

export type PlayerProfile = {
  id: string;
  name: string;
  avatar: string;
  customSaved?: boolean;
};

const NAME_ADJECTIVES = [
  "Blaze",
  "Neon",
  "Turbo",
  "Cosmic",
  "Swift",
  "Lucky",
  "Hyper",
  "Pixel",
  "Shadow",
  "Flash",
  "Vibe",
  "Nova",
  "Storm",
  "Crisp",
  "Wild",
  "Dash",
  "Apex",
  "Mint",
  "Frost",
  "Solar",
] as const;

const NAME_NOUNS = [
  "Fox",
  "Lynx",
  "Panda",
  "Drake",
  "Owl",
  "Tiger",
  "Wolf",
  "Hawk",
  "Toad",
  "Otter",
  "Cobra",
  "Puma",
  "Raven",
  "Koala",
  "Viper",
  "Ace",
  "Joker",
  "Spark",
  "Comet",
  "Falcon",
] as const;

function randomIndex(maxExclusive: number): number {
  if (maxExclusive <= 1) return 0;
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0] % maxExclusive;
  }
  return Math.floor(Math.random() * maxExclusive);
}

function createProfileUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `guest-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizePlayerAvatar(avatar: unknown, fallback: string = PLAYER_AVATARS[0]): string {
  if (typeof avatar !== "string") return fallback;
  if (LEGACY_MOJIBAKE_AVATARS[avatar]) return LEGACY_MOJIBAKE_AVATARS[avatar];
  return (PLAYER_AVATARS as readonly string[]).includes(avatar) ? avatar : fallback;
}

export function generateRandomAvatar(excludeAvatar?: string): string {
  const pool = excludeAvatar && PLAYER_AVATARS.length > 1
    ? PLAYER_AVATARS.filter((item) => item !== excludeAvatar)
    : [...PLAYER_AVATARS];
  return pool[randomIndex(pool.length)] ?? PLAYER_AVATARS[0];
}

/**
 * Generates a unique-style random display name guaranteed to satisfy the 2..18 char profile constraint.
 */
export function generateRandomName(excludeName?: string): string {
  const blocked = (excludeName ?? "").trim().toLowerCase();
  for (let attempt = 0; attempt < 12; attempt++) {
    const adj = NAME_ADJECTIVES[randomIndex(NAME_ADJECTIVES.length)];
    const noun = NAME_NOUNS[randomIndex(NAME_NOUNS.length)];
    const tag = 10 + randomIndex(90);
    const candidate = `${adj}${noun}${tag}`.slice(0, 18);
    if (candidate.length >= 2 && candidate.toLowerCase() !== blocked) {
      return candidate;
    }
  }
  return `Player${100 + randomIndex(900)}`.slice(0, 18);
}

export function generateRandomProfile(options?: {
  existingId?: string;
  excludeName?: string;
  excludeAvatar?: string;
}): PlayerProfile {
  return {
    id: options?.existingId && options.existingId !== "guest" ? options.existingId : createProfileUuid(),
    name: generateRandomName(options?.excludeName),
    avatar: generateRandomAvatar(options?.excludeAvatar),
    customSaved: false,
  };
}

/**
 * Resolves a stored localStorage profile JSON string.
 * Uncustomized default "Player One" profiles are automatically upgraded to a unique random identity.
 */
export function resolveStoredProfile(rawJson: string | null): PlayerProfile {
  if (!rawJson) {
    return generateRandomProfile();
  }
  try {
    const parsed = JSON.parse(rawJson) as Partial<PlayerProfile>;
    const existingId = typeof parsed.id === "string" && parsed.id.trim() ? parsed.id : createProfileUuid();
    const rawName = typeof parsed.name === "string" ? parsed.name.trim() : "";
    const isDefaultPlaceholder = !parsed.customSaved && (!rawName || rawName === "Player One");

    if (isDefaultPlaceholder) {
      return generateRandomProfile({ existingId });
    }

    return {
      id: existingId,
      name: (rawName.length >= 2 ? rawName : generateRandomName()).slice(0, 18),
      avatar: normalizePlayerAvatar(parsed.avatar, generateRandomAvatar()),
      customSaved: Boolean(parsed.customSaved),
    };
  } catch {
    return generateRandomProfile();
  }
}
