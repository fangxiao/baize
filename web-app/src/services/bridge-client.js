/**
 * 统一宿主桥接 SDK（支持 3 种运行环境无缝切换）：
 *   1. 薄壳插件 iframe 环境 (Remote Hot-Update Mode)：通过 postMessage 调用本地薄壳四大原子能力
 *   2. 独立扩展环境 (Standalone Extension Mode)：直接调用 chrome.* API
 *   3. 本地开发预览环境 (Local Preview Server)：走 /api/beisen-proxy 与 localStorage
 */

let reqSeq = 0;
const pendingMap = new Map();
const authListeners = new Set();
const recorderListeners = new Set();
const contextActionListeners = new Set();

export const IS_IN_IFRAME = window.self !== window.top;
export const IS_DIRECT_EXTENSION = typeof chrome !== "undefined" && Boolean(chrome?.runtime?.id);

let shellHandshakePromise = null;
let detectedShellInfo = null;

if (IS_IN_IFRAME) {
  window.addEventListener("message", (ev) => {
    const msg = ev.data || {};
    if (msg.type === "SHELL_EVENT" && msg.event === "BEISEN_AUTH_CHANGED") {
      authListeners.forEach((fn) => fn(msg.payload || {}));
      return;
    }
    if (msg.type === "SHELL_EVENT" && msg.event === "RECORDER_STEP") {
      recorderListeners.forEach((fn) => fn(msg.payload || {}));
      return;
    }
    if (msg.type === "SHELL_EVENT" && msg.event === "CONTEXT_ACTION") {
      contextActionListeners.forEach((fn) => fn(msg.payload || {}));
      return;
    }
    if (msg.reqId && pendingMap.has(msg.reqId)) {
      const { resolve, reject } = pendingMap.get(msg.reqId);
      pendingMap.delete(msg.reqId);
      if (msg.ok) resolve(msg.data);
      else reject(new Error(msg.error || "Bridge request failed"));
    }
  });
}

export function callShell(action, payload = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const reqId = `req_${++reqSeq}_${Date.now()}`;
    pendingMap.set(reqId, { resolve, reject });
    window.parent.postMessage({ reqId, action, payload }, "*");
    setTimeout(() => {
      if (pendingMap.has(reqId)) {
        pendingMap.delete(reqId);
        reject(new Error(`薄壳桥接超时 (${action})`));
      }
    }, timeoutMs);
  });
}

export async function detectShell() {
  if (!IS_IN_IFRAME) return null;
  if (detectedShellInfo) return detectedShellInfo;
  if (!shellHandshakePromise) {
    shellHandshakePromise = callShell("PING_SHELL", {}, 1500)
      .then((info) => {
        detectedShellInfo = info;
        return info;
      })
      .catch(() => null);
  }
  return shellHandshakePromise;
}

export async function isBridgeAvailable() {
  const info = await detectShell();
  return Boolean(info);
}

export function onBeisenAuthChanged(callback) {
  authListeners.add(callback);
  if (IS_DIRECT_EXTENSION && chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "BEISEN_AUTH_CHANGED") {
        callback({ removed: Boolean(msg.removed) });
      }
    });
  }
}

