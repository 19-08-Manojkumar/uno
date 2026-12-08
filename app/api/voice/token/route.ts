import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { authorizeRequest, jsonError } from "../../../../lib/supabase-server";
import { MAX_ROOM_PLAYERS } from "../../../../lib/online-game";

export const runtime = "nodejs";

function signSfuJwt(params: {
  apiKey: string;
  apiSecret: string;
  userId: string;
  userName: string;
  roomId: string;
  ttlSeconds?: number;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + (params.ttlSeconds ?? 3600);
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString("base64url");
  // Compatible with LiveKit / standard WebRTC SFU room-join claims without exposing provider secrets to the browser.
  const payload = {
    iss: params.apiKey,
    sub: params.userId,
    name: params.userName,
    nbf: nowSec,
    exp: expSec,
    video: {
      roomJoin: true,
      room: `uno-${params.roomId}`,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    },
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", params.apiSecret).update(`${headerB64}.${payloadB64}`).digest("base64url");
  return `${headerB64}.${payloadB64}.${sig}`;
}

export async function POST(request: NextRequest) {
  const authorized = await authorizeRequest(request);
  if (!authorized) return jsonError("Supabase sign-in is missing or expired.", 401);

  let body: { roomId?: string; playerName?: string };
  try {
    body = await request.json();
  } catch {
    return jsonError("Invalid request body.");
  }
  if (!body.roomId) return jsonError("A room id is required.");

  const { data: membership } = await authorized.admin
    .from("room_players")
    .select("room_id")
    .eq("room_id", body.roomId)
    .eq("player_id", authorized.user.id)
    .maybeSingle();
  if (!membership) return jsonError("You are not a member of this room.", 403);

  const sfuUrl = process.env.VOICE_SFU_URL?.trim();
  const apiKey = process.env.VOICE_SFU_API_KEY?.trim();
  const apiSecret = process.env.VOICE_SFU_API_SECRET?.trim();

  if (!sfuUrl || !apiKey || !apiSecret) {
    return Response.json({
      enabled: false,
      reason: "Optional SFU voice server is not configured (VOICE_SFU_URL / VOICE_SFU_API_KEY / VOICE_SFU_API_SECRET).",
    });
  }

  const provider = process.env.VOICE_SFU_PROVIDER?.trim() || "sfu-webrtc";
  const token = signSfuJwt({
    apiKey,
    apiSecret,
    userId: authorized.user.id,
    userName: (body.playerName || "Player").slice(0, 18),
    roomId: body.roomId,
  });

  return Response.json({
    enabled: true,
    provider,
    sfuUrl,
    token,
    roomName: `uno-${body.roomId}`,
    maxParticipants: MAX_ROOM_PLAYERS,
  });
}
