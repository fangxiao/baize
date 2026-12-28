/**
 * 白泽 · 3号精品工具「浏览器管家」交互控制器
 * 1期两大浏览器独占刚需：
 *   1. 🗂️ 标签整理：AI 智能归类为 Chrome 原生彩色标签组 + 重复/搜索中间页瘦身建议（需用户勾选确认 + 支持一键撤销恢复）
 *   2. 🔍 历史搜索：仅基于标题与域名（自动剥离 URL 参数保护隐私）做 AI 语义联想检索
 */

import {
  bridgeListOpenTabs,
  bridgeManageTabs,
  bridgeSearchHistory,
  bridgeOpenTab,
  bridgeStorageGet,
  bridgeStorageSet,
} from "./services/bridge-client.js";
import { streamChatCompletion } from "./services/llm.js";
import { trackEvent } from "./services/analytics.js";

const $ = (id) => document.getElementById(id);

const STORAGE_KEY_SNAPSHOTS = "baize_tab_snapshots_v1";

const bmState = {
  subView: "organize", // "organize" | "memory"
  tabs: [],
  proposedGroups: [],
  proposedClosures: [], // [{ tabId, title, host, reason }]
  lastClosedUrls: [],
  lastHistoryPool: [],
  autoSleep: { enabled: false, idleMinutes: 30, whitelist: [] },
  snapshots: [], // [{ id, title, createdAt, tabs: [{ title, url, host }] }]
};

const HEAVY_SITE_RULES = [
  { re: /(feishu\.cn|larkoffice\.com|docs\.google|notion\.so|yuque\.com|shimo\.im)/i, label: "🔥 文档协作", estMb: 260, weight: 3 },
  { re: /(bilibili\.com|youtube\.com|douyin\.com|youku\.com|iqiyi\.com|v\.qq\.com|twitch\.tv)/i, label: "🔥 视频影音", estMb: 320, weight: 4 },
  { re: /(figma\.com|mastergo\.com|js\.design|canva\.|miro\.com|excalidraw)/i, label: "🔥 设计画布", estMb: 380, weight: 4 },
  { re: /(chatgpt\.com|claude\.ai|deepseek\.com|kimi\.|doubao\.com|aistudio\.google)/i, label: "🔥 AI 对话", estMb: 200, weight: 2 },
  { re: /(italent\.cn|haierxj\.com|console\.|grafana|kibana|bi\.|tableau)/i, label: "🔥 重型后台", estMb: 220, weight: 2 },
];

const COLOR_HEX = {
  blue: "#2563eb",
  green: "#10b981",
  yellow: "#f59e0b",
  red: "#ef4444",
  purple: "#7c3aed",
  cyan: "#06b6d4",
  orange: "#f97316",
  pink: "#ec4899",
  grey: "#64748b",
};

const PROTECTED_RE = /(feishu\.cn|dingtalk|mail\.|outlook|italent\.cn|docs\.google|notion\.so|yuque\.com|github\.com\/.*\/(pull|issues)\/new)/i;
const SEARCH_PAGE_RE = /(baidu\.com\/s|google\.com\/search|bing\.com\/search|sogou\.com\/web|so\.com\/s)/i;

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function stripUrlParams(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname}`.slice(0, 90);
  } catch {
    return "";
  }
}

function cleanTabTitle(tab, fallbackId = "") {
  const raw = String(tab?.title || "")
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD\u2800]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (raw) return raw;

  const url = String(tab?.url || "");
  if (/feishu\.cn|larkoffice\.com/i.test(url)) {
    const m = url.match(/\/(docx|docs|wiki|sheets|base|mindnotes|file|slides|drive)\/([A-Za-z0-9_-]+)/i);
    if (m) {
      const typeMap = {
        docx: "飞书文档",
        docs: "飞书文档",
        wiki: "飞书知识库",
        sheets: "飞书表格",
        base: "飞书多维表",
        mindnotes: "飞书思维笔记",
        file: "飞书文件",
        slides: "飞书幻灯片",
        drive: "飞书云空间",
      };
      const label = typeMap[m[1].toLowerCase()] || "飞书云文档";
      return `${label} (${m[2].slice(0, 10)})`;
    }
    return "飞书云文档（休眠/加载中）";
  }

  return stripUrlParams(url) || url || (fallbackId ? `标签 #${fallbackId}` : "未命名标签");
}

