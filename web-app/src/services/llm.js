/**
 * 通用 OpenAI 兼容大模型客户端
 * 优先支持：
 *   1. 服务端托管内置 AI（走 Cloudflare Worker /plugin/api/chat，密钥加密存在 CF Secrets，全员免配 Key）
 *   2. 个人自定义模型（支持火山方舟 / DeepSeek / 硅基流动 / OpenAI 兼容网关）
 */

import { bridgeStorageGet, bridgeStorageSet } from "./bridge-client.js";
import { getAnalyticsUserId } from "./analytics.js";

const MOSHU_APP_ID = "baize";

function createRequestId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `baize_${crypto.randomUUID()}`;
  }
  return `baize_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function buildProxyTraceHeaders(requestId = "") {
  const headers = {
    "X-App-Id": MOSHU_APP_ID,
    "X-Request-Id": requestId || createRequestId(),
  };
  const endUserId = getAnalyticsUserId();
  if (endUserId) {
    headers["X-End-User-Id"] = endUserId;
  }
  return headers;
}

export const LLM_PRESETS = {
  ark: {
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    model: "deepseek-v3-250324",
  },
  deepseek: {
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
  silicon: {
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen2.5-72B-Instruct",
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
};

export const DEFAULT_LLM_CONFIG = {
  baseUrl: "",
  apiKey: "",
  model: "",
};

const STORAGE_KEY_LLM = "beisen_helper_llm_config";

// 特性开关：服务端内置 AI 就绪时，暂不向普通用户开放自定义模型配置（后续改 true 热更即可放开）
export const ALLOW_CUSTOM_LLM_CONFIG = false;

let builtInAiStatus = { configured: false, modelLabel: "内置 AI" };

export async function storageGet(key) {
  return bridgeStorageGet(key);
}

export async function storageSet(key, value) {
  return bridgeStorageSet(key, value);
}

export async function fetchBuiltInAiStatus() {
  try {
    const resp = await fetch("./api/ai-status", { cache: "no-store" });
    if (resp.ok) {
      const data = await resp.json();
      builtInAiStatus = {
        configured: Boolean(data?.configured),
        modelLabel: data?.modelLabel || "内置 AI",
      };
    }
  } catch {
    builtInAiStatus = { configured: false, modelLabel: "内置 AI" };
  }
  return builtInAiStatus;
}

export function getBuiltInAiStatus() {
  return builtInAiStatus;
}

export async function loadLlmConfig() {
  const saved = await storageGet(STORAGE_KEY_LLM);
  return { ...DEFAULT_LLM_CONFIG, ...(saved || {}) };
}

export async function saveLlmConfig(cfg) {
  const clean = {
    baseUrl: (cfg.baseUrl || "").trim().replace(/\/+$/, ""),
    apiKey: (cfg.apiKey || "").trim(),
    model: (cfg.model || "").trim(),
  };
  await storageSet(STORAGE_KEY_LLM, clean);
  return clean;
}

export function isCustomLlmConfigured(cfg) {
  if (!ALLOW_CUSTOM_LLM_CONFIG && builtInAiStatus.configured) return false;
  return Boolean(cfg && cfg.baseUrl && cfg.model);
}

export function isLlmConfigured(cfg) {
  return isCustomLlmConfigured(cfg) || builtInAiStatus.configured;
}

export function getActiveModelLabel(cfg) {
  if (isCustomLlmConfigured(cfg)) return cfg.model.slice(0, 14);
  if (builtInAiStatus.configured) return builtInAiStatus.modelLabel;
  return "待配置模型";
}

function buildChatEndpoint(baseUrl) {
  const clean = baseUrl.replace(/\/+$/, "");
  if (clean.endsWith("/chat/completions")) return clean;
  return `${clean}/chat/completions`;
}

export async function testLlmConnection(cfg) {
  if (!cfg.baseUrl || !cfg.model) {
    throw new Error("请填写 Base URL 和模型名称");
  }
  const headers = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  const resp = await fetch(buildChatEndpoint(cfg.baseUrl), {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: cfg.model,
      messages: [{ role: "user", content: "请回复 OK" }],
      max_tokens: 12,
      stream: false,
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 160)}`);
  }
  const data = await resp.json();
  const reply = data?.choices?.[0]?.message?.content || "连接成功";
  return reply.trim();
}

/**
 * 流式调用大模型：
 * - 若用户填写了自定义模型，直连自定义端点
 * - 否则自动走服务端内置安全代理 ./api/chat（密钥安全保存在 CF Secrets）
 */
export async function streamChatCompletion(cfg, messages, onChunk, options = {}) {
  const useCustom = isCustomLlmConfigured(cfg);
  const endpoint = useCustom ? buildChatEndpoint(cfg.baseUrl) : "./api/chat";
  const requestId = createRequestId();
  const headers = useCustom
    ? { "Content-Type": "application/json" }
    : { "Content-Type": "application/json", ...buildProxyTraceHeaders(requestId) };
  if (useCustom && cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }

  const reqPayload = useCustom
    ? { model: cfg.model, messages, temperature: 0.4, stream: true }
    : { messages, temperature: 0.4, stream: true };

  const resp = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(reqPayload),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`模型调用失败 (HTTP ${resp.status}): ${errText.slice(0, 200)}`);
  }

  const respRequestId = resp.headers.get("X-Request-Id") || requestId;
  const respProvider = resp.headers.get("X-LLM-Provider") || (useCustom ? "custom" : "builtin");
  if (typeof options?.onMeta === "function") {
    try {
      options.onMeta({ requestId: respRequestId, provider: respProvider });
    } catch {}
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let fullText = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || !line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const json = JSON.parse(payload);
        const delta = json?.choices?.[0]?.delta?.content || "";
        if (delta) {
          fullText += delta;
          onChunk(fullText);
        }
      } catch {}
    }
  }
  return fullText;
}

