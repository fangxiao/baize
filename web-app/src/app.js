import {
  IS_IN_IFRAME,
  detectShell,
  onBeisenAuthChanged,
  onContextAction,
  compareSemver,
  bridgeGetActiveTab,
  bridgeCaptureVisibleTab,
  bridgeCopyText,
} from "./services/bridge-client.js";
import {
  BeisenAuthError,
  BEISEN_FILLCHECK_URL,
  BEISEN_TODO_CENTER_URL,
  getCurrentStaffIdentity,
  fetchMonthAttendance,
  fetchFillCheckRecords,
  fetchVacationBalances,
  fetchVacationRecords,
  fetchBeisenPendingTodos,
  buildTargetPlanBaseline,
} from "./services/beisen.js";
import {
  LLM_PRESETS,
  ALLOW_CUSTOM_LLM_CONFIG,
  storageGet,
  storageSet,
  fetchBuiltInAiStatus,
  getBuiltInAiStatus,
  loadLlmConfig,
  saveLlmConfig,
  isCustomLlmConfigured,
  isLlmConfigured,
  getActiveModelLabel,
  testLlmConnection,
  streamChatCompletion,
  submitAiFeedback,
  synthesizeSpeech,
  transcribeVoice,
} from "./services/llm.js";
import {
  TOOL_REGISTRY,
  loadUnlockedTools,
  isToolUnlocked,
  unlockToolLocally,
  verifyUnlockCode,
} from "./services/unlock.js";
import {
  initAnalytics,
  setAnalyticsAppVersion,
  loadExternalAnalyticsSdk,
  trackEvent,
} from "./services/analytics.js";
import {
  initWebTableTool,
  getWebTableAiContext,
} from "./table-ui.js";
import {
  initBrowserMgrTool,
  refreshOpenTabs,
  getBrowserMgrAiContext,
} from "./browser-ui.js";
import {
  initStepRecorderTool,
  getRecorderAiContext,
} from "./recorder-ui.js";
import {
  initVacationTab,
  renderVacationView,
  buildVacationAiContext,
} from "./vacation-ui.js";
import { initKbClipper } from "./kb-clipper.js";
import {
  initHaifuTool,
  onHaifuTabActivated,
  getHaifuAiContext,
} from "./haifu-ui.js";

const STORAGE_KEY_PREFS = "beisen_helper_user_prefs";
const STORAGE_KEY_CHAT_SESSIONS = "baize_ai_chat_sessions_v1";
const STORAGE_KEY_ATTENDANCE_SNAPSHOT = "baize_attendance_snapshot_v1";
const MAX_CHAT_SESSIONS = 30;

