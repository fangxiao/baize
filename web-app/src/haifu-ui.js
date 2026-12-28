/**
 * 白泽 · 海付助手 UI 控制器
 * 登录后自动识别当前所在部门，拉取部门全员近 7 天（或自定义区间）工时投入矩阵
 */

import {
  HAIFU_LOGIN_URL,
  HaifuAuthError,
  getPresetDateRange,
  countWeekdays,
  fetchHaifuCurrentUser,
  fetchHaifuPersonMatrix,
  fetchHaifuEffortReport,
  getAideaPresetDateRange,
  fetchHaifuAideaProgressByRange,
  buildDeptAideaSummary,
  buildCompetitionMonthList,
  fetchHaifuCompetitionMultiMonth,
  extractDeptHierarchy,
  detectUserDepartment,
  aggregateHaifuTeamData,
} from "./services/haifu.js";
import {
  bridgeStorageGet,
  bridgeStorageSet,
  bridgeCopyText,
  bridgeReloadMatchingTab,
} from "./services/bridge-client.js";
import { fetchBeisenTeamAttendance } from "./services/beisen.js";
import { llmComplete } from "./services/llm.js";
import { trackEvent } from "./services/analytics.js";

const STORAGE_KEY_HAIFU_PREF = "baize_haifu_pref_v1";
const STORAGE_KEY_AIDEA_TARGETS = "baize_haifu_aidea_targets_v1";

