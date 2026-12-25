// Minimal Service Worker for Android Chrome/Edge standalone PWA installation.
// Keeps updates immediate (network-first) and never intercepts /api/* or SSE streams.

const OFFLINE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="theme-color" content="#235a9b">
  <title>pi-shell · 暂时不可达</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: 24px;
      font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: #0d1117;
      color: #e6edf3;
    }
    .card {
      width: min(100%, 360px);
      padding: 28px 24px;
      border-radius: 16px;
      background: #161b22;
      border: 1px solid rgba(255, 255, 255, 0.1);
      text-align: center;
    }
    .mark {
      width: 52px;
      height: 52px;
      margin: 0 auto 16px;
      border-radius: 14px;
      background: #235a9b;
      color: #f2f7ff;
      display: grid;
      place-items: center;
      font-size: 28px;
      font-weight: 700;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 18px;
      font-weight: 600;
    }
    p {
      margin: 0 0 20px;
      font-size: 14px;
      line-height: 1.6;
      color: #9ba7b4;
    }
    button {
      appearance: none;
      border: 0;
      border-radius: 10px;
      padding: 12px 22px;
      font-size: 14px;
      font-weight: 600;
      background: #235a9b;
      color: #f2f7ff;
      cursor: pointer;
    }
    button:active { opacity: 0.85; }
  </style>
</head>
<body>
  <main class="card">
    <div class="mark" aria-hidden="true">π</div>
    <h1>连接暂时中断</h1>
    <p>pi-shell 后台服务暂时不可达，请确认电脑已开机且网络连接正常</p>
    <button type="button" onclick="location.reload()">重新加载</button>
  </main>
</body>
</html>`;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Only handle same-origin requests and never touch /api/* (especially /api/events SSE).
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  event.respondWith(
    fetch(request).catch((err) => {
      if (request.mode === "navigate") {
        return new Response(OFFLINE_HTML, {
          status: 503,
          statusText: "Service Unavailable",
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }
      throw err;
    }),
  );
});
