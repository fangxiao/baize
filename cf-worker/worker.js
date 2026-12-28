const UPSTREAM_PAGES = "https://xiaoyi-plugin.pages.dev";
const MOSHU_APP_ID = "baize";

function generateRequestId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `baize_${crypto.randomUUID()}`;
  }
  return `baize_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function buildTraceContext(request) {
  const appId = String(request?.headers?.get("X-App-Id") || MOSHU_APP_ID).trim().slice(0, 64) || MOSHU_APP_ID;
  const endUserId = String(request?.headers?.get("X-End-User-Id") || "").trim().slice(0, 128);
  const requestId = String(request?.headers?.get("X-Request-Id") || "").trim().slice(0, 128) || generateRequestId();
  return { appId, endUserId, requestId };
}

function buildMoshuHeaders(trace, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  const t = trace || { appId: MOSHU_APP_ID, endUserId: "", requestId: generateRequestId() };
  headers["X-App-Id"] = t.appId || MOSHU_APP_ID;
  if (t.endUserId) {
    headers["X-End-User-Id"] = t.endUserId;
  }
  if (t.requestId) {
    headers["X-Request-Id"] = t.requestId;
  }
  return headers;
}

function getAgentPlatformApiOrigin(env) {
  const base = getAgentPlatformBaseUrl(env);
  try {
    return new URL(base).origin;
  } catch {
    return "https://ai-api.ailearning.top";
  }
}

function isTrustedRequest(request) {
  const origin = request.headers.get("Origin") || "";
  const referer = request.headers.get("Referer") || "";
  return (
    origin === "https://ailearning.top" ||
    referer.startsWith("https://ailearning.top/plugin")
  );
}

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function getShanghaiDay(ts = Date.now()) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

async function insertAnalyticsEvent(env, { deviceId, event, target = "", appVersion = "", meta = "" }) {
  if (!env.DB) return;
  const now = Date.now();
  const day = getShanghaiDay(now);
  await env.DB.prepare(
    "INSERT INTO events (day, ts, device_id, event, target, app_version, meta) VALUES (?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(
      day,
      now,
      String(deviceId || "unknown").slice(0, 64),
      String(event || "unknown").slice(0, 48),
      String(target || "").slice(0, 48),
      String(appVersion || "").slice(0, 24),
      String(meta || "").slice(0, 160)
    )
    .run();
}

async function handleTrack(request, env, ctx) {
  if (request.method !== "POST") {
    return jsonResp({ ok: false, error: "Method Not Allowed" }, 405);
  }
  if (!isTrustedRequest(request)) {
    return jsonResp({ ok: false, error: "Forbidden origin" }, 403);
  }
  if (!env.DB) {
    return jsonResp({ ok: true, skipped: true });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: "Invalid JSON" }, 400);
  }
  if (!body?.event || !body?.deviceId) {
    return jsonResp({ ok: false, error: "Missing event or deviceId" }, 400);
  }
  const writePromise = insertAnalyticsEvent(env, body).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(writePromise);
  } else {
    await writePromise;
  }
  return jsonResp({ ok: true });
}

function isStatsAuthorized(request, env) {
  const secret = (env.STATS_ADMIN_KEY || "").trim();
  if (!secret) return false;
  const url = new URL(request.url);
  const keyParam = url.searchParams.get("key") || "";
  const headerKey = request.headers.get("X-Stats-Key") || "";
  return keyParam === secret || headerKey === secret;
}

async function handleStatsApi(request, env) {
  if (!isStatsAuthorized(request, env)) {
    return jsonResp({ error: "Unauthorized" }, 401);
  }
  if (!env.DB) {
    return jsonResp({ error: "D1 database not bound" }, 500);
  }
  const url = new URL(request.url);
  const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days")) || 14));
  const sinceDay = getShanghaiDay(Date.now() - (days - 1) * 86400 * 1000);
  const today = getShanghaiDay();

  const [overviewRow, dailyRows, eventRows, targetRows, versionRows] = await Promise.all([
    env.DB.prepare(
      `SELECT
        COUNT(*) AS total_events,
        COUNT(DISTINCT device_id) AS total_devices,
        SUM(CASE WHEN day = ? THEN 1 ELSE 0 END) AS today_events,
        COUNT(DISTINCT CASE WHEN day = ? THEN device_id END) AS today_dau,
        SUM(CASE WHEN event IN ('ai_chat_send', 'plan_generate') AND day = ? THEN 1 ELSE 0 END) AS today_ai_calls
      FROM events WHERE day >= ?`
    )
      .bind(today, today, today, sinceDay)
      .first(),
    env.DB.prepare(
      `SELECT day, COUNT(DISTINCT device_id) AS dau, COUNT(*) AS events
       FROM events WHERE day >= ? GROUP BY day ORDER BY day DESC LIMIT 30`
    )
      .bind(sinceDay)
      .all(),
    env.DB.prepare(
      `SELECT event, COUNT(*) AS cnt, COUNT(DISTINCT device_id) AS users
       FROM events WHERE day >= ? GROUP BY event ORDER BY cnt DESC LIMIT 20`
    )
      .bind(sinceDay)
      .all(),
    env.DB.prepare(
      `SELECT event, target, COUNT(*) AS cnt
       FROM events WHERE day >= ? AND target != '' GROUP BY event, target ORDER BY cnt DESC LIMIT 20`
    )
      .bind(sinceDay)
      .all(),
    env.DB.prepare(
      `SELECT app_version, COUNT(DISTINCT device_id) AS users
       FROM events WHERE day >= ? AND app_version != '' GROUP BY app_version ORDER BY users DESC LIMIT 10`
    )
      .bind(sinceDay)
      .all(),
  ]);

  return jsonResp({
    days,
    today,
    sinceDay,
    overview: overviewRow || {},
    daily: dailyRows?.results || [],
    events: eventRows?.results || [],
    targets: targetRows?.results || [],
    versions: versionRows?.results || [],
  });
}

function renderStatsDashboardHtml(key) {
  const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, "");
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>白泽 · 数据分析看板</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #f4f6fb; color: #1e293b; margin: 0; padding: 24px; }
  .wrap { max-width: 960px; margin: 0 auto; }
  .head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 18px; flex-wrap: wrap; gap: 10px; }
  .head h1 { font-size: 20px; margin: 0; }
  .controls button { border: 1px solid #cbd5e1; background: #fff; padding: 6px 12px; border-radius: 8px; cursor: pointer; font-size: 12.5px; margin-left: 6px; }
  .controls button.active { background: #2563eb; color: #fff; border-color: #2563eb; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .card { background: #fff; border-radius: 12px; padding: 14px 16px; border: 1px solid #e2e8f0; }
  .card .k { font-size: 12px; color: #64748b; }
  .card .v { font-size: 26px; font-weight: 800; margin-top: 4px; color: #0f172a; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  @media (max-width: 720px) { .grid { grid-template-columns: 1fr; } }
  .panel { background: #fff; border-radius: 12px; padding: 14px 16px; border: 1px solid #e2e8f0; }
  .panel h2 { font-size: 14px; margin: 0 0 10px; color: #334155; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 7px 6px; border-bottom: 1px solid #f1f5f9; }
  th { color: #64748b; font-weight: 600; }
  .num { text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; }
  .bar-bg { background: #f1f5f9; height: 8px; border-radius: 99px; overflow: hidden; margin-top: 4px; }
  .bar-fg { background: linear-gradient(90deg, #2563eb, #06b6d4); height: 100%; border-radius: 99px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <h1>📊 白泽 · 匿名用户行为看板</h1>
    <div class="controls">
      <button onclick="load(7)" id="d7">近 7 天</button>
      <button onclick="load(14)" id="d14" class="active">近 14 天</button>
      <button onclick="load(30)" id="d30">近 30 天</button>
      <button onclick="load(curDays)">↻ 刷新</button>
    </div>
  </div>
  <div class="cards" id="cards"></div>
  <div class="grid">
    <div class="panel"><h2>每日活跃设备（DAU）与事件量</h2><div id="dailyBox">加载中...</div></div>
    <div class="panel"><h2>功能事件热度排行</h2><div id="eventBox">加载中...</div></div>
    <div class="panel"><h2>细分模块 / Tab 点击</h2><div id="targetBox">加载中...</div></div>
    <div class="panel"><h2>活跃版本分布</h2><div id="verBox">加载中...</div></div>
  </div>
</div>
<script>
const KEY = "${safeKey}";
let curDays = 14;
const EVENT_NAMES = {
  app_open: "打开侧边栏",
  tab_switch: "切换 Tab",
  plan_generate: "AI 冲刺排班",
  yearly_load: "拉取年度趋势",
  ai_chat_send: "AI 助手对话",
  tool_unlock_open: "打开解锁弹窗",
  tool_unlock_ok: "成功解锁工具"
};
async function load(days) {
  curDays = days;
  [7,14,30].forEach(d => document.getElementById("d"+d)?.classList.toggle("active", d === days));
  const r = await fetch("./api/stats?days=" + days + "&key=" + encodeURIComponent(KEY), { cache: "no-store" });
  const data = await r.json();
  if (!r.ok) { document.body.innerHTML = "<h2>无权访问</h2>"; return; }
  const o = data.overview || {};
  document.getElementById("cards").innerHTML = [
    ["今日活跃设备 (DAU)", o.today_dau || 0],
    ["近 " + days + " 天累计设备", o.total_devices || 0],
    ["今日 AI 调用次数", o.today_ai_calls || 0],
    ["近 " + days + " 天总事件数", o.total_events || 0],
  ].map(([k,v]) => '<div class="card"><div class="k">'+k+'</div><div class="v">'+v+'</div></div>').join("");

  const maxDau = Math.max(1, ...(data.daily || []).map(x => x.dau));
  document.getElementById("dailyBox").innerHTML = "<table><tr><th>日期</th><th>DAU</th><th class='num'>事件数</th></tr>" +
    (data.daily || []).map(x => '<tr><td>'+x.day+'</td><td><strong>'+x.dau+'</strong><div class="bar-bg"><div class="bar-fg" style="width:'+(x.dau/maxDau*100).toFixed(1)+'%"></div></div></td><td class="num">'+x.events+'</td></tr>').join("") + "</table>";

  document.getElementById("eventBox").innerHTML = "<table><tr><th>事件</th><th class='num'>次数</th><th class='num'>独立设备</th></tr>" +
    (data.events || []).map(x => '<tr><td>'+(EVENT_NAMES[x.event] || x.event)+' <span style="color:#94a3b8;font-size:11px;">('+x.event+')</span></td><td class="num">'+x.cnt+'</td><td class="num">'+x.users+'</td></tr>').join("") + "</table>";

  document.getElementById("targetBox").innerHTML = "<table><tr><th>事件</th><th>目标模块</th><th class='num'>次数</th></tr>" +
    (data.targets || []).map(x => '<tr><td>'+(EVENT_NAMES[x.event] || x.event)+'</td><td><code>'+x.target+'</code></td><td class="num">'+x.cnt+'</td></tr>').join("") + "</table>";

  document.getElementById("verBox").innerHTML = "<table><tr><th>版本号</th><th class='num'>活跃设备</th></tr>" +
    (data.versions || []).map(x => '<tr><td>v'+x.app_version+'</td><td class="num">'+x.users+'</td></tr>').join("") + "</table>";
}
load(14);
</script>
</body>
</html>`;
}

