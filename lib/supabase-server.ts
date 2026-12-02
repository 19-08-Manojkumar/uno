import { createClient, type User } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";

function createAdminClient(url: string, secretKey: string) {
  return createClient(url, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export type AuthorizedRequest = { user: User; admin: ReturnType<typeof createAdminClient> };

export async function authorizeRequest(request: NextRequest): Promise<AuthorizedRequest | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const authorization = request.headers.get("authorization");
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!url || !publishableKey || !secretKey || !token) return null;

  const authClient = createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await authClient.auth.getUser(token);
  if (error || !data.user) return null;

  const admin = createAdminClient(url, secretKey);
  return { user: data.user, admin };
}

export function jsonError(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}
