/**
 * 白泽（BaiZe）· 永久薄壳桥接层 (Shell v1.0.0)
 * 预埋四大通用原子能力，让远程部署在 https://work.ailearning.top 的前端应用
 * 未来叠加任何新模块时，用户无需重装插件即可秒级热更新：
 *   1. PROXY_FETCH     - 通用带 Cookie 跨域请求代理（北森 / GitLab / 内网 API）
 *   2. STORAGE_*       - 本地持久化存储（AI Key / 个人偏好）
 *   3. GET_ACTIVE_TAB  - 读取当前浏览网页 URL / 标题 / 选中文本 / 正文
 *   4. NOTIFY          - 发送浏览器系统桌面通知
 */

const DEFAULT_REMOTE_URL = "https://ailearning.top/plugin/";

function isAllowedOrigin(origin) {
  try {
    const u = new URL(origin);
    if (u.hostname === "ailearning.top" || u.hostname.endsWith(".ailearning.top")) return true;
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return true;
    return false;
  } catch {
    return false;
  }
}

const frame = document.getElementById("remoteFrame");
const loadingMask = document.getElementById("loadingMask");
const loadingText = document.getElementById("loadingText");
const retryLoadBtn = document.getElementById("retryLoadBtn");

let activeRemoteOrigin = new URL(DEFAULT_REMOTE_URL).origin;
let activeLoadTimeout = null;
let pendingContextDelivered = false;

async function deliverPendingContextAction() {
  if (pendingContextDelivered) return;
  pendingContextDelivered = true;
  try {
    const saved = await chrome.storage.local.get("shell_pending_context_action");
    const pending = saved?.shell_pending_context_action;
    if (pending && Date.now() - (pending.ts || 0) < 15000) {
      await chrome.storage.local.remove("shell_pending_context_action");
      setTimeout(() => {
        frame.contentWindow?.postMessage(
          { type: "SHELL_EVENT", event: "CONTEXT_ACTION", payload: pending },
          activeRemoteOrigin
        );
      }, 300);
    }
  } catch {}
}

function hideLoadingMask() {
  if (activeLoadTimeout) {
    clearTimeout(activeLoadTimeout);
    activeLoadTimeout = null;
  }
  loadingMask.classList.add("hidden");
  deliverPendingContextAction();
}

async function bootRemoteApp() {
  pendingContextDelivered = false;
  loadingMask.classList.remove("hidden");
  retryLoadBtn.style.display = "none";
  loadingText.textContent = "正在连接白泽...";

  // 支持开发者在 chrome.storage.local 中临时覆写 devRemoteUrl 进行本地联调
  const cfg = await chrome.storage.local.get("shell_dev_remote_url");
  const targetUrl = cfg.shell_dev_remote_url || DEFAULT_REMOTE_URL;
  activeRemoteOrigin = new URL(targetUrl).origin;
  frame.src = targetUrl;

  if (activeLoadTimeout) clearTimeout(activeLoadTimeout);
  activeLoadTimeout = setTimeout(() => {
    if (!loadingMask.classList.contains("hidden")) {
      loadingText.textContent = `连接 ${activeRemoteOrigin} 较慢，请检查网络或点击重试`;
      retryLoadBtn.style.display = "inline-block";
    }
  }, 15000);

  frame.onload = () => {
    hideLoadingMask();
  };
}

retryLoadBtn.addEventListener("click", bootRemoteApp);

// 将后台监听到的北森登录/登出与定时提醒事件实时透传给远程 iframe
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "BEISEN_AUTH_CHANGED") {
    frame.contentWindow?.postMessage(
      { type: "SHELL_EVENT", event: "BEISEN_AUTH_CHANGED", payload: { removed: Boolean(msg.removed) } },
      activeRemoteOrigin
    );
  }
  if (msg?.type === "SHELL_ALARM_FIRED") {
    frame.contentWindow?.postMessage(
      { type: "SHELL_EVENT", event: "ALARM_FIRED", payload: { name: msg.name, meta: msg.meta || {} } },
      activeRemoteOrigin
    );
  }
  if (msg?.type === "SHELL_RECORDER_STEP") {
    frame.contentWindow?.postMessage(
      { type: "SHELL_EVENT", event: "RECORDER_STEP", payload: msg.step || {} },
      activeRemoteOrigin
    );
  }
  if (msg?.type === "SHELL_CONTEXT_ACTION") {
    chrome.storage.local.remove("shell_pending_context_action").catch(() => {});
    frame.contentWindow?.postMessage(
      { type: "SHELL_EVENT", event: "CONTEXT_ACTION", payload: msg.payload || {} },
      activeRemoteOrigin
    );
  }
});

