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

import { bridgeProxyFetch } from "./bridge-client.js";

async function fetchBeisenJson(url, payload = null) {
  const res = await bridgeProxyFetch({
    url,
    method: payload ? "POST" : "GET",
    body: payload,
    cookieDomain: "italent.cn",
  });
  if (res.redirected && String(res.url || "").includes("login.italent.cn")) {
    throw new BeisenAuthError();
  }
  if (res.status === 401 || res.status === 403) {
    throw new BeisenAuthError();
  }
  try {
    return JSON.parse(res.text);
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

  // 区间 3：需要搭配周六加分 —— 精确验算不同周六出勤天数（1天/2天/全部）的对应工作日下班时间，杜绝 AI 混搭算错！
  if (ms > 0) {
    const isLongHorizon = mw > 5;
    if (isLongHorizon) {
      // 月初/月中：按常见真实节奏（1个周六8h、2个周六各8h、全部周六均衡）分别给出精确验算解
      const comboLines = [];
      let defaultPlanSummary = "";

      for (const k of [1, 2, ms]) {
        if (k > ms) continue;
        if (k === ms && (ms === 1 || ms === 2)) continue;
        let wdHrs, satHrs;
        if (k < ms) {
          satHrs = 8.0; // 周六常规 09:00~17:00（满 8h）
          const remGap = Math.max(0, gapScore - (satHrs * k) / stats.N);
          wdHrs = Math.max(9.0, (remGap * finalD) / mw);
        } else {
          const weight = (mw > 0 ? mw / finalD : 0) + ms / stats.N;
          wdHrs = gapScore / weight;
          satHrs = wdHrs;
          if (satHrs < 4.0 && mw > 0) {
            satHrs = 4.0;
            wdHrs = Math.max(9.0, ((gapScore - (4.0 * ms) / stats.N) * finalD) / mw);
          }
        }
        if (wdHrs > 14.5 || satHrs > 14.5) continue;
        const tOut = addHoursToHm(todayFp, wdHrs);
        const uOut = addHoursToHm(usualFp, wdHrs);
        const sOut = addHoursToHm("09:00", satHrs);
        const verifyScore = ((stats.H + wdHrs * mw) / finalD + (stats.W + satHrs * k) / stats.N).toFixed(2);
        const line = `【选 ${k} 个周六方案（验算=${verifyScore}）】：今日 ${todayFp}~${tOut}（${wdHrs.toFixed(2)}h），其余 ${Math.max(0, mw - 1)} 个工作日 ${usualFp}~${uOut}（${wdHrs.toFixed(2)}h），本月选 ${k} 个周六出勤 09:00~${sOut}（各 ${satHrs.toFixed(2)}h），其余周六与周日休息。`;
        comboLines.push(line);
        if (!defaultPlanSummary && (k === 2 || k === 1)) {
          defaultPlanSummary = line;
          plans.length = 0;
          plans.push(`<strong>今日（${stats.remWorkdays[0]?.date || "今日"}）</strong>：${todayFp} → <strong>${tOut} 下班</strong>`);
          if (mw > 1) {
            plans.push(`<strong>其余工作日（共 ${mw - 1} 天）</strong>：保持 <strong>${usualFp} ~ ${uOut}</strong>`);
          }
          plans.push(`<strong>周六安排（本月余 ${ms} 个周六）</strong>：选 <strong>${k} 个周六</strong>出勤 09:00 ~ ${sOut}（${satHrs.toFixed(0)}h），其余双休`);
        }
      }

      if (comboLines.length > 0) {
        exactDetails.push(`【默认推荐方案（必须整套照用，严禁把不同周六天数的下班时间混搭！）】：\n${defaultPlanSummary || comboLines[0]}`);
        exactDetails.push(`【其他已验算周六组合（仅当用户明确提出特殊周六偏好时选用）】：\n${comboLines.join("\n")}`);
        if (noSatRefText) exactDetails.push(noSatRefText);
        exactDetails.push(
          `【跨日时间平移换算率】：周六每增减 1 个 8h 班，全部 ${mw} 个工作日日均可提前/推迟 ${(8 * finalD / (stats.N * mw)).toFixed(2)}h。`
        );
        return { finalD, gapScore: Number(gapScore.toFixed(4)), achieved: false, plans, exactDetails };
      }
    }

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
        `【含周六均衡达标解（需全部 ${ms} 个周六均出勤）】：${detailParts.join("；")}；周日休息。精确达成目标考勤值 ${targetAvg.toFixed(2)}。`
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

export const BEISEN_FILLCHECK_URL =
  "https://cloud.italent.cn/attendance?metaObjName=Attendance.AttendanceStatistics&app=Attendance&viewName=Attendance.ForMyFillCheckNavView&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D";

const FILLCHECK_TABLE_URL =
  "https://cloud.italent.cn/api/v2/UI/TableList" +
  "?viewName=Attendance.SingleObjectListView.FillCheckTableList" +
  "&metaObjName=Attendance.FillCheckRecord" +
  "&app=Attendance" +
  "&PaaS-SourceApp=Attendance" +
  "&PaaS-CurrentView=Attendance.ForMyFillCheckNavView" +
  "&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D" +
  "&_qsrcapp=attendance";

const VACATION_TABLE_URL =
  "https://cloud.italent.cn/api/v2/UI/TableList" +
  "?viewName=Attendance.SingleObjectListView.EmployeeVacationListView" +
  "&metaObjName=Attendance.AttendanceVacationInfo" +
  "&app=Attendance" +
  "&navViewName=Attendance.EmployeeVacationNavView" +
  "&PaaS-SourceApp=Attendance" +
  "&PaaS-CurrentView=Attendance.EmployeeVacationNavView" +
  "&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D" +
  "&_qsrcapp=attendance";

function normalizeDateSlash(str) {
  const m = String(str || "").match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (!m) return "";
  return `${m[1]}/${String(Number(m[2])).padStart(2, "0")}/${String(Number(m[3])).padStart(2, "0")}`;
}

/**
 * 拉取当前员工的北森「我的补签」记录（用于与缺卡异常自动闭环关联）
 */
export async function fetchFillCheckRecords(identity, capacity = 25) {
  if (!identity?.staffId) return [];
  const myId = String(identity.staffId);
  try {
    const payload = {
      table_data: {
        advance: {
          cmp_render: {
            viewPath: "Attendance.SingleObjectListView.FillCheckTableList",
            status: "enable",
          },
        },
        paging: { page: 0, capacity },
        viewName: "Attendance.SingleObjectListView.FillCheckTableList",
        metaObjName: "Attendance.FillCheckRecord",
        navViewName: "Attendance.ForMyFillCheckNavView",
        sort_fields: [{ sort_column: "FillCheckPoint", sort_dir: "desc" }],
      },
      search_data: {
        metaObjName: "Attendance.FillCheckRecord",
        searchView: "Attendance.FillCheckSearchView",
        items: [
          {
            name: "Attendance.FillCheckRecord.LaunchStaffId",
            text: identity.staffText || "",
            value: myId,
            num: "1",
            metaObjName: "",
            metaFieldRelationIDPath: "",
            queryAreaSubNodes: false,
          },
        ],
      },
    };
    const res = await fetchBeisenJson(FILLCHECK_TABLE_URL, payload);
    const rows = Array.isArray(res?.biz_data) ? res.biz_data : [];
    return rows
      .filter((r) => {
        const ownerId = String(r.LaunchStaffId?.value || r.StaffId?.value || "").trim();
        return !ownerId || ownerId === myId;
      })
      .map((r) => {
        const point = r.FillCheckPoint?.text || "";
        const status = r.ApproveStatus?.text || r.Status?.text || "未知";
        const hmMatch = point.match(/(\d{2}:\d{2})/);
        const rawSort = point || r.LaunchTime?.text || "";
        return {
          kind: "fillcheck",
          id: r._id?.value || r._id?.text || "",
          date: normalizeDateSlash(point),
          point,
          hm: hmMatch ? hmMatch[1] : "",
          reason: r.RetroactiveReason?.text || "补签申请",
          status,
          isPending: /审批中|待审批|流转中/.test(status),
          isApproved: /通过|已同意|已完成/.test(status),
          oidStat: r.OidAttendanceStatistics?.value || r.OidAttendanceStatistics?.text || "",
          sortTime: rawSort.replace(/\//g, "-"),
        };
      });
  } catch {
    return [];
  }
}

/**
 * 拉取当前员工的北森「我的休假列表」审批记录
 */
const VACATION_DATASOURCE_URL =
  "https://cloud.italent.cn/api/v2/data/datasource" +
  "?metaObjName=Attendance.AttendanceVacationInfo" +
  "&app=Attendance" +
  "&enableShortcut=true" +
  "&scence=form" +
  "&sourceMetaObjName=Attendance.AttendanceVacationInfo" +
  "&PaaS-SourceApp=Attendance" +
  "&PaaS-CurrentView=Attendance.EmployeeVacationNavView" +
  "&PaaS-SourceView=Attendance.EmployeeVacationNavView" +
  "&PaaS-SourceMetaObj=Attendance.AttendanceVacationInfo" +
  "&isMultiTenant=true" +
  "&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D" +
  "&_qsrcapp=attendance";

function parseRemainEntry(str) {
  const s = String(str || "").trim();
  const m = s.match(/([\d.]+)\s*(天|工作日|自然日|日|小时|次)/);
  if (!m) return { days: 0, rawVal: 0, unit: "天" };
  const val = parseFloat(m[1]);
  if (!Number.isFinite(val)) return { days: 0, rawVal: 0, unit: "天" };
  const unit = m[2];
  if (unit === "小时") {
    return { days: Number((val / 8).toFixed(2)), rawVal: val, unit: "小时" };
  }
  return { days: val, rawVal: val, unit };
}

function parseDaysFromRemainText(str) {
  return parseRemainEntry(str).days;
}

/**
 * 拉取当前员工的北森实时假期余额（年假/结转年假/海尔年假/调休假等）
 */
export async function fetchVacationBalances(identity) {
  if (!identity?.staffId) return null;
  try {
    const payload = [
      {
        fieldName: "OIdVacationType",
        filter:
          "metaObjName=Attendance.AttendanceVacationInfo&formState=create&viewName=Attendance.EmployeeVacationFormView&method=POST&btnMetaObjectName_sa=Attendance.AttendanceVacationInfo&btnCode_sa=EmployeeVacationBtn&currentViewName=Attendance_EmployeeVacationNavView&rootPageType=1&rootPage=Attendance.EmployeeVacationNavView&formSaveLabel=提交&templateRecordKey=&formType=01&ImportMetaObjName=Attendance.AttendanceVacationInfo&app=Attendance&PaaS-SourceApp=Attendance&PaaS-CurrentView=Attendance.EmployeeVacationNavView",
        dsName: "Attendance.EveryVacationItems",
        refreshParams: `StaffId=${identity.staffId}&StartDateTime=&StartDate=&VacationMarking=&StopDateTime=&StopDate=`,
        fieldMetaObjectName: "Attendance.AttendanceVacationInfo",
        enableAsyncSearch: false,
      },
    ];
    const res = await fetchBeisenJson(VACATION_DATASOURCE_URL, payload);
    const list = Array.isArray(res) ? res[0]?.dataSourceResults || [] : [];

    let carryoverAnnual = 0;
    let currentAnnual = 0;
    let haierAnnual = 0;
    let compLeave = 0;
    let parentMeetingLeave = 0;
    const items = [];

    for (const entry of list) {
      const name = String(entry?.text || "").trim();
      const rawRemain = entry?.extAttr?.Remain;
      if (!name || !rawRemain) continue;

      let parts = [];
      try {
        parts = typeof rawRemain === "string" ? JSON.parse(rawRemain) : Array.isArray(rawRemain) ? rawRemain : [];
      } catch {
        parts = [String(rawRemain)];
      }

      let totalDays = 0;
      let displayUnit = "天";
      if (name === "年假") {
        for (const p of parts) {
          const d = parseDaysFromRemainText(p);
          if (/结转/.test(p)) carryoverAnnual = d;
          else currentAnnual = d;
          totalDays += d;
        }
      } else {
        for (const p of parts) {
          const parsed = parseRemainEntry(p);
          totalDays += parsed.days;
          if (parsed.rawVal > 0 && parsed.unit === "次") displayUnit = "次";
        }
        if (name.includes("海尔")) haierAnnual = totalDays;
        else if (name.includes("调休")) compLeave = totalDays;
        else if (name.includes("家长会")) parentMeetingLeave = totalDays;
      }

      items.push({
        name,
        days: Number(totalDays.toFixed(2)),
        unit: displayUnit,
        remainLabels: parts,
      });
    }

    return {
      carryoverAnnual: Number(carryoverAnnual.toFixed(2)),
      currentAnnual: Number(currentAnnual.toFixed(2)),
      haierAnnual: Number(haierAnnual.toFixed(2)),
      compLeave: Number(compLeave.toFixed(2)),
      parentMeetingLeave: Number(parentMeetingLeave.toFixed(2)),
      items,
      fetchedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

export async function fetchVacationRecords(identity, capacity = 15) {
  if (!identity?.staffId) return [];
  try {
    const payload = {
      table_data: {
        advance: {
          cmp_render: { viewPath: "VacationListTable", status: "enable" },
        },
        paging: { page: 0, capacity },
        viewName: "Attendance.SingleObjectListView.EmployeeVacationListView",
        metaObjName: "Attendance.AttendanceVacationInfo",
        navViewName: "Attendance.EmployeeVacationNavView",
        sort_fields: [{ sort_column: "VacationStartDateTime", sort_dir: "desc" }],
      },
      search_data: {
        metaObjName: "Attendance.AttendanceVacationInfo",
        searchView: "Attendance.EmployeeVacationSearchView",
        items: [
          {
            name: "Attendance.AttendanceVacationInfo.StaffId",
            text: identity.staffText || "",
            value: String(identity.staffId),
            num: "1",
            metaObjName: "",
            metaFieldRelationIDPath: "",
            queryAreaSubNodes: false,
          },
          {
            name: "Attendance.AttendanceVacationInfo.IsDeleted",
            text: "否",
            value: "0",
            num: "6",
            metaObjName: "",
            metaFieldRelationIDPath: "",
            queryAreaSubNodes: false,
          },
        ],
      },
    };
    const res = await fetchBeisenJson(VACATION_TABLE_URL, payload);
    const rows = Array.isArray(res?.biz_data) ? res.biz_data : [];
    const myId = String(identity.staffId);
    return rows
      .filter((r) => {
        const ownerId = String(r.StaffId?.value || r.UserID?.value || "").trim();
        return !ownerId || ownerId === myId;
      })
      .map((r) => {
        const startTime = r.VacationStartDateTime?.text || "";
        const stopTime = r.VacationStopDateTime?.text || "";
        const status = r.ApproveStatus?.text || "未知";
        const typeName = r.OIdVacationType?.text || r.__OIdVacationType?.text || "休假";
        const duration = r.VacationDurationIncludeUnit?.text || "";
        return {
          kind: "vacation",
          id: r._id?.value || r._id?.text || "",
          date: normalizeDateSlash(startTime),
          typeName,
          startTime,
          stopTime,
          duration,
          status,
          isPending: /审批中|待审批|流转中/.test(status),
          isApproved: /通过|已同意|已完成/.test(status),
          sortTime: (startTime || r.CreatedTime?.text || "").replace(/\//g, "-"),
        };
      });
  } catch {
    return [];
  }
}

const TEAM_DETAILED_STATS_URL =
  "https://cloud.italent.cn/mrest/StatisticsDomain/StatisticsDomain/100000/TeamStatistics/DetailedTeamStatistics" +
  "?shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D&_qsrcapp=attendance";

const TEAM_RECORD_LIST_URL =
  "https://cloud.italent.cn/api/v2/UI/TableList" +
  "?viewName=Attendance.SingleObjectListView.StatisticsRecordListView" +
  "&metaObjName=Attendance.AttendanceRecord" +
  "&app=Attendance" +
  "&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D" +
  "&_qsrcapp=attendance";

function parseUserIdList(rawVal) {
  return String(rawVal || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s !== "-10000" && s !== "0");
}

function extractCategoryUserIds(items) {
  const map = {};
  for (const item of items || []) {
    const col = String(item?.columnname || "").trim();
    if (!col) continue;
    const param = Array.isArray(item?.platformqueryparam)
      ? item.platformqueryparam.find((p) => p?.key === "UserIds")
      : null;
    map[col] = parseUserIdList(param?.value || "");
  }
  return map;
}

function listWeekdaysBetween(startDateStr, endDateStr) {
  const s = new Date(`${startDateStr}T00:00:00`);
  const e = new Date(`${endDateStr}T00:00:00`);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime()) || e < s) return [];
  const days = [];
  const cur = new Date(s);
  let guard = 0;
  while (cur <= e && guard < 60) {
    const dow = cur.getDay();
    if (dow !== 0 && dow !== 6) {
      const y = cur.getFullYear();
      const m = String(cur.getMonth() + 1).padStart(2, "0");
      const d = String(cur.getDate()).padStart(2, "0");
      days.push(`${y}-${m}-${d}`);
    }
    cur.setDate(cur.getDate() + 1);
    guard += 1;
  }
  return days;
}

async function fetchDetailedTeamStatsOnce(staffId, startDate, stopDate, tenantId = "610779") {
  const body =
    `startDate=${encodeURIComponent(startDate)}` +
    `&stopDate=${encodeURIComponent(stopDate)}` +
    `&searchType=1` +
    `&staffId=${encodeURIComponent(staffId)}` +
    `&departmentIds=&staffIds=&statisticsType=2&reportType=0&LimitDataBySetting=true`;

  const res = await bridgeProxyFetch({
    url: TEAM_DETAILED_STATS_URL,
    method: "POST",
    cookieDomain: "italent.cn",
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Sourced-By": "ajax",
      fapp: "Attendance",
      tenant_id: String(tenantId || "610779"),
      user_id: String(staffId),
    },
    body,
  });
  if (res.redirected && String(res.url || "").includes("login.italent.cn")) {
    throw new BeisenAuthError();
  }
  if (res.status === 401 || res.status === 403) {
    throw new BeisenAuthError();
  }
  let json;
  try {
    json = JSON.parse(res.text);
  } catch {
    throw new BeisenAuthError("北森团队统计返回格式异常");
  }
  if (json?.code && Number(json.code) !== 200) {
    throw new Error(json?.message || `北森团队统计异常 (code ${json.code})`);
  }
  return Array.isArray(json?.data) ? json.data : [];
}

async function resolveBeisenStaffProfiles(userIds, staffId, tenantId = "610779") {
  const map = new Map();
  if (!userIds || userIds.length === 0) return map;

  const payload = {
    table_data: {
      advance: { cmp_render: { viewPath: "", status: "enable" }, layout: {} },
      hasCheckColumn: true,
      isEnableGlobleCheck: false,
      hasRowHandler: false,
      paging: { capacity: "100", page: "0", total: 0, capacityList: [15, 30, 60, 100] },
      isAvatars: true,
      viewName: "Attendance.SingleObjectListView.StatisticsRecordListView",
      metaObjName: "Attendance.AttendanceRecord",
      isCustomListView: true,
    },
    search_data: {
      metaObjName: "Attendance.AttendanceRecord",
      searchView: "Attendance.StatisticAttendanceRecordSearchView",
      items: [
        { name: "Attendance.AttendanceRecord.UserIds", value: userIds.join(",") },
        { name: "Attendance.AttendanceRecord.IsCurrentRecord", value: "1" },
        { name: "Attendance.AttendanceRecord.IsDeleted", value: "0" },
      ],
      searchFormFilterJson: null,
    },
  };

  const res = await bridgeProxyFetch({
    url: TEAM_RECORD_LIST_URL,
    method: "POST",
    cookieDomain: "italent.cn",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Sourced-By": "ajax",
      fapp: "Attendance",
      tenant_id: String(tenantId || "610779"),
      user_id: String(staffId),
    },
    body: payload,
  });
  let json = {};
  try {
    json = JSON.parse(res.text);
  } catch {
    return map;
  }
  const rows = Array.isArray(json?.biz_data) ? json.biz_data : [];
  for (const r of rows) {
    const uid = String(r?.UserIds?.value || "").trim();
    const rawText = String(r?.UserIds?.text || "").trim();
    const name = rawText.replace(/\([^)]*\)\s*$/, "").trim();
    const email = String(r?.UserIds?.userEmails || "").trim();
    const deptKey = Object.keys(r || {}).find((k) => k.endsWith("~OIdDepartment"));
    const dept = deptKey ? String(r[deptKey]?.text || "").trim() : "";
    if (uid && name) {
      map.set(uid, { userId: uid, name, email, dept });
    }
  }
  return map;
}

/**
 * 拉取北森「我的下级」团队考勤与休假统计，用于与海付工时交叉核对
 * - 区间 ≤ 14 个工作日且存在休假/出差/公出/旷工时，自动按天并发精确统计每人休假天数与明细日期
 */
export async function fetchBeisenTeamAttendance(startDate, endDate, staffIdOverride = "") {
  let staffId = String(staffIdOverride || "").trim();
  if (!staffId) {
    const id = await getCurrentStaffIdentity();
    staffId = id.staffId;
  }

  const summaryItems = await fetchDetailedTeamStatsOnce(staffId, startDate, endDate);
  const summaryMap = extractCategoryUserIds(summaryItems);

  const allUserIds = new Set();
  Object.values(summaryMap).forEach((ids) => ids.forEach((uid) => allUserIds.add(uid)));
  const uidList = Array.from(allUserIds);

  if (uidList.length === 0) {
    return {
      ok: true,
      exactDaily: false,
      memberCount: 0,
      byName: new Map(),
      summaryNote: "北森团队统计未返回下级成员（可能当前账号非部门主管或区间无数据）",
    };
  }

  const profileMap = await resolveBeisenStaffProfiles(uidList, staffId);
  const statsByUid = new Map();
  const ensureRec = (uid) => {
    if (!statsByUid.has(uid)) {
      const p = profileMap.get(uid) || { userId: uid, name: "", email: "", dept: "" };
      statsByUid.set(uid, {
        userId: uid,
        name: p.name,
        email: p.email,
        dept: p.dept,
        hasLeave: false,
        hasAbsent: false,
        leaveDays: 0,
        leaveDetails: [], // ["12-17 事假", "12-18 休假"]
        absentDetails: [], // ["12-18 旷工"]
        outwardDays: 0,
        businessDays: 0,
        absentDays: 0,
        hasAbnormal: false,
      });
    }
    return statsByUid.get(uid);
  };

  for (const uid of uidList) ensureRec(uid);
  (summaryMap.TotalVacationDayDuration || []).forEach((uid) => (ensureRec(uid).hasLeave = true));
  (summaryMap.AbsenteeismDuration || []).forEach((uid) => (ensureRec(uid).hasAbsent = true));
  (summaryMap.AStatusAbnormal || []).forEach((uid) => (ensureRec(uid).hasAbnormal = true));

  const weekdays = listWeekdaysBetween(startDate, endDate);
  const needDailyProbe =
    weekdays.length > 0 &&
    weekdays.length <= 14 &&
    ((summaryMap.TotalVacationDayDuration || []).length > 0 ||
      (summaryMap.Business || []).length > 0 ||
      (summaryMap.Outward || []).length > 0 ||
      (summaryMap.AbsenteeismDuration || []).length > 0);

  let exactDaily = false;
  if (needDailyProbe) {
    // 4 并发按工作日逐日探测，5 个工作日约 300ms 内完成，精确算出每人休假天数与假种
    const queue = [...weekdays];
    const dayResults = [];
    const worker = async () => {
      while (queue.length > 0) {
        const day = queue.shift();
        try {
          const items = await fetchDetailedTeamStatsOnce(staffId, day, day);
          dayResults.push({ day, map: extractCategoryUserIds(items) });
        } catch {}
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, weekdays.length) }, () => worker()));

    if (dayResults.length > 0) {
      dayResults.sort((a, b) => a.day.localeCompare(b.day));
      let totalDailyHits = 0;
      for (const { day, map: dm } of dayResults) {
        const md = day.slice(5); // MM-DD
        const leaveSet = new Set(dm.TotalVacationDayDuration || []);
        const annualSet = new Set(dm.AnnualLeave || []);
        const casualSet = new Set(dm.CasualLeave || []);
        const sickSet = new Set(dm.SickLeave || []);
        const adjustSet = new Set(dm.AdjustLeave || []);

        leaveSet.forEach((uid) => {
          totalDailyHits += 1;
          const rec = ensureRec(uid);
          rec.hasLeave = true;
          rec.leaveDays += 1;
          const types = [];
          if (annualSet.has(uid)) types.push("年假");
          if (casualSet.has(uid)) types.push("事假");
          if (sickSet.has(uid)) types.push("病假");
          if (adjustSet.has(uid)) types.push("调休");
          rec.leaveDetails.push(`${md} ${types.length ? types.join("/") : "休假"}`);
        });
        (dm.Outward || []).forEach((uid) => (ensureRec(uid).outwardDays += 1));
        (dm.Business || []).forEach((uid) => (ensureRec(uid).businessDays += 1));
        (dm.AbsenteeismDuration || []).forEach((uid) => {
          totalDailyHits += 1;
          const rec = ensureRec(uid);
          rec.hasAbsent = true;
          rec.absentDays += 1;
          rec.absentDetails.push(`${md}`);
        });
      }
      // 若总览显示有人休假/旷工且单日探测成功命中的天数 > 0，标记为按日精确；否则仍保留 hasLeave/hasAbsent 标记避免误判为 0 天
      const summaryOffCount =
        (summaryMap.TotalVacationDayDuration || []).length + (summaryMap.AbsenteeismDuration || []).length;
      exactDaily = summaryOffCount === 0 || totalDailyHits > 0;
    }
  } else if (weekdays.length <= 14) {
    // 区间内全员零休假，也属于精确已知（0天休假）
    exactDaily = true;
  }

  const byName = new Map();
  for (const rec of statsByUid.values()) {
    if (rec.name) {
      byName.set(rec.name, rec);
    }
  }

  return {
    ok: true,
    exactDaily,
    memberCount: byName.size,
    byName,
    summaryNote: exactDaily
      ? `已融合北森考勤（${byName.size} 名下级，按日精确扣减休假）`
      : `已融合北森考勤（${byName.size} 名下级，超14工作日仅标记休假状态）`,
  };
}

export const BEISEN_TODO_CENTER_URL =
  "https://www.italent.cn/portal/convoy/RedirectPage?_qsrcapp=Italent&_qrt=html&_pageType=legacy&_restoreHref=https%3A%2F%2Fcloud.italent.cn%2FRedirectPage%3FbizName%3DTodoCenter%26showNav%3Dfalse%26ToApprovalCenter%3D1%26shadow_context%3D%257BappModel%253A%2522italent%2522%252Cuppid%253A%25223%2522%257D";

const BEISEN_QUERY_TODO_URL =
  "https://cloud.italent.cn/mrest/BeiseniTalent/TodoMrest/100000/ITodoProvider/QueryTodo?_qsrcapp=BeiseniTalent";

function decodeBasicHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function normalizeBeisenLinkUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return BEISEN_TODO_CENTER_URL;
  if (s.startsWith("//")) return `https:${s}`;
  if (s.startsWith("/")) return `https://cloud.italent.cn${s}`;
  return s;
}

