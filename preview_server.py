#!/usr/bin/env python3
"""
本地交互预览服务 (http://127.0.0.1:8765)
1. 展示浏览器右侧常驻侧边栏的完整交互仿真框，支持一键切换四个模块与配置弹窗
2. 自动代理 /api/beisen-proxy 请求并附带本地 .beisen_session.json 登录态，使你在普通网页里也能直接用真实北森数据交互体验！
"""

from __future__ import annotations

import http.server
import json
import mimetypes
import os
import socketserver
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
EXT_DIR = BASE_DIR / "chrome-extension"
SESSION_FILE = BASE_DIR / ".beisen_session.json"
PORT = int(os.environ.get("PREVIEW_PORT", "8765"))

INDEX_HTML = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>插件交互预览台 · 效易工作台</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif;
      background: #0f172a;
      color: #f8fafc;
      height: 100vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .preview-header {
      height: 52px;
      background: #1e293b;
      border-bottom: 1px solid #334155;
      padding: 0 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-shrink: 0;
    }
    .ph-left { display: flex; align-items: center; gap: 12px; }
    .ph-badge {
      background: #10b981; color: #052e16; font-size: 11px; font-weight: 700;
      padding: 2px 8px; border-radius: 99px;
    }
    .ph-controls { display: flex; gap: 8px; align-items: center; }
    .ctrl-btn {
      padding: 6px 12px; border-radius: 7px; border: 1px solid #475569;
      background: #334155; color: #f1f5f9; font-size: 12px; font-weight: 600;
      cursor: pointer; transition: all 0.15s;
    }
    .ctrl-btn:hover { background: #2563eb; border-color: #3b82f6; }
    .stage {
      flex: 1;
      padding: 18px 24px;
      display: flex;
      justify-content: center;
      align-items: stretch;
      overflow: hidden;
    }
    .browser-window {
      width: 100%;
      max-width: 1280px;
      background: #f8fafc;
      border-radius: 14px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      box-shadow: 0 25px 60px rgba(0, 0, 0, 0.45);
      border: 1px solid #334155;
    }
    .chrome-toolbar {
      height: 42px;
      background: #dee1e6;
      display: flex;
      align-items: center;
      padding: 0 16px;
      gap: 12px;
      border-bottom: 1px solid #cbd5e1;
      color: #334155;
    }
    .dots { display: flex; gap: 7px; }
    .dots i { width: 12px; height: 12px; border-radius: 50%; display: block; }
    .addr {
      flex: 1; height: 28px; background: #fff; border-radius: 14px;
      display: flex; align-items: center; padding: 0 14px; font-size: 12px; color: #475569;
    }
    .ext-pin {
      background: #2563eb; color: #fff; padding: 4px 10px; border-radius: 7px;
      font-size: 11.5px; font-weight: 600;
    }
    .browser-content {
      flex: 1;
      display: flex;
      overflow: hidden;
    }
    .mock-page {
      flex: 1;
      background: #f1f5f9;
      color: #1e293b;
      padding: 28px 32px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .guide-card {
      background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 20px;
    }
    .guide-card h3 { font-size: 15px; margin-bottom: 8px; color: #0f172a; }
    .guide-card p, .guide-card li { font-size: 13px; color: #475569; line-height: 1.65; }
    .guide-card ol, .guide-card ul { padding-left: 18px; }
    code {
      background: #f1f5f9; padding: 2px 6px; border-radius: 5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #1d4ed8;
    }
    .sidepanel-frame-wrap {
      width: 420px;
      flex-shrink: 0;
      border-left: 1px solid #cbd5e1;
      background: #fff;
      display: flex;
    }
    iframe {
      width: 100%;
      height: 100%;
      border: none;
    }
  </style>
</head>
<body>
  <header class="preview-header">
    <div class="ph-left">
      <strong>⚡ Chrome 侧边栏插件实时交互预览台</strong>
      <span class="ph-badge">已直连你的真实北森数据</span>
    </div>
    <div class="ph-controls">
      <span style="font-size:12px;color:#94a3b8;">快捷跳转视图：</span>
      <button class="ctrl-btn" onclick="sendToExt({type:'SWITCH_TAB',tab:'attendance'})">📅 考勤冲刺</button>
      <button class="ctrl-btn" onclick="sendToExt({type:'SWITCH_TAB',tab:'yearly'})">📊 月度趋势</button>
      <button class="ctrl-btn" onclick="sendToExt({type:'SWITCH_TAB',tab:'assistant'})">💬 AI 助手</button>
      <button class="ctrl-btn" onclick="sendToExt({type:'SWITCH_TAB',tab:'toolbox'})">➕ 工具箱</button>
      <button class="ctrl-btn" onclick="sendToExt({type:'OPEN_LLM_MODAL'})">⚙️ 模型配置弹窗</button>
      <button class="ctrl-btn" style="border-color:#f59e0b;color:#fde68a;" onclick="sendToExt({type:'TOGGLE_MOCK_LOGOUT'})">🔐 切换预览：未登录态</button>
    </div>
  </header>

  <div class="stage">
    <div class="browser-window">
      <div class="chrome-toolbar">
        <div class="dots">
          <i style="background:#ef4444"></i>
          <i style="background:#f59e0b"></i>
          <i style="background:#10b981"></i>
        </div>
        <div class="addr">🔒 https://www.italent.cn — 左侧模拟日常浏览网页，右侧即为真实运行的插件侧边栏 👉</div>
        <div class="ext-pin">效易工作台 · 常驻侧边栏</div>
      </div>
      <div class="browser-content">
        <div class="mock-page">
          <div class="guide-card">
            <h3>👋 欢迎体验！右侧就是真实可交互的插件侧边栏</h3>
            <ul>
              <li><strong>实时真数据</strong>：右侧面板当前已经通过本地代理连上了你的真实北森账号，你可以直接<strong>切换月份（如 2026-10 / 2026-09）</strong>、<strong>修改目标分（如 12.20 / 12.00）</strong>看公式实时重算。</li>
              <li><strong>体验月度趋势</strong>：切到右侧顶部的 <code>📊 月度趋势</code> 点「拉取全年汇总」，可实时渲染 1~11 月柱状图。</li>
              <li><strong>体验大模型配置与排班</strong>：点右上角 <code>待配置模型</code> 填入你的大模型 Key 测试连通后，点 <code>✨ AI 定制</code> 即可流式生成定制排班表。</li>
            </ul>
          </div>
          <div class="guide-card">
            <h3>🚀 确认满意后，如何装进 Chrome 正式使用或发给同事？</h3>
            <ol>
              <li>在 Chrome 地址栏打开 <code>chrome://extensions/</code>，打开右上角<strong>「开发者模式」</strong>。</li>
              <li>点击左上角<strong>「加载已解压的扩展程序」</strong>，选择目录：<code>/Users/admin/work/kaoqing/chrome-extension</code>。</li>
              <li>分享给同事：直接把已打包好的 <code>/Users/admin/work/kaoqing/beisen-kaoqin-extension.zip</code> 发到群里，同事解压加载即可（自动识别各自登录的北森账号）。</li>
            </ol>
          </div>
        </div>
        <div class="sidepanel-frame-wrap">
          <iframe id="extFrame" src="/ext/sidepanel.html"></iframe>
        </div>
      </div>
    </div>
  </div>

  <script>
    function sendToExt(msg) {
      const frame = document.getElementById("extFrame");
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage({ type: "CLOSE_LLM_MODAL" }, "*");
        frame.contentWindow.postMessage(msg, "*");
      }
    }
  </script>
</body>
</html>
"""


class ReusableTCPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True


class PreviewHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        pass

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path in ("/", "/index.html"):
            body = INDEX_HTML.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if parsed.path == "/api/beisen-proxy":
            self._handle_proxy(parsed.query, None)
            return

        if parsed.path.startswith("/ext/"):
            rel = parsed.path[len("/ext/"):]
            target = (EXT_DIR / rel).resolve()
            if not str(target).startswith(str(EXT_DIR.resolve())) or not target.is_file():
                self.send_error(404, "Not found")
                return
            ctype, _ = mimetypes.guess_type(str(target))
            if target.suffix == ".js":
                ctype = "application/javascript; charset=utf-8"
            elif target.suffix == ".css":
                ctype = "text/css; charset=utf-8"
            elif target.suffix == ".html":
                ctype = "text/html; charset=utf-8"
            data = target.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", ctype or "application/octet-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        self.send_error(404, "Not found")

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/beisen-proxy":
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length) if length > 0 else b""
            self._handle_proxy(parsed.query, raw_body)
            return
        self.send_error(404, "Not found")

    def _handle_proxy(self, query_str: str, body: bytes | None) -> None:
        qs = urllib.parse.parse_qs(query_str)
        target_url = (qs.get("url") or [""])[0]
        if not target_url.startswith("https://cloud.italent.cn/"):
            self.send_error(400, "Invalid target url")
            return

        if not SESSION_FILE.exists():
            self.send_error(401, "Missing .beisen_session.json")
            return

        cookie = json.loads(SESSION_FILE.read_text(encoding="utf-8")).get("cookie", "")
        req = urllib.request.Request(
            target_url,
            data=body,
            method="POST" if body is not None else "GET",
            headers={
                "Accept": "application/json, text/plain, */*",
                "Content-Type": "application/json; charset=utf-8",
                "Cookie": cookie,
                "Origin": "https://www.italent.cn",
                "Referer": "https://www.italent.cn/",
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
                "X-Sourced-By": "ajax",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                out = resp.read()
                self.send_response(resp.status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)
        except urllib.error.HTTPError as exc:
            err_bytes = exc.read()
            self.send_response(exc.code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(err_bytes)))
            self.end_headers()
            self.wfile.write(err_bytes)
        except Exception as exc:
            msg = json.dumps({"error": str(exc)}).encode("utf-8")
            self.send_response(502)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)


if __name__ == "__main__":
    print(f"Preview server running at http://127.0.0.1:{PORT}")
    with ReusableTCPServer(("127.0.0.1", PORT), PreviewHandler) as httpd:
        httpd.serve_forever()