let agentCatalogCache = { loaded: false, items: [] };
let opsConfigCache = { loadedAt: 0, data: null };
let moshuCircuitOpenUntil = 0;

function isMoshuApiUrl(url) {
  return String(url || "").includes("ai-api.ailearning.top");
}

async function fetchOpsConfig(env, forceRefresh = false, trace = null) {
  const now = Date.now();
  if (!forceRefresh && opsConfigCache.data && now - opsConfigCache.loadedAt < 60000) {
    return opsConfigCache.data;
  }
  const origin = getAgentPlatformApiOrigin(env);
  try {
    const resp = await fetchWithConnectTimeout(
      `${origin}/api/ops/config/${encodeURIComponent(MOSHU_APP_ID)}`,
      {
        method: "GET",
        headers: buildMoshuHeaders(trace, { Accept: "application/json" }),
      },
      3000
    );
    if (!resp.ok) return opsConfigCache.data || { app_id: MOSHU_APP_ID, config: {} };
    const json = await resp.json();
    opsConfigCache = { loadedAt: now, data: json };
    return json;
  } catch {
    return opsConfigCache.data || { app_id: MOSHU_APP_ID, config: {} };
  }
}

async function handleOpsConfig(request, env) {
  if (request.method !== "GET") {
    return jsonResp({ error: "Method Not Allowed" }, 405);
  }
  const url = new URL(request.url);
  const forceRefresh = url.searchParams.get("refresh") === "1";
  const trace = buildTraceContext(request);
  const cfg = await fetchOpsConfig(env, forceRefresh, trace);
  return jsonResp(cfg);
}

async function decideExpertRoute(env, { userText, agents, trace = null }) {
  const pat = String(env.AGENT_PLATFORM_PAT || "").trim();
  if (!pat || !agents || agents.length === 0) return null;
  const cleanText = String(userText || "").trim();
  if (!cleanText) return null;

  const criteria = {
    __direct__: "普通问答、考勤计算、休假规划、简单翻译、表格分析或常规网页总结，直接回答即可",
  };
  for (const a of agents.slice(0, 25)) {
    criteria[a.id] = `${a.display_name}：${a.description || "平台专属助手"}`.slice(0, 120);
  }

  const baseUrl = getAgentPlatformBaseUrl(env);
  try {
    const resp = await fetchWithConnectTimeout(
      `${baseUrl}/decide`,
      {
        method: "POST",
        headers: buildMoshuHeaders(trace, {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pat}`,
          Accept: "application/json",
        }),
        body: JSON.stringify({
          state: cleanText.slice(0, 1200),
          question: "判断该用户请求是否明确命中某位专属专家助手的专业能力；若无明确命中则选择 __direct__",
          criteria,
        }),
      },
      2500
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data?.ok || !data?.answer || data.answer === "__direct__") {
      return { agentId: "", confidence: Number(data?.confidence || 0) };
    }
    const confidence = Number(data?.confidence ?? 0);
    const matched = agents.find((a) => a.id === String(data.answer));
    if (!matched || confidence < 0.65) {
      return { agentId: "", confidence };
    }
    return { agentId: matched.id, displayName: matched.display_name, confidence };
  } catch {
    return null;
  }
}

async function callMoshuComplete(
  env,
  {
    system = "",
    prompt = "",
    images = null,
    audios = null,
    response_format = "text",
    temperature = 0.3,
    max_tokens = 1024,
    model_tier = "fast",
    stream = false,
    trace = null,
  }
) {
  const pat = String(env.AGENT_PLATFORM_PAT || "").trim();
  if (!pat) return { ok: false, error: "AGENT_PLATFORM_PAT not configured" };
  const origin = getAgentPlatformApiOrigin(env);
  const payload = {
    prompt,
    response_format,
    temperature,
    max_tokens,
    model_tier,
    stream,
  };
  if (system) payload.system = system;
  if (Array.isArray(images) && images.length > 0) payload.images = images;
  if (Array.isArray(audios) && audios.length > 0) payload.audios = audios;

  try {
    const resp = await fetchWithConnectTimeout(
      `${origin}/api/llm/complete`,
      {
        method: "POST",
        headers: buildMoshuHeaders(trace, {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pat}`,
          Accept: stream ? "text/event-stream" : "application/json",
        }),
        body: JSON.stringify(payload),
      },
      25000
    );
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      return { ok: false, status: resp.status, error: errText.slice(0, 180) };
    }
    return { ok: true, response: resp };
  } catch (err) {
    return { ok: false, error: err?.message || "Moshu complete network error" };
  }
}

