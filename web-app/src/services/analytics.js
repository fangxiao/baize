/**
 * 白泽 · 匿名脱敏行为分析客户端
 * 隐私红线：
 *   - 绝不采集姓名、邮箱、工号、打卡时间、考勤分值或 AI 对话原文
 *   - 仅使用本地随机匿名 UUID（device_id）统计 DAU、留存与功能点击热度
 *   - 静默非阻塞上报，任何网络异常均静默忽略，绝不影响主流程
 */

import { bridgeStorageGet, bridgeStorageSet } from "./bridge-client.js";

const STORAGE_KEY_DEVICE_ID = "baize_anon_device_id_v1";

let cachedDeviceId = null;
let cachedAppVersion = "";

function randomUuid() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return "anon-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export async function initAnalytics(appVersion = "") {
  if (appVersion) cachedAppVersion = appVersion;
  if (cachedDeviceId) return cachedDeviceId;
  try {
    const saved = await bridgeStorageGet(STORAGE_KEY_DEVICE_ID);
    if (saved && typeof saved === "string") {
      cachedDeviceId = saved;
      return cachedDeviceId;
    }
    cachedDeviceId = randomUuid();
    await bridgeStorageSet(STORAGE_KEY_DEVICE_ID, cachedDeviceId);
  } catch {
    cachedDeviceId = cachedDeviceId || randomUuid();
  }
  return cachedDeviceId;
}

export function setAnalyticsAppVersion(ver) {
  if (ver) cachedAppVersion = String(ver);
}

let externalSdkLoaded = false;

export function loadExternalAnalyticsSdk() {
  if (externalSdkLoaded || typeof document === "undefined") return;
  externalSdkLoaded = true;
  try {
    const s = document.createElement("script");
    s.src = "https://ai-api.ailearning.top/api/analytics/sdk.js";
    s.dataset.app = "baize";
    s.async = true;
    document.head.appendChild(s);
  } catch {}
}

export function getAnalyticsUserId() {
  try {
    const sdk = typeof window !== "undefined" ? window.apTrack : null;
    if (sdk) {
      if (typeof sdk.getAnonId === "function") {
        const id = sdk.getAnonId();
        if (id) return String(id);
      }
      if (sdk.anonId) return String(sdk.anonId);
    }
  } catch {}
  return cachedDeviceId || "";
}

export function trackEvent(event, target = "", meta = null) {
  if (!event) return;
  try {
    if (typeof window !== "undefined" && window.apTrack && typeof window.apTrack.track === "function") {
      const props = {
        ...(meta && typeof meta === "object" ? meta : {}),
        ...(target ? { target: String(target).slice(0, 48) } : {}),
        ...(cachedAppVersion ? { app_version: cachedAppVersion.slice(0, 24) } : {}),
      };
      window.apTrack.track(String(event).slice(0, 48), props);
    }
  } catch {}

  const send = (deviceId) => {
    const payload = JSON.stringify({
      deviceId,
      event: String(event).slice(0, 48),
      target: String(target || "").slice(0, 48),
      appVersion: cachedAppVersion.slice(0, 24),
      meta: meta && typeof meta === "object" ? JSON.stringify(meta).slice(0, 160) : "",
    });
    try {
      fetch("./api/track", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    } catch {}
  };

  if (cachedDeviceId) {
    send(cachedDeviceId);
  } else {
    initAnalytics().then(send).catch(() => {});
  }
}