const state = {
  activeToolId: "attendance",
  activeTab: "attendance",
  identity: null,
  currentData: null,
  fillChecks: [],
  vacationBalances: null,
  vacations: [],
  pendingTodos: { total: 0, items: [] },
  todosExpanded: false,
  lastTodosSyncAt: 0,
  yearlyCache: null,
  yearlyCacheByYear: {},
  selectedYearlyYear: null,
  llmConfig: null,
  targetAvg: 11.0,
  hideRestEmpty: true,
  detailsExpanded: false,
  approvalsExpanded: false,
  rulesExpanded: false,
  chatHistory: [],
  chatSessions: [],
  activeChatId: null,
  chatContextMode: "auto", // "auto" | "page" | "tool" | "none"
  chatBusy: false,
  authPollTimer: null,
  aiPlanDebounce: null,
  aiPlanAbortSeq: 0,
  mockLoggedOut: false,
  attendanceLoading: false,
  attendanceSyncedOnce: false,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatInlineMd(line) {
  return escapeHtml(line)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

function parseMdTableRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function isMdTableSep(line) {
  const cells = parseMdTableRow(line);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function isMdTableLine(line) {
  return /^\|.+\|$/.test(line.trim()) || (line.includes("|") && line.split("|").length >= 3);
}

/**
 * 轻量安全的 Markdown 渲染器（支持表格、代码块、标题、引用、列表、粗体与行内代码）
 */
function isPreviewableHtmlCode(codeText, lang) {
  const l = String(lang || "").toLowerCase();
  const s = String(codeText || "").trim();
  if (s.length < 40) return false;
  if (l === "html" || l === "htm") return true;
  return /^(<!doctype\s+html|<html[\s>]|<section[\s>]|<article[\s>]|<div\s+style=)/i.test(s);
}

function renderCodeBlockHtml(codeText, lang) {
  const isHtml = isPreviewableHtmlCode(codeText, lang);
  const label = lang ? lang.toUpperCase() : isHtml ? "HTML" : "CODE";
  const htmlBtns = isHtml
    ? `<button type="button" class="md-code-btn primary" data-code-action="preview">👁️ 新标签页预览</button>
       <button type="button" class="md-code-btn" data-code-action="download">📥 下载 .html</button>`
    : "";
  return `<div class="md-code-box">
    <div class="md-code-bar">
      <span class="md-code-lang">${escapeHtml(label)}</span>
      <div class="md-code-actions">
        ${htmlBtns}
        <button type="button" class="md-code-btn" data-code-action="copy">📋 复制</button>
      </div>
    </div>
    <pre class="md-code-pre"><code>${escapeHtml(codeText)}</code></pre>
  </div>`;
}

function renderMarkdown(rawText) {
  const lines = String(rawText || "").split(/\r?\n/);
  const html = [];
  let inUl = false;
  let inOl = false;
  let inCode = false;
  let codeLang = "";
  let codeLines = [];

  const closeLists = () => {
    if (inUl) {
      html.push("</ul>");
      inUl = false;
    }
    if (inOl) {
      html.push("</ol>");
      inOl = false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();

    // 代码块 ```
    if (line.startsWith("```")) {
      closeLists();
      if (!inCode) {
        inCode = true;
        codeLang = line.slice(3).trim().split(/\s+/)[0] || "";
        codeLines = [];
      } else {
        html.push(renderCodeBlockHtml(codeLines.join("\n"), codeLang));
        inCode = false;
        codeLang = "";
        codeLines = [];
      }
      continue;
    }
    if (inCode) {
      codeLines.push(raw);
      continue;
    }

    if (!line) {
      closeLists();
      continue;
    }

    // Markdown 表格检测（兼容行间偶发空行）
    if (isMdTableLine(line)) {
      let nextIdx = i + 1;
      while (nextIdx < lines.length && !lines[nextIdx].trim()) nextIdx++;
      if (nextIdx < lines.length && isMdTableSep(lines[nextIdx].trim())) {
        closeLists();
        const headers = parseMdTableRow(line);
        const bodyRows = [];
        let j = nextIdx + 1;
        while (j < lines.length) {
          const cur = lines[j].trim();
          if (!cur) {
            // 如果空行后面紧跟表格行，继续吸收进同一张表
            let peek = j + 1;
            while (peek < lines.length && !lines[peek].trim()) peek++;
            if (peek < lines.length && isMdTableLine(lines[peek].trim()) && !isMdTableSep(lines[peek].trim())) {
              j = peek;
              continue;
            }
            break;
          }
          if (!isMdTableLine(cur)) break;
          bodyRows.push(parseMdTableRow(cur));
          j++;
        }
        const thHtml = headers.map((h) => `<th>${formatInlineMd(h)}</th>`).join("");
        const tbHtml = bodyRows
          .map(
            (r) =>
              `<tr>${headers.map((_, ci) => `<td>${formatInlineMd(r[ci] ?? "")}</td>`).join("")}</tr>`
          )
          .join("");
        html.push(
          `<div style="overflow-x:auto;margin:6px 0;"><table class="mini-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbHtml}</tbody></table></div>`
        );
        i = j - 1;
        continue;
      }
    }

    if (/^[-*_]{3,}$/.test(line)) {
      closeLists();
      html.push(`<hr style="border:none;border-top:1px solid #e2e8f0;margin:8px 0;"/>`);
      continue;
    }
    if (/^>\s?/.test(line)) {
      closeLists();
      html.push(
        `<blockquote style="border-left:3px solid #93c5fd;padding:2px 0 2px 8px;margin:4px 0;color:#475569;">${formatInlineMd(line.replace(/^>\s?/, ""))}</blockquote>`
      );
      continue;
    }
    if (/^#{1,4}\s+/.test(line)) {
      closeLists();
      html.push(`<div class="md-heading">${formatInlineMd(line.replace(/^#{1,4}\s+/, ""))}</div>`);
      continue;
    }
    if (/^[-*•]\s+/.test(line)) {
      if (inOl) {
        html.push("</ol>");
        inOl = false;
      }
      if (!inUl) {
        html.push("<ul>");
        inUl = true;
      }
      html.push(`<li>${formatInlineMd(line.replace(/^[-*•]\s+/, ""))}</li>`);
      continue;
    }
    if (/^\d+[.)、]\s+/.test(line)) {
      if (inUl) {
        html.push("</ul>");
        inUl = false;
      }
      if (!inOl) {
        html.push("<ol>");
        inOl = true;
      }
      html.push(`<li>${formatInlineMd(line.replace(/^\d+[.)、]\s+/, ""))}</li>`);
      continue;
    }
    closeLists();
    html.push(`<p>${formatInlineMd(line)}</p>`);
  }
  if (inCode && codeLines.length) {
    html.push(renderCodeBlockHtml(codeLines.join("\n"), codeLang));
  }
  closeLists();
  return html.join("");
}

async function loadPrefs() {
  const prefs = (await storageGet(STORAGE_KEY_PREFS)) || {};
  if (typeof prefs.targetAvg === "number") state.targetAvg = prefs.targetAvg;
  if (typeof prefs.hideRestEmptyV2 === "boolean") state.hideRestEmpty = prefs.hideRestEmptyV2;
  if (typeof prefs.activeToolId === "string" && TOOL_REGISTRY.some((t) => t.id === prefs.activeToolId)) {
    state.activeToolId = prefs.activeToolId;
  }
  const validTabs = ["attendance", "yearly", "vacation", "haifu_team", "table_extract", "table_diff", "bm_tabs", "bm_history", "rec_steps", "rec_export", "assistant", "toolbox"];
  if (typeof prefs.lastActiveTab === "string" && validTabs.includes(prefs.lastActiveTab)) {
    state.activeTab = prefs.lastActiveTab;
  } else {
    state.activeTab = getActiveTool().defaultTab;
  }
  $("targetInput").value = state.targetAvg.toFixed(2);
  $("hideRestEmptyToggle").checked = state.hideRestEmpty;
}

async function savePrefs() {
  await storageSet(STORAGE_KEY_PREFS, {
    targetAvg: state.targetAvg,
    hideRestEmptyV2: state.hideRestEmpty,
    activeToolId: state.activeToolId,
    lastActiveTab: state.activeTab,
  });
}

function updateAiPill() {
  const builtIn = getBuiltInAiStatus();
  const ok = isLlmConfigured(state.llmConfig);
  const btn = $("openSettingsBtn");
  const topbar = $("topbarWrap");
  const hideConfigEntry = !ALLOW_CUSTOM_LLM_CONFIG && builtIn.configured;
  if (btn) btn.classList.toggle("hidden", hideConfigEntry);
  if (topbar) topbar.classList.toggle("hidden", hideConfigEntry);
  if ($("aiStatusDot")) $("aiStatusDot").className = `dot ${ok ? "ok" : ""}`;
  if ($("aiStatusText")) $("aiStatusText").textContent = getActiveModelLabel(state.llmConfig);

  const tag = $("planEngineTag");
  if (tag) {
    tag.className = `engine-tag ${ok ? "ai" : ""}`;
    tag.textContent = ok ? "✨ AI 智能定制" : "智能速算";
  }
}

function initMonthPicker() {
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  $("monthInput").value = ym;
}

function updateCollapseUI() {
  const count = state.currentData?.records?.length || 0;
  $("detailsTitleText").textContent = `📋 查看每日打卡明细 (${count} 天)`;
  $("detailsBodyWrap").classList.toggle("hidden", !state.detailsExpanded);
  $("detailsArrow").textContent = state.detailsExpanded ? "收起 ▴" : "展开 ▾";

  if ($("approvalsBodyWrap")) {
    $("approvalsBodyWrap").classList.toggle("hidden", !state.approvalsExpanded);
    $("approvalsArrow").textContent = state.approvalsExpanded ? "收起 ▴" : "展开 ▾";
  }

  $("rulesBodyWrap").classList.toggle("hidden", !state.rulesExpanded);
  $("rulesArrow").textContent = state.rulesExpanded ? "收起 ▴" : "展开 ▾";
}

function getFillChecksForDate(dateStr, oid = "") {
  return (state.fillChecks || []).filter(
    (fc) => (oid && fc.oidStat === oid) || (dateStr && fc.date === dateStr)
  );
}

function renderPendingTodosBanner() {
  const box = $("beisenTodoBanner");
  if (!box) return;
  const total = Number(state.pendingTodos?.total || 0);
  const items = Array.isArray(state.pendingTodos?.items) ? state.pendingTodos.items : [];

  if (total <= 0 || items.length === 0) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }

  const showLimit = state.todosExpanded ? items.length : 3;
  const visible = items.slice(0, showLimit);

  const rowsHtml = visible
    .map((it) => {
      const meta = [it.senderName, it.dateText].filter(Boolean).join(" · ");
      const btnText = it.subTitle && it.subTitle.includes("审批") ? "去审批 →" : `${it.linkName || "去处理"} →`;
      return `
        <div class="bs-todo-item">
          <div class="bs-todo-info">
            <div class="bs-todo-title">
              <span class="bs-todo-app">${escapeHtml(it.appName)}</span>
              <span>${escapeHtml(it.displayTitle)}</span>
            </div>
            ${meta ? `<div class="bs-todo-meta">${escapeHtml(meta)}</div>` : ""}
          </div>
          <a href="${escapeHtml(it.linkUrl)}" target="_blank" rel="noopener" class="bs-todo-go" data-todo-id="${escapeHtml(it.todoId)}">${escapeHtml(btnText)}</a>
        </div>
      `;
    })
    .join("");

  const moreHtml =
    items.length > 3
      ? `<button type="button" class="bs-todo-more" id="bsTodoToggleMoreBtn">${state.todosExpanded ? "收起 ▲" : `展开全部 ${items.length} 条 ▼`}</button>`
      : "";

  box.innerHTML = `
    <div class="bs-todo-head">
      <div class="bs-todo-head-left">
        <span class="bs-todo-bell">🔔</span>
        <strong>待你审批 / 处理</strong>
        <span class="bs-todo-count">${total}</span>
      </div>
      <a href="${escapeHtml(BEISEN_TODO_CENTER_URL)}" target="_blank" rel="noopener" class="bs-todo-all-link">全部待办 ↗</a>
    </div>
    <div class="bs-todo-list">${rowsHtml}</div>
    ${moreHtml}
  `;
  box.classList.remove("hidden");

  $("bsTodoToggleMoreBtn")?.addEventListener("click", () => {
    state.todosExpanded = !state.todosExpanded;
    renderPendingTodosBanner();
  });
  box.querySelectorAll(".bs-todo-go").forEach((a) => {
    a.addEventListener("click", () => {
      trackEvent("beisen_todo_open", a.dataset.todoId || "item");
    });
  });
}

function renderApprovalsSection() {
  const listEl = $("approvalsList");
  const badgeEl = $("pendingApprovalBadge");
  if (!listEl) return;

  const merged = [...(state.fillChecks || []), ...(state.vacations || [])]
    .sort((a, b) => String(b.sortTime || "").localeCompare(String(a.sortTime || "")))
    .slice(0, 10);

  const pendingCount = merged.filter((x) => x.isPending).length;
  if (badgeEl) {
    if (pendingCount > 0) {
      badgeEl.textContent = `${pendingCount} 条审批中`;
      badgeEl.classList.remove("hidden");
    } else {
      badgeEl.classList.add("hidden");
    }
  }

  if (merged.length === 0) {
    listEl.innerHTML = `<div class="empty-hint" style="padding:12px;">暂无补签或休假审批记录</div>`;
    return;
  }

  listEl.innerHTML = merged
    .map((item) => {
      const stCls = item.isPending ? "badge-warn" : item.isApproved ? "badge-ok" : "badge-danger";
      if (item.kind === "fillcheck") {
        return `<div class="approval-row">
          <div class="approval-row-main">
            <div class="approval-row-title">🔧 补签 · ${escapeHtml(item.reason)}</div>
            <div class="approval-row-sub">补签时间：${escapeHtml(item.point || item.date)}</div>
          </div>
          <span class="badge ${stCls}">${escapeHtml(item.status)}</span>
        </div>`;
      }
      return `<div class="approval-row">
        <div class="approval-row-main">
          <div class="approval-row-title">🏖️ ${escapeHtml(item.typeName)}${item.duration ? ` (${escapeHtml(item.duration)})` : ""}</div>
          <div class="approval-row-sub">${escapeHtml(item.startTime)} ~ ${escapeHtml(item.stopTime)}</div>
        </div>
        <span class="badge ${stCls}">${escapeHtml(item.status)}</span>
      </div>`;
    })
    .join("");
}

function renderAttendanceView(triggerPlan = true) {
  const data = state.currentData;
  if (!data) return;
  const { stats, records, isCurrentMonth } = data;

  // 1. 异常横幅（自动关联北森补签审批状态 + 未提补签一键直达）
  const banner = $("anomalyBanner");
  if (stats.anomalies.length > 0) {
    const items = stats.anomalies
      .map((r) => {
        const matched = getFillChecksForDate(r.date, r.oid);
        const pendingFc = matched.find((fc) => fc.isPending);
        const okFc = matched.find((fc) => fc.isApproved);
        let rightHtml = `<a href="${BEISEN_FILLCHECK_URL}" target="_blank" rel="noopener" class="fillcheck-link">去补签 →</a>`;
        if (pendingFc) {
          rightHtml = `<span class="badge badge-warn">补签审批中${pendingFc.hm ? ` (${pendingFc.hm})` : ""}</span>`;
        } else if (okFc) {
          rightHtml = `<span class="badge badge-ok">已补签通过</span>`;
        }
        return `<div class="anomaly-item-row">
          <span>• ${escapeHtml(r.dateLabel)}：${escapeHtml(r.statusDetail || r.status)}（${escapeHtml(r.reason || "未打卡")}）</span>
          ${rightHtml}
        </div>`;
      })
      .join("");
    banner.innerHTML = `<strong>⚠️ 发现 ${stats.anomalies.length} 天考勤异常：</strong>${items}`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }

  // 2. KPI 左卡（简洁直观，不露公式）
  $("kpiAvg").textContent = stats.kpiAvg.toFixed(2);
  const satTxt = stats.validSaturdays.length > 0 ? ` · 周六有效加班 ${stats.validSaturdays.length} 次` : "";
  $("kpiBriefSub").textContent = `已结满勤 ${stats.D} 天${satTxt}`;

  // 3. 今日/状态右卡
  const foot = $("monthHealthFoot");
  if (stats.anomalies.length > 0) {
    foot.className = "today-ok-foot warn";
    foot.textContent = `⚠️ 本月 ${stats.anomalies.length} 天异常待处理`;
  } else {
    foot.className = "today-ok-foot";
    foot.textContent = `✓ 本月无未处理异常`;
  }
  if (isCurrentMonth && stats.todayRec) {
    const tr = stats.todayRec;
    const fp = tr.firstPunch || "未打卡";
    const lp = tr.lastPunch || "待下班";
    $("todayStatusBadge").textContent = stats.todaySettled ? "已结算" : "在岗中";
    $("todayPunchText").textContent = `首卡 ${fp}`;
    $("todaySwipesText").textContent = `最新门禁 ${lp}`;
  } else {
    $("todayStatusBadge").textContent = "历史月份";
    $("todayPunchText").textContent = `满勤出勤 ${stats.D} 天`;
    $("todaySwipesText").textContent = `累计工时 ${(stats.H + stats.W).toFixed(1)} 小时`;
  }

  // 4. 底部折叠规则区的当前参数拆解（仅展开时可见）
  $("rulesCurrentBreakdown").innerHTML =
    `<strong>当月各项实时数值：</strong>` +
    `H = ${stats.H}h，D = ${stats.D}天，W = ${stats.W}h，N = ${stats.N}天<br/>` +
    `算式：${stats.H} ÷ ${stats.D} (${stats.baseAvg.toFixed(2)}) + ${stats.W} ÷ ${stats.N} (+${stats.satBonus.toFixed(2)}) = <strong>${stats.kpiAvg.toFixed(2)}</strong>`;

  // 5. 目标冲刺规划卡片（仅当月展示）
  const plannerCard = $("plannerCard");
  if (isCurrentMonth) {
    plannerCard.classList.remove("hidden");
    if (triggerPlan) {
      renderOrGeneratePlan();
    }
  } else {
    plannerCard.classList.add("hidden");
  }

  // 6. 底部折叠状态、近期审批与每日明细表
  updateCollapseUI();
  renderApprovalsSection();
  renderDailyTableRows(records, stats);
}

function renderDailyTableRows(records, stats) {
  const tbody = $("dailyTableBody");
  const validWdSet = new Set(stats.validWorkdays.map((r) => r.date));
  const validSatSet = new Set(stats.validSaturdays.map((r) => r.date));
  const filtered = records.filter((r) => {
    if (!state.hideRestEmpty) return true;
    if (r.dateType !== "工作日" && r.fullHours === 0 && !r.firstPunch) return false;
    return true;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">暂无考勤记录</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .slice()
    .reverse()
    .map((r) => {
      const fp = r.firstPunch || "-";
      const lp = r.lastPunch || "-";
      const fh = r.fullHours > 0 ? `${r.fullHours.toFixed(2)}h` : "-";
      let badgeCls = "badge-ok";
      let badgeTxt = "满勤有效";
      let rowCls = "";

      const notes = [];
      if (validWdSet.has(r.date)) {
        badgeCls = "badge-ok";
        badgeTxt = "满勤有效";
      } else if (validSatSet.has(r.date)) {
        badgeCls = "badge-ok";
        badgeTxt = "周六加分";
        rowCls = "row-weekend-work";
      } else if (r.isToday && !stats.todaySettled) {
        badgeCls = "badge-blue";
        badgeTxt = "今日在岗";
      } else if (r.dateType === "工作日") {
        if (r.status === "异常") {
          badgeCls = "badge-danger";
          badgeTxt = r.statusDetail || "异常";
          rowCls = "row-danger";
          if (r.reason) notes.push(r.reason);
        } else {
          badgeCls = "badge-purple";
          badgeTxt = r.leaveHours >= 2.0 ? "请假免计" : "免计日";
        }
      } else {
        if (r.fullHours > 0) {
          badgeCls = "badge-muted";
          badgeTxt = r.dow === 0 ? "周日不计" : "未满4h";
        } else {
          badgeCls = "badge-muted";
          badgeTxt = "休息";
          rowCls = "row-rest";
        }
      }

      if (r.remark) notes.push(r.remark);
      const matchedFc = getFillChecksForDate(r.date, r.oid);
      if (matchedFc.some((fc) => fc.isPending)) {
        notes.push("补签审批中");
      } else if (matchedFc.some((fc) => fc.isApproved)) {
        notes.push("已补签");
      }

      const shortDate = r.dateLabel.replace(/^\d{4}\//, "").replace("星期", "周");
      return `<tr class="${rowCls}">
        <td><strong>${shortDate}</strong></td>
        <td>${fp} ~ ${lp}</td>
        <td><strong>${fh}</strong></td>
        <td>
          <span class="badge ${badgeCls}">${badgeTxt}</span>
          ${notes.length ? `<div style="font-size:11px;color:#64748b;margin-top:2px;">${notes.join(" | ")}</div>` : ""}
        </td>
      </tr>`;
    })
    .join("");
}

/**
 * 底层兜底渲染（清爽无公式黑话）
 */
function renderFallbackBaseline(extraReason = "") {
  if (!state.currentData?.isCurrentMonth) return;
  const { stats } = state.currentData;
  const plan = buildTargetPlanBaseline(stats, state.targetAvg);
  const box = $("planResultBox");
  box.className = "plan-result-box md-content";

  const liHtml = plan.plans.map((p) => `<li>${p}</li>`).join("");
  if (plan.achieved) {
    box.innerHTML = `
      <p>🎉 <strong>目标 ${state.targetAvg.toFixed(2)} 已稳稳达成（当前 ${stats.kpiAvg.toFixed(2)}）！</strong></p>
      <ul>${liHtml}</ul>
    `;
    return;
  }

  const hideConfigEntry = !ALLOW_CUSTOM_LLM_CONFIG && getBuiltInAiStatus().configured;
  box.innerHTML = `
    <p>达成目标 <strong>${state.targetAvg.toFixed(2)}</strong> 的推荐时间表：</p>
    <ul>${liHtml}</ul>
    ${
      hideConfigEntry
        ? extraReason
          ? `<div class="fallback-upsell"><span>${extraReason}</span></div>`
          : ""
        : `<div class="fallback-upsell">
            <span>${extraReason || "💡 配置 AI 模型后可根据你的特殊安排灵活重排"}</span>
            <button type="button" class="link-btn" id="inlineConfigAiBtn">配置 AI 模型 →</button>
          </div>`
    }
  `;
  $("inlineConfigAiBtn")?.addEventListener("click", () =>
    openSettingsModal("配置一次大模型，即可自动根据你的个人偏好定制排班 👇")
  );
}

function buildAttendanceSystemContext() {
  if (!state.currentData) return "当前尚未加载北森考勤数据。";
  const { year, month, stats } = state.currentData;
  const plan = buildTargetPlanBaseline(stats, state.targetAvg);
  return [
    `当前员工：${state.identity?.staffText || "未知"}，月份：${year}-${String(month).padStart(2, "0")}`,
    `当前考勤值：${stats.kpiAvg.toFixed(2)}（已结基数 H=${stats.H}h, D=${stats.D}天, W=${stats.W}h, 全月固定 N=${stats.N}天，预计月底满勤 D=${plan.finalD}天）。`,
    `今日已打首卡：${stats.todayRec?.firstPunch || "08:55"}（今天若未结算，上班起点必须固定为 ${stats.todayRec?.firstPunch || "08:55"}）。`,
    `剩余可排班工作日(${stats.remWorkdays.length}天)：${stats.remWorkdays.map((d) => d.date + (d.isToday ? "(今天)" : "")).join("、") || "无"}。`,
    `剩余可加分周六(${stats.remSaturdays.length}天)：${stats.remSaturdays.map((d) => d.date).join("、") || "无"}。（周日来公司不加分，周六单日必须满4小时才计入W）`,
    `目标考勤值：${state.targetAvg.toFixed(2)}。`,
    `【系统已精确算好的达标参考方案（已严格验算无误，可直接选用或在此基础上按用户要求等比例调整）】：`,
    plan.exactDetails.length > 0 ? plan.exactDetails.join("\n") : "当前目标过高，常规时间难以达标，需建议用户适度下调目标。",
  ].join("\n");
}

/**
 * 冲刺规划核心调度：有 AI 则用 AI 生成并渲染富文本；未配置 AI 则走简洁公式兜底
 */
async function renderOrGeneratePlan(forceOpenModalIfUnconfigured = false) {
  updateAiPill();
  if (!state.currentData?.isCurrentMonth) return;

  const { stats } = state.currentData;
  const baseline = buildTargetPlanBaseline(stats, state.targetAvg);
  const userNote = $("customNoteInput").value.trim();

  // 如果目标已经稳稳达成（连18:00准点走都稳超目标）且用户没有额外提问，直接秒出“已达标”结论，无需等 AI 编造加班时间！
  if (baseline.achieved && !userNote) {
    state.aiPlanAbortSeq++;
    renderFallbackBaseline();
    return;
  }

  if (!isLlmConfigured(state.llmConfig)) {
    renderFallbackBaseline();
    if (forceOpenModalIfUnconfigured) {
      openSettingsModal("请先配置 AI 大模型，即可按你的补充要求定制专属排班 👇");
    }
    return;
  }

  const seq = ++state.aiPlanAbortSeq;
  const btn = $("askAiPlanBtn");
  const box = $("planResultBox");

  btn.disabled = true;
  btn.textContent = "生成中...";
  box.className = "plan-result-box ai-mode md-content";
  box.innerHTML = `<p style="color:#64748b;">🤖 正在为你定制最优上下班时间表...</p>`;

  const totalRemDays = stats.remWorkdays.length + stats.remSaturdays.length;
  const isLongHorizon = totalRemDays > 5;
  const formatRule = isLongHorizon
    ? "4. 【月初/月中极简节奏排版（必须严格遵守）】本月剩余天数较多，**严禁把十几二十天逐日刷屏罗列！**必须使用 Markdown 无序列表合并为 3~4 行清晰节奏摘要，最后另起一行给出 1 句简短总结；不写“备选”，不展示公式字母(H/D/W/N)。标准格式示例：\n- **今日（12/01）**：08:56 ~ 19:56\n- **其余工作日（共 21 天）**：保持约 08:55 ~ 19:55\n- **周六安排（本月余 4 个周六）**：全部休息，周日休息\n（若用户指定了某天特殊安排，仅额外单列那一天）\n\n按此节奏执行，月底可稳稳达成目标考勤值 11.00。"
    : "4. 【月底逐日排版（必须严格遵守）】必须使用 Markdown 无序列表（每行以 `- ` 开头），**每一天单独占一行**，严禁用分号把多天挤在同一行！最后另起一行给出 1 句简短总结。不写“备选”，不展示公式字母(H/D/W/N)。标准格式示例：\n- **11/27（今天）**：08:56 ~ 19:56\n- **11/28（周六）**：休息\n- **11/29（周日）**：休息\n- **11/30（周一）**：08:55 ~ 19:55\n\n按此执行可精确达成目标考勤值 11.00。";

  const systemRules = [
    "你是得体、专业且算术精准的职场考勤排班顾问。请严格遵守以下红线：",
    "1. 【严禁混搭方案与动态推晚补偿（极其重要）】必须整套照用系统已精确验算好的同一套方案（例如选了『1个周六方案』就必须用它对应的工作日下班时间，绝不能拿『4个周六方案』的下班时间配『1个周六』！）。当用户要求“周六休息/不去”或“某天早走”时，必须选用对应的【纯靠工作日(周六休息)精确解】或按【跨日时间平移换算率】推晚其余工作日下班时间。",
    "2. 【跨天极限说明】北森单日最晚下班打卡截止次日凌晨 02:59。如果推迟后在次日 02:59 内可达标（例如 23:30 或 次日01:20 下班），直接给出推晚后的达标下班时间；如果连熬到次日凌晨 02:59 物理极限都还不够（如需要日均 18.2h 到次日 03:10），必须先明确指出“若周六不来，剩余两天需每天熬到次日凌晨 03:00 左右（已触及打卡上限）才能到目标值”，再给出深夜如 23:30 下班能拿到的实际最高分。",
    "3. 【班次与职场红线】正常上班日建议下班时间绝不能早于 18:00；严禁主动建议通过请假保分；单日时长=下班时间-上班时间（不扣午休）。",
    formatRule,
    "",
    buildAttendanceSystemContext(),
  ].join("\n");

  const messages = [
    { role: "system", content: systemRules },
    {
      role: "user",
      content: userNote
        ? `我的目标是 ${state.targetAvg.toFixed(2)}，个人特殊安排：「${userNote}」。请只给出一套最终达标的每日上下班时间表。`
        : `我的目标是 ${state.targetAvg.toFixed(2)}，请只给出一套最均衡合理的剩余天数上下班时间表，不要写备选。`,
    },
  ];

  try {
    trackEvent("plan_generate", userNote ? "custom" : "auto");
    await streamChatCompletion(state.llmConfig, messages, (text) => {
      if (seq === state.aiPlanAbortSeq) {
        box.innerHTML = renderMarkdown(text);
      }
    });
  } catch (err) {
    if (seq === state.aiPlanAbortSeq) {
      renderFallbackBaseline(`⚠️ AI 响应异常，已自动切换速算兜底`);
    }
  } finally {
    if (seq === state.aiPlanAbortSeq) {
      btn.disabled = false;
      btn.textContent = "✨ 定制";
    }
  }
}

function enterLoggedOutState() {
  state.identity = null;
  if ($("beisenDot")) $("beisenDot").className = "status-dot off";
  if ($("userBadge")) $("userBadge").textContent = "未登录北森";
  if (state.activeTab === "attendance") {
    $("authCard").classList.remove("hidden");
    $("panel-attendance").classList.add("hidden");
  }
}

function startAuthPolling() {
  $("authPollingTip").classList.remove("hidden");
  if (state.authPollTimer) clearInterval(state.authPollTimer);
  state.authPollTimer = setInterval(async () => {
    if (state.mockLoggedOut) return;
    try {
      const id = await getCurrentStaffIdentity();
      if (id && id.staffId) {
        clearInterval(state.authPollTimer);
        state.authPollTimer = null;
        $("authPollingTip").classList.add("hidden");
        await syncAttendance();
      }
    } catch {}
  }, 3000);
}

async function loadAttendanceSnapshot(monthKey) {
  try {
    const snap = await storageGet(STORAGE_KEY_ATTENDANCE_SNAPSHOT);
    if (!snap || snap.monthKey !== monthKey || !snap.identity || !snap.currentData) return false;
    state.identity = snap.identity;
    state.currentData = snap.currentData;
    state.fillChecks = Array.isArray(snap.fillChecks) ? snap.fillChecks : [];
    state.vacationBalances = snap.vacationBalances || null;
    state.vacations = Array.isArray(snap.vacations) ? snap.vacations : [];
    state.pendingTodos = snap.pendingTodos || { total: 0, items: [] };
    if ($("beisenDot")) $("beisenDot").className = "status-dot";
    if ($("userBadge")) $("userBadge").textContent = state.identity.staffText;
    $("authCard").classList.add("hidden");
    if (state.activeTab === "attendance") {
      $("panel-attendance").classList.remove("hidden");
    }
    renderPendingTodosBanner();
    renderAttendanceView(false);
    renderVacationView(state);
    return true;
  } catch {
    return false;
  }
}

function saveAttendanceSnapshot(monthKey) {
  if (!state.identity || !state.currentData) return;
  storageSet(STORAGE_KEY_ATTENDANCE_SNAPSHOT, {
    monthKey,
    ts: Date.now(),
    identity: state.identity,
    currentData: state.currentData,
    fillChecks: state.fillChecks,
    vacationBalances: state.vacationBalances,
    vacations: state.vacations,
    pendingTodos: state.pendingTodos,
  }).catch(() => {});
}

async function syncAttendance() {
  if (state.mockLoggedOut) {
    enterLoggedOutState();
    return;
  }
  if (state.attendanceLoading) return;
  state.attendanceLoading = true;
  state.attendanceSyncedOnce = true;
  $("refreshBtn").disabled = true;
  try {
    const monthKey = $("monthInput").value;
    // 首次进入先秒开本地快照，随后后台静默同步最新打卡
    if (!state.currentData && monthKey) {
      await loadAttendanceSnapshot(monthKey);
    }

    if (!state.identity) {
      state.identity = await getCurrentStaffIdentity();
      if ($("beisenDot")) $("beisenDot").className = "status-dot";
      if ($("userBadge")) $("userBadge").textContent = state.identity.staffText;
    }
    if (state.authPollTimer) {
      clearInterval(state.authPollTimer);
      state.authPollTimer = null;
    }
    $("authPollingTip").classList.add("hidden");
    $("authCard").classList.add("hidden");
    if (state.activeTab === "attendance") {
      $("panel-attendance").classList.remove("hidden");
    }

    const [y, m] = monthKey.split("-").map(Number);
    const [monthData, fillChecks, vacationBalances, vacations, pendingTodos] = await Promise.all([
      fetchMonthAttendance(state.identity, y, m),
      fetchFillCheckRecords(state.identity, 25),
      fetchVacationBalances(state.identity),
      fetchVacationRecords(state.identity, 15),
      fetchBeisenPendingTodos(state.identity),
    ]);
    state.currentData = monthData;
    state.fillChecks = fillChecks;
    state.vacationBalances = vacationBalances;
    state.vacations = vacations;
    state.pendingTodos = pendingTodos || { total: 0, items: [] };
    state.lastTodosSyncAt = Date.now();
    renderPendingTodosBanner();
    renderAttendanceView(true);
    renderVacationView(state);
    saveAttendanceSnapshot(monthKey);
  } catch (err) {
    if (err instanceof BeisenAuthError) {
      enterLoggedOutState();
    } else if (!state.currentData) {
      $("anomalyBanner").textContent = `加载失败：${err.message}`;
      $("anomalyBanner").classList.remove("hidden");
    }
  } finally {
    state.attendanceLoading = false;
    $("refreshBtn").disabled = false;
  }
}

function initYearlySelector() {
  const now = new Date();
  const curYear = now.getFullYear();
  const curMonth = now.getMonth() + 1;
  // 每年 1 月份当年尚无已结月份，默认先展示去年全年（1~12 月）；2~12 月默认展示当年
  if (!state.selectedYearlyYear) {
    state.selectedYearlyYear = curMonth === 1 ? curYear - 1 : curYear;
  }
  const years = [curYear, curYear - 1];
  const wrap = $("yearlyYearSwitch");
  if (!wrap) return;
  wrap.innerHTML = years
    .map(
      (y) =>
        `<button type="button" class="year-pill ${y === state.selectedYearlyYear ? "active" : ""}" data-year="${y}">${y}年</button>`
    )
    .join("");
  wrap.querySelectorAll(".year-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      const y = Number(btn.dataset.year);
      if (y === state.selectedYearlyYear) return;
      state.selectedYearlyYear = y;
      wrap.querySelectorAll(".year-pill").forEach((b) =>
        b.classList.toggle("active", Number(b.dataset.year) === y)
      );
      if (state.yearlyCacheByYear[y]) {
        renderYearlyResults(y, state.yearlyCacheByYear[y]);
      } else {
        handleLoadYearly(false);
      }
    });
  });
}

function renderYearlyResults(year, results) {
  state.yearlyCache = results;
  $("aiYearlyReviewBtn").classList.remove("hidden");
  const box = $("yearlySummaryBox");
  let sumScore = 0;
  let validMonths = 0;
  const rowsHtml = results
    .slice()
    .reverse()
    .map(({ month, stats, isCurrentMonth }) => {
      if (!isCurrentMonth && stats.kpiAvg > 0) {
        sumScore += stats.kpiAvg;
        validMonths++;
      }
      const pct = Math.min(100, Math.max(10, ((stats.kpiAvg - 9.5) / 3) * 100));
      return `<div class="bar-row">
        <div class="bar-month"><strong>${month}月${isCurrentMonth ? "*" : ""}</strong></div>
        <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
        <div class="bar-score">${stats.kpiAvg.toFixed(2)}</div>
      </div>`;
    })
    .join("");

  const yearAvg = validMonths > 0 ? (sumScore / validMonths).toFixed(2) : "--";
  const avgLabel = validMonths > 0 ? `${year} 年已结月份平均考勤值：` : `${year} 年暂无已结月份：`;
  box.innerHTML = `
    <div style="padding-bottom:8px;margin-bottom:6px;border-bottom:1px solid #e2e8f0;font-size:12.5px;">
      <strong>${avgLabel}<span style="color:#2563eb;font-size:15px;">${yearAvg}</span></strong>
    </div>
    ${rowsHtml}
  `;
}

async function fetchYearAttendanceData(year, forceRefresh = false) {
  if (!forceRefresh && state.yearlyCacheByYear[year]) {
    return state.yearlyCacheByYear[year];
  }
  if (!state.identity) {
    state.identity = await getCurrentStaffIdentity();
  }
  const now = new Date();
  const curYear = now.getFullYear();
  const maxMonth = year === curYear ? now.getMonth() + 1 : 12;
  const monthList = Array.from({ length: maxMonth }, (_, i) => i + 1);
  const results = new Array(monthList.length);
  let mCursor = 0;
  async function worker() {
    while (mCursor < monthList.length) {
      const idx = mCursor++;
      results[idx] = await fetchMonthAttendance(state.identity, year, monthList[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, monthList.length) }, worker));
  state.yearlyCacheByYear[year] = results;
  return results;
}

function detectRequestedAttendanceYears(text) {
  const s = String(text || "");
  if (!/(202\d|2[3-9]年|去年|前年|今年|全年|每个月|各月|月度|环比|同比|趋势|对比)/.test(s)) {
    return [];
  }
  const now = new Date();
  const curYear = now.getFullYear();
  const years = new Set();

  for (const m of s.matchAll(/\b(202[3-9])\b/g)) years.add(Number(m[1]));
  for (const m of s.matchAll(/(?:^|[^\d])(2[3-9])\s*年/g)) years.add(2000 + Number(m[1]));
  if (/今年/.test(s)) years.add(curYear);
  if (/去年/.test(s)) years.add(curYear - 1);
  if (/前年/.test(s)) years.add(curYear - 2);
  if (/同比/.test(s)) {
    years.add(curYear - 1);
    years.add(curYear);
  }
  if (years.size === 0 && /(全年|每个月|各月|月度|环比|趋势)/.test(s)) {
    years.add(curYear);
  }
  return Array.from(years)
    .filter((y) => y >= 2022 && y <= curYear)
    .sort((a, b) => a - b)
    .slice(-3);
}

function formatMultiYearAttendanceContext(years) {
  const blocks = [];
  for (const y of years) {
    const list = state.yearlyCacheByYear[y];
    if (!Array.isArray(list) || !list.length) continue;
    const lines = list.map(
      ({ month, stats, isCurrentMonth }) =>
        `- ${y}-${String(month).padStart(2, "0")}${isCurrentMonth ? "(当月进行中)" : ""}：考勤值 ${stats.kpiAvg.toFixed(2)}（H=${stats.H}h, D=${stats.D}天, W=${stats.W}h, N=${stats.N}天）`
    );
    blocks.push(`【${y} 年各月北森真实考勤值】：\n${lines.join("\n")}`);
  }
  return blocks.join("\n\n");
}

async function handleLoadYearly(forceRefresh = true) {
  const now = new Date();
  const curYear = now.getFullYear();
  const year = state.selectedYearlyYear || (now.getMonth() + 1 === 1 ? curYear - 1 : curYear);
  const maxMonth = year === curYear ? now.getMonth() + 1 : 12;

  if (!forceRefresh && state.yearlyCacheByYear[year]) {
    renderYearlyResults(year, state.yearlyCacheByYear[year]);
    return;
  }

  trackEvent("yearly_load", String(year));
  const btn = $("loadYearlyBtn");
  const box = $("yearlySummaryBox");
  btn.disabled = true;
  btn.textContent = "拉取中...";
  box.innerHTML = `<div class="empty-hint">正在并发拉取 ${year} 年 1~${maxMonth} 月考勤详情，请稍候约 2~4 秒...</div>`;

  try {
    const results = await fetchYearAttendanceData(year, forceRefresh);
    renderYearlyResults(year, results);
  } catch (err) {
    box.innerHTML = `<div class="empty-hint">${err instanceof BeisenAuthError ? "请先登录北森后再拉取年度趋势" : "拉取失败：" + err.message}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "↻ 重新拉取";
  }
}

function fmtChatTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function loadChatSessions() {
  try {
    const saved = await storageGet(STORAGE_KEY_CHAT_SESSIONS);
    state.chatSessions = Array.isArray(saved) ? saved.slice(0, MAX_CHAT_SESSIONS) : [];
  } catch {
    state.chatSessions = [];
  }
  if (state.chatSessions.length > 0 && !state.activeChatId && state.chatHistory.length === 0) {
    const latest = state.chatSessions[0];
    state.activeChatId = latest.id;
    state.chatHistory = Array.isArray(latest.messages) ? latest.messages.map((m) => ({ ...m })) : [];
  }
  renderChatMessagesFromHistory();
  renderChatHistoryList();
}

async function persistCurrentChatSession() {
  if (!state.chatHistory.length) return;
  const firstUserMsg = state.chatHistory.find((m) => m.role === "user")?.content || "新对话";
  const title = firstUserMsg.replace(/\s+/g, " ").trim().slice(0, 24) || "新对话";
  const now = Date.now();
  if (!state.activeChatId) {
    state.activeChatId = `chat_${now}_${Math.random().toString(36).slice(2, 6)}`;
  }
  const idx = state.chatSessions.findIndex((s) => s.id === state.activeChatId);
  const entry = {
    id: state.activeChatId,
    title: idx >= 0 && state.chatSessions[idx].title ? state.chatSessions[idx].title : title,
    toolId: state.activeToolId,
    updatedAt: now,
    messages: state.chatHistory.slice(-40).map((m) => ({ role: m.role, content: m.content })),
  };
  if (idx >= 0) {
    state.chatSessions.splice(idx, 1);
  }
  state.chatSessions.unshift(entry);
  if (state.chatSessions.length > MAX_CHAT_SESSIONS) {
    state.chatSessions = state.chatSessions.slice(0, MAX_CHAT_SESSIONS);
  }
  await storageSet(STORAGE_KEY_CHAT_SESSIONS, state.chatSessions).catch(() => {});
  renderChatHistoryList();
}

let activeTtsAudio = null;
let activeTtsBtn = null;

function stopActiveTts() {
  if (activeTtsAudio) {
    try {
      activeTtsAudio.pause();
      activeTtsAudio.currentTime = 0;
    } catch {}
    activeTtsAudio = null;
  }
  if (activeTtsBtn) {
    activeTtsBtn.classList.remove("active-tts");
    activeTtsBtn.textContent = "🔊 朗读";
    activeTtsBtn = null;
  }
}

function attachChatFeedbackBar(botDiv, msgObj, userPromptText = "") {
  if (!botDiv || !msgObj || !msgObj.content) return;
  const old = botDiv.querySelector(".chat-feedback-bar");
  if (old) old.remove();

  const bar = document.createElement("div");
  bar.className = "chat-feedback-bar";

  const ttsBtn = document.createElement("button");
  ttsBtn.type = "button";
  ttsBtn.className = "chat-fb-btn";
  ttsBtn.title = "语音朗读本条回复";
  ttsBtn.textContent = "🔊 朗读";
  let cachedAudioUrl = "";

  ttsBtn.addEventListener("click", async () => {
    if (activeTtsBtn === ttsBtn && activeTtsAudio) {
      stopActiveTts();
      return;
    }
    stopActiveTts();
    ttsBtn.disabled = true;
    ttsBtn.textContent = "⏳ 合成中";
    try {
      if (!cachedAudioUrl) {
        cachedAudioUrl = await synthesizeSpeech({ text: msgObj.content });
      }
      const audio = new Audio(cachedAudioUrl);
      activeTtsAudio = audio;
      activeTtsBtn = ttsBtn;
      ttsBtn.classList.add("active-tts");
      ttsBtn.textContent = "⏹ 停止";
      ttsBtn.disabled = false;
      trackEvent("ai_tts_play", state.activeToolId || "ai_chat");
      audio.onended = () => {
        if (activeTtsBtn === ttsBtn) stopActiveTts();
      };
      audio.onerror = () => {
        if (activeTtsBtn === ttsBtn) stopActiveTts();
      };
      await audio.play();
    } catch {
      ttsBtn.textContent = "🔊 朗读";
      ttsBtn.disabled = false;
      tip.textContent = "语音暂不可用";
    }
  });

  const upBtn = document.createElement("button");
  upBtn.type = "button";
  upBtn.className = `chat-fb-btn ${msgObj.feedback === 1 ? "active-up" : ""}`;
  upBtn.title = "有帮助";
  upBtn.textContent = "👍";

  const downBtn = document.createElement("button");
  downBtn.type = "button";
  downBtn.className = `chat-fb-btn ${msgObj.feedback === -1 ? "active-down" : ""}`;
  downBtn.title = "待改进";
  downBtn.textContent = "👎";

  const tip = document.createElement("span");
  tip.className = "chat-fb-tip";
  if (msgObj.feedback === 1) tip.textContent = "感谢好评";
  else if (msgObj.feedback === -1) tip.textContent = "已记录改进";

  const submitRating = async (rating, comment = "") => {
    const prev = msgObj.feedback;
    msgObj.feedback = rating;
    upBtn.classList.toggle("active-up", rating === 1);
    downBtn.classList.toggle("active-down", rating === -1);
    tip.textContent = rating === 1 ? "感谢好评" : "已记录改进";
    if (prev !== rating) {
      trackEvent("ai_feedback", rating > 0 ? "up" : "down", { tool: state.activeToolId || "attendance" });
    }
    try {
      await submitAiFeedback({
        rating,
        requestId: msgObj.requestId || "",
        category: state.activeToolId || "ai_chat",
        comment,
        inputExcerpt: String(userPromptText || "").slice(0, 500),
        outputExcerpt: String(msgObj.content || "").slice(0, 1000),
      });
      await persistCurrentChatSession().catch(() => {});
    } catch {
      tip.textContent = "反馈暂未送达";
    }
  };

  upBtn.addEventListener("click", () => {
    const noteRow = bar.querySelector(".chat-fb-note-row");
    if (noteRow) noteRow.remove();
    submitRating(1);
  });

  downBtn.addEventListener("click", () => {
    submitRating(-1);
    if (bar.querySelector(".chat-fb-note-row")) return;
    const noteRow = document.createElement("div");
    noteRow.className = "chat-fb-note-row";
    noteRow.innerHTML = `<input type="text" class="chat-fb-input" placeholder="补充原因（可选，回车提交）..." maxlength="200" /><button type="button" class="chat-fb-send">提交</button>`;
    const inputEl = noteRow.querySelector(".chat-fb-input");
    const sendEl = noteRow.querySelector(".chat-fb-send");
    const sendComment = () => {
      const c = inputEl.value.trim();
      if (!c) {
        noteRow.remove();
        return;
      }
      sendEl.disabled = true;
      submitRating(-1, c).finally(() => {
        tip.textContent = "已记录，感谢反馈";
        noteRow.remove();
      });
    };
    sendEl.addEventListener("click", sendComment);
    inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        sendComment();
      }
    });
    bar.appendChild(noteRow);
    inputEl.focus();
  });

  bar.appendChild(ttsBtn);
  bar.appendChild(upBtn);
  bar.appendChild(downBtn);
  bar.appendChild(tip);
  botDiv.appendChild(bar);
}

function renderChatMessagesFromHistory() {
  const container = $("chatMessages");
  if (!container) return;
  if (!state.chatHistory.length) {
    const tool = getActiveTool();
    container.innerHTML = `<div class="chat-bubble assistant md-content" id="aiWelcomeBubble">${tool.aiWelcome || "你好！我是白泽。"}</div>`;
    return;
  }
  container.innerHTML = "";
  let lastUserText = "";
  for (const m of state.chatHistory) {
    const div = document.createElement("div");
    if (m.role === "user") {
      div.className = "chat-bubble user";
      div.textContent = m.content;
      lastUserText = String(m.content || "");
    } else {
      div.className = "chat-bubble assistant md-content";
      div.innerHTML = renderMarkdown(m.content);
      attachChatFeedbackBar(div, m, lastUserText);
    }
    container.appendChild(div);
  }
  container.scrollTop = container.scrollHeight;
}

function renderChatHistoryList() {
  const btn = $("toggleChatHistoryBtn");
  const listEl = $("chatHistoryList");
  const clearAllBtn = $("clearAllChatsBtn");
  const list = state.chatSessions || [];

  if (btn) btn.textContent = `🕘 历史会话 (${list.length})`;
  if (clearAllBtn) clearAllBtn.classList.toggle("hidden", list.length < 2);
  if (!listEl) return;

  if (list.length === 0) {
    listEl.innerHTML = `<div class="empty-hint" style="padding:10px;">暂无历史会话，发一条消息后会自动保存。</div>`;
    return;
  }

  listEl.innerHTML = list
    .map((s) => {
      const isActive = s.id === state.activeChatId;
      const msgCount = Array.isArray(s.messages) ? s.messages.length : 0;
      return `<div class="chat-history-item ${isActive ? "active" : ""}" data-chat-id="${escapeHtml(s.id)}">
        <div class="chat-history-main">
          <div class="chat-history-title" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</div>
          <div class="chat-history-meta">${msgCount} 条消息 · ${fmtChatTime(s.updatedAt)}</div>
        </div>
        <button type="button" class="chat-history-del" data-del-id="${escapeHtml(s.id)}" title="删除此会话">🗑️</button>
      </div>`;
    })
    .join("");

  listEl.querySelectorAll(".chat-history-item").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.closest(".chat-history-del")) return;
      const id = row.dataset.chatId;
      const found = state.chatSessions.find((x) => x.id === id);
      if (!found) return;
      state.activeChatId = found.id;
      state.chatHistory = Array.isArray(found.messages) ? found.messages.map((m) => ({ ...m })) : [];
      renderChatMessagesFromHistory();
      renderChatHistoryList();
      $("chatHistoryDrawer")?.classList.add("hidden");
    });
  });

  listEl.querySelectorAll(".chat-history-del").forEach((delBtn) => {
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const id = delBtn.dataset.delId;
      state.chatSessions = state.chatSessions.filter((x) => x.id !== id);
      if (state.activeChatId === id) {
        state.activeChatId = null;
        state.chatHistory = [];
        renderChatMessagesFromHistory();
      }
      await storageSet(STORAGE_KEY_CHAT_SESSIONS, state.chatSessions).catch(() => {});
      renderChatHistoryList();
    });
  });
}

function startNewChatSession() {
  state.activeChatId = null;
  state.chatHistory = [];
  renderChatMessagesFromHistory();
  renderChatHistoryList();
  $("chatHistoryDrawer")?.classList.add("hidden");
  $("chatInput")?.focus();
}

let kbClipperApi = null;

async function handleSendChat(prefillText = null) {
  if (state.chatBusy) return;
  const input = $("chatInput");
  const text = (prefillText ?? input.value).trim();
  if (!text) return;

  // 作者专属隐藏命令：输入 /kb 唤起知识库剪藏（普通用户界面不可见）
  if (text.toLowerCase() === "/kb") {
    if (!prefillText) input.value = "";
    kbClipperApi?.openClipModal?.();
    return;
  }

  if (!isLlmConfigured(state.llmConfig)) {
    openSettingsModal("请先配置一次 AI 大模型，即可开启智能助手对话 👇");
    return;
  }

  state.chatBusy = true;
  if (!prefillText) input.value = "";
  const container = $("chatMessages");

  const userDiv = document.createElement("div");
  userDiv.className = "chat-bubble user";
  userDiv.textContent = text;
  container.appendChild(userDiv);

  const botDiv = document.createElement("div");
  botDiv.className = "chat-bubble assistant md-content";
  botDiv.innerHTML = `<p style="color:#64748b;">思考中...</p>`;
  container.appendChild(botDiv);
  container.scrollTop = container.scrollHeight;

  state.chatHistory.push({ role: "user", content: text });
  persistCurrentChatSession();

  // 自动智能上下文隔离（无需手动切换）：
  // - 明确问当前工具相关内容（如海付/考勤/休假/敏捷）→ 仅带对应工具上下文
  // - 明确解读/总结当前网页或文档、或划词提问 → 仅带当前网页上下文，绝不混入海付/北森
  // - 普通通用问答 → 纯净对话（不带无关网页也不带工具数据）
  const toolKeywordMap = {
    haifu: /(海付|工时|人天|出勤率|休假|缺勤|漏填|团队|成员|业务线|AI需求|覆盖率|敏捷|成绩|排名|名次|多快好省)/i,
    attendance: /(北森|考勤|打卡|补签|迟到|早退|年假|海尔假|休假|排班|工时|下班|冲刺|加班|月度|年度|审批)/i,
    web_table: /(表格|抓表|对账|字段|汇总|列|行|统计|数据表)/i,
    browser_mgr: /(标签页|标签|分组|历史记录|窗口|tab|休眠|关掉)/i,
    step_recorder: /(录制|步骤|教程|口播|脚本|截图步骤|视频)/i,
  };
  const pageDocIntentRe = /(当前页|当前网页|这页|这个网页|这篇|这篇文章|这份文档|这个文档|解读|总结|提炼|翻译|公众号图文|帮我看|看下这|报告|页面|文章|内容|画了|截图|图片|图表|流程图|架构图)/i;
  const mentionsTool = (toolKeywordMap[state.activeToolId] || toolKeywordMap.attendance).test(text);
  const mentionsPageDoc = pageDocIntentRe.test(text);

  const includeTool = mentionsTool && !mentionsPageDoc;
  const includePage = mentionsPageDoc || (!mentionsTool && state.chatHistory.length > 1 && /上面|继续|展开|再详细|文中|报告里|文章里/.test(text));

  let activePageCtx = "";
  let pageScreenshotUrl = "";
  const visualIntentRe = /(图片|图像|截图|照片|画了|画的|画面|流程图|架构图|思维导图|图表|柱状图|折线图|饼图|表格图|看板|界面|样式|配色|颜色|PPT|幻灯片|识别|OCR|看下这页|看看这页|这张图|上面写|图里|图中|能看.*图)/i;
  const wantVisualByText = visualIntentRe.test(text);

  if (includePage) {
    try {
      const tab = await bridgeGetActiveTab({ includeSelection: true, includePageText: true });
      if (tab && tab.url && !/^(chrome|edge|about|chrome-extension):/i.test(tab.url)) {
        const cleanUrl = tab.url.split("?")[0];
        const pageTxt = String(tab.pageText || "").trim().slice(0, 24000);
        const selTxt = String(tab.selection || "").trim().slice(0, 3000);
        const isSparseVisualPage = pageTxt.length < 250 && /(这页|当前页|页面|总结|解读|分析|帮我看|内容)/i.test(text);

        if (wantVisualByText || isSparseVisualPage) {
          try {
            const shot = await bridgeCaptureVisibleTab(76);
            if (shot?.dataUrl && shot.dataUrl.startsWith("data:image/")) {
              pageScreenshotUrl = shot.dataUrl;
            }
          } catch {}
        }

        activePageCtx = [
          "【用户当前浏览器正在查看的网页上下文（已由插件自动读取，可直接基于以下内容回答）】：",
          `- 网页标题：${tab.title || "未知"}`,
          `- 网页地址：${cleanUrl}`,
          selTxt ? `- 用户当前划选文本：${selTxt}` : "",
          pageScreenshotUrl
            ? "- 网页视觉截图：已自动附带当前网页的可视区域高清截图，请直接识别并结合图片、图表、流程图与正文内容回答。"
            : "",
          pageTxt
            ? `- 页面提取正文：\n${pageTxt}`
            : pageScreenshotUrl
            ? "- 页面提取正文：（页面以图片/画布为主，请直接根据附带的网页高清截图回答）"
            : "- 页面提取正文：（未提取到文字）",
        ]
          .filter(Boolean)
          .join("\n");
      }
    } catch {}
  }

  let systemPrompt = "";
  if (!includeTool) {
    systemPrompt = includePage
      ? "你是随身智能助手『白泽』。请严格只围绕用户提问和下方当前网页/文档内容作答，不要联想或混入任何无关的考勤、海付或其他工具数据。回答简洁清晰、条理分明。"
      : "你是随身智能助手『白泽』。请直接回答用户问题，简洁清晰、条理分明。";
  } else if (state.activeToolId === "web_table") {
    systemPrompt =
      "你是精准干练的数据分析助手『白泽（网页表格模式）』。请严格引用本地程序已算好的精确统计值（绝不心算篡改数字），回答简洁直观。\n\n" +
      getWebTableAiContext();
  } else if (state.activeToolId === "browser_mgr") {
    systemPrompt =
      "你是浏览器效率管家『白泽（浏览器管家模式）』。请结合用户当前打开的标签页列表给出清晰的整理、优先级与专注建议。\n\n" +
      getBrowserMgrAiContext();
  } else if (state.activeToolId === "step_recorder") {
    systemPrompt =
      "你是专业的技术教程与内容编导『白泽（教程录制模式）』。请结合用户录制的操作步骤，写出清晰生动、结构规范的教程文章或口播脚本。\n\n" +
      getRecorderAiContext();
  } else if (state.activeToolId === "haifu") {
    systemPrompt =
      "你是研发团队效能与工时分析顾问『白泽（海付助手模式）』。请基于下方真实的海付团队工时数据（单位为人天），给出简洁、客观、有管理洞察的回答。\n\n" +
      getHaifuAiContext();
  } else {
    // 若用户询问了跨年/历月/同比/环比数据，自动从北森实时拉取对应年份各月考勤（命中缓存则秒用）
    let multiYearCtx = "";
    const reqYears = detectRequestedAttendanceYears(text);
    const needFetch = reqYears.filter((y) => !state.yearlyCacheByYear[y]);
    if (needFetch.length > 0 && !state.mockLoggedOut) {
      botDiv.innerHTML = `<p style="color:#64748b;">📊 正在自动从北森拉取 ${needFetch.join("、")} 年各月考勤数据，请稍候几秒...</p>`;
      for (const y of needFetch) {
        try {
          await fetchYearAttendanceData(y, false);
        } catch {}
      }
    }
    const availableYears = Array.from(
      new Set([...reqYears, ...Object.keys(state.yearlyCacheByYear).map(Number)])
    ).sort((a, b) => a - b);
    if (availableYears.length > 0) {
      multiYearCtx = formatMultiYearAttendanceContext(availableYears);
    }

    systemPrompt =
      "你是随身智能工具助手『白泽』。注意单日工时=下班时间-上班时间（包含午休，切勿扣减1小时午休！）。回答请简洁直观，对比多月/跨年数据时请用清晰的 Markdown 表格展示。\n\n" +
      buildAttendanceSystemContext() +
      (multiYearCtx ? "\n\n" + multiYearCtx : "") +
      "\n\n" +
      buildVacationAiContext(state);
  }
  if (activePageCtx) {
    systemPrompt += "\n\n" + activePageCtx;
  }

  const historySlice = state.chatHistory.slice(-10).map((m) => ({ role: m.role, content: m.content }));
  if (pageScreenshotUrl && historySlice.length > 0) {
    const last = historySlice[historySlice.length - 1];
    if (last.role === "user") {
      historySlice[historySlice.length - 1] = {
        role: "user",
        content: [
          { type: "text", text: String(last.content || "") },
          { type: "image_url", image_url: { url: pageScreenshotUrl } },
        ],
      };
    }
  }

  const messages = [
    { role: "system", content: systemPrompt },
    ...historySlice,
  ];

  $("sendChatBtn").disabled = true;
  trackEvent("ai_chat_send", prefillText ? "chip" : "input");
  let chatRequestId = "";
  try {
    const reply = await streamChatCompletion(
      state.llmConfig,
      messages,
      (chunkText) => {
        botDiv.innerHTML = renderMarkdown(chunkText);
        container.scrollTop = container.scrollHeight;
      },
      {
        onMeta: ({ requestId }) => {
          chatRequestId = requestId || "";
        },
      }
    );
    const assistantMsg = { role: "assistant", content: reply, requestId: chatRequestId };
    state.chatHistory.push(assistantMsg);
    attachChatFeedbackBar(botDiv, assistantMsg, text);
    container.scrollTop = container.scrollHeight;
    await persistCurrentChatSession();
  } catch (err) {
    botDiv.textContent = `⚠️ ${err.message}`;
  } finally {
    state.chatBusy = false;
    $("sendChatBtn").disabled = false;
  }
}

function openSettingsModal(tipMessage = null) {
  const builtIn = getBuiltInAiStatus();
  if (!ALLOW_CUSTOM_LLM_CONFIG && builtIn.configured) return;
  $("cfgBaseUrl").value = state.llmConfig?.baseUrl || "";
  $("cfgApiKey").value = state.llmConfig?.apiKey || "";
  $("cfgModel").value = state.llmConfig?.model || "";
  const hasCustom = isCustomLlmConfigured(state.llmConfig);
  const banner = $("llmModalBanner");
  if (builtIn.configured && !hasCustom) {
    banner.innerHTML = `✅ 当前已自动启用服务端 <strong>${builtIn.modelLabel}</strong>（免配 Key 直接可用）。如需改用个人专属模型，在下方填写保存即可。`;
  } else if (builtIn.configured && hasCustom) {
    banner.innerHTML = `🔧 当前正在使用你的自定义模型。点击下方「恢复内置 AI」可随时切回服务端共享模型。`;
  } else {
    banner.innerHTML = `💡 填写任意 OpenAI 兼容模型即可开启 AI 排班与对话，个人密钥仅保存在你本机浏览器。`;
  }
  $("resetBuiltInAiBtn").classList.toggle("hidden", !(builtIn.configured && hasCustom));

  const st = $("cfgTestStatus");
  if (tipMessage) {
    st.className = "test-status err";
    st.textContent = tipMessage;
    st.classList.remove("hidden");
  } else {
    st.classList.add("hidden");
  }
  $("settingsModal").classList.remove("hidden");
}

function getActiveTool() {
  return TOOL_REGISTRY.find((t) => t.id === state.activeToolId) || TOOL_REGISTRY[0];
}

function renderNavTabs() {
  const nav = $("moduleTabs");
  if (!nav) return;
  const tool = getActiveTool();
  const tabs = [
    ...(tool.tabs || []),
    { id: "assistant", label: "💬 AI 助手" },
    { id: "toolbox", label: "🧰 工具箱" },
  ];
  nav.innerHTML = tabs
    .map(
      (t) =>
        `<button class="tab-btn ${t.id === state.activeTab ? "active" : ""}" data-tab="${t.id}">${t.label}</button>`
    )
    .join("");
  nav.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });
}

const UNIVERSAL_WEBPAGE_CHIPS = [
  {
    label: "📄 总结当前网页",
    prompt: "请帮我提炼当前正在浏览网页的核心要点、关键结论与值得关注的信息。",
  },
  {
    label: "✍️ 转公众号图文",
    prompt: "请调用微信公众号写作助手，把当前正在浏览的网页内容改写成一篇排版精美、可直接复制发布的微信公众号图文（含完整可预览 HTML）。",
  },
  {
    label: "📽️ 做成技术分享PPT",
    prompt: "请调用技术分享助手，把当前正在浏览的网页内容提炼成一份费曼式、去 AI 味的技术分享大纲与单文件 HTML 幻灯片。",
  },
  {
    label: "💼 线下业务评审",
    prompt: "请调用线下业务专家，结合当前网页内容，从消费金融线下分期、商户贴息、受托支付合规与防套现风控视角给出专业评审建议。",
  },
];

function renderAiAssistantForTool(resetWelcomeIfEmpty = true) {
  const tool = getActiveTool();
  const chipsWrap = $("aiQuickChips");
  if (chipsWrap) {
    const seen = new Set();
    const mergedChips = [];
    for (const c of [...UNIVERSAL_WEBPAGE_CHIPS, ...(tool.aiChips || [])]) {
      if (!c?.label || seen.has(c.label)) continue;
      seen.add(c.label);
      mergedChips.push(c);
    }
    chipsWrap.innerHTML = mergedChips
      .map((c) => `<button class="chip" data-prompt="${c.prompt.replace(/"/g, "&quot;")}">${c.label}</button>`)
      .join("");
    chipsWrap.querySelectorAll(".chip").forEach((chip) => {
      chip.addEventListener("click", () => handleSendChat(chip.dataset.prompt));
    });
  }
  if (resetWelcomeIfEmpty && state.chatHistory.length === 0) {
    $("chatMessages").innerHTML = `<div class="chat-bubble assistant md-content" id="aiWelcomeBubble">${tool.aiWelcome || "你好！我是白泽。"}</div>`;
  }
}