function fmtRelativeTime(ts) {
  if (!ts) return "";
  const diffMin = Math.max(1, Math.floor((Date.now() - ts) / 60000));
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH}小时前`;
  const diffD = Math.floor(diffH / 24);
  return `${diffD}天前`;
}

function extractJsonObject(text) {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

export function initBrowserMgrTool({ getLlmConfig }) {
  $("bmSubOrganizeBtn")?.addEventListener("click", () => switchBmSubView("organize"));
  $("bmSubMemoryBtn")?.addEventListener("click", () => switchBmSubView("memory"));

  $("bmRefreshTabsBtn")?.addEventListener("click", () => refreshOpenTabs());
  $("bmAiOrganizeBtn")?.addEventListener("click", () => runAiTabOrganize(getLlmConfig));
  $("bmApplyGroupsBtn")?.addEventListener("click", () => applyProposedGroups());
  $("bmCloseSelectedBtn")?.addEventListener("click", () => closeSelectedTabs());
  $("bmUndoCloseBtn")?.addEventListener("click", () => undoLastClosedTabs());

  $("bmMemRefreshBtn")?.addEventListener("click", () => refreshOpenTabs());
  $("bmSleepThreshold")?.addEventListener("change", () => renderMemoryPanel());
  $("bmSleepIdleBtn")?.addEventListener("click", () => sleepIdleTabs());
  $("bmAutoSleepChk")?.addEventListener("change", () => saveAutoSleepFromUI());
  $("bmAutoSleepMins")?.addEventListener("change", () => saveAutoSleepFromUI());
  $("bmAddCurWhitelistBtn")?.addEventListener("click", () => addCurrentTabToWhitelist());
  $("bmStashTabsBtn")?.addEventListener("click", () => stashBackgroundTabs());

  $("bmHistorySearchBtn")?.addEventListener("click", () => runAiHistorySearch(getLlmConfig));
  $("bmHistoryInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runAiHistorySearch(getLlmConfig);
    }
  });

  loadMemorySettingsAndSnapshots();
}

function switchBmSubView(view) {
  bmState.subView = view;
  $("bmSubOrganizeBtn")?.classList.toggle("active", view === "organize");
  $("bmSubMemoryBtn")?.classList.toggle("active", view === "memory");
  $("bmOrganizeView")?.classList.toggle("hidden", view !== "organize");
  $("bmMemoryView")?.classList.toggle("hidden", view !== "memory");
  if (view === "memory") {
    refreshOpenTabs();
  }
}

export async function refreshOpenTabs() {
  const statusEl = $("bmTabsStatus");
  if (!statusEl) return;
  statusEl.textContent = "正在扫描当前窗口打开的标签页...";
  try {
    const tabs = await bridgeListOpenTabs();
    bmState.tabs = Array.isArray(tabs) ? tabs : [];

    // 毫秒级本地预检：重复标签与搜索中间页
    const seenUrl = new Map();
    const localClosures = [];
    for (const t of bmState.tabs) {
      const cleanU = String(t.url || "").split("#")[0];
      if (seenUrl.has(cleanU) && !t.active) {
        localClosures.push({
          tabId: t.id,
          title: cleanTabTitle(t, t.id),
          host: getHost(t.url),
          reason: "重复打开的相同网页",
        });
      } else {
        seenUrl.set(cleanU, t.id);
        if (!t.active && SEARCH_PAGE_RE.test(t.url)) {
          localClosures.push({
            tabId: t.id,
            title: cleanTabTitle(t, t.id),
            host: getHost(t.url),
            reason: "搜索结果中间页",
          });
        }
      }
    }

    bmState.proposedClosures = localClosures;
    statusEl.innerHTML = `当前窗口共打开 <strong>${bmState.tabs.length}</strong> 个网页标签${
      localClosures.length > 0 ? `，发现 <strong style="color:#d97706;">${localClosures.length}</strong> 个可清理重复/中间页` : "，状态整洁"
    }。`;
    renderClosureList();
    renderMemoryPanel();
  } catch (err) {
    statusEl.innerHTML = `<span style="color:#dc2626;">⚠️ ${escHtml(err.message)}</span>`;
  }
}

async function runAiTabOrganize(getLlmConfig) {
  if (!bmState.tabs.length) {
    await refreshOpenTabs();
  }
  if (bmState.tabs.length < 2) {
    $("bmTabsStatus").textContent = "当前打开的标签页少于 2 个，无需分组整理。";
    return;
  }

  const btn = $("bmAiOrganizeBtn");
  const groupsWrap = $("bmGroupsWrap");
  btn.disabled = true;
  btn.textContent = "AI 分析中...";
  groupsWrap.classList.remove("hidden");
  groupsWrap.innerHTML = `<p style="color:#64748b;font-size:12px;">🤖 正在按工作场景为 ${bmState.tabs.length} 个标签页规划分组与瘦身建议...</p>`;
  trackEvent("bm_ai_organize", String(bmState.tabs.length));

  try {
    const tabLines = bmState.tabs.slice(0, 60).map((t) => ({
      id: t.id,
      title: cleanTabTitle(t, t.id).slice(0, 50),
      host: getHost(t.url),
      active: Boolean(t.active),
      protected: Boolean(t.active || PROTECTED_RE.test(t.url)),
    }));

    const messages = [
      {
        role: "system",
        content:
          "你是浏览器标签页整理专家『白泽』。请根据用户打开的标签列表，返回严格 JSON（不要加多余解释），格式如下：\n" +
          `{"groups":[{"title":"分组名(2-6字)","color":"blue|green|yellow|purple|cyan|orange|pink|grey","tabIds":[101,102]}],"closeSuggestions":[{"tabId":104,"reason":"简短关闭理由"}]}\n` +
          "规则：\n1. 分组数量控制在 2~5 组，每组至少 1 个标签，所有 tabId 只能来自输入；\n2. closeSuggestions 仅推荐明显冗余的页面（重复页、搜索结果页、临时资讯页），严禁推荐 protected=true 或 active=true 的标签！",
      },
      { role: "user", content: JSON.stringify(tabLines) },
    ];

    const raw = await streamChatCompletion(getLlmConfig(), messages, () => {});
    const parsed = extractJsonObject(raw);
    if (!parsed || !Array.isArray(parsed.groups)) {
      throw new Error("AI 返回格式异常，请重试");
    }

    const tabMap = new Map(bmState.tabs.map((t) => [Number(t.id), t]));
    bmState.proposedGroups = parsed.groups
      .map((g) => ({
        title: String(g.title || "未分类").slice(0, 14),
        color: COLOR_HEX[g.color] ? g.color : "blue",
        tabIds: Array.from(
          new Set((Array.isArray(g.tabIds) ? g.tabIds : []).map(Number).filter((id) => tabMap.has(id)))
        ),
      }))
      .filter((g) => g.tabIds.length > 0);

    // 合并 AI 建议关闭项（严格过滤受保护标签）
    const existingIds = new Set(bmState.proposedClosures.map((x) => x.tabId));
    for (const s of Array.isArray(parsed.closeSuggestions) ? parsed.closeSuggestions : []) {
      const id = Number(s.tabId);
      const t = tabMap.get(id);
      if (!t || t.active || PROTECTED_RE.test(t.url) || existingIds.has(id)) continue;
      existingIds.add(id);
      bmState.proposedClosures.push({
        tabId: id,
        title: cleanTabTitle(t, id),
        host: getHost(t.url),
        reason: String(s.reason || "建议清理").slice(0, 24),
      });
    }

    renderProposedGroups(tabMap);
    renderClosureList();
  } catch (err) {
    groupsWrap.innerHTML = `<p style="color:#dc2626;font-size:12px;">⚠️ 分析失败：${escHtml(err.message)}</p>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "✨ AI 智能分组与瘦身";
  }
}

