/**
 * Background Service Worker (兼容 Chrome & Microsoft Edge Manifest V3)
 * 1. 配置点击工具栏图标直接呼出右侧常驻侧边栏
 * 2. 实时同步北森登录 Cookie 到动态请求规则，兼容 Chrome/Edge 严格的 SameSite=Lax POST 限制
 */

const BEISEN_COOKIE_RULE_ID = 1001;

async function syncBeisenCookieHeaderRule() {
  if (!chrome.cookies || !chrome.declarativeNetRequest) return;
  try {
    const cookies = await chrome.cookies.getAll({ domain: "italent.cn" });
    const hasAuth = cookies.some((c) => c.name === "Tita_PC" || c.name === "ssn_Tita_PC");
    if (!hasAuth) {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [BEISEN_COOKIE_RULE_ID],
      });
      return;
    }
    const cookieStr = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [BEISEN_COOKIE_RULE_ID],
      addRules: [
        {
          id: BEISEN_COOKIE_RULE_ID,
          priority: 2,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              { header: "Cookie", operation: "set", value: cookieStr },
              { header: "Origin", operation: "set", value: "https://www.italent.cn" },
              { header: "Referer", operation: "set", value: "https://www.italent.cn/" },
              { header: "X-Sourced-By", operation: "set", value: "ajax" },
            ],
          },
          condition: {
            urlFilter: "||cloud.italent.cn/api/v2/UI/",
            resourceTypes: ["xmlhttprequest"],
          },
        },
      ],
    });
  } catch (err) {
    console.warn("syncBeisenCookieHeaderRule warning:", err);
  }
}

if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.warn("sidePanel behavior warning:", err));
}

chrome.action.onClicked.addListener(async (tab) => {
  if (chrome.sidePanel && chrome.sidePanel.open && tab?.windowId) {
    try {
      await chrome.sidePanel.open({ windowId: tab.windowId });
      return;
    } catch {}
  }
  chrome.tabs.create({ url: chrome.runtime.getURL("sidepanel.html") });
});

chrome.runtime.onInstalled.addListener(() => {
  syncBeisenCookieHeaderRule();
});

chrome.runtime.onStartup.addListener(() => {
  syncBeisenCookieHeaderRule();
});

if (chrome.cookies && chrome.cookies.onChanged) {
  chrome.cookies.onChanged.addListener((changeInfo) => {
    const dom = changeInfo.cookie?.domain || "";
    if (dom.includes("italent.cn")) {
      syncBeisenCookieHeaderRule();
      if (changeInfo.cookie.name === "Tita_PC" || changeInfo.cookie.name === "ssn_Tita_PC") {
        chrome.runtime.sendMessage({
          type: "BEISEN_AUTH_CHANGED",
          removed: changeInfo.removed,
        }).catch(() => {});
      }
    }
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "ENSURE_BEISEN_COOKIES") {
    syncBeisenCookieHeaderRule().then(() => sendResponse({ ok: true }));
    return true;
  }
});