function getAgentPlatformBaseUrl(env) {
  return String(env.AGENT_PLATFORM_BASE_URL || "https://ai-api.ailearning.top/v1").replace(/\/+$/, "");
}

async function fetchAgentCatalog(env, forceRefresh = false, trace = null) {
  const pat = String(env.AGENT_PLATFORM_PAT || "").trim();
  if (!pat) return [];
  if (!forceRefresh && agentCatalogCache.loaded) {
    return agentCatalogCache.items;
  }
  const baseUrl = getAgentPlatformBaseUrl(env);
  try {
    const resp = await fetchWithConnectTimeout(
      `${baseUrl}/models`,
      {
        method: "GET",
        headers: buildMoshuHeaders(trace, {
          Authorization: `Bearer ${pat}`,
          Accept: "application/json",
        }),
      },
      6000
    );
    if (!resp.ok) return agentCatalogCache.items;
    const json = await resp.json();
    const list = Array.isArray(json?.data) ? json.data : [];
    const items = list
      .filter((m) => m?.id && m.id !== "default")
      .map((m) => ({
        id: String(m.id).trim(),
        display_name: String(m.display_name || m.id).trim(),
        description: String(m.description || "").trim().slice(0, 120),
      }));
    agentCatalogCache = { loaded: true, items };
    return items;
  } catch {
    return agentCatalogCache.items;
  }
}

async function handleAgentList(request, env) {
  const url = new URL(request.url);
  const forceRefresh = url.searchParams.get("refresh") === "1";
  const patConfigured = Boolean(String(env.AGENT_PLATFORM_PAT || "").trim());
  const trace = buildTraceContext(request);
  const agents = patConfigured ? await fetchAgentCatalog(env, forceRefresh, trace) : [];
  return jsonResp({
    configured: patConfigured,
    refreshed: forceRefresh,
    count: agents.length,
    agents,
  });
}

function buildAgentRoutingTools(agents) {
  if (!agents || agents.length === 0) return null;
  const lines = agents
    .slice(0, 30)
    .map((a) => `- ${a.id}（${a.display_name}）：${a.description || "平台专属助手"}`)
    .join("\n");
  return [
    {
      type: "function",
      function: {
        name: "call_agent_platform",
        description:
          "仅当用户的请求明确命中以下 AgentPlatform 专属专家助手之一的专业能力时才调用本工具；如果是普通问答、考勤计算、休假规划、简单翻译或常规网页总结，请直接回答，绝对不要调用本工具。\n可用专家名录：\n" +
          lines,
        parameters: {
          type: "object",
          properties: {
            agent_id: {
              type: "string",
              enum: agents.slice(0, 30).map((a) => a.id),
              description: "命中的专家助手 id",
            },
            task_prompt: {
              type: "string",
              description: "结合用户意图与网页内容提炼出的清晰任务指令",
            },
          },
          required: ["agent_id", "task_prompt"],
        },
      },
    },
  ];
}

