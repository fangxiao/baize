/**
 * 永久薄壳 Background Service Worker (兼容 Chrome & Microsoft Edge Manifest V3)
 * 1. 点击扩展图标直接唤起右侧常驻侧边栏
 * 2. 按需为任意指定域名同步浏览器 Cookie 到 declarativeNetRequest 会话规则，绕过严格 SameSite POST 限制
 * 3. 监听北森 Cookie 变化并实时广播给侧边栏前端
 */

const BASE_COOKIE_RULE_ID = 3000;
const domainRuleIds = new Map();

async function ensureDomainCookieRule(cookieDomain, targetUrl) {
  if (!cookieDomain || !chrome.cookies || !chrome.declarativeNetRequest) return false;
  try {
    const cookies = await chrome.cookies.getAll({ domain: cookieDomain });
    if (!cookies || cookies.length === 0) return false;

    const u = new URL(targetUrl);
    const cookieStr = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const originHeader =
      cookieDomain === "italent.cn" ? "https://www.italent.cn" : u.origin;

    let ruleId = domainRuleIds.get(u.hostname);
    if (!ruleId) {
      ruleId = BASE_COOKIE_RULE_ID + domainRuleIds.size + 1;
      domainRuleIds.set(u.hostname, ruleId);
    }

    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [
        {
          id: ruleId,
          priority: 2,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              { header: "Cookie", operation: "set", value: cookieStr },
              { header: "Origin", operation: "set", value: originHeader },
              { header: "Referer", operation: "set", value: `${originHeader}/` },
              { header: "X-Sourced-By", operation: "set", value: "ajax" },
            ],
          },
          condition: {
            urlFilter: `||${u.hostname}/`,
            initiatorDomains: [chrome.runtime.id],
            resourceTypes: ["xmlhttprequest"],
          },
        },
      ],
    });
    return true;
  } catch (err) {
    console.warn("ensureDomainCookieRule warning:", err);
    return false;
  }
}

function initSidePanelBehavior() {
  if (chrome.sidePanel?.setOptions) {
    chrome.sidePanel
      .setOptions({ path: "shell.html", enabled: true })
      .catch(() => {});
  }
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch((err) => console.warn("sidePanel behavior warning:", err));
  }
}

initSidePanelBehavior();
if (chrome.declarativeNetRequest?.getSessionRules) {
  chrome.declarativeNetRequest
    .getSessionRules()
    .then((rules) => {
      const ids = (rules || []).map((r) => r.id).filter((id) => id >= BASE_COOKIE_RULE_ID);
      if (ids.length > 0) {
        return chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
      }
    })
    .catch(() => {});
}
chrome.runtime?.onInstalled?.addListener(() => initSidePanelBehavior());
chrome.runtime?.onStartup?.addListener(() => initSidePanelBehavior());

function openSidePanelOrDrawer(tab) {
  // 必须同步在用户手势内发起 sidePanel.open（Edge 对 tabId 兼容性优于 windowId）
  const tryOpen = () => {
    if (!chrome.sidePanel?.open) return Promise.reject(new Error("no sidePanel"));
    if (tab?.id) {
      return chrome.sidePanel.open({ tabId: tab.id }).catch(() =>
        tab?.windowId ? chrome.sidePanel.open({ windowId: tab.windowId }) : Promise.reject()
      );
    }
    if (tab?.windowId) {
      return chrome.sidePanel.open({ windowId: tab.windowId });
    }
    return Promise.reject(new Error("no tab/window"));
  };

  return tryOpen().catch(() => {
    // 若企业版 Edge 组策略禁用了侧边栏，退化为 420px 窄边独立小窗，而非全屏标签页
    const url = chrome.runtime.getURL("shell.html");
    if (chrome.windows?.create) {
      chrome.windows.create({ url, type: "popup", width: 420, height: 820 }).catch(() => {
        chrome.tabs.create({ url });
      });
    } else {
      chrome.tabs.create({ url });
    }
  });
}

chrome.action.onClicked.addListener((tab) => {
  openSidePanelOrDrawer(tab);
});

if (chrome.cookies?.onChanged) {
  chrome.cookies.onChanged.addListener((changeInfo) => {
    const dom = changeInfo.cookie?.domain || "";
    if (dom.includes("italent.cn")) {
      if (changeInfo.cookie.name === "Tita_PC" || changeInfo.cookie.name === "ssn_Tita_PC") {
        chrome.runtime
          .sendMessage({
            type: "BEISEN_AUTH_CHANGED",
            removed: changeInfo.removed,
          })
          .catch(() => {});
      }
    }
  });
}

let recorderTabId = null;

