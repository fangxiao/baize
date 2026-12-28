/**
 * 海付 (hf.haierxj.com) 团队工时数据服务
 * 复用白泽薄壳 PROXY_FETCH（带 hf.haierxj.com 登录态 Cookie），零后端落库
 */

import { bridgeTabFetch } from "./bridge-client.js";

export const HAIFU_ORIGIN = "https://hf.haierxj.com";
export const HAIFU_LOGIN_URL = "https://hf.haierxj.com/#/report/input-by-person";
const HAIFU_USER_INFO_URL = `${HAIFU_ORIGIN}/api/be-seed-ilink-srv/api/sysUser/currentUserInfo`;
const HAIFU_CHART_DATA_URL = `${HAIFU_ORIGIN}/api/be-seed-ilink-srv/api/chart/data`;
const HAIFU_AIDEA_COVERAGE_URL = `${HAIFU_ORIGIN}/api/be-seed-ilink-srv/api/aideaAnalysis/personalCoverage`;
const HAIFU_AIDEA_RANK_URL = `${HAIFU_ORIGIN}/api/be-seed-ilink-srv/api/aideaAnalysis/rank`;
const HAIFU_COMPETITION_URL = `${HAIFU_ORIGIN}/api/be-seed-ilink-srv/api/competition/queryListByPage`;
const HAIFU_AIDEA_ALL_ROLES = ["test", "algorithm", "bigdata", "secops", "other", "dev"];
const HAIFU_COOKIE_DOMAIN = "hf.haierxj.com";

export class HaifuAuthError extends Error {
  constructor(message = "尚未登录海付系统或登录态已过期") {
    super(message);
    this.name = "HaifuAuthError";
    this.isAuthError = true;
  }
}

function formatYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function getPresetDateRange(preset = "7d") {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let start = new Date(today);
  let end = new Date(today);

  if (preset === "this_week") {
    const day = today.getDay() || 7; // 周一=1 ... 周日=7
    start.setDate(today.getDate() - (day - 1));
  } else if (preset === "last_week") {
    const day = today.getDay() || 7;
    end.setDate(today.getDate() - day);
    start = new Date(end);
    start.setDate(end.getDate() - 6);
  } else if (preset === "30d") {
    start.setDate(today.getDate() - 29);
  } else {
    // 默认近 7 天（含今天）
    start.setDate(today.getDate() - 6);
  }
  return { startDate: formatYmd(start), endDate: formatYmd(end) };
}

export function countWeekdays(startDateStr, endDateStr) {
  const s = new Date(`${startDateStr}T00:00:00`);
  const e = new Date(`${endDateStr}T00:00:00`);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime()) || e < s) return 5;
  let cnt = 0;
  const cur = new Date(s);
  let guard = 0;
  while (cur <= e && guard < 400) {
    const dow = cur.getDay();
    if (dow !== 0 && dow !== 6) cnt += 1;
    cur.setDate(cur.getDate() + 1);
    guard += 1;
  }
  return Math.max(cnt, 1);
}

