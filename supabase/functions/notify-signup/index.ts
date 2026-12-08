// ═══════════════════════════════════════════════════════════════════════════
//  notify-signup — 새 회원이 가입하면 사장님 카카오톡('나에게 보내기')으로 알린다.
//
//  두 가지 방식 모두 받는다.
//   ① 앱에서 호출:  Authorization: Bearer <회원 JWT>   (본인 가입 알림만)
//   ② DB 웹훅(Database Webhook):  x-bc-webhook-secret: <NOTIFY_SECRET>
//      Supabase Dashboard → Database → Webhooks → profiles INSERT 로 연결
//
//  카카오 설정이 없거나 전송이 실패해도 가입은 그대로 진행된다(로그만 남김).
//
//  배포:  supabase functions deploy notify-signup --no-verify-jwt
//  비밀값: supabase secrets set KAKAO_REST_API_KEY=... KAKAO_REFRESH_TOKEN=... NOTIFY_SECRET=...
// ═══════════════════════════════════════════════════════════════════════════

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";

const KAKAO_REST_API_KEY = Deno.env.get("KAKAO_REST_API_KEY") ?? "";
const KAKAO_CLIENT_SECRET = Deno.env.get("KAKAO_CLIENT_SECRET") ?? "";
const KAKAO_REFRESH_TOKEN = Deno.env.get("KAKAO_REFRESH_TOKEN") ?? "";
const KAKAO_ACCESS_TOKEN = Deno.env.get("KAKAO_ACCESS_TOKEN") ?? ""; // refresh 가 없을 때만 쓰는 임시 토큰
const NOTIFY_SECRET = Deno.env.get("NOTIFY_SECRET") ?? "";
const ADMIN_URL = Deno.env.get("ADMIN_URL") ?? "https://ollnuggi-sys.github.io/-bread-check/?admin=1";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-bc-webhook-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function kstStamp(iso?: string | null): string {
  const d = iso ? new Date(iso) : new Date();
  if (isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("month")}월 ${get("day")}일 ${get("hour")}:${get("minute")}`;
}

const admin = createClient(SUPABASE_URL, SERVICE_KEY || ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

/* ── 카카오 토큰 ─────────────────────────────────────────────────────────── */

async function readSetting(key: string): Promise<string | null> {
  const { data } = await admin.from("app_settings").select("value").eq("key", key).maybeSingle();
  return data?.value ?? null;
}

async function writeSetting(key: string, value: string): Promise<void> {
  await admin.from("app_settings").upsert({ key, value, updated_at: new Date().toISOString() });
}

async function refreshKakaoToken(): Promise<string | null> {
  const refresh = (await readSetting("kakao_refresh_token")) || KAKAO_REFRESH_TOKEN;
  if (!KAKAO_REST_API_KEY || !refresh) return KAKAO_ACCESS_TOKEN || null;

  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: KAKAO_REST_API_KEY,
    refresh_token: refresh,
  });
  if (KAKAO_CLIENT_SECRET) form.set("client_secret", KAKAO_CLIENT_SECRET);

  const res = await fetch("https://kauth.kakao.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
    body: form.toString(),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.access_token) {
    console.error("kakao token refresh failed", res.status, JSON.stringify(data));
    return KAKAO_ACCESS_TOKEN || null;
  }

  const expiresIn = Number(data.expires_in ?? 21600);
  await writeSetting("kakao_access_token", String(data.access_token));
  await writeSetting("kakao_access_token_exp", String(Date.now() + Math.max(expiresIn - 300, 60) * 1000));
  if (data.refresh_token) await writeSetting("kakao_refresh_token", String(data.refresh_token));
  return String(data.access_token);
}

async function getKakaoToken(): Promise<string | null> {
  if (!KAKAO_REST_API_KEY && !KAKAO_ACCESS_TOKEN) return null;
  const cached = await readSetting("kakao_access_token");
  const exp = Number((await readSetting("kakao_access_token_exp")) ?? 0);
  if (cached && exp > Date.now()) return cached;
  return await refreshKakaoToken();
}

async function sendKakao(text: string): Promise<{ sent: boolean; error?: string }> {
  let token = await getKakaoToken();
  if (!token) return { sent: false, error: "카카오 설정 없음 (KAKAO_REST_API_KEY/KAKAO_REFRESH_TOKEN)" };

  const template = {
    object_type: "text",
    text,
    link: { web_url: ADMIN_URL, mobile_web_url: ADMIN_URL },
    button_title: "승인하러 가기",
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const form = new URLSearchParams({ template_object: JSON.stringify(template) });
    const res = await fetch("https://kapi.kakao.com/v2/api/talk/memo/default/send", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
      },
      body: form.toString(),
    });
    const bodyText = await res.text();
    if (res.ok) return { sent: true };

    // 토큰이 만료됐으면 한 번 새로 받아 다시 보낸다
    if ((res.status === 401 || res.status === 403) && attempt === 0) {
      await writeSetting("kakao_access_token_exp", "0");
      const fresh = await refreshKakaoToken();
      if (fresh) { token = fresh; continue; }
    }
    console.error("kakao send failed", res.status, bodyText);
    return { sent: false, error: `카카오 전송 실패 ${res.status}: ${bodyText.slice(0, 300)}` };
  }
  return { sent: false, error: "카카오 전송 실패" };
}

/* ── 본체 ───────────────────────────────────────────────────────────────── */

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  if (!SUPABASE_URL) return json({ error: "server_misconfigured" }, 500);

  let profile: any = null;
  const webhookSecret = req.headers.get("x-bc-webhook-secret") ?? "";
  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();

  let payload: any = {};
  try { payload = await req.json(); } catch { /* 본문 없이 호출될 수 있다 */ }

  if (webhookSecret && NOTIFY_SECRET && webhookSecret === NOTIFY_SECRET) {
    // ② DB 웹훅: { type: 'INSERT', table: 'profiles', record: {...} }
    const record = payload?.record ?? payload;
    if (!record?.id) return json({ ok: false, error: "record 없음" }, 400);
    const { data } = await admin.from("profiles").select("*").eq("id", record.id).maybeSingle();
    profile = data ?? record;
  } else if (token) {
    // ① 앱 호출: 본인 알림만
    if (!ANON_KEY) return json({ error: "server_misconfigured" }, 500);
    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userErr } = await userClient.auth.getUser(token);
    if (userErr || !userData?.user) return json({ ok: false, error: "unauthenticated" }, 401);

    const { data } = await admin.from("profiles").select("*").eq("id", userData.user.id).maybeSingle();
    if (!data) return json({ ok: false, error: "no_profile" }, 404);
    if (payload?.member_id && payload.member_id !== data.id) {
      return json({ ok: false, error: "forbidden" }, 403);
    }
    profile = data;

    // 같은 사람이 연달아 호출해 사장님을 괴롭히지 않도록: 1시간 3건까지만
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count } = await admin.from("notifications")
      .select("id", { count: "exact", head: true })
      .eq("kind", "signup").eq("member_id", data.id).gte("created_at", hourAgo);
    if ((count ?? 0) >= 3) {
      return json({ ok: true, delivered: false, reason: "rate_limited" });
    }
  } else {
    return json({ ok: false, error: "unauthenticated" }, 401);
  }

  const who = [profile.nickname, profile.name && `(${profile.name})`].filter(Boolean).join(" ") || profile.email || "이름 없음";
  const lines = [
    "🍞 빵 검수 앱 가입 신청",
    who,
    profile.branch_name ? `지점: ${profile.branch_name}` : "",
    profile.phone ? `연락처: ${profile.phone}` : "",
    profile.email ? `메일: ${profile.email}` : "",
    kstStamp(profile.created_at),
    "앱 사장님 화면에서 승인해 주세요.",
  ].filter(Boolean);
  let text = lines.join("\n");
  if (text.length > 195) text = text.slice(0, 195) + "…";

  let result: { sent: boolean; error?: string };
  try {
    result = await sendKakao(text);
  } catch (e) {
    result = { sent: false, error: "예외: " + String((e as Error)?.message ?? e) };
  }

  // 앱 안에서도 볼 수 있도록 기록을 남긴다 (실패해도 가입은 그대로)
  try {
    await admin.from("notifications").insert({
      kind: "signup",
      member_id: profile.id,
      channel: "kakao",
      title: "가입 신청: " + who,
      body: text,
      sent: result.sent,
      error: result.error ?? null,
    });
  } catch (e) {
    console.error("notification log failed", String(e));
  }

  if (!result.sent) console.log("[notify-signup] 카카오 미발송:", result.error, "\n" + text);

  return json({ ok: true, delivered: result.sent, reason: result.error ?? null, preview: text });
});
