/**
 * 通用 OpenAI 兼容大模型客户端（支持 SSE 流式输出与预设模板）
 * 后续团队若有统一内网网关，可直接修改下方 DEFAULT_LLM_CONFIG 预置给全员
 */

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
const HAS_CHROME_STORAGE = typeof chrome !== "undefined" && Boolean(chrome?.storage?.local);

export async function storageGet(key) {
  if (HAS_CHROME_STORAGE) {
    const res = await chrome.storage.local.get(key);
    return res[key];
  }
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

export async function storageSet(key, value) {
  if (HAS_CHROME_STORAGE) {
    await chrome.storage.local.set({ [key]: value });
    return;
  }
  localStorage.setItem(key, JSON.stringify(value));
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

export function isLlmConfigured(cfg) {
  return Boolean(cfg && cfg.baseUrl && cfg.model);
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
 * 流式调用大模型 Chat Completions
 */
export async function streamChatCompletion(cfg, messages, onChunk) {
  const headers = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  const resp = await fetch(buildChatEndpoint(cfg.baseUrl), {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: cfg.model,
      messages,
      temperature: 0.4,
      stream: true,
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`模型调用失败 (HTTP ${resp.status}): ${errText.slice(0, 200)}`);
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