async function fetchWithConnectTimeout(url, init, connectTimeoutMs) {
  const isMoshu = isMoshuApiUrl(url);
  if (isMoshu && Date.now() < moshuCircuitOpenUntil) {
    throw new Error("moshu redirect loop bypassed");
  }
  const finalInit = isMoshu ? { ...init, redirect: "manual" } : init;

  const checkMoshuRedirect = (resp) => {
    if (isMoshu && resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("Location") || "";
      if (!loc || loc.includes("ai-api.ailearning.top")) {
        moshuCircuitOpenUntil = Date.now() + 5 * 60 * 1000;
        throw new Error(`moshu redirect loop (HTTP ${resp.status})`);
      }
    }
    return resp;
  };

  if (!connectTimeoutMs || typeof AbortController === "undefined") {
    return checkMoshuRedirect(await fetch(url, finalInit));
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("connect timeout")), connectTimeoutMs);
  try {
    const resp = await fetch(url, { ...finalInit, signal: ac.signal });
    // 建连拿到 HTTP 响应头后立刻清除超时器，绝不在流式传输中途误杀！
    clearTimeout(timer);
    return checkMoshuRedirect(resp);
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function callUpstreamLlm(providers, { messages, temperature, maxTokens, stream, tools = null, trace = null }) {
  const errors = [];
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    const baseUrl = p.baseUrl.replace(/\/+$/, "");
    const endpoint = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
    const hasNext = i < providers.length - 1;
    const isMoshu = baseUrl.includes("ailearning.top");

    const reqBody = {
      model: p.model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream,
    };
    if (tools && tools.length > 0) {
      reqBody.tools = tools;
      reqBody.tool_choice = "auto";
    }

    const reqHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${p.apiKey}`,
    };

    let upstreamResp;
    try {
      upstreamResp = await fetchWithConnectTimeout(
        endpoint,
        {
          method: "POST",
          headers: isMoshu ? buildMoshuHeaders(trace, reqHeaders) : reqHeaders,
          body: JSON.stringify(reqBody),
        },
        hasNext ? 18000 : 45000
      );
    } catch (err) {
      errors.push(`${p.name}: ${err?.message || "network error"}`);
      continue;
    }

    if (!upstreamResp.ok) {
      const errText = await upstreamResp.text().catch(() => "");
      errors.push(`${p.name} HTTP ${upstreamResp.status}: ${errText.slice(0, 120)}`);
      continue;
    }

    return { ok: true, provider: p.name, response: upstreamResp };
  }
  return { ok: false, error: errors.join(" | ").slice(0, 260) };
}

async function callAgentPlatform(env, { agentId, messages, stream = true, trace = null }) {
  const pat = String(env.AGENT_PLATFORM_PAT || "").trim();
  if (!pat) return { ok: false, error: "AGENT_PLATFORM_PAT not configured" };
  const baseUrl = getAgentPlatformBaseUrl(env);
  try {
    const resp = await fetchWithConnectTimeout(
      `${baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: buildMoshuHeaders(trace, {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pat}`,
        }),
        body: JSON.stringify({
          model: agentId,
          stream,
          user: trace?.endUserId || MOSHU_APP_ID,
          messages,
        }),
      },
      30000
    );
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      return { ok: false, status: resp.status, error: errText.slice(0, 180) };
    }
    return { ok: true, response: resp };
  } catch (err) {
    return { ok: false, error: err?.message || "AgentPlatform network error" };
  }
}

function makeSseContentChunk(text) {
  const payload = {
    id: `baize_route_${Date.now()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "baize-router",
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function buildAgentMessages(originalMessages, taskPrompt) {
  const out = [];
  for (const m of originalMessages) {
    if (m.role === "system") {
      // 控制透传给专家的网页 DOM 上下文体积，避免超长上下文拖慢平台专家思考
      out.push({ role: "system", content: String(m.content || "").slice(0, 10000) });
    } else if (m.role === "user" || m.role === "assistant") {
      out.push({ role: m.role, content: m.content });
    }
  }
  // 确保末条是清晰的 user 任务指令（满足 AgentPlatform 422 校验要求）
  if (taskPrompt) {
    if (out.length > 0 && out[out.length - 1].role === "user") {
      out[out.length - 1] = { role: "user", content: taskPrompt };
    } else {
      out.push({ role: "user", content: taskPrompt });
    }
  }
  return out;
}

function hasMultimodalImages(messages) {
  return (messages || []).some(
    (m) => Array.isArray(m?.content) && m.content.some((part) => part?.type === "image_url" && part?.image_url?.url)
  );
}

function buildVisionProviders(providers, env) {
  const visionModel = String(env.LLM_VISION_MODEL || "Qwen2.5-VL-32B-Instruct").trim();
  const out = [];
  for (const p of providers) {
    if (p.baseUrl.includes("eaglesine.com")) {
      out.push({ ...p, name: `${p.name}-vision`, model: visionModel });
    } else if (p.baseUrl.includes("ailearning.top")) {
      out.push({ ...p, name: `${p.name}-vision`, model: "multimodal" });
    } else {
      out.push({ ...p, name: `${p.name}-vision` });
    }
  }
  return out;
}

function resolveLlmProviders(env, modelTierOverride = "") {
  const providers = [];
  const pat = String(env.AGENT_PLATFORM_PAT || "").trim();
  const moshuBaseUrl = getAgentPlatformBaseUrl(env);
  const moshuModel = String(modelTierOverride || env.MOSHU_MODEL_TIER || "default").trim() || "default";

  // 核心铁律：优先收口至墨枢统一底座 (https://ai-api.ailearning.top/v1)，享受统一路由、Token 归因、热配置与预算熔断
  if (pat) {
    providers.push({
      name: "moshu",
      baseUrl: moshuBaseUrl,
      apiKey: pat,
      model: moshuModel,
    });
  }
  if (String(env.MOSHU_ONLY || "").trim() === "1" && providers.length > 0) {
    return providers;
  }

  const pushBackup = (item) => {
    if (!item?.baseUrl || !item?.apiKey || !item?.model) return;
    const normUrl = String(item.baseUrl).trim().replace(/\/+$/, "");
    // 避免与已注册的墨枢主通道重复
    if (pat && normUrl === moshuBaseUrl && String(item.model).trim() === moshuModel) return;
    providers.push({
      name: String(item.name || `provider_${providers.length + 1}`),
      baseUrl: normUrl,
      apiKey: String(item.apiKey).trim(),
      model: String(item.model).trim(),
    });
  };

  const rawJson = (env.LLM_PROVIDERS || "").trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) pushBackup(item);
      }
    } catch {}
  }
  if (env.LLM_API_KEY && env.LLM_BASE_URL && env.LLM_MODEL) {
    pushBackup({
      name: "legacy-primary",
      baseUrl: env.LLM_BASE_URL,
      apiKey: env.LLM_API_KEY,
      model: env.LLM_MODEL,
    });
  }
  if (env.LLM_FALLBACK_API_KEY && env.LLM_FALLBACK_BASE_URL && env.LLM_FALLBACK_MODEL) {
    pushBackup({
      name: "legacy-fallback",
      baseUrl: env.LLM_FALLBACK_BASE_URL,
      apiKey: env.LLM_FALLBACK_API_KEY,
      model: env.LLM_FALLBACK_MODEL,
    });
  }
  return providers;
}

async function handleAiStatus(env) {
  const providers = resolveLlmProviders(env);
  return jsonResp({
    configured: providers.length > 0,
    modelLabel: env.LLM_MODEL_LABEL || "内置 AI",
    providerCount: providers.length,
  });
}

async function handleToolUnlock(request, env) {
  if (request.method !== "POST") {
    return jsonResp({ ok: false, error: "Method Not Allowed" }, 405);
  }
  if (!isTrustedRequest(request)) {
    return jsonResp({ ok: false, error: "Forbidden origin" }, 403);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: "Invalid JSON body" }, 400);
  }
  const toolId = String(body.toolId || "").trim();
  const code = String(body.code || "").trim();
  if (!toolId || !code) {
    return jsonResp({ ok: false, error: "请输入有效的解锁码" }, 400);
  }
  const rawSecret = (env.UNLOCK_CODES || "").trim();
  if (!rawSecret) {
    return jsonResp({ ok: false, error: "服务端尚未配置解锁口令，请联系作者" }, 503);
  }

  let matched = false;
  let ttlDays = 0;
  try {
    if (rawSecret.startsWith("{")) {
      const cfg = JSON.parse(rawSecret);
      const expected = cfg[toolId] ?? cfg["*"];
      if (typeof expected === "string") {
        matched = expected.trim().toLowerCase() === code.toLowerCase();
      } else if (expected && typeof expected === "object") {
        const list = Array.isArray(expected.codes) ? expected.codes : [expected.code];
        matched = list.some((c) => String(c || "").trim().toLowerCase() === code.toLowerCase());
        ttlDays = Number(expected.ttlDays) || 0;
      }
    } else {
      const codes = rawSecret.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      matched = codes.includes(code.toLowerCase());
    }
  } catch {
    matched = rawSecret.toLowerCase() === code.toLowerCase();
  }

  if (!matched) {
    return jsonResp({ ok: false, error: "解锁码不正确，请检查公众号欢迎语中的短码" }, 403);
  }
  return jsonResp({ ok: true, toolId, ttlDays });
}

