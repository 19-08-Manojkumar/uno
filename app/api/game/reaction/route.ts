import type { NextRequest } from "next/server";
import { authorizeRequest, jsonError } from "../../../../lib/supabase-server";
import { buildTableReactionBroadcast, publishRoomBroadcast, type TableReactionKind } from "../../../../lib/realtime-broadcast";
import { normalizePlayerAvatar } from "../../../../lib/player-profile";

type ReactionBody = {
  roomId?: string;
  reactionId?: string;
  targetId?: string;
  targetName?: string;
  kind?: TableReactionKind;
  content?: string;
  stickerId?: string;
  actorName?: string;
  actorAvatar?: string;
  createdAt?: number;
};

export async function POST(request: NextRequest) {
  const auth = await authorizeRequest(request);
  if (!auth) return jsonError("Authentication required.", 401);

  const body = (await request.json().catch(() => ({}))) as ReactionBody;
  const roomId = typeof body.roomId === "string" ? body.roomId.trim() : "";
  const content = typeof body.content === "string" ? body.content.trim() : "";
  const kind = body.kind;

  if (!roomId || !content || (kind !== "emoji" && kind !== "sticker" && kind !== "text")) {
    return jsonError("Invalid table reaction payload.", 400);
  }

  const [{ data: membership, error: memberError }, { data: profileRow }] = await Promise.all([
    auth.admin
      .from("room_players")
      .select("player_id")
      .eq("room_id", roomId)
      .eq("player_id", auth.user.id)
      .maybeSingle(),
    auth.admin
      .from("player_profiles")
      .select("username, avatar")
      .eq("id", auth.user.id)
      .maybeSingle(),
  ]);

  if (memberError) return jsonError(memberError.message, 500);
  if (!membership) return jsonError("You are not in this room.", 403);

  const actorName = typeof profileRow?.username === "string" && profileRow.username.trim().length >= 2
    ? profileRow.username.trim()
    : (typeof body.actorName === "string" && body.actorName.trim()) || "Player";
  const actorAvatar = normalizePlayerAvatar(profileRow?.avatar ?? body.actorAvatar);

  const payload = buildTableReactionBroadcast({
    roomId,
    reactionId: typeof body.reactionId === "string" && body.reactionId.trim() ? body.reactionId.trim().slice(0, 64) : undefined,
    actorId: auth.user.id,
    actorName,
    actorAvatar,
    targetId: typeof body.targetId === "string" ? body.targetId : undefined,
    targetName: typeof body.targetName === "string" ? body.targetName : undefined,
    kind,
    content,
    stickerId: typeof body.stickerId === "string" ? body.stickerId : undefined,
    createdAt: typeof body.createdAt === "number" ? body.createdAt : Date.now(),
  });

  await publishRoomBroadcast(auth.admin, roomId, "table_reaction", payload);
  return Response.json({ ok: true, reactionId: payload.reactionId });
}