function renderProposedGroups(tabMap) {
  const wrap = $("bmGroupsWrap");
  const applyBtn = $("bmApplyGroupsBtn");
  if (!bmState.proposedGroups.length) {
    wrap.classList.add("hidden");
    applyBtn.classList.add("hidden");
    return;
  }
  wrap.classList.remove("hidden");
  applyBtn.classList.remove("hidden");
  wrap.innerHTML = bmState.proposedGroups
    .map((g, gIdx) => {
      const dotColor = COLOR_HEX[g.color] || "#2563eb";
      const items = g.tabIds
        .map((id) => {
          const t = tabMap.get(Number(id));
          const displayTitle = cleanTabTitle(t, id);
          const host = getHost(t?.url || "");
          return `<div class="bm-tab-mini" data-tab-id="${id}" title="${escHtml(displayTitle)}${host ? " (" + escHtml(host) + ")" : ""}">• ${escHtml(displayTitle.slice(0, 42))}</div>`;
        })
        .join("");
      return `<div class="bm-group-card">
        <div class="bm-group-head" data-gidx="${gIdx}" style="cursor:pointer;" title="点击展开/收起">
          <span class="bm-color-dot" style="background:${dotColor};"></span>
          <strong>${escHtml(g.title)}</strong>
          <span class="badge" style="background:#f1f5f9;color:#475569;margin-left:auto;">${g.tabIds.length} 页 ▾</span>
        </div>
        <div class="bm-group-items" id="bmGroupItems_${gIdx}">${items}</div>
      </div>`;
    })
    .join("");

  wrap.querySelectorAll(".bm-group-head[data-gidx]").forEach((head) => {
    head.addEventListener("click", () => {
      const box = $(`bmGroupItems_${head.dataset.gidx}`);
      if (box) box.classList.toggle("hidden");
    });
  });

  wrap.querySelectorAll(".bm-tab-mini").forEach((el) => {
    el.addEventListener("click", () => {
      bridgeManageTabs({ op: "activate", tabId: Number(el.dataset.tabId) }).catch(() => {});
    });
  });
}