const hfState = {
  inited: false,
  loading: false,
  loadedOnce: false,
  lastSyncedAt: 0,
  lastSsoReloadAt: 0,
  keepaliveTimer: null,
  authPollTimer: null,
  needAuth: false,
  currentUser: null,
  rawRows: [],
  hierarchy: { dept2List: [], dept3ByDept2: {} },
  startDate: "",
  endDate: "",
  activePreset: "7d",
  dept2: "",
  dept3: "",
  autoDetectedHint: "",
  search: "",
  sortMode: "asc", // "asc" | "desc" | "name"
  viewMode: "members", // "members" | "cc"
  activeSubTab: "workload", // "workload" | "aidea"
  hasTeam: false,
  scopeMode: "team", // "team" | "self"
  effortReport: null,
  beisenTeam: null,
  beisenNote: "",
  aiAnalysisKey: "",
  aiAnalysisLoading: false,
  aiAnalysis: null, // { summary: string, byName: Map<name, { verdict, reason }> }
  lastAgg: null,
  aideaStartDate: "",
  aideaEndDate: "",
  aideaTarget: 2,
  aideaLoading: false,
  aideaData: null,
  lastAideaSummary: null,
  compStartMonth: "",
  compEndMonth: "",
  compLoading: false,
  compData: null,
  compSelectedTeamId: "",
  lastCompSeries: [],
  compAiKey: "",
  compAiLoading: false,
  compAiText: "",
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(msg) {
  const el = $("haifuToast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add("hidden"), 2400);
}

async function saveHaifuPref() {
  try {
    await bridgeStorageSet(STORAGE_KEY_HAIFU_PREF, {
      dept2: hfState.dept2,
      dept3: hfState.dept3,
      sortMode: hfState.sortMode,
    });
  } catch {}
}

function renderDeptSelectors() {
  const d2Sel = $("haifuDept2Select");
  const d3Sel = $("haifuDept3Select");
  if (!d2Sel || !d3Sel) return;

  const { dept2List, dept3ByDept2 } = hfState.hierarchy;
  d2Sel.innerHTML =
    `<option value="">全部二级部门</option>` +
    dept2List.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join("");
  d2Sel.value = dept2List.includes(hfState.dept2) ? hfState.dept2 : "";

  const d3List = hfState.dept2
    ? dept3ByDept2[hfState.dept2] || []
    : Array.from(new Set(Object.values(dept3ByDept2).flat())).sort((a, b) => a.localeCompare(b, "zh-CN"));

  d3Sel.innerHTML =
    `<option value="">全部三级部门 (${d3List.length})</option>` +
    d3List.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join("");
  d3Sel.value = d3List.includes(hfState.dept3) ? hfState.dept3 : "";
}

function renderUserBanner() {
  const banner = $("haifuUserBanner");
  if (!banner) return;
  if (!hfState.currentUser) {
    banner.classList.add("hidden");
    return;
  }
  const u = hfState.currentUser;
  const who = [u.userName, u.empNo].filter(Boolean).join(" · ") || "已登录海付";
  const scopeLabel = [hfState.dept2 || "全部部门", hfState.dept3 || ""].filter(Boolean).join(" / ");
  banner.innerHTML = `
    <span class="hf-user-who">👤 ${escapeHtml(who)}</span>
    <span class="hf-user-dept">${escapeHtml(scopeLabel)}${hfState.autoDetectedHint ? ` · ${escapeHtml(hfState.autoDetectedHint)}` : ""}</span>
  `;
  banner.classList.remove("hidden");
}

function buildMemberAnalysisSentence(m) {
  const aiItem = hfState.aiAnalysis?.byName?.get(m.empName);
  if (aiItem && aiItem.reason) {
    const clsMap = {
      reasonable: "reason-ok",
      normal: "reason-ok",
      over: "reason-over",
      under: "reason-warn",
      attention: "reason-info",
    };
    return {
      cls: clsMap[aiItem.verdict] || "reason-info",
      text: `✨ AI 分析：${aiItem.reason}`,
    };
  }

  const att = m.officialAttDay;
  const inp = m.officialInputDay;
  const lv = m.leaveDays;
  const ab = m.absentDays;
  const lvDet = m.leaveDetails?.length ? `（${m.leaveDetails.join("、")}）` : "";
  const abDet = m.beisen?.absentDetails?.length ? `（${m.beisen.absentDetails.join("、")}）` : "";

  if (m.level === "over") {
    return {
      cls: "reason-over",
      text: `🚨 疑似多填：区间应出勤 ${att} 天，北森已审批休假 ${lv} 天${lvDet}，但海付仍录入 ${inp.toFixed(2)} 天（${m.attendanceRate.toFixed(0)}%），请核对休假当天是否误填工时。`,
    };
  }

  if (!m.haifuStatusNormal) {
    if (lv > 0 && inp + lv >= att - 0.5) {
      return {
        cls: "reason-ok",
        text: `💡 异常合理：区间工作日应填 ${att} 天，因北森已审批休假 ${lv} 天${lvDet}，实际应填 ${m.adjustedExpected} 天、海付已填 ${inp.toFixed(2)} 天。`,
      };
    }
    if (ab > 0 || m.hasAbsent) {
      const hint = m.isHaierGroup
        ? "海尔集团编可能是集团休假未同步，也可能是漏打卡，建议确认"
        : "北森无请假单，建议确认是漏打卡、漏提休假还是少填工时";
      return {
        cls: "reason-info",
        text: `📋 待核实：海付录入 ${inp.toFixed(2)}/${att} 天，北森有 ${ab > 0 ? `${ab} 天` : ""}缺卡/缺勤${abDet}（${hint}）。`,
      };
    }
    if (m.hasLeave && lv === 0) {
      return {
        cls: "reason-info",
        text: `💡 待核实：海付录入 ${inp.toFixed(2)}/${att} 天，北森查到同期有已审批休假记录。`,
      };
    }
    const lvPart = lv > 0 ? `，扣除已审批休假 ${lv} 天${lvDet}后仍应填 ${m.adjustedExpected} 天` : "";
    const diff = Math.max(0, Math.round((m.adjustedExpected - inp) * 100) / 100);
    return {
      cls: "reason-warn",
      text: `⚠️ 疑似漏填：区间工作日应填 ${att} 天${lvPart}，海付当前仅填 ${inp.toFixed(2)} 天（差 ${diff} 天），建议提醒核对补填。`,
    };
  }

  if (ab > 0 || m.hasAbsent) {
    const hint = m.isHaierGroup
      ? "若是漏打卡则工时正常，若是集团休假未同步则需核对工时"
      : "若是漏打卡则工时正常，若是未提休假则需核对工时";
    return {
      cls: "reason-info",
      text: `📋 待核实：海付已填满 ${inp.toFixed(2)}/${att} 天，但北森有 ${ab > 0 ? `${ab} 天` : ""}缺卡/缺勤${abDet}（${hint}）。`,
    };
  }
  return null;
}

function renderAiSummaryBox() {
  const box = $("haifuAiSummaryBox");
  if (!box) return;
  if (hfState.needAuth || !hfState.lastAgg?.members?.length) {
    box.classList.add("hidden");
    return;
  }
  if (hfState.aiAnalysisLoading) {
    box.innerHTML = `<div class="hf-ai-summary-head"><span>✨ AI 工时核查中...</span></div><div>正在结合海付官方出勤率与北森休假记录进行智能交叉核对...</div>`;
    box.classList.remove("hidden");
    return;
  }
  if (hfState.aiAnalysis?.summary) {
    box.innerHTML = `
      <div class="hf-ai-summary-head">
        <span>✨ AI 工时核查结论（仅作分析，不改海付原值）</span>
        <button type="button" class="hf-ai-rerun-btn" id="haifuAiRerunBtn">重新分析</button>
      </div>
      <div>${escapeHtml(hfState.aiAnalysis.summary)}</div>
    `;
    box.classList.remove("hidden");
    $("haifuAiRerunBtn")?.addEventListener("click", () => {
      if (hfState.lastAgg) runHaifuAiAnalysis(hfState.lastAgg, true);
    });
    return;
  }
  box.classList.add("hidden");
}

async function runHaifuAiAnalysis(agg, force = false) {
  if (!agg || !agg.members || agg.members.length === 0) return;
  const scopeKey = `${hfState.startDate}|${hfState.endDate}|${hfState.dept2}|${hfState.dept3}|${agg.members.length}|${hfState.beisenTeam?.memberCount || 0}`;
  if (!force && hfState.aiAnalysisKey === scopeKey && (hfState.aiAnalysis || hfState.aiAnalysisLoading)) {
    return;
  }
  hfState.aiAnalysisKey = scopeKey;
  hfState.aiAnalysisLoading = true;
  renderAiSummaryBox();

  const memberPayload = agg.members.slice(0, 35).map((m) => ({
    emp_name: m.empName,
    emp_category: m.empCategory, // "海尔集团编" | "消金编" | "外包编"
    haifu_attendance_day: m.officialAttDay,
    haifu_input_day: m.officialInputDay,
    haifu_attendance_rate: `${m.attendanceRate.toFixed(1)}%`,
    haifu_status: m.haifuStatusText,
    beisen_approved_leave_days: m.leaveDays,
    beisen_approved_leave_details: m.leaveDetails || [],
    beisen_missing_punch_or_absence_days: m.absentDays,
    beisen_missing_punch_dates: m.beisen?.absentDetails || [],
    beisen_outward_days: m.beisen?.outwardDays || 0,
    beisen_business_days: m.beisen?.businessDays || 0,
  }));

  const sysPrompt =
    "你是研发团队工时与考勤交叉核查助手。你只做客观分析，绝不篡改海付原始数据，输出文案中严禁出现“旷工”二字（统一称为“缺卡/缺勤”）。\n" +
    "公司业务背景（非常重要）：\n" +
    "- beisen_approved_leave_days 是北森已审批请假单，100% 确认为休假；\n" +
    "- beisen_missing_punch_or_absence_days 是北森无请假单的缺卡/缺勤记录，绝不能直接等同于休假！即使是「海尔集团编」，也可能是真的漏打卡，也可能是集团休假未同步到北森；\n" +
    "核查规则：\n" +
    "1. 正常满勤：海付状态正常且北森无休假、无缺卡/缺勤，verdict='normal'。\n" +
    "2. 合理异常：海付异常，且 beisen_approved_leave_days（已审批休假）恰好解释少填天数，verdict='reasonable'。\n" +
    "3. 疑似多填/冲突：beisen_approved_leave_days>0 但海付仍填满100%（海付+已审批休假>应出勤），verdict='over'，明确指出休假却仍填满工时不合理。\n" +
    "4. 待核实缺卡/缺勤：存在 beisen_missing_punch_or_absence_days>0 时，不要武断定性为休假或漏填，verdict='attention'，温和说明“可能是漏打卡或集团休假未同步(海尔集团编)/漏提请假(非集团编)，建议核实”。\n" +
    "5. 疑似漏填：海付异常且无北森休假/缺卡记录可解释，verdict='under'，指出差额建议核对补填。\n" +
    "严格只输出合法 JSON：{\"summary\":\"55字以内团队总评\",\"items\":[{\"emp_name\":\"姓名\",\"verdict\":\"reasonable|under|over|attention|normal\",\"reason\":\"38字以内一句话分析\"}]}";

  const userPrompt = `统计区间：${hfState.startDate} ~ ${hfState.endDate}（部门：${hfState.dept2 || "全部"}/${hfState.dept3 || "全部"}）\n团队成员数据：\n${JSON.stringify(memberPayload)}`;

  try {
    const res = await llmComplete({
      system: sysPrompt,
      prompt: userPrompt,
      response_format: "json_object",
      temperature: 0.2,
      max_tokens: 1200,
      model_tier: "fast",
    });
    if (hfState.aiAnalysisKey !== scopeKey) return;
    let parsed = res?.parsed_json && typeof res.parsed_json === "object" ? res.parsed_json : null;
    if (!parsed && res?.content) {
      let raw = String(res.content).trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      const s = raw.indexOf("{");
      const e = raw.lastIndexOf("}");
      if (s >= 0 && e > s) raw = raw.slice(s, e + 1);
      parsed = JSON.parse(raw);
    }
    const byName = new Map();
    if (Array.isArray(parsed?.items)) {
      for (const it of parsed.items) {
        if (it?.emp_name && it?.reason) {
          byName.set(String(it.emp_name).trim(), {
            verdict: String(it.verdict || "attention").trim(),
            reason: String(it.reason).trim(),
          });
        }
      }
    }
    hfState.aiAnalysis = {
      summary: String(parsed?.summary || "").trim(),
      byName,
    };
  } catch {
    if (hfState.aiAnalysisKey === scopeKey) {
      hfState.aiAnalysis = null;
    }
  } finally {
    if (hfState.aiAnalysisKey === scopeKey) {
      hfState.aiAnalysisLoading = false;
      renderDashboard();
    }
  }
}

function renderDashboard() {
  const authBox = $("haifuAuthCard");
  const mainBox = $("haifuMainBody");
  if (!authBox || !mainBox) return;

  if (hfState.needAuth) {
    authBox.classList.remove("hidden");
    mainBox.classList.add("hidden");
    return;
  }
  authBox.classList.add("hidden");
  mainBox.classList.remove("hidden");

  renderUserBanner();
  const isSelfMode = hfState.scopeMode === "self";
  $("haifuDeptRow")?.classList.toggle("hidden", isSelfMode);
  $("haifuSortSelect")?.classList.toggle("hidden", isSelfMode);
  $("haifuSearchInput")?.classList.toggle("hidden", isSelfMode);
  $("haifuCopyRemindBtn")?.classList.toggle("hidden", isSelfMode);
  $("haifuExportCsvBtn")?.classList.toggle("hidden", isSelfMode);
  $("haifuOpenFillBtn")?.classList.toggle("hidden", !isSelfMode);

  // 无北森下级团队的普通员工显示「仅看自己 / 看本部门」轻量切换
  const scopeSwitch = $("haifuScopeSwitch");
  const listTitle = $("haifuListTitle");
  if (scopeSwitch && listTitle) {
    scopeSwitch.classList.toggle("hidden", hfState.hasTeam);
    listTitle.classList.toggle("hidden", !hfState.hasTeam);
    scopeSwitch.querySelectorAll("[data-hf-scope]").forEach((b) => {
      b.classList.toggle("active", b.dataset.hfScope === hfState.scopeMode);
    });
  }

  const expectedDays = countWeekdays(hfState.startDate, hfState.endDate);
  const agg = aggregateHaifuTeamData(hfState.rawRows, {
    dept2: hfState.dept2,
    dept3: hfState.dept3,
    search: hfState.search,
    expectedDays,
    sortMode: hfState.sortMode,
    beisenTeam: hfState.beisenTeam,
    effortReport: hfState.effortReport,
    onlySelfEmpNo: isSelfMode ? hfState.currentUser?.empNo || "" : "",
    onlySelfName: isSelfMode ? hfState.currentUser?.userName || "" : "",
  });
  hfState.lastAgg = agg;
  renderAiSummaryBox();

  const statusEl = $("haifuStatusHint");
  if (statusEl && !hfState.loading) {
    const bsPart = isSelfMode
      ? "个人工时自查模式"
      : hfState.beisenNote
        ? hfState.beisenNote
        : "";
    statusEl.textContent = `统计区间：${hfState.startDate} ~ ${hfState.endDate}${bsPart ? ` · ${bsPart}` : ""}`;
  }

  if (isSelfMode) {
    const me = agg.members[0] || null;
    $("haifuKpiLabel1").textContent = "海付出勤率";
    $("haifuKpiLabel2").textContent = "海付录入";
    $("haifuKpiLabel3").textContent = "应出勤";
    $("haifuKpiLabel4").textContent = "海付状态";
    $("haifuKpiCount").textContent = me ? `${me.attendanceRate.toFixed(0)}%` : "--";
    $("haifuKpiTotal").textContent = me ? `${me.officialInputDay.toFixed(2)} 天` : "0 天";
    $("haifuKpiAvg").textContent = me ? `${me.officialAttDay} 天` : `${expectedDays} 天`;
    $("haifuKpiLow").textContent = me ? me.haifuStatusText : "无记录";
    $("haifuKpiLowSub").textContent = me ? (me.haifuStatusNormal ? "填报已达标" : "请关注填报情况") : "区间未查到本人记录";
  } else {
    $("haifuKpiLabel1").textContent = "团队人数";
    $("haifuKpiLabel2").textContent = "总投入";
    $("haifuKpiLabel3").textContent = "人均工时";
    $("haifuKpiLabel4").textContent = "工时偏低";
    $("haifuKpiCount").textContent = `${agg.stats.memberCount} 人`;
    $("haifuKpiTotal").textContent = `${agg.stats.totalWorkload.toFixed(2)} 天`;
    $("haifuKpiAvg").textContent = `${agg.stats.avgWorkload.toFixed(2)} 天`;
    $("haifuKpiLow").textContent = `${agg.stats.lowCount} 人`;
    $("haifuKpiLowSub").textContent = agg.stats.exactDaily
      ? `参考 ${expectedDays}d · 已扣休假 ${agg.stats.totalLeaveDays}d`
      : `参考满额 ${expectedDays} 工作日 (<${agg.stats.lowThreshold}d)`;
  }
  if ($("haifuCardSubWorkload")) {
    $("haifuCardSubWorkload").textContent = isSelfMode
      ? agg.members[0]
        ? `出勤 ${agg.members[0].attendanceRate.toFixed(0)}%`
        : "个人自查"
      : `${agg.stats.memberCount}人 · 偏低${agg.stats.lowCount}`;
  }

  const listEl = $("haifuResultList");
  if (!listEl) return;

  if (!agg.members.length) {
    listEl.innerHTML = `<div class="empty-hint">当前筛选条件下暂无团队成员工时数据</div>`;
    return;
  }

  listEl.innerHTML = agg.members
    .map((m) => {
      const badgeCls =
        m.level === "low"
          ? "hf-badge-low"
          : m.level === "high"
            ? "hf-badge-high"
            : m.level === "leave_uncertain"
              ? "hf-badge-leave"
              : "hf-badge-ok";
      const badgeText =
        m.level === "ok_leave"
          ? `${m.totalWorkload.toFixed(2)}天 + 休${m.leaveDays}天`
          : m.level === "low" && m.leaveDays > 0
            ? `${m.totalWorkload.toFixed(2)}天 (休${m.leaveDays}天仍差${m.gapDays}d)`
            : `${m.totalWorkload.toFixed(2)} 天`;
      const badgeHint =
        m.level === "low"
          ? "扣除休假后仍偏低"
          : m.level === "high"
            ? "高负荷"
            : m.level === "ok_leave"
              ? "含北森休假后达标"
              : m.level === "leave_uncertain"
                ? "区间内有北森休假"
                : "正常";

      const bsTags = [];
      if (m.beisen) {
        if (m.leaveDays > 0) {
          const det = m.beisen.leaveDetails?.length ? ` (${m.beisen.leaveDetails.join("、")})` : "";
          bsTags.push(`<span class="hf-bs-tag leave">🌴 已审批休假 ${m.leaveDays}天${escapeHtml(det)}</span>`);
        } else if (m.hasLeave) {
          bsTags.push(`<span class="hf-bs-tag leave">🌴 区间内有已审批休假</span>`);
        }
        if (m.absentDays > 0) {
          const adet = m.beisen.absentDetails?.length ? ` (${m.beisen.absentDetails.join("、")})` : "";
          const label = m.isHaierGroup ? "待确认·缺卡/集团休假" : "待确认·缺卡/缺勤";
          bsTags.push(`<span class="hf-bs-tag amber">📋 ${label} ${m.absentDays}天${escapeHtml(adet)}</span>`);
        } else if (m.hasAbsent) {
          const label = m.isHaierGroup ? "待确认·缺卡/集团休假" : "待确认·缺卡/缺勤";
          bsTags.push(`<span class="hf-bs-tag amber">📋 区间内有${label}</span>`);
        }
        if (m.beisen.outwardDays > 0) {
          bsTags.push(`<span class="hf-bs-tag info">🚗 公出 ${m.beisen.outwardDays}天</span>`);
        }
        if (m.beisen.businessDays > 0) {
          bsTags.push(`<span class="hf-bs-tag info">✈️ 出差 ${m.beisen.businessDays}天</span>`);
        }
      }

      // 严格保留海付官方状态与出勤率原值，绝不篡改
      const statusCls = m.haifuStatusNormal ? "hf-badge-ok" : "hf-badge-low";
      const statusText = m.haifuStatusText;
      const rateCls = !m.haifuStatusNormal ? "rate-high" : m.attendanceRate < 95 ? "rate-mid" : "rate-ok";
      const rateTitle = `海付官方出勤率：录入 ${m.officialInputDay.toFixed(2)} 天 / 应出勤 ${m.officialAttDay} 天`;
      const tagsHtml = m.items
        .map(
          (it) =>
            `<span class="hf-cc-tag">${escapeHtml(it.ccPath)} <strong>${it.workload.toFixed(2)}d</strong></span>`
        )
        .join("");
      const analysis = buildMemberAnalysisSentence(m);
      const analysisHtml = analysis
        ? `<div class="hf-analysis-line ${analysis.cls}">${escapeHtml(analysis.text)}</div>`
        : "";
      return `
        <div class="hf-member-card ${m.level === "low" ? "is-low" : ""}">
          <div class="hf-member-top">
            <div class="hf-member-id">
              <strong>${escapeHtml(m.empName)}</strong>
              <span class="hf-emp-no">${escapeHtml(m.empNo)}</span>
              <span class="hf-dept-pill">${escapeHtml(m.dept3)}</span>
            </div>
            <div class="hf-member-metrics">
              <span class="hf-rate-pill ${rateCls}" title="${rateTitle}">出勤 ${m.attendanceRate.toFixed(0)}% (${m.officialInputDay.toFixed(2)}/${m.officialAttDay}d)</span>
              <div class="hf-workload-badge ${statusCls}" title="${badgeHint}">
                ${statusText}
              </div>
            </div>
          </div>
          ${bsTags.length ? `<div class="hf-bs-row">${bsTags.join("")}</div>` : ""}
          ${analysisHtml}
          <div class="hf-member-tags">${tagsHtml}</div>
        </div>
      `;
    })
    .join("");
}

function setLoading(loading, text = "同步海付工时中...") {
  hfState.loading = loading;
  const btn = $("haifuRefreshBtn");
  const statusEl = $("haifuStatusHint");
  if (btn) {
    btn.disabled = loading;
    btn.textContent = loading ? "同步中..." : "↻ 刷新同步";
  }
  if (statusEl) {
    statusEl.textContent = loading ? text : `统计区间：${hfState.startDate} ~ ${hfState.endDate}`;
  }
}

function stopHaifuAuthPolling() {
  if (hfState.authPollTimer) {
    clearInterval(hfState.authPollTimer);
    hfState.authPollTimer = null;
  }
  $("haifuAuthPollingTip")?.classList.add("hidden");
}

function startHaifuAuthPolling() {
  $("haifuAuthPollingTip")?.classList.remove("hidden");
  if (hfState.authPollTimer) return;
  hfState.authPollTimer = setInterval(() => {
    const panel = $("panel-haifu_team");
    if (!panel || panel.classList.contains("hidden")) {
      stopHaifuAuthPolling();
      return;
    }
    if (!hfState.needAuth) {
      stopHaifuAuthPolling();
      return;
    }
    if (!hfState.loading) {
      refreshHaifuData(true, true);
    }
  }, 3000);
}

export async function refreshHaifuData(isInitialAuto = false, silent = false) {
  if (hfState.loading) return;
  const startDate = $("haifuStartDate")?.value || hfState.startDate;
  const endDate = $("haifuEndDate")?.value || hfState.endDate;
  if (!startDate || !endDate || startDate > endDate) {
    if (!silent) showToast("请选择有效的开始和结束日期");
    return;
  }
  hfState.startDate = startDate;
  hfState.endDate = endDate;
  if (!silent) {
    hfState.needAuth = false;
    setLoading(true, "正在同步海付登录态与团队工时...");
  } else {
    hfState.loading = true;
  }

  try {
    const dateRangeCode = hfState.activePreset === "7d" ? "01" : "custom";
    const [userInfo, rows, effortReport, bsRes] = await Promise.all([
      fetchHaifuCurrentUser(),
      fetchHaifuPersonMatrix(startDate, endDate, dateRangeCode),
      fetchHaifuEffortReport(startDate, endDate, dateRangeCode).catch(() => null),
      fetchBeisenTeamAttendance(startDate, endDate).catch((err) => ({
        ok: false,
        error: err?.message || "未登录北森",
      })),
    ]);
    hfState.currentUser = userInfo;
    hfState.rawRows = rows;
    hfState.effortReport = effortReport;
    hfState.hierarchy = extractDeptHierarchy(rows);
    hfState.beisenTeam = bsRes?.ok ? bsRes : null;
    hfState.hasTeam = Boolean(bsRes?.ok && bsRes?.memberCount > 0);
    if (isInitialAuto) {
      hfState.scopeMode = hfState.hasTeam ? "team" : "self";
    }
    hfState.beisenNote = bsRes?.ok
      ? bsRes.summaryNote
      : `北森考勤未同步（${bsRes?.error || "请先登录北森"}）`;
    hfState.loadedOnce = true;
    hfState.needAuth = false;
    hfState.lastSyncedAt = Date.now();
    stopHaifuAuthPolling();

    // 首次加载时，自动定位我负责的部门（优先按北森「我的下级」成员反推，其次按本人工号/姓名）
    if (isInitialAuto || (!hfState.dept2 && !hfState.dept3)) {
      const detected = detectUserDepartment(userInfo, rows, hfState.beisenTeam);
      const saved = await bridgeStorageGet(STORAGE_KEY_HAIFU_PREF).catch(() => null);
      if (detected.dept2 && (!saved || !saved.dept2)) {
        hfState.dept2 = detected.dept2;
        hfState.dept3 = detected.dept3;
        hfState.autoDetectedHint = detected.matchedBy === "beisen_team" ? "已自动锁定我负责的部门" : "已自动匹配你的部门";
      } else if (saved && (saved.dept2 || saved.dept3)) {
        const validD2 = !saved.dept2 || hfState.hierarchy.dept2List.includes(saved.dept2);
        hfState.dept2 = validD2 ? saved.dept2 || "" : detected.dept2 || "";
        hfState.dept3 = validD2 ? saved.dept3 || "" : detected.dept3 || "";
        hfState.autoDetectedHint =
          saved.dept2 === detected.dept2 && saved.dept3 === detected.dept3
            ? detected.matchedBy === "beisen_team"
              ? "已自动锁定我负责的部门"
              : "已自动匹配你的部门"
            : "";
      } else if (detected.dept2) {
        hfState.dept2 = detected.dept2;
        hfState.dept3 = detected.dept3;
        hfState.autoDetectedHint = detected.matchedBy === "beisen_team" ? "已自动锁定我负责的部门" : "已自动匹配你的部门";
      }
    }

    renderDeptSelectors();
    renderDashboard();
    if (hfState.activeSubTab === "aidea" && hfState.aideaData) {
      renderAideaDashboard();
    }
    if (hfState.lastAgg?.members?.length) {
      runHaifuAiAnalysis(hfState.lastAgg, false);
    }
    trackEvent("haifu_sync_ok", hfState.dept3 || hfState.dept2 || "all", {
      days: `${startDate}_${endDate}`,
      rows: rows.length,
    });
  } catch (err) {
    if (err instanceof HaifuAuthError || err?.isAuthError) {
      // 若浏览器里已开着海付标签页但登录态刚过期，3 分钟内自动静默刷新一次海付页尝试触发企业 SSO 无感续期
      const canTrySso =
        !silent &&
        !String(err?.message || "").includes("保持标签页开启") &&
        Date.now() - (hfState.lastSsoReloadAt || 0) > 180000;
      if (canTrySso) {
        hfState.lastSsoReloadAt = Date.now();
        const rl = await bridgeReloadMatchingTab("https://hf.haierxj.com/").catch(() => null);
        if (rl?.reloaded) {
          setLoading(true, "检测到海付登录态过期，正在自动尝试 SSO 无感续期...");
          setTimeout(() => {
            hfState.loading = false;
            refreshHaifuData(isInitialAuto, true);
          }, 3500);
          return;
        }
      }
      hfState.needAuth = true;
      const authTip = $("haifuAuthErrMsg");
      if (authTip) authTip.textContent = err.message;
      renderDashboard();
      startHaifuAuthPolling();
    } else if (!silent) {
      showToast(`同步失败：${err?.message || "请检查内网连接"}`);
    }
  } finally {
    setLoading(false);
  }
}

function handleCopyLowReminder() {
  const agg = hfState.lastAgg;
  if (!agg) return;
  const scope = [hfState.dept2, hfState.dept3].filter(Boolean).join("-") || "团队";
  if (!agg.lowMembers.length) {
    showToast("🎉 当前团队全员工时均达参考标准，无需催填！");
    return;
  }
  const lines = [
    `【${scope}工时提醒】统计周期 ${hfState.startDate} ~ ${hfState.endDate}（参考工作日 ${agg.stats.expectedDays} 天${agg.stats.exactDaily ? "，已自动扣减北森休假" : ""}）`,
    `以下 ${agg.lowMembers.length} 位同学扣除休假后已填工时仍偏低，麻烦确认是否有漏填：`,
    ...agg.lowMembers.map((m) => {
      const leavePart = m.leaveDays > 0 ? `，北森休假 ${m.leaveDays} 天` : "";
      return `- ${m.empName}（${m.empNo}）：海付已填 ${m.totalWorkload.toFixed(2)} 天${leavePart}（差约 ${m.gapDays} 天）`;
    }),
  ];
  const text = lines.join("\n");
  bridgeCopyText(text)
    .then(() => {
      showToast(`已复制 ${agg.lowMembers.length} 人低工时提醒文案`);
      trackEvent("haifu_copy_remind", String(agg.lowMembers.length));
    })
    .catch(() => showToast("复制失败，请重试"));
}

function handleExportCsv() {
  const agg = hfState.lastAgg;
  if (!agg || !agg.members.length) {
    showToast("暂无可导出的数据");
    return;
  }
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const header = ["工号", "姓名", "二级部门", "三级部门", "在岗状态", "应出勤(天)", "海付录入(天)", "海付出勤率(%)", "海付状态", "北森休假(天)", "休假明细", "业务线投入明细"];
  const rows = agg.members.map((m) => [
    m.empNo,
    m.empName,
    m.dept2,
    m.dept3,
    m.empStatus,
    String(m.officialAttDay),
    m.officialInputDay.toFixed(2),
    `${m.attendanceRate.toFixed(1)}%`,
    m.haifuStatusText,
    m.offDays > 0 ? String(m.offDays) : m.hasOff ? "有休假" : "0",
    (m.offDetails || []).join(" / "),
    m.items.map((it) => `${it.ccPath}:${it.workload.toFixed(2)}d`).join(" | "),
  ]);
  const csv = "\uFEFF" + [header, ...rows].map((r) => r.map(esc).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const scope = [hfState.dept2, hfState.dept3].filter(Boolean).join("_") || "全员";
  a.href = url;
  a.download = `海付工时_${scope}_${hfState.startDate}_${hfState.endDate}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  trackEvent("haifu_export_csv", String(agg.members.length));
}

function showAideaToast(msg) {
  const el = $("haifuAideaToast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showAideaToast._timer);
  showAideaToast._timer = setTimeout(() => el.classList.add("hidden"), 2400);
}

async function saveAideaPref() {
  try {
    await bridgeStorageSet(STORAGE_KEY_AIDEA_TARGETS, {
      target: hfState.aideaTarget,
    });
  } catch {}
}

function renderAideaDashboard() {
  const listEl = $("haifuAideaList");
  if (!listEl) return;
  if (!hfState.aideaData) {
    listEl.innerHTML = `<div class="empty-hint">点击上方「刷新」加载本月 AI 需求达标情况</div>`;
    return;
  }

  const isSelf = hfState.scopeMode === "self";
  const summary = buildDeptAideaSummary({
    aideaData: hfState.aideaData,
    dept2: hfState.dept2,
    dept3: hfState.dept3,
    rawWorkloadRows: hfState.rawRows,
    onlySelfName: isSelf ? hfState.currentUser?.userName || "" : "",
  });
  hfState.lastAideaSummary = summary;

  $("haifuAideaKpiTotal").textContent = `${summary.stats.totalAiCount} 个`;
  $("haifuAideaKpiMet").textContent = `${summary.stats.metCount}/${summary.stats.totalCount}`;
  $("haifuAideaKpiRate").textContent = `${summary.stats.metRate.toFixed(0)}%`;
  $("haifuAideaKpiUnmet").textContent = `${summary.stats.unmetCount} 人`;
  if ($("haifuCardSubAidea")) {
    $("haifuCardSubAidea").textContent = `${summary.stats.totalAiCount}个 · ${summary.stats.metRate.toFixed(0)}%`;
  }

  const hintEl = $("haifuAideaStatusHint");
  if (hintEl && !hfState.aideaLoading) {
    const scope = isSelf ? "个人视图" : [hfState.dept2 || "全部二级部门", hfState.dept3 || "全部三级部门"].join(" / ");
    hintEl.textContent = `${hfState.aideaData.startDate} ~ ${hfState.aideaData.endDate} · ${scope}`;
  }

  if (!summary.members.length) {
    listEl.innerHTML = `<div class="empty-hint">当前部门暂无成员数据</div>`;
    return;
  }

  listEl.innerHTML = summary.members
    .map((m) => {
      const badgeCls = m.aiCount >= 2 ? "hf-badge-ok" : m.aiCount === 1 ? "hf-badge-high" : "hf-badge-low";
      const covPart = m.totalCount > 0 ? `总 ${m.totalCount} · AI占比 ${m.coverage.toFixed(0)}%` : "暂无需求";
      return `
        <div class="hf-member-card ${m.aiCount === 0 ? "is-low" : ""}">
          <div class="hf-member-top" style="margin-bottom:0;">
            <div class="hf-member-id">
              <strong>${escapeHtml(m.empName)}</strong>
              ${m.empNo ? `<span class="hf-emp-no">${escapeHtml(m.empNo)}</span>` : ""}
              <span class="hf-dept-pill">${escapeHtml(m.dept3)}</span>
            </div>
            <div class="hf-member-metrics">
              <span class="hf-rate-pill rate-ok">${covPart}</span>
              <div class="hf-workload-badge ${badgeCls}">AI ${m.aiCount} 个</div>
            </div>
          </div>
        </div>
      `;
    })
    .join("");
}

export async function refreshHaifuAideaData() {
  if (hfState.aideaLoading) return;
  const startDate = $("haifuAideaStartDate")?.value || hfState.aideaStartDate;
  const endDate = $("haifuAideaEndDate")?.value || hfState.aideaEndDate;
  if (!startDate || !endDate || startDate > endDate) {
    showAideaToast("请选择有效的开始和结束日期");
    return;
  }
  hfState.aideaStartDate = startDate;
  hfState.aideaEndDate = endDate;

  hfState.aideaLoading = true;
  const btn = $("haifuAideaRefreshBtn");
  const hint = $("haifuAideaStatusHint");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "加载中...";
  }
  if (hint) hint.textContent = `正在同步 ${startDate} ~ ${endDate} AI 需求达标数据...`;

  try {
    const data = await fetchHaifuAideaProgressByRange(startDate, endDate, 1);
    hfState.aideaData = data;
    renderAideaDashboard();
    trackEvent("haifu_aidea_sync", `${startDate}_${endDate}`);
  } catch (err) {
    if (err instanceof HaifuAuthError || err?.isAuthError) {
      hfState.needAuth = true;
      const authTip = $("haifuAuthErrMsg");
      if (authTip) authTip.textContent = err.message;
      renderDashboard();
      startHaifuAuthPolling();
    } else {
      showAideaToast(`拉取失败：${err?.message || "请重试"}`);
    }
  } finally {
    hfState.aideaLoading = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = "↻ 刷新";
    }
  }
}

function handleCopyAideaRemind() {
  const s = hfState.lastAideaSummary;
  if (!s) return;
  const scope = [hfState.dept2, hfState.dept3].filter(Boolean).join("-") || "团队";
  const period = `${hfState.aideaStartDate} ~ ${hfState.aideaEndDate}`;
  if (!s.unmetMembers.length) {
    showAideaToast(`🎉 ${period} 团队全员 AI 需求均已达标！`);
    return;
  }
  const lines = [
    `【${scope} AI 需求达标情况】统计周期 ${period}（当前达标率 ${s.stats.metRate.toFixed(0)}%：${s.stats.metCount}/${s.stats.totalCount}）`,
    `以下 ${s.unmetMembers.length} 位同学暂未达标，请留意推进：`,
    ...s.unmetMembers.map((m) => `- ${m.empName}`),
  ];
  bridgeCopyText(lines.join("\n"))
    .then(() => {
      showAideaToast(`已复制 ${s.unmetMembers.length} 人未达标提醒`);
      trackEvent("haifu_aidea_copy", String(s.unmetMembers.length));
    })
    .catch(() => showAideaToast("复制失败，请重试"));
}

function handleExportAideaCsv() {
  const s = hfState.lastAideaSummary;
  if (!s || !s.members.length) {
    showAideaToast("暂无可导出的数据");
    return;
  }
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const period = `${hfState.aideaStartDate}~${hfState.aideaEndDate}`;
  const header = ["统计区间", "二级部门", "三级部门", "工号", "姓名", "AI需求数", "非AI需求数", "总需求数", "AI占比(%)"];
  const rows = s.members.map((m) => [
    period,
    m.dept2,
    m.dept3,
    m.empNo,
    m.empName,
    String(m.aiCount),
    String(m.nonAiCount),
    String(m.totalCount),
    `${m.coverage.toFixed(1)}%`,
  ]);
  const csv = "\uFEFF" + [header, ...rows].map((r) => r.map(esc).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const scope = [hfState.dept2, hfState.dept3].filter(Boolean).join("_") || "全员";
  a.href = url;
  a.download = `海付AI需求达标_${scope}_${hfState.aideaStartDate}_${hfState.aideaEndDate}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  trackEvent("haifu_aidea_csv", String(s.members.length));
}

function pickDefaultCompTeam(teams) {
  if (!teams || !teams.length) return "";
  if (hfState.compSelectedTeamId && teams.some((t) => (t.teamId || t.teamName) === hfState.compSelectedTeamId)) {
    return hfState.compSelectedTeamId;
  }
  if (hfState.dept3) {
    const m3 = teams.find((t) => t.secondaryDeptName === hfState.dept3);
    if (m3) return m3.teamId || m3.teamName;
  }
  if (hfState.dept2) {
    const m2 = teams.find((t) => t.primaryDeptName === hfState.dept2);
    if (m2) return m2.teamId || m2.teamName;
  }
  return teams[0].teamId || teams[0].teamName;
}

function renderCompDashboard() {
  const listEl = $("haifuCompList");
  const sel = $("haifuCompTeamSelect");
  if (!listEl || !sel) return;
  const data = hfState.compData;
  if (!data || !data.months?.length) {
    listEl.innerHTML = `<div class="empty-hint">当前区间暂未查到已发布的敏捷小组成绩</div>`;
    return;
  }

  const teams = data.teams || [];
  hfState.compSelectedTeamId = pickDefaultCompTeam(teams);
  sel.innerHTML = teams
    .map((t) => {
      const val = t.teamId || t.teamName;
      const label = `${t.teamName}（${t.secondaryDeptName || t.primaryDeptName}）`;
      return `<option value="${escapeHtml(val)}">${escapeHtml(label)}</option>`;
    })
    .join("");
  sel.value = hfState.compSelectedTeamId;

  const series = [];
  for (const ym of data.months) {
    const recs = data.byMonth.get(ym) || [];
    const hit = recs.find((r) => (r.teamId || r.teamName) === hfState.compSelectedTeamId);
    if (hit) series.push(hit);
  }
  hfState.lastCompSeries = series;

  const hintEl = $("haifuCompStatusHint");
  const teamMeta = teams.find((t) => (t.teamId || t.teamName) === hfState.compSelectedTeamId);
  if (hintEl && !hfState.compLoading) {
    hintEl.textContent = `${teamMeta?.teamName || "敏捷小组"} · 已加载 ${series.length} 个月成绩（${data.months[0]} ~ ${data.months[data.months.length - 1]}）`;
  }

  if (!series.length) {
    listEl.innerHTML = `<div class="empty-hint">该小组在所选区间内暂无月度考核记录</div>`;
    return;
  }

  const latest = series[series.length - 1];
  const prev = series.length >= 2 ? series[series.length - 2] : null;
  const scoreDelta = prev ? Math.round((latest.totalScore - prev.totalScore) * 100) / 100 : null;
  const rankDelta = prev ? Math.round(prev.rankInTrack - latest.rankInTrack) : null; // 正数表示名次上升
  const best = series.reduce((a, b) => (b.totalScore > a.totalScore ? b : a), series[0]);
  const avgScore = Math.round((series.reduce((acc, x) => acc + x.totalScore, 0) / series.length) * 100) / 100;

  $("haifuCompKpiLatest").textContent = latest.totalScore.toFixed(2);
  $("haifuCompKpiLatestSub").textContent =
    scoreDelta === null
      ? latest.dataDate
      : `${latest.dataDate} (${scoreDelta >= 0 ? `↑+${scoreDelta.toFixed(2)}` : `↓${scoreDelta.toFixed(2)}`})`;
  $("haifuCompKpiRank").textContent = `#${Math.round(latest.rankInTrack)}/${latest.totalCount}`;
  $("haifuCompKpiRankSub").textContent =
    rankDelta === null ? "同赛道排名" : rankDelta > 0 ? `较上月升 ${rankDelta} 名` : rankDelta < 0 ? `较上月降 ${Math.abs(rankDelta)} 名` : "较上月持平";
  $("haifuCompKpiMax").textContent = best.totalScore.toFixed(2);
  $("haifuCompKpiMaxSub").textContent = best.dataDate;
  $("haifuCompKpiAvg").textContent = avgScore.toFixed(2);
  $("haifuCompKpiAvgSub").textContent = `共 ${series.length} 个月`;
  if ($("haifuCardSubComp")) {
    $("haifuCardSubComp").textContent = `第${Math.round(latest.rankInTrack)}名 · ${latest.totalScore.toFixed(1)}`;
  }

  // 直观表格对比：仅保留 3 列（月份、具体名次、总分）
  const descSeries = [...series].reverse();
  const rowsHtml = descSeries
    .map((item, idx) => {
      const prevItem = descSeries[idx + 1] || null;
      const dScore = prevItem ? Math.round((item.totalScore - prevItem.totalScore) * 100) / 100 : null;
      const dRank = prevItem ? Math.round(prevItem.rankInTrack - item.rankInTrack) : null;
      const rankTrend =
        dRank === null || dRank === 0
          ? ""
          : dRank > 0
            ? `<span class="hf-t-up">↑${dRank}</span>`
            : `<span class="hf-t-down">↓${Math.abs(dRank)}</span>`;
      const scoreTrend =
        dScore === null || dScore === 0
          ? ""
          : dScore > 0
            ? `<span class="hf-t-up">+${dScore.toFixed(2)}</span>`
            : `<span class="hf-t-down">${dScore.toFixed(2)}</span>`;
      return `
        <tr>
          <td class="hf-col-ym">${escapeHtml(item.dataDate)}</td>
          <td class="hf-col-rank"><strong>${Math.round(item.rankInTrack)}</strong></td>
          <td class="num hf-col-score"><strong>${item.totalScore.toFixed(2)}</strong>${scoreTrend}</td>
        </tr>
      `;
    })
    .join("");

  listEl.innerHTML = `
    <div class="hf-comp-table-wrap">
      <table class="hf-comp-table">
        <thead>
          <tr>
            <th>月份</th>
            <th>名次</th>
            <th class="num">总分</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;

  renderCompAiBox();
  runCompAiAnalysis(series, data, false);
}

function renderCompAiBox() {
  const box = $("haifuCompAiBox");
  if (!box) return;
  if (!hfState.lastCompSeries?.length) {
    box.classList.add("hidden");
    return;
  }
  if (hfState.compAiLoading) {
    box.innerHTML = `<div class="hf-ai-summary-head"><span>✨ AI 名次诊断中...</span></div><div>正在结合多(10%)、快(10%)、好(30%)、省(15%)、优(35%)五维权重分析当前名次原因...</div>`;
    box.classList.remove("hidden");
    return;
  }
  if (hfState.compAiText) {
    const html = escapeHtml(hfState.compAiText).replace(/\n/g, "<br/>");
    box.innerHTML = `
      <div class="hf-ai-summary-head">
        <span>✨ AI 诊断（多 · 快 · 好 · 省 · 优）</span>
        <button type="button" class="hf-ai-rerun-btn" id="haifuCompAiRerunBtn">重新分析</button>
      </div>
      <div>${html}</div>
    `;
    box.classList.remove("hidden");
    $("haifuCompAiRerunBtn")?.addEventListener("click", () => {
      if (hfState.lastCompSeries?.length && hfState.compData) {
        runCompAiAnalysis(hfState.lastCompSeries, hfState.compData, true);
      }
    });
    return;
  }
  box.classList.add("hidden");
}

async function runCompAiAnalysis(series, compData, force = false) {
  if (!series || !series.length) return;
  const latest = series[series.length - 1];
  const key = `${hfState.compSelectedTeamId}|${series.map((s) => `${s.dataDate}:${s.totalScore}`).join(",")}`;
  if (!force && hfState.compAiKey === key && (hfState.compAiText || hfState.compAiLoading)) {
    return;
  }
  hfState.compAiKey = key;
  hfState.compAiLoading = true;
  renderCompAiBox();

  // 取最新月份同赛道 Top 3 作为标杆对比
  const latestAll = compData?.byMonth?.get(latest.dataDate) || [];
  const top3 = latestAll.slice(0, 3).map((r) => ({
    teamName: r.teamName,
    rank: Math.round(r.rankInTrack),
    totalScore: r.totalScore,
    duo_bd: r.bd,
    kuai_bk: r.bk,
    hao_bh: r.bh,
    sheng_bs: r.bs,
    you_by: r.bY,
  }));

  const myHistory = series.map((r) => ({
    month: r.dataDate,
    rank: Math.round(r.rankInTrack),
    totalCount: r.totalCount,
    totalScore: r.totalScore,
    duo_bd: r.bd,
    kuai_bk: r.bk,
    hao_bh: r.bh,
    sheng_bs: r.bs,
    you_by: r.bY,
  }));

  const isSingleMonth = series.length === 1;
  const sysPrompt = isSingleMonth
    ? "你是研发效能与敏捷考核分析顾问。请严格基于真实数据，分析该敏捷小组在【当前单月】的成绩以及为什么是这个名次。\n" +
      "已知精确评分权重规则：多 10% | 快 10% | 好 30% | 省 15% | 优 35%（权重最高）。\n" +
      "输出要求：简洁直观、总字数 160~230 字，纯文本分 3 点输出，不要出现英文字段名：\n" +
      "1) 本月成绩定位：一句话点破本月为什么排在这个名次（对比同赛道前三名总分差距多少）；\n" +
      "2) 五维归因（多·快·好·省·优）：哪几项已满分稳住，哪几项扣分并拖累了多少加权分；\n" +
      "3) 下月最省力的提分突破口（1 句可执行建议）。"
    : "你是研发效能与敏捷考核分析顾问。请严格基于真实数据，分析该敏捷小组在【所选跨月区间】的成绩变化趋势与原因。\n" +
      "已知精确评分权重规则：多 10% | 快 10% | 好 30% | 省 15% | 优 35%（权重最高）。\n" +
      "输出要求：简洁直观、总字数 200~280 字，纯文本分 3 点输出，不要出现英文字段名：\n" +
      "1) 跨月整体变化：概括这几个月的总分与名次走向（哪月最高、哪月最低、整体上升还是波动下滑）；\n" +
      "2) 五维变化归因（多·快·好·省·优）：哪些维度持续稳住满分、哪些维度在月份间波动或长期丢分导致名次变化；\n" +
      "3) 后续提分建议（1~2 句可执行建议）。";

  const userPrompt = isSingleMonth
    ? `目标小组：${latest.teamName}（${latest.primaryDeptName}/${latest.secondaryDeptName}）\n考核月份：${latest.dataDate}\n本月成绩：${JSON.stringify(myHistory[0])}\n同月同赛道前3名标杆：${JSON.stringify(top3)}`
    : `目标小组：${latest.teamName}（${latest.primaryDeptName}/${latest.secondaryDeptName}）\n对比区间：${series[0].dataDate} ~ ${latest.dataDate}（共 ${series.length} 个月）\n跨月完整成绩：${JSON.stringify(myHistory)}\n最新月份(${latest.dataDate})同赛道前3名标杆：${JSON.stringify(top3)}`;

  try {
    const res = await llmComplete({
      system: sysPrompt,
      prompt: userPrompt,
      response_format: "text",
      temperature: 0.25,
      max_tokens: 600,
      model_tier: "fast",
    });
    if (hfState.compAiKey !== key) return;
    hfState.compAiText = String(res?.content || "").trim();
  } catch {
    if (hfState.compAiKey === key) {
      hfState.compAiText = "";
    }
  } finally {
    if (hfState.compAiKey === key) {
      hfState.compAiLoading = false;
      renderCompAiBox();
    }
  }
}

export async function refreshHaifuCompData() {
  if (hfState.compLoading) return;
  const startYm = $("haifuCompStartMonth")?.value || hfState.compStartMonth;
  const endYm = $("haifuCompEndMonth")?.value || hfState.compEndMonth;
  if (!startYm || !endYm || startYm > endYm) {
    const hint = $("haifuCompStatusHint");
    if (hint) hint.textContent = "请选择有效的起止月份（开始月份不能晚于结束月份）";
    return;
  }
  hfState.compStartMonth = startYm;
  hfState.compEndMonth = endYm;
  hfState.compLoading = true;
  const btn = $("haifuCompRefreshBtn");
  const hint = $("haifuCompStatusHint");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "加载中...";
  }
  if (hint) hint.textContent = `正在并发拉取 ${startYm} ~ ${endYm} 敏捷小组成绩...`;

  try {
    const data = await fetchHaifuCompetitionMultiMonth(startYm, endYm);
    hfState.compData = data;
    renderCompDashboard();
    trackEvent("haifu_comp_sync", `${startYm}_${endYm}`);
  } catch (err) {
    if (err instanceof HaifuAuthError || err?.isAuthError) {
      hfState.needAuth = true;
      const authTip = $("haifuAuthErrMsg");
      if (authTip) authTip.textContent = err.message;
      renderDashboard();
      startHaifuAuthPolling();
    } else if (hint) {
      hint.textContent = `加载失败：${err?.message || "请重试"}`;
    }
  } finally {
    hfState.compLoading = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = "↻ 刷新";
    }
  }
}

function handleExportCompCsv() {
  const series = hfState.lastCompSeries || [];
  if (!series.length) return;
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const header = ["月份", "敏捷小组", "二级部门", "三级部门", "总分", "赛道排名", "赛道总组数", "多(10%)", "快(10%)", "好(30%)", "省(15%)", "优(35%)"];
  const rows = series.map((r) => [
    r.dataDate,
    r.teamName,
    r.primaryDeptName,
    r.secondaryDeptName,
    r.totalScore.toFixed(2),
    String(Math.round(r.rankInTrack)),
    String(r.totalCount),
    r.bd.toFixed(2),
    r.bk.toFixed(2),
    r.bh.toFixed(2),
    r.bs.toFixed(2),
    r.bY.toFixed(2),
  ]);
  const csv = "\uFEFF" + [header, ...rows].map((r) => r.map(esc).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `敏捷小组成绩对比_${series[0].teamName}_${hfState.compStartMonth}_${hfState.compEndMonth}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function switchHaifuSubTab(sub) {
  hfState.activeSubTab = sub === "aidea" ? "aidea" : sub === "competition" ? "competition" : "workload";
  document.querySelectorAll("[data-hf-sub]").forEach((b) => {
    b.classList.toggle("active", b.dataset.hfSub === hfState.activeSubTab);
  });
  $("haifuWorkloadView")?.classList.toggle("hidden", hfState.activeSubTab !== "workload");
  $("haifuAideaView")?.classList.toggle("hidden", hfState.activeSubTab !== "aidea");
  $("haifuCompView")?.classList.toggle("hidden", hfState.activeSubTab !== "competition");
  if (hfState.activeSubTab === "aidea" && !hfState.aideaData && !hfState.aideaLoading && !hfState.needAuth) {
    refreshHaifuAideaData();
  } else if (hfState.activeSubTab === "aidea" && hfState.aideaData) {
    renderAideaDashboard();
  }
  if (hfState.activeSubTab === "competition" && !hfState.compData && !hfState.compLoading && !hfState.needAuth) {
    refreshHaifuCompData();
  } else if (hfState.activeSubTab === "competition" && hfState.compData) {
    renderCompDashboard();
  }
}

export async function initHaifuTool() {
  if (hfState.inited) return;
  hfState.inited = true;

  const def = getPresetDateRange("7d");
  hfState.startDate = def.startDate;
  hfState.endDate = def.endDate;
  if ($("haifuStartDate")) $("haifuStartDate").value = def.startDate;
  if ($("haifuEndDate")) $("haifuEndDate").value = def.endDate;

  const saved = await bridgeStorageGet(STORAGE_KEY_HAIFU_PREF).catch(() => null);
  if (saved?.sortMode) {
    hfState.sortMode = saved.sortMode;
    if ($("haifuSortSelect")) $("haifuSortSelect").value = saved.sortMode;
  }

  const savedAidea = await bridgeStorageGet(STORAGE_KEY_AIDEA_TARGETS).catch(() => null);
  if (savedAidea && Number(savedAidea.target) >= 1) {
    hfState.aideaTarget = Math.min(10, Math.max(1, Math.round(Number(savedAidea.target))));
  }
  const aideaDef = getAideaPresetDateRange("month");
  hfState.aideaStartDate = aideaDef.startDate;
  hfState.aideaEndDate = aideaDef.endDate;
  if ($("haifuAideaStartDate")) $("haifuAideaStartDate").value = aideaDef.startDate;
  if ($("haifuAideaEndDate")) $("haifuAideaEndDate").value = aideaDef.endDate;
  if ($("haifuAideaTarget")) $("haifuAideaTarget").value = String(hfState.aideaTarget);

  document.querySelectorAll("[data-hf-sub]").forEach((btn) => {
    btn.addEventListener("click", () => switchHaifuSubTab(btn.dataset.hfSub));
  });
  document.querySelectorAll("[data-hf-aidea-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-hf-aidea-preset]").forEach((b) => b.classList.toggle("active", b === btn));
      const range = getAideaPresetDateRange(btn.dataset.hfAideaPreset);
      hfState.aideaStartDate = range.startDate;
      hfState.aideaEndDate = range.endDate;
      if ($("haifuAideaStartDate")) $("haifuAideaStartDate").value = range.startDate;
      if ($("haifuAideaEndDate")) $("haifuAideaEndDate").value = range.endDate;
      refreshHaifuAideaData();
    });
  });
  const onAideaDateChange = () => {
    const s = $("haifuAideaStartDate")?.value;
    const e = $("haifuAideaEndDate")?.value;
    if (s && e && s <= e) {
      document.querySelectorAll("[data-hf-aidea-preset]").forEach((b) => b.classList.remove("active"));
      refreshHaifuAideaData();
    }
  };
  $("haifuAideaStartDate")?.addEventListener("change", onAideaDateChange);
  $("haifuAideaEndDate")?.addEventListener("change", onAideaDateChange);
  $("haifuAideaTarget")?.addEventListener("change", () => refreshHaifuAideaData());
  $("haifuAideaRefreshBtn")?.addEventListener("click", () => refreshHaifuAideaData());
  $("haifuAideaCopyBtn")?.addEventListener("click", handleCopyAideaRemind);
  $("haifuAideaCsvBtn")?.addEventListener("click", handleExportAideaCsv);

  const defCompMonths = buildCompetitionMonthList("last_month");
  hfState.compStartMonth = defCompMonths[0] || "";
  hfState.compEndMonth = defCompMonths[defCompMonths.length - 1] || "";
  if ($("haifuCompStartMonth")) $("haifuCompStartMonth").value = hfState.compStartMonth;
  if ($("haifuCompEndMonth")) $("haifuCompEndMonth").value = hfState.compEndMonth;

  document.querySelectorAll("[data-hf-comp-range]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-hf-comp-range]").forEach((b) => b.classList.toggle("active", b === btn));
      const ms = buildCompetitionMonthList(btn.dataset.hfCompRange);
      if (ms.length) {
        hfState.compStartMonth = ms[0];
        hfState.compEndMonth = ms[ms.length - 1];
        if ($("haifuCompStartMonth")) $("haifuCompStartMonth").value = hfState.compStartMonth;
        if ($("haifuCompEndMonth")) $("haifuCompEndMonth").value = hfState.compEndMonth;
      }
      refreshHaifuCompData();
    });
  });
  const onCompMonthChange = () => {
    const s = $("haifuCompStartMonth")?.value;
    const e = $("haifuCompEndMonth")?.value;
    if (s && e && s <= e) {
      document.querySelectorAll("[data-hf-comp-range]").forEach((b) => b.classList.remove("active"));
      refreshHaifuCompData();
    }
  };
  $("haifuCompStartMonth")?.addEventListener("change", onCompMonthChange);
  $("haifuCompEndMonth")?.addEventListener("change", onCompMonthChange);
  $("haifuCompTeamSelect")?.addEventListener("change", (e) => {
    hfState.compSelectedTeamId = e.target.value;
    renderCompDashboard();
  });
  $("haifuCompRefreshBtn")?.addEventListener("click", () => refreshHaifuCompData());
  $("haifuCompCsvBtn")?.addEventListener("click", handleExportCompCsv);

  $("haifuGoLoginBtn")?.setAttribute("href", HAIFU_LOGIN_URL);
  $("haifuRetryAuthBtn")?.addEventListener("click", () => refreshHaifuData(true));
  $("haifuRefreshBtn")?.addEventListener("click", () => refreshHaifuData(false));

  document.querySelectorAll("[data-hf-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const preset = btn.dataset.hfPreset;
      hfState.activePreset = preset;
      document.querySelectorAll("[data-hf-preset]").forEach((b) => b.classList.toggle("active", b === btn));
      const range = getPresetDateRange(preset);
      hfState.startDate = range.startDate;
      hfState.endDate = range.endDate;
      if ($("haifuStartDate")) $("haifuStartDate").value = range.startDate;
      if ($("haifuEndDate")) $("haifuEndDate").value = range.endDate;
      refreshHaifuData(false);
    });
  });

  $("haifuQueryDateBtn")?.addEventListener("click", () => {
    hfState.activePreset = "custom";
    document.querySelectorAll("[data-hf-preset]").forEach((b) => b.classList.remove("active"));
    refreshHaifuData(false);
  });

  const onCustomDateChange = () => {
    const s = $("haifuStartDate")?.value;
    const e = $("haifuEndDate")?.value;
    if (s && e && s <= e) {
      hfState.activePreset = "custom";
      document.querySelectorAll("[data-hf-preset]").forEach((b) => b.classList.remove("active"));
      refreshHaifuData(false);
    }
  };
  $("haifuStartDate")?.addEventListener("change", onCustomDateChange);
  $("haifuEndDate")?.addEventListener("change", onCustomDateChange);

  window.addEventListener("focus", () => {
    const panel = $("panel-haifu_team");
    if (panel && !panel.classList.contains("hidden") && hfState.needAuth && !hfState.loading) {
      refreshHaifuData(true, true);
    }
  });

  $("haifuDept2Select")?.addEventListener("change", (e) => {
    hfState.dept2 = e.target.value;
    const validD3 = hfState.hierarchy.dept3ByDept2[hfState.dept2] || [];
    if (hfState.dept3 && !validD3.includes(hfState.dept3)) {
      hfState.dept3 = "";
    }
    hfState.autoDetectedHint = "";
    renderDeptSelectors();
    renderDashboard();
    saveHaifuPref();
    if (hfState.lastAgg?.members?.length) {
      runHaifuAiAnalysis(hfState.lastAgg, false);
    }
  });

  $("haifuDept3Select")?.addEventListener("change", (e) => {
    hfState.dept3 = e.target.value;
    hfState.autoDetectedHint = "";
    renderDashboard();
    saveHaifuPref();
    if (hfState.lastAgg?.members?.length) {
      runHaifuAiAnalysis(hfState.lastAgg, false);
    }
  });

  $("haifuSearchInput")?.addEventListener("input", (e) => {
    hfState.search = e.target.value;
    renderDashboard();
  });

  $("haifuSortSelect")?.addEventListener("change", (e) => {
    hfState.sortMode = e.target.value;
    renderDashboard();
    saveHaifuPref();
  });

  document.querySelectorAll("[data-hf-scope]").forEach((btn) => {
    btn.addEventListener("click", () => {
      hfState.scopeMode = btn.dataset.hfScope;
      renderDashboard();
      if (hfState.lastAgg?.members?.length) {
        runHaifuAiAnalysis(hfState.lastAgg, false);
      }
    });
  });

  $("haifuCopyRemindBtn")?.addEventListener("click", handleCopyLowReminder);
  $("haifuExportCsvBtn")?.addEventListener("click", handleExportCsv);

  // 侧边栏打开期间每 15 分钟做一次同源轻量心跳，防止海付 SESSION 因空闲提前过期
  if (!hfState.keepaliveTimer) {
    hfState.keepaliveTimer = setInterval(() => {
      if (hfState.loadedOnce && !hfState.needAuth && !hfState.loading) {
        fetchHaifuCurrentUser().catch(() => {});
      }
    }, 15 * 60 * 1000);
  }
}