/**
 * 提交 AI 回复点赞 / 点踩反馈至墨枢运营中台（经 Worker /plugin/api/feedback 代理）
 */
export async function submitAiFeedback({
  rating,
  requestId = "",
  category = "ai_chat",
  comment = "",
  inputExcerpt = "",
  outputExcerpt = "",
}) {
  const resp = await fetch("./api/feedback", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...buildProxyTraceHeaders(requestId),
    },
    body: JSON.stringify({
      rating: rating > 0 ? 1 : -1,
      category: String(category || "ai_chat").slice(0, 64),
      comment: String(comment || "").slice(0, 500),
      input_excerpt: String(inputExcerpt || "").slice(0, 500),
      output_excerpt: String(outputExcerpt || "").slice(0, 1000),
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`反馈提交失败 (HTTP ${resp.status}): ${errText.slice(0, 120)}`);
  }
  return resp.json().catch(() => ({ ok: true }));
}

/**
 * 获取墨枢可用 TTS 音色列表
 */
export async function fetchVoices(lang = "zh-CN") {
  const qs = lang ? `?lang=${encodeURIComponent(lang)}` : "";
  const resp = await fetch(`./api/voice/voices${qs}`, {
    method: "GET",
    headers: { Accept: "application/json", ...buildProxyTraceHeaders() },
  });
  if (!resp.ok) {
    throw new Error(`获取音色列表失败 (HTTP ${resp.status})`);
  }
  const data = await resp.json().catch(() => []);
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(data?.voices)
    ? data.voices
    : Array.isArray(data?.data)
    ? data.data
    : [];
  return rawList
    .map((v) => {
      if (typeof v === "string") return { id: v, name: v, lang: lang || "", gender: "" };
      const id = String(v?.id || v?.voice || v?.name || v?.ShortName || "").trim();
      if (!id) return null;
      const name = String(v?.label || v?.display_name || v?.displayName || v?.FriendlyName || v?.name || id).trim();
      return {
        id,
        name,
        lang: String(v?.lang || v?.locale || v?.Locale || "").trim(),
        gender: String(v?.gender || v?.Gender || "").trim(),
      };
    })
    .filter(Boolean);
}

/**
 * 调用墨枢语音合成 (TTS)，返回原始音频 Blob（便于缓存进 IndexedDB、解码测时长或内嵌离线 HTML）
 */
export async function synthesizeSpeechBlob({ text, voice = "", lang = "zh-CN", speed = 1.0 }) {
  const payload = { text: String(text || "").slice(0, 10000), lang, speed: Number(speed) || 1.0 };
  if (voice) payload.voice = voice;
  const resp = await fetch("./api/voice/tts", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...buildProxyTraceHeaders(),
    },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`语音合成失败 (HTTP ${resp.status}): ${errText.slice(0, 120)}`);
  }
  return resp.blob();
}

/**
 * 调用墨枢语音合成 (TTS)，返回可播放的 Object URL
 */
export async function synthesizeSpeech(opts) {
  const blob = await synthesizeSpeechBlob(opts);
  return URL.createObjectURL(blob);
}

/**
 * 调用墨枢语音转文字 (ASR)
 */
export async function transcribeVoice(audioBlob, { lang = "zh", context = "" } = {}) {
  const fd = new FormData();
  fd.append("file", audioBlob, "recording.webm");
  fd.append("lang", lang);
  if (context) fd.append("context", context);

  const resp = await fetch("./api/voice/asr", {
    method: "POST",
    headers: buildProxyTraceHeaders(),
    body: fd,
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`语音识别失败 (HTTP ${resp.status}): ${errText.slice(0, 120)}`);
  }
  return resp.json();
}

/**
 * 调用墨枢轻量直通接口 (POST /plugin/api/llm/complete)
 * 支持 response_format: "json_object" 与 model_tier: "fast" | "default" | "strong"
 */
export async function llmComplete({
  system = "",
  prompt = "",
  response_format = "text",
  temperature = 0.2,
  max_tokens = 1200,
  model_tier = "fast",
}) {
  const resp = await fetch("./api/llm/complete", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...buildProxyTraceHeaders(),
    },
    body: JSON.stringify({
      system,
      prompt,
      response_format,
      temperature,
      max_tokens,
      model_tier,
      stream: false,
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`AI 分析失败 (HTTP ${resp.status}): ${errText.slice(0, 120)}`);
  }
  return resp.json();
}

/**
 * 拉取墨枢应用热配置 (GET /plugin/api/ops-config)
 */
export async function fetchOpsConfig() {
  try {
    const resp = await fetch("./api/ops-config", {
      headers: buildProxyTraceHeaders(),
    });
    if (!resp.ok) return { app_id: MOSHU_APP_ID, config: {} };
    return await resp.json();
  } catch {
    return { app_id: MOSHU_APP_ID, config: {} };
  }
}