async function applyProposedGroups() {
  if (!bmState.proposedGroups.length) return;
  const btn = $("bmApplyGroupsBtn");
  btn.disabled = true;
  try {
    const res = await bridgeManageTabs({ op: "group", groups: bmState.proposedGroups });
    $("bmTabsStatus").innerHTML = `<span style="color:#059669;">✅ 已为 <strong>${res?.groupedCount || 0}</strong> 个标签页应用 Chrome 原生彩色分组！</span>`;
    trackEvent("bm_apply_groups", String(bmState.proposedGroups.length));
  } catch (err) {
    $("bmTabsStatus").innerHTML = `<span style="color:#dc2626;">⚠️ 分组失败：${escHtml(err.message)}</span>`;
  } finally {
    btn.disabled = false;
  }
}

function renderClosureList() {
  const card = $("bmClosureCard");
  const list = $("bmClosureList");
  if (!bmState.proposedClosures.length) {
    card.classList.add("hidden");
    return;
  }
  card.classList.remove("hidden");
  list.innerHTML = bmState.proposedClosures
    .map(
      (c) => `
    <label class="bm-close-item">
      <input type="checkbox" class="bm-close-chk" value="${c.tabId}" checked />
      <div style="min-width:0;flex:1;">
        <div class="approval-row-title">${escHtml(c.title)}</div>
        <div class="approval-row-sub">${escHtml(c.host)} · <span style="color:#b45309;">${escHtml(c.reason)}</span></div>
      </div>
    </label>`
    )
    .join("");
}

async function closeSelectedTabs() {
  const ids = Array.from(document.querySelectorAll(".bm-close-chk:checked")).map((el) => Number(el.value));
  if (!ids.length) return;
  try {
    const res = await bridgeManageTabs({ op: "close", tabIds: ids });
    bmState.lastClosedUrls = (res?.closedSnapshots || []).map((s) => s.url).filter(Boolean);
    $("bmUndoCloseBtn").classList.toggle("hidden", bmState.lastClosedUrls.length === 0);
    $("bmTabsStatus").innerHTML = `<span style="color:#059669;">✅ 已安全关闭 <strong>${res?.closedCount || ids.length}</strong> 个冗余标签页（可随时点下方撤销恢复）。</span>`;
    trackEvent("bm_close_tabs", String(ids.length));
    await refreshOpenTabs();
  } catch (err) {
    $("bmTabsStatus").innerHTML = `<span style="color:#dc2626;">⚠️ 关闭失败：${escHtml(err.message)}</span>`;
  }
}

async function undoLastClosedTabs() {
  if (!bmState.lastClosedUrls.length) return;
  try {
    const res = await bridgeManageTabs({ op: "restore", urls: bmState.lastClosedUrls });
    bmState.lastClosedUrls = [];
    $("bmUndoCloseBtn").classList.add("hidden");
    $("bmTabsStatus").innerHTML = `<span style="color:#2563eb;">↩️ 已恢复刚才关闭的 <strong>${res?.restored || 0}</strong> 个标签页。</span>`;
    await refreshOpenTabs();
  } catch {}
}

