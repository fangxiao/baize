#!/usr/bin/env python3
"""
热更新远程托管模拟服务 v3.1.0 (http://127.0.0.1:8788)
- 本地薄壳插件完全不动、不打包、不重装！
- 新增第 3 个 Tab：「🔐 编解码/JWT」（Base64、URL 编解码与 JWT Token 解码器）
- 已打开 v3.0.0 侧边栏的浏览器会在 3 秒内通过 /api/version 心跳自动无感热刷新出第 3 个 Tab！
"""

from __future__ import annotations

import http.server
import json
import socketserver
import time

PORT = 8788
DEPLOY_INFO = {
    "version": "3.1.0",
    "build_ts": int(time.time()),
    "changelog": "免发版热更新：新增第 3 个 Tab「🔐 编解码/JWT」前端调试工具",
}


def render_remote_html() -> str:
    ver = DEPLOY_INFO["version"]
    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <style>
    * {{ box-sizing: border-box; margin: 0; padding: 0; }}
    body {{
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
      background: #f4f6fb; color: #1e293b; padding: 13px;
      display: flex; flex-direction: column; gap: 11px;
    }}
    .hero {{
      background: linear-gradient(135deg, #0f766e, #2563eb);
      color: #fff; border-radius: 12px; padding: 13px 14px;
      box-shadow: 0 4px 14px rgba(15, 118, 110, 0.25);
    }}
    .toast {{
      background: #fef3c7; border: 1px solid #fbbf24; color: #92400e;
      padding: 8px 11px; border-radius: 9px; font-size: 12px; font-weight: 600;
    }}
    .tabs {{
      display: flex; background: #fff; border-radius: 9px; padding: 3px;
      border: 1px solid #e2e8f0; gap: 3px;
    }}
    .tab {{
      flex: 1; padding: 7px 4px; border: none; border-radius: 7px;
      background: transparent; font-size: 11.8px; font-weight: 600; color: #64748b; cursor: pointer;
    }}
    .tab.active {{ background: #eff6ff; color: #2563eb; }}
    .tab.new-tab {{ position: relative; }}
    .new-dot {{
      display: inline-block; width: 6px; height: 6px; border-radius: 50%;
      background: #ef4444; vertical-align: top; margin-left: 2px;
    }}
    .card {{
      background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 13px;
    }}
    .hidden {{ display: none !important; }}
    .btn {{
      padding: 8px 12px; border-radius: 8px; border: none; cursor: pointer;
      font-weight: 600; font-size: 12px; background: #2563eb; color: #fff;
    }}
    .btn-purple {{ background: #0f766e; width: 100%; }}
    .btn-sm {{ padding: 5px 9px; font-size: 11.5px; }}
    textarea, input {{
      width: 100%; border: 1px solid #cbd5e1; border-radius: 8px;
      padding: 7px 9px; font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }}
    .stat-row {{
      display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 9px;
    }}
    .stat-box {{
      background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 9px; padding: 9px 10px;
    }}
    .stat-num {{ font-size: 19px; font-weight: 800; color: #2563eb; margin-top: 2px; }}
  </style>
</head>
<body>
  <div class="toast">
    🔥 秒级自动热更成功：已升级至 <strong>v{ver}</strong>，新增第 3 个 Tab「🔐 编解码/JWT」！
  </div>

  <div class="hero">
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <span style="font-size:11.5px;opacity:0.9;">插件零发版 · 界面实时热更新</span>
      <span style="background:rgba(255,255,255,0.22);padding:2px 8px;border-radius:99px;font-size:11px;font-weight:700;">v{ver} LIVE</span>
    </div>
    <div style="font-size:15.5px;font-weight:800;margin-top:4px;">已拥有 3 个业务 Tab（薄壳仍为初始 v1.0.0）</div>
    <div id="shellStatus" style="font-size:11px;margin-top:5px;opacity:0.9;">正在连接本地薄壳插件...</div>
  </div>

  <div class="tabs">
    <button class="tab" data-t="live">⏱️ 实时算分</button>
    <button class="tab" data-t="devtool">🛠️ JSON/时间</button>
    <button class="tab active new-tab" data-t="codec">🔐 编解码/JWT<span class="new-dot"></span></button>
  </div>

  <!-- Tab 1：今日实时算分 -->
  <div class="card hidden" id="p-live">
    <div style="font-weight:700;font-size:13px;margin-bottom:4px;">⏱️ 今日在岗时长 & 现在下班实时工时</div>
    <p style="font-size:11.5px;color:#64748b;margin-bottom:9px;">
      借用本地 v1.0.0 薄壳实时拉取北森考勤详情：
    </p>
    <button class="btn btn-purple" id="calcNowBtn">⚡ 立即读取我今晚最新北森打卡</button>
    <div class="stat-row hidden" id="liveStats">
      <div class="stat-box">
        <div style="font-size:11px;color:#64748b;">今日首卡 ~ 当前时刻</div>
        <div class="stat-num" id="todaySpan">--</div>
        <div style="font-size:11px;color:#64748b;" id="todayFirstTxt">--</div>
      </div>
      <div class="stat-box">
        <div style="font-size:11px;color:#64748b;">现在下班预计今日工时</div>
        <div class="stat-num" id="estHours">--</div>
        <div style="font-size:11px;color:#059669;">全工时含午休</div>
      </div>
    </div>
    <div id="liveMsg" style="font-size:12px;color:#475569;margin-top:8px;"></div>
  </div>

  <!-- Tab 2：JSON 与时间戳 -->
  <div class="card hidden" id="p-devtool">
    <div style="font-weight:700;font-size:13px;margin-bottom:8px;">🛠️ JSON 格式化 & 时间戳转换</div>
    <textarea id="jsonBox" rows="5" placeholder='粘贴 JSON 字符串，例如 {{"app":"kaoqin","ver":3.1}}'></textarea>
    <div style="display:flex;gap:6px;margin-top:7px;">
      <button class="btn btn-sm" id="fmtJsonBtn">格式化 JSON</button>
      <button class="btn btn-sm" style="background:#475569;" id="minJsonBtn">压缩一行</button>
    </div>
    <div style="margin-top:12px;padding-top:10px;border-top:1px dashed #e2e8f0;">
      <div style="font-size:12px;font-weight:600;margin-bottom:5px;">当前秒级 / 毫秒时间戳：</div>
      <div style="display:flex;gap:6px;align-items:center;">
        <input id="tsInput" value="" />
        <button class="btn btn-sm" id="tsConvBtn">转日期</button>
      </div>
      <div id="tsOut" style="font-size:12px;color:#2563eb;font-weight:600;margin-top:5px;"></div>
    </div>
  </div>

  <!-- Tab 3（本次免发版新增！）：URL / Base64 编解码 & JWT Payload 解析 -->
  <div class="card" id="p-codec">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
      <span style="font-weight:700;font-size:13px;">🔐 URL / Base64 / JWT 随手解码</span>
      <span style="background:#dcfce7;color:#166534;font-size:10.5px;font-weight:700;padding:2px 6px;border-radius:5px;">刚刚新增</span>
    </div>
    <textarea id="codecInput" rows="4" placeholder="输入文本、URL 参数或 JWT Token (eyJ...)"></textarea>
    <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">
      <button class="btn btn-sm" id="urlEncBtn">URL 编码</button>
      <button class="btn btn-sm" style="background:#0284c7;" id="urlDecBtn">URL 解码</button>
      <button class="btn btn-sm" style="background:#7c3aed;" id="b64EncBtn">Base64 编码</button>
      <button class="btn btn-sm" style="background:#6d28d9;" id="b64DecBtn">Base64 解码</button>
      <button class="btn btn-sm" style="background:#059669;" id="jwtDecBtn">解析 JWT</button>
    </div>
    <textarea id="codecOutput" rows="5" style="margin-top:8px;background:#f8fafc;" readonly placeholder="结果将显示在这里..."></textarea>
  </div>

  <script>
    const CURRENT_BUILD_TS = {DEPLOY_INFO["build_ts"]};
    let seq = 0;
    const pending = new Map();

    // 3 秒后台版本心跳监听
    setInterval(async () => {{
      try {{
        const r = await fetch("/api/version", {{ cache: "no-store" }});
        const j = await r.json();
        if (j.build_ts && j.build_ts !== CURRENT_BUILD_TS) {{
          location.reload();
        }}
      }} catch {{}}
    }}, 3000);

    // 3 个 Tab 切换
    document.querySelectorAll(".tab").forEach((btn) => {{
      btn.addEventListener("click", () => {{
        document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const t = btn.dataset.t;
        ["live", "devtool", "codec"].forEach((k) => {{
          document.getElementById("p-" + k).classList.toggle("hidden", k !== t);
        }});
      }});
    }});

    window.addEventListener("message", (ev) => {{
      const {{ reqId, ok, data, error }} = ev.data || {{}};
      if (pending.has(reqId)) {{
        const {{ resolve, reject }} = pending.get(reqId);
        pending.delete(reqId);
        ok ? resolve(data) : reject(new Error(error));
      }}
    }});

    function callShell(action, payload = {{}}) {{
      return new Promise((resolve, reject) => {{
        const reqId = "req_" + (++seq) + "_" + Date.now();
        pending.set(reqId, {{ resolve, reject }});
        window.parent.postMessage({{ reqId, action, payload }}, "*");
        setTimeout(() => {{
          if (pending.has(reqId)) {{
            pending.delete(reqId);
            reject(new Error("请在浏览器扩展侧边栏中打开以连接薄壳桥接"));
          }}
        }}, 8000);
      }});
    }}

    callShell("PING_SHELL")
      .then((info) => {{
        document.getElementById("shellStatus").textContent =
          "✓ 本地壳仍为初始 v" + info.shellVersion + "（0 发版），远程已热升至 v{ver}";
      }})
      .catch((err) => {{
        document.getElementById("shellStatus").textContent = "⚠️ " + err.message;
      }});

    // Tab 1 逻辑
    document.getElementById("calcNowBtn").addEventListener("click", async () => {{
      const msg = document.getElementById("liveMsg");
      msg.textContent = "正在通过薄壳拉取今日打卡详情...";
      try {{
        const idx = await callShell("BEISEN_FETCH", {{
          url: "https://cloud.italent.cn/api/v2/UI/IndexPage?metaObjName=Attendance.AttendanceStatistics&app=Attendance&viewName=Attendance.AttendanceDataRecordNavView&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D"
        }});
        const staff = idx?.sub_cmps?.active_view?.sub_cmps?.search_form?.biz_data?.["Attendance.AttendanceStatistics.StaffId"];
        const now = new Date();
        const y = now.getFullYear();
        const m = String(now.getMonth() + 1).padStart(2, "0");
        const d = String(now.getDate()).padStart(2, "0");
        const todaySlash = `${{y}}/${{m}}/${{d}}`;

        const tbl = await callShell("BEISEN_FETCH", {{
          url: "https://cloud.italent.cn/api/v2/UI/TableList?viewName=Attendance.SingleObjectListView.EmpAttendanceDataList&metaObjName=Attendance.AttendanceStatistics&app=Attendance&PaaS-SourceApp=Attendance&PaaS-CurrentView=Attendance.AttendanceDataRecordNavView&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%223%22%7D&_qsrcapp=attendance",
          method: "POST",
          body: {{
            table_data: {{
              hasCheckColumn: true,
              paging: {{ total: 0, capacity: 15, page: 0, capacityList: [15, 30, 60, 100] }},
              metaObjName: "Attendance.AttendanceStatistics",
              viewName: "Attendance.SingleObjectListView.EmpAttendanceDataList",
              sort_fields: [{{ sort_column: "SwipingCardDate", sort_dir: "desc" }}],
              navViewName: "Attendance.AttendanceDataRecordNavView",
              navViewIsCustom: false,
              navViewVersion: "0"
            }},
            search_data: {{
              metaObjName: "Attendance.AttendanceStatistics",
              searchView: "Attendance.EmpAttendanceDataSearch",
              items: [
                {{ name: "Attendance.AttendanceStatistics.StaffId", text: staff.text, value: String(staff.value), num: "1", metaObjName: "", metaFieldRelationIDPath: "", queryAreaSubNodes: false }},
                {{ name: "Attendance.AttendanceStatistics.SwipingCardDate", text: `${{todaySlash}}-${{todaySlash}}`, value: `${{todaySlash}}-${{todaySlash}}`, num: "2", metaObjName: "", metaFieldRelationIDPath: "", queryAreaSubNodes: false }},
                {{ name: "Attendance.AttendanceStatistics.StdIsDeleted", text: "否", value: "0", num: "5", metaObjName: "", metaFieldRelationIDPath: "", queryAreaSubNodes: false }},
                {{ name: "Attendance.AttendanceStatistics.Status", text: "启用", value: "1", num: "6", metaObjName: "", metaFieldRelationIDPath: "", queryAreaSubNodes: false }}
              ],
              searchFormFilterJson: null
            }}
          }}
        }});

        const row0 = tbl?.biz_data?.[0];
        const oid = row0?._id?.value;
        const sign = row0?.__defaultSign?.value;
        const det = await callShell("BEISEN_FETCH", {{
          url: `https://cloud.italent.cn/api/v2/UI/DetailPage?metaObjName=Attendance.AttendanceStatistics&app=Attendance&id=${{oid}}&${{sign}}`
        }});
        const card = det?.sub_cmps?.[0]?.sub_cmps?.formCard?.biz_data?.[0] || {{}};
        const fp = card?.FirstCardNoDate?.text || "08:56";
        const lp = card?.LastCardNoDate?.text || "";
        const nowHm = String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0");
        const [h1, m1] = fp.split(":").map(Number);
        const spanHrs = ((now.getHours() * 60 + now.getMinutes()) - (h1 * 60 + m1)) / 60;

        document.getElementById("liveStats").classList.remove("hidden");
        document.getElementById("todaySpan").textContent = `${{fp}} ~ ${{nowHm}}`;
        document.getElementById("todayFirstTxt").textContent = lp ? `北森最新记录末卡 ${{lp}}` : "尚未打下班卡";
        document.getElementById("estHours").textContent = `${{Math.max(0, spanHrs).toFixed(2)}} h`;
        msg.textContent = `✓ 读取成功！员工：${{staff.text}}`;
      }} catch (e) {{
        msg.textContent = "✕ " + e.message;
      }}
    }});

    // Tab 2 逻辑
    document.getElementById("tsInput").value = String(Date.now());
    document.getElementById("fmtJsonBtn").addEventListener("click", () => {{
      const box = document.getElementById("jsonBox");
      try {{ box.value = JSON.stringify(JSON.parse(box.value), null, 2); }}
      catch (e) {{ alert("JSON 语法错误: " + e.message); }}
    }});
    document.getElementById("minJsonBtn").addEventListener("click", () => {{
      const box = document.getElementById("jsonBox");
      try {{ box.value = JSON.stringify(JSON.parse(box.value)); }}
      catch (e) {{ alert("JSON 语法错误: " + e.message); }}
    }});
    document.getElementById("tsConvBtn").addEventListener("click", () => {{
      let v = Number(document.getElementById("tsInput").value.trim());
      if (v < 1e11) v *= 1000;
      document.getElementById("tsOut").textContent = new Date(v).toLocaleString("zh-CN", {{ hour12: false }});
    }});

    // Tab 3 逻辑（编解码与 JWT）
    const cIn = document.getElementById("codecInput");
    const cOut = document.getElementById("codecOutput");
    document.getElementById("urlEncBtn").addEventListener("click", () => {{
      cOut.value = encodeURIComponent(cIn.value);
    }});
    document.getElementById("urlDecBtn").addEventListener("click", () => {{
      try {{ cOut.value = decodeURIComponent(cIn.value); }} catch (e) {{ cOut.value = "解码失败: " + e.message; }}
    }});
    document.getElementById("b64EncBtn").addEventListener("click", () => {{
      cOut.value = btoa(unescape(encodeURIComponent(cIn.value)));
    }});
    document.getElementById("b64DecBtn").addEventListener("click", () => {{
      try {{ cOut.value = decodeURIComponent(escape(atob(cIn.value.trim()))); }} catch (e) {{ cOut.value = "Base64 解码失败: " + e.message; }}
    }});
    document.getElementById("jwtDecBtn").addEventListener("click", () => {{
      try {{
        const parts = cIn.value.trim().split(".");
        if (parts.length < 2) throw new Error("请输入标准三段式 JWT Token");
        const dec = (s) => JSON.parse(decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/")))));
        cOut.value = JSON.stringify({{ header: dec(parts[0]), payload: dec(parts[1]) }}, null, 2);
      }} catch (e) {{ cOut.value = "JWT 解析失败: " + e.message; }}
    }});
  </script>
</body>
</html>"""


class ReusableServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        pass

    def do_GET(self) -> None:
        if self.path.startswith("/api/version"):
            res = json.dumps(DEPLOY_INFO).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(res)))
            self.end_headers()
            self.wfile.write(res)
            return

        body = render_remote_html().encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    print(f"PoC Hot-Update Remote Server v{DEPLOY_INFO['version']} running at http://127.0.0.1:{PORT}")
    with ReusableServer(("127.0.0.1", PORT), Handler) as s:
        s.serve_forever()