function selectTool(toolId, targetTab = null, persist = true) {
  const tool = TOOL_REGISTRY.find((t) => t.id === toolId) || TOOL_REGISTRY[0];
  const toolChanged = state.activeToolId !== tool.id;
  state.activeToolId = tool.id;
  if (toolChanged) {
    // 切换工具时开启新对话视图（历史会话仍完整保留在「🕘 历史会话」中）
    state.activeChatId = null;
    state.chatHistory = [];
    renderChatHistoryList();
  }
  renderNavTabs();
  renderAiAssistantForTool(true);
  renderToolbox();
  const nextTab = targetTab || tool.defaultTab;
  switchTab(nextTab, persist);
}

function switchTab(tab, persist = true) {
  if (state.activeTab !== tab) {
    trackEvent("tab_switch", tab);
  }
  state.activeTab = tab;
  if (persist) savePrefs();
  const navHighlight = tab === "yearly" ? "attendance" : tab;
  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === navHighlight);
  });
  ["attendance", "yearly", "vacation", "haifu_team", "table_extract", "table_diff", "bm_tabs", "bm_history", "rec_steps", "rec_export", "assistant", "toolbox"].forEach((t) => {
    $(`panel-${t}`)?.classList.toggle("hidden", t !== tab);
  });
  if (tab === "vacation") {
    renderVacationView(state);
  }
  if (tab === "haifu_team") {
    onHaifuTabActivated();
  }
  if (tab === "bm_tabs") {
    refreshOpenTabs();
  }
  if (tab === "attendance" || tab === "yearly" || tab === "vacation") {
    if (!state.attendanceSyncedOnce && !state.attendanceLoading && !state.mockLoggedOut) {
      syncAttendance();
    }
  }
  if (tab === "attendance") {
    if (!state.identity && !state.attendanceLoading) {
      $("authCard").classList.remove("hidden");
      $("panel-attendance").classList.add("hidden");
    } else {
      $("authCard").classList.add("hidden");
      $("panel-attendance").classList.remove("hidden");
    }
  } else {
    $("authCard").classList.add("hidden");
  }
}