function injectStepRecorderIntoTab(tabId) {
  return chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      // 若之前注册过旧监听（含扩展重载后的失效上下文），先彻底卸载再重新绑定
      if (typeof window.__baizeRecorderCleanup === "function") {
        try {
          window.__baizeRecorderCleanup();
        } catch {}
      }

      // 页面右上角极简录制提示浮标
      const showBadge = () => {
        if (document.getElementById("__baize_rec_badge")) return;
        const b = document.createElement("div");
        b.id = "__baize_rec_badge";
        b.textContent = "🔴 白泽录制中";
        Object.assign(b.style, {
          position: "fixed",
          top: "12px",
          right: "12px",
          zIndex: "2147483647",
          background: "rgba(220, 38, 38, 0.92)",
          color: "#fff",
          fontSize: "12px",
          fontWeight: "700",
          padding: "5px 10px",
          borderRadius: "999px",
          boxShadow: "0 4px 12px rgba(0,0,0,0.2)",
          pointerEvents: "none",
          fontFamily: "-apple-system, BlinkMacSystemFont, sans-serif",
        });
        document.documentElement.appendChild(b);
      };

      window.__baizeRecorderActive = true;
      showBadge();

      const buildSelector = (el) => {
        if (!el || el.nodeType !== 1) return "";
        const cssEsc = (s) => String(s || "").replace(/([!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, "\\$1");
        if (el.id && !/^\d/.test(el.id) && el.id.length < 60) {
          return `#${cssEsc(el.id)}`;
        }
        for (const attr of ["data-testid", "name", "aria-label", "placeholder"]) {
          const v = el.getAttribute?.(attr);
          if (v && v.length < 60) {
            const sel = `${el.tagName.toLowerCase()}[${attr}="${v.replace(/"/g, '\\"')}"]`;
            try {
              if (document.querySelectorAll(sel).length === 1) return sel;
            } catch {}
          }
        }
        const parts = [];
        let cur = el;
        let depth = 0;
        while (cur && cur.nodeType === 1 && depth < 5) {
          const tag = cur.tagName.toLowerCase();
          if (cur.id && !/^\d/.test(cur.id) && cur.id.length < 60) {
            parts.unshift(`#${cssEsc(cur.id)}`);
            break;
          }
          let idx = 1;
          let sib = cur.previousElementSibling;
          while (sib) {
            if (sib.tagName === cur.tagName) idx++;
            sib = sib.previousElementSibling;
          }
          parts.unshift(`${tag}:nth-of-type(${idx})`);
          cur = cur.parentElement;
          depth++;
        }
        return parts.join(" > ");
      };

      const describeTarget = (el) => {
        if (!el) return "页面元素";
        const tag = (el.tagName || "").toLowerCase();
        const aria = el.getAttribute?.("aria-label") || el.getAttribute?.("title") || el.getAttribute?.("placeholder") || "";
        const txt = (el.innerText || el.value || aria || "").replace(/\s+/g, " ").trim().slice(0, 32);
        if (tag === "input" && (el.type || "").toLowerCase() === "password") return "密码输入框";
        if (tag === "input" || tag === "textarea") return txt ? `输入框「${txt}」` : "输入框";
        if (tag === "button" || el.getAttribute?.("role") === "button") return txt ? `按钮「${txt}」` : "按钮";
        if (tag === "a") return txt ? `链接「${txt}」` : "链接";
        return txt ? `「${txt}」` : `${tag || "区域"}`;
      };

      let lastSentAt = 0;
      const lastInputValMap = new WeakMap();

      const emitInputIfChanged = (el) => {
        if (!el || !["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) return false;
        const isPwd = (el.type || "").toLowerCase() === "password";
        const rawVal = String(el.value || "");
        const displayVal = isPwd ? "******" : rawVal.trim().slice(0, 80);
        if (!displayVal) return false;
        if (lastInputValMap.get(el) === rawVal) return false;
        lastInputValMap.set(el, rawVal);

        const rect = el.getBoundingClientRect();
        const vw = Math.max(1, window.innerWidth);
        const vh = Math.max(1, window.innerHeight);
        const xPct = Number((((rect.left + rect.width / 2) / vw) * 100).toFixed(2));
        const yPct = Number((((rect.top + rect.height / 2) / vh) * 100).toFixed(2));
        try {
          chrome.runtime.sendMessage({
            type: "RECORDER_STEP_CAPTURED",
            step: {
              action: "input",
              label: `在 ${describeTarget(el)} 中输入「${displayVal.slice(0, 40)}」`,
              selector: buildSelector(el),
              tag: (el.tagName || "").toLowerCase(),
              text: (el.getAttribute?.("placeholder") || el.getAttribute?.("aria-label") || "").slice(0, 40),
              value: isPwd ? "" : rawVal,
              isPassword: isPwd,
              xPct,
              yPct,
              scrollX: Math.round(window.scrollX || 0),
              scrollY: Math.round(window.scrollY || 0),
              pageTitle: document.title || "",
              pageUrl: location.href,
              ts: Date.now(),
            },
          });
          return true;
        } catch {
          return false;
        }
      };

      const onPointerDown = (e) => {
        if (!window.__baizeRecorderActive) return;
        if (typeof e.button === "number" && e.button !== 0) return;
        const now = Date.now();
        if (now - lastSentAt < 300) return;
        lastSentAt = now;

        // 关键修复：若刚在输入框打完字、准备点提交/搜索按钮，先立刻提交输入框的值，保证回放顺序严格为「先输入再点击」！
        const activeEl = document.activeElement;
        if (activeEl && activeEl !== e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(activeEl.tagName)) {
          emitInputIfChanged(activeEl);
        }

        const target = e.target?.closest?.("button, a, [role='button'], input, textarea, select, label") || e.target;
        const vw = Math.max(1, window.innerWidth);
        const vh = Math.max(1, window.innerHeight);
        const xPct = Number(((e.clientX / vw) * 100).toFixed(2));
        const yPct = Number(((e.clientY / vh) * 100).toFixed(2));
        const txt = (target?.innerText || target?.getAttribute?.("aria-label") || target?.getAttribute?.("title") || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 40);
        try {
          chrome.runtime.sendMessage({
            type: "RECORDER_STEP_CAPTURED",
            step: {
              action: "click",
              label: `点击 ${describeTarget(target)}`,
              selector: buildSelector(target),
              tag: (target?.tagName || "").toLowerCase(),
              text: txt,
              xPct,
              yPct,
              scrollX: Math.round(window.scrollX || 0),
              scrollY: Math.round(window.scrollY || 0),
              pageTitle: document.title || "",
              pageUrl: location.href,
              ts: now,
            },
          });
        } catch {}
      };

      const onChange = (e) => {
        if (!window.__baizeRecorderActive) return;
        emitInputIfChanged(e.target);
      };

      const onKeyDown = (e) => {
        if (!window.__baizeRecorderActive) return;
        if (e.key === "Enter" && e.target && ["INPUT", "TEXTAREA"].includes(e.target.tagName)) {
          emitInputIfChanged(e.target);
          try {
            chrome.runtime.sendMessage({
              type: "RECORDER_STEP_CAPTURED",
              step: {
                action: "keydown",
                key: "Enter",
                label: `在 ${describeTarget(e.target)} 按回车键`,
                selector: buildSelector(e.target),
                tag: (e.target.tagName || "").toLowerCase(),
                xPct: 50,
                yPct: 50,
                pageTitle: document.title || "",
                pageUrl: location.href,
                ts: Date.now(),
              },
            });
          } catch {}
        }
      };

      document.addEventListener("pointerdown", onPointerDown, true);
      document.addEventListener("change", onChange, true);
      document.addEventListener("keydown", onKeyDown, true);
      window.__baizeRecorderCleanup = () => {
        window.__baizeRecorderActive = false;
        document.removeEventListener("pointerdown", onPointerDown, true);
        document.removeEventListener("change", onChange, true);
        document.removeEventListener("keydown", onKeyDown, true);
        document.getElementById("__baize_rec_badge")?.remove();
      };
      return true;
    },
  });
}

function stopStepRecorderInTab(tabId) {
  if (!tabId) return Promise.resolve();
  return chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        if (typeof window.__baizeRecorderCleanup === "function") {
          try {
            window.__baizeRecorderCleanup();
          } catch {}
        }
        window.__baizeRecorderActive = false;
        document.getElementById("__baize_rec_badge")?.remove();
      },
    })
    .catch(() => {});
}