async function runAiHistorySearch(getLlmConfig) {
  const query = ($("bmHistoryInput")?.value || "").trim();
  const days = Number($("bmHistoryDays")?.value) || 14;
  const out = $("bmHistoryResult");
  const btn = $("bmHistorySearchBtn");
  out.classList.remove("hidden");

  if (!query) {
    out.innerHTML = `<div class="empty-hint" style="padding:10px;">请输入你想找的网页印象（如“上周看过的免费数据库教程”）。</div>`;
    return;
  }

  btn.disabled = true;
  btn.textContent = "检索中...";
  out.innerHTML = `<div class="empty-hint" style="padding:12px;">🔍 正在扫描近 ${days} 天历史标题并进行 AI 语义匹配...</div>`;
  trackEvent("bm_history_search", String(days));

  try {
    const rawItems = await bridgeSearchHistory(days, "", 350);
    // 去重并按域名+路径清洗，严格不传 query 参数给 AI
    const seen = new Set();
    const pool = [];
    for (const it of rawItems || []) {
      const cleanPath = stripUrlParams(it.url);
      const key = `${cleanPath}|${it.title}`;
      if (!it.title || seen.has(key)) continue;
      seen.add(key);
      pool.push({
        idx: pool.length,
        title: String(it.title).slice(0, 60),
        path: cleanPath,
        url: it.url,
        lastVisitTime: it.lastVisitTime,
      });
      if (pool.length >= 180) break;
    }

    if (!pool.length) {
      out.innerHTML = `<div class="empty-hint" style="padding:12px;">近 ${days} 天暂无可检索的历史记录。</div>`;
      return;
    }

    const compactList = pool.map((p) => `[${p.idx}] ${p.title} (${p.path})`).join("\n");
    const messages = [
      {
        role: "system",
        content:
          "你是浏览器历史记录语义检索引擎『白泽』。根据用户的模糊描述，从给定的历史页面列表中找出最相关的 Top 5 条目，严格返回 JSON：\n" +
          `{"matches":[{"idx":0,"reason":"一句话说明为什么匹配"}]}\n` +
          "如果没有明显相关项，返回 {\"matches\":[]}。",
      },
      {
        role: "user",
        content: `用户要找：「${query}」\n\n历史页面列表：\n${compactList.slice(0, 12000)}`,
      },
    ];

    const raw = await streamChatCompletion(getLlmConfig(), messages, () => {});
    const parsed = extractJsonObject(raw);
    const matches = (parsed?.matches || [])
      .map((m) => ({ item: pool[Number(m.idx)], reason: String(m.reason || "") }))
      .filter((m) => Boolean(m.item))
      .slice(0, 6);

    if (!matches.length) {
      out.innerHTML = `<div class="empty-hint" style="padding:12px;">未在近 ${days} 天记录中找到明显匹配的网页，可尝试扩大到近 30 天或换个关键词。</div>`;
      return;
    }

    out.innerHTML = matches
      .map(
        (m) => `
      <div class="approval-row bm-history-hit" data-url="${escHtml(m.item.url)}" style="cursor:pointer;">
        <div class="approval-row-main">
          <div class="approval-row-title">🔗 ${escHtml(m.item.title)}</div>
          <div class="approval-row-sub">${escHtml(m.reason)} · ${fmtRelativeTime(m.item.lastVisitTime)}</div>
        </div>
        <span class="badge" style="background:#eff6ff;color:#2563eb;">打开 →</span>
      </div>`
      )
      .join("");

    out.querySelectorAll(".bm-history-hit").forEach((el) => {
      el.addEventListener("click", () => {
        bridgeOpenTab(el.dataset.url, true).catch(() => {});
      });
    });
  } catch (err) {
    out.innerHTML = `<div class="empty-hint" style="color:#dc2626;padding:12px;">⚠️ 检索失败：${escHtml(err.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "🔍 语义查找";
  }
}

export function getBrowserMgrAiContext() {
  if (!bmState.tabs.length) {
    return "当前用户处于『浏览器管家』模式，尚未扫描标签页。可引导用户点击「🗂️ 标签整理」扫描当前窗口的标签页。";
  }
  const activeCount = bmState.tabs.filter((t) => !t.discarded).length;
  const discCount = bmState.tabs.filter((t) => t.discarded).length;
  const list = bmState.tabs
    .slice(0, 50)
    .map(
      (t, i) =>
        `${i + 1}. ${cleanTabTitle(t, t.id)} (${getHost(t.url)})${t.active ? " [当前页]" : ""}${t.discarded ? " [已休眠]" : ""}`
    )
    .join("\n");
  return `当前用户浏览器窗口共打开 ${bmState.tabs.length} 个标签页（活跃占内存 ${activeCount} 页，已休眠 ${discCount} 页）：\n${list}`;
}

/* ==================== 🧊 Chrome 内存减负（1+2+3+4） ==================== */

function classifyHeavySite(url) {
  const u = String(url || "");
  for (const rule of HEAVY_SITE_RULES) {
    if (rule.re.test(u)) return rule;
  }
  return { label: "", estMb: 120, weight: 1 };
}

function isHostWhitelisted(host) {
  const h = String(host || "").toLowerCase();
  if (!h) return false;
  return (bmState.autoSleep.whitelist || []).some((w) => h === w || h.endsWith("." + w));
}

function getIdleMinutes(tab) {
  if (!tab?.lastAccessed) return 0;
  return Math.max(0, Math.floor((Date.now() - Number(tab.lastAccessed)) / 60000));
}

function fmtIdleText(mins) {
  if (mins <= 1) return "刚刚访问";
  if (mins < 60) return `闲置 ${mins} 分`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `闲置 ${h}小时${rem}分` : `闲置 ${h}小时`;
}

async function loadMemorySettingsAndSnapshots() {
  try {
    const cfg = await bridgeManageTabs({ op: "get_auto_sleep" });
    if (cfg && typeof cfg === "object") {
      bmState.autoSleep = {
        enabled: Boolean(cfg.enabled),
        idleMinutes: Number(cfg.idleMinutes) || 30,
        whitelist: Array.isArray(cfg.whitelist) ? cfg.whitelist : [],
      };
    }
  } catch {}
  try {
    const saved = await bridgeStorageGet(STORAGE_KEY_SNAPSHOTS);
    bmState.snapshots = Array.isArray(saved) ? saved : [];
  } catch {
    bmState.snapshots = [];
  }
  syncAutoSleepUI();
  renderWhitelistPills();
  renderSnapshotsList();
}

function syncAutoSleepUI() {
  const chk = $("bmAutoSleepChk");
  const sel = $("bmAutoSleepMins");
  if (chk) chk.checked = Boolean(bmState.autoSleep.enabled);
  if (sel) sel.value = String(bmState.autoSleep.idleMinutes || 30);
}

async function saveAutoSleepFromUI() {
  const enabled = Boolean($("bmAutoSleepChk")?.checked);
  const idleMinutes = Number($("bmAutoSleepMins")?.value) || 30;
  bmState.autoSleep.enabled = enabled;
  bmState.autoSleep.idleMinutes = idleMinutes;
  const tip = $("bmMemStatusTip");
  try {
    await bridgeManageTabs({
      op: "set_auto_sleep",
      enabled,
      idleMinutes,
      whitelist: bmState.autoSleep.whitelist,
    });
    if (tip) {
      tip.innerHTML = enabled
        ? `<span style="color:#059669;">✅ 已开启自动休眠守护：后台超过 ${idleMinutes} 分钟未访问的标签将自动休眠释放内存（即使关闭侧边栏也持续生效）。</span>`
        : `已关闭自动休眠守护，仍可随时手动一键休眠。`;
    }
    trackEvent("bm_auto_sleep", enabled ? String(idleMinutes) : "off");
  } catch (err) {
    if (tip) {
      tip.innerHTML = `<span style="color:#d97706;">⚠️ 自动休眠守护需升级到插件壳 v1.4.8（${escHtml(err.message)}）</span>`;
    }
  }
}

function renderWhitelistPills() {
  const wrap = $("bmWhitelistPills");
  if (!wrap) return;
  const list = bmState.autoSleep.whitelist || [];
  if (list.length === 0) {
    wrap.innerHTML = `<span style="font-size:11px;color:#94a3b8;">暂无白名单域名（正在播放声音和固定的标签会自动跳过）</span>`;
    return;
  }
  wrap.innerHTML = list
    .map(
      (dom) =>
        `<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;background:#f1f5f9;border:1px solid #e2e8f0;font-size:11px;color:#334155;">${escHtml(
          dom
        )}<button type="button" class="bm-wl-del" data-dom="${escHtml(
          dom
        )}" style="border:none;background:transparent;color:#94a3b8;cursor:pointer;padding:0 2px;font-size:11px;">✕</button></span>`
    )
    .join("");

  wrap.querySelectorAll(".bm-wl-del").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const dom = btn.dataset.dom;
      bmState.autoSleep.whitelist = bmState.autoSleep.whitelist.filter((x) => x !== dom);
      renderWhitelistPills();
      renderMemoryPanel();
      await bridgeManageTabs({ op: "set_auto_sleep", ...bmState.autoSleep }).catch(() => {});
    });
  });
}