/**
 * 拉取北森「我的待办 / 待我审批」列表 (status: 1)
 */
export async function fetchBeisenPendingTodos(identity, tenantId = "610779") {
  try {
    const staffId = String(identity?.staffId || "").trim();
    if (!staffId) return { total: 0, items: [] };
    const payload = {
      clientType: "PC",
      pageNum: 1,
      pageSize: 50,
      status: 1,
      messageChannelId: "",
      aggregationKey: "",
      sortDic: { CreatedTime: 2 },
    };
    const res = await bridgeProxyFetch({
      url: BEISEN_QUERY_TODO_URL,
      method: "POST",
      cookieDomain: "italent.cn",
      headers: {
        Accept: "application/json, text/plain, */*",
        "Content-Type": "application/json; charset=utf-8",
        "X-Sourced-By": "ajax",
        fapp: "BeiseniTalent",
        tenant_id: String(tenantId || "610779"),
        user_id: staffId,
      },
      body: payload,
    });
    if (res.status >= 400 || !res.text) return { total: 0, items: [] };
    const json = JSON.parse(res.text);
    const todoDatas = json?.data?.todoDatas || {};
    const rawList = Array.isArray(todoDatas.data) ? todoDatas.data : [];
    const total = Number(todoDatas.total ?? rawList.length) || rawList.length;

    const items = rawList.map((it) => {
      const title = decodeBasicHtmlEntities(it.title || "");
      const subTitle = decodeBasicHtmlEntities(it.subTitle || "");
      const content = decodeBasicHtmlEntities(it.content || "");
      const appName = decodeBasicHtmlEntities(it.appName || "待办");
      const senderName = decodeBasicHtmlEntities(it.user?.name || "");
      const linkName = decodeBasicHtmlEntities(it.linkName || "去审批");
      const displayTitle = [subTitle || title, content].filter(Boolean).join(" · ") || "待处理审批";
      return {
        todoId: String(it.todoId || ""),
        appName,
        title,
        subTitle,
        content,
        displayTitle,
        senderName,
        dateText: String(it.date || "").trim(),
        linkName: linkName.includes("审批") ? linkName : `${linkName}`,
        linkUrl: normalizeBeisenLinkUrl(it.linkUrl),
      };
    });

    return { total, items };
  } catch {
    return { total: 0, items: [] };
  }
}