async function getRecorderSessionState() {
  try {
    const saved = await chrome.storage.local.get(["baize_recorder_tab_id", "baize_recorder_window_id", "baize_recorder_tabs"]);
    return {
      tabId: recorderTabId || saved.baize_recorder_tab_id || null,
      windowId: saved.baize_recorder_window_id || null,
      injectedTabs: Array.isArray(saved.baize_recorder_tabs) ? saved.baize_recorder_tabs : [],
    };
  } catch {
    return { tabId: recorderTabId || null, windowId: null, injectedTabs: [] };
  }
}

async function trackInjectedTab(tabId, windowId) {
  const st = await getRecorderSessionState();
  const set = new Set(st.injectedTabs);
  if (tabId) set.add(Number(tabId));
  recorderTabId = Number(tabId);
  await chrome.storage.local
    .set({
      baize_recorder_tab_id: Number(tabId),
      baize_recorder_window_id: windowId || st.windowId || null,
      baize_recorder_tabs: Array.from(set),
    })
    .catch(() => {});
}

// 支持同一窗口内页面跳转或打开新标签页（target="_blank"）时自动接续录制！
if (chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (changeInfo.status !== "complete") return;
    if (!/^https?:\/\//i.test(tab?.url || "")) return;
    const st = await getRecorderSessionState();
    if (!st.tabId) return;
    if (tabId === Number(st.tabId) || (st.windowId && tab?.windowId === st.windowId && tab?.active)) {
      await trackInjectedTab(tabId, tab.windowId);
      injectStepRecorderIntoTab(tabId).catch(() => {});
    }
  });
}

