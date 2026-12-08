import { createHash } from "node:crypto";
import { createClient, type User } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";

type CachedAuthEntry = {
  user: User;
  expiresAtMs: number;
};

const AUTH_CACHE_TTL_MS = 30_000;
const AUTH_CACHE_MAX_ENTRIES = 512;
const verifiedTokenCache = new Map<string, CachedAuthEntry>();
const cachedAdminClients = new Map<string, ReturnType<typeof createAdminClient>>();

function createAdminClient(url: string, secretKey: string) {
  return createClient(url, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function getSharedAdminClient(url: string, secretKey: string) {
  const key = `${url}::${secretKey.slice(0, 12)}`;
  const existing = cachedAdminClients.get(key);
  if (existing) return existing;
  const created = createAdminClient(url, secretKey);
  if (cachedAdminClients.size > 8) cachedAdminClients.clear();
  cachedAdminClients.set(key, created);
  return created;
}

function parseJwtExpiryMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

export type AuthorizedRequest = { user: User; admin: ReturnType<typeof createAdminClient> };

export async function authorizeRequest(request: NextRequest): Promise<AuthorizedRequest | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const authorization = request.headers.get("authorization");
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!url || !publishableKey || !secretKey || !token) return null;

  const admin = getSharedAdminClient(url, secretKey);
  const now = Date.now();
  const tokenHash = createHash("sha256").update(token, "utf8").digest("base64url");
  const cached = verifiedTokenCache.get(tokenHash);
  if (cached && cached.expiresAtMs > now) {
    return { user: cached.user, admin };
  }
  if (cached) verifiedTokenCache.delete(tokenHash);

  const authClient = createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await authClient.auth.getUser(token);
  if (error || !data.user) return null;

  const jwtExpMs = parseJwtExpiryMs(token);
  const expiresAtMs = jwtExpMs
    ? Math.min(now + AUTH_CACHE_TTL_MS, Math.max(now, jwtExpMs - 5_000))
    : now + AUTH_CACHE_TTL_MS;
  if (expiresAtMs > now + 1_000) {
    if (verifiedTokenCache.size >= AUTH_CACHE_MAX_ENTRIES) {
      verifiedTokenCache.clear();
    }
    verifiedTokenCache.set(tokenHash, { user: data.user, expiresAtMs });
  }

  return { user: data.user, admin };
}

export function jsonError(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}
