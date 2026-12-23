const CACHE_NAME = "mold-manager-v15";
const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./styles.css",
  "./db.js",
  "./default-molds.js",
  "./ocr-scanner.js",
  "./app.js",
  "./manifest.json",
  "./icons/icon.svg"
];

// 允許離線快取的外部套件與圖片網域（掃碼套件、Tesseract OCR 模型、Excel 解析套件、Drive 照片）
const RUNTIME_CACHE_HOSTS = [
  "cdn.jsdelivr.net",
  "unpkg.com",
  "drive.google.com",
  "lh3.googleusercontent.com"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // GAS API 請求永遠走網路，不快取
  if (url.hostname.includes("script.google.com") || url.hostname.includes("script.googleusercontent.com")) {
    return;
  }

  // 同源靜態資源：網路優先失敗退回快取（確保發新版可立即更新，離線照常啟動）
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((cached) => cached || caches.match("./index.html")))
    );
    return;
  }

  // 第三方離線套件（html5-qrcode / tesseract / xlsx）與 Drive 照片：快取優先，未命中則抓取並快取
  if (RUNTIME_CACHE_HOSTS.some((h) => url.hostname.includes(h))) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && (res.status === 200 || res.type === "opaque")) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        });
      })
    );
  }
});