function bindEvents() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });
  document.querySelectorAll("[data-att-sub]").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.attSub));
  });

  document.querySelectorAll(".tool-tile[data-jump]").forEach((tile) => {
    tile.addEventListener("click", () => {
      switchTab(tile.dataset.jump);
      if (tile.dataset.prompt) handleSendChat(tile.dataset.prompt);
    });
  });

  // 折叠/展开 1：打卡明细（默认隐藏）
  $("toggleDetailsBtn").addEventListener("click", () => {
    state.detailsExpanded = !state.detailsExpanded;
    updateCollapseUI();
  });

  // 回到侧边栏时自动静默刷新待办审批状态（间隔 30s 防抖）
  window.addEventListener("focus", async () => {
    if (!state.identity || state.mockLoggedOut) return;
    if (Date.now() - (state.lastTodosSyncAt || 0) < 30000) return;
    state.lastTodosSyncAt = Date.now();
    try {
      const todos = await fetchBeisenPendingTodos(state.identity);
      state.pendingTodos = todos || { total: 0, items: [] };
      renderPendingTodosBanner();
    } catch {}
  });

  // 折叠/展开 1.5：近期补签与休假审批（默认隐藏）
  $("toggleApprovalsBtn")?.addEventListener("click", () => {
    state.approvalsExpanded = !state.approvalsExpanded;
    updateCollapseUI();
  });

  // 折叠/展开 2：公式与规则说明（默认隐藏）
  $("toggleRulesBtn").addEventListener("click", () => {
    state.rulesExpanded = !state.rulesExpanded;
    updateCollapseUI();
  });

  $("monthInput").addEventListener("change", syncAttendance);
  $("refreshBtn").addEventListener("click", syncAttendance);

  $("goLoginBtn").addEventListener("click", () => startAuthPolling());
  $("retryAuthBtn").addEventListener("click", () => {
    state.mockLoggedOut = false;
    syncAttendance();
  });
  window.addEventListener("focus", () => {
    if (!state.identity && !state.mockLoggedOut) syncAttendance();
  });

  function commitTargetInput(forceRun = false) {
    const val = parseFloat($("targetInput").value);
    if (Number.isNaN(val) || val <= 0) {
      $("targetInput").value = state.targetAvg.toFixed(2);
      return;
    }
    const clamped = Math.min(20, Math.max(6, val));
    const changed = Math.abs(clamped - state.targetAvg) >= 0.001;
    state.targetAvg = clamped;
    $("targetInput").value = clamped.toFixed(2);
    if (changed) {
      savePrefs();
      renderOrGeneratePlan(false);
    } else if (forceRun) {
      renderOrGeneratePlan(true);
    }
  }

  // 修改目标数字时不在输入过程中实时触发，仅在失焦(blur)或按回车(Enter)确认修改完后重算一次
  $("targetInput").addEventListener("blur", () => commitTargetInput(false));
  $("targetInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("targetInput").blur();
    }
  });

  $("hideRestEmptyToggle").addEventListener("change", (e) => {
    state.hideRestEmpty = e.target.checked;
    savePrefs();
    if (state.currentData) {
      renderDailyTableRows(state.currentData.records, state.currentData.stats);
    }
  });

  $("customNoteInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      renderOrGeneratePlan(true);
    }
  });
  $("askAiPlanBtn").addEventListener("click", () => commitTargetInput(true));
  $("loadYearlyBtn").addEventListener("click", handleLoadYearly);
  $("aiYearlyReviewBtn").addEventListener("click", () => {
    if (!state.yearlyCache) return;
    const summaryStr = state.yearlyCache
      .map((r) => `${r.year}-${String(r.month).padStart(2, "0")}: ${r.stats.kpiAvg.toFixed(2)}`)
      .join("；");
    switchTab("assistant");
    handleSendChat(`这是我今年各月的考勤值汇总：${summaryStr}。请帮我做一个简短的年度考勤趋势复盘与节奏建议。`);
  });

  $("toggleChatHistoryBtn")?.addEventListener("click", () => {
    renderChatHistoryList();
    $("chatHistoryDrawer")?.classList.toggle("hidden");
  });

  $("newChatBtn")?.addEventListener("click", () => {
    startNewChatSession();
  });

  // 事件委托：支持 AI 回复中的 HTML 代码块一键「新标签页预览 / 下载 .html / 复制代码」
  $("chatMessages")?.addEventListener("click", async (e) => {
    const btn = e.target.closest?.(".md-code-btn[data-code-action]");
    if (!btn) return;
    const box = btn.closest(".md-code-box");
    const rawCode = box?.querySelector("code")?.textContent || "";
    if (!rawCode) return;
    const action = btn.dataset.codeAction;

    const ensureFullHtml = (code) => {
      if (/^\s*(<!doctype|<html)/i.test(code)) return code;
      return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/><title>白泽预览</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;max-width:780px;margin:28px auto;padding:0 16px;color:#1e293b;line-height:1.75;}</style></head><body>${code}</body></html>`;
    };

    if (action === "preview") {
      const blob = new Blob([ensureFullHtml(rawCode)], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      window.open(url, "_blank", "noopener");
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      trackEvent("ai_html_preview", "code_block");
    } else if (action === "download") {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, "0");
      const fname = `白泽产出_${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}.html`;
      const blob = new Blob([ensureFullHtml(rawCode)], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      trackEvent("ai_html_download", "code_block");
    } else if (action === "copy") {
      try {
        await bridgeCopyText(rawCode);
        const old = btn.textContent;
        btn.textContent = "✓ 已复制";
        setTimeout(() => {
          btn.textContent = old;
        }, 1500);
      } catch {}
    }
  });

  $("clearAllChatsBtn")?.addEventListener("click", async () => {
    state.chatSessions = [];
    state.activeChatId = null;
    state.chatHistory = [];
    await storageSet(STORAGE_KEY_CHAT_SESSIONS, []).catch(() => {});
    renderChatMessagesFromHistory();
    renderChatHistoryList();
    $("chatHistoryDrawer")?.classList.add("hidden");
  });

  $("toggleKeyVisBtn").addEventListener("click", () => {
    const inp = $("cfgApiKey");
    const isPwd = inp.type === "password";
    inp.type = isPwd ? "text" : "password";
    $("toggleKeyVisBtn").textContent = isPwd ? "隐藏密钥" : "显示密钥";
  });

  $("sendChatBtn").addEventListener("click", () => handleSendChat());
  $("chatInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSendChat();
    }
  });

  const voiceBtn = $("voiceInputBtn");
  if (voiceBtn) {
    let mediaRecorder = null;
    let voiceChunks = [];
    let voiceStream = null;
    const resetVoiceBtn = () => {
      voiceBtn.classList.remove("recording");
      voiceBtn.disabled = false;
      voiceBtn.textContent = "🎙️";
      voiceBtn.title = "语音输入（点击开始/停止录音）";
    };
    voiceBtn.addEventListener("click", async () => {
      if (mediaRecorder && mediaRecorder.state === "recording") {
        mediaRecorder.stop();
        return;
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
        alert("当前浏览器环境不支持麦克风录音");
        return;
      }
      try {
        voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        voiceChunks = [];
        const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? "audio/webm;codecs=opus"
          : MediaRecorder.isTypeSupported("audio/webm")
            ? "audio/webm"
            : "";
        mediaRecorder = mimeType ? new MediaRecorder(voiceStream, { mimeType }) : new MediaRecorder(voiceStream);
        mediaRecorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) voiceChunks.push(ev.data);
        };
        mediaRecorder.onstop = async () => {
          if (voiceStream) {
            voiceStream.getTracks().forEach((t) => t.stop());
            voiceStream = null;
          }
          const blob = new Blob(voiceChunks, { type: mediaRecorder?.mimeType || "audio/webm" });
          mediaRecorder = null;
          if (blob.size < 200) {
            resetVoiceBtn();
            return;
          }
          voiceBtn.classList.remove("recording");
          voiceBtn.disabled = true;
          voiceBtn.textContent = "⏳";
          try {
            const res = await transcribeVoice(blob, { lang: "zh" });
            const text = String(res?.text || "").trim();
            if (text) {
              const inp = $("chatInput");
              inp.value = inp.value ? `${inp.value.trim()} ${text}` : text;
              inp.focus();
              trackEvent("ai_asr_input", state.activeToolId || "ai_chat");
            }
          } catch (err) {
            alert(`语音识别失败：${err?.message || "请重试"}`);
          } finally {
            resetVoiceBtn();
          }
        };
        mediaRecorder.start();
        voiceBtn.classList.add("recording");
        voiceBtn.textContent = "⏹";
        voiceBtn.title = "录音中，点击停止并转文字";
      } catch (err) {
        if (voiceStream) {
          voiceStream.getTracks().forEach((t) => t.stop());
          voiceStream = null;
        }
        resetVoiceBtn();
        alert(`无法访问麦克风：${err?.message || "请检查浏览器权限"}`);
      }
    });
  }

  $("openSettingsBtn").addEventListener("click", () => openSettingsModal());
  $("closeSettingsBtn").addEventListener("click", () => $("settingsModal").classList.add("hidden"));

  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = LLM_PRESETS[btn.dataset.preset];
      if (p) {
        $("cfgBaseUrl").value = p.baseUrl;
        if (!$("cfgModel").value) $("cfgModel").value = p.model;
      }
    });
  });

  $("testLlmBtn").addEventListener("click", async () => {
    const st = $("cfgTestStatus");
    st.className = "test-status";
    st.textContent = "正在测试模型接口连通性...";
    st.classList.remove("hidden");
    const t0 = performance.now();
    try {
      const reply = await testLlmConnection({
        baseUrl: $("cfgBaseUrl").value.trim(),
        apiKey: $("cfgApiKey").value.trim(),
        model: $("cfgModel").value.trim(),
      });
      const costMs = Math.round(performance.now() - t0);
      st.className = "test-status ok";
      st.textContent = `✓ 连通测试成功！响应：${reply} (延迟 ${costMs}ms)`;
    } catch (err) {
      st.className = "test-status err";
      st.textContent = `✕ 连接失败：${err.message}`;
    }
  });

  $("resetBuiltInAiBtn").addEventListener("click", async () => {
    state.llmConfig = await saveLlmConfig({ baseUrl: "", apiKey: "", model: "" });
    updateAiPill();
    $("settingsModal").classList.add("hidden");
    if (state.currentData?.isCurrentMonth) renderOrGeneratePlan(false);
  });

  $("saveLlmBtn").addEventListener("click", async () => {
    state.llmConfig = await saveLlmConfig({
      baseUrl: $("cfgBaseUrl").value,
      apiKey: $("cfgApiKey").value,
      model: $("cfgModel").value,
    });
    updateAiPill();
    $("settingsModal").classList.add("hidden");
    if (state.currentData?.isCurrentMonth) {
      renderOrGeneratePlan(false);
    }
  });

  onBeisenAuthChanged(({ removed }) => {
    if (removed) {
      enterLoggedOutState();
    } else {
      syncAttendance();
    }
  });

  onContextAction((payload) => {
    const sel = String(payload?.text || "").trim();
    if (!sel) return;
    switchTab("assistant");
    handleSendChat(`请帮我清晰解释或总结我在网页中选中的这段内容：\n\n${sel}`);
  });

  $("closeUnlockBtn")?.addEventListener("click", closeUnlockModal);
  $("unlockSoftBtn")?.addEventListener("click", async () => {
    if (!activeUnlockTool) return;
    const tool = activeUnlockTool;
    await unlockToolLocally(tool.id, Number(tool.unlockConfig?.ttlDays) || 0, "wechat_soft");
    trackEvent("tool_unlock_ok", tool.id, { mode: "wechat_soft" });
    closeUnlockModal();
    selectTool(tool.id);
  });
  $("unlockCodeSubmitBtn")?.addEventListener("click", async () => {
    if (!activeUnlockTool) return;
    const tool = activeUnlockTool;
    const tip = $("unlockStatusTip");
    const btn = $("unlockCodeSubmitBtn");
    btn.disabled = true;
    tip.classList.add("hidden");
    try {
      await verifyUnlockCode(tool.id, $("unlockCodeInput").value);
      trackEvent("tool_unlock_ok", tool.id, { mode: "wechat_code" });
      closeUnlockModal();
      selectTool(tool.id);
    } catch (err) {
      tip.className = "test-status err";
      tip.textContent = `❌ ${err.message}`;
      tip.classList.remove("hidden");
    } finally {
      btn.disabled = false;
    }
  });
  $("unlockSponsorBtn")?.addEventListener("click", async () => {
    if (!activeUnlockTool) return;
    const tool = activeUnlockTool;
    const url = tool.unlockConfig?.sponsorUrl;
    if (url) window.open(url, "_blank", "noopener");
    await unlockToolLocally(tool.id, Number(tool.unlockConfig?.ttlDays) || 7, "sponsor_click");
    trackEvent("tool_unlock_ok", tool.id, { mode: "sponsor_click" });
    closeUnlockModal();
    selectTool(tool.id);
  });

  window.addEventListener("message", (ev) => {
    const msg = ev.data || {};
    if (msg.type === "SWITCH_TAB") switchTab(msg.tab);
    if (msg.type === "OPEN_LLM_MODAL") openSettingsModal(msg.tip || null);
    if (msg.type === "CLOSE_LLM_MODAL") $("settingsModal").classList.add("hidden");
    if (msg.type === "TOGGLE_MOCK_LOGOUT") {
      state.mockLoggedOut = !state.mockLoggedOut;
      if (state.mockLoggedOut) {
        switchTab("attendance");
        enterLoggedOutState();
      } else {
        syncAttendance();
      }
    }
  });
}

