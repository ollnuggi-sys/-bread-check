// ═══════════════════════════════════════════════════════════════════════════
//  gemini-proxy — 빵 검수 앱의 AI 요청을 대신 보내 주는 서버 함수
//
//  · 로그인(JWT) 확인 → 승인된 회원인지 확인 → 하루 사용량 확인 → 구글 Gemini 호출
//  · 회원은 자기 Gemini API 키를 넣지 않아도 된다. 키는 서버(GEMINI_API_KEY)에만 있다.
//
//  배포:  supabase functions deploy gemini-proxy
//  비밀값: supabase secrets set GEMINI_API_KEY=AIza...
// ═══════════════════════════════════════════════════════════════════════════

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";

const DEFAULT_MODEL = Deno.env.get("GEMINI_DEFAULT_MODEL") ?? "gemini-3.6-flash";
const ALLOWED_MODELS = (Deno.env.get("GEMINI_ALLOWED_MODELS") ??
  "gemini-3.6-flash,gemini-3.8-flash,gemini-3.5-flash-lite,gemini-2.5-flash,gemini-2.5-flash-lite,gemini-2.0-flash")
  .split(",").map((s) => s.trim()).filter(Boolean);

// 요금제별 하루 사용 한도 (사진 1장 = 1회)
const PLAN_LIMITS: Record<string, number> = {
  free: 20,
  trial: 30,
  basic: 60,
  pro: 150,
  owner: 500,
};
const DEFAULT_LIMIT = Number(Deno.env.get("DAILY_LIMIT") ?? "20");

const MAX_INLINE_CHARS = 4_500_000; // base64 약 3.3MB
const MAX_PARTS = 16;
const UPSTREAM_TIMEOUT_MS = 55_000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

type Part = { text?: string; inline_data?: { mime_type?: string; data?: string } };

function limitFor(plan: string | null | undefined): number {
  const p = String(plan ?? "free");
  const n = PLAN_LIMITS[p];
  return Number.isFinite(n) ? n : DEFAULT_LIMIT;
}

function buildGenerationConfig(model: string) {
  const config: Record<string, unknown> = {
    temperature: 0.1,
    maxOutputTokens: 8192,
    responseMimeType: "application/json",
  };
  if (/^gemini-2\.5/.test(model)) config.thinkingConfig = { thinkingBudget: 2048 };
  else if (/^gemini-3/.test(model)) config.thinkingConfig = { thinkingLevel: "medium" };
  return config;
}