async function handleAiChat(request, env) {
  if (request.method !== "POST") {
    return jsonResp({ error: "Method Not Allowed" }, 405);
  }
  if (!isTrustedRequest(request)) {
    return jsonResp({ error: "Forbidden origin" }, 403);
  }
  const trace = buildTraceContext(request);
  const opsCfg = await fetchOpsConfig(env, false, trace);
  const hotModelTier = String(opsCfg?.config?.model_tier || "").trim();
  const providers = resolveLlmProviders(env, hotModelTier);
  if (providers.length === 0) {
    return jsonResp(
      { error: "服务端尚未配置内置大模型密钥，请联系管理员在 Cloudflare Secrets 中录入" },
      503
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ error: "Invalid JSON body" }, 400);
  }

  const messages = Array.isArray(body.messages) ? body.messages.slice(-16) : [];
  if (messages.length === 0) {
    return jsonResp({ error: "messages is required" }, 400);
  }

  const wantStream = body.stream !== false;
  const temperature = typeof body.temperature === "number" ? body.temperature : 0.4;
  const maxTokens = Math.min(Number(body.max_tokens) || 1500, 2048);
  const explicitAgentId = String(body.agentId || "").trim();
  const isMultimodal = hasMultimodalImages(messages);
  const enableAutoRoute = !isMultimodal && body.autoRoute !== false && Boolean(String(env.AGENT_PLATFORM_PAT || "").trim());

  // 模式 0：多模态视觉请求（消息内含网页截图/图片）→ 墨枢 multimodal 池优先
  if (isMultimodal) {
    const visionProviders = buildVisionProviders(providers, env);
    const visRes = await callUpstreamLlm(visionProviders, {
      messages,
      temperature,
      maxTokens,
      stream: wantStream,
      tools: null,
      trace,
    });
    if (!visRes.ok) {
      return jsonResp({ error: `多模态视觉通道暂不可用：${visRes.error}` }, 502);
    }
    return new Response(visRes.response.body, {
      status: 200,
      headers: {
        "Content-Type": wantStream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8",
        "Cache-Control": wantStream ? "no-cache, no-transform" : "no-store",
        "X-LLM-Provider": visRes.provider,
        "X-Request-Id": trace.requestId,
      },
    });
  }

  // 模式 1：显式指定了某个 AgentPlatform 助手，直接调用并支持失败自动降级
  if (explicitAgentId && env.AGENT_PLATFORM_PAT) {
    const apRes = await callAgentPlatform(env, {
      agentId: explicitAgentId,
      messages: buildAgentMessages(messages, ""),
      stream: wantStream,
      trace,
    });
    if (apRes.ok) {
      return new Response(apRes.response.body, {
        status: 200,
        headers: {
          "Content-Type": wantStream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8",
          "Cache-Control": wantStream ? "no-cache, no-transform" : "no-store",
          "X-LLM-Provider": `agentplatform:${explicitAgentId}`,
          "X-Request-Id": trace.requestId,
        },
      });
    }
  }

  // 模式 2：优先使用墨枢 System 1 决策模型 (/v1/decide, ~150ms) 做专家意图分流，避免每次给主对话塞 30 个 Tool Schema
  const agents = enableAutoRoute && wantStream ? await fetchAgentCatalog(env, false, trace) : [];
  if (agents.length > 0 && wantStream) {
    const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
    const lastUserText =
      typeof lastUserMsg?.content === "string"
        ? lastUserMsg.content
        : Array.isArray(lastUserMsg?.content)
          ? lastUserMsg.content.map((p) => p?.text || "").join("\n")
          : "";
    const decided = await decideExpertRoute(env, { userText: lastUserText, agents, trace });
    if (decided && decided.agentId) {
      const apRes = await callAgentPlatform(env, {
        agentId: decided.agentId,
        messages: buildAgentMessages(messages, ""),
        stream: true,
        trace,
      });
      if (apRes.ok && apRes.response.body) {
        const encoder = new TextEncoder();
        const label = decided.displayName || decided.agentId;
        const streamWithBanner = new ReadableStream({
          async start(controller) {
            try {
              controller.enqueue(encoder.encode(makeSseContentChunk(`> ⚡ **已自动调度 · ${label}**\n\n`)));
              const r = apRes.response.body.getReader();
              while (true) {
                const { done, value } = await r.read();
                if (done) break;
                controller.enqueue(value);
              }
            } finally {
              try {
                controller.close();
              } catch {}
            }
          },
        });
        return new Response(streamWithBanner, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "X-LLM-Provider": `agentplatform:${decided.agentId}(decide)`,
            "X-Request-Id": trace.requestId,
          },
        });
      }
    }
    // decided 返回 { agentId: "" } 表示 System 1 明确判定直接走主模型，无需再挂 Function Calling tools
    if (decided && decided.agentId === "") {
      const directRes = await callUpstreamLlm(providers, {
        messages,
        temperature,
        maxTokens,
        stream: wantStream,
        tools: null,
        trace,
      });
      if (!directRes.ok) {
        return jsonResp({ error: `所有内置模型通道均不可用：${directRes.error}` }, 502);
      }
      return new Response(directRes.response.body, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "X-LLM-Provider": `${directRes.provider}(decide:direct)`,
          "X-Request-Id": trace.requestId,
        },
      });
    }
  }

  // 兜底：若 /v1/decide 暂不可用，自动回退至 Function Calling 路由
  const routingTools = agents.length > 0 ? buildAgentRoutingTools(agents) : null;

  const llmRes = await callUpstreamLlm(providers, {
    messages,
    temperature,
    maxTokens,
    stream: wantStream,
    tools: routingTools,
    trace,
  });

  if (!llmRes.ok) {
    return jsonResp({ error: `所有内置模型通道均不可用：${llmRes.error}` }, 502);
  }

  // 非流式或未挂载路由工具时，直接透传
  if (!wantStream || !routingTools) {
    return new Response(llmRes.response.body, {
      status: 200,
      headers: {
        "Content-Type": wantStream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8",
        "Cache-Control": wantStream ? "no-cache, no-transform" : "no-store",
        "X-LLM-Provider": llmRes.provider,
        "X-Request-Id": trace.requestId,
      },
    });
  }

  // 流式单轮零延迟路由：
  // - 若主模型(eagle)直接输出正文，0 延迟原样透传；
  // - 若主模型触发 call_agent_platform，截获参数并无缝流式切入 agent.ailearning.top 对应专家！
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8");

  const routedStream = new ReadableStream({
    async start(controller) {
      const reader = llmRes.response.body.getReader();
      let buf = "";
      let mode = "detecting"; // "detecting" | "passthrough" | "tool_call"
      let toolName = "";
      let toolArgs = "";
      const bufferedRawLines = [];

      const pipeResponseBody = async (respBody) => {
        const r = respBody.getReader();
        while (true) {
          const { done, value } = await r.read();
          if (done) break;
          controller.enqueue(value);
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          if (mode === "passthrough") {
            controller.enqueue(value);
            continue;
          }

          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() || "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) {
              if (mode === "detecting") bufferedRawLines.push(line + "\n");
              continue;
            }
            const dataStr = trimmed.slice(5).trim();
            if (dataStr === "[DONE]") {
              if (mode === "detecting") {
                for (const raw of bufferedRawLines) controller.enqueue(encoder.encode(raw));
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              }
              continue;
            }

            let parsed = null;
            try {
              parsed = JSON.parse(dataStr);
            } catch {}
            const delta = parsed?.choices?.[0]?.delta;
            const finishReason = parsed?.choices?.[0]?.finish_reason;
            const tc = delta?.tool_calls?.[0];

            if (tc) {
              mode = "tool_call";
              if (tc.function?.name) toolName += tc.function.name;
              if (tc.function?.arguments) toolArgs += tc.function.arguments;
              continue;
            }

            if (mode === "tool_call") {
              if (finishReason === "tool_calls" || finishReason === "stop") {
                reader.cancel().catch(() => {});
                break;
              }
              continue;
            }

            // 一旦出现正文输出，立刻切为直通模式，零额外延迟
            if (delta?.content) {
              mode = "passthrough";
              for (const raw of bufferedRawLines) controller.enqueue(encoder.encode(raw));
              bufferedRawLines.length = 0;
              controller.enqueue(encoder.encode(line + "\n\n"));
            } else {
              bufferedRawLines.push(line + "\n");
            }
          }
        }

        if (mode === "tool_call" && toolName === "call_agent_platform") {
          let parsedArgs = {};
          try {
            parsedArgs = JSON.parse(toolArgs || "{}");
          } catch {}
          const agentId = String(parsedArgs.agent_id || "").trim();
          const taskPrompt = String(parsedArgs.task_prompt || "").trim();
          const meta = agents.find((a) => a.id === agentId);

          if (agentId) {
            const label = meta ? meta.display_name : agentId;
            // 命中专家瞬间立刻推送调度提示，避免用户在专家执行知识库/工具检索期间看到空白等待
            controller.enqueue(encoder.encode(makeSseContentChunk(`> ⚡ **已自动调度 · ${label}**\n\n`)));
            const apRes = await callAgentPlatform(env, {
              agentId,
              messages: buildAgentMessages(messages, taskPrompt),
              stream: true,
              trace,
            });
            if (apRes.ok && apRes.response.body) {
              await pipeResponseBody(apRes.response.body);
              controller.close();
              return;
            }
          }

          // AgentPlatform 调用失败/超时：自动降级回主模型直接流式回答，绝不中断用户
          const fallbackRes = await callUpstreamLlm(providers, {
            messages,
            temperature,
            maxTokens,
            stream: true,
            tools: null,
            trace,
          });
          if (fallbackRes.ok && fallbackRes.response.body) {
            await pipeResponseBody(fallbackRes.response.body);
          } else {
            controller.enqueue(encoder.encode(makeSseContentChunk("⚠️ 专家助手暂时繁忙，请稍后重试。")));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          }
        } else if (mode === "detecting") {
          for (const raw of bufferedRawLines) controller.enqueue(encoder.encode(raw));
        }
      } catch (err) {
        controller.enqueue(encoder.encode(makeSseContentChunk(`\n\n⚠️ 路由异常：${err?.message || "请重试"}`)));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      } finally {
        try {
          controller.close();
        } catch {}
      }
    },
  });

  return new Response(routedStream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-LLM-Provider": `${llmRes.provider}+auto-route`,
      "X-Request-Id": trace.requestId,
    },
  });
}

