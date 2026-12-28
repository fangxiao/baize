#!/usr/bin/env python3
"""
北森 (iTalent) 个人考勤自动化查询、官方考勤值 (H÷D + W÷N) 核算与目标冲刺规划工具

官方考勤值（日均工时口径）公式：
  考勤值 = H ÷ D + W ÷ N
  - H (月工作时长)：本月正常满勤工作日累计全工时（含午休1h；半天班/请假/出差无打卡/异常考勤按 0 工时计）
  - D (实际考勤日)：有正常满勤考勤记录的工作日天数
  - W (周六工时)  ：周六加班时长（单日 >= 4 小时才计入；周日加班不计入 W，也不加分）
  - N (月工作日)  ：全月周一至周五的工作日总数（不含周日，法定调休按北森配置）
"""

from __future__ import annotations

import argparse
import calendar
import concurrent.futures
import datetime as dt
import http.cookiejar
import json
import math
import os
import re
import sys
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent
SESSION_FILE = Path(os.environ.get("BEISEN_SESSION_FILE", str(BASE_DIR / ".beisen_session.json")))
KEEPALIVE_LOG = BASE_DIR / ".keepalive.log"
BROWSER_PROFILE_DIR = BASE_DIR / ".browser_profile"

PORTAL_HOME_URL = "https://www.italent.cn/"
ATTENDANCE_APP_URL = (
    "https://cloud.italent.cn/attendance"
    "?metaObjName=Attendance.AttendanceStatistics"
    "&app=Attendance"
    "&viewName=Attendance.AttendanceDataRecordNavView"
    "&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D"
)
INDEX_PAGE_URL = (
    "https://cloud.italent.cn/api/v2/UI/IndexPage"
    "?metaObjName=Attendance.AttendanceStatistics"
    "&app=Attendance"
    "&viewName=Attendance.AttendanceDataRecordNavView"
    "&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D"
)
EMP_TABLE_URL = (
    "https://cloud.italent.cn/api/v2/UI/TableList"
    "?viewName=Attendance.SingleObjectListView.EmpAttendanceDataList"
    "&metaObjName=Attendance.AttendanceStatistics"
    "&app=Attendance"
    "&PaaS-SourceApp=Attendance"
    "&PaaS-CurrentView=Attendance.AttendanceDataRecordNavView"
    "&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D"
    "&_qsrcapp=attendance"
)
FILLCHECK_TABLE_URL = (
    "https://cloud.italent.cn/api/v2/UI/TableList"
    "?viewName=Attendance.SingleObjectListView.FillCheckTableList"
    "&metaObjName=Attendance.FillCheckRecord"
    "&app=Attendance"
    "&PaaS-SourceApp=Attendance"
    "&PaaS-CurrentView=Attendance.ForMyFillCheckNavView"
    "&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D"
    "&_qsrcapp=attendance"
)
DETAIL_URL_TPL = (
    "https://cloud.italent.cn/api/v2/UI/DetailPage"
    "?metaObjName=Attendance.AttendanceStatistics&app=Attendance&id={oid}&{sign}"
)

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


class SessionExpiredError(RuntimeError):
    pass


def round_score(val: float) -> float:
    """标准四舍五入保留两位小数（10月 10.8444 -> 10.84）。"""
    return round(val + 1e-9, 2)