async function callGemini(model: string, parts: Part[], systemText: string) {
  const body: Record<string, unknown> = {
    contents: [{ role: "user", parts }],
    generationConfig: buildGenerationConfig(model),
  };
  if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };

  const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(GEMINI_API_KEY);

  async function once(payload: Record<string, unknown>) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let data: any = null;
      try { data = JSON.parse(text); } catch { /* 본문이 JSON 이 아닐 수 있다 */ }
      return { res, data, text };
    } finally {
      clearTimeout(timer);
    }
  }

  let out = await once(body);
  // thinking 설정을 모르는 모델이면 400 이 난다 → 설정을 빼고 한 번 더
  if (!out.res.ok && out.res.status === 400 && (body.generationConfig as any)?.thinkingConfig) {
    const config = buildGenerationConfig(model);
    delete (config as any).thinkingConfig;
    out = await once({ ...body, generationConfig: config });
  }
  return out;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  if (!SUPABASE_URL || !ANON_KEY) return json({ error: "server_misconfigured", message: "SUPABASE_URL/ANON_KEY 가 없습니다." }, 500);
  if (!GEMINI_API_KEY) return json({ error: "server_misconfigured", message: "GEMINI_API_KEY 가 설정되지 않았습니다." }, 500);
  if (!ALLOWED_MODELS.length) return json({ error: "server_misconfigured" }, 500);

  // ── 1. 로그인 확인 ──────────────────────────────────────────────────────
  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return json({ error: "unauthenticated", message: "로그인이 필요합니다." }, 401);
  }

  const userClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: userData, error: userErr } = await userClient.auth.getUser(token);
  if (userErr || !userData?.user) {
    return json({ error: "unauthenticated", message: "로그인이 만료되었습니다. 다시 로그인해 주세요." }, 401);
  }

  // ── 2. 승인된 회원인지 확인 ─────────────────────────────────────────────
  const { data: profile, error: profileErr } = await userClient
    .from("profiles")
    .select("id, nickname, name, role, status, plan, payment_status")
    .eq("id", userData.user.id)
    .single();

  if (profileErr || !profile) {
    return json({ error: "no_profile", message: "회원 정보를 찾을 수 없습니다." }, 403);
  }
  if (profile.status !== "approved") {
    const msg = profile.status === "pending"
      ? "아직 승인 대기 중이에요. 사장님 승인 뒤에 사용할 수 있습니다."
      : profile.status === "suspended"
        ? "이용이 정지된 계정이에요. 사장님께 문의해 주세요."
        : "승인되지 않은 계정이에요.";
    return json({ error: "not_approved", status: profile.status, message: msg }, 403);
  }

  // ── 3. 요청 형식 확인 ───────────────────────────────────────────────────
  let payload: any;
  try { payload = await req.json(); } catch { return json({ error: "bad_request", message: "요청 본문이 올바르지 않습니다." }, 400); }

  const parts: Part[] = Array.isArray(payload?.parts) ? payload.parts : [];
  if (!parts.length || parts.length > MAX_PARTS) {
    return json({ error: "bad_request", message: "사진과 글이 너무 많습니다." }, 400);
  }
  let inlineChars = 0;
  for (const p of parts) {
    if (p?.inline_data?.data) {
      if (typeof p.inline_data.data !== "string") {
        return json({ error: "bad_request", message: "사진 형식이 올바르지 않습니다." }, 400);
      }
      inlineChars += p.inline_data.data.length;
    }
  }
  if (inlineChars > MAX_INLINE_CHARS) {
    return json({ error: "too_large", message: "사진이 너무 큽니다. 장수를 줄여 주세요." }, 413);
  }

  const requested = String(payload?.model ?? "");
  const model = ALLOWED_MODELS.includes(requested) ? requested : DEFAULT_MODEL;
  const systemText = typeof payload?.systemText === "string" ? payload.systemText.slice(0, 20000) : "";

  // ── 4. 사용량 차감 ──────────────────────────────────────────────────────
  const limit = limitFor(profile.plan);
  const { data: usage, error: usageErr } = await userClient.rpc("consume_usage", { p_limit: limit });
  if (usageErr) {
    return json({ error: "usage_check_failed", message: "사용량 확인에 실패했습니다. 잠시 뒤 다시 시도해 주세요." }, 500);
  }
  if (!usage?.allowed) {
    if (usage?.reason === "limit") {
      return json({
        error: "usage_limit",
        message: `오늘 쓸 수 있는 횟수(${usage.limit}회)를 모두 썼어요. 내일 다시 되거나, 설정에서 내 Gemini 키를 넣으면 계속 쓸 수 있습니다.`,
        used: usage.used,
        limit: usage.limit,
      }, 429);
    }
    if (usage?.reason === "not_approved") {
      return json({ error: "not_approved", message: "아직 승인 대기 중이에요." }, 403);
    }
    return json({ error: "usage_check_failed", message: "사용량을 확인할 수 없습니다." }, 403);
  }

  // ── 5. 구글 Gemini 호출 ────────────────────────────────────────────────
  let out;
  try {
    out = await callGemini(model, parts, systemText);
  } catch (e) {
    await userClient.rpc("release_usage");
    return json({ error: "upstream", message: "AI 서버에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요." }, 502);
  }

  if (!out.res.ok) {
    // 모델을 못 찾으면 기본 모델로 한 번 더 (앱은 모델을 직접 바꿀 수 없으므로)
    if (out.res.status === 404 && model !== DEFAULT_MODEL) {
      try {
        out = await callGemini(DEFAULT_MODEL, parts, systemText);
      } catch {
        await userClient.rpc("release_usage");
        return json({ error: "upstream", message: "AI 서버에 연결하지 못했어요." }, 502);
      }
    }
    if (!out.res.ok) {
      await userClient.rpc("release_usage");
      const status = out.res.status;
      const apiMsg = out.data?.error?.message ? String(out.data.error.message) : "";
      const msg = status === 429
        ? "AI 사용량이 잠시 꽉 찼어요. 조금 뒤 다시 시도해 주세요."
        : status >= 500
          ? "구글 AI 서버가 잠시 불안정해요."
          : "AI 요청에 실패했어요." + (apiMsg ? ` (${apiMsg})` : "");
      console.error("gemini upstream error", status, apiMsg);
      return json({ error: "upstream", status, message: msg }, status === 429 ? 429 : 502);
    }
  }

  const candidate = out.data?.candidates?.[0];
  if (candidate?.finishReason === "SAFETY") {
    await userClient.rpc("release_usage");
    return json({ error: "safety", message: "사진이 안전 필터에 걸렸어요. 다른 사진으로 시도해 주세요." }, 400);
  }

  const text = (candidate?.content?.parts ?? []).map((p: any) => p?.text ?? "").join("");
  if (!text) {
    await userClient.rpc("release_usage");
    return json({ error: "empty", message: "AI가 빈 답을 보냈어요. 다시 시도해 주세요." }, 502);
  }

  return json({
    text,
    model,
    usage: { used: usage.used, limit: usage.limit, remaining: usage.remaining },
  });
});