function resolveKbPat(request, env) {
  const customPat = (request.headers.get("X-Agent-PAT") || "").trim();
  if (customPat && customPat.startsWith("ap_")) {
    return { pat: customPat, mode: "user_pat" };
  }
  const accessCode = (request.headers.get("X-KB-Access-Code") || "").trim();
  const validCodes = [
    String(env.KB_ACCESS_CODE || "").trim(),
    String(env.STATS_ADMIN_KEY || "").trim(),
  ].filter(Boolean);
  if (accessCode && validCodes.includes(accessCode)) {
    const serverPat = String(env.AGENT_PLATFORM_PAT || "").trim();
    if (serverPat) {
      return { pat: serverPat, mode: "author_code" };
    }
  }
  return { pat: "", mode: "unauthorized" };
}

async function handleKbList(request, env) {
  if (request.method !== "GET") {
    return jsonResp({ error: "Method Not Allowed" }, 405);
  }
  if (!isTrustedRequest(request)) {
    return jsonResp({ error: "Forbidden origin" }, 403);
  }
  const { pat } = resolveKbPat(request, env);
  if (!pat) {
    return jsonResp({ error: "请先配置个人平台 PAT（ap_...）或作者专属口令" }, 401);
  }
  const baseUrl = getAgentPlatformBaseUrl(env);
  const trace = buildTraceContext(request);
  try {
    const resp = await fetchWithConnectTimeout(
      `${baseUrl}/knowledge-bases`,
      {
        method: "GET",
        headers: buildMoshuHeaders(trace, {
          Authorization: `Bearer ${pat}`,
          Accept: "application/json",
        }),
      },
      8000
    );
    const text = await resp.text();
    let parsed = {};
    try {
      parsed = JSON.parse(text);
    } catch {}
    if (!resp.ok) {
      return jsonResp(
        { error: parsed?.detail || parsed?.error || `知识库列表拉取失败（HTTP ${resp.status}）` },
        resp.status
      );
    }
    const list = Array.isArray(parsed?.data) ? parsed.data : [];
    return jsonResp({ data: list });
  } catch (err) {
    return jsonResp({ error: `连接知识库服务失败：${err?.message || "请重试"}` }, 502);
  }
}

async function handleKbSuggest(request, env) {
  if (request.method !== "POST") {
    return jsonResp({ error: "Method Not Allowed" }, 405);
  }
  if (!isTrustedRequest(request)) {
    return jsonResp({ error: "Forbidden origin" }, 403);
  }
  const { pat } = resolveKbPat(request, env);
  if (!pat) {
    return jsonResp({ error: "Unauthorized" }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ error: "Invalid JSON body" }, 400);
  }
  const kbs = Array.isArray(body.knowledge_bases) ? body.knowledge_bases : [];
  const rawTitle = String(body.title || "").trim().slice(0, 120);
  const rawUrl = String(body.source_url || "").trim().slice(0, 400);
  const rawContent = String(body.content || "").trim().slice(0, 6000);

  if (kbs.length === 0) {
    return jsonResp({ kb_id: "", reason: "暂无可用知识库", suggested_title: rawTitle, summary_markdown: "" });
  }
  const fallback = {
    kb_id: String(kbs[0].id || ""),
    reason: "默认推荐首个可用知识库",
    suggested_title: rawTitle || "网页剪藏笔记",
    summary_markdown: "",
  };

  const providers = resolveLlmProviders(env);
  if (providers.length === 0 || !rawContent) {
    return jsonResp(fallback);
  }

  const kbLines = kbs
    .slice(0, 20)
    .map((k, idx) => `${idx + 1}. id="${k.id}" | 名称="${k.name}" | 说明="${k.description || "无"}" | 已有文档=${k.doc_count ?? 0}`)
    .join("\n");

  const sysPrompt =
    "你是知识库智能归档助手。请根据网页剪藏内容，从候选知识库中选出最匹配的一个，并给出简洁推荐理由、清洗后的文档标题，以及一段结构化核心要点摘要。\n" +
    "你必须只输出合法 JSON 对象，不要包含 Markdown 代码块围栏或任何多余解释，字段严格如下：\n" +
    '{"kb_id":"候选知识库id","reason":"18字以内推荐理由","suggested_title":"简洁标题(<=60字)","summary_markdown":"提炼后的Markdown要点(3~6条bullet，总计150~400字)"}';

  const userPrompt =
    `【候选知识库】\n${kbLines}\n\n` +
    `【网页标题】${rawTitle || "未命名网页"}\n` +
    `【来源链接】${rawUrl || "未知"}\n` +
    `【剪藏正文片段】\n${rawContent.slice(0, 4000)}`;

  const trace = buildTraceContext(request);
  try {
    let parsed = null;
    // 优先走墨枢轻量直通 /api/llm/complete (response_format: json_object + model_tier: fast)
    if (String(env.AGENT_PLATFORM_PAT || "").trim()) {
      const completeRes = await callMoshuComplete(env, {
        system: sysPrompt,
        prompt: userPrompt,
        response_format: "json_object",
        temperature: 0.2,
        max_tokens: 700,
        model_tier: "fast",
        stream: false,
        trace,
      });
      if (completeRes.ok) {
        const data = await completeRes.response.json().catch(() => null);
        if (data?.parsed_json && typeof data.parsed_json === "object") {
          parsed = data.parsed_json;
        } else if (data?.content) {
          let reply = String(data.content).trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
          const s = reply.indexOf("{");
          const e = reply.lastIndexOf("}");
          if (s >= 0 && e > s) reply = reply.slice(s, e + 1);
          parsed = JSON.parse(reply);
        }
      }
    }

    if (!parsed) {
      const llmRes = await callUpstreamLlm(providers, {
        messages: [
          { role: "system", content: sysPrompt },
          { role: "user", content: userPrompt },
        ],
        temperature: 0.2,
        maxTokens: 700,
        stream: false,
        tools: null,
        trace,
      });
      if (!llmRes.ok) {
        return jsonResp(fallback);
      }
      const data = await llmRes.response.json();
      let reply = String(data?.choices?.[0]?.message?.content || "").trim();
      reply = reply.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      const jsonStart = reply.indexOf("{");
      const jsonEnd = reply.lastIndexOf("}");
      if (jsonStart >= 0 && jsonEnd > jsonStart) {
        reply = reply.slice(jsonStart, jsonEnd + 1);
      }
      parsed = JSON.parse(reply);
    }

    const validIds = new Set(kbs.map((k) => String(k.id)));
    const kbId = validIds.has(String(parsed?.kb_id || "")) ? String(parsed.kb_id) : fallback.kb_id;
    return jsonResp({
      kb_id: kbId,
      reason: String(parsed?.reason || fallback.reason).slice(0, 60),
      suggested_title: String(parsed?.suggested_title || fallback.suggested_title).slice(0, 120),
      summary_markdown: String(parsed?.summary_markdown || "").slice(0, 4000),
    });
  } catch {
    return jsonResp(fallback);
  }
}

