/**
 * 白泽 · Service Worker 离线优先秒开缓存 (Stale-While-Revalidate)
 * 目标：
 *   1. 二次打开侧边栏 0.05s 从本机缓存瞬开，彻底杜绝弱网/跨境抖动导致的 10s 超时白屏；
 *   2. 后台静默回源更新缓存，保持远程热更能力；
 *   3. 严格放行 /api/* 与 version.json，绝不缓存动态接口。
 */

const CACHE_NAME = "baize-app-cache-v1.8.62";
const REVALIDATE_INTERVAL_MS = 5 * 60 * 1000;
const lastRevalidatedAt = new Map();

const CORE_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./icon.png",
  "./src/app.js",
  "./src/vacation-ui.js",
  "./src/haifu-ui.js",
  "./src/kb-clipper.js",
  "./src/table-ui.js",
  "./src/browser-ui.js",
  "./src/recorder-ui.js",
  "./src/services/bridge-client.js",
  "./src/services/beisen.js",
  "./src/services/haifu.js",
  "./src/services/llm.js",
  "./src/services/unlock.js",
  "./src/services/analytics.js",
  "./src/services/table-engine.js",
  "./src/services/tutorial-engine.js",
  "./src/services/recorder-store.js",
  "./src/services/skill-engine.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          CORE_ASSETS.map((asset) =>
            fetch(new Request(asset, { cache: "no-cache" }))
              .then((resp) => (resp && resp.ok ? cache.put(asset, resp) : null))
              .catch(() => {})
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("baize-app-cache-") && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 严格放行所有 API 与 version.json、sw.js，绝不缓存
  if (
    url.pathname.includes("/api/") ||
    url.pathname.endsWith("/version.json") ||
    url.pathname.endsWith("/sw.js") ||
    url.pathname.endsWith("/stats")
  ) {
    return;
  }

  // Stale-While-Revalidate：命中本地缓存立刻 0ms 返回；后台刷新按 5 分钟节流，避免重开时并发回源抢带宽
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const cacheKey = url.pathname;
      const now = Date.now();
      const shouldRevalidate = !cached || now - (lastRevalidatedAt.get(cacheKey) || 0) > REVALIDATE_INTERVAL_MS;

      if (cached && !shouldRevalidate) {
        return cached;
      }

      if (shouldRevalidate) {
        lastRevalidatedAt.set(cacheKey, now);
      }

      const networkPromise = fetch(req)
        .then((resp) => {
          if (resp && resp.ok && resp.type === "basic") {
            cache.put(req, resp.clone()).catch(() => {});
          }
          return resp;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkPromise);
        return cached;
      }
      const netResp = await networkPromise;
      if (netResp) return netResp;
      // 极端离线兜底：返回缓存的入口页
      return (await cache.match("./index.html")) || new Response("Offline", { status: 503 });
    })
  );
});
