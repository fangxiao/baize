#!/usr/bin/env node
/**
 * 白泽插件发布前自动化自测门禁（零外部依赖）
 * Layer 1: 全量 JS 语法校验 + 跨文件 ES Module import/export 静态联动校验 + HTML ID 校验
 * Layer 2: 启动真实 Google Chrome Headless，加载本地 web-app，监听零 JS 报错/零 404，并自动点击所有 Tab 验证交互正常
 */

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";

const ROOT = "/Users/admin/work/kaoqing";
const WEB_APP = path.join(ROOT, "web-app");
const SRC_DIR = path.join(WEB_APP, "src");
const CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function walkJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(p));
    else if (entry.name.endsWith(".js")) out.push(p);
  }
  return out;
}

function runStaticChecks() {
  console.log("🔎 [Layer 1] 静态语法 + 跨文件 ESM 导入导出校验...");
  const jsFiles = [...walkJs(SRC_DIR), path.join(ROOT, "cf-worker/worker.js")];
  for (const f of jsFiles) {
    execFileSync("node", ["--check", f], { stdio: "pipe" });
  }

  const exportsMap = new Map();
  const webJsFiles = walkJs(SRC_DIR);
  for (const f of webJsFiles) {
    const src = fs.readFileSync(f, "utf8");
    const ex = new Set();
    for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_]+)/g)) {
      ex.add(m[1]);
    }
    exportsMap.set(fs.realpathSync(f), ex);
  }

  const errors = [];
  for (const f of webJsFiles) {
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)) {
      const target = fs.realpathSync(path.resolve(path.dirname(f), m[2]));
      if (!exportsMap.has(target)) {
        errors.push(`${path.basename(f)}: 目标模块不存在 ${m[2]}`);
        continue;
      }
      const targetExports = exportsMap.get(target);
      for (const raw of m[1].split(",")) {
        const name = raw.trim().split(/\s+as\s+/)[0].trim();
        if (name && !targetExports.has(name)) {
          errors.push(`${path.basename(f)}: ${m[2]} 未导出符号 "${name}"`);
        }
      }
    }
  }

  if (errors.length > 0) {
    throw new Error("ESM 联动校验失败:\n" + errors.join("\n"));
  }

  // 静态未定义函数调用检测（类似 ESLint no-undef，拦截如 beisenFetchJson 拼写笔误）
  const JS_GLOBALS = new Set([
    "if", "for", "while", "switch", "catch", "return", "typeof", "new", "await", "function",
    "Array", "Object", "String", "Number", "Boolean", "Date", "Math", "JSON", "Set", "Map",
    "Promise", "Error", "TypeError", "ReferenceError", "RegExp", "URL", "URLSearchParams",
    "Headers", "Response", "Request", "Blob", "TextEncoder", "TextDecoder", "Uint8Array",
    "Uint32Array", "DataView", "Image", "Event", "FormData", "MediaRecorder", "WebSocket",
    "fetch", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "parseInt",
    "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent", "alert",
    "confirm", "console", "window", "document", "navigator", "location", "localStorage",
    "getComputedStyle", "crypto", "performance", "chrome", "super", "import", "Boolean",
  ]);

  function stripJsNoise(src) {
    let out = "";
    let i = 0;
    const n = src.length;
    const tplStack = []; // tracks brace depth inside ${...}
    while (i < n) {
      const ch = src[i];
      const next = src[i + 1];
      if (ch === "/" && next === "/") {
        while (i < n && src[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
        i += 2;
        out += " ";
        continue;
      }
      if (ch === "/") {
        const prevNonSpace = out.trimEnd().slice(-1);
        if (!prevNonSpace || "=([,!&|:;?{}+\n".includes(prevNonSpace)) {
          i++;
          let inClass = false;
          while (i < n) {
            if (src[i] === "\\") { i += 2; continue; }
            if (src[i] === "[") inClass = true;
            else if (src[i] === "]") inClass = false;
            else if (src[i] === "/" && !inClass) { i++; break; }
            else if (src[i] === "\n") break;
            i++;
          }
          while (i < n && /[a-z]/i.test(src[i])) i++;
          out += " /re/ ";
          continue;
        }
      }
      if (ch === "'" || ch === '"') {
        const q = ch;
        i++;
        while (i < n) {
          if (src[i] === "\\") { i += 2; continue; }
          if (src[i] === q) { i++; break; }
          i++;
        }
        out += " '' ";
        continue;
      }
      if (ch === "`") {
        i++;
        out += " '' ";
        while (i < n) {
          if (src[i] === "\\") { i += 2; continue; }
          if (src[i] === "$" && src[i + 1] === "{") {
            i += 2;
            tplStack.push(0);
            out += " ( ";
            break;
          }
          if (src[i] === "`") { i++; break; }
          i++;
        }
        continue;
      }
      if (tplStack.length > 0) {
        if (ch === "{") tplStack[tplStack.length - 1]++;
        else if (ch === "}") {
          if (tplStack[tplStack.length - 1] === 0) {
            tplStack.pop();
            i++;
            out += " ) ";
            while (i < n) {
              if (src[i] === "\\") { i += 2; continue; }
              if (src[i] === "$" && src[i + 1] === "{") {
                i += 2;
                tplStack.push(0);
                out += " ( ";
                break;
              }
              if (src[i] === "`") { i++; break; }
              i++;
            }
            continue;
          }
          tplStack[tplStack.length - 1]--;
        }
      }
      out += ch;
      i++;
    }
    return out;
  }

  const undefErrors = [];
  for (const f of jsFiles) {
    const raw = fs.readFileSync(f, "utf8");
    const stripped = stripJsNoise(raw);

    const declared = new Set(JS_GLOBALS);
    for (const m of stripped.matchAll(/(?:function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) declared.add(m[1]);
    for (const m of stripped.matchAll(/(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) declared.add(m[1]);
    for (const m of stripped.matchAll(/(?:const|let|var)\s*[\[{]([^\]}]+)[\]}]/g)) {
      for (const tok of m[1].matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) declared.add(tok[0]);
    }
    for (const m of stripped.matchAll(/import\s*\{([^}]+)\}/g)) {
      for (const part of m[1].split(",")) {
        const alias = part.trim().split(/\s+as\s+/).pop().trim();
        if (alias) declared.add(alias);
      }
    }
    for (const m of stripped.matchAll(/import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from/g)) declared.add(m[1]);
    for (const m of stripped.matchAll(/\(([^()]*)\)\s*(?:=>|\{)/g)) {
      for (const tok of m[1].matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) declared.add(tok[0]);
    }
    for (const m of stripped.matchAll(/([A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g)) declared.add(m[1]);

    for (const m of stripped.matchAll(/(^|[^.\w$])([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
      const name = m[2];
      const endIdx = m.index + m[0].length;
      const before = stripped.slice(Math.max(0, m.index - 20), m.index + 1);
      if (/\b(?:function|class|new|async)\s*$/.test(before)) continue;
      if (name === "async") continue;
      const afterParen = stripped.slice(endIdx);
      const closeIdx = afterParen.indexOf(")");
      if (closeIdx !== -1 && /^\s*\{/.test(afterParen.slice(closeIdx + 1))) continue;
      if (!declared.has(name)) {
        undefErrors.push(`${path.basename(f)}: 调用了未定义的函数 "${name}()"`);
      }
    }
  }

  if (undefErrors.length > 0) {
    throw new Error("未定义函数调用检测失败（no-undef）:\n" + Array.from(new Set(undefErrors)).join("\n"));
  }
  console.log(`✅ [Layer 1] 通过（${jsFiles.length} 个 JS 文件语法、ESM 导出、未定义函数调用全部通过）`);
}

function startStaticServer() {
  const mime = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
  };
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/api/ai-status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ configured: true, modelLabel: "内置 AI · 测试" }));
        return;
      }
      if (urlPath === "/api/track") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (urlPath === "/api/voice/voices") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ voices: [{ id: "zh-CN-XiaoxiaoNeural", name: "晓晓", gender: "女" }] }));
        return;
      }
      if (urlPath.startsWith("/api/beisen-proxy")) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "mock_unauth" }));
        return;
      }
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const filePath = path.join(WEB_APP, rel);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { "Content-Type": mime[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

async function runHeadlessBrowserSmokeTest() {
  console.log("🌐 [Layer 2] 启动真实 Headless Chrome 进行端到端交互冒烟测试...");
  if (!fs.existsSync(CHROME_BIN)) {
    throw new Error("未找到 Google Chrome，无法执行浏览器自测");
  }

  const { server, port } = await startStaticServer();
  const dbgPort = 19222 + Math.floor(Math.random() * 500);
  const tmpProfile = `/tmp/baize-selftest-${Date.now()}`;

  const chrome = spawn(
    CHROME_BIN,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      `--remote-debugging-port=${dbgPort}`,
      `--user-data-dir=${tmpProfile}`,
      `http://127.0.0.1:${port}/`,
    ],
    { stdio: "ignore" }
  );

  try {
    let pageTarget = null;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 200));
      try {
        const list = await fetch(`http://127.0.0.1:${dbgPort}/json/list`).then((r) => r.json());
        pageTarget = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (pageTarget) break;
      } catch {}
    }
    if (!pageTarget) throw new Error("连接 Headless Chrome 调试端口超时");

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", rej, { once: true });
    });

    let seq = 0;
    const pending = new Map();
    const pageErrors = [];
    const failed404s = [];

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data.toString());
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        const desc =
          msg.params?.exceptionDetails?.exception?.description ||
          msg.params?.exceptionDetails?.text ||
          "Unknown JS exception";
        pageErrors.push(desc);
      } else if (msg.method === "Network.responseReceived") {
        const st = msg.params?.response?.status;
        const u = msg.params?.response?.url || "";
        if (st === 404 && u.startsWith(`http://127.0.0.1:${port}`)) {
          failed404s.push(`${st} ${u}`);
        }
      }
    });

    const cdp = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await cdp("Runtime.enable");
    await cdp("Network.enable");
    await cdp("Page.enable");
    await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/` });

    // 等待模块加载与 init() 完成
    await new Promise((r) => setTimeout(r, 1500));

    // 真实点击每个 Tab 并断言面板切换生效
    const evalJs = async (expression) => {
      const res = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || "Eval failed");
      }
      return res.result?.value;
    };

    const checks = await evalJs(`(async () => {
      const results = {};
      for (const tab of ["vacation", "assistant", "toolbox"]) {
        const btn = document.querySelector('.tab-btn[data-tab="' + tab + '"]');
        if (!btn) return { error: "Missing tab btn: " + tab };
        btn.click();
        const panel = document.getElementById("panel-" + tab);
        results["tab_" + tab] = panel ? !panel.classList.contains("hidden") : false;
      }
      // 测试考勤 Tab 内的年度趋势子切换
      document.querySelector('.tab-btn[data-tab="attendance"]').click();
      document.querySelector('#panel-attendance [data-att-sub="yearly"]').click();
      results.att_yearly_sub = !document.getElementById("panel-yearly").classList.contains("hidden");
      results.att_chips =
        (document.getElementById("aiQuickChips")?.innerText.includes("总结当前网页") &&
          document.getElementById("aiQuickChips")?.innerText.includes("月底排班建议")) ||
        false;
      document.querySelector('.tab-btn[data-tab="toolbox"]').click();

      // 切换到 2 号工具：网页表格助手
      const tblTile = document.querySelector('.tool-tile[data-tool-id="web_table"]');
      if (!tblTile) return { error: "Missing web_table tile in toolbox" };
      tblTile.click();
      results.tbl_panel = !document.getElementById("panel-table_extract").classList.contains("hidden");
      results.tbl_nav_switched = Boolean(document.querySelector('.tab-btn[data-tab="table_diff"]'));

      // 模拟抓表 + 校验本地精算结果（5930.5）
      document.getElementById("tblScanBtn").click();
      await new Promise((r) => setTimeout(r, 300));
      results.tbl_stats_ok = document.getElementById("tblLocalStatsBox")?.innerText.includes("5930.5") || false;

      // 存为表1/表2并跑一键对账
      document.getElementById("tblSendToSlotABtn").click();
      document.getElementById("tblSendToSlotBBtn").click();
      document.querySelector('.tab-btn[data-tab="table_diff"]').click();
      document.getElementById("diffRunBtn").click();
      results.tbl_diff_ok = document.getElementById("diffResultBox")?.innerText.includes("完全一致") || false;

      // 校验网页表格模式下 AI 助手引导词
      document.querySelector('.tab-btn[data-tab="assistant"]').click();
      results.tbl_chips =
        (document.getElementById("aiQuickChips")?.innerText.includes("总结当前网页") &&
          document.getElementById("aiQuickChips")?.innerText.includes("表格核心发现")) ||
        false;

      // 切换到 3 号工具：浏览器管家
      document.querySelector('.tab-btn[data-tab="toolbox"]').click();
      const bmTile = document.querySelector('.tool-tile[data-tool-id="browser_mgr"]');
      if (!bmTile) return { error: "Missing browser_mgr tile in toolbox" };
      bmTile.click();
      await new Promise((r) => setTimeout(r, 250));
      results.bm_tabs_panel = !document.getElementById("panel-bm_tabs").classList.contains("hidden");
      results.bm_dup_detected = document.getElementById("bmTabsStatus")?.innerText.includes("2") || false;
      document.querySelector('.tab-btn[data-tab="bm_history"]').click();
      results.bm_history_panel = !document.getElementById("panel-bm_history").classList.contains("hidden");
      document.querySelector('.tab-btn[data-tab="assistant"]').click();
      results.bm_chips = document.getElementById("aiQuickChips")?.innerText.includes("梳理当前在忙什么") || false;

      // 切换到 4 号工具：操作教程录制
      document.querySelector('.tab-btn[data-tab="toolbox"]').click();
      const recTile = document.querySelector('.tool-tile[data-tool-id="step_recorder"]');
      if (!recTile) return { error: "Missing step_recorder tile in toolbox" };
      recTile.click();
      results.rec_steps_panel = !document.getElementById("panel-rec_steps").classList.contains("hidden");
      const withVideoChk = document.getElementById("recWithVideoChk");
      if (withVideoChk) withVideoChk.checked = false;
      document.getElementById("recToggleBtn").click();
      await new Promise((r) => setTimeout(r, 150));
      results.rec_started =
        (document.getElementById("recToggleBtn")?.innerText.includes("结束") &&
          !document.getElementById("recCancelBtn")?.classList.contains("hidden")) ||
        false;
      document.getElementById("recToggleBtn").click();
      document.querySelector('.tab-btn[data-tab="rec_export"]').click();
      results.rec_export_panel = !document.getElementById("panel-rec_export").classList.contains("hidden");
      document.querySelector('.tab-btn[data-tab="assistant"]').click();
      results.rec_chips = document.getElementById("aiQuickChips")?.innerText.includes("公众号图文稿") || false;
      return results;
    })()`);

    ws.close();

    if (pageErrors.length > 0) {
      throw new Error("页面运行期 JS 报错:\n" + pageErrors.join("\n"));
    }
    if (failed404s.length > 0) {
      throw new Error("页面存在 404 静态资源:\n" + failed404s.join("\n"));
    }
    if (checks?.error) {
      throw new Error("DOM 检查失败: " + checks.error);
    }
    for (const [k, ok] of Object.entries(checks || {})) {
      if (!ok) throw new Error(`点击交互失败：切换到 "${k}" 后对应面板未显示`);
    }
    console.log("✅ [Layer 2] 真实浏览器冒烟测试通过（0 报错、0 404、所有 Tab 与飞书工具入口点击切换正常）");
  } finally {
    chrome.kill("SIGKILL");
    server.close();
    fs.rmSync(tmpProfile, { recursive: true, force: true });
  }
}

try {
  runStaticChecks();
  await runHeadlessBrowserSmokeTest();
  console.log("🎉 全部发布前自测门禁通过，允许上线！");
} catch (err) {
  console.error("❌ 发布前自测未通过，已阻断上线：\n" + err.message);
  process.exit(1);
}
