const CACHE_NAME = "mold-manager-v22";
// 獨立持久化照片快取：未來升級系統版本（CACHE_NAME）時絕不清空已預載的木模照片
const PHOTO_CACHE_NAME = "mold-manager-photos-v1";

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

// 第三方離線套件（掃碼套件、Tesseract OCR 模型、Excel 解析套件）
const VENDOR_CACHE_HOSTS = [
  "cdn.jsdelivr.net",
  "unpkg.com"
];

// Google Drive 木模照片網域（存入持久照片快取）
const PHOTO_CACHE_HOSTS = [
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
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== PHOTO_CACHE_NAME)
          .map((k) => caches.delete(k))
      )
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

  // Google Drive 木模照片：優先讀取持久照片快取，未命中才抓網路並寫入持久快取
  if (PHOTO_CACHE_HOSTS.some((h) => url.hostname.includes(h))) {
    event.respondWith(
      caches.open(PHOTO_CACHE_NAME).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res && (res.status === 200 || res.type === "opaque")) {
              cache.put(req, res.clone());
            }
            return res;
          });
        })
      )
    );
    return;
  }

  // 第三方離線套件（html5-qrcode / tesseract / xlsx）：快取優先
  if (VENDOR_CACHE_HOSTS.some((h) => url.hostname.includes(h))) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res && (res.status === 200 || res.type === "opaque")) {
              cache.put(req, res.clone());
            }
            return res;
          });
        })
      )
    );
  }
});