def cookie_str_to_dict(cookie_str: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for part in cookie_str.split(";"):
        part = part.strip()
        if "=" in part:
            k, v = part.split("=", 1)
            out[k.strip()] = v.strip()
    return out


def cookie_dict_to_str(cmap: dict[str, str]) -> str:
    return "; ".join(f"{k}={v}" for k, v in cmap.items() if k)


class BeisenClient:
    def __init__(self, session: dict[str, str]) -> None:
        self.session = session
        self.cookie_map = cookie_str_to_dict(session.get("cookie", ""))
        self.cookie_dirty = False
        self._lock = threading.Lock()

    def current_cookie_header(self) -> str:
        with self._lock:
            return cookie_dict_to_str(self.cookie_map)

    def _absorb_cookie_jar(self, jar: http.cookiejar.CookieJar) -> None:
        with self._lock:
            for c in jar:
                if c.value and self.cookie_map.get(c.name) != c.value:
                    self.cookie_map[c.name] = c.value
                    self.cookie_dirty = True

    def persist_if_updated(self, force: bool = False) -> bool:
        with self._lock:
            if not self.cookie_dirty and not force:
                return False
            self.session["cookie"] = cookie_dict_to_str(self.cookie_map)
            save_session(self.session)
            self.cookie_dirty = False
            return True

    def request_raw(
        self,
        url: str,
        payload: dict[str, Any] | None = None,
        expect_json: bool = True,
    ) -> Any:
        jar = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        method = "POST" if body is not None else "GET"
        headers = {
            "Accept": (
                "application/json, application/xml, text/play, text/html, */*"
                if expect_json
                else "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8"
            ),
            "Accept-Language": "zh-CN,zh;q=0.9",
            "Cookie": self.current_cookie_header(),
            "Origin": "https://www.italent.cn",
            "Referer": "https://www.italent.cn/",
            "User-Agent": USER_AGENT,
        }
        if expect_json:
            headers["Content-Type"] = "application/json; charset=utf-8"
            headers["X-Sourced-By"] = "ajax"

        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with opener.open(req, timeout=15) as resp:
                final_url = resp.geturl()
                text = resp.read().decode("utf-8", errors="replace")
                self._absorb_cookie_jar(jar)
                if "login.italent.cn" in final_url.lower():
                    raise SessionExpiredError("已重定向至北森登录页，Cookie 已过期。")
                if not expect_json:
                    return text
                try:
                    return json.loads(text)
                except json.JSONDecodeError as exc:
                    raise SessionExpiredError("北森返回非 JSON 内容，登录态(Cookie)可能已过期。") from exc
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            self._absorb_cookie_jar(jar)
            if exc.code in (401, 403) or "login" in err_body.lower():
                raise SessionExpiredError(f"北森鉴权失效 (HTTP {exc.code})。") from exc
            raise RuntimeError(f"北森接口返回错误 HTTP {exc.code}: {err_body[:300]}") from exc


def auto_discover_identity(cookie: str) -> dict[str, str]:
    cmap = cookie_str_to_dict(cookie)
    tenant_id = cmap.get("iTalent-tenantId", "")
    staff_id = ""
    for k in cmap:
        if k.startswith("key-") and k[4:].isdigit():
            staff_id = k[4:]
            break
    staff_text = staff_id
    try:
        tmp_client = BeisenClient({"cookie": cookie})
        idx = tmp_client.request_raw(INDEX_PAGE_URL, expect_json=True)
        sf_biz = (
            ((idx.get("sub_cmps") or {}).get("active_view") or {})
            .get("sub_cmps", {})
            .get("search_form", {})
            .get("biz_data", {})
        )
        staff_obj = sf_biz.get("Attendance.AttendanceStatistics.StaffId") or {}
        if staff_obj.get("value"):
            staff_id = str(staff_obj["value"])
        if staff_obj.get("text"):
            staff_text = str(staff_obj["text"])
    except Exception:
        pass
    return {
        "cookie": cookie,
        "staff_id": staff_id,
        "staff_text": staff_text or staff_id,
        "tenant_id": tenant_id,
    }


def load_session() -> dict[str, str]:
    env_cookie = os.environ.get("BEISEN_COOKIE", "").strip()
    if env_cookie and not SESSION_FILE.exists():
        info = auto_discover_identity(parse_cookie_input(env_cookie))
        if os.environ.get("BEISEN_STAFF_ID"):
            info["staff_id"] = os.environ["BEISEN_STAFF_ID"]
        return info
    if not SESSION_FILE.exists():
        raise SessionExpiredError(
            f"未找到本地登录态文件 {SESSION_FILE.name}，请先运行 `python3 kaoqin.py --login` 或 `--update-cookie`。"
        )
    return json.loads(SESSION_FILE.read_text(encoding="utf-8"))


def save_session(data: dict[str, str]) -> None:
    data["updated_at"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
    SESSION_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(SESSION_FILE, 0o600)
    except OSError:
        pass


def log_keepalive(msg: str) -> None:
    ts = dt.datetime.now().astimezone().isoformat(timespec="seconds")
    with KEEPALIVE_LOG.open("a", encoding="utf-8") as f:
        f.write(f"[{ts}] {msg}\n")


def parse_cookie_input(raw: str) -> str:
    raw = raw.strip()
    m = re.search(r"(?:-b|--cookie)\s+['\"]([^'\"]+)['\"]", raw)
    if m:
        return m.group(1).strip()
    m2 = re.search(r"-H\s+['\"][Cc]ookie:\s*([^'\"]+)['\"]", raw)
    if m2:
        return m2.group(1).strip()
    return raw


def extract_leave_hours(det: dict[str, str], remark: str) -> float:
    mock_raw = det.get("MockEveryDayDetails", "")
    if mock_raw and mock_raw != "{}":
        try:
            md = json.loads(mock_raw)
            hour_vals = [float(v) for k, v in md.items() if k.startswith("CustomItemHour") and v]
            if hour_vals:
                return sum(hour_vals)
            if md.get("TotalVacationDayDuration"):
                return float(md["TotalVacationDayDuration"]) * 8.0
        except Exception:
            pass

    biz_raw = det.get("BusinessRecordInfo", "")
    if biz_raw and biz_raw != "[]":
        try:
            items = json.loads(biz_raw)
            total_h = 0.0
            for it in items:
                if it.get("BizType") == 1 and it.get("StartDateTime") and it.get("StopDateTime"):
                    t1 = dt.datetime.fromisoformat(it["StartDateTime"])
                    t2 = dt.datetime.fromisoformat(it["StopDateTime"])
                    hrs = max(0.0, (t2 - t1).total_seconds() / 3600.0)
                    noon_start = t1.replace(hour=12, minute=0, second=0)
                    noon_end = t1.replace(hour=13, minute=0, second=0)
                    overlap = max(0.0, (min(t2, noon_end) - max(t1, noon_start)).total_seconds() / 3600.0)
                    total_h += max(0.0, hrs - overlap)
            if total_h > 0:
                return round(total_h, 2)
        except Exception:
            pass

    if "假" in (remark or ""):
        m = re.search(r"(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})", remark or "")
        if m:
            h1, m1, h2, m2 = map(int, m.groups())
            hrs = (h2 * 60 + m2 - (h1 * 60 + m1)) / 60.0
            if h1 <= 12 and h2 >= 13:
                hrs -= 1.0
            return max(0.0, round(hrs, 2))
    return 0.0


def extract_trip_hours(det: dict[str, str]) -> float:
    mock_raw = det.get("MockEveryDayDetails", "")
    if mock_raw and mock_raw != "{}":
        try:
            md = json.loads(mock_raw)
            by_min = (
                float(md.get("BusinessExcludeVacation") or 0.0)
                + float(md.get("OutwardExcludeVacation") or 0.0)
            ) / 60.0
            by_hr = float(md.get("BusinessHour") or 0.0) + float(md.get("OutwardHour") or 0.0)
            by_day = (float(md.get("Business") or 0.0) + float(md.get("Outward") or 0.0)) * 8.0
            return round(max(by_min, by_hr, by_day), 2)
        except Exception:
            pass
    return 0.0


def fetch_attendance_list(client: BeisenClient, start_date: dt.date, end_date: dt.date) -> list[dict[str, Any]]:
    date_range = f"{start_date:%Y/%m/%d}-{end_date:%Y/%m/%d}"
    staff_id = client.session["staff_id"]
    staff_text = client.session.get("staff_text", staff_id)

    payload = {
        "table_data": {
            "hasCheckColumn": True,
            "paging": {"total": 0, "capacity": 100, "page": 0, "capacityList": [15, 30, 60, 100]},
            "metaObjName": "Attendance.AttendanceStatistics",
            "viewName": "Attendance.SingleObjectListView.EmpAttendanceDataList",
            "sort_fields": [{"sort_column": "SwipingCardDate", "sort_dir": "desc"}],
            "advance": {"cmp_render": {"viewPath": "", "status": "enable"}, "layout": {}},
            "isCustomListView": True,
            "isCustomListViewExisted": False,
            "isAvatars": True,
            "hasRowHandler": True,
            "isSyncRowHandler": True,
            "ext_data": {"ListViewLabel": "我的考勤列表"},
            "isFrozenOperationColumnHandler": False,
            "operateColumWidth": 140,
            "isEnableGlobleCheck": False,
            "extendsParam": "",
            "getTreeNodeUrl": None,
            "description": "员工出勤列表",
            "columnGroups": None,
            "linkRuleJsonV2": None,
            "navViewName": "Attendance.AttendanceDataRecordNavView",
            "navViewIsCustom": False,
            "navViewVersion": "0",
        },
        "search_data": {
            "metaObjName": "Attendance.AttendanceStatistics",
            "searchView": "Attendance.EmpAttendanceDataSearch",
            "items": [
                {
                    "name": "Attendance.AttendanceStatistics.StaffId",
                    "text": staff_text,
                    "value": staff_id,
                    "num": "1",
                    "metaObjName": "",
                    "metaFieldRelationIDPath": "",
                    "queryAreaSubNodes": False,
                },
                {
                    "name": "Attendance.AttendanceStatistics.SwipingCardDate",
                    "text": date_range,
                    "value": date_range,
                    "num": "2",
                    "metaObjName": "",
                    "metaFieldRelationIDPath": "",
                    "queryAreaSubNodes": False,
                },
                {
                    "name": "Attendance.AttendanceStatistics.StdIsDeleted",
                    "text": "否",
                    "value": "0",
                    "num": "5",
                    "metaObjName": "",
                    "metaFieldRelationIDPath": "",
                    "queryAreaSubNodes": False,
                },
                {
                    "name": "Attendance.AttendanceStatistics.Status",
                    "text": "启用",
                    "value": "1",
                    "num": "6",
                    "metaObjName": "",
                    "metaFieldRelationIDPath": "",
                    "queryAreaSubNodes": False,
                },
            ],
            "searchFormFilterJson": None,
        },
    }
    res = client.request_raw(EMP_TABLE_URL, payload=payload, expect_json=True)
    return res.get("biz_data") or []


def fetch_day_detail(client: BeisenClient, oid: str, sign: str) -> dict[str, str]:
    url = DETAIL_URL_TPL.format(oid=oid, sign=sign)
    res = client.request_raw(url, expect_json=True)
    sub = res.get("sub_cmps") or []
    if not sub:
        return {}
    form_cmps = sub[0].get("sub_cmps") or {}
    form_card = form_cmps.get("formCard") or form_cmps.get("form") or {}
    bd = form_card.get("biz_data")
    if isinstance(bd, list) and bd:
        item = bd[0]
        return {k: (v.get("text", "") if isinstance(v, dict) else str(v or "")) for k, v in item.items()}
    return {}


def fetch_fillcheck_list(client: BeisenClient, limit: int = 10) -> list[dict[str, str]]:
    staff_id = client.session["staff_id"]
    staff_text = client.session.get("staff_text", staff_id)
    payload = {
        "table_data": {
            "advance": {"cmp_render": {"viewPath": "MyFillCheckRecordTable", "status": "enable"}},
            "hasCheckColumn": False,
            "ext_data": {"ListViewLabel": "补签信息列表"},
            "columnGroups": None,
            "isEnableGlobleCheck": False,
            "hasRowHandler": True,
            "paging": {"total": 0, "capacity": limit, "page": 0, "capacityList": [15, 30, 60, 100]},
            "isAvatars": True,
            "viewName": "Attendance.SingleObjectListView.FillCheckTableList",
            "operateColumWidth": 140,
            "extendsParam": "",
            "isSyncRowHandler": True,
            "isFrozenOperationColumnHandler": False,
            "isCustomListViewExisted": False,
            "getTreeNodeUrl": None,
            "sort_fields": [
                {"sort_column": "FillCheckPoint", "sort_dir": "desc"},
                {"sort_column": "LaunchTime", "sort_dir": "desc"},
            ],
            "linkRuleJsonV2": None,
            "description": "我的补签视图列表",
            "metaObjName": "Attendance.FillCheckRecord",
            "isCustomListView": False,
            "navViewIsCustom": False,
            "navViewName": "Attendance.ForMyFillCheckNavView",
            "navViewVersion": "0",
        },
        "search_data": {
            "metaObjName": "Attendance.FillCheckRecord",
            "searchView": "Attendance.FillCheckSearchView",
            "items": [
                {
                    "name": "Attendance.FillCheckRecord.StaffId",
                    "text": staff_text,
                    "value": staff_id,
                    "num": "5",
                    "metaObjName": "",
                    "metaFieldRelationIDPath": "",
                    "queryAreaSubNodes": False,
                },
                {
                    "name": "Attendance.FillCheckRecord.Status",
                    "text": "启用",
                    "value": "1",
                    "num": "6",
                    "metaObjName": "",
                    "metaFieldRelationIDPath": "",
                    "queryAreaSubNodes": False,
                },
                {
                    "name": "Attendance.FillCheckRecord.StdIsDeleted",
                    "text": "否",
                    "value": "0",
                    "num": "7",
                    "metaObjName": "",
                    "metaFieldRelationIDPath": "",
                    "queryAreaSubNodes": False,
                },
            ],
            "searchFormFilterJson": None,
        },
    }
    res = client.request_raw(FILLCHECK_TABLE_URL, payload=payload, expect_json=True)
    out = []
    for row in res.get("biz_data") or []:
        out.append({k: (v.get("text", "") if isinstance(v, dict) else str(v or "")) for k, v in row.items()})
    return out


def collect_records(
    client: BeisenClient,
    start_date: dt.date,
    end_date: dt.date,
    workdays_only: bool = False,
) -> list[dict[str, Any]]:
    raw_rows = fetch_attendance_list(client, start_date, end_date)
    today_str = dt.date.today().strftime("%Y/%m/%d")

    parsed: list[dict[str, Any]] = []
    detail_targets: list[tuple[int, str, str]] = []

    for row in raw_rows:
        g = lambda k: (row.get(k) or {}).get("text", "")
        date_label = g("SwipingCardDate")
        date_only = date_label.split()[0] if date_label else ""
        date_type = g("DateType")
        status = g("AttendanceStatus")
        status_detail = g("AttendanceStatusDetail")

        if workdays_only and date_type != "工作日" and status in ("正常", ""):
            continue

        y, m, d = map(int, date_only.split("/"))
        weekday_idx = dt.date(y, m, d).weekday()  # 0=Mon ... 5=Sat, 6=Sun

        oid = (row.get("_id") or {}).get("value", "")
        sign = (row.get("__defaultSign") or {}).get("value", "")

        item = {
            "date": date_only,
            "date_obj": dt.date(y, m, d),
            "weekday": weekday_idx,
            "date_label": date_label,
            "date_type": date_type,
            "shift": g("OIdWorkShift"),
            "status": status or ("进行中" if date_only == today_str else "-"),
            "status_detail": status_detail,
            "absence": g("AbsenceDuration"),
            "fillcheck_status": g("ApprovalStatus"),
            "remark": g("RetroactiveRemark"),
            "first_punch": "",
            "last_punch": "",
            "full_hours": 0.0,
            "net_hours": 0.0,
            "leave_hours": 0.0,
            "trip_hours": 0.0,
            "swipes": "",
            "reason": "",
            "is_today": date_only == today_str,
        }
        idx = len(parsed)
        parsed.append(item)
        if oid and sign:
            detail_targets.append((idx, oid, sign))

    if detail_targets:
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            fut_map = {
                pool.submit(fetch_day_detail, client, oid, sign): idx
                for idx, oid, sign in detail_targets
            }
            for fut in concurrent.futures.as_completed(fut_map):
                idx = fut_map[fut]
                try:
                    det = fut.result()
                except Exception:
                    continue
                parsed[idx]["first_punch"] = det.get("FirstCardNoDate", "")
                parsed[idx]["last_punch"] = det.get("LastCardNoDate", "")
                try:
                    parsed[idx]["full_hours"] = float(det.get("WorkPeriod") or 0.0)
                except ValueError:
                    parsed[idx]["full_hours"] = 0.0
                try:
                    parsed[idx]["net_hours"] = float(det.get("WorkPeriodExcludeRestTime") or 0.0)
                except ValueError:
                    parsed[idx]["net_hours"] = 0.0
                swipes = det.get("StickPoint", "")
                if "：" in swipes:
                    swipes = swipes.split("：", 1)[1]
                parsed[idx]["swipes"] = swipes
                parsed[idx]["reason"] = det.get("AttendanceStatusReason", "")
                parsed[idx]["leave_hours"] = extract_leave_hours(det, parsed[idx]["remark"])
                parsed[idx]["trip_hours"] = extract_trip_hours(det)

    client.persist_if_updated()
    parsed.sort(key=lambda x: x["date"])
    return parsed


def compute_kpi_stats(records: list[dict[str, Any]], ref_date: dt.date) -> dict[str, Any]:
    """
    严格执行公司官方考勤值公式：
      考勤值 = H ÷ D + W ÷ N
      - H：有正常满勤考勤记录的工作日累计全工时（半天班/请假/异常考勤/全天出差无打卡 按 0 工时计）
      - D：实际正常满勤考勤日天数
      - W：周六加班时长（仅非工作日的星期六，且单日 >= 4.0 小时才计入；周日加班不计入 W）
      - N：本月工作日总数（已生成记录中的 DateType=='工作日' 天数 + 当月尚未到来的周一至周五天数）
    """
    today = dt.date.today()
    today_rec = next((r for r in records if r["is_today"]), None)
    # 判断今日是否已打下班卡且正常完结（北森状态变为“正常”表示已过18:00下班结算）
    today_settled = bool(today_rec and today_rec["status"] == "正常" and today_rec["full_hours"] > 0)

    valid_workdays: list[dict[str, Any]] = []      # 计入 D 和 H
    zeroed_workdays: list[dict[str, Any]] = []     # 半天班/请假/出差/异常（按0工时计，不计入D）
    valid_saturdays: list[dict[str, Any]] = []     # 周六且 >= 4h（计入 W）
    ignored_restdays: list[dict[str, Any]] = []    # 周六 < 4h 或 周日加班（不计入 W）

    observed_workdays_count = 0
    max_record_date: dt.date | None = None

    for r in records:
        d_obj = r["date_obj"]
        if max_record_date is None or d_obj > max_record_date:
            max_record_date = d_obj

        if r["date_type"] == "工作日":
            observed_workdays_count += 1
            if r["is_today"] and not today_settled:
                continue
            # 请假>=2小时（按全天请假处理）、出差无打卡、或异常考勤：按 0 工时计，不计入实际考勤日 D
            if (
                r["status"] != "正常"
                or r["leave_hours"] >= 2.0
                or (r["trip_hours"] >= 2.0 and r["full_hours"] <= 0)
                or r["full_hours"] <= 0
            ):
                zeroed_workdays.append(r)
            else:
                valid_workdays.append(r)
        else:
            # 非工作日（公休日 / 节假日）
            if r["full_hours"] > 0 or r["first_punch"]:
                if r["weekday"] == 5 and r["full_hours"] >= 4.0:
                    valid_saturdays.append(r)
                else:
                    ignored_restdays.append(r)

    # 计算全月总工作日 N（若当月尚未到月底，补上未来周一~周五天数）
    y, m = ref_date.year, ref_date.month
    month_end = dt.date(y, m, calendar.monthrange(y, m)[1])
    future_workdays = 0
    if max_record_date and max_record_date < month_end:
        cur = max_record_date + dt.timedelta(days=1)
        while cur <= month_end:
            if cur.weekday() < 5:
                future_workdays += 1
            cur += dt.timedelta(days=1)

    N_month_workdays = observed_workdays_count + future_workdays
    H_workday_hours = round(sum(r["full_hours"] for r in valid_workdays), 2)
    D_actual_days = len(valid_workdays)
    W_saturday_hours = round(sum(r["full_hours"] for r in valid_saturdays), 2)

    base_avg = (H_workday_hours / D_actual_days) if D_actual_days > 0 else 0.0
    sat_bonus = (W_saturday_hours / N_month_workdays) if N_month_workdays > 0 else 0.0
    kpi_raw = base_avg + sat_bonus
    kpi_display = round_score(kpi_raw) if kpi_raw > 0 else 0.0

    today_live_hours = today_rec["full_hours"] if (today_rec and not today_settled) else 0.0

    return {
        "today_rec": today_rec,
        "today_settled": today_settled,
        "today_live_hours": today_live_hours,
        "valid_workdays": valid_workdays,
        "zeroed_workdays": zeroed_workdays,
        "valid_saturdays": valid_saturdays,
        "ignored_restdays": ignored_restdays,
        "H": H_workday_hours,
        "D": D_actual_days,
        "W": W_saturday_hours,
        "N": N_month_workdays,
        "base_avg": base_avg,
        "sat_bonus": sat_bonus,
        "kpi_raw": kpi_raw,
        "kpi_display": kpi_display,
    }


def add_hours_to_hm(hm_str: str, hours: float) -> str:
    h, m = map(int, hm_str.split(":"))
    total_mins = int(math.ceil(h * 60 + m + hours * 60 - 1e-6))
    day_offset, rem = divmod(total_mins, 1440)
    eh, em = divmod(rem, 60)
    return f"{'次日' if day_offset > 0 else ''}{eh:02d}:{em:02d}"


def render_target_plan(stats: dict[str, Any], ref_date: dt.date, target_val: float) -> None:
    today = dt.date.today()
    y, m = ref_date.year, ref_date.month
    if (y, m) != (today.year, today.month):
        print(f"\n[目标对比] {y}-{m:02d} 已结月，最终考勤值为 {stats['kpi_display']:.2f}（目标 {target_val:.2f}）。")
        return

    month_end = dt.date(y, m, calendar.monthrange(y, m)[1])
    today_rec = stats["today_rec"]
    today_settled = stats["today_settled"]

    rem_workdays: list[dt.date] = []
    rem_saturdays: list[dt.date] = []

    start_scan = today if not today_settled else (today + dt.timedelta(days=1))
    cur = start_scan
    while cur <= month_end:
        if cur.weekday() < 5:
            rem_workdays.append(cur)
        elif cur.weekday() == 5:
            rem_saturdays.append(cur)
        cur += dt.timedelta(days=1)

    H_cur, D_cur, W_cur, N = stats["H"], stats["D"], stats["W"], stats["N"]
    D_final = D_cur + len(rem_workdays)
    # 统计表向上取2位小数，如 12.1901 -> 12.20；同时给出实打实 >= target_val 口径
    print(f"\n==================== 目标考勤值冲刺规划 (目标: {target_val:.2f}) ====================")
    print(
        f"当前考勤值: {stats['kpi_display']:.2f} (精确值 {stats['kpi_raw']:.4f} = "
        f"{H_cur:.2f}÷{D_cur} [{stats['base_avg']:.4f}] + {W_cur:.2f}÷{N} [{stats['sat_bonus']:.4f}])"
    )
    rem_w_str = "、".join(f"{d:%m/%d}" + ("(今天)" if d == today else "") for d in rem_workdays) or "无"
    rem_s_str = "、".join(f"{d:%m/%d}(周六)" for d in rem_saturdays) or "无"
    print(
        f"剩余可加分日期: 工作日 {len(rem_workdays)} 天 [{rem_w_str}] | "
        f"有效周六 {len(rem_saturdays)} 天 [{rem_s_str}] (注：周日加班不加分！)"
    )

    if D_final == 0:
        return

    # 精确达标方程: (H_cur + h_wd) / D_final + (W_cur + w_sat) / N >= target_threshold
    # 采用 target_val - 0.0099 为进位线，但推荐按实打实 target_val 规划最稳妥
    base_const = (H_cur / D_final) + (W_cur / N)
    gap_score = target_val - base_const

    if gap_score <= 0:
        print("恭喜！即使剩余天数按最低标准出勤也已锁定目标！")
        return

    today_fp = (today_rec.get("first_punch") if today_rec else "") or "08:55"
    usual_fp = "08:50"

    print("\n可选达标组合方案（按实打实满额计算，周六需 ≥4h 才生效）:")

    # 方案 1：周六不加班 (w_sat = 0)
    if rem_workdays:
        need_wd_total = gap_score * D_final
        per_wd = need_wd_total / len(rem_workdays)
        if per_wd <= 15.0:
            t_out = add_hours_to_hm(today_fp, per_wd)
            n_out = add_hours_to_hm(usual_fp, per_wd)
            print(
                f"  [方案 1 · 周六不加班] 剩余 {len(rem_workdays)} 个工作日共需 {need_wd_total:.2f}h (日均 {per_wd:.2f}h)："
                f"今天({today_fp}首卡)需 {t_out} 下班，其余工作日({usual_fp}首卡)需 {n_out} 下班。"
            )
        else:
            print(
                f"  [方案 1 · 周六不加班] 剩余 {len(rem_workdays)} 个工作日共需 {need_wd_total:.2f}h (日均 {per_wd:.2f}h，单日过长，必须靠周六加分)。"
            )

    # 方案 2 & 3：搭配周六加班
    if rem_saturdays:
        for label, out_hm in [("工作日 20:30 下班", "20:30"), ("工作日 21:00 下班", "21:00"), ("工作日 21:30 下班", "21:30")]:
            oh, om = map(int, out_hm.split(":"))
            h_wd = 0.0
            wd_parts = []
            for d in rem_workdays:
                fp = today_fp if d == today else usual_fp
                fh, fm = map(int, fp.split(":"))
                hv = round(((oh * 60 + om) - (fh * 60 + fm)) / 60.0, 2)
                h_wd += hv
                wd_parts.append(f"{d:%m/%d}({fp}~{out_hm}={hv:.2f}h)")

            rem_gap = gap_score - (h_wd / D_final)
            w_sat_need = max(0.0, rem_gap * N)
            if w_sat_need == 0:
                print(f"  [方案 · {label}] {' + '.join(wd_parts)} 已直接达标，周六无需加班！")
            else:
                eff_sat = max(4.0, w_sat_need)
                per_sat = eff_sat / len(rem_saturdays)
                if per_sat <= 15.0:
                    sat_end = add_hours_to_hm("09:00", per_sat)
                    warn_min4 = " (触发4h起算线)" if w_sat_need < 4.0 else ""
                    print(
                        f"  [方案 · {label}] {' + '.join(wd_parts)} → "
                        f"周六共需补 {eff_sat:.2f}h{warn_min4}："
                        + (
                            f"本周六 09:00 ~ {sat_end} 打卡即可（周日全休）！"
                            if len(rem_saturdays) == 1
                            else f"{len(rem_saturdays)} 个周六日均 {per_sat:.2f}h (09:00 ~ {sat_end})。"
                        )
                    )


def try_headless_sso_renew() -> bool:
    if not BROWSER_PROFILE_DIR.exists():
        return False
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        return False

    existing = load_session() if SESSION_FILE.exists() else {}
    try:
        with sync_playwright() as p:
            ctx = p.chromium.launch_persistent_context(
                user_data_dir=str(BROWSER_PROFILE_DIR),
                headless=True,
            )
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            page.goto(PORTAL_HOME_URL, wait_until="networkidle", timeout=20000)
            if "login.italent.cn" not in page.url.lower():
                cookies = ctx.cookies(["https://www.italent.cn", "https://cloud.italent.cn"])
                cmap = {c["name"]: c["value"] for c in cookies}
                if "Tita_PC" in cmap and "ssn_Tita_PC" in cmap:
                    existing["cookie"] = "; ".join(f"{c['name']}={c['value']}" for c in cookies)
                    existing["last_keepalive_at"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
                    save_session(existing)
                    ctx.close()
                    return True
            ctx.close()
    except Exception:
        return False
    return False


def run_keepalive() -> None:
    session = load_session()
    client = BeisenClient(session)
    today = dt.date.today()
    try:
        client.request_raw(PORTAL_HOME_URL, expect_json=False)
        client.request_raw(ATTENDANCE_APP_URL, expect_json=False)
        fetch_attendance_list(client, today, today)
        client.session["last_keepalive_at"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
        updated = client.persist_if_updated(force=True)
        msg = f"OK: 北森门户与考勤会话续期保活成功 (cookie_rotated={updated})"
        log_keepalive(msg)
        print(msg)
    except SessionExpiredError as exc:
        if try_headless_sso_renew():
            msg = "OK: 原 Cookie 已过期，已通过本地持久化浏览器 SSO 自动换发新凭证"
            log_keepalive(msg)
            print(msg)
            return
        msg = f"EXPIRED: {exc} 请运行 `python3 kaoqin.py --login` 或 `--update-cookie` 重新登录一次。"
        log_keepalive(msg)
        print(msg, file=sys.stderr)
        sys.exit(2)


def interactive_playwright_login() -> None:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print(
            "尚未安装 playwright。请先执行：\n"
            "  pip3 install playwright && python3 -m playwright install chromium\n"
            "或者直接使用浏览器 Copy as cURL 更新：\n"
            "  python3 kaoqin.py --update-cookie \"<粘贴cURL或Cookie>\"",
            file=sys.stderr,
        )
        sys.exit(1)

    print("正在打开北森登录窗口，请在浏览器中完成登录并进入【我的出勤】页面...")
    existing = load_session() if SESSION_FILE.exists() else {}
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=str(BROWSER_PROFILE_DIR),
            headless=False,
            viewport={"width": 1280, "height": 820},
        )
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(PORTAL_HOME_URL, wait_until="domcontentloaded")
        while True:
            cookies = ctx.cookies(["https://www.italent.cn", "https://cloud.italent.cn"])
            cmap = {c["name"]: c["value"] for c in cookies}
            if "Tita_PC" in cmap and "ssn_Tita_PC" in cmap and "login.italent.cn" not in page.url.lower():
                cookie_str = "; ".join(f"{c['name']}={c['value']}" for c in cookies)
                tenant_id = cmap.get("iTalent-tenantId", existing.get("tenant_id", "610779"))
                staff_id = existing.get("staff_id", "")
                for k in cmap:
                    if k.startswith("key-") and k[4:].isdigit():
                        staff_id = k[4:]
                info = auto_discover_identity(cookie_str)
                info["tenant_id"] = tenant_id or info["tenant_id"]
                info["staff_id"] = staff_id or info["staff_id"]
                info["last_keepalive_at"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
                save_session(info)
                print(f"登录态已保存至 {SESSION_FILE}！")
                break
            page.wait_for_timeout(1500)
        ctx.close()


def render_report(
    records: list[dict[str, Any]],
    fillchecks: list[dict[str, str]],
    stats: dict[str, Any],
    start_date: dt.date,
    end_date: dt.date,
    anomalies_only: bool = False,
) -> None:
    today_rec = stats["today_rec"]
    today_settled = stats["today_settled"]

    abnormal_days = [
        r
        for r in records
        if r["date_type"] == "工作日"
        and ((not r["is_today"] and r["status"] == "异常") or (r["is_today"] and not r["first_punch"]))
    ]

    print(f"==================== 北森考勤报告 ({start_date} ~ {end_date}) ====================")
    print(
        f"★ 官方考勤值: {stats['kpi_display']:.2f} (精确值 {stats['kpi_raw']:.4f})  "
        f"[公式: H({stats['H']:.2f}h) ÷ D({stats['D']}天) + W({stats['W']:.2f}h) ÷ N({stats['N']}天)]"
    )
    print(
        f"  ├─ 工作日基础项 H÷D = {stats['base_avg']:.4f} "
        f"(满勤正常工作日 D={stats['D']}天，累计 H={stats['H']:.2f}h；半天班/请假/出差/异常 {len(stats['zeroed_workdays'])} 天按0计)"
    )
    print(
        f"  └─ 周六加班加分项 W÷N = +{stats['sat_bonus']:.4f} "
        f"(有效周六≥4h共 {len(stats['valid_saturdays'])} 天 W={stats['W']:.2f}h，全月工作日 N={stats['N']}天)"
    )

    if today_rec:
        fp = today_rec["first_punch"] or "未打卡"
        lp = today_rec["last_punch"] or "待下班打卡"
        sw = f" (门禁流水: {today_rec['swipes']})" if today_rec["swipes"] else ""
        st_lbl = "已结算计入H/D" if today_settled else "进行中(未结算)"
        print(f"今日 ({today_rec['date_label']}) [{st_lbl}]: 首卡 {fp} / 最新刷卡 {lp}{sw}")

    if abnormal_days:
        print("\n[!] 考勤异常提醒:")
        for r in abnormal_days:
            reason = r["reason"] or r["status_detail"] or "异常"
            fc = f"，补签状态: {r['fillcheck_status']}" if r["fillcheck_status"] else "，尚未补签/请假"
            print(f"  - {r['date_label']}: {r['status_detail'] or r['status']} ({reason}，缺勤 {r['absence'] or '-'}{fc})")
    else:
        print("\n[OK] 所选周期内无未处理考勤异常！")

    rows_to_show = abnormal_days if anomalies_only else records
    if rows_to_show:
        print("\n每日考勤明细 (公式口径: H÷D + W÷N):")
        print(f"{'日期':<16} {'类型':<4} {'首卡':<6} {'末卡':<6} {'打卡时长':<8} {'计入项':<10} {'备注 / 规则说明'}")
        print("-" * 92)
        valid_wd_set = {r["date"] for r in stats["valid_workdays"]}
        valid_sat_set = {r["date"] for r in stats["valid_saturdays"]}

        for r in rows_to_show:
            fp = r["first_punch"] or "-"
            lp = r["last_punch"] or "-"
            fh = f"{r['full_hours']:.2f}h" if r["full_hours"] > 0 else "-"

            notes = []
            if r["date"] in valid_wd_set:
                bucket = "计入 H,D"
            elif r["date"] in valid_sat_set:
                bucket = "计入 W"
                notes.append("周六≥4h加分")
            elif r["is_today"] and not today_settled:
                bucket = "今日在岗"
                notes.append("待下班结算")
            elif r["date_type"] == "工作日":
                bucket = "按0工时计"
                if r["leave_hours"] > 0 and r["full_hours"] > 0:
                    notes.append("半天班按0工时计，不入D")
                elif r["leave_hours"] > 0:
                    notes.append("休假不入D")
                elif r["trip_hours"] > 0:
                    notes.append("出差无打卡不入D")
                elif r["status"] == "异常":
                    notes.append(r["reason"] or "异常按0工时计")
            else:
                if r["full_hours"] > 0:
                    bucket = "不计入W"
                    notes.append("周日加班不加分" if r["weekday"] == 6 else "周六未满4h不计入W")
                else:
                    bucket = "休息"

            if r["remark"]:
                notes.append(r["remark"])
            print(
                f"{r['date_label']:<15} {r['date_type']:<4} {fp:<6} {lp:<6} {fh:<8} {bucket:<10} {' | '.join(notes)}"
            )

        if not anomalies_only:
            print("-" * 92)
            print(
                f"汇总: H={stats['H']:.2f}h, D={stats['D']}天, W={stats['W']:.2f}h, N={stats['N']}天 "
                f"→ 考勤值 = {stats['H']:.2f}÷{stats['D']} + {stats['W']:.2f}÷{stats['N']} = {stats['kpi_display']:.2f}"
            )


def parse_date_bounds(args: argparse.Namespace) -> tuple[dt.date, dt.date]:
    today = dt.date.today()
    if args.start and args.end:
        return dt.date.fromisoformat(args.start), dt.date.fromisoformat(args.end)
    if args.month:
        y, m = map(int, args.month.split("-"))
        first = dt.date(y, m, 1)
        last_day = calendar.monthrange(y, m)[1]
        last = min(dt.date(y, m, last_day), today) if (y == today.year and m == today.month) else dt.date(y, m, last_day)
        return first, last
    first = dt.date(today.year, today.month, 1)
    return first, today


def main() -> None:
    parser = argparse.ArgumentParser(description="北森个人考勤查询与 H÷D+W÷N 考勤值规划工具")
    parser.add_argument("--month", help="按单月查询，格式 YYYY-MM（默认当月）")
    parser.add_argument("--months", help="按多月区间汇总，格式 YYYY-MM:YYYY-MM（如 2026-01:2026-11）")
    parser.add_argument("--start", help="开始日期 YYYY-MM-DD")
    parser.add_argument("--end", help="结束日期 YYYY-MM-DD")
    parser.add_argument("--workdays-only", action="store_true", help="仅显示工作日")
    parser.add_argument("--anomalies", action="store_true", help="仅输出未处理异常记录")
    parser.add_argument("--target", type=float, help="指定期望达到的目标考勤值（如 12.2），计算剩余天数达标方案")
    parser.add_argument("--no-prompt", action="store_true", help="不交互询问目标考勤值")
    parser.add_argument("--json", action="store_true", help="输出 JSON 格式结果")
    parser.add_argument("--keepalive", action="store_true", help="执行一次北森会话续期保活")
    parser.add_argument("--update-cookie", metavar="CURL_OR_COOKIE", help="粘贴 Cookie 或 Copy as cURL 更新本地登录态")
    parser.add_argument("--login", action="store_true", help="启动本地浏览器扫码/SSO 登录并自动保存登录态")
    args = parser.parse_args()

    if args.login:
        interactive_playwright_login()
        return

    if args.update_cookie:
        cookie_clean = parse_cookie_input(args.update_cookie)
        if SESSION_FILE.exists():
            existing = load_session()
            existing["cookie"] = cookie_clean
        else:
            existing = auto_discover_identity(cookie_clean)
        save_session(existing)
        print(f"已更新登录态至 {SESSION_FILE} (员工ID: {existing.get('staff_id')})")
        return

    if args.keepalive:
        run_keepalive()
        return

    if args.months:
        m_start, m_end = args.months.split(":")
        sy, sm = map(int, m_start.split("-"))
        ey, em = map(int, m_end.split("-"))
        session = load_session()
        client = BeisenClient(session)
        today = dt.date.today()
        cy, cm = sy, sm
        print("月份      | 实际考勤日 D | 月工作时长 H | 周六工时 W | 月工作日 N | H÷D    | W÷N     | ★ 考勤值")
        print("-" * 92)
        while (cy, cm) <= (ey, em):
            f_day = dt.date(cy, cm, 1)
            l_num = calendar.monthrange(cy, cm)[1]
            l_day = min(dt.date(cy, cm, l_num), today) if (cy, cm) == (today.year, today.month) else dt.date(cy, cm, l_num)
            recs = collect_records(client, f_day, l_day)
            st = compute_kpi_stats(recs, f_day)
            print(
                f"{cy}-{cm:02d}   | {st['D']:>7d} 天   | {st['H']:>9.2f} h  | {st['W']:>7.2f} h  | "
                f"{st['N']:>6d} 天  | {st['base_avg']:>6.2f} | +{st['sat_bonus']:>6.2f} |  {st['kpi_display']:>6.2f}"
            )
            cm += 1
            if cm > 12:
                cy += 1
                cm = 1
        return

    try:
        session = load_session()
        client = BeisenClient(session)
        start_date, end_date = parse_date_bounds(args)
        records = collect_records(client, start_date, end_date, workdays_only=args.workdays_only)
        fillchecks = [] if args.anomalies else fetch_fillcheck_list(client, limit=5)
        client.persist_if_updated()
    except SessionExpiredError as exc:
        if try_headless_sso_renew():
            session = load_session()
            client = BeisenClient(session)
            start_date, end_date = parse_date_bounds(args)
            records = collect_records(client, start_date, end_date, workdays_only=args.workdays_only)
            fillchecks = [] if args.anomalies else fetch_fillcheck_list(client, limit=5)
        else:
            print(f"[鉴权提醒] {exc} 请执行 `python3 kaoqin.py --login` 或 `--update-cookie`。", file=sys.stderr)
            sys.exit(2)
    except Exception as exc:
        print(f"[查询失败] {exc}", file=sys.stderr)
        sys.exit(1)

    stats = compute_kpi_stats(records, start_date)

    if args.json:
        clean_recs = [{k: v for k, v in r.items() if k != "date_obj"} for r in records]
        print(
            json.dumps(
                {
                    "range": {"start": str(start_date), "end": str(end_date)},
                    "kpi": {
                        "score": stats["kpi_display"],
                        "raw_score": round(stats["kpi_raw"], 4),
                        "H": stats["H"],
                        "D": stats["D"],
                        "W": stats["W"],
                        "N": stats["N"],
                    },
                    "records": clean_recs,
                    "recent_fillchecks": fillchecks,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return

    render_report(records, fillchecks, stats, start_date, end_date, anomalies_only=args.anomalies)

    target_val = args.target
    if (
        target_val is None
        and not args.anomalies
        and not args.no_prompt
        and sys.stdin.isatty()
        and (start_date.year, start_date.month) == (dt.date.today().year, dt.date.today().month)
    ):
        try:
            ans = input("\n请输入你个人希望达到的目标考勤值 (如 12.2，直接回车跳过): ").strip()
            if ans:
                target_val = float(ans)
        except (ValueError, EOFError, KeyboardInterrupt):
            target_val = None

    if target_val is not None:
        render_target_plan(stats, start_date, target_val)


if __name__ == "__main__":
    main()