async function addCurrentTabToWhitelist() {
  const activeTab = bmState.tabs.find((t) => t.active);
  const host = getHost(activeTab?.url || "").toLowerCase();
  const tip = $("bmMemStatusTip");
  if (!host) {
    if (tip) tip.textContent = "请先切到一个普通网页标签页，再点击「+ 加白当前域」。";
    return;
  }
  if (!bmState.autoSleep.whitelist.includes(host)) {
    bmState.autoSleep.whitelist.push(host);
    renderWhitelistPills();
    renderMemoryPanel();
    await bridgeManageTabs({ op: "set_auto_sleep", ...bmState.autoSleep }).catch(() => {});
  }
  if (tip) tip.innerHTML = `<span style="color:#059669;">🛡️ 已将 <strong>${escHtml(host)}</strong> 加入休眠白名单。</span>`;
}

function getSleepableTabs(thresholdMins) {
  return bmState.tabs.filter((t) => {
    if (t.active || t.discarded || t.audible || t.pinned) return false;
    if (isHostWhitelisted(getHost(t.url))) return false;
    if (thresholdMins <= 0) return true;
    // 若旧壳未返回 lastAccessed，仅在「全部后台(0)」下匹配；新壳精准按闲置分钟数筛选
    if (!t.lastAccessed) return false;
    return getIdleMinutes(t) >= thresholdMins;
  });
}

