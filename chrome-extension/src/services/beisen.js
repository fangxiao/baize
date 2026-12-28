/**
 * 北森 (iTalent) 接口通信与考核工时计算引擎
 * 零配置自动复用当前浏览器北森登录态 Cookie
 */

const INDEX_PAGE_URL =
  "https://cloud.italent.cn/api/v2/UI/IndexPage" +
  "?metaObjName=Attendance.AttendanceStatistics" +
  "&app=Attendance" +
  "&viewName=Attendance.AttendanceDataRecordNavView" +
  "&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D";

const EMP_TABLE_URL =
  "https://cloud.italent.cn/api/v2/UI/TableList" +
  "?viewName=Attendance.SingleObjectListView.EmpAttendanceDataList" +
  "&metaObjName=Attendance.AttendanceStatistics" +
  "&app=Attendance" +
  "&PaaS-SourceApp=Attendance" +
  "&PaaS-CurrentView=Attendance.AttendanceDataRecordNavView" +
  "&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D" +
  "&_qsrcapp=attendance";

const DETAIL_BASE_URL =
  "https://cloud.italent.cn/api/v2/UI/DetailPage" +
  "?metaObjName=Attendance.AttendanceStatistics&app=Attendance";

export class BeisenAuthError extends Error {
  constructor(message = "北森未登录或登录态已过期") {
    super(message);
    this.name = "BeisenAuthError";
  }
}

const IS_EXTENSION = typeof chrome !== "undefined" && Boolean(chrome?.runtime?.id);
let cookieRuleEnsured = false;

async function ensureExtensionCookieRule() {
  if (!IS_EXTENSION || cookieRuleEnsured) return;
  try {
    await chrome.runtime.sendMessage({ type: "ENSURE_BEISEN_COOKIES" });
    cookieRuleEnsured = true;
  } catch {}
}

async function fetchBeisenJson(url, payload = null) {
  await ensureExtensionCookieRule();
  const finalUrl = IS_EXTENSION
    ? url
    : `/api/beisen-proxy?url=${encodeURIComponent(url)}`;
  const opts = {
    method: payload ? "POST" : "GET",
    credentials: "include",
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json; charset=utf-8",
      "X-Sourced-By": "ajax",
    },
  };
  if (payload) {
    opts.body = JSON.stringify(payload);
  }
  const resp = await fetch(finalUrl, opts);
  if (resp.redirected && resp.url.includes("login.italent.cn")) {
    throw new BeisenAuthError();
  }
  if (resp.status === 401 || resp.status === 403) {
    throw new BeisenAuthError();
  }
  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new BeisenAuthError();
  }
}

/**
 * 自动识别当前浏览器登录的北森员工信息（无需人工填工号）
 */
export async function getCurrentStaffIdentity() {
  const idx = await fetchBeisenJson(INDEX_PAGE_URL);
  const sfBiz =
    idx?.sub_cmps?.active_view?.sub_cmps?.search_form?.biz_data || {};
  const staffObj = sfBiz["Attendance.AttendanceStatistics.StaffId"] || {};
  const staffId = String(staffObj.value || "");
  const staffText = String(staffObj.text || staffId);
  if (!staffId) {
    throw new BeisenAuthError("未能获取到当前登录员工 ID");
  }
  return { staffId, staffText };
}

function fmtSlashDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}/${m}/${day}`;
}

function extractLeaveHours(det, remark) {
  const mockRaw = det.MockEveryDayDetails || "";
  if (mockRaw && mockRaw !== "{}") {
    try {
      const md = JSON.parse(mockRaw);
      const hrKeys = Object.keys(md).filter((k) => k.startsWith("CustomItemHour"));
      if (hrKeys.length > 0) {
        const sum = hrKeys.reduce((acc, k) => acc + ( parseFloat(md[k]) || 0 ), 0);
        if (sum > 0) return sum;
      }
      if (md.TotalVacationDayDuration) {
        return parseFloat(md.TotalVacationDayDuration) * 8.0;
      }
    } catch {}
  }

  const bizRaw = det.BusinessRecordInfo || "";
  if (bizRaw && bizRaw !== "[]") {
    try {
      const items = JSON.parse(bizRaw);
      let total = 0;
      for (const it of items) {
        if (it.BizType === 1 && it.StartDateTime && it.StopDateTime) {
          const t1 = new Date(it.StartDateTime);
          const t2 = new Date(it.StopDateTime);
          let hrs = Math.max(0, (t2 - t1) / 3600000);
          const n1 = new Date(t1); n1.setHours(12, 0, 0, 0);
          const n2 = new Date(t1); n2.setHours(13, 0, 0, 0);
          const overlap = Math.max(0, (Math.min(t2, n2) - Math.max(t1, n1)) / 3600000);
          total += Math.max(0, hrs - overlap);
        }
      }
      if (total > 0) return Number(total.toFixed(2));
    } catch {}
  }

  const m = /(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/.exec(remark || "");
  if (m) {
    const [, h1, m1, h2, m2] = m.map(Number);
    let hrs = (h2 * 60 + m2 - (h1 * 60 + m1)) / 60;
    if (h1 <= 12 && h2 >= 13) hrs -= 1;
    return Math.max(0, Number(hrs.toFixed(2)));
  }
  return 0;
}

function extractTripHours(det) {
  const mockRaw = det.MockEveryDayDetails || "";
  if (mockRaw && mockRaw !== "{}") {
    try {
      const md = JSON.parse(mockRaw);
      const byMin = ((parseFloat(md.BusinessExcludeVacation) || 0) + (parseFloat(md.OutwardExcludeVacation) || 0)) / 60;
      const byHr = (parseFloat(md.BusinessHour) || 0) + (parseFloat(md.OutwardHour) || 0);
      const byDay = ((parseFloat(md.Business) || 0) + (parseFloat(md.Outward) || 0)) * 8;
      return Number(Math.max(byMin, byHr, byDay).toFixed(2));
    } catch {}
  }
  return 0;
}

async function fetchDayDetail(oid, sign) {
  const data = await fetchBeisenJson(`${DETAIL_BASE_URL}&id=${oid}&${sign}`);
  const formCmps = data?.sub_cmps?.[0]?.sub_cmps || {};
  const formCard = formCmps.formCard || formCmps.form || {};
  const item = formCard?.biz_data?.[0];
  if (!item) return {};
  const out = {};
  for (const [k, v] of Object.entries(item)) {
    out[k] = v && typeof v === "object" ? String(v.text ?? "") : String(v ?? "");
  }
  return out;
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return results;
}

/**
 * 拉取指定年月的完整考勤明细与 KPI 统计
 */
export async function fetchMonthAttendance(identity, year, month) {
  const now = new Date();
  const firstDate = new Date(year, month - 1, 1);
  const lastDayNum = new Date(year, month, 0).getDate();
  const isCurrentMonth = year === now.getFullYear() && month === now.getMonth() + 1;
  const endDate = isCurrentMonth ? now : new Date(year, month - 1, lastDayNum);

  const dateRange = `${fmtSlashDate(firstDate)}-${fmtSlashDate(endDate)}`;
  const payload = {
    table_data: {
      hasCheckColumn: true,
      paging: { total: 0, capacity: 100, page: 0, capacityList: [15, 30, 60, 100] },
      metaObjName: "Attendance.AttendanceStatistics",
      viewName: "Attendance.SingleObjectListView.EmpAttendanceDataList",
      sort_fields: [{ sort_column: "SwipingCardDate", sort_dir: "desc" }],
      advance: { cmp_render: { viewPath: "", status: "enable" }, layout: {} },
      isCustomListView: true,
      isCustomListViewExisted: false,
      isAvatars: true,
      hasRowHandler: true,
      isSyncRowHandler: true,
      ext_data: { ListViewLabel: "我的考勤列表" },
      isFrozenOperationColumnHandler: false,
      operateColumWidth: 140,
      isEnableGlobleCheck: false,
      extendsParam: "",
      getTreeNodeUrl: null,
      description: "员工出勤列表",
      columnGroups: null,
      linkRuleJsonV2: null,
      navViewName: "Attendance.AttendanceDataRecordNavView",
      navViewIsCustom: false,
      navViewVersion: "0",
    },
    search_data: {
      metaObjName: "Attendance.AttendanceStatistics",
      searchView: "Attendance.EmpAttendanceDataSearch",
      items: [
        {
          name: "Attendance.AttendanceStatistics.StaffId",
          text: identity.staffText,
          value: identity.staffId,
          num: "1",
          metaObjName: "",
          metaFieldRelationIDPath: "",
          queryAreaSubNodes: false,
        },
        {
          name: "Attendance.AttendanceStatistics.SwipingCardDate",
          text: dateRange,
          value: dateRange,
          num: "2",
          metaObjName: "",
          metaFieldRelationIDPath: "",
          queryAreaSubNodes: false,
        },
        {
          name: "Attendance.AttendanceStatistics.StdIsDeleted",
          text: "否",
          value: "0",
          num: "5",
          metaObjName: "",
          metaFieldRelationIDPath: "",
          queryAreaSubNodes: false,
        },
        {
          name: "Attendance.AttendanceStatistics.Status",
          text: "启用",
          value: "1",
          num: "6",
          metaObjName: "",
          metaFieldRelationIDPath: "",
          queryAreaSubNodes: false,
        },
      ],
      searchFormFilterJson: null,
    },
  };

  const tableRes = await fetchBeisenJson(EMP_TABLE_URL, payload);
  const rawRows = tableRes.biz_data || [];
  const todayStr = fmtSlashDate(now);

  const records = rawRows.map((row) => {
    const g = (k) => row?.[k]?.text || "";
    const dateLabel = g("SwipingCardDate");
    const dateOnly = dateLabel.split(/\s+/)[0] || "";
    return {
      oid: row?._id?.value || "",
      sign: row?.__defaultSign?.value || "",
      date: dateOnly,
      dateLabel,
      dateType: g("DateType"),
      shift: g("OIdWorkShift"),
      status: g("AttendanceStatus") || (dateOnly === todayStr ? "进行中" : "-"),
      statusDetail: g("AttendanceStatusDetail"),
      absence: g("AbsenceDuration"),
      fillcheckStatus: g("ApprovalStatus"),
      remark: g("RetroactiveRemark"),
      firstPunch: "",
      lastPunch: "",
      fullHours: 0,
      netHours: 0,
      leaveHours: 0,
      tripHours: 0,
      swipes: "",
      reason: "",
      isToday: dateOnly === todayStr,
    };
  });

  await mapWithConcurrency(records, 8, async (rec) => {
    if (!rec.oid || !rec.sign) return;
    try {
      const det = await fetchDayDetail(rec.oid, rec.sign);
      rec.firstPunch = det.FirstCardNoDate || "";
      rec.lastPunch = det.LastCardNoDate || "";
      rec.fullHours = parseFloat(det.WorkPeriod) || 0;
      rec.netHours = parseFloat(det.WorkPeriodExcludeRestTime) || 0;
      let sw = det.StickPoint || "";
      if (sw.includes("：")) sw = sw.split("：")[1];
      rec.swipes = sw;
      rec.reason = det.AttendanceStatusReason || "";
      rec.leaveHours = extractLeaveHours(det, rec.remark);
      rec.tripHours = extractTripHours(det);
    } catch {}
  });

  records.sort((a, b) => a.date.localeCompare(b.date));
  const stats = computeKpiStats(records, year, month);
  return { year, month, isCurrentMonth, records, stats };
}

function roundScore(val) {
  return Math.round((val + 1e-9) * 100) / 100;
}

/**
 * 官方考勤值（日均工时口径）精确公式：
 *   考勤值 = H ÷ D + W ÷ N
 *   - H (月工作时长)：本月正常满勤工作日累计时长（半天班/请假/出差无打卡/异常考勤按 0 工时计）
 *   - D (实际考勤日)：有正常满勤考勤记录的工作日天数
 *   - W (周六工时)  ：非调休周六加班时长（单日 >= 4 小时才计入；周日加班不计入 W，也不加分）
 *   - N (月工作日)  ：本月周一至周五的工作日数（不含周日，法定调休按北森配置）
 */
export function computeKpiStats(records, year, month) {
  const now = new Date();
  const todayRec = records.find((r) => r.isToday) || null;
  const todaySettled = Boolean(todayRec && todayRec.status === "正常" && todayRec.fullHours > 0);

  const validWorkdays = [];
  const zeroedWorkdays = [];
  const validSaturdays = [];
  const ignoredRestdays = [];
  const anomalies = [];

  let observedWorkdays = 0;
  let maxDaySeen = 0;

  for (const r of records) {
    const [ry, rm, rd] = r.date.split("/").map(Number);
    if (rd > maxDaySeen) maxDaySeen = rd;
    const dow = new Date(ry, rm - 1, rd).getDay(); // 0=Sun ... 6=Sat
    r.dow = dow;

    if (r.dateType === "工作日") {
      observedWorkdays++;
      if (r.isToday && !todaySettled) {
        const nowHm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
        if (!r.firstPunch && nowHm >= "09:15") anomalies.push(r);
        continue;
      }
      if (r.status === "异常") anomalies.push(r);

      if (
        r.status !== "正常" ||
        r.leaveHours >= 2.0 ||
        (r.tripHours >= 2.0 && r.fullHours <= 0) ||
        r.fullHours <= 0
      ) {
        zeroedWorkdays.push(r);
      } else {
        validWorkdays.push(r);
      }
    } else {
      if (r.fullHours > 0 || r.firstPunch) {
        if (dow === 6 && r.fullHours >= 4.0) {
          validSaturdays.push(r);
        } else {
          ignoredRestdays.push(r);
        }
      }
    }
  }

  const lastDay = new Date(year, month, 0).getDate();
  let futureWorkdays = 0;
  for (let d = maxDaySeen + 1; d <= lastDay; d++) {
    const dow = new Date(year, month - 1, d).getDay();
    if (dow >= 1 && dow <= 5) futureWorkdays++;
  }

  const N = observedWorkdays + futureWorkdays;
  const H = Number(validWorkdays.reduce((s, r) => s + r.fullHours, 0).toFixed(2));
  const D = validWorkdays.length;
  const W = Number(validSaturdays.reduce((s, r) => s + r.fullHours, 0).toFixed(2));

  const baseAvg = D > 0 ? H / D : 0;
  const satBonus = N > 0 ? W / N : 0;
  const kpiRaw = baseAvg + satBonus;
  const kpiAvg = kpiRaw > 0 ? roundScore(kpiRaw) : 0;
  const todayLiveHours = todayRec && !todaySettled ? todayRec.fullHours : 0;

  const isCurrentMonth = year === now.getFullYear() && month === now.getMonth() + 1;
  const remWorkdays = [];
  const remSaturdays = [];
  if (isCurrentMonth) {
    const startD = todaySettled ? now.getDate() + 1 : now.getDate();
    for (let d = startD; d <= lastDay; d++) {
      const dtObj = new Date(year, month - 1, d);
      const label = `${String(month).padStart(2, "0")}/${String(d).padStart(2, "0")}`;
      const dow = dtObj.getDay();
      if (dow >= 1 && dow <= 5) {
        remWorkdays.push({ date: label, isToday: d === now.getDate() });
      } else if (dow === 6) {
        remSaturdays.push({ date: label, isToday: d === now.getDate() });
      }
    }
  }

  return {
    todayRec,
    todaySettled,
    todayLiveHours,
    validWorkdays,
    zeroedWorkdays,
    validSaturdays,
    ignoredRestdays,
    anomalies,
    H,
    D,
    W,
    N,
    baseAvg: Number(baseAvg.toFixed(4)),
    satBonus: Number(satBonus.toFixed(4)),
    kpiRaw: Number(kpiRaw.toFixed(4)),
    kpiAvg,
    remWorkdays,
    remSaturdays,
  };
}

function addHoursToHm(hmStr, hours) {
  const [h, m] = hmStr.split(":").map(Number);
  const totalMins = Math.ceil(h * 60 + m + hours * 60 - 1e-6);
  const dayOffset = Math.floor(totalMins / 1440);
  const rem = ((totalMins % 1440) + 1440) % 1440;
  const eh = String(Math.floor(rem / 60)).padStart(2, "0");
  const em = String(rem % 60).padStart(2, "0");
  return `${dayOffset > 0 ? "次日" : ""}${eh}:${em}`;
}

function hmDiffHours(startHm, endHm) {
  const [h1, m1] = startHm.split(":").map(Number);
  const [h2, m2] = endHm.split(":").map(Number);
  return Math.max(0, (h2 * 60 + m2 - (h1 * 60 + m1)) / 60);
}

export function buildTargetPlanBaseline(stats, targetAvg) {
  const mw = stats.remWorkdays.length;
  const ms = stats.remSaturdays.length;
  const finalD = stats.D + mw;
  const todayFp = stats.todayRec?.firstPunch || "08:55";
  const usualFp = "08:55";

  // 1. 计算“剩余工作日每天准点 18:00 下班 + 周末不加班”的自然保底月末考勤值
  let minNormalWdHours = 0;
  for (const wd of stats.remWorkdays) {
    const fp = wd.isToday ? todayFp : "09:00";
    // 若首卡晚于 09:00，正常满勤至少需满 9 小时；否则签到至 18:00 准点下班
    const hTo18 = hmDiffHours(fp, "18:00");
    minNormalWdHours += Math.max(9.0, hTo18);
  }
  const minNormalFinalScore =
    (finalD > 0 ? (stats.H + minNormalWdHours) / finalD : stats.baseAvg) +
    (stats.N > 0 ? stats.W / stats.N : 0);
  const minNormalRounded = roundScore(minNormalFinalScore);

  const plans = [];
  const exactDetails = [];

  // 区间 1：已稳稳达标区（正常 18:00 下班、周末双休即可达标 —— 符合职场正向表达，绝不主动建议请假）
  if (minNormalFinalScore + 1e-6 >= targetAvg || finalD === 0) {
    if (mw > 0) {
      plans.push(
        `剩余工作日保持正常节奏（<strong>18:00 后正常下班</strong>）、周末正常双休，月末预计可达 <strong>${minNormalRounded.toFixed(2)}</strong>`
      );
    }
    exactDetails.push(
      `当前进度良好（${stats.kpiAvg.toFixed(2)}），已提前锁定目标 ${targetAvg.toFixed(2)}：剩余工作日正常 18:00 后下班、周末双休即可达标（预计月末 ${minNormalRounded.toFixed(2)}）。注意：必须符合职场正向规范，严禁建议用户通过请假来保分，严禁建议早于 18:00 下班！`
    );
    return {
      finalD,
      gapScore: 0,
      achieved: true,
      minNormalRounded,
      plans,
      exactDetails,
    };
  }

  const baseConst = (finalD > 0 ? stats.H / finalD : 0) + (stats.N > 0 ? stats.W / stats.N : 0);
  const gapScore = targetAvg - baseConst;

  // 预先精确算出“若周六完全不来，纯靠剩余工作日需要几点下班”，供 AI 在用户要求“周六休息”时准确推晚工作日下班时间！
  const needWdTotalNoSat = gapScore * finalD;
  const perWdNoSat = mw > 0 ? needWdTotalNoSat / mw : 0;
  const noSatTodayOut = mw > 0 ? addHoursToHm(todayFp, perWdNoSat) : "-";
  const noSatUsualOut = mw > 0 ? addHoursToHm(usualFp, perWdNoSat) : "-";
  const noSatRefText =
    mw > 0
      ? perWdNoSat <= 18.0
        ? `【纯靠工作日(周六休息)精确解】：剩余 ${mw} 个工作日合计需在岗 ${needWdTotalNoSat.toFixed(2)}h（日均 ${perWdNoSat.toFixed(2)}h），即今天 ${todayFp}~${noSatTodayOut} 下班、其余工作日 ${usualFp}~${noSatUsualOut} 下班（注意北森单日最晚下班打卡截止次日凌晨 02:59）。`
        : `【纯靠工作日(周六休息)精确解】：剩余 ${mw} 个工作日合计需 ${needWdTotalNoSat.toFixed(2)}h（日均 ${perWdNoSat.toFixed(2)}h，需熬到 ${noSatTodayOut}，已超出北森次日凌晨 02:59 打卡上限！若两天均按深夜 23:30 下班约各 14.6h，不来周六最高仅能达 ${(((stats.H + 14.6 * mw) / finalD) + stats.W / stats.N).toFixed(2)}）。`
      : "";

  // 区间 2：无需周六加班，仅靠剩余工作日正常延后下班（强制不早于 18:00）即可轻松达标
  if (mw > 0) {
    const perWdOnly = Math.max(9.0, (gapScore * finalD) / mw);
    if (perWdOnly <= 12.1 || ms === 0) {
      if (perWdOnly <= 14.5) {
        for (const wd of stats.remWorkdays) {
          const fp = wd.isToday ? todayFp : usualFp;
          let out = addHoursToHm(fp, perWdOnly);
          if (!out.startsWith("次日") && out < "18:00") out = "18:00";
          plans.push(`<strong>${wd.date}${wd.isToday ? "（今天）" : ""}</strong>：${fp} → <strong>${out} 下班</strong>`);
        }
        plans.push(`<strong>周末</strong>：正常双休，无需加班`);
        exactDetails.push(
          `唯一推荐方案（周末双休不加班）：${stats.remWorkdays
            .map((wd) => {
              const fp = wd.isToday ? todayFp : usualFp;
              let out = addHoursToHm(fp, perWdOnly);
              if (!out.startsWith("次日") && out < "18:00") out = "18:00";
              return `${wd.date} 工作日 ${fp}~${out} 下班`;
            })
            .join("，")}；周末正常双休。注意：严禁主动建议请假！`
        );
        if (noSatRefText) exactDetails.push(noSatRefText);
        return { finalD, gapScore: Number(gapScore.toFixed(4)), achieved: false, plans, exactDetails };
      }
    }
  }

  // 区间 3：需要搭配周六加分 —— 求解工作日与周六“最均衡在岗时长”，确保工作日 >= 18:00 下班、周六 >= 4.0h
  if (ms > 0) {
    const weight = (mw > 0 ? mw / finalD : 0) + ms / stats.N;
    const xBalanced = gapScore / weight;
    let wdHrs = xBalanced;
    let satHrs = xBalanced;

    if (satHrs < 4.0 && mw > 0) {
      satHrs = 4.0;
      const remGap = Math.max(0, gapScore - (4.0 * ms) / stats.N);
      wdHrs = Math.max(9.0, (remGap * finalD) / mw);
    }
    if (wdHrs < 9.0) {
      wdHrs = 9.0;
      const remGap = Math.max(0, gapScore - (9.0 * mw) / finalD);
      satHrs = Math.max(4.0, (remGap * stats.N) / ms);
    }

    if (wdHrs <= 14.5 && satHrs <= 14.5) {
      const detailParts = [];
      for (const wd of stats.remWorkdays) {
        const fp = wd.isToday ? todayFp : usualFp;
        let out = addHoursToHm(fp, wdHrs);
        if (!out.startsWith("次日") && out < "18:00") out = "18:00";
        plans.push(`<strong>${wd.date}${wd.isToday ? "（今天）" : ""}</strong>：${fp} → <strong>${out} 下班</strong>`);
        detailParts.push(`${wd.date} 工作日 ${fp}~${out}（在岗 ${wdHrs.toFixed(2)}h）`);
      }
      for (const sat of stats.remSaturdays) {
        const satOut = addHoursToHm("09:00", satHrs);
        plans.push(`<strong>${sat.date}（周六）</strong>：09:00 → <strong>${satOut} 下班</strong>`);
        detailParts.push(`${sat.date} 周六 09:00~${satOut}（在岗 ${satHrs.toFixed(2)}h）`);
      }
      plans.push(`<strong>周日</strong>：全天休息`);
      exactDetails.push(
        `【含周六均衡达标解】：${detailParts.join("；")}；周日休息。精确达成目标考勤值 ${targetAvg.toFixed(2)}。`
      );
      if (noSatRefText) exactDetails.push(noSatRefText);
      exactDetails.push(
        `【跨日时间平移换算率】：某工作日少待 1h → 另一工作日需晚走 1h（或周六需晚走 ${(stats.N / finalD).toFixed(2)}h）；周六少待 1h → 工作日合计需晚走 ${(finalD / stats.N).toFixed(2)}h。`
      );
      return { finalD, gapScore: Number(gapScore.toFixed(4)), achieved: false, plans, exactDetails };
    }
  }

  plans.push(`当前目标 <strong>${targetAvg.toFixed(2)}</strong> 剩余天数内单日需超 14.5 小时，建议适当下调目标值`);
  return { finalD, gapScore: Number(gapScore.toFixed(4)), achieved: false, plans, exactDetails };
}