if (chrome.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(async (activeInfo) => {
    const st = await getRecorderSessionState();
    if (!st.tabId) return;
    if (st.windowId && activeInfo.windowId !== st.windowId) return;
    try {
      const tab = await chrome.tabs.get(activeInfo.tabId);
      if (!/^https?:\/\//i.test(tab?.url || "")) return;
      if (st.tabId && Number(st.tabId) !== activeInfo.tabId) {
        stopStepRecorderInTab(Number(st.tabId)).catch(() => {});
      }
      await trackInjectedTab(activeInfo.tabId, activeInfo.windowId);
      injectStepRecorderIntoTab(activeInfo.tabId).catch(() => {});
    } catch {}
  });
}

async function stopAllRecorders() {
  const st = await getRecorderSessionState();
  const ids = new Set(st.injectedTabs.map(Number).filter(Boolean));
  if (st.tabId) ids.add(Number(st.tabId));
  recorderTabId = null;
  try {
    await chrome.storage.local.remove(["baize_recorder_tab_id", "baize_recorder_window_id", "baize_recorder_tabs"]);
  } catch {}
  try {
    const activeTabs = await chrome.tabs.query({ active: true });
    for (const t of activeTabs) {
      if (t?.id) ids.add(t.id);
    }
  } catch {}
  await Promise.all(Array.from(ids).map((id) => stopStepRecorderInTab(id)));
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "ENSURE_DOMAIN_COOKIES") {
    ensureDomainCookieRule(msg.cookieDomain, msg.url).then((ok) => sendResponse({ ok }));
    return true;
  }
  if (msg?.type === "START_STEP_RECORDER") {
    (async () => {
      try {
        const tabId = Number(msg.tabId);
        await stopAllRecorders();
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        await trackInjectedTab(tabId, tab?.windowId || null);
        await injectStepRecorderIntoTab(tabId);
        sendResponse({ ok: true, tabId });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }
  if (msg?.type === "STOP_STEP_RECORDER") {
    stopAllRecorders().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === "RECORDER_STEP_CAPTURED" && sender?.tab?.id) {
    (async () => {
      const st = await getRecorderSessionState();
      if (!st.tabId || sender.tab.id !== Number(st.tabId)) {
        stopStepRecorderInTab(sender.tab.id).catch(() => {});
        return;
      }
      let screenshot = "";
      try {
        screenshot = await chrome.tabs.captureVisibleTab(sender.tab.windowId, {
          format: "jpeg",
          quality: 80,
        });
      } catch {}
      chrome.runtime
        .sendMessage({
          type: "SHELL_RECORDER_STEP",
          step: { ...(msg.step || {}), screenshot },
        })
        .catch(() => {});
    })();
    return false;
  }
});

// 注册网页划词右键菜单（点击后自动呼出白泽侧边栏并推送选中内容给远程页面）
if (chrome.runtime?.onInstalled && chrome.contextMenus) {
  chrome.runtime.onInstalled.addListener(() => {
    try {
      chrome.contextMenus.removeAll(() => {
        chrome.contextMenus.create({
          id: "baize_ask_selection",
          title: "✨ 问白泽：解释 / 总结选中内容",
          contexts: ["selection"],
        });
      });
    } catch {}
  });
}

if (chrome.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== "baize_ask_selection") return;
    const payload = {
      menuId: info.menuItemId,
      text: String(info.selectionText || "").trim().slice(0, 3000),
      pageUrl: tab?.url || "",
      pageTitle: tab?.title || "",
      ts: Date.now(),
    };
    if (!payload.text) return;
    // 必须在 await 之前同步呼出侧边栏，避免 Edge/Chrome 丢失用户手势
    openSidePanelOrDrawer(tab);
    chrome.storage.local
      .set({ shell_pending_context_action: payload })
      .catch(() => {})
      .finally(() => {
        chrome.runtime.sendMessage({ type: "SHELL_CONTEXT_ACTION", payload }).catch(() => {});
      });
  });
}

