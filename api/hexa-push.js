import webpush from "web-push";
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:admin@hexachi.app";

const supabaseAdmin = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  : null;

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

function json(res, status, body) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  return res.status(status).json(body);
}

function text(value, fallback) {
  const valueText = String(value ?? "").trim();
  return valueText || fallback;
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") return json(res, 204, null);

  if (req.method === "GET") {
    return json(res, 200, {
      ok: true,
      service: "hexachi-push",
      configured: Boolean(supabaseAdmin && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY),
      message: "Push endpoint is online. Use POST to send a notification.",
    });
  }

  if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
  if (!supabaseAdmin) return json(res, 500, { error: "Supabase server credentials are not configured." });
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return json(res, 500, { error: "VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY are not configured." });

  try {
    const authHeader = String(req.headers.authorization || "");
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    if (!token) return json(res, 401, { error: "Missing Supabase access token" });

    const { data: authData, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !authData?.user?.id) return json(res, 401, { error: "Invalid Supabase session" });

    const actorId = authData.user.id;
    const body = req.body || {};
    const kind = body.kind === "call" ? "call" : "message";
    let recipientIds = [];

    if (kind === "call") {
      if (body.callee_id) recipientIds = [String(body.callee_id)];
    } else {
      const conversationId = String(body.conversation_id || "").trim();
      if (!conversationId) return json(res, 400, { error: "conversation_id is required" });
      const { data: members, error: memberError } = await supabaseAdmin
        .from("conversation_members")
        .select("user_id")
        .eq("conversation_id", conversationId)
        .neq("user_id", actorId);
      if (memberError) return json(res, 500, { error: memberError.message });
      recipientIds = (members || []).map((row) => row.user_id).filter(Boolean);
    }

    recipientIds = [...new Set(recipientIds.filter((id) => String(id) !== String(actorId)))];
    if (!recipientIds.length) return json(res, 200, { ok: true, sent: 0, recipients: 0 });

    const { data: senderProfile } = await supabaseAdmin
      .from("profiles")
      .select("id,username,full_name,avatar_url")
      .eq("id", actorId)
      .maybeSingle();

    const title = text(body.title, senderProfile?.full_name || senderProfile?.username || "hexachi");
    const messageBody = text(
      body.body,
      kind === "call"
        ? (body.call_type === "video" ? "📹 Incoming video call" : "📞 Incoming voice call")
        : "You have a new message."
    );

    const { data: subscriptions, error: subscriptionError } = await supabaseAdmin
      .from("push_subscriptions")
      .select("id,user_id,subscription")
      .in("user_id", recipientIds);
    if (subscriptionError) return json(res, 500, { error: subscriptionError.message });

    const inboxRows = recipientIds.map((user_id) => ({
      user_id,
      kind,
      title,
      body: messageBody,
      data: {
        kind,
        url: body.url || "/",
        conversation_id: body.conversation_id || null,
        message_id: body.message_id || null,
        call_id: body.call_id || null,
        call_type: body.call_type || null,
      },
    }));
    const { error: inboxError } = await supabaseAdmin.from("notifications").insert(inboxRows);
    if (inboxError) return json(res, 500, { error: `Could not save inbox notification: ${inboxError.message}` });

    const payload = JSON.stringify({
      title,
      body: messageBody,
      icon: "/favicon.ico",
      badge: "/favicon.ico",
      tag: kind === "call" ? `call-${body.call_id || Date.now()}` : `message-${body.conversation_id || Date.now()}`,
      requireInteraction: kind === "call",
      kind,
      data: {
        kind,
        url: body.url || "/",
        conversation_id: body.conversation_id || null,
        message_id: body.message_id || null,
        call_id: body.call_id || null,
        call_type: body.call_type || null,
      },
    });

    let sent = 0;
    let removed = 0;
    let failed = 0;

    for (const item of subscriptions || []) {
      if (!item?.subscription) continue;
      try {
        await webpush.sendNotification(item.subscription, payload);
        sent += 1;
      } catch (error) {
        const status = Number(error?.statusCode || 0);
        failed += 1;
        if (status === 404 || status === 410) {
          await supabaseAdmin.from("push_subscriptions").delete().eq("id", item.id);
          removed += 1;
        } else {
          console.warn("hexachi web push delivery failed:", status, error?.message || error);
        }
      }
    }

    return json(res, 200, {
      ok: true,
      sent,
      failed,
      removed,
      recipients: recipientIds.length,
      subscriptions: (subscriptions || []).length,
    });
  } catch (error) {
    console.error("hexachi push handler:", error);
    return json(res, 500, { error: error?.message || "Push notification failed." });
  }
}
