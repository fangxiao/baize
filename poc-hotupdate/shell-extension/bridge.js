/**
 * 薄壳桥接层（总共不到 70 行，安装一次后几乎终身无需修改）
 * 仅向受信任的远程站点提供两个能力：
 *   1. 代理请求（利用扩展权限绕过北森与内网系统的浏览器 CORS 限制）
 *   2. 读写浏览器本地持久化 chrome.storage.local（如保存用户的 AI Key）
 */

const ALLOWED_ORIGINS = new Set(["http://127.0.0.1:8788"]);
const frame = document.getElementById("remoteFrame");

window.addEventListener("message", async (event) => {
  if (!ALLOWED_ORIGINS.has(event.origin)) return;
  const { reqId, action, payload } = event.data || {};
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
      reply(true, { shellVersion: mf.version, shellName: mf.name });
      return;
    }

    if (action === "BEISEN_FETCH") {
      await chrome.runtime.sendMessage({ type: "POC_SYNC_COOKIES" });
      const { url, method = "GET", body = null } = payload;
      const resp = await fetch(url, {
        method,
        credentials: "include",
        headers: {
          Accept: "application/json, text/plain, */*",
          "Content-Type": "application/json; charset=utf-8",
          "X-Sourced-By": "ajax",
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (resp.status === 401 || resp.status === 403 || resp.url.includes("login.italent.cn")) {
        throw new Error("未检测到当前浏览器的北森登录态，请先在该浏览器登录 www.italent.cn");
      }
      const json = await resp.json();
      reply(true, json);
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

    reply(false, `Unknown action: ${action}`);
  } catch (err) {
    reply(false, err.message || err);
  }
});