export function onHaifuTabActivated() {
  if (hfState.loading) return;
  const stale = !hfState.lastSyncedAt || Date.now() - hfState.lastSyncedAt > 120000;
  if (!hfState.loadedOnce || hfState.needAuth || stale) {
    refreshHaifuData(!hfState.loadedOnce, hfState.loadedOnce && !hfState.needAuth);
  }
}

export function getHaifuAiContext() {
  const agg = hfState.lastAgg;
  if (!agg || !agg.members.length) {
    return "【海付团队工时上下文】尚未加载到海付团队工时数据，请引导用户先在「团队工时」Tab 完成同步。";
  }
  const scope = [hfState.dept2 || "全部二级部门", hfState.dept3 || "全部三级部门"].join(" / ");
  const topCc = agg.ccSummary
    .slice(0, 8)
    .map((c) => `- ${c.ccPath}：${c.totalWorkload.toFixed(2)} 天（占比 ${c.ratio}%，${c.headcount} 人参与）`)
    .join("\n");
  const memberLines = agg.members
    .slice(0, 60)
    .map((m) => {
      const lv =
        m.leaveDays > 0
          ? `, 北森休假 ${m.leaveDays} 天(${(m.beisen?.leaveDetails || []).join("、")})`
          : m.hasLeave
            ? ", 北森区间有休假"
            : "";
      const tag =
        m.level === "low"
          ? `疑似漏填(差${m.gapDays}天)`
          : m.level === "high"
            ? "高负荷"
            : m.level === "ok_leave"
              ? "正常(含休假)"
              : "正常";
      return `- ${m.empName}(${m.empNo}, ${m.dept3})：海付 ${m.totalWorkload.toFixed(2)} 天${lv} [${tag}] -> ${m.items.map((it) => `${it.ccPath} ${it.workload.toFixed(2)}d`).join(", ")}`;
    })
    .join("\n");

  const aideaPart = hfState.lastAideaSummary
    ? `\n\n【${hfState.aideaStartDate} ~ ${hfState.aideaEndDate} AI 需求统计】\n总 AI 需求 ${hfState.lastAideaSummary.stats.totalAiCount} 个，覆盖人数 ${hfState.lastAideaSummary.stats.metCount}/${hfState.lastAideaSummary.stats.totalCount}（${hfState.lastAideaSummary.stats.metRate}%）\n成员明细：${hfState.lastAideaSummary.members.map((m) => `${m.empName}(AI ${m.aiCount}个/总${m.totalCount}个)`).join("、")}`
    : "";

  const compPart =
    hfState.lastCompSeries?.length
      ? `\n\n【敏捷小组跨月成绩对比（${hfState.lastCompSeries[0].teamName}）】\n` +
        hfState.lastCompSeries
          .map(
            (r) =>
              `- ${r.dataDate}：总分 ${r.totalScore.toFixed(2)}（赛道第 ${Math.round(r.rankInTrack)}/${r.totalCount} 名），多=${r.bd}, 快=${r.bk}, 好=${r.bh}, 省=${r.bs}, 优=${r.bY}`
          )
          .join("\n")
      : "";

  return [
    `【海付团队工时数据（${hfState.startDate} ~ ${hfState.endDate}）】`,
    `筛选范围：${scope}`,
    `统计概览：共 ${agg.stats.memberCount} 人，总投入 ${agg.stats.totalWorkload.toFixed(2)} 人天，人均 ${agg.stats.avgWorkload.toFixed(2)} 人天，参考工作日 ${agg.stats.expectedDays} 天，低于 ${agg.stats.lowThreshold} 天人数：${agg.stats.lowCount} 人，高于参考线人数：${agg.stats.highCount} 人。`,
    `【各业务线投入 Top】\n${topCc}`,
    `【团队成员工时明细】\n${memberLines}${aideaPart}${compPart}`,
  ].join("\n\n");
}