let bootAppVersion = null;
let lastHotUpdateCheckAt = 0;

async function checkAndApplyHotUpdate(force = false) {
  const now = Date.now();
  if (!force && now - lastHotUpdateCheckAt < 30_000) return;
  lastHotUpdateCheckAt = now;
  try {
    const resp = await fetch(`./version.json?t=${now}`, { cache: "no-store" });
    if (!resp.ok) return;
    const data = await resp.json();
    if (!data?.appVersion) return;
    if (!bootAppVersion) {
      bootAppVersion = data.appVersion;
      return;
    }
    if (data.appVersion !== bootAppVersion) {
      // 避免打断用户正在输入的文字
      const activeId = document.activeElement?.id || "";
      const isTyping =
        (activeId === "chatInput" && $("chatInput")?.value.trim()) ||
        (activeId === "customNoteInput" && $("customNoteInput")?.value.trim());
      if (!isTyping) {
        window.location.reload();
      }
    }
  } catch {}
}

function startAutoHotUpdateWatcher() {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") checkAndApplyHotUpdate(false);
  });
  window.addEventListener("focus", () => checkAndApplyHotUpdate(false));
  setInterval(() => checkAndApplyHotUpdate(false), 90_000);
}

let activeUnlockTool = null;
let unlockSoftTimer = null;