async function runAutoSleepTabsSweep() {
  try {
    const saved = await chrome.storage.local.get("baize_auto_sleep_cfg");
    const cfg = saved.baize_auto_sleep_cfg;
    if (!cfg?.enabled) return;
    const idleMs = Math.max(5, Number(cfg.idleMinutes) || 30) * 60 * 1000;
    const whitelist = Array.isArray(cfg.whitelist) ? cfg.whitelist : [];
    const now = Date.now();
    const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
    for (const t of tabs) {
      if (!t?.id || t.active || t.discarded || t.audible || t.pinned) continue;
      if (!t.lastAccessed || now - t.lastAccessed < idleMs) continue;
      let host = "";
      try {
        host = new URL(t.url).hostname.toLowerCase();
      } catch {}
      if (host && whitelist.some((w) => host === w || host.endsWith("." + w))) continue;
      await chrome.tabs.discard(t.id).catch(() => {});
    }
  } catch {}
}

const HAIFU_KEEPALIVE_ALARM = "baize_haifu_keepalive";
let lastHaifuSsoReloadAt = 0;

function ensureHaifuKeepaliveAlarm() {
  if (chrome.alarms?.create) {
    chrome.alarms.create(HAIFU_KEEPALIVE_ALARM, { periodInMinutes: 15 });
  }
}

async function runHaifuKeepalive() {
  try {
    const tabs = await chrome.tabs.query({});
    const targetTab = tabs.find(
      (t) => t?.id && !t.discarded && String(t.url || "").startsWith("https://hf.haierxj.com/")
    );
    if (!targetTab) return;

    const execRes = await chrome.scripting.executeScript({
      target: { tabId: targetTab.id },
      world: "MAIN",
      func: async () => {
        try {
          const resp = await fetch("/api/be-seed-ilink-srv/api/sysUser/currentUserInfo", {
            method: "GET",
            credentials: "include",
            headers: { Accept: "application/json, text/plain, */*" },
          });
          const text = await resp.text();
          const needRelogin =
            resp.status === 401 ||
            resp.status === 403 ||
            String(resp.url || "").includes("login") ||
            String(resp.url || "").includes("sso") ||
            text.trim().startsWith("<");
          return { status: resp.status, needRelogin };
        } catch {
          return { status: 0, needRelogin: false };
        }
      },
    });
    const res = execRes?.[0]?.result;
    // 若检测到 SESSION/iam-Token 过期，30 分钟冷却期内最多后台刷新一次海付标签页尝试触发企业 SSO 无感续期
    if (res?.needRelogin && Date.now() - lastHaifuSsoReloadAt > 30 * 60 * 1000) {
      lastHaifuSsoReloadAt = Date.now();
      await chrome.tabs.reload(targetTab.id).catch(() => {});
    }
  } catch {}
}

ensureHaifuKeepaliveAlarm();

chrome.runtime?.onStartup?.addListener(async () => {
  ensureHaifuKeepaliveAlarm();
  try {
    const saved = await chrome.storage.local.get("baize_auto_sleep_cfg");
    if (saved.baize_auto_sleep_cfg?.enabled && chrome.alarms) {
      chrome.alarms.create("baize_auto_sleep_tabs", { periodInMinutes: 5 });
    }
  } catch {}
});

// 后台定时任务唤醒（支持侧边栏关闭时仍能触发系统桌面提醒、自动休眠与海付保活守护）
if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name === "baize_auto_sleep_tabs") {
      await runAutoSleepTabsSweep();
      return;
    }
    if (alarm.name === HAIFU_KEEPALIVE_ALARM) {
      await runHaifuKeepalive();
      return;
    }
    try {
      const metaKey = `shell_alarm_meta_${alarm.name}`;
      const saved = await chrome.storage.local.get(metaKey);
      const meta = saved[metaKey] || {};
      if (meta.notifyTitle || meta.notifyMessage) {
        chrome.notifications.create({
          type: "basic",
          iconUrl: chrome.runtime.getURL("icons/icon128.png"),
          title: meta.notifyTitle || "白泽提醒",
          message: meta.notifyMessage || "",
        });
      }
      chrome.runtime
        .sendMessage({
          type: "SHELL_ALARM_FIRED",
          name: alarm.name,
          meta,
        })
        .catch(() => {});
    } catch {}
  });
}
