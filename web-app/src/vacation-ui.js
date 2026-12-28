/**
 * 白泽 · 北森「🏖️ 休假」专属面板控制器
 * 核心功能：
 *   1. 自动同步北森实时假期余额（上期结转年假 / 当年年假 / 海尔年假 / 调休假等）
 *   2. 海尔专属规则防作废诊断（当年年假自动结转，但海尔年假须在休完当年年假后且 12/31 前休完，否则作废）
 *   3. 2026~2027 节假日「请 X 休 Y」高性价比拼假日历
 *   4. AI 一键生成专属休假方案（联动公司考勤值规则：请假 >= 2h 按全天免计不入 D）
 */

import { streamChatCompletion } from "./services/llm.js";
import { trackEvent } from "./services/analytics.js";

const $ = (id) => document.getElementById(id);

const HOLIDAY_WINDOWS = [
  {
    id: "2026-12-xmas",
    name: "12月年底清假窗口",
    endDate: "2026-12-31",
    holidaySpan: "12/26(六)~12/27(日) + 1/1(五)~1/3(日)",
    tip: "12/28~12/31 连请 4 天，直连周末与元旦，请 4 休 9！",
    needDays: 4,
    totalRest: 9,
  },
  {
    id: "2027-newyear",
    name: "2027 元旦",
    endDate: "2027-01-03",
    holidaySpan: "2027/01/01(五) ~ 01/03(日) 连休 3 天",
    tip: "12/31(四) 或 01/04(一) 请 1 天 → 拼出 4 天小长假",
    needDays: 1,
    totalRest: 4,
  },
  {
    id: "2027-spring",
    name: "2027 春节",
    endDate: "2027-02-12",
    holidaySpan: "2027/02/06(除夕) ~ 02/12(初六) 预计连休 7~8 天",
    tip: "节前 02/04~02/05 请 2 天，或节后请 2 天 → 轻松拼出 10~11 天超长假",
    needDays: 2,
    totalRest: 11,
  },
  {
    id: "2027-qingming",
    name: "2027 清明节",
    endDate: "2027-04-05",
    holidaySpan: "2027/04/03(六) ~ 04/05(一) 连休 3 天",
    tip: "04/06~04/09 请 4 天连下周末 → 请 4 休 9",
    needDays: 4,
    totalRest: 9,
  },
  {
    id: "2027-labor",
    name: "2027 劳动节",
    endDate: "2027-05-05",
    holidaySpan: "2027/05/01 ~ 05/05 预计连休 5 天",
    tip: "节后请 2~3 天连周末 → 请 3 休 9",
    needDays: 3,
    totalRest: 9,
  },
  {
    id: "2027-dragon",
    name: "2027 端午节",
    endDate: "2027-06-11",
    holidaySpan: "2027/06/09(三) ~ 06/11(五) 预计连休 3 天",
    tip: "06/07~06/08 请 2 天连前后周末 → 请 2 休 7",
    needDays: 2,
    totalRest: 7,
  },
];

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function countRemainingWorkdaysInYear() {
  const now = new Date();
  const y = now.getFullYear();
  const cur = new Date(y, now.getMonth(), now.getDate());
  const end = new Date(y, 11, 31);
  let wd = 0;
  const d = new Date(cur);
  while (d <= end) {
    const dow = d.getDay();
    if (dow >= 1 && dow <= 5) wd++;
    d.setDate(d.getDate() + 1);
  }
  return wd;
}

function getUpcomingHolidayWindows() {
  const todayStr = new Date().toISOString().slice(0, 10);
  const upcoming = HOLIDAY_WINDOWS.filter((h) => h.endDate >= todayStr);
  return upcoming.length ? upcoming.slice(0, 4) : HOLIDAY_WINDOWS.slice(-3);
}

export function initVacationTab({ getState, getLlmConfig, renderMarkdown, onRefresh }) {
  $("vacRefreshBtn")?.addEventListener("click", () => onRefresh());
  $("vacGenPlanBtn")?.addEventListener("click", () => handleGenerateVacationPlan(getState, getLlmConfig, renderMarkdown));
  $("toggleVacRecordsBtn")?.addEventListener("click", () => {
    const body = $("vacRecordsBodyWrap");
    const arrow = $("vacRecordsArrow");
    if (!body) return;
    const nowHidden = body.classList.toggle("hidden");
    if (arrow) arrow.textContent = nowHidden ? "展开 ▾" : "收起 ▴";
  });
}