function closeUnlockModal() {
  if (unlockSoftTimer) {
    clearInterval(unlockSoftTimer);
    unlockSoftTimer = null;
  }
  activeUnlockTool = null;
  $("unlockModal")?.classList.add("hidden");
}

function openUnlockModal(tool) {
  trackEvent("tool_unlock_open", tool.id, { mode: tool.accessMode });
  activeUnlockTool = tool;
  const cfg = tool.unlockConfig || {};
  $("unlockModalTitle").textContent = `🔓 解锁「${tool.title}」`;
  $("unlockModalHint").textContent = cfg.hint || "完成下方简单步骤即可立即解锁本工具。";
  const tip = $("unlockStatusTip");
  tip.classList.add("hidden");
  tip.textContent = "";

  const isWechat = tool.accessMode === "wechat_soft" || tool.accessMode === "wechat_code";
  $("unlockQrBox").classList.toggle("hidden", !isWechat);
  if (isWechat) {
    $("unlockQrImg").src = cfg.qrUrl || "./icon.png";
    $("unlockQrCaption").textContent = cfg.accountName
      ? `微信扫码关注「${cfg.accountName}」`
      : "微信扫码关注支持作者";
  }

  $("unlockCodeGroup").classList.toggle("hidden", tool.accessMode !== "wechat_code");
  $("unlockCodeInput").value = "";

  const softBtn = $("unlockSoftBtn");
  const codeBtn = $("unlockCodeSubmitBtn");
  const sponsorBtn = $("unlockSponsorBtn");
  softBtn.classList.toggle("hidden", tool.accessMode !== "wechat_soft");
  codeBtn.classList.toggle("hidden", tool.accessMode !== "wechat_code");
  sponsorBtn.classList.toggle("hidden", tool.accessMode !== "sponsor_click");

  if (unlockSoftTimer) {
    clearInterval(unlockSoftTimer);
    unlockSoftTimer = null;
  }
  if (tool.accessMode === "wechat_soft") {
    let left = Math.max(0, Number(cfg.waitSeconds ?? 5));
    if (left > 0) {
      softBtn.disabled = true;
      softBtn.textContent = `请先扫码关注（${left}s 后可解锁）`;
      unlockSoftTimer = setInterval(() => {
        left -= 1;
        if (left <= 0) {
          clearInterval(unlockSoftTimer);
          unlockSoftTimer = null;
          softBtn.disabled = false;
          softBtn.textContent = "✅ 我已关注，立即解锁";
        } else {
          softBtn.textContent = `请先扫码关注（${left}s 后可解锁）`;
        }
      }, 1000);
    } else {
      softBtn.disabled = false;
      softBtn.textContent = "✅ 我已关注，立即解锁";
    }
  } else if (tool.accessMode === "sponsor_click") {
    sponsorBtn.textContent = cfg.buttonText || "🎁 点击支持并解锁";
  }

  $("unlockModal").classList.remove("hidden");
}