function renderMemoryPanel() {
  const activeEl = $("bmMemActiveCount");
  const discEl = $("bmMemDiscardedCount");
  const saveEl = $("bmMemEstSave");
  const heavyWrap = $("bmHeavyTabsList");
  const heavyBadge = $("bmHeavyCountBadge");
  if (!activeEl || !heavyWrap) return;

  const activeTabs = bmState.tabs.filter((t) => !t.discarded);
  const discardedTabs = bmState.tabs.filter((t) => t.discarded);
  const thresholdMins = Number($("bmSleepThreshold")?.value) || 0;
  const candidates = getSleepableTabs(thresholdMins);
  const estMb = candidates.reduce((sum, t) => sum + classifyHeavySite(t.url).estMb, 0);

  activeEl.textContent = `${activeTabs.length} 页`;
  if (discEl) discEl.textContent = `${discardedTabs.length} 页`;
  if (saveEl) saveEl.textContent = estMb >= 1024 ? `${(estMb / 1024).toFixed(1)} GB` : `${estMb} MB`;

  // 后台活跃耗内存排行
  const bgActive = activeTabs
    .filter((t) => !t.active)
    .map((t) => {
      const heavy = classifyHeavySite(t.url);
      const idleMin = getIdleMinutes(t);
      const score = heavy.weight * 30 + idleMin;
      return { tab: t, heavy, idleMin, score, host: getHost(t.url) };
    })
    .sort((a, b) => b.score - a.score);

  if (heavyBadge) heavyBadge.textContent = `${bgActive.length} 页`;

  if (bgActive.length === 0) {
    heavyWrap.innerHTML = `<div class="empty-hint" style="padding:10px;">太棒了！当前没有占内存的后台活跃标签页。</div>`;
    return;
  }

  heavyWrap.innerHTML = bgActive
    .slice(0, 15)
    .map(({ tab, heavy, idleMin, host }) => {
      const title = cleanTabTitle(tab, tab.id);
      const wl = isHostWhitelisted(host);
      const tags = [
        heavy.label ? `<span style="color:#dc2626;font-weight:600;">${heavy.label}</span>` : "",
        tab.lastAccessed ? `<span>${fmtIdleText(idleMin)}</span>` : "",
        tab.audible ? `<span style="color:#2563eb;">🔊 播音中</span>` : "",
        tab.pinned ? `<span>📌 固定</span>` : "",
        wl ? `<span style="color:#059669;">🛡️ 白名单</span>` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const canSleep = !tab.audible && !tab.pinned && !wl;
      return `<div style="display:flex;align-items:center;gap:6px;padding:7px 8px;border:1px solid #e2e8f0;border-radius:9px;background:#fff;">
        <div style="flex:1;min-width:0;cursor:pointer;" class="bm-mem-goto" data-tab-id="${tab.id}">
          <div style="font-size:12px;font-weight:600;color:#0f172a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escHtml(title)}">${escHtml(title)}</div>
          <div style="font-size:10.5px;color:#64748b;margin-top:2px;">${tags || escHtml(host)}</div>
        </div>
        ${
          canSleep
            ? `<button type="button" class="btn btn-secondary btn-sm bm-mem-sleep-one" data-tab-id="${tab.id}" style="padding:3px 7px;font-size:11px;flex:none;">🧊 休眠</button>`
            : ""
        }
        <button type="button" class="icon-close bm-mem-close-one" data-tab-id="${tab.id}" title="关闭标签" style="font-size:11px;">✕</button>
      </div>`;
    })
    .join("");

  heavyWrap.querySelectorAll(".bm-mem-goto").forEach((el) => {
    el.addEventListener("click", () => {
      bridgeManageTabs({ op: "activate", tabId: Number(el.dataset.tabId) }).catch(() => {});
    });
  });

  heavyWrap.querySelectorAll(".bm-mem-sleep-one").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.tabId);
      try {
        await bridgeManageTabs({ op: "discard", tabIds: [id] });
        await refreshOpenTabs();
      } catch (err) {
        $("bmMemStatusTip").innerHTML = `<span style="color:#d97706;">⚠️ 单页休眠需升级到插件壳 v1.4.8（${escHtml(err.message)}）</span>`;
      }
    });
  });

  heavyWrap.querySelectorAll(".bm-mem-close-one").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.tabId);
      await bridgeManageTabs({ op: "close", tabIds: [id] }).catch(() => {});
      await refreshOpenTabs();
    });
  });
}

