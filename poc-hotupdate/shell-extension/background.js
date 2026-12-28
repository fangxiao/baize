const RULE_ID = 2001;

async function syncBeisenCookies() {
  try {
    const cookies = await chrome.cookies.getAll({ domain: "italent.cn" });
    const hasAuth = cookies.some((c) => c.name === "Tita_PC" || c.name === "ssn_Tita_PC");
    if (!hasAuth) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [RULE_ID] });
      return false;
    }
    const cookieStr = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [RULE_ID],
      addRules: [
        {
          id: RULE_ID,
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
            urlFilter: "||cloud.italent.cn/",
            resourceTypes: ["xmlhttprequest"],
          },
        },
      ],
    });
    return true;
  } catch {
    return false;
  }
}

if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(syncBeisenCookies);
chrome.runtime.onStartup.addListener(syncBeisenCookies);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "POC_SYNC_COOKIES") {
    syncBeisenCookies().then((hasAuth) => sendResponse({ ok: true, hasAuth }));
    return true;
  }
});