function renderToolbox() {
  const grid = $("toolboxGrid");
  if (!grid) return;
  grid.innerHTML = TOOL_REGISTRY.map((tool) => {
    const unlocked = isToolUnlocked(tool);
    const isCurrent = tool.id === state.activeToolId;
    const statusHtml = isCurrent
      ? `<span class="tool-active-pill">使用中</span>`
      : tool.accessMode !== "free" && !unlocked
      ? `<span class="badge badge-lock">🔒</span>`
      : "";
    return `
      <div class="tool-tile ${isCurrent ? "active-tile" : ""}" data-tool-id="${tool.id}">
        <div class="tool-tile-top">
          <div class="tool-icon-box" style="background:${tool.accentBg || "#eff6ff"};">${tool.icon}</div>
          ${statusHtml}
        </div>
        <div class="tool-tile-title">${tool.title}</div>
        <p>${tool.shortDesc || tool.desc}</p>
      </div>
    `;
  }).join("");

  grid.querySelectorAll(".tool-tile[data-tool-id]").forEach((tile) => {
    tile.addEventListener("click", () => {
      const tool = TOOL_REGISTRY.find((t) => t.id === tile.dataset.toolId);
      if (!tool) return;
      if (isToolUnlocked(tool)) {
        selectTool(tool.id);
      } else {
        openUnlockModal(tool);
      }
    });
  });
}