export async function bridgeStorageGet(key) {
  if (await isBridgeAvailable()) {
    return callShell("STORAGE_GET", { key });
  }
  if (IS_DIRECT_EXTENSION && chrome?.storage?.local) {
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

export async function bridgeStorageSet(key, value) {
  if (await isBridgeAvailable()) {
    await callShell("STORAGE_SET", { key, value });
    return;
  }
  if (IS_DIRECT_EXTENSION && chrome?.storage?.local) {
    await chrome.storage.local.set({ [key]: value });
    return;
  }
  localStorage.setItem(key, JSON.stringify(value));
}

export async function bridgeProxyFetch({ url, method = "GET", headers = {}, body = null, cookieDomain = "" }) {
  if (await isBridgeAvailable()) {
    return callShell("PROXY_FETCH", { url, method, headers, body, cookieDomain }, 20000);
  }
  const finalUrl = IS_DIRECT_EXTENSION
    ? url
    : `/api/beisen-proxy?url=${encodeURIComponent(url)}`;
  const opts = {
    method,
    credentials: "include",
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json; charset=utf-8",
      "X-Sourced-By": "ajax",
      ...headers,
    },
  };
  if (body !== null && body !== undefined) {
    opts.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const resp = await fetch(finalUrl, opts);
  const text = await resp.text();
  return {
    status: resp.status,
    url: resp.url,
    redirected: resp.redirected,
    text,
  };
}

/**
 * 原子能力：在目标站点已打开的标签页同源上下文 (MAIN world) 中执行 fetch
 * 100% 同源复用标签页实时 Cookie，不写任何 declarativeNetRequest 规则，绝不覆盖或破坏站点登录态
 */
export async function bridgeTabFetch({ tabUrlPrefix, url, method = "GET", headers = {}, body = null }) {
  const info = await detectShell();
  if (!info) {
    throw new Error("海付同源查询需要在白泽浏览器插件侧边栏中使用");
  }
  if (!Array.isArray(info.capabilities) || !info.capabilities.includes("TAB_FETCH")) {
    throw new Error("请先在扩展管理页刷新白泽薄壳至 v1.4.9（支持页面内同源安全查询，不干扰海付登录）");
  }
  return callShell("TAB_FETCH", { tabUrlPrefix, url, method, headers, body }, 20000);
}

/**
 * 原子能力：静默刷新匹配前缀的已打开标签页（用于触发企业 SSO 无感续期）
 */
export async function bridgeReloadMatchingTab(tabUrlPrefix) {
  const info = await detectShell();
  if (!info || !Array.isArray(info.capabilities) || !info.capabilities.includes("RELOAD_MATCHING_TAB")) {
    return { reloaded: false, reason: "UNSUPPORTED" };
  }
  return callShell("RELOAD_MATCHING_TAB", { tabUrlPrefix }, 8000);
}

/**
 * 预留给未来新模块的原子能力：读取当前浏览标签页 URL / 标题 / 选中文本
 */
export async function bridgeGetActiveTab(opts = true) {
  const payload =
    typeof opts === "object" && opts !== null
      ? { includeSelection: Boolean(opts.includeSelection), includePageText: Boolean(opts.includePageText) }
      : { includeSelection: Boolean(opts), includePageText: false };
  if (await isBridgeAvailable()) {
    return callShell("GET_ACTIVE_TAB", payload);
  }
  throw new Error("读取当前页面内容需要在浏览器插件侧边栏中使用");
}

/**
 * 原子能力：提取当前活跃标签页（含 iframe）中的结构化表格数据
 */
export async function bridgeExtractPageTables() {
  const info = await detectShell();
  if (info) {
    if (!Array.isArray(info.capabilities) || !info.capabilities.includes("EXTRACT_PAGE_TABLES")) {
      throw new Error("当前插件壳版本较低（需升级至 v1.0.3），请更新薄壳后再使用网页抓表功能");
    }
    return callShell("EXTRACT_PAGE_TABLES", {}, 15000);
  }
  // 本地预览 / 自动化自测环境提供内置示例表格，便于无壳自测完整闭环
  if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
    return {
      url: location.href,
      title: "本地自测示例后台",
      tables: [
        {
          id: "tbl_0",
          name: "表格 1（4 行 × 5 列）",
          headers: ["订单号", "渠道", "金额", "状态", "操作"],
          rows: [
            ["ORD-1001", "支付宝", "1280.50", "已支付", "查看 编辑"],
            ["ORD-1002", "微信", "560.00", "已支付", "查看 编辑"],
            ["ORD-1003", "支付宝", "3200.00", "待审核", "查看 编辑"],
            ["ORD-1004", "银行卡", "890.00", "失败", "查看 编辑"],
          ],
          junkCols: [4],
        },
      ],
    };
  }
  throw new Error("网页抓表功能需要在浏览器插件侧边栏中使用");
}

/**
 * 预留给未来新模块的原子能力：发送桌面通知
 */
export async function bridgeNotify(title, message) {
  if (await isBridgeAvailable()) {
    return callShell("NOTIFY", { title, message });
  }
  return false;
}

export async function bridgeListOpenTabs(readTabId = null, maxLength = 12000) {
  if (await isBridgeAvailable()) {
    return callShell("LIST_OPEN_TABS", readTabId ? { readTabId, maxLength } : {}, 15000);
  }
  if (!readTabId && (location.hostname === "127.0.0.1" || location.hostname === "localhost")) {
    return [
      { id: 101, title: "北森考勤 - iTalent", url: "https://cloud.italent.cn/attendance", active: true },
      { id: 102, title: "Cloudflare D1 文档", url: "https://developers.cloudflare.com/d1/", active: false },
      { id: 103, title: "Cloudflare D1 文档", url: "https://developers.cloudflare.com/d1/", active: false },
      { id: 104, title: "百度一下 - 免费数据库", url: "https://www.baidu.com/s?wd=d1", active: false },
    ];
  }
  throw new Error("读取多标签页需要在浏览器插件侧边栏中使用");
}

export async function bridgeManageTabs(payload) {
  const info = await detectShell();
  if (info) {
    if (!Array.isArray(info.capabilities) || !info.capabilities.includes("TABS_MANAGE")) {
      throw new Error("当前插件壳版本较低（需升级至 v1.2.0），请更新薄壳后再使用标签管理功能");
    }
    return callShell("TABS_MANAGE", payload, 15000);
  }
  if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
    if (payload?.op === "get_auto_sleep") {
      return { enabled: false, idleMinutes: 30, whitelist: [] };
    }
    return { ok: true, groupedCount: 2, closedCount: 1, discardedCount: 2, closedSnapshots: [], restored: 1 };
  }
  throw new Error("标签管理需要在浏览器插件侧边栏中使用");
}