function parseHaifuJson(resp, label = "海付接口") {
  const status = Number(resp?.status || 0);
  const finalUrl = String(resp?.url || "");
  const text = String(resp?.text || "").trim();

  if (
    status === 401 ||
    status === 403 ||
    finalUrl.includes("login") ||
    finalUrl.includes("sso") ||
    finalUrl.includes("iam")
  ) {
    throw new HaifuAuthError("尚未登录海付系统或登录已过期，请先打开海付页面完成登录");
  }
  if (!text) {
    throw new HaifuAuthError(`${label}返回为空，可能尚未登录海付`);
  }
  if (text.startsWith("<") || text.startsWith("<!DOCTYPE")) {
    throw new HaifuAuthError("海付返回了登录跳转页，请先在浏览器中登录海付");
  }

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${label}返回格式异常（HTTP ${status}）`);
  }

  // 常见后端未登录业务码判定
  const code = json?.code ?? json?.status;
  if (code === 401 || code === "401" || code === 403 || code === "403") {
    throw new HaifuAuthError(json?.msg || json?.message || "海付登录态已失效，请重新登录");
  }
  if (status >= 400) {
    throw new Error(json?.msg || json?.message || `${label}请求失败（HTTP ${status}）`);
  }
  return json;
}

async function haifuTabFetch({ url, method = "GET", headers = {}, body = null }) {
  try {
    return await bridgeTabFetch({
      tabUrlPrefix: `${HAIFU_ORIGIN}/`,
      url,
      method,
      headers,
      body,
    });
  } catch (err) {
    const msg = String(err?.message || "");
    if (msg.includes("TAB_NOT_FOUND")) {
      throw new HaifuAuthError("请先在浏览器打开海付页面 (hf.haierxj.com) 并保持标签页开启，再点击刷新同步");
    }
    if (msg.includes("v1.4.9")) {
      throw new HaifuAuthError(msg);
    }
    throw err;
  }
}

export async function fetchHaifuCurrentUser() {
  const resp = await haifuTabFetch({
    url: HAIFU_USER_INFO_URL,
    method: "GET",
    headers: {
      Accept: "application/json, text/plain, */*",
    },
  });
  const json = parseHaifuJson(resp, "海付用户信息");
  const d = json?.data && typeof json.data === "object" ? json.data : json || {};

  const empNo = String(
    d.loginName || d.sn || d.empNo || d.emp_no || d.employeeNo || d.userCode || d.workNo || d.account || ""
  ).trim();
  const userName = String(
    d.name || d.userName || d.realName || d.nickName || d.empName || d.emp_name || ""
  ).trim();
  const dept2 = String(d.dept2 || d.parentDeptName || d.secondDeptName || "").trim();
  const dept3 = String(d.dept3 || d.deptName || d.departmentName || d.orgName || d.thirdDeptName || "").trim();

  if (!empNo && !userName && !dept3 && json?.success === false) {
    throw new HaifuAuthError(json?.msg || json?.message || "未获取到海付当前登录用户信息");
  }

  return {
    empNo,
    userName,
    dept2,
    dept3,
    deptName: dept3 || dept2,
    raw: d,
  };
}

export async function fetchHaifuPersonMatrix(startDate, endDate, dateRange = "custom") {
  const payload = {
    data: {
      metricCode: "person_cc_matrix",
      chartType: "table",
      customStartDate: startDate,
      customEndDate: endDate,
      variableMap: {
        startDate,
        endDate,
      },
      ...(dateRange ? { dateRange } : {}),
      includeToday: true,
    },
  };

  const resp = await haifuTabFetch({
    url: HAIFU_CHART_DATA_URL,
    method: "POST",
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json;charset=UTF-8",
    },
    body: payload,
  });

  const json = parseHaifuJson(resp, "海付人员工时报表");
  const chartData = json?.data?.dataset ? json.data : json?.data?.data?.dataset ? json.data.data : json?.data || {};
  const dataset = Array.isArray(chartData?.dataset) ? chartData.dataset : [];
  const xaxis = Array.isArray(chartData?.xaxis) ? chartData.xaxis : [];

  const idxOf = (name, fallbackIdx) => {
    const i = xaxis.indexOf(name);
    return i >= 0 ? i : fallbackIdx;
  };

  const iEmpNo = idxOf("emp_no", 0);
  const iEmpName = idxOf("emp_name", 1);
  const iDept2 = idxOf("dept2", 2);
  const iDept3 = idxOf("dept3", 3);
  const iStatus = idxOf("emp_status", 4);
  const iCcPath = idxOf("cc_path", 5);
  const iWorkload = idxOf("workload", 6);

  const rows = [];
  for (const item of dataset) {
    const arr = Array.isArray(item?.data) ? item.data : Array.isArray(item) ? item : null;
    if (!arr || arr.length < 2) continue;
    const empNo = String(arr[iEmpNo] ?? "").trim();
    const empName = String(arr[iEmpName] ?? "").trim();
    if (!empNo && !empName) continue;
    const dept2 = String(arr[iDept2] ?? "").trim() || "未分配部门";
    const dept3 = String(arr[iDept3] ?? "").trim() || "未分配小组";
    const empStatus = String(arr[iStatus] ?? "").trim() || "在岗";
    const ccPath = String(arr[iCcPath] ?? "").trim() || "其他";
    const workload = Number(arr[iWorkload] ?? 0);
    rows.push({
      empNo,
      empName,
      dept2,
      dept3,
      empStatus,
      ccPath,
      workload: Number.isFinite(workload) ? workload : 0,
    });
  }
  return rows;
}

/**
 * 拉取海付官方「个人投入报表」(personal_effort_report)
 * 返回字段：primary_dept_id, primary_dept, second_level_dept_id, second_level_dept,
 * employee_no, employee_name, attendance_day, input_day, diffDay(出勤率 0~1), diffRatio(状态 "1"=正常 "0"=异常)
 */
export async function fetchHaifuEffortReport(startDate, endDate, dateRange = "01") {
  const payload = {
    data: {
      metricCode: "personal_effort_report",
      chartType: "table",
      customStartDate: startDate,
      customEndDate: endDate,
      variableMap: {
        startDate,
        endDate,
        orderBy: "diffRatio asc",
      },
      ...(dateRange ? { dateRange } : {}),
      includeToday: true,
    },
  };

  const resp = await haifuTabFetch({
    url: HAIFU_CHART_DATA_URL,
    method: "POST",
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json;charset=UTF-8",
    },
    body: payload,
  });

  const json = parseHaifuJson(resp, "海付个人投入报表");
  const chartData = json?.data?.dataset ? json.data : json?.data?.data?.dataset ? json.data.data : json?.data || {};
  const dataset = Array.isArray(chartData?.dataset) ? chartData.dataset : [];
  const xaxis = Array.isArray(chartData?.xaxis) ? chartData.xaxis : [];

  const idxOf = (name, fallbackIdx) => {
    const i = xaxis.indexOf(name);
    return i >= 0 ? i : fallbackIdx;
  };

  const iDept2 = idxOf("primary_dept", 1);
  const iDept3 = idxOf("second_level_dept", 3);
  const iEmpNo = idxOf("employee_no", 4);
  const iEmpName = idxOf("employee_name", 5);
  const iAttDay = idxOf("attendance_day", 6);
  const iInputDay = idxOf("input_day", 7);
  const iRatio = idxOf("diffDay", 8);
  const iStatus = idxOf("diffRatio", 9);

  const byEmpNo = new Map();
  const byName = new Map();
  for (const item of dataset) {
    const arr = Array.isArray(item?.data) ? item.data : Array.isArray(item) ? item : null;
    if (!arr || arr.length < 6) continue;
    const empNo = String(arr[iEmpNo] ?? "").trim();
    const empName = String(arr[iEmpName] ?? "").trim();
    if (!empNo && !empName) continue;
    const attendanceDay = Number(arr[iAttDay] ?? 0);
    const inputDay = Number(arr[iInputDay] ?? 0);
    const ratioRaw = Number(arr[iRatio] ?? 0);
    const statusRaw = String(arr[iStatus] ?? "").trim();
    const rec = {
      dept2: String(arr[iDept2] ?? "").trim(),
      dept3: String(arr[iDept3] ?? "").trim(),
      empNo,
      empName,
      attendanceDay: Number.isFinite(attendanceDay) ? attendanceDay : 0,
      inputDay: Number.isFinite(inputDay) ? inputDay : 0,
      attendanceRate: Number.isFinite(ratioRaw) ? Math.round(ratioRaw * 1000) / 10 : 0, // 0.8000 -> 80.0
      statusCode: statusRaw, // "1"=正常, "0"=异常
      isNormal: statusRaw === "1",
    };
    if (empNo) byEmpNo.set(empNo.toUpperCase(), rec);
    if (empName) byName.set(empName, rec);
  }
  return { byEmpNo, byName, count: byEmpNo.size || byName.size };
}

export function extractDeptHierarchy(rows) {
  const map = new Map();
  for (const r of rows || []) {
    if (!map.has(r.dept2)) map.set(r.dept2, new Set());
    map.get(r.dept2).add(r.dept3);
  }
  const dept2List = Array.from(map.keys()).sort((a, b) => a.localeCompare(b, "zh-CN"));
  const dept3ByDept2 = {};
  for (const d2 of dept2List) {
    dept3ByDept2[d2] = Array.from(map.get(d2)).sort((a, b) => a.localeCompare(b, "zh-CN"));
  }
  return { dept2List, dept3ByDept2 };
}

export function detectUserDepartment(currentUser, rows, beisenTeam = null) {
  if (!rows || rows.length === 0) return { dept2: "", dept3: "", matchedBy: "none" };

  // 优先级 1：通过北森「我的下级」成员反推我负责的部门（最准确，尤其适合管理者本人不填项目工时的场景）
  if (beisenTeam?.ok && beisenTeam?.byName instanceof Map && beisenTeam.byName.size > 0) {
    const pairCount = new Map();
    const bsDeptCount = new Map();
    for (const [name, rec] of beisenTeam.byName.entries()) {
      if (rec?.dept) {
        bsDeptCount.set(rec.dept, (bsDeptCount.get(rec.dept) || 0) + 1);
      }
      const matchedRow = rows.find((r) => r.empName === name);
      if (matchedRow) {
        const key = `${matchedRow.dept2}|||${matchedRow.dept3}`;
        pairCount.set(key, (pairCount.get(key) || 0) + 1);
      }
    }
    if (pairCount.size > 0) {
      const topKey = Array.from(pairCount.entries()).sort((a, b) => b[1] - a[1])[0][0];
      const [dept2, dept3] = topKey.split("|||");
      return { dept2, dept3, matchedBy: "beisen_team" };
    }
    if (bsDeptCount.size > 0) {
      const topDept = Array.from(bsDeptCount.entries()).sort((a, b) => b[1] - a[1])[0][0];
      const exact3 = rows.find((r) => r.dept3 === topDept || topDept.includes(r.dept3) || r.dept3.includes(topDept));
      if (exact3) return { dept2: exact3.dept2, dept3: exact3.dept3, matchedBy: "beisen_dept" };
    }
  }

  // 优先级 2：按当前登录人工号 / 姓名直接匹配
  const empNoUpper = String(currentUser?.empNo || "").trim().toUpperCase();
  const userName = String(currentUser?.userName || "").trim();

  if (empNoUpper) {
    const byNo = rows.find((r) => r.empNo.toUpperCase() === empNoUpper);
    if (byNo) {
      return { dept2: byNo.dept2, dept3: byNo.dept3, matchedBy: "emp_no" };
    }
  }
  if (userName) {
    const byName = rows.find((r) => r.empName === userName);
    if (byName) {
      return { dept2: byName.dept2, dept3: byName.dept3, matchedBy: "emp_name" };
    }
  }

  // 优先级 3：按 currentUserInfo 返回的部门名匹配
  const rawDept3 = String(currentUser?.dept3 || "").trim();
  const rawDept2 = String(currentUser?.dept2 || "").trim();
  if (rawDept3) {
    const exact3 = rows.find((r) => r.dept3 === rawDept3 || rawDept3.includes(r.dept3) || r.dept3.includes(rawDept3));
    if (exact3) return { dept2: exact3.dept2, dept3: exact3.dept3, matchedBy: "dept3_name" };
    const exact2 = rows.find((r) => r.dept2 === rawDept3 || rawDept3.includes(r.dept2));
    if (exact2) return { dept2: exact2.dept2, dept3: "", matchedBy: "dept2_name" };
  }
  if (rawDept2) {
    const exact2 = rows.find((r) => r.dept2 === rawDept2 || rawDept2.includes(r.dept2));
    if (exact2) return { dept2: exact2.dept2, dept3: "", matchedBy: "dept2_name" };
  }

  return { dept2: "", dept3: "", matchedBy: "none" };
}

export function aggregateHaifuTeamData(
  rows,
  {
    dept2 = "",
    dept3 = "",
    search = "",
    expectedDays = 5,
    sortMode = "asc",
    beisenTeam = null,
    effortReport = null,
    onlySelfEmpNo = "",
    onlySelfName = "",
  } = {}
) {
  const kw = String(search || "").trim().toLowerCase();
  const selfNoUpper = String(onlySelfEmpNo || "").trim().toUpperCase();
  const selfNameTrim = String(onlySelfName || "").trim();
  const filterSelf = Boolean(selfNoUpper || selfNameTrim);

  const filtered = (rows || []).filter((r) => {
    if (filterSelf) {
      const hitNo = selfNoUpper && r.empNo.toUpperCase() === selfNoUpper;
      const hitName = selfNameTrim && r.empName === selfNameTrim;
      if (!hitNo && !hitName) return false;
      return true;
    }
    if (dept2 && r.dept2 !== dept2) return false;
    if (dept3 && r.dept3 !== dept3) return false;
    if (kw) {
      const hit =
        r.empName.toLowerCase().includes(kw) ||
        r.empNo.toLowerCase().includes(kw) ||
        r.ccPath.toLowerCase().includes(kw) ||
        r.dept3.toLowerCase().includes(kw);
      if (!hit) return false;
    }
    return true;
  });

  const memberMap = new Map();
  const ccMap = new Map();

  for (const r of filtered) {
    const key = r.empNo || r.empName;
    if (!memberMap.has(key)) {
      memberMap.set(key, {
        empNo: r.empNo,
        empName: r.empName,
        dept2: r.dept2,
        dept3: r.dept3,
        empStatus: r.empStatus,
        totalWorkload: 0,
        ccMap: new Map(),
      });
    }
    const m = memberMap.get(key);
    m.totalWorkload += r.workload;
    m.ccMap.set(r.ccPath, (m.ccMap.get(r.ccPath) || 0) + r.workload);

    if (!ccMap.has(r.ccPath)) {
      ccMap.set(r.ccPath, { ccPath: r.ccPath, totalWorkload: 0, members: new Set() });
    }
    const c = ccMap.get(r.ccPath);
    c.totalWorkload += r.workload;
    c.members.add(key);
  }

  const exactDaily = Boolean(beisenTeam?.ok && beisenTeam?.exactDaily);
  const byName = beisenTeam?.ok && beisenTeam?.byName instanceof Map ? beisenTeam.byName : null;

  const members = Array.from(memberMap.values()).map((m) => {
    const total = Math.round(m.totalWorkload * 100) / 100;
    const items = Array.from(m.ccMap.entries())
      .map(([ccPath, workload]) => ({ ccPath, workload: Math.round(workload * 100) / 100 }))
      .sort((a, b) => b.workload - a.workload);

    const bs = byName ? byName.get(m.empName) || null : null;
    const ef =
      effortReport?.byEmpNo?.get(String(m.empNo || "").toUpperCase()) ||
      effortReport?.byName?.get(m.empName) ||
      null;

    const leaveDays = exactDaily && bs ? Number(bs.leaveDays || 0) : 0;
    const absentDays = exactDaily && bs ? Number(bs.absentDays || 0) : 0;
    const hasLeave = Boolean(bs?.hasLeave || leaveDays > 0);
    const hasAbsent = Boolean(bs?.hasAbsent || absentDays > 0);
    const isHaierGroup = /^\d+$/.test(String(m.empNo || "").trim());
    const empCategory = isHaierGroup
      ? "海尔集团编"
      : /^WB/i.test(String(m.empNo || "").trim())
        ? "外包编"
        : "消金编";
    const leaveDetails = bs?.leaveDetails || [];
    const absentDetails = (bs?.absentDetails || []).map((d) => `${d} 缺卡/缺勤`);

    const officialAttDay = ef ? ef.attendanceDay : expectedDays;
    const officialInputDay = ef ? ef.inputDay : total;
    const attendanceRate = ef
      ? ef.attendanceRate
      : officialAttDay > 0
        ? Math.round((total / officialAttDay) * 1000) / 10
        : 0;
    const haifuStatusNormal = ef ? ef.isNormal : total >= Math.max(0, expectedDays - 0.5);
    const haifuStatusText = ef ? (ef.isNormal ? "正常" : "异常") : haifuStatusNormal ? "正常" : "异常";

    // 仅以北森「已审批休假」直接扣减应填天数；缺卡/缺勤(原旷工)因可能是漏打卡或集团休假未同步，单独作为待确认线索，不与休假划等号
    const adjustedExpected = Math.max(0, Math.round((officialAttDay - leaveDays) * 100) / 100);
    const effectiveTotal = Math.round((officialInputDay + leaveDays) * 100) / 100;
    const gapDays = Math.round(Math.max(0, adjustedExpected - officialInputDay) * 100) / 100;
    const overDays = Math.round(Math.max(0, officialInputDay - adjustedExpected) * 100) / 100;
    const anomalyRate = Math.max(0, Math.round((100 - attendanceRate) * 10) / 10);

    let level = "ok";
    if (leaveDays > 0 && officialInputDay > adjustedExpected + 0.4) {
      level = "over";
    } else if (!haifuStatusNormal) {
      if (leaveDays > 0 && officialInputDay + leaveDays >= officialAttDay - 0.5) {
        level = "ok_leave";
      } else if (hasAbsent || (!exactDaily && hasLeave)) {
        level = "leave_uncertain";
      } else {
        level = "low";
      }
    } else if (hasAbsent) {
      level = "leave_uncertain";
    } else if (officialInputDay > officialAttDay + 0.5) {
      level = "high";
    } else if (leaveDays > 0) {
      level = "ok_leave";
    }

    return {
      empNo: m.empNo,
      empName: m.empName,
      dept2: m.dept2,
      dept3: m.dept3,
      empStatus: m.empStatus,
      isHaierGroup,
      empCategory,
      totalWorkload: total,
      officialAttDay,
      officialInputDay,
      attendanceRate,
      haifuStatusNormal,
      haifuStatusText,
      hasOfficialEffort: Boolean(ef),
      leaveDays,
      absentDays,
      offDays: leaveDays,
      hasLeave,
      hasAbsent,
      hasOff: hasLeave || hasAbsent,
      leaveDetails,
      absentDetails,
      offDetails: [...leaveDetails, ...absentDetails],
      adjustedExpected,
      effectiveTotal,
      gapDays,
      overDays,
      anomalyRate,
      beisen: bs,
      level,
      items,
    };
  });

  if (sortMode === "anomaly") {
    members.sort(
      (a, b) =>
        Number(a.haifuStatusNormal) - Number(b.haifuStatusNormal) ||
        a.attendanceRate - b.attendanceRate ||
        a.empName.localeCompare(b.empName, "zh-CN")
    );
  } else if (sortMode === "desc") {
    members.sort((a, b) => b.officialInputDay - a.officialInputDay || a.empName.localeCompare(b.empName, "zh-CN"));
  } else if (sortMode === "name") {
    members.sort((a, b) => a.empName.localeCompare(b.empName, "zh-CN"));
  } else {
    // 默认：海付异常且非休假的排最前，其次按出勤率升序
    members.sort(
      (a, b) =>
        Number(a.level !== "low") - Number(b.level !== "low") ||
        a.attendanceRate - b.attendanceRate ||
        a.empName.localeCompare(b.empName, "zh-CN")
    );
  }

  const totalWorkload = Math.round(members.reduce((acc, m) => acc + m.totalWorkload, 0) * 100) / 100;
  const totalLeaveDays = Math.round(members.reduce((acc, m) => acc + m.offDays, 0) * 100) / 100;
  const avgWorkload = members.length > 0 ? Math.round((totalWorkload / members.length) * 100) / 100 : 0;
  const lowMembers = members.filter((m) => m.level === "low");
  const highMembers = members.filter((m) => m.level === "high");

  const ccSummary = Array.from(ccMap.values())
    .map((c) => {
      const w = Math.round(c.totalWorkload * 100) / 100;
      return {
        ccPath: c.ccPath,
        totalWorkload: w,
        headcount: c.members.size,
        ratio: totalWorkload > 0 ? Math.round((w / totalWorkload) * 1000) / 10 : 0,
      };
    })
    .sort((a, b) => b.totalWorkload - a.totalWorkload);

  return {
    members,
    ccSummary,
    stats: {
      memberCount: members.length,
      totalWorkload,
      totalLeaveDays,
      avgWorkload,
      expectedDays,
      lowThreshold: Math.round(Math.max(0.5, expectedDays - 0.5) * 100) / 100,
      lowCount: lowMembers.length,
      highCount: highMembers.length,
      beisenFused: Boolean(beisenTeam?.ok && beisenTeam?.memberCount > 0),
      exactDaily,
    },
    lowMembers,
  };
}

export function getMonthDateRange(ymStr) {
  const [y, m] = String(ymStr || "").split("-").map(Number);
  const now = new Date();
  const year = y || now.getFullYear();
  const month = m || now.getMonth() + 1;
  const lastDay = new Date(year, month, 0).getDate();
  const mm = String(month).padStart(2, "0");
  return {
    startDate: `${year}-${mm}-01`,
    endDate: `${year}-${mm}-${String(lastDay).padStart(2, "0")}`,
    ym: `${year}-${mm}`,
  };
}

export async function fetchHaifuAideaCoverage({ startDate, endDate, minCount = 2, roleList = HAIFU_AIDEA_ALL_ROLES }) {
  const resp = await haifuTabFetch({
    url: HAIFU_AIDEA_COVERAGE_URL,
    method: "POST",
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json;charset=UTF-8",
    },
    body: {
      data: {
        startDate,
        endDate,
        roleList,
        minCount: Math.max(1, Number(minCount) || 1),
      },
    },
  });
  const json = parseHaifuJson(resp, "海付 AI 需求覆盖率");
  return json?.data || {};
}

export function getAideaPresetDateRange(preset = "month") {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let start = new Date(today);
  let end = new Date(today);

  if (preset === "30d") {
    start.setDate(today.getDate() - 29);
  } else if (preset === "90d") {
    start.setDate(today.getDate() - 89);
  } else if (preset === "180d") {
    start.setDate(today.getDate() - 179);
  } else {
    // 默认本月 1 号 ~ 今天
    start = new Date(today.getFullYear(), today.getMonth(), 1);
  }
  return { startDate: formatYmd(start), endDate: formatYmd(end) };
}

export async function fetchHaifuAideaRank(startDate, endDate) {
  const resp = await haifuTabFetch({
    url: HAIFU_AIDEA_RANK_URL,
    method: "POST",
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json;charset=UTF-8",
    },
    body: {
      data: {
        startDate,
        endDate,
        type: "personal",
      },
    },
  });
  const json = parseHaifuJson(resp, "海付个人 AI 需求统计");
  const rank = Array.isArray(json?.data?.rank) ? json.data.rank : [];
  const byName = new Map();
  for (const item of rank) {
    const name = String(item?.name || "").trim();
    if (!name) continue;
    byName.set(name, {
      name,
      aiCount: Number(item?.aiCount ?? 0) || 0,
      nonAiCount: Number(item?.nonAiCount ?? 0) || 0,
      totalCount: Number(item?.totalCount ?? 0) || 0,
      coverage: Number(item?.coverage ?? 0) || 0,
    });
  }
  return { startDate, endDate, rank, byName };
}

/**
 * 并行拉取 rank（精确 aiCount / totalCount / coverage）与 personalCoverage（补齐部门未覆盖人员）
 */
export async function fetchHaifuAideaProgressByRange(startDate, endDate) {
  const [rankRes, covData] = await Promise.all([
    fetchHaifuAideaRank(startDate, endDate),
    fetchHaifuAideaCoverage({ startDate, endDate, minCount: 1 }).catch(() => ({})),
  ]);
  return {
    startDate,
    endDate,
    rankByName: rankRes.byName,
    uncoveredList: Array.isArray(covData?.uncoveredList) ? covData.uncoveredList : [],
  };
}

export function buildDeptAideaSummary({
  aideaData,
  dept2 = "",
  dept3 = "",
  rawWorkloadRows = [],
  onlySelfName = "",
}) {
  const rankByName = aideaData?.rankByName instanceof Map ? aideaData.rankByName : new Map();
  const uncoveredList = Array.isArray(aideaData?.uncoveredList) ? aideaData.uncoveredList : [];

  // 1. 合并该部门已知全员名单（来自海付工时矩阵 + uncoveredList 补齐 0 需求人员）
  const memberMap = new Map();
  for (const r of rawWorkloadRows || []) {
    if (dept2 && r.dept2 !== dept2) continue;
    if (dept3 && r.dept3 !== dept3) continue;
    if (!r.empName) continue;
    if (!memberMap.has(r.empName)) {
      memberMap.set(r.empName, {
        empName: r.empName,
        empNo: r.empNo || "",
        dept2: r.dept2,
        dept3: r.dept3,
      });
    }
  }
  for (const grp of uncoveredList) {
    const g2 = String(grp?.deptLevel2 || "").trim() || "未分配部门";
    const g3 = String(grp?.deptLevel3 || "").trim() || "未分配小组";
    if (dept2 && g2 !== dept2) continue;
    if (dept3 && g3 !== dept3) continue;
    for (const p of grp?.persons || []) {
      const name = String(p?.name || "").trim();
      if (!name || memberMap.has(name)) continue;
      memberMap.set(name, { empName: name, empNo: "", dept2: g2, dept3: g3 });
    }
  }

  const selfTrim = String(onlySelfName || "").trim();
  const baseList = Array.from(memberMap.values()).filter((m) => (!selfTrim ? true : m.empName === selfTrim));

  // 2. 匹配每个人的精确 aiCount / totalCount / coverage
  const members = baseList.map((m) => {
    const rk = rankByName.get(m.empName);
    const aiCount = rk ? rk.aiCount : 0;
    const nonAiCount = rk ? rk.nonAiCount : 0;
    const totalCount = rk ? rk.totalCount : 0;
    const coverage = rk ? rk.coverage : 0;
    const isMet = aiCount > 0;
    return {
      ...m,
      aiCount,
      nonAiCount,
      totalCount,
      coverage,
      isMet,
    };
  });

  // 按 AI 需求数从少到多排序（0 个/最少的排在最前面，方便一眼发现未达标人员）
  members.sort((a, b) => a.aiCount - b.aiCount || a.coverage - b.coverage || a.empName.localeCompare(b.empName, "zh-CN"));

  const totalMembers = members.length;
  const totalAiCount = members.reduce((acc, m) => acc + m.aiCount, 0);
  const metCount = members.filter((m) => m.isMet).length;
  const unmetMembers = members.filter((m) => !m.isMet);
  const unmetCount = unmetMembers.length;
  const metRate = totalMembers > 0 ? Math.round((metCount / totalMembers) * 1000) / 10 : 0;

  return {
    members,
    unmetMembers,
    stats: {
      totalCount: totalMembers,
      totalAiCount,
      metCount,
      unmetCount,
      metRate,
    },
  };
}

/**
 * 拉取指定月份 (YYYY-MM) 的敏捷小组成绩榜单
 */
export async function fetchHaifuCompetitionMonth(ymStr) {
  const [yearStr] = String(ymStr || "").split("-");
  const year = Number(yearStr) || new Date().getFullYear();
  const table = `ads_month_assessment_bz_${year}`;
  const payload = {
    data: {
      current: 1,
      size: 9999,
      scope: "team",
      dataDate: ymStr,
      table,
      fields: [],
      orderBy: [
        { field: "rank_in_track", direction: "asc" },
        { field: "team_id", direction: "asc" },
      ],
      where: {
        or: [
          {
            and: [
              {
                field: "data_date",
                operator: "=",
                fieldType: "string",
                value: ymStr,
              },
            ],
          },
        ],
      },
    },
  };

  const resp = await haifuTabFetch({
    url: HAIFU_COMPETITION_URL,
    method: "POST",
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json;charset=UTF-8",
    },
    body: payload,
  });
  const json = parseHaifuJson(resp, `海付敏捷成绩(${ymStr})`);
  const records = Array.isArray(json?.data?.records) ? json.data.records : [];
  return records.map((r) => ({
    dataDate: String(r.dataDate || ymStr),
    teamId: String(r.teamId || ""),
    teamName: String(r.teamName || "").trim(),
    primaryDeptName: String(r.primaryDeptName || "").trim(),
    secondaryDeptName: String(r.secondaryDeptName || "").trim(),
    bd: Number(r.bd ?? 0),
    bk: Number(r.bk ?? 0),
    bh: Number(r.bh ?? 0),
    bs: Number(r.bs ?? 0),
    bY: Number(r.bY ?? r.by ?? 0),
    totalScore: Number(r.totalScore ?? 0),
    track: String(r.track || ""),
    rankInTrack: Number(r.rankInTrack ?? 0),
    totalCount: Number(r.totalCount ?? records.length) || records.length,
  }));
}

export function buildCompetitionMonthList(rangeMode = "last_month") {
  const now = new Date();
  const curY = now.getFullYear();
  const curM = now.getMonth() + 1; // 1..12
  const list = [];
  if (rangeMode === "last_month") {
    const d = new Date(curY, curM - 2, 1);
    list.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
    return list;
  }
  if (rangeMode === "year") {
    for (let m = 1; m <= curM; m++) {
      list.push(`${curY}-${String(m).padStart(2, "0")}`);
    }
    return list;
  }
  const count = rangeMode === "3m" ? 3 : 6;
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(curY, curM - 1 - i, 1);
    list.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  }
  return list;
}

export function buildCompetitionMonthListByRange(startYm, endYm) {
  const [sy, sm] = String(startYm || "").split("-").map(Number);
  const [ey, em] = String(endYm || "").split("-").map(Number);
  if (!sy || !sm || !ey || !em) return buildCompetitionMonthList("6m");
  const start = new Date(sy, sm - 1, 1);
  const end = new Date(ey, em - 1, 1);
  if (end < start) return [];
  const list = [];
  const cur = new Date(start);
  let guard = 0;
  while (cur <= end && guard < 24) {
    list.push(`${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, "0")}`);
    cur.setMonth(cur.getMonth() + 1);
    guard += 1;
  }
  return list;
}

/**
 * 并发拉取指定起止月份区间 [startYm, endYm] 的敏捷小组成绩
 */
export async function fetchHaifuCompetitionMultiMonth(startYm, endYm) {
  const months = buildCompetitionMonthListByRange(startYm, endYm);
  const queue = [...months];
  const byMonth = new Map();
  const worker = async () => {
    while (queue.length > 0) {
      const ym = queue.shift();
      try {
        const records = await fetchHaifuCompetitionMonth(ym);
        if (records.length > 0) {
          byMonth.set(ym, records);
        }
      } catch (err) {
        if (err instanceof HaifuAuthError || err?.isAuthError) throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, months.length) }, () => worker()));

  const validMonths = months.filter((ym) => byMonth.has(ym));
  const teamMap = new Map();
  for (const ym of validMonths) {
    for (const r of byMonth.get(ym) || []) {
      const key = r.teamId || r.teamName;
      if (!teamMap.has(key)) {
        teamMap.set(key, {
          teamId: r.teamId,
          teamName: r.teamName,
          primaryDeptName: r.primaryDeptName,
          secondaryDeptName: r.secondaryDeptName,
        });
      }
    }
  }
  const teams = Array.from(teamMap.values()).sort(
    (a, b) =>
      a.secondaryDeptName.localeCompare(b.secondaryDeptName, "zh-CN") ||
      a.teamName.localeCompare(b.teamName, "zh-CN")
  );
  return { startYm, endYm, months: validMonths, byMonth, teams };
}