function bindAuthorQrEvents() {
  const drawer = $("authorQrDrawer");
  const img = $("authorQrImg");
  const title = $("authorQrTitle");
  const sub = $("authorQrSub");
  const btns = document.querySelectorAll(".author-qr-btn[data-qr]");
  if (!drawer || !btns.length) return;

  const QR_MAP = {
    mp: {
      src: "./assets/qr-wechat-mp.jpg",
      title: "公众号：ailearning小帮手",
      sub: "微信扫码关注 · AI 实战干货与新功能首发",
    },
    wx: {
      src: "./assets/qr-wechat-personal.jpg",
      title: "作者个人微信（fangxiao）",
      sub: "微信扫码添加 · 问题反馈与新需求交流",
    },
  };

  let activeKey = "";
  btns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.qr;
      if (activeKey === key) {
        activeKey = "";
        drawer.classList.add("hidden");
        btns.forEach((b) => b.classList.remove("active"));
        return;
      }
      activeKey = key;
      const cfg = QR_MAP[key];
      if (!cfg) return;
      img.src = cfg.src;
      title.textContent = cfg.title;
      sub.textContent = cfg.sub;
      drawer.classList.remove("hidden");
      btns.forEach((b) => b.classList.toggle("active", b.dataset.qr === key));
    });
  });
}

async function checkShellCompatibility() {
  try {
    const [shellInfo, verResp] = await Promise.all([
      detectShell(),
      fetch(`./version.json?t=${Date.now()}`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
    ]);
    if (verResp?.appVersion) {
      bootAppVersion = verResp.appVersion;
      setAnalyticsAppVersion(verResp.appVersion);
    }
    if (shellInfo && verResp?.minShellVersion) {
      if (compareSemver(shellInfo.shellVersion, verResp.minShellVersion) < 0) {
        const bar = $("shellUpgradeBar");
        $("shellUpgradeText").textContent = `🔔 新功能需升级插件壳至 v${verResp.minShellVersion}（当前 v${shellInfo.shellVersion}）`;
        if (verResp.downloadUrl) $("shellUpgradeLink").href = verResp.downloadUrl;
        bar.classList.remove("hidden");
      }
    }
  } catch {}
}

async function init() {
  initMonthPicker();
  initYearlySelector();
  // 并行读取本地偏好、解锁状态与 LLM 配置，避免串行 postMessage 阻塞首屏
  const [, , loadedLlm] = await Promise.all([
    loadPrefs(),
    loadUnlockedTools(),
    loadLlmConfig(),
  ]);
  state.llmConfig = loadedLlm;
  updateAiPill();
  renderNavTabs();
  renderAiAssistantForTool(true);
  renderToolbox();
  bindAuthorQrEvents();
  initWebTableTool({
    getLlmConfig: () => state.llmConfig,
    renderMarkdown,
  });
  initBrowserMgrTool({
    getLlmConfig: () => state.llmConfig,
  });
  initStepRecorderTool({
    getLlmConfig: () => state.llmConfig,
    switchTab,
  });
  initHaifuTool();
  initVacationTab({
    getState: () => state,
    getLlmConfig: () => state.llmConfig,
    renderMarkdown,
    onRefresh: () => syncAttendance(),
  });
  kbClipperApi = initKbClipper();
  bindEvents();

  const initialTab = state.activeTab || getActiveTool().defaultTab;
  const needAttendanceNow = initialTab === "attendance" || initialTab === "yearly" || initialTab === "vacation";
  // 先渲染当前工具首屏骨架，立刻通知薄壳收起 loading 遮罩
  if (needAttendanceNow) {
    state.attendanceLoading = true;
    switchTab(initialTab, false);
    state.attendanceLoading = false;
  } else {
    switchTab(initialTab, false);
  }
  if (IS_IN_IFRAME) {
    try {
      window.parent.postMessage({ type: "APP_READY" }, "*");
    } catch {}
  }

  // 非关键初始化全部移到后台并行执行，绝不阻塞首屏
  fetchBuiltInAiStatus()
    .then(() => updateAiPill())
    .catch(() => {});
  loadChatSessions().catch(() => {});
  checkShellCompatibility()
    .then(() => initAnalytics(bootAppVersion || "1.0.10"))
    .then(() => trackEvent("app_open", state.activeTab))
    .catch(() => {});
  setTimeout(() => loadExternalAnalyticsSdk(), 1500);

  if ("serviceWorker" in navigator) {
    // 不在 controllerchange 时强制整页 reload，避免更新后重开出现二次闪烁刷新
    navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).catch(() => {});
  }
  startAutoHotUpdateWatcher();

  if (needAttendanceNow) {
    await syncAttendance();
  }
}

init();
