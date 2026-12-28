import {
  BeisenAuthError,
  getCurrentStaffIdentity,
  fetchMonthAttendance,
  buildTargetPlanBaseline,
} from "./services/beisen.js";
import {
  LLM_PRESETS,
  storageGet,
  storageSet,
  loadLlmConfig,
  saveLlmConfig,
  isLlmConfigured,
  testLlmConnection,
  streamChatCompletion,
} from "./services/llm.js";

const STORAGE_KEY_PREFS = "beisen_helper_user_prefs";

const state = {
  activeTab: "attendance",
  identity: null,
  currentData: null,
  yearlyCache: null,
  llmConfig: null,
  targetAvg: 12.2,
  hideRestEmpty: false,
  detailsExpanded: false,
  rulesExpanded: false,
  chatHistory: [],
  authPollTimer: null,
  aiPlanDebounce: null,
  aiPlanAbortSeq: 0,
  mockLoggedOut: false,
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

/**
 * 轻量安全的 Markdown 渲染器，消除裸露的 ** 与 - 符号
 */
function renderMarkdown(rawText) {
  const lines = String(rawText || "").split(/\r?\n/);
  const html = [];
  let inUl = false;
  let inOl = false;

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

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      closeLists();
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
  closeLists();
  return html.join("");
}

async function loadPrefs() {
  const prefs = (await storageGet(STORAGE_KEY_PREFS)) || {};
  if (typeof prefs.targetAvg === "number") state.targetAvg = prefs.targetAvg;
  if (typeof prefs.hideRestEmpty === "boolean") state.hideRestEmpty = prefs.hideRestEmpty;
  $("targetInput").value = state.targetAvg.toFixed(2);
  $("hideRestEmptyToggle").checked = state.hideRestEmpty;
}

async function savePrefs() {
  await storageSet(STORAGE_KEY_PREFS, {
    targetAvg: state.targetAvg,
    hideRestEmpty: state.hideRestEmpty,
  });
}

function updateAiPill() {
  const ok = isLlmConfigured(state.llmConfig);
  $("aiStatusDot").className = `dot ${ok ? "ok" : ""}`;
  $("aiStatusText").textContent = ok ? state.llmConfig.model.slice(0, 14) : "待配置模型";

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

  $("rulesBodyWrap").classList.toggle("hidden", !state.rulesExpanded);
  $("rulesArrow").textContent = state.rulesExpanded ? "收起 ▴" : "展开 ▾";
}

function renderAttendanceView(triggerPlan = true) {
  const data = state.currentData;
  if (!data) return;
  const { stats, records, isCurrentMonth } = data;

  // 1. 异常横幅
  const banner = $("anomalyBanner");
  if (stats.anomalies.length > 0) {
    const items = stats.anomalies
      .map((r) => `• ${r.dateLabel}：${r.statusDetail || r.status}（${r.reason || "未打卡"}，未补签/请假）`)
      .join("<br/>");
    banner.innerHTML = `<strong>⚠️ 发现 ${stats.anomalies.length} 天待处理考勤异常：</strong><br/>${items}`;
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

  // 6. 底部折叠状态与每日明细表
  updateCollapseUI();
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

  box.innerHTML = `
    <p>达成目标 <strong>${state.targetAvg.toFixed(2)}</strong> 的推荐时间表：</p>
    <ul>${liHtml}</ul>
    <div class="fallback-upsell">
      <span>${extraReason || "💡 配置 AI 模型后可根据你的特殊安排灵活重排"}</span>
      <button type="button" class="link-btn" id="inlineConfigAiBtn">配置 AI 模型 →</button>
    </div>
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

  const systemRules = [
    "你是得体、专业且算术精准的职场考勤排班顾问。请严格遵守以下红线：",
    "1. 【动态推晚补偿原则（极其重要）】当用户要求“周六休息/不去”或“某天早走”时，你绝对不能照抄原方案里的 21:29 下班时间！必须将少掉的时长补偿推迟到其余工作日的下班时间上（即让其余工作日更晚下班）！请直接参考系统已算好的【纯靠工作日(周六休息)精确解】或【跨日时间平移换算率】。",
    "2. 【跨天极限说明】北森单日最晚下班打卡截止次日凌晨 02:59。如果推迟后在次日 02:59 内可达标（例如 23:30 或 次日01:20 下班），直接给出推晚后的达标下班时间；如果连熬到次日凌晨 02:59 物理极限都还不够（如需要日均 18.2h 到次日 03:10），必须先明确指出“若周六不来，剩余两天需每天熬到次日凌晨 03:00 左右（已触及打卡上限）才能到目标值”，再给出深夜如 23:30 下班能拿到的实际最高分。",
    "3. 【班次与职场红线】正常上班日建议下班时间绝不能早于 18:00；严禁主动建议通过请假保分；单日时长=下班时间-上班时间（不扣午休）。",
    "4. 【极简干净】不写“备选”，不展示公式字母(H/D/W/N)，控制在 4~5 行内。",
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
  $("beisenDot").className = "status-dot off";
  $("userBadge").textContent = "未登录北森";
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

async function syncAttendance() {
  if (state.mockLoggedOut) {
    enterLoggedOutState();
    return;
  }
  $("refreshBtn").disabled = true;
  try {
    if (!state.identity) {
      state.identity = await getCurrentStaffIdentity();
      $("beisenDot").className = "status-dot";
      $("userBadge").textContent = state.identity.staffText;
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

    const [y, m] = $("monthInput").value.split("-").map(Number);
    state.currentData = await fetchMonthAttendance(state.identity, y, m);
    renderAttendanceView(true);
  } catch (err) {
    if (err instanceof BeisenAuthError) {
      enterLoggedOutState();
    } else {
      $("anomalyBanner").textContent = `加载失败：${err.message}`;
      $("anomalyBanner").classList.remove("hidden");
    }
  } finally {
    $("refreshBtn").disabled = false;
  }
}

async function handleLoadYearly() {
  const btn = $("loadYearlyBtn");
  const box = $("yearlySummaryBox");
  btn.disabled = true;
  btn.textContent = "并发拉取中...";
  box.innerHTML = `<div class="empty-hint">正在并发拉取今年各月考勤详情，请稍候约 2~4 秒...</div>`;

  try {
    if (!state.identity) {
      state.identity = await getCurrentStaffIdentity();
    }
    const now = new Date();
    const year = now.getFullYear();
    const maxMonth = now.getMonth() + 1;
    $("yearlyTitle").textContent = `${year} 年 1~${maxMonth} 月考勤值对比`;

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
    state.yearlyCache = results;
    $("aiYearlyReviewBtn").classList.remove("hidden");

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
        const subDesc =
          stats.W > 0
            ? `满勤 ${stats.D} 天 · 周六加班 ${stats.W}h`
            : `满勤 ${stats.D} 天 · 累计 ${stats.H}h`;
        return `<div class="bar-row">
          <div><strong>${year}-${String(month).padStart(2, "0")}${isCurrentMonth ? "*" : ""}</strong></div>
          <div>
            <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
            <div style="font-size:11px;color:#64748b;margin-top:2px;">${subDesc}</div>
          </div>
          <div style="text-align:right;font-weight:700;color:#1e293b;">${stats.kpiAvg.toFixed(2)}</div>
        </div>`;
      })
      .join("");

    const yearAvg = validMonths > 0 ? (sumScore / validMonths).toFixed(2) : "0.00";
    box.innerHTML = `
      <div style="padding-bottom:8px;margin-bottom:6px;border-bottom:1px solid #e2e8f0;font-size:12.5px;">
        <strong>已结月份平均考勤值：<span style="color:#2563eb;font-size:15px;">${yearAvg}</span></strong>
      </div>
      ${rowsHtml}
    `;
  } catch (err) {
    box.innerHTML = `<div class="empty-hint">${err instanceof BeisenAuthError ? "请先登录北森后再拉取全年趋势" : "拉取失败：" + err.message}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "↻ 重新拉取";
  }
}

async function handleSendChat(prefillText = null) {
  const input = $("chatInput");
  const text = (prefillText ?? input.value).trim();
  if (!text) return;

  if (!isLlmConfigured(state.llmConfig)) {
    openSettingsModal("请先配置一次 AI 大模型，即可开启智能助手对话 👇");
    return;
  }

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
  const messages = [
    {
      role: "system",
      content:
        "你是企业研发团队内部的『效易 AI 助手』。注意单日工时=下班时间-上班时间（包含午休，切勿扣减1小时午休！）。回答请简洁直观，不要堆砌繁琐算式。\n\n" +
        buildAttendanceSystemContext(),
    },
    ...state.chatHistory.slice(-10),
  ];

  $("sendChatBtn").disabled = true;
  try {
    const reply = await streamChatCompletion(state.llmConfig, messages, (chunkText) => {
      botDiv.innerHTML = renderMarkdown(chunkText);
      container.scrollTop = container.scrollHeight;
    });
    state.chatHistory.push({ role: "assistant", content: reply });
  } catch (err) {
    botDiv.textContent = `⚠️ ${err.message}`;
  } finally {
    $("sendChatBtn").disabled = false;
  }
}

function openSettingsModal(tipMessage = null) {
  $("cfgBaseUrl").value = state.llmConfig?.baseUrl || "";
  $("cfgApiKey").value = state.llmConfig?.apiKey || "";
  $("cfgModel").value = state.llmConfig?.model || "";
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

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  ["attendance", "yearly", "assistant", "toolbox"].forEach((t) => {
    $(`panel-${t}`).classList.toggle("hidden", t !== tab);
  });
  if (tab === "attendance") {
    if (!state.identity) {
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

  $("clearChatBtn").addEventListener("click", () => {
    state.chatHistory = [];
    $("chatMessages").innerHTML = `<div class="chat-bubble assistant md-content"><p>会话已清空！你可以随时继续提问排班、请假测算或日常研发问题。</p></div>`;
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
  document.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => handleSendChat(chip.dataset.prompt));
  });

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

  if (typeof chrome !== "undefined" && chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "BEISEN_AUTH_CHANGED") {
        if (msg.removed) {
          enterLoggedOutState();
        } else {
          syncAttendance();
        }
      }
    });
  }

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

async function init() {
  initMonthPicker();
  await loadPrefs();
  state.llmConfig = await loadLlmConfig();
  updateAiPill();
  bindEvents();
  await syncAttendance();
}

init();