export function renderVacationView(state) {
  const bal = state.vacationBalances;
  const grid = $("vacBalanceGrid");
  const alertBox = $("vacHaierAlert");
  const calBox = $("vacHolidayList");
  const recBox = $("vacRecordsList");
  if (!grid) return;

  // 1. 假期余额卡片
  if (!bal) {
    grid.innerHTML = `<div class="empty-hint" style="grid-column:1/-1;padding:12px;">请先登录北森并同步考勤，即可自动读取实时假期余额。</div>`;
    alertBox.classList.add("hidden");
  } else {
    const extraNonZero = (bal.items || []).filter(
      (x) => x.days > 0 && x.name !== "年假" && !x.name.includes("海尔") && !x.name.includes("家长会")
    );
    const cards = [
      {
        label: "当年年假（未休结转）",
        val: `${bal.currentAnnual} 天`,
        sub: bal.carryoverAnnual > 0 ? `含上期结转 ${bal.carryoverAnnual} 天` : "未休完自动转明年",
        cls: "vac-card-blue",
      },
      {
        label: "海尔年假（当年清零）",
        val: `${bal.haierAnnual} 天`,
        sub: bal.haierAnnual > 0 ? "须先休完当年年假" : "当前已休完/无余额",
        cls: bal.haierAnnual > 0 ? "vac-card-warn" : "vac-card-ok",
      },
    ];
    if ((bal.parentMeetingLeave || 0) > 0) {
      cards.push({
        label: "学生家长会假（当年清零）",
        val: `${bal.parentMeetingLeave} 天`,
        sub: "12/31 前过期，建议优先使用",
        cls: "vac-card-warn",
      });
    }
    for (const ex of extraNonZero) {
      const unit = ex.unit === "次" ? "次" : "天";
      cards.push({
        label: ex.name,
        val: `${ex.days} ${unit}`,
        sub: (ex.remainLabels || []).join(" · ") || "可用余额",
        cls: "vac-card-ok",
      });
    }
    grid.innerHTML = cards
      .map(
        (c) => `<div class="vac-kpi-card ${c.cls}">
          <div class="vac-kpi-label">${escHtml(c.label)}</div>
          <div class="vac-kpi-val">${escHtml(c.val)}</div>
          <div class="vac-kpi-sub">${escHtml(c.sub)}</div>
        </div>`
      )
      .join("");

    // 2. 年底清零假期防作废诊断（海尔年假 + 学生家长会假）
    const remWd = countRemainingWorkdaysInYear();
    const totalToSaveHaier = Number((bal.currentAnnual + bal.haierAnnual).toFixed(2));
    const pmDays = bal.parentMeetingLeave || 0;
    const warnings = [];
    if (bal.haierAnnual > 0) {
      if (bal.currentAnnual > 0) {
        warnings.push(
          `• <strong>海尔年假（${bal.haierAnnual} 天）</strong>：须先休完 <strong>${bal.currentAnnual} 天当年年假</strong>才能休（12/31 前合计需休 <strong>${totalToSaveHaier} 天</strong>），否则海尔年假年底作废；未休年假可结转明年。`
        );
      } else {
        warnings.push(
          `• <strong>海尔年假（${bal.haierAnnual} 天）</strong>：当年年假已清完，请在 12/31 前休掉海尔年假，避免年底作废。`
        );
      }
    }
    if (pmDays > 0) {
      warnings.push(
        `• <strong>学生家长会假（${pmDays} 天）</strong>：同样为当年有效，12/31 后清零过期，建议年底前优先安排使用。`
      );
    }

    alertBox.classList.remove("hidden");
    if (warnings.length > 0) {
      alertBox.className = "alert-banner";
      alertBox.innerHTML = `<strong>⚠️ 年底防作废提醒（距年底余 ${remWd} 个工作日）：</strong><br/>${warnings.join("<br/>")}`;
    } else {
      alertBox.className = "modal-info-banner";
      alertBox.style.marginBottom = "0";
      alertBox.innerHTML = `✅ 当前无即将作废的假期；剩余 <strong>${bal.currentAnnual} 天</strong>当年年假未休完会自动结转到下一年。`;
    }
  }

  // 3. 节假日拼假日历
  if (calBox) {
    const upcoming = getUpcomingHolidayWindows();
    calBox.innerHTML = upcoming
      .map(
        (h) => `<div class="approval-row">
          <div class="approval-row-main">
            <div class="approval-row-title">🗓️ ${escHtml(h.name)} · <span style="color:#2563eb;">请 ${h.needDays} 休 ${h.totalRest}</span></div>
            <div class="approval-row-sub">${escHtml(h.holidaySpan)}</div>
            <div class="approval-row-sub" style="color:#334155;">💡 ${escHtml(h.tip)}</div>
          </div>
        </div>`
      )
      .join("");
  }

  // 4. 近期休假记录（默认折叠，有审批中单据时在折叠条亮标）
  if (recBox) {
    const vacs = (state.vacations || []).slice(0, 8);
    const pendingVac = vacs.filter((v) => v.isPending).length;
    const pBadge = $("vacPendingBadge");
    if (pBadge) {
      if (pendingVac > 0) {
        pBadge.textContent = `${pendingVac} 条审批中`;
        pBadge.classList.remove("hidden");
      } else {
        pBadge.classList.add("hidden");
      }
    }
    if (!vacs.length) {
      recBox.innerHTML = `<div class="empty-hint" style="padding:12px;">暂无休假申请记录</div>`;
    } else {
      recBox.innerHTML = vacs
        .map((v) => {
          const stCls = v.isPending ? "badge-warn" : v.isApproved ? "badge-ok" : "badge-danger";
          return `<div class="approval-row">
            <div class="approval-row-main">
              <div class="approval-row-title">🏖️ ${escHtml(v.typeName)}${v.duration ? ` (${escHtml(v.duration)})` : ""}</div>
              <div class="approval-row-sub">${escHtml(v.startTime)} ~ ${escHtml(v.stopTime)}</div>
            </div>
            <span class="badge ${stCls}">${escHtml(v.status)}</span>
          </div>`;
        })
        .join("");
    }
  }
}