async function handleKbSave(request, env) {
  if (request.method !== "POST") {
    return jsonResp({ error: "Method Not Allowed" }, 405);
  }
  if (!isTrustedRequest(request)) {
    return jsonResp({ error: "Forbidden origin" }, 403);
  }
  const { pat } = resolveKbPat(request, env);
  if (!pat) {
    return jsonResp({ error: "请先配置个人平台 PAT（ap_...）或作者专属口令" }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ error: "Invalid JSON body" }, 400);
  }
  const kbId = String(body.kb_id || "").trim();
  const title = String(body.title || "").trim().slice(0, 120);
  const content = String(body.content || "").trim();
  const sourceUrl = String(body.source_url || "").trim();
  const tags = Array.isArray(body.tags)
    ? body.tags.map((t) => String(t || "").trim()).filter(Boolean).slice(0, 8)
    : ["网页剪藏"];

  if (!kbId) {
    return jsonResp({ error: "请选择目标知识库" }, 400);
  }
  if (!content) {
    return jsonResp({ error: "入库内容不能为空" }, 422);
  }
  if (content.length > 500000) {
    return jsonResp({ error: "单条内容超过 500,000 字符上限，请精简后重试" }, 413);
  }

  const baseUrl = getAgentPlatformBaseUrl(env);
  const trace = buildTraceContext(request);
  try {
    const resp = await fetchWithConnectTimeout(
      `${baseUrl}/knowledge-bases/${encodeURIComponent(kbId)}/documents`,
      {
        method: "POST",
        headers: buildMoshuHeaders(trace, {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pat}`,
          Accept: "application/json",
        }),
        body: JSON.stringify({
          title: title || "网页剪藏笔记",
          content,
          source_url: sourceUrl,
          source: "baize",
          tags,
          replace_existing: body.replace_existing !== false,
        }),
      },
      12000
    );
    const text = await resp.text();
    let parsed = {};
    try {
      parsed = JSON.parse(text);
    } catch {}
    if (!resp.ok) {
      const statusMsgMap = {
        401: "平台 PAT 无效或已过期，请重新配置",
        403: "当前账号对该知识库无写权限",
        404: "目标知识库不存在或已被删除",
        413: "内容超出长度上限（500,000 字符）",
        422: "入库内容校验未通过（可能为空）",
      };
      return jsonResp(
        { error: parsed?.detail || parsed?.error || statusMsgMap[resp.status] || `入库失败（HTTP ${resp.status}）` },
        resp.status
      );
    }
    return jsonResp(parsed, resp.status);
  } catch (err) {
    return jsonResp({ error: `写入知识库失败：${err?.message || "请重试"}` }, 502);
  }
}

async function handleOpsFeedback(request, env) {
  if (request.method !== "POST") {
    return jsonResp({ ok: false, error: "Method Not Allowed" }, 405);
  }
  if (!isTrustedRequest(request)) {
    return jsonResp({ ok: false, error: "Forbidden origin" }, 403);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: "Invalid JSON body" }, 400);
  }
  const rating = Number(body?.rating);
  if (rating !== 1 && rating !== -1) {
    return jsonResp({ ok: false, error: "rating must be 1 or -1" }, 400);
  }

  const trace = buildTraceContext(request);
  const origin = getAgentPlatformApiOrigin(env);
  const pat = String(env.AGENT_PLATFORM_PAT || "").trim();
  const extraHeaders = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (pat) {
    extraHeaders.Authorization = `Bearer ${pat}`;
  }

  const payload = {
    rating,
    category: String(body?.category || "ai_chat").trim().slice(0, 64),
    comment: String(body?.comment || "").trim().slice(0, 500),
    input_excerpt: String(body?.input_excerpt || "").trim().slice(0, 500),
    output_excerpt: String(body?.output_excerpt || "").trim().slice(0, 1000),
  };

  try {
    const resp = await fetchWithConnectTimeout(
      `${origin}/api/ops/feedback`,
      {
        method: "POST",
        headers: buildMoshuHeaders(trace, extraHeaders),
        body: JSON.stringify(payload),
      },
      8000
    );
    const text = await resp.text().catch(() => "");
    let parsed = { ok: resp.ok };
    try {
      parsed = JSON.parse(text);
    } catch {}
    return new Response(JSON.stringify(parsed), {
      status: resp.status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Request-Id": trace.requestId,
      },
    });
  } catch (err) {
    return jsonResp({ ok: false, error: `反馈提交失败：${err?.message || "network error"}` }, 502);
  }
}

async function handleLlmCompleteProxy(request, env) {
  if (request.method !== "POST") {
    return jsonResp({ error: "Method Not Allowed" }, 405);
  }
  if (!isTrustedRequest(request)) {
    return jsonResp({ error: "Forbidden origin" }, 403);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ error: "Invalid JSON body" }, 400);
  }
  const trace = buildTraceContext(request);
  const wantStream = Boolean(body?.stream);
  const system = String(body?.system || "");
  const prompt = String(body?.prompt || "");
  const temperature = typeof body?.temperature === "number" ? body.temperature : 0.3;
  const maxTokens = Math.min(Number(body?.max_tokens) || 1024, 4096);
  const responseFormat = body?.response_format || "text";

  const res = await callMoshuComplete(env, {
    system,
    prompt,
    images: body?.images,
    audios: body?.audios,
    response_format: responseFormat,
    temperature,
    max_tokens: maxTokens,
    model_tier: body?.model_tier || "fast",
    stream: wantStream,
    trace,
  });
  if (res.ok) {
    return new Response(res.response.body, {
      status: 200,
      headers: {
        "Content-Type": wantStream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8",
        "Cache-Control": wantStream ? "no-cache, no-transform" : "no-store",
        "X-Request-Id": trace.requestId,
      },
    });
  }

  // 自动容灾回落：当墨枢 /api/llm/complete 遇 Cloudflare 跨子域重定向或临时异常时，自动回落至内置可用 LLM 通道
  if (!wantStream && prompt) {
    const providers = resolveLlmProviders(env).filter((p) => p.name !== "moshu");
    if (providers.length > 0) {
      const messages = [];
      if (system) messages.push({ role: "system", content: system });
      messages.push({ role: "user", content: prompt });
      const fb = await callUpstreamLlm(providers, {
        messages,
        temperature,
        maxTokens,
        stream: false,
        tools: null,
        trace,
      });
      if (fb.ok) {
        const rawJson = await fb.response.json().catch(() => ({}));
        const content = String(rawJson?.choices?.[0]?.message?.content || "").trim();
        let parsedJson = null;
        if (responseFormat === "json_object" && content) {
          try {
            let cleaned = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
            const s = cleaned.indexOf("{");
            const e = cleaned.lastIndexOf("}");
            if (s >= 0 && e > s) cleaned = cleaned.slice(s, e + 1);
            parsedJson = JSON.parse(cleaned);
          } catch {}
        }
        return new Response(
          JSON.stringify({
            content,
            parsed_json: parsedJson,
            model: rawJson?.model || "",
            routed_provider: fb.provider,
            usage: rawJson?.usage || null,
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              "X-LLM-Provider": fb.provider,
              "X-Request-Id": trace.requestId,
            },
          }
        );
      }
    }
  }

  return jsonResp({ error: res.error || "LLM complete failed" }, res.status || 502);
}

async function handleVoiceVoices(request, env) {
  if (request.method !== "GET") {
    return jsonResp({ error: "Method Not Allowed" }, 405);
  }
  const url = new URL(request.url);
  const lang = url.searchParams.get("lang");
  const origin = getAgentPlatformApiOrigin(env);
  const target = lang ? `${origin}/api/voice/voices?lang=${encodeURIComponent(lang)}` : `${origin}/api/voice/voices`;
  const trace = buildTraceContext(request);
  try {
    const resp = await fetchWithConnectTimeout(
      target,
      { method: "GET", headers: buildMoshuHeaders(trace, { Accept: "application/json" }) },
      6000
    );
    return new Response(resp.body, {
      status: resp.status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
        "X-Request-Id": trace.requestId,
      },
    });
  } catch (err) {
    return jsonResp({ error: `音色列表拉取失败：${err?.message || "network error"}` }, 502);
  }
}

async function handleVoiceTts(request, env) {
  if (request.method !== "POST") {
    return jsonResp({ error: "Method Not Allowed" }, 405);
  }
  if (!isTrustedRequest(request)) {
    return jsonResp({ error: "Forbidden origin" }, 403);
  }
  const pat = String(env.AGENT_PLATFORM_PAT || "").trim();
  if (!pat) {
    return jsonResp({ error: "服务端未配置墨枢 PAT，暂不支持语音合成" }, 503);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ error: "Invalid JSON body" }, 400);
  }
  const text = String(body?.text || "").trim();
  if (!text) {
    return jsonResp({ error: "text is required" }, 400);
  }
  const trace = buildTraceContext(request);
  const origin = getAgentPlatformApiOrigin(env);
  const payload = {
    text: text.slice(0, 10000),
    return_url: Boolean(body?.return_url),
  };
  if (body?.voice) payload.voice = String(body.voice).trim();
  if (body?.lang) payload.lang = String(body.lang).trim();
  if (typeof body?.speed === "number") payload.speed = body.speed;

  try {
    const resp = await fetchWithConnectTimeout(
      `${origin}/api/voice/tts`,
      {
        method: "POST",
        headers: buildMoshuHeaders(trace, {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pat}`,
        }),
        body: JSON.stringify(payload),
      },
      25000
    );
    const outHeaders = new Headers();
    outHeaders.set("Content-Type", resp.headers.get("Content-Type") || "audio/mpeg");
    outHeaders.set("Cache-Control", resp.ok ? "public, max-age=86400" : "no-store");
    outHeaders.set("X-Request-Id", trace.requestId);
    const ttsCache = resp.headers.get("X-TTS-Cache");
    if (ttsCache) outHeaders.set("X-TTS-Cache", ttsCache);
    return new Response(resp.body, { status: resp.status, headers: outHeaders });
  } catch (err) {
    return jsonResp({ error: `语音合成失败：${err?.message || "network error"}` }, 502);
  }
}