async function sleepIdleTabs() {
  const thresholdMins = Number($("bmSleepThreshold")?.value) || 0;
  const targets = getSleepableTabs(thresholdMins);
  const tip = $("bmMemStatusTip");
  if (targets.length === 0) {
    if (tip) {
      tip.innerHTML = `<span style="color:#059669;">当前没有满足条件的可休眠后台标签页（可切换为「全部后台」尝试）。</span>`;
    }
    return;
  }
  const btn = $("bmSleepIdleBtn");
  if (btn) btn.disabled = true;
  try {
    const estMb = targets.reduce((sum, t) => sum + classifyHeavySite(t.url).estMb, 0);
    const res = await bridgeManageTabs({ op: "discard", tabIds: targets.map((t) => t.id) });
    const cnt = res?.discardedCount ?? targets.length;
    const estStr = estMb >= 1024 ? `${(estMb / 1024).toFixed(1)} GB` : `${estMb} MB`;
    if (tip) {
      tip.innerHTML = `<span style="color:#059669;">✅ 已休眠 <strong>${cnt}</strong> 个闲置后台标签（约释放 ${estStr} 内存），标签仍保留在原位，点击即秒恢复！</span>`;
    }
    trackEvent("bm_sleep_idle", String(cnt));
    await refreshOpenTabs();
  } catch (err) {
    if (tip) {
      tip.innerHTML = `<span style="color:#d97706;">⚠️ 休眠功能需升级到插件壳 v1.4.8（${escHtml(err.message)}）</span>`;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function stashBackgroundTabs() {
  const targets = bmState.tabs.filter(
    (t) => !t.active && !t.pinned && !t.audible && !isHostWhitelisted(getHost(t.url))
  );
  const tip = $("bmMemStatusTip");
  if (targets.length === 0) {
    if (tip) tip.textContent = "当前没有可收纳的后台标签页（固定页、播音页和白名单会自动保留）。";
    return;
  }
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const snap = {
    id: `snap_${Date.now()}`,
    title: `${pad(now.getMonth() + 1)}/${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())} 工作区`,
    createdAt: Date.now(),
    tabs: targets.map((t) => ({
      title: cleanTabTitle(t, t.id),
      url: t.url,
      host: getHost(t.url),
    })),
  };
  try {
    await bridgeManageTabs({ op: "close", tabIds: targets.map((t) => t.id) });
    bmState.snapshots.unshift(snap);
    if (bmState.snapshots.length > 20) bmState.snapshots = bmState.snapshots.slice(0, 20);
    await bridgeStorageSet(STORAGE_KEY_SNAPSHOTS, bmState.snapshots).catch(() => {});
    renderSnapshotsList();
    if (tip) {
      tip.innerHTML = `<span style="color:#059669;">📦 已收纳 <strong>${targets.length}</strong> 个后台标签到下方工作区并释放全部内存，随时可一键恢复！</span>`;
    }
    trackEvent("bm_stash_tabs", String(targets.length));
    await refreshOpenTabs();
  } catch (err) {
    if (tip) tip.innerHTML = `<span style="color:#dc2626;">⚠️ 收纳失败：${escHtml(err.message)}</span>`;
  }
}

function renderSnapshotsList() {
  const wrap = $("bmSnapshotsList");
  if (!wrap) return;
  const list = bmState.snapshots || [];
  if (list.length === 0) {
    wrap.innerHTML = `<div class="empty-hint" style="padding:10px;">点击右上角「📦 收纳后台标签」，把暂时不看的网页打包存到这里，彻底 0 内存占用。</div>`;
    return;
  }

  wrap.innerHTML = list
    .map(
      (snap) => `
      <div style="border:1px solid #e2e8f0;border-radius:10px;padding:8px 9px;background:#f8fafc;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
          <div style="min-width:0;flex:1;">
            <div style="font-size:12px;font-weight:700;color:#0f172a;">${escHtml(snap.title)}</div>
            <div style="font-size:10.5px;color:#64748b;">共 ${snap.tabs.length} 个网页</div>
          </div>
          <div style="display:flex;gap:4px;flex:none;">
            <button type="button" class="btn btn-primary btn-sm bm-snap-restore" data-id="${escHtml(snap.id)}" style="padding:3px 7px;font-size:11px;">↩️ 恢复</button>
            <button type="button" class="btn btn-secondary btn-sm bm-snap-toggle" data-id="${escHtml(snap.id)}" style="padding:3px 7px;font-size:11px;">明细 ▾</button>
            <button type="button" class="icon-close bm-snap-del" data-id="${escHtml(snap.id)}" title="删除快照" style="font-size:11px;">✕</button>
          </div>
        </div>
        <div class="hidden" id="bmSnapItems_${escHtml(snap.id)}" style="margin-top:6px;padding-top:6px;border-top:1px solid #e2e8f0;display:flex;flex-direction:column;gap:4px;">
          ${snap.tabs
            .map(
              (t) =>
                `<div class="bm-tab-mini bm-snap-open-one" data-url="${escHtml(t.url)}" style="padding-left:4px;" title="${escHtml(
                  t.title
                )}">🔗 ${escHtml(t.title.slice(0, 38))}</div>`
            )
            .join("")}
        </div>
      </div>`
    )
    .join("");

  wrap.querySelectorAll(".bm-snap-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const box = $(`bmSnapItems_${btn.dataset.id}`);
      if (box) box.classList.toggle("hidden");
    });
  });

  wrap.querySelectorAll(".bm-snap-open-one").forEach((el) => {
    el.addEventListener("click", () => {
      bridgeOpenTab(el.dataset.url, true).catch(() => {});
    });
  });

  wrap.querySelectorAll(".bm-snap-restore").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const snap = list.find((x) => x.id === btn.dataset.id);
      if (!snap) return;
      await bridgeManageTabs({ op: "restore", urls: snap.tabs.map((t) => t.url) }).catch(() => {});
      await refreshOpenTabs();
    });
  });

  wrap.querySelectorAll(".bm-snap-del").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      bmState.snapshots = bmState.snapshots.filter((x) => x.id !== id);
      await bridgeStorageSet(STORAGE_KEY_SNAPSHOTS, bmState.snapshots).catch(() => {});
      renderSnapshotsList();
    });
  });
}