export function buildVacationAiContext(state) {
  const bal = state.vacationBalances;
  const remWd = countRemainingWorkdaysInYear();
  const upcoming = getUpcomingHolidayWindows()
    .map((h) => `- ${h.name}（${h.holidaySpan}）：${h.tip}`)
    .join("\n");

  if (!bal) {
    return `当前尚未同步到北森假期余额。年底剩余工作日：${remWd} 天。\n近期拼假窗口：\n${upcoming}`;
  }
  const totalSave = Number((bal.currentAnnual + bal.haierAnnual).toFixed(2));
  const pmDays = bal.parentMeetingLeave || 0;
  const otherLeaves = (bal.items || [])
    .filter((x) => x.days > 0 && x.name !== "年假" && !x.name.includes("海尔") && !x.name.includes("家长会") && !x.name.includes("调休"))
    .map((x) => `${x.name} ${x.days}${x.unit === "次" ? "次" : "天"}${x.remainLabels?.length ? `(${x.remainLabels.join("/")})` : ""}`);
  const otherText = otherLeaves.length > 0 ? `，其余可用假期：${otherLeaves.join("，")}` : "";
  return [
    `【北森实时假期余额】：当年年假 ${bal.currentAnnual} 天（上期结转 ${bal.carryoverAnnual} 天），海尔年假 ${bal.haierAnnual} 天，学生家长会假 ${pmDays} 天，调休假 ${bal.compLeave} 天${otherText}。`,
    `【公司专属休假规则】：当年年假未休完会自动结转到下一年；但海尔年假必须在当年 12/31 前休完，且前提是先休完当年年假才能休海尔年假；学生家长会假同样是当年 12/31 过期作废（如有余额需优先安排使用）。当前年底剩余工作日 ${remWd} 天，若想保住海尔年假，12/31 前需合计休满 ${totalSave} 天。`,
    `【考勤联动规则】：单日请假 >= 2 小时按全天免计（不计入月考勤分母 D），当前用户目标考勤值为 ${(state.targetAvg || 11.0).toFixed(2)}。`,
    `【近期节假日拼假窗口】：\n${upcoming}`,
  ].join("\n");
}

async function handleGenerateVacationPlan(getState, getLlmConfig, renderMarkdown) {
  const state = getState();
  const out = $("vacAiPlanOutput");
  const btn = $("vacGenPlanBtn");
  const note = ($("vacCustomNote")?.value || "").trim();
  out.classList.remove("hidden");
  out.innerHTML = `<p style="color:#64748b;">🤖 正在结合你的实时假期余额、海尔假规则与节假日历生成休假计划...</p>`;
  btn.disabled = true;
  trackEvent("vacation_ai_plan", note ? "custom" : "auto");

  try {
    const ctx = buildVacationAiContext(state);
    const messages = [
      {
        role: "system",
        content:
          "你是精准务实的职场休假规划师『白泽』。请严格基于用户的真实北森余额与海尔规则，用清晰的 Markdown 给出两套对比方案：\n" +
          "1. **方案 A（零浪费保海尔年假）**：优先用完当年年假+海尔年假的具体日期建议与拼假连休天数；\n" +
          "2. **方案 B（工作忙·少请假结转）**：明确说明结转明年天数与放弃海尔年假的得失；\n" +
          "3. **考勤值影响提示**：简述请假对当月考勤目标值的影响（请假 >=2h 免计不进分母 D，无需补工时）。\n" +
          "内容简洁直观，控制在 260 字以内。\n\n" +
          ctx,
      },
      {
        role: "user",
        content: note
          ? `我的个人想法/约束：「${note}」。请结合我的实时假期余额生成休假方案。`
          : "请结合我的实时年假、海尔年假余额和近期节假日，帮我生成最优休假计划。",
      },
    ];
    await streamChatCompletion(getLlmConfig(), messages, (chunk) => {
      out.innerHTML = renderMarkdown(chunk);
    });
  } catch (err) {
    out.innerHTML = `<p style="color:#dc2626;">⚠️ 生成失败：${escHtml(err.message)}</p>`;
  } finally {
    btn.disabled = false;
  }
}