async function handleVoiceAsr(request, env) {
  if (request.method !== "POST") {
    return jsonResp({ error: "Method Not Allowed" }, 405);
  }
  if (!isTrustedRequest(request)) {
    return jsonResp({ error: "Forbidden origin" }, 403);
  }
  const pat = String(env.AGENT_PLATFORM_PAT || "").trim();
  if (!pat) {
    return jsonResp({ error: "服务端未配置墨枢 PAT，暂不支持语音识别" }, 503);
  }
  const trace = buildTraceContext(request);
  const origin = getAgentPlatformApiOrigin(env);
  const contentType = request.headers.get("Content-Type") || "";
  try {
    const resp = await fetchWithConnectTimeout(
      `${origin}/api/voice/asr`,
      {
        method: "POST",
        headers: buildMoshuHeaders(trace, {
          Authorization: `Bearer ${pat}`,
          Accept: "application/json",
          ...(contentType ? { "Content-Type": contentType } : {}),
        }),
        body: request.body,
      },
      25000
    );
    return new Response(resp.body, {
      status: resp.status,
      headers: {
        "Content-Type": resp.headers.get("Content-Type") || "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Request-Id": trace.requestId,
      },
    });
  } catch (err) {
    return jsonResp({ error: `语音识别失败：${err?.message || "network error"}` }, 502);
  }
}

async function handleImagesProxy(request, env, subPath) {
  if (request.method !== "POST") {
    return jsonResp({ error: "Method Not Allowed" }, 405);
  }
  if (!isTrustedRequest(request)) {
    return jsonResp({ error: "Forbidden origin" }, 403);
  }
  const pat = String(env.AGENT_PLATFORM_PAT || "").trim();
  if (!pat) {
    return jsonResp({ error: "服务端未配置墨枢 PAT，暂不支持图像生成" }, 503);
  }
  const trace = buildTraceContext(request);
  const origin = getAgentPlatformApiOrigin(env);
  try {
    const resp = await fetchWithConnectTimeout(
      `${origin}/api/images/${subPath}`,
      {
        method: "POST",
        headers: buildMoshuHeaders(trace, {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pat}`,
          Accept: "application/json",
        }),
        body: request.body,
      },
      60000
    );
    return new Response(resp.body, {
      status: resp.status,
      headers: {
        "Content-Type": resp.headers.get("Content-Type") || "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Request-Id": trace.requestId,
      },
    });
  } catch (err) {
    return jsonResp({ error: `图像服务调用失败：${err?.message || "network error"}` }, 502);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/plugin") {
      return Response.redirect(`${url.origin}/plugin/`, 301);
    }

    // 服务端加密托管 AI 代理接口（API Key 仅存在于 CF Secrets）
    if (url.pathname === "/plugin/api/ai-status") {
      return handleAiStatus(env);
    }
    if (url.pathname === "/plugin/api/agents") {
      return handleAgentList(request, env);
    }
    if (url.pathname === "/plugin/api/kb/list") {
      return handleKbList(request, env);
    }
    if (url.pathname === "/plugin/api/kb/suggest") {
      return handleKbSuggest(request, env);
    }
    if (url.pathname === "/plugin/api/kb/save") {
      return handleKbSave(request, env);
    }
    if (url.pathname === "/plugin/api/chat") {
      return handleAiChat(request, env);
    }
    if (url.pathname === "/plugin/api/llm/complete") {
      return handleLlmCompleteProxy(request, env);
    }
    if (url.pathname === "/plugin/api/ops-config") {
      return handleOpsConfig(request, env);
    }
    if (url.pathname === "/plugin/api/voice/voices") {
      return handleVoiceVoices(request, env);
    }
    if (url.pathname === "/plugin/api/voice/tts") {
      return handleVoiceTts(request, env);
    }
    if (url.pathname === "/plugin/api/voice/asr") {
      return handleVoiceAsr(request, env);
    }
    if (url.pathname === "/plugin/api/images/generations") {
      return handleImagesProxy(request, env, "generations");
    }
    if (url.pathname === "/plugin/api/images/edits") {
      return handleImagesProxy(request, env, "edits");
    }
    if (url.pathname === "/plugin/api/feedback") {
      return handleOpsFeedback(request, env);
    }
    if (url.pathname === "/plugin/api/unlock") {
      return handleToolUnlock(request, env);
    }
    if (url.pathname === "/plugin/api/track") {
      return handleTrack(request, env, ctx);
    }
    if (url.pathname === "/plugin/api/stats") {
      return handleStatsApi(request, env);
    }
    if (url.pathname === "/plugin/stats") {
      if (!isStatsAuthorized(request, env)) {
        return new Response("401 Unauthorized: 请在链接中携带 ?key=你的管理密钥", {
          status: 401,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      return new Response(renderStatsDashboardHtml(url.searchParams.get("key") || ""), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    // 其余静态资源透明代理至 Cloudflare Pages
    const strippedPath = url.pathname.replace(/^\/plugin/, "") || "/";
    const targetUrl = `${UPSTREAM_PAGES}${strippedPath}${url.search}`;

    const upstreamResp = await fetch(targetUrl, {
      method: request.method,
      headers: {
        Accept: request.headers.get("Accept") || "*/*",
      },
    });

    const headers = new Headers(upstreamResp.headers);
    headers.delete("x-frame-options");
    if (
      strippedPath === "/version.json" ||
      strippedPath === "/sw.js"
    ) {
      headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
    } else if (strippedPath === "/" || strippedPath === "/index.html") {
      headers.set("Cache-Control", "public, max-age=60, stale-while-revalidate=86400");
    } else {
      // 静态 JS/CSS/图标允许浏览器缓存 + 后台静默更新，避免弱网下多文件回源触发超时
      headers.set("Cache-Control", "public, max-age=600, stale-while-revalidate=86400");
    }
    return new Response(upstreamResp.body, {
      status: upstreamResp.status,
      statusText: upstreamResp.statusText,
      headers,
    });
  },
};
