import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const ADMIN_COOKIE_NAME = "uno_view_pref";
const ADMIN_TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

function getAdminSecret(): string {
  const raw = process.env.UNO_ADMIN_SECRET;
  return typeof raw === "string" ? raw : "";
}

function digestSha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function safeEqualUtf8(a: string, b: string): boolean {
  return timingSafeEqual(digestSha256(a), digestSha256(b));
}

export function isAdminSecretConfigured(): boolean {
  return getAdminSecret().length > 0;
}

/** Verifies an entered value against UNO_ADMIN_SECRET in constant time without hardcoding any secret. */
export function isAdminSecretMatch(candidate: string): boolean {
  const secret = getAdminSecret();
  if (!secret || typeof candidate !== "string" || candidate.length === 0) return false;
  return safeEqualUtf8(candidate, secret);
}

function signPayload(payloadB64: string, secret: string): string {
  return createHmac("sha256", secret).update(payloadB64).digest("base64url");
}

export function signAdminToken(userId: string, secret = getAdminSecret()): string | null {
  if (!secret || !userId) return null;
  const payload = JSON.stringify({ uid: userId, exp: Date.now() + ADMIN_TOKEN_TTL_MS });
  const payloadB64 = Buffer.from(payload, "utf8").toString("base64url");
  const sig = signPayload(payloadB64, secret);
  return `${payloadB64}.${sig}`;
}

export function verifyAdminToken(token: string | undefined, expectedUserId: string, secret = getAdminSecret()): boolean {
  if (!secret || !token || !expectedUserId) return false;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return false;
  const payloadB64 = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!payloadB64 || !sig) return false;
  const expectedSig = signPayload(payloadB64, secret);
  if (!safeEqualUtf8(sig, expectedSig)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as { uid?: unknown; exp?: unknown };
    return parsed.uid === expectedUserId && typeof parsed.exp === "number" && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

export function parseCookieValue(cookieHeader: string | null, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

export function isAuthorizedAdminCookie(cookieHeader: string | null, userId: string): boolean {
  return verifyAdminToken(parseCookieValue(cookieHeader, ADMIN_COOKIE_NAME), userId);
}

export function isSessionAdmin(
  cookieHeader: string | null,
  userId: string,
  adminPlayerIds?: string[],
): boolean {
  if (!isAdminSecretConfigured() || !userId) return false;
  return Boolean(adminPlayerIds?.includes(userId) || isAuthorizedAdminCookie(cookieHeader, userId));
}

export function isHttpsRequest(headers: Headers, protocol?: string): boolean {
  const forwarded = headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (forwarded) return forwarded === "https";
  return protocol === "https:";
}

export function buildAdminCookieHeader(userId: string, secure: boolean): string | null {
  const token = signAdminToken(userId);
  if (!token) return null;
  const parts = [
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(ADMIN_TOKEN_TTL_MS / 1000)}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