export async function bridgeSearchHistory(days = 14, text = "", maxResults = 300) {
  const info = await detectShell();
  if (info) {
    if (!Array.isArray(info.capabilities) || !info.capabilities.includes("HISTORY_SEARCH")) {
      throw new Error("当前插件壳版本较低（需升级至 v1.2.0），请更新薄壳后再使用历史语义搜索");
    }
    return callShell("HISTORY_SEARCH", { days, text, maxResults }, 15000);
  }
  if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
    return [
      { id: "h1", title: "Cloudflare D1 SQLite 实战指南", url: "https://developers.cloudflare.com/d1/", lastVisitTime: Date.now() - 3600000, visitCount: 5 },
      { id: "h2", title: "React 性能优化清单", url: "https://react.dev/learn", lastVisitTime: Date.now() - 86400000, visitCount: 2 },
    ];
  }
  throw new Error("历史记录搜索需要在浏览器插件侧边栏中使用");
}

export async function bridgeManageBookmarks(payload = { op: "tree" }) {
  const info = await detectShell();
  if (info) {
    if (!Array.isArray(info.capabilities) || !info.capabilities.includes("BOOKMARKS_MANAGE")) {
      throw new Error("当前插件壳版本较低（需升级至 v1.2.0），请更新薄壳后再使用书签管理");
    }
    return callShell("BOOKMARKS_MANAGE", payload, 15000);
  }
  throw new Error("书签管理需要在浏览器插件侧边栏中使用");
}

export async function bridgeQueryDom(queries = []) {
  if (await isBridgeAvailable()) {
    return callShell("QUERY_DOM", { queries }, 15000);
  }
  throw new Error("DOM 抽取需要在浏览器插件侧边栏中使用");
}

export async function bridgeFillDomFields(fields = []) {
  if (await isBridgeAvailable()) {
    return callShell("FILL_DOM_FIELDS", { fields }, 15000);
  }
  throw new Error("表单填充需要在浏览器插件侧边栏中使用");
}

export async function bridgeCaptureVisibleTab(quality = 82) {
  if (await isBridgeAvailable()) {
    return callShell("CAPTURE_VISIBLE_TAB", { quality }, 15000);
  }
  throw new Error("网页截图需要在浏览器插件侧边栏中使用");
}

export async function bridgeScheduleAlarm(payload = { op: "list" }) {
  if (await isBridgeAvailable()) {
    return callShell("SCHEDULE_ALARM", payload, 10000);
  }
  return [];
}

export async function bridgeOpenTab(url, active = true) {
  if (await isBridgeAvailable()) {
    return callShell("OPEN_TAB", { url, active }, 10000);
  }
  window.open(url, "_blank", "noopener");
  return null;
}

export function onRecorderStep(callback) {
  recorderListeners.add(callback);
}

export function onContextAction(callback) {
  contextActionListeners.add(callback);
}

export async function bridgeCopyText(text) {
  const str = String(text ?? "");
  try {
    await navigator.clipboard.writeText(str);
    return true;
  } catch {
    if (await isBridgeAvailable()) {
      return callShell("COPY_TEXT", { text: str }, 5000);
    }
    return false;
  }
}

export async function bridgeStartStepRecorder() {
  const info = await detectShell();
  if (info) {
    if (!Array.isArray(info.capabilities) || !info.capabilities.includes("STEP_RECORDER")) {
      throw new Error("当前插件壳版本较低（需升级至 v1.3.0），请更新薄壳后再使用操作录制功能");
    }
    return callShell("STEP_RECORDER", { op: "start" }, 10000);
  }
  if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
    return { ok: true, tabId: 999, title: "本地自测演示页", url: location.href };
  }
  throw new Error("操作录制需要在浏览器插件侧边栏中使用");
}

export async function bridgeStopStepRecorder() {
  if (await isBridgeAvailable()) {
    return callShell("STEP_RECORDER", { op: "stop" }, 10000);
  }
  return { ok: true };
}

export async function bridgeReplayStep(payload) {
  if (await isBridgeAvailable()) {
    return callShell("REPLAY_STEP", payload, 18000);
  }
  throw new Error("网页操作回放需要在浏览器插件侧边栏中使用");
}

export async function bridgeDownloadFile(url, filename = "", saveAs = false) {
  if (await isBridgeAvailable()) {
    return callShell("DOWNLOAD_FILE", { url, filename, saveAs }, 15000);
  }
  return null;
}

export function compareSemver(a, b) {
  const pa = String(a || "0.0.0").split(".").map(Number);
  const pb = String(b || "0.0.0").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