// 处理来自受信任远程页面的桥接调用
window.addEventListener("message", async (event) => {
  if (!isAllowedOrigin(event.origin)) return;
  if (event.data?.type === "APP_READY") {
    hideLoadingMask();
    return;
  }
  const { reqId, action, payload = {} } = event.data || {};
  if (!reqId || !action) return;

  const reply = (ok, dataOrErr) => {
    frame.contentWindow?.postMessage(
      { reqId, ok, ...(ok ? { data: dataOrErr } : { error: String(dataOrErr) }) },
      event.origin
    );
  };

  try {
    if (action === "PING_SHELL") {
      const mf = chrome.runtime.getManifest();
      reply(true, {
        shellVersion: mf.version,
        shellName: mf.name,
        capabilities: [
          "PROXY_FETCH",
          "TAB_FETCH",
          "RELOAD_MATCHING_TAB",
          "STORAGE",
          "GET_ACTIVE_TAB",
          "EXTRACT_PAGE_TABLES",
          "LIST_OPEN_TABS",
          "QUERY_DOM",
          "FILL_DOM_FIELDS",
          "CAPTURE_VISIBLE_TAB",
          "SCHEDULE_ALARM",
          "OPEN_TAB",
          "DOWNLOAD_FILE",
          "TABS_MANAGE",
          "HISTORY_SEARCH",
          "BOOKMARKS_MANAGE",
          "STEP_RECORDER",
          "REPLAY_STEP",
          "CONTEXT_MENUS",
          "COPY_TEXT",
          "NOTIFY",
        ],
      });
      return;
    }

    if (action === "PROXY_FETCH") {
      const { url, method = "GET", headers = {}, body = null, cookieDomain = "" } = payload;
      if (cookieDomain) {
        await chrome.runtime.sendMessage({ type: "ENSURE_DOMAIN_COOKIES", cookieDomain, url });
      }
      const resp = await fetch(url, {
        method,
        credentials: "include",
        headers: {
          Accept: "application/json, text/plain, */*",
          "Content-Type": "application/json; charset=utf-8",
          "X-Sourced-By": "ajax",
          ...headers,
        },
        body: body !== null && body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
      });
      const text = await resp.text();
      reply(true, {
        status: resp.status,
        url: resp.url,
        redirected: resp.redirected,
        text,
      });
      return;
    }

    if (action === "TAB_FETCH") {
      const { tabUrlPrefix = "", url, method = "GET", headers = {}, body = null } = payload;
      if (!tabUrlPrefix || !url) {
        reply(false, "TAB_FETCH 缺少 tabUrlPrefix 或 url");
        return;
      }
      const tabs = await chrome.tabs.query({});
      const targetTab =
        tabs.find((t) => t.active && String(t.url || "").startsWith(tabUrlPrefix)) ||
        tabs.find((t) => String(t.url || "").startsWith(tabUrlPrefix));
      if (!targetTab?.id) {
        reply(false, `TAB_NOT_FOUND: 请先在浏览器打开 ${tabUrlPrefix} 并完成登录`);
        return;
      }
      const bodyStr = body !== null && body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
      const execRes = await chrome.scripting.executeScript({
        target: { tabId: targetTab.id },
        world: "MAIN",
        func: async (reqUrl, reqMethod, reqHeaders, reqBody) => {
          const opts = {
            method: reqMethod,
            credentials: "include",
            headers: reqHeaders || {},
          };
          if (reqBody !== null && reqBody !== undefined) {
            opts.body = reqBody;
          }
          const resp = await fetch(reqUrl, opts);
          const text = await resp.text();
          return {
            status: resp.status,
            url: resp.url,
            redirected: resp.redirected,
            text,
          };
        },
        args: [url, method, headers, bodyStr],
      });
      const result = execRes?.[0]?.result;
      if (!result) {
        reply(false, "页面内同源请求执行失败");
        return;
      }
      reply(true, result);
      return;
    }

    if (action === "RELOAD_MATCHING_TAB") {
      const { tabUrlPrefix = "" } = payload;
      if (!tabUrlPrefix) {
        reply(false, "缺少 tabUrlPrefix");
        return;
      }
      const tabs = await chrome.tabs.query({});
      const targetTab =
        tabs.find((t) => t.active && String(t.url || "").startsWith(tabUrlPrefix)) ||
        tabs.find((t) => String(t.url || "").startsWith(tabUrlPrefix));
      if (!targetTab?.id) {
        reply(true, { reloaded: false, reason: "TAB_NOT_FOUND" });
        return;
      }
      await chrome.tabs.reload(targetTab.id);
      reply(true, { reloaded: true, tabId: targetTab.id });
      return;
    }

    if (action === "STORAGE_GET") {
      const res = await chrome.storage.local.get(payload.key);
      reply(true, res[payload.key]);
      return;
    }

    if (action === "STORAGE_SET") {
      await chrome.storage.local.set({ [payload.key]: payload.value });
      reply(true, true);
      return;
    }

    if (action === "STORAGE_REMOVE") {
      await chrome.storage.local.remove(payload.key);
      reply(true, true);
      return;
    }

    if (action === "GET_ACTIVE_TAB") {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab?.id) throw new Error("未找到当前活跃标签页");
      let selection = "";
      let pageText = "";
      if (payload.includeSelection || payload.includePageText) {
        try {
          const framesRes = await chrome.scripting.executeScript({
            target: { tabId: tab.id, allFrames: true },
            func: (wantText) => {
              const sel = window.getSelection()?.toString()?.trim() || "";
              if (!wantText) return { isTop: window === window.top, sel, modalText: "", bodyText: "" };

              const isTop = window === window.top;
              const frameHref = String(location.href || "");
              // 过滤掉不可见的 0x0 隐藏 SDK/埋点 iframe（如微信 wxopensdkframe.js）
              if (!isTop) {
                if (
                  window.innerWidth < 80 ||
                  window.innerHeight < 80 ||
                  /wxopensdk|beacon|analytics|doubleclick|googlesyndication/i.test(frameHref)
                ) {
                  return { isTop: false, sel, modalText: "", bodyText: "" };
                }
              }

              // 优先提取当前页面可见弹框/浮层内的文字，防止被主页面文字挤掉
              let modalText = "";
              try {
                const dialogs = document.querySelectorAll(
                  '[role="dialog"], [aria-modal="true"], .ant-modal-content, .el-dialog, .ivu-modal-content, .modal-content, .dialog-content'
                );
                const visibleParts = [];
                for (const d of dialogs) {
                  const st = getComputedStyle(d);
                  const r = d.getBoundingClientRect();
                  if (st.display !== "none" && st.visibility !== "hidden" && r.width > 120 && r.height > 80) {
                    const t = (d.innerText || "").trim();
                    if (t) visibleParts.push(t);
                  }
                }
                modalText = visibleParts.join("\n---\n").slice(0, 20000);
              } catch {}

              // 优先提取常见文章/文档正文容器（如微信公众号 #js_content、article、main）
              let bodyText = "";
              try {
                const articleEl = document.querySelector(
                  "#js_content, .rich_media_content, article, main, .markdown-body, .doc-content"
                );
                if (articleEl) {
                  const at = (articleEl.innerText || "").trim();
                  if (at.length > 150) {
                    const titleEl = document.querySelector("#activity-name, .rich_media_title, h1");
                    const titleTxt = titleEl ? (titleEl.innerText || "").trim() : "";
                    bodyText = (titleTxt && !at.startsWith(titleTxt) ? `${titleTxt}\n\n${at}` : at).slice(0, 24000);
                  }
                }
              } catch {}
              if (!bodyText) {
                bodyText = (document.body?.innerText || "").trim().slice(0, 24000);
              }

              // 过滤纯 JS 脚本/SDK 文本（防止某些异常 iframe 把源码当正文）
              if (!isTop && /^(?:\/\*|\s*\(function|\s*!function|\s*var\s+\w+\s*=|.*wxopensdkframe)/i.test(bodyText.slice(0, 200))) {
                bodyText = "";
              }
              return { isTop, sel, modalText, bodyText };
            },
            args: [Boolean(payload.includePageText)],
          });

          const selParts = [];
          const modalParts = [];
          const subFrameParts = [];
          const topParts = [];

          for (const fr of framesRes || []) {
            const r = fr?.result;
            if (!r) continue;
            if (r.sel) selParts.push(r.sel);
            if (r.modalText) modalParts.push(r.modalText);
            if (r.bodyText) {
              // 如果弹框内容已经完整包含在当前帧里，避免重复拼接浪费字数
              const dupModal = r.modalText && r.bodyText.length <= r.modalText.length + 200;
              if (!dupModal) {
                if (r.isTop) topParts.push(r.bodyText);
                else subFrameParts.push(r.bodyText);
              }
            }
          }

          selection = selParts.join("\n").slice(0, 3000);
          const topJoined = topParts.join("\n\n");
          const subJoined = subFrameParts.join("\n\n");
          // 若主页面已有实质正文（>300字，如微信公众号/技术文档），主页面优先；仅当主页面是薄壳外框时才让子 iframe 优先
          const topFirst = topJoined.length >= 300;
          const merged = [
            modalParts.length ? `【当前可见弹框内容】\n${modalParts.join("\n\n")}` : "",
            topFirst && topJoined ? `【主页面内容】\n${topJoined}` : "",
            subJoined ? `【页面内嵌框架(iframe)内容】\n${subJoined}` : "",
            !topFirst && topJoined ? `【主页面内容】\n${topJoined}` : "",
          ]
            .filter(Boolean)
            .join("\n\n");
          pageText = merged.slice(0, 28000);
        } catch {}
      }
      reply(true, { url: tab.url || "", title: tab.title || "", selection, pageText });
      return;
    }

    if (action === "EXTRACT_PAGE_TABLES") {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab?.id) throw new Error("未找到当前活跃标签页");
      if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || "")) {
        throw new Error("浏览器内置页面不支持抓表，请切换到普通网页或业务后台");
      }
      const framesRes = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: () => {
          const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
          const isVisible = (el) => {
            if (!el) return false;
            const st = getComputedStyle(el);
            if (st.display === "none" || st.visibility === "hidden") return false;
            const r = el.getBoundingClientRect();
            return r.width > 20 && r.height > 15;
          };
          const extractTrCells = (tr) =>
            Array.from(tr.children)
              .filter((c) => c.tagName === "TD" || c.tagName === "TH")
              .map((c) => clean(c.innerText || c.textContent));

          const results = [];
          const handledTables = new Set();

          // 1. 优先识别 AntDesign / ElementUI / Arco 等拆分为 header+body 双 table 的中后台表格容器
          const splitSelectors = [
            { wrap: ".ant-table-container, .ant-table", h: ".ant-table-header table, .ant-table-thead", b: ".ant-table-body table, .ant-table-tbody" },
            { wrap: ".el-table", h: ".el-table__header-wrapper table", b: ".el-table__body-wrapper table" },
            { wrap: ".arco-table-container, .arco-table", h: ".arco-table-header table", b: ".arco-table-body table" },
          ];
          for (const spec of splitSelectors) {
            for (const wrap of document.querySelectorAll(spec.wrap)) {
              if (!isVisible(wrap)) continue;
              const hEl = wrap.querySelector(spec.h);
              const bEl = wrap.querySelector(spec.b);
              if (!hEl || !bEl) continue;
              const hTable = hEl.tagName === "TABLE" ? hEl : hEl.closest("table");
              const bTable = bEl.tagName === "TABLE" ? bEl : bEl.closest("table");
              if (hTable && handledTables.has(hTable) && bTable && handledTables.has(bTable)) continue;
              if (hTable) handledTables.add(hTable);
              if (bTable) handledTables.add(bTable);

              const headerRows = Array.from(hEl.querySelectorAll("tr")).map(extractTrCells).filter((r) => r.some(Boolean));
              const headers = headerRows.length ? headerRows[headerRows.length - 1] : [];
              const bodyRows = Array.from(bEl.querySelectorAll("tr"))
                .filter((tr) => !tr.classList.contains("ant-table-measure-row"))
                .map(extractTrCells)
                .filter((r) => r.some(Boolean));
              if (headers.length >= 2 && bodyRows.length >= 1) {
                results.push({ headers, rows: bodyRows });
              }
            }
          }

          // 2. 标准 HTML <table>
          for (const tbl of document.querySelectorAll("table")) {
            if (handledTables.has(tbl) || !isVisible(tbl)) continue;
            handledTables.add(tbl);
            const allTrs = Array.from(tbl.querySelectorAll("tr")).filter((tr) => tr.closest("table") === tbl);
            if (allTrs.length < 2) continue;

            const theadTrs = Array.from(tbl.querySelectorAll("thead tr")).filter((tr) => tr.closest("table") === tbl);
            let headers = [];
            let bodyStartIdx = 0;
            if (theadTrs.length > 0) {
              const parsed = theadTrs.map(extractTrCells).filter((r) => r.some(Boolean));
              headers = parsed.length ? parsed[parsed.length - 1] : [];
              const tbodyTrs = Array.from(tbl.querySelectorAll("tbody tr")).filter((tr) => tr.closest("table") === tbl);
              const rows = tbodyTrs.map(extractTrCells).filter((r) => r.some(Boolean));
              if (headers.length >= 2 && rows.length >= 1) {
                results.push({ headers, rows });
                continue;
              }
            }
            const matrix = allTrs.map(extractTrCells).filter((r) => r.some(Boolean));
            if (matrix.length >= 2 && matrix[0].length >= 2) {
              headers = matrix[0];
              bodyStartIdx = 1;
              results.push({ headers, rows: matrix.slice(bodyStartIdx) });
            }
          }

          // 3. ARIA role="table" / role="grid"（现代 div 虚拟表格）
          if (results.length === 0) {
            for (const grid of document.querySelectorAll('[role="table"], [role="grid"]')) {
              if (!isVisible(grid)) continue;
              const rowsEl = Array.from(grid.querySelectorAll('[role="row"]'));
              if (rowsEl.length < 2) continue;
              const matrix = rowsEl
                .map((r) =>
                  Array.from(r.querySelectorAll('[role="columnheader"], [role="gridcell"], [role="cell"]')).map((c) =>
                    clean(c.innerText || c.textContent)
                  )
                )
                .filter((r) => r.some(Boolean));
              if (matrix.length >= 2 && matrix[0].length >= 2) {
                results.push({ headers: matrix[0], rows: matrix.slice(1) });
              }
            }
          }

          // 归一化列数并标记疑似垃圾列（空表头/勾选框/操作列）
          return results
            .filter((t) => t.rows.length >= 1)
            .slice(0, 12)
            .map((t, idx) => {
              const colCount = Math.max(t.headers.length, ...t.rows.slice(0, 20).map((r) => r.length));
              const headers = Array.from({ length: colCount }, (_, i) => t.headers[i] || `列${i + 1}`);
              const rows = t.rows.slice(0, 1000).map((r) => Array.from({ length: colCount }, (_, i) => r[i] ?? ""));
              const junkCols = [];
              for (let c = 0; c < colCount; c++) {
                const h = headers[c];
                const nonEmpty = rows.filter((r) => r[c] !== "").length;
                if (nonEmpty === 0 || /^(操作|操作列|管理|action|actions|#|序号?)$/i.test(h) && nonEmpty === 0) {
                  junkCols.push(c);
                } else if (/^(操作|操作列|action|actions)$/i.test(h)) {
                  junkCols.push(c);
                }
              }
              return {
                id: `tbl_${idx}`,
                name: `表格 ${idx + 1}（${rows.length} 行 × ${colCount} 列）`,
                headers,
                rows,
                junkCols,
              };
            });
        },
      });
      const mergedTables = [];
      for (const fr of framesRes || []) {
        if (Array.isArray(fr.result)) {
          for (const t of fr.result) {
            mergedTables.push({
              ...t,
              id: `tbl_${mergedTables.length}`,
              name: `表格 ${mergedTables.length + 1}（${t.rows.length} 行 × ${t.headers.length} 列）`,
            });
          }
        }
      }
      reply(true, { url: tab.url || "", title: tab.title || "", tables: mergedTables });
      return;
    }

    if (action === "LIST_OPEN_TABS") {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      if (payload.readTabId) {
        const targetTab = tabs.find((t) => t.id === Number(payload.readTabId));
        if (!targetTab) throw new Error("未找到指定标签页");
        if (/^(chrome|edge|about|chrome-extension):/i.test(targetTab.url || "")) {
          throw new Error("浏览器内置页面不支持读取内容");
        }
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: targetTab.id },
          func: (maxLen) => ({
            title: document.title || "",
            text: (document.body?.innerText || "").slice(0, maxLen),
          }),
          args: [Math.min(30000, Number(payload.maxLength) || 12000)],
        });
        reply(true, { id: targetTab.id, url: targetTab.url || "", title: result?.title || targetTab.title || "", text: result?.text || "" });
        return;
      }
      reply(
        true,
        tabs
          .filter((t) => t.url && !/^(chrome|edge|about|chrome-extension):/i.test(t.url))
          .map((t) => ({
            id: t.id,
            title: t.title || "",
            url: t.url || "",
            active: Boolean(t.active),
            discarded: Boolean(t.discarded),
            lastAccessed: Number(t.lastAccessed) || 0,
            audible: Boolean(t.audible),
            pinned: Boolean(t.pinned),
          }))
      );
      return;
    }

    if (action === "QUERY_DOM") {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab?.id) throw new Error("未找到当前活跃标签页");
      if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || "")) {
        throw new Error("浏览器内置页面不支持 DOM 读取");
      }
      const queries = Array.isArray(payload.queries) ? payload.queries.slice(0, 30) : [];
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (qList) => {
          const out = {};
          for (const q of qList) {
            if (!q?.key || !q?.selector) continue;
            const limit = Math.min(200, Math.max(1, Number(q.limit) || (q.multiple ? 50 : 1)));
            const attr = q.attr || "text";
            const els = Array.from(document.querySelectorAll(q.selector)).slice(0, limit);
            const vals = els.map((el) => {
              if (attr === "text") return (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
              if (attr === "html") return (el.innerHTML || "").slice(0, 4000);
              return el.getAttribute(attr) || el[attr] || "";
            });
            out[q.key] = q.multiple ? vals : vals[0] ?? "";
          }
          return out;
        },
        args: [queries],
      });
      reply(true, { url: tab.url || "", title: tab.title || "", data: result || {} });
      return;
    }

    if (action === "FILL_DOM_FIELDS") {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab?.id) throw new Error("未找到当前活跃标签页");
      if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || "")) {
        throw new Error("浏览器内置页面不支持表单填充");
      }
      const fields = Array.isArray(payload.fields) ? payload.fields.slice(0, 50) : [];
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (list) => {
          let filled = 0;
          const missed = [];
          const inputSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
          const taSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
          for (const item of list) {
            if (!item?.selector) continue;
            const el = document.querySelector(item.selector);
            if (!el) {
              missed.push(item.selector);
              continue;
            }
            const val = String(item.value ?? "");
            if (el.tagName === "INPUT" && inputSetter) inputSetter.call(el, val);
            else if (el.tagName === "TEXTAREA" && taSetter) taSetter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            filled++;
          }
          return { filled, missed };
        },
        args: [fields],
      });
      reply(true, result || { filled: 0, missed: [] });
      return;
    }

    if (action === "CAPTURE_VISIBLE_TAB") {
      const quality = Math.min(95, Math.max(40, Number(payload.quality) || 82));
      const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: "jpeg", quality });
      reply(true, { dataUrl });
      return;
    }

    if (action === "SCHEDULE_ALARM") {
      const op = payload.op || "list";
      if (op === "set") {
        const name = String(payload.name || "").trim();
        if (!name) throw new Error("定时任务名称不能为空");
        const opts = {};
        if (payload.delayInMinutes) opts.delayInMinutes = Number(payload.delayInMinutes);
        if (payload.periodInMinutes) opts.periodInMinutes = Number(payload.periodInMinutes);
        if (payload.when) opts.when = Number(payload.when);
        await chrome.alarms.create(name, opts);
        if (payload.meta) {
          await chrome.storage.local.set({ [`shell_alarm_meta_${name}`]: payload.meta });
        }
        reply(true, { ok: true, name });
        return;
      }
      if (op === "clear") {
        const name = String(payload.name || "").trim();
        const cleared = await chrome.alarms.clear(name);
        await chrome.storage.local.remove(`shell_alarm_meta_${name}`);
        reply(true, { ok: true, cleared });
        return;
      }
      const alarms = await chrome.alarms.getAll();
      reply(true, alarms);
      return;
    }

    if (action === "OPEN_TAB") {
      if (!payload.url || !/^https?:\/\//i.test(payload.url)) {
        throw new Error("仅允许打开 http/https 链接");
      }
      const created = await chrome.tabs.create({ url: payload.url, active: payload.active !== false });
      reply(true, { id: created.id, url: created.url });
      return;
    }

    if (action === "DOWNLOAD_FILE") {
      if (!payload.url) throw new Error("缺少下载链接");
      const dlId = await chrome.downloads.download({
        url: payload.url,
        filename: payload.filename || undefined,
        saveAs: Boolean(payload.saveAs),
      });
      reply(true, { downloadId: dlId });
      return;
    }

    if (action === "TABS_MANAGE") {
      const op = payload.op || "";
      if (op === "group") {
        // payload.groups = [{ title, color, tabIds }]
        const validColors = new Set(["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"]);
        const groups = Array.isArray(payload.groups) ? payload.groups : [];
        let groupedCount = 0;
        for (const g of groups) {
          const ids = (Array.isArray(g.tabIds) ? g.tabIds : []).map(Number).filter((id) => Number.isFinite(id));
          if (!ids.length) continue;
          try {
            const groupId = await chrome.tabs.group({ tabIds: ids });
            if (chrome.tabGroups?.update) {
              await chrome.tabGroups.update(groupId, {
                title: String(g.title || "分组").slice(0, 18),
                color: validColors.has(g.color) ? g.color : "blue",
                collapsed: Boolean(g.collapsed),
              });
            }
            groupedCount += ids.length;
          } catch {}
        }
        reply(true, { ok: true, groupedCount });
        return;
      }
      if (op === "close") {
        const ids = (Array.isArray(payload.tabIds) ? payload.tabIds : []).map(Number).filter((id) => Number.isFinite(id));
        const closedSnapshots = [];
        for (const id of ids) {
          try {
            const t = await chrome.tabs.get(id);
            if (t?.url) closedSnapshots.push({ url: t.url, title: t.title || "" });
          } catch {}
        }
        if (ids.length) await chrome.tabs.remove(ids);
        reply(true, { ok: true, closedCount: ids.length, closedSnapshots });
        return;
      }
      if (op === "restore") {
        const urls = Array.isArray(payload.urls) ? payload.urls.slice(0, 30) : [];
        let restored = 0;
        for (const u of urls) {
          if (typeof u === "string" && /^https?:\/\//i.test(u)) {
            await chrome.tabs.create({ url: u, active: false });
            restored++;
          }
        }
        reply(true, { ok: true, restored });
        return;
      }
      if (op === "activate" && payload.tabId) {
        await chrome.tabs.update(Number(payload.tabId), { active: true });
        reply(true, { ok: true });
        return;
      }
      if (op === "discard") {
        const ids = (Array.isArray(payload.tabIds) ? payload.tabIds : []).map(Number).filter((id) => Number.isFinite(id));
        let discardedCount = 0;
        for (const id of ids) {
          try {
            const t = await chrome.tabs.get(id);
            if (!t || t.active || t.discarded || t.audible || t.pinned) continue;
            await chrome.tabs.discard(id);
            discardedCount++;
          } catch {}
        }
        reply(true, { ok: true, discardedCount });
        return;
      }
      if (op === "set_auto_sleep") {
        const cfg = {
          enabled: Boolean(payload.enabled),
          idleMinutes: Math.min(240, Math.max(5, Number(payload.idleMinutes) || 30)),
          whitelist: Array.isArray(payload.whitelist)
            ? payload.whitelist.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean).slice(0, 50)
            : [],
        };
        await chrome.storage.local.set({ baize_auto_sleep_cfg: cfg });
        if (chrome.alarms) {
          if (cfg.enabled) {
            chrome.alarms.create("baize_auto_sleep_tabs", { periodInMinutes: 5 });
          } else {
            await chrome.alarms.clear("baize_auto_sleep_tabs");
          }
        }
        reply(true, { ok: true, cfg });
        return;
      }
      if (op === "get_auto_sleep") {
        const saved = await chrome.storage.local.get("baize_auto_sleep_cfg");
        const cfg = saved.baize_auto_sleep_cfg || { enabled: false, idleMinutes: 30, whitelist: [] };
        reply(true, cfg);
        return;
      }
      throw new Error("Unsupported TABS_MANAGE op");
    }

    if (action === "HISTORY_SEARCH") {
      const days = Math.min(90, Math.max(1, Number(payload.days) || 14));
      const maxResults = Math.min(500, Math.max(20, Number(payload.maxResults) || 300));
      const startTime = Date.now() - days * 24 * 60 * 60 * 1000;
      const items = await chrome.history.search({
        text: String(payload.text || ""),
        startTime,
        maxResults,
      });
      reply(
        true,
        items
          .filter((it) => it.url && /^https?:\/\//i.test(it.url) && it.title)
          .map((it) => ({
            id: it.id,
            title: it.title || "",
            url: it.url || "",
            lastVisitTime: it.lastVisitTime || 0,
            visitCount: it.visitCount || 1,
          }))
      );
      return;
    }

    if (action === "BOOKMARKS_MANAGE") {
      const op = payload.op || "tree";
      if (op === "tree") {
        const tree = await chrome.bookmarks.getTree();
        reply(true, tree);
        return;
      }
      if (op === "create_folder") {
        const created = await chrome.bookmarks.create({
          parentId: payload.parentId || "1",
          title: String(payload.title || "白泽整理").slice(0, 40),
        });
        reply(true, created);
        return;
      }
      if (op === "move" && payload.id && payload.parentId) {
        const moved = await chrome.bookmarks.move(String(payload.id), { parentId: String(payload.parentId) });
        reply(true, moved);
        return;
      }
      if (op === "remove" && payload.id) {
        await chrome.bookmarks.remove(String(payload.id));
        reply(true, { ok: true });
        return;
      }
      throw new Error("Unsupported BOOKMARKS_MANAGE op");
    }

    if (action === "STEP_RECORDER") {
      const op = payload.op || "stop";
      if (op === "start") {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!tab?.id) throw new Error("未找到当前活跃标签页");
        if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || "")) {
          throw new Error("浏览器内置页面不支持操作录制，请先切换到目标网页");
        }
        const res = await chrome.runtime.sendMessage({ type: "START_STEP_RECORDER", tabId: tab.id });
        if (!res?.ok) throw new Error(res?.error || "启动录制失败");
        reply(true, { ok: true, tabId: tab.id, title: tab.title || "", url: tab.url || "" });
        return;
      }
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
      await chrome.runtime.sendMessage({ type: "STOP_STEP_RECORDER", tabId: activeTab?.id || null });
      reply(true, { ok: true });
      return;
    }

    if (action === "REPLAY_STEP") {
      const op = payload.op || "exec";
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab?.id) throw new Error("未找到当前活跃标签页");

      if (op === "navigate") {
        const targetUrl = String(payload.url || "");
        if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
          reply(true, { ok: true, navigated: false });
          return;
        }
        if (tab.url !== targetUrl) {
          await chrome.tabs.update(tab.id, { url: targetUrl });
          await new Promise((resolve) => {
            const timer = setTimeout(() => {
              chrome.tabs.onUpdated.removeListener(onUpd);
              resolve();
            }, 12000);
            function onUpd(tid, info) {
              if (tid === tab.id && info.status === "complete") {
                clearTimeout(timer);
                chrome.tabs.onUpdated.removeListener(onUpd);
                setTimeout(resolve, 600);
              }
            }
            chrome.tabs.onUpdated.addListener(onUpd);
          });
        }
        reply(true, { ok: true, navigated: true });
        return;
      }

      if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || "")) {
        throw new Error("浏览器内置页面不支持操作回放，请先切换到目标网页");
      }

      if (op === "cleanup") {
        await chrome.scripting
          .executeScript({
            target: { tabId: tab.id },
            func: () => {
              document.getElementById("__baize_replay_ring")?.remove();
              document.getElementById("__baize_replay_pill")?.remove();
              document.querySelectorAll("[data-baize-ai-idx]").forEach((el) => el.removeAttribute("data-baize-ai-idx"));
            },
          })
          .catch(() => {});
        reply(true, { ok: true });
        return;
      }

      if (op === "snapshot_interactive") {
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            document.querySelectorAll("[data-baize-ai-idx]").forEach((el) => el.removeAttribute("data-baize-ai-idx"));
            const isVisible = (el) => {
              if (!el || el.nodeType !== 1) return false;
              const r = el.getBoundingClientRect();
              const cs = getComputedStyle(el);
              return r.width > 8 && r.height > 8 && cs.visibility !== "hidden" && cs.display !== "none";
            };
            const candidates = Array.from(
              document.querySelectorAll(
                "a, button, input, textarea, select, [role='button'], [role='option'], [role='listitem'], [role='tab'], [contenteditable='true']"
              )
            ).filter(isVisible);
            const items = [];
            let idx = 1;
            for (const el of candidates) {
              if (idx > 120) break;
              const tag = (el.tagName || "").toLowerCase();
              const txt = (el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("title") || "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 48);
              const ph = (el.getAttribute("placeholder") || "").slice(0, 32);
              const role = (el.getAttribute("role") || "").slice(0, 20);
              const editable = el.getAttribute("contenteditable") === "true" || tag === "input" || tag === "textarea";
              if (!txt && !ph && !editable) continue;
              el.setAttribute("data-baize-ai-idx", String(idx));
              items.push({ idx, tag, text: txt, role, placeholder: ph, editable });
              idx++;
            }
            return { url: location.href, title: document.title || "", items };
          },
        });
        reply(true, result || { url: tab.url || "", title: tab.title || "", items: [] });
        return;
      }

      if (op === "click_ai_idx") {
        const aiIdx = Number(payload.idx);
        if (!Number.isFinite(aiIdx) || aiIdx <= 0) {
          reply(false, "无效的 AI 目标元素编号");
          return;
        }
        const beforeTabIds = new Set((await chrome.tabs.query({ currentWindow: true })).map((t) => t.id));
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          args: [aiIdx, String(payload.label || "")],
          func: async (idx, label) => {
            const target = document.querySelector(`[data-baize-ai-idx="${idx}"]`);
            if (!target) return { ok: false, reason: "元素已消失" };
            let pill = document.getElementById("__baize_replay_pill");
            if (!pill) {
              pill = document.createElement("div");
              pill.id = "__baize_replay_pill";
              Object.assign(pill.style, {
                position: "fixed",
                top: "12px",
                right: "12px",
                zIndex: "2147483647",
                background: "rgba(124, 58, 237, 0.94)",
                color: "#fff",
                fontSize: "12px",
                fontWeight: "700",
                padding: "6px 12px",
                borderRadius: "999px",
                boxShadow: "0 4px 14px rgba(124,58,237,0.35)",
                pointerEvents: "none",
                fontFamily: "-apple-system, BlinkMacSystemFont, sans-serif",
              });
              document.documentElement.appendChild(pill);
            }
            pill.textContent = `🧠 AI 自愈点击：${label.slice(0, 26)}`;
            target.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
            await new Promise((r) => setTimeout(r, 200));
            const rect = target.getBoundingClientRect();
            document.getElementById("__baize_replay_ring")?.remove();
            const ring = document.createElement("div");
            ring.id = "__baize_replay_ring";
            Object.assign(ring.style, {
              position: "fixed",
              left: `${Math.max(0, rect.left - 4)}px`,
              top: `${Math.max(0, rect.top - 4)}px`,
              width: `${rect.width + 8}px`,
              height: `${rect.height + 8}px`,
              border: "3px solid #7c3aed",
              borderRadius: "8px",
              background: "rgba(124, 58, 237, 0.14)",
              zIndex: "2147483646",
              pointerEvents: "none",
            });
            document.documentElement.appendChild(ring);
            await new Promise((r) => setTimeout(r, 320));
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            const evtInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };
            target.focus?.();
            target.dispatchEvent(new PointerEvent("pointerdown", evtInit));
            target.dispatchEvent(new MouseEvent("mousedown", evtInit));
            target.dispatchEvent(new PointerEvent("pointerup", { ...evtInit, buttons: 0 }));
            target.dispatchEvent(new MouseEvent("mouseup", { ...evtInit, buttons: 0 }));
            target.click?.();
            return { ok: true };
          },
        });
        // 检测点击后是否打开了新标签页并自动激活跟随
        await new Promise((r) => setTimeout(r, 450));
        const afterTabs = await chrome.tabs.query({ currentWindow: true });
        const newTab = afterTabs.find((t) => !beforeTabIds.has(t.id));
        if (newTab?.id) {
          await chrome.tabs.update(newTab.id, { active: true }).catch(() => {});
        }
        reply(true, { ...(result || { ok: false }), newTabId: newTab?.id || null });
        return;
      }

      const step = payload.step || {};
      const stepIndex = Number(payload.stepIndex) || 1;
      const totalSteps = Number(payload.totalSteps) || 1;
      const beforeExecTabs = new Set((await chrome.tabs.query({ currentWindow: true })).map((t) => t.id));

      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        args: [step, stepIndex, totalSteps],
        func: async (st, idx, total) => {
          const isVisible = (el) => {
            if (!el || el.nodeType !== 1) return false;
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
          };

          const locateTarget = () => {
            // 1. 优先精确 CSS 选择器
            if (st.selector) {
              try {
                const cand = document.querySelector(st.selector);
                if (isVisible(cand)) return cand;
              } catch {}
            }
            // 2. 次选：按标签 + 文本内容匹配（兼容 React/Vue 动态 class；动态列表 first 模式跳过旧文本避免点错）
            if (st.text && st.listMode !== "first") {
              const want = String(st.text).trim();
              const sel = st.tag && ["button", "a", "input", "textarea", "select", "li", "label", "span", "div"].includes(st.tag)
                ? st.tag
                : "button, a, [role='button'], input, textarea, select, li, label";
              const nodes = Array.from(document.querySelectorAll(sel)).filter(isVisible);
              const found =
                nodes.find((n) => (n.innerText || n.getAttribute("aria-label") || n.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim() === want) ||
                nodes.find((n) => (n.innerText || n.getAttribute("aria-label") || n.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim().includes(want));
              if (found) return found;
            }
            // 3. 兜底：恢复录制滚动位置后按百分比坐标定位
            if (typeof st.scrollY === "number" && Math.abs(window.scrollY - st.scrollY) > 40) {
              window.scrollTo(st.scrollX || 0, st.scrollY || 0);
            }
            if (typeof st.xPct === "number" && typeof st.yPct === "number") {
              const cx = Math.round((st.xPct / 100) * window.innerWidth);
              const cy = Math.round((st.yPct / 100) * window.innerHeight);
              const atPt = document.elementFromPoint(cx, cy);
              if (atPt) {
                return atPt.closest?.("button, a, [role='button'], input, textarea, select, label") || atPt;
              }
            }
            return null;
          };

          // 最多等待 3 秒，兼容异步弹窗/列表渲染延迟
          let target = locateTarget();
          for (let wait = 0; !target && wait < 12; wait++) {
            await new Promise((r) => setTimeout(r, 250));
            target = locateTarget();
          }

          // 页面顶部显示回放进度浮标
          let pill = document.getElementById("__baize_replay_pill");
          if (!pill) {
            pill = document.createElement("div");
            pill.id = "__baize_replay_pill";
            Object.assign(pill.style, {
              position: "fixed",
              top: "12px",
              right: "12px",
              zIndex: "2147483647",
              background: "rgba(37, 99, 235, 0.94)",
              color: "#fff",
              fontSize: "12px",
              fontWeight: "700",
              padding: "6px 12px",
              borderRadius: "999px",
              boxShadow: "0 4px 14px rgba(37,99,235,0.35)",
              pointerEvents: "none",
              fontFamily: "-apple-system, BlinkMacSystemFont, sans-serif",
            });
            document.documentElement.appendChild(pill);
          }
          pill.textContent = `▶ 白泽回放 ${idx}/${total}：${String(st.caption || st.label || "").slice(0, 26)}`;

          if (!target) {
            return { ok: false, reason: "未在当前页面找到对应元素" };
          }

          target.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
          await new Promise((r) => setTimeout(r, 220));

          const rect = target.getBoundingClientRect();
          document.getElementById("__baize_replay_ring")?.remove();
          const ring = document.createElement("div");
          ring.id = "__baize_replay_ring";
          Object.assign(ring.style, {
            position: "fixed",
            left: `${Math.max(0, rect.left - 4)}px`,
            top: `${Math.max(0, rect.top - 4)}px`,
            width: `${rect.width + 8}px`,
            height: `${rect.height + 8}px`,
            border: "3px solid #2563eb",
            borderRadius: "8px",
            background: "rgba(37, 99, 235, 0.12)",
            boxShadow: "0 0 0 4px rgba(59, 130, 246, 0.28)",
            zIndex: "2147483646",
            pointerEvents: "none",
            transition: "all 0.2s ease",
          });
          document.documentElement.appendChild(ring);
          await new Promise((r) => setTimeout(r, 420));

          if (st.action === "paste_rich" || target.getAttribute?.("contenteditable") === "true") {
            target.focus?.();
            const val = String(st.value ?? "");
            // 先尝试用 ClipboardEvent('paste') 保留富文本结构（兼容公众号/飞书编辑器）
            try {
              const dt = new DataTransfer();
              if (/<[a-z][\s\S]*>/i.test(val)) {
                dt.setData("text/html", val);
                const tmp = document.createElement("div");
                tmp.innerHTML = val;
                dt.setData("text/plain", tmp.innerText || tmp.textContent || "");
              } else {
                dt.setData("text/plain", val);
              }
              const pasteEvt = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
              const notCancelled = target.dispatchEvent(pasteEvt);
              if (notCancelled && (target.innerText || "").trim().length === 0) {
                document.execCommand?.("insertText", false, val);
              }
            } catch {
              document.execCommand?.("insertText", false, val);
            }
            target.dispatchEvent(new Event("input", { bubbles: true }));
          } else if (st.action === "input") {
            if (st.isPassword) {
              return { ok: true, skippedPassword: true };
            }
            target.focus?.();
            const proto = target.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
              setter.call(target, st.value ?? "");
            } else {
              target.value = st.value ?? "";
            }
            target.dispatchEvent(new Event("input", { bubbles: true }));
            target.dispatchEvent(new Event("change", { bubbles: true }));
          } else if (st.action === "keydown") {
            target.focus?.();
            const key = st.key || "Enter";
            target.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            target.dispatchEvent(new KeyboardEvent("keypress", { key, code: key, keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            target.dispatchEvent(new KeyboardEvent("keyup", { key, code: key, keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            if (key === "Enter" && target.form) {
              target.form.requestSubmit ? target.form.requestSubmit() : target.form.submit?.();
            }
          } else {
            // 派发完整真实鼠标事件链（pointerdown -> mousedown -> pointerup -> mouseup -> click），兼容 React/Vue/AntD/飞书等现代组件
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            const evtInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };
            target.focus?.();
            target.dispatchEvent(new PointerEvent("pointerdown", evtInit));
            target.dispatchEvent(new MouseEvent("mousedown", evtInit));
            target.dispatchEvent(new PointerEvent("pointerup", { ...evtInit, buttons: 0 }));
            target.dispatchEvent(new MouseEvent("mouseup", { ...evtInit, buttons: 0 }));
            target.click?.();
          }
          return { ok: true };
        },
      });
      // 若点击操作打开了新标签页（如公众号文章编辑器），自动切过去以便后续步骤继续
      await new Promise((r) => setTimeout(r, 380));
      const afterExecTabs = await chrome.tabs.query({ currentWindow: true });
      const openedTab = afterExecTabs.find((t) => !beforeExecTabs.has(t.id));
      if (openedTab?.id) {
        await chrome.tabs.update(openedTab.id, { active: true }).catch(() => {});
      }
      reply(true, { ...(result || { ok: false }), newTabId: openedTab?.id || null });
      return;
    }

    if (action === "COPY_TEXT") {
      const txt = String(payload.text ?? "");
      try {
        await navigator.clipboard.writeText(txt);
      } catch {
        const ta = document.createElement("textarea");
        ta.value = txt;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      reply(true, true);
      return;
    }

    if (action === "NOTIFY") {
      chrome.notifications.create({
        type: "basic",
        iconUrl: chrome.runtime.getURL("icons/icon128.png"),
        title: payload.title || "白泽",
        message: payload.message || "",
      });
      reply(true, true);
      return;
    }

    reply(false, `Unsupported bridge action: ${action}`);
  } catch (err) {
    reply(false, err.message || err);
  }
});

bootRemoteApp();
