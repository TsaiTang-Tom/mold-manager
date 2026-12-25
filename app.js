/**
 * 廠內木模定位與管理系統 — 前端主控制器 (app.js)
 * 整合：
 * - 模組 0：Passcode 驗證與雲端/本機雙模式設定
 * - 模組 1：離線歸位登記（QR 連掃 + 手動輸入 + 區域/柱號組合如 C1-6 + Canvas 1024px 壓縮 + IndexedDB 佇列與連網同步）
 * - 模組 2：離線木模查詢（客戶/狀態篩選、即時關鍵字搜尋、全螢幕雙指縮放看圖）
 * - 模組 3：待找木模清單（完整保留既有派工單紅框點陣 OCR 主題程式 + 增量清冊 + 離線照片快取）
 */
(function () {
  "use strict";

  const STORAGE_KEYS = {
    GAS_URL: "mm_gas_url",
    PASSCODE: "mm_passcode",
    OPERATOR: "mm_operator",
    MODE: "mm_mode", // "cloud" | "local"
    ROLE: "mm_role", // "viewer" | "photo_editor" | "admin"
    AUTH_OK: "mm_auth_ok",
    CLIENT_ID: "mm_client_id",
    AUTH_FAILS: "mm_auth_fails",
    AUTH_LOCK_UNTIL: "mm_auth_lock_until"
  };

  const DEFAULT_GAS_URL = "https://script.google.com/macros/s/AKfycbxUw7wKemHyVErUFhqfINGcS-LLDHFT5PPoqClnwxv65zHaLj1fHBby23vyDsr__tWa/exec";
  const LOCAL_PHOTO_PASSCODE = "5678";
  const LOCAL_ADMIN_PASSCODE = "8888";
  const MAX_LOGIN_ATTEMPTS = 5;
  const LOCKOUT_MINUTES = 30;
  const LOCKOUT_MS = LOCKOUT_MINUTES * 60 * 1000;
  const PHOTO_CACHE_NAME = "mold-manager-photos-v1";
  const PAGE_SIZE = 50;
  const PILLAR_OPTIONS = ["12", "23", "34", "45", "56", "67", "78", "89", "910", "1011", "1112", "1213", "1314", "1415", "1516"];

  const state = {
    role: "viewer",
    molds: [],
    masterIndex: [],
    zones: [...(window.DEFAULT_ZONES || ["A1", "A2", "B1", "B2", "C1", "C2", "D1", "D2", "E1", "E2", "散客共用區", "緩衝／封存區"])],
    zoneMapDataUrl: "",
    pendingCheckIns: [],
    pendingMoldPhotos: [],
    todos: [],
    allowUnverifiedTodoActions: false,
    currentOcrMatches: [],
    searchVisibleCount: PAGE_SIZE,
    viewerMasterVisibleCount: 80,
    editingMoldKey: "",
    activePhotoUploadTarget: null, // { moldId, partType: "upper"|"lower" }
    // 歸位登記暫存表單狀態
    scannedMolds: [],
    activeCheckinPhotoIdx: -1,
    isSyncing: false,
    // 相機與 QR 狀態
    ocrCameraStream: null,
    capturedCropCanvas: null,
    qrScanner: null,
    qrLastScanned: {}
  };

  // ====== 工具函式 ======
  function escapeHtml(str) {
    return String(str == null ? "" : str).replace(/[&<>"']/g, (s) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
    }[s]));
  }

  function formatTimestamp(d) {
    const dt = d || new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  }

  function getTodayDateStr() {
    const dt = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  }

  function getShortTimeStr() {
    const dt = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(dt.getMonth() + 1)}/${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  }

  function statusBadgeClass(status) {
    switch (status) {
      case "在庫": return "badge-stock";
      case "借放／緩衝區": return "badge-buffer";
      case "造型線生產中": return "badge-prod";
      case "修模中": return "badge-repair";
      case "外包中": return "badge-out";
      case "已退還客戶": return "badge-returned";
      default: return "badge-stock";
    }
  }

  function getConfig() {
    const savedRole = localStorage.getItem(STORAGE_KEYS.ROLE);
    const validRole = (savedRole === "admin" || savedRole === "photo_editor") ? savedRole : "viewer";
    const savedGasUrl = (localStorage.getItem(STORAGE_KEYS.GAS_URL) || "").trim();
    return {
      gasUrl: savedGasUrl || DEFAULT_GAS_URL,
      passcode: (localStorage.getItem(STORAGE_KEYS.PASSCODE) || "").trim(),
      operator: (localStorage.getItem(STORAGE_KEYS.OPERATOR) || "").trim(),
      mode: localStorage.getItem(STORAGE_KEYS.MODE) || "",
      role: validRole,
      authOk: localStorage.getItem(STORAGE_KEYS.AUTH_OK) === "1"
    };
  }

  function isAdmin() {
    return state.role === "admin";
  }

  function canEditMoldPhotos() {
    return state.role === "admin" || state.role === "photo_editor";
  }

  function requireAdmin() {
    if (isAdmin()) return true;
    alert("權限不足：目前非管理者介面，僅管理者可編輯木模清冊。");
    return false;
  }

  function requirePhotoEditor() {
    if (canEditMoldPhotos()) return true;
    alert("權限不足：請先輸入圖檔維護密碼（或管理者密碼）後再上傳上下模照片。");
    return false;
  }

  function applyRoleUI() {
    document.body.classList.remove("role-viewer", "role-photo_editor", "role-admin");
    document.body.classList.add("role-" + state.role);
    updateTopModeAndBadges();
    if (document.getElementById("todoList")) {
      renderTodos();
    }
  }

  function isCloudReady() {
    const cfg = getConfig();
    return cfg.mode === "cloud" && !!cfg.gasUrl && cfg.authOk;
  }

  // ====== 初始化與 PWA Service Worker ======
  window.addEventListener("DOMContentLoaded", async () => {
    registerServiceWorker();
    bindGlobalEvents();
    updateNetworkPill();

    const initCfg = getConfig();
    state.role = initCfg.role;
    applyRoleUI();

    await initLocalDatabase();
    renderAll();

    // 首次未設定時開啟 Passcode／模式選擇視窗
    const cfg = getConfig();
    if (!cfg.authOk && cfg.mode !== "local") {
      openSettingsModal(true);
    } else if (isCloudReady() && navigator.onLine) {
      // 連網且已設定雲端時，背景自動同步待上傳佇列（含歸位與上下模照片）、更新雲端清冊與私密廠房配置圖
      syncAllPending(true).then(() => syncMoldsFromCloud(true));
      if (!state.zoneMapDataUrl) syncZoneMapFromCloud();
    }
  });

  function registerServiceWorker() {
    if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  }

  function bindGlobalEvents() {
    window.addEventListener("online", () => {
      updateNetworkPill();
      if (isCloudReady() && getTotalPendingCount() > 0) {
        syncAllPending(true);
      }
    });
    window.addEventListener("offline", updateNetworkPill);

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        if (state.ocrCameraStream) closeOcrCamera();
        if (state.qrScanner) closeQrScanner();
      }
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (state.ocrCameraStream) closeOcrCamera();
        if (state.qrScanner) closeQrScanner();
        closeEditMoldModal();
        closeLightbox();
      }
    });

    // 歸位登記：拍照壓縮
    document.getElementById("checkinPhotoInput").addEventListener("change", handleCheckinPhotoSelected);

    // 歸位手動輸入：即時模糊比對候選選單（點選即加入）
    setupManualSuggest("checkinManualInput", "checkinSuggestList", (code) => {
      const added = addScannedMoldId(code);
      if (!added) {
        showBar("checkinStatusBar", `「${code}」已在本次歸位清單中。`, true);
      } else {
        hideBar("checkinStatusBar");
      }
    }, addManualCheckinMold);

    // 待找清單手動輸入：即時模糊比對候選選單（點選即加入）
    setupManualSuggest("manualCodeInput", "todoSuggestList", (code) => {
      addTodoItem(code);
    }, manualTodoLookup);

    // ERP Excel / CSV 增量匯入
    document.getElementById("masterFileInput").addEventListener("change", handleMasterFileImport);

    // 觀看清冊區即時篩選
    let viewerFilterTimer = null;
    document.getElementById("viewerMasterFilter").addEventListener("input", () => {
      clearTimeout(viewerFilterTimer);
      viewerFilterTimer = setTimeout(() => {
        state.viewerMasterVisibleCount = 80;
        renderViewerMasterList();
      }, 100);
    });

    // 木模資料分頁：搜尋、客戶／區域篩選與獨立上下模照片上傳
    let searchTimer = null;
    document.getElementById("searchKeyword").addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.searchVisibleCount = PAGE_SIZE;
        renderMoldCatalog();
      }, 120);
    });
    document.getElementById("filterClient").addEventListener("change", () => {
      state.searchVisibleCount = PAGE_SIZE;
      renderMoldCatalog();
    });
    document.getElementById("filterZone").addEventListener("change", () => {
      state.searchVisibleCount = PAGE_SIZE;
      renderMoldCatalog();
    });
    document.getElementById("moldPartPhotoInput").addEventListener("change", handleMoldPartPhotoSelected);

    // 照片全螢幕雙指縮放手勢
    setupLightboxGestures();
  }

  async function initLocalDatabase() {
    let molds = await MoldDB.getAllMolds();
    if (!molds || molds.length === 0) {
      const defaults = window.getDefaultMolds ? window.getDefaultMolds() : [];
      if (defaults.length > 0) {
        await MoldDB.replaceAllMolds(defaults);
        await MoldDB.setMeta("master_load_date", window.DEFAULT_MASTER_DATE || "2026-12-21");
        molds = await MoldDB.getAllMolds();
      }
    }
    state.molds = molds;
    state.masterIndex = MoldOCR.buildMasterIndex(state.molds);

    const savedZones = await MoldDB.getMeta("zones_list", null);
    if (Array.isArray(savedZones) && savedZones.length > 0) {
      state.zones = savedZones;
    }

    const loadDate = await MoldDB.getMeta("master_load_date", window.DEFAULT_MASTER_DATE || "2026-12-21");
    document.getElementById("masterDate").textContent = loadDate;

    const lastSync = await MoldDB.getMeta("last_cloud_sync", "");
    const lastSyncEl = document.getElementById("lastSyncLabel");
    if (lastSync && lastSyncEl) {
      lastSyncEl.textContent = "雲端同步：" + lastSync.slice(5, 16);
    }

    state.pendingCheckIns = await MoldDB.getAllPendingCheckIns();
    state.pendingMoldPhotos = await MoldDB.getAllPendingMoldPhotos();
    state.todos = await MoldDB.getAllTodos();
    // 僅在已通過密碼驗證（雲端登入）時才顯示手機快取的機密廠房配置圖
    state.zoneMapDataUrl = isCloudReady() ? (await MoldDB.getMeta("zone_map_data_url", "")) : "";

    // 載入全廠待找清單未驗證操作權限開關（預設 false = 嚴格驗證模式）
    state.allowUnverifiedTodoActions = !!(await MoldDB.getMeta("allow_unverified_todo_actions", false));

    // 同步本機與 IndexedDB 的登入鎖定狀態（取較嚴格者，防止重整或清單一欄位繞過）
    await hydrateAuthLockState();
  }

  function renderAll() {
    applyRoleUI();
    populateCatalogFilters();
    renderMoldCatalog();
    renderScannedMolds();
    renderPendingQueue();
    renderZoneMap();
    syncAllowUnverifiedPolicyUI();
    renderViewerMasterList();
    renderTodos();
  }

  function syncAllowUnverifiedPolicyUI() {
    const chk = document.getElementById("cfgAllowUnverifiedTodo");
    const hint = document.getElementById("cfgAllowUnverifiedHint");
    if (chk) chk.checked = !!state.allowUnverifiedTodoActions;
    if (hint) {
      hint.textContent = state.allowUnverifiedTodoActions
        ? "目前：開放手動模式（一般人員未掃 QR 亦可手動打勾、刪除與清空）"
        : "目前：嚴格驗證模式（一般人員未掃 QR 不可手動打勾與刪除）";
    }
  }

  function renderZoneMap() {
    const box = document.getElementById("zoneMapBox");
    const img = document.getElementById("zoneMapImg");
    if (!box || !img) return;
    if (isCloudReady() && state.zoneMapDataUrl) {
      img.src = state.zoneMapDataUrl;
      box.style.display = "block";
    } else {
      img.src = "";
      box.style.display = "none";
    }
  }

  async function syncZoneMapFromCloud() {
    if (!isCloudReady() || !navigator.onLine) return;
    try {
      const cfg = getConfig();
      const sep = cfg.gasUrl.includes("?") ? "&" : "?";
      const res = await fetch(`${cfg.gasUrl}${sep}action=getZoneMap&passcode=${encodeURIComponent(cfg.passcode)}&client_id=${encodeURIComponent(getClientId())}`);
      const data = await res.json();
      if (data && data.success && data.data_url) {
        state.zoneMapDataUrl = data.data_url;
        await MoldDB.setMeta("zone_map_data_url", data.data_url);
        renderZoneMap();
      }
    } catch (e) {}
  }

  // ====== 頂部狀態列與分頁切換 ======
  function updateNetworkPill() {
    const pill = document.getElementById("netPill");
    if (navigator.onLine) {
      pill.textContent = "🟢 線上";
      pill.classList.remove("offline");
    } else {
      pill.textContent = "🔴 離線";
      pill.classList.add("offline");
    }
  }

  function getTotalPendingCount() {
    return state.pendingCheckIns.length + state.pendingMoldPhotos.length;
  }

  function updateTopModeAndBadges() {
    const modePill = document.getElementById("modePill");
    const cfg = getConfig();
    modePill.classList.toggle("is-admin", state.role === "admin");
    modePill.classList.toggle("is-photo-editor", state.role === "photo_editor");
    const roleLabel = state.role === "admin"
      ? "👑 管理者"
      : (state.role === "photo_editor" ? "📸 圖檔維護" : "👤 觀看者");
    const envTag = isCloudReady() ? "雲端" : "本機";
    modePill.textContent = `${roleLabel}（${envTag}）`;

    const totalPending = getTotalPendingCount();
    const syncBtn = document.getElementById("pendingSyncBtn");
    syncBtn.textContent = `待上傳：${totalPending} 筆`;
    syncBtn.classList.toggle("has-items", totalPending > 0);

    const navPending = document.getElementById("navPendingBadge");
    navPending.textContent = state.pendingCheckIns.length;
    navPending.classList.toggle("show", state.pendingCheckIns.length > 0);

    const uncheckedTodos = state.todos.filter((t) => !t.done).length;
    const navTodo = document.getElementById("navTodoBadge");
    navTodo.textContent = uncheckedTodos;
    navTodo.classList.toggle("show", uncheckedTodos > 0);
  }

  window.switchTab = function (tabName) {
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === "tab-" + tabName);
    });
    document.querySelectorAll(".bottom-nav .nav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tabName);
    });
    window.scrollTo({ top: 0, behavior: "instant" });
  };

  // ====== 模組 0：Passcode 驗證、錯誤 5 次鎖定 30 分鐘與設定 ======
  let authLockTimer = null;

  function getClientId() {
    let cid = (localStorage.getItem(STORAGE_KEYS.CLIENT_ID) || "").trim();
    if (!cid) {
      cid = "DEV-" + Date.now().toString(36).toUpperCase() + "-" + Math.random().toString(36).slice(2, 8).toUpperCase();
      localStorage.setItem(STORAGE_KEYS.CLIENT_ID, cid);
    }
    return cid;
  }

  function readLocalAuthLock() {
    const fails = Math.max(0, parseInt(localStorage.getItem(STORAGE_KEYS.AUTH_FAILS) || "0", 10) || 0);
    const lockUntil = Math.max(0, parseInt(localStorage.getItem(STORAGE_KEYS.AUTH_LOCK_UNTIL) || "0", 10) || 0);
    return { fails, lockUntil };
  }

  function writeLocalAuthLock(fails, lockUntil) {
    localStorage.setItem(STORAGE_KEYS.AUTH_FAILS, String(Math.max(0, fails || 0)));
    localStorage.setItem(STORAGE_KEYS.AUTH_LOCK_UNTIL, String(Math.max(0, lockUntil || 0)));
    MoldDB.setMeta("auth_lock_state", { fails: Math.max(0, fails || 0), lockUntil: Math.max(0, lockUntil || 0) }).catch(() => {});
  }

  async function hydrateAuthLockState() {
    const ls = readLocalAuthLock();
    const idb = await MoldDB.getMeta("auth_lock_state", null);
    const now = Date.now();
    let fails = ls.fails;
    let lockUntil = ls.lockUntil;
    if (idb && typeof idb === "object") {
      if ((idb.lockUntil || 0) > lockUntil) lockUntil = idb.lockUntil;
      if ((idb.fails || 0) > fails) fails = idb.fails;
    }
    if (lockUntil > 0 && lockUntil <= now) {
      lockUntil = 0;
      fails = 0;
    }
    writeLocalAuthLock(fails, lockUntil);
  }

  function getRemainingLockSec() {
    const cur = readLocalAuthLock();
    if (!cur.lockUntil) return 0;
    const diff = cur.lockUntil - Date.now();
    if (diff <= 0) {
      writeLocalAuthLock(0, 0);
      return 0;
    }
    return Math.ceil(diff / 1000);
  }

  function formatLockCountdown(sec) {
    const s = Math.max(1, Math.ceil(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m > 0 ? `${m} 分 ${r} 秒` : `${r} 秒`;
  }

  function stopAuthLockTimer() {
    if (authLockTimer) {
      clearInterval(authLockTimer);
      authLockTimer = null;
    }
  }

  function updateAuthLockUI() {
    const remSec = getRemainingLockSec();
    const passInput = document.getElementById("cfgPasscode");
    const verifyBtn = document.getElementById("verifyCloudBtn");
    const photoBtn = document.getElementById("unlockLocalPhotoBtn");
    const adminBtn = document.getElementById("unlockLocalAdminBtn");

    if (remSec > 0) {
      if (passInput) passInput.disabled = true;
      if (verifyBtn) verifyBtn.disabled = true;
      if (photoBtn) photoBtn.disabled = true;
      if (adminBtn) adminBtn.disabled = true;
      showBar("authStatusBar", `🔒 密碼錯誤已達 ${MAX_LOGIN_ATTEMPTS} 次，已暫時鎖定登入，請於 ${formatLockCountdown(remSec)} 後再試。`, true);
      if (!authLockTimer) {
        authLockTimer = setInterval(() => {
          const left = getRemainingLockSec();
          if (left <= 0) {
            stopAuthLockTimer();
            updateAuthLockUI();
            hideBar("authStatusBar");
          } else {
            showBar("authStatusBar", `🔒 密碼錯誤已達 ${MAX_LOGIN_ATTEMPTS} 次，已暫時鎖定登入，請於 ${formatLockCountdown(left)} 後再試。`, true);
          }
        }, 1000);
      }
      return true;
    }

    stopAuthLockTimer();
    if (passInput) passInput.disabled = false;
    if (verifyBtn) verifyBtn.disabled = false;
    if (photoBtn) photoBtn.disabled = false;
    if (adminBtn) adminBtn.disabled = false;
    return false;
  }

  function recordAuthFailureUI(serverInfo) {
    const now = Date.now();
    const cur = readLocalAuthLock();
    let fails = cur.fails;
    let lockUntil = cur.lockUntil;

    if (serverInfo && serverInfo.locked && serverInfo.retry_after_sec > 0) {
      fails = MAX_LOGIN_ATTEMPTS;
      lockUntil = now + serverInfo.retry_after_sec * 1000;
    } else if (serverInfo && typeof serverInfo.remaining_attempts === "number") {
      fails = Math.max(fails + 1, MAX_LOGIN_ATTEMPTS - serverInfo.remaining_attempts);
      if (fails >= MAX_LOGIN_ATTEMPTS) {
        lockUntil = now + LOCKOUT_MS;
      }
    } else {
      fails = fails + 1;
      if (fails >= MAX_LOGIN_ATTEMPTS) {
        lockUntil = now + LOCKOUT_MS;
      }
    }

    writeLocalAuthLock(fails, lockUntil);
    if (lockUntil > now) {
      updateAuthLockUI();
      return;
    }
    const remaining = Math.max(1, MAX_LOGIN_ATTEMPTS - fails);
    const msg = (serverInfo && serverInfo.error)
      ? serverInfo.error
      : `密碼錯誤，還剩 ${remaining} 次嘗試機會（連續錯誤 ${MAX_LOGIN_ATTEMPTS} 次將鎖定 ${LOCKOUT_MINUTES} 分鐘）。`;
    showBar("authStatusBar", msg, true);
  }

  function clearAuthFailureUI() {
    writeLocalAuthLock(0, 0);
    updateAuthLockUI();
  }

  window.openSettingsModal = function (isInitial) {
    const cfg = getConfig();
    document.getElementById("cfgGasUrl").value = cfg.gasUrl;
    document.getElementById("cfgPasscode").value = cfg.passcode;
    document.getElementById("closeSettingsBtn").style.display = isInitial ? "none" : "inline-flex";
    const refreshBtn = document.getElementById("refreshCloudBtn");
    if (refreshBtn) refreshBtn.style.display = isCloudReady() ? "inline-flex" : "none";
    syncAllowUnverifiedPolicyUI();
    hideBar("authStatusBar");
    updateAuthLockUI();
    const modal = document.getElementById("authModal");
    modal.classList.add("show");
    modal.setAttribute("aria-hidden", "false");
  };

  window.closeSettingsModal = function () {
    stopAuthLockTimer();
    const modal = document.getElementById("authModal");
    modal.classList.remove("show");
    modal.setAttribute("aria-hidden", "true");
  };

  window.enterLocalViewerMode = function () {
    localStorage.setItem(STORAGE_KEYS.MODE, "local");
    localStorage.setItem(STORAGE_KEYS.ROLE, "viewer");
    localStorage.setItem(STORAGE_KEYS.AUTH_OK, "0");
    state.role = "viewer";
    state.zoneMapDataUrl = "";
    applyRoleUI();
    renderZoneMap();
    closeSettingsModal();
  };

  window.enterLocalPhotoEditorMode = function () {
    if (updateAuthLockUI()) return;
    const inputCode = document.getElementById("cfgPasscode").value.trim();
    if (!inputCode) {
      showBar("authStatusBar", "請於上方輸入本機圖檔維護密碼後再點解鎖。", true);
      return;
    }
    if (inputCode !== LOCAL_PHOTO_PASSCODE && inputCode !== LOCAL_ADMIN_PASSCODE) {
      recordAuthFailureUI(null);
      return;
    }
    clearAuthFailureUI();
    const nextRole = inputCode === LOCAL_ADMIN_PASSCODE ? "admin" : "photo_editor";
    localStorage.setItem(STORAGE_KEYS.MODE, "local");
    localStorage.setItem(STORAGE_KEYS.ROLE, nextRole);
    localStorage.setItem(STORAGE_KEYS.AUTH_OK, "0");
    state.role = nextRole;
    applyRoleUI();
    closeSettingsModal();
  };

  window.enterLocalAdminMode = function () {
    if (updateAuthLockUI()) return;
    const inputCode = document.getElementById("cfgPasscode").value.trim();
    if (!inputCode) {
      showBar("authStatusBar", "請於上方輸入本機管理者密碼後再點解鎖。", true);
      return;
    }
    if (inputCode !== LOCAL_ADMIN_PASSCODE) {
      recordAuthFailureUI(null);
      return;
    }
    clearAuthFailureUI();
    localStorage.setItem(STORAGE_KEYS.MODE, "local");
    localStorage.setItem(STORAGE_KEYS.ROLE, "admin");
    localStorage.setItem(STORAGE_KEYS.AUTH_OK, "0");
    state.role = "admin";
    applyRoleUI();
    closeSettingsModal();
  };

  window.lockToViewerMode = function () {
    state.role = "viewer";
    localStorage.setItem(STORAGE_KEYS.ROLE, "viewer");
    if (isCloudReady()) {
      localStorage.setItem(STORAGE_KEYS.PASSCODE, "");
      localStorage.setItem(STORAGE_KEYS.AUTH_OK, "0");
      state.zoneMapDataUrl = "";
      MoldDB.setMeta("zone_map_data_url", "").catch(() => {});
    }
    applyRoleUI();
    renderZoneMap();
    closeSettingsModal();
  };

  window.verifyAndConnectCloud = async function () {
    if (updateAuthLockUI()) return;
    const url = document.getElementById("cfgGasUrl").value.trim() || DEFAULT_GAS_URL;
    const passcode = document.getElementById("cfgPasscode").value.trim();

    if (!url || !/^https?:\/\//i.test(url)) {
      showBar("authStatusBar", "請輸入有效的 Google Apps Script 網址（https:// 開頭）。", true);
      return;
    }
    if (!passcode) {
      showBar("authStatusBar", "請輸入現場通行碼、圖檔維護密碼或管理者密碼。", true);
      return;
    }

    const btn = document.getElementById("verifyCloudBtn");
    btn.disabled = true;
    showBar("authStatusBar", "⏳ 正在驗證密碼並連線至 Google 試算表...", false);

    try {
      const sep = url.includes("?") ? "&" : "?";
      const res = await fetch(`${url}${sep}action=verify&passcode=${encodeURIComponent(passcode)}&client_id=${encodeURIComponent(getClientId())}`);
      const data = await res.json();
      if (!data.success) {
        recordAuthFailureUI(data);
        return;
      }

      clearAuthFailureUI();
      const verifiedRole = (data.role === "admin" || data.role === "photo_editor") ? data.role : "viewer";
      state.role = verifiedRole;

      localStorage.setItem(STORAGE_KEYS.GAS_URL, url);
      localStorage.setItem(STORAGE_KEYS.PASSCODE, passcode);
      localStorage.setItem(STORAGE_KEYS.MODE, "cloud");
      localStorage.setItem(STORAGE_KEYS.ROLE, verifiedRole);
      localStorage.setItem(STORAGE_KEYS.AUTH_OK, "1");

      if (Array.isArray(data.zones) && data.zones.length > 0) {
        state.zones = data.zones;
        await MoldDB.setMeta("zones_list", state.zones);
      }
      if (typeof data.allow_unverified_todo_actions === "boolean") {
        state.allowUnverifiedTodoActions = data.allow_unverified_todo_actions;
        await MoldDB.setMeta("allow_unverified_todo_actions", state.allowUnverifiedTodoActions);
      }

      applyRoleUI();
      syncAllowUnverifiedPolicyUI();
      closeSettingsModal();
      await syncMoldsFromCloud(true);
      syncZoneMapFromCloud();
      if (getTotalPendingCount() > 0) {
        await syncAllPending(true);
      }
    } catch (err) {
      // 網路斷線／逾時不計入密碼錯誤次數
      showBar("authStatusBar", "連線失敗（請檢查網路後再試）：" + (err.message || err), true);
    } finally {
      if (getRemainingLockSec() === 0) btn.disabled = false;
    }
  };

  window.handleTopSyncClick = function () {
    if (getTotalPendingCount() === 0) {
      if (isCloudReady()) {
        syncMoldsFromCloud(false);
      } else {
        openSettingsModal(false);
      }
      return;
    }
    syncAllPending(false);
  };

  // ====== 雲端清冊更新 ======
  window.syncMoldsFromCloud = async function (silent) {
    if (!isCloudReady()) {
      if (!silent) openSettingsModal(false);
      return;
    }
    if (!navigator.onLine) {
      if (!silent) alert("目前處於離線狀態，待恢復網路後再更新雲端清冊。");
      return;
    }
    const cfg = getConfig();
    const btn = document.getElementById("refreshCloudBtn");
    if (btn) btn.disabled = true;
    try {
      const sep = cfg.gasUrl.includes("?") ? "&" : "?";
      const res = await fetch(`${cfg.gasUrl}${sep}action=getMolds&passcode=${encodeURIComponent(cfg.passcode)}&client_id=${encodeURIComponent(getClientId())}`);
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "讀取雲端主檔失敗");

      if (data.role === "admin" || data.role === "photo_editor" || data.role === "viewer") {
        state.role = data.role;
        localStorage.setItem(STORAGE_KEYS.ROLE, data.role);
      }

      if (Array.isArray(data.zones) && data.zones.length > 0) {
        state.zones = data.zones;
        await MoldDB.setMeta("zones_list", state.zones);
      }
      if (typeof data.allow_unverified_todo_actions === "boolean") {
        state.allowUnverifiedTodoActions = data.allow_unverified_todo_actions;
        await MoldDB.setMeta("allow_unverified_todo_actions", state.allowUnverifiedTodoActions);
      }

      if (Array.isArray(data.molds) && data.molds.length > 0) {
        // 保留尚未同步之本機暫存照片（定位照與上下模照各自獨立保留）
        const localMap = new Map(state.molds.map((m) => [m.mold_id_key, m]));
        const merged = data.molds.map((cm) => {
          const prev = localMap.get(String(cm.mold_id || "").trim().toUpperCase());
          return {
            ...cm,
            latest_photo_local: (!cm.latest_photo_url && prev && prev.latest_photo_local) ? prev.latest_photo_local : "",
            upper_photo_local: (!cm.upper_photo_url && prev && prev.upper_photo_local) ? prev.upper_photo_local : "",
            lower_photo_local: (!cm.lower_photo_url && prev && prev.lower_photo_local) ? prev.lower_photo_local : ""
          };
        });
        await MoldDB.replaceAllMolds(merged);
        state.molds = await MoldDB.getAllMolds();
        state.masterIndex = MoldOCR.buildMasterIndex(state.molds);
      }

      const nowStr = formatTimestamp();
      await MoldDB.setMeta("last_cloud_sync", nowStr);
      await MoldDB.setMeta("master_load_date", getTodayDateStr());
      document.getElementById("masterDate").textContent = getTodayDateStr();
      const lastSyncEl = document.getElementById("lastSyncLabel");
      if (lastSyncEl) lastSyncEl.textContent = "雲端同步：" + nowStr.slice(5, 16);

      renderAll();
      syncZoneMapFromCloud();
      if (!silent) {
        closeSettingsModal();
        alert(`已更新雲端清冊（共 ${state.molds.length} 筆）！`);
      }
    } catch (err) {
      if (!silent) alert("更新雲端清冊失敗：" + (err.message || err));
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  // ====== 模組 1：離線歸位登記（QR 連掃 + 每筆料號獨立選區域/柱號 + 照片壓縮 + IndexedDB 同步） ======
  function composeZonePair(area, pillar) {
    const a = String(area || "").trim();
    const p = String(pillar || "").trim();
    if (!a && !p) return "";
    if (!a) return p;
    if (!p) return a;
    // 例如 C1 + 67 => C1-67；若選「散客共用區」+ 67 => 散客共用區-67
    return `${a}-${p}`;
  }

  function addScannedMoldId(rawId) {
    const code = String(rawId || "").trim().toUpperCase();
    if (!code) return false;
    if (state.scannedMolds.some((m) => m.mold_id.toUpperCase() === code)) {
      return false;
    }
    const found = state.molds.find((m) => m.mold_id_key === code);
    const entry = {
      mold_id: found ? found.mold_id : code,
      client_name: found ? (found.client_name || "未填客戶") : "新模號（待自動建檔）",
      default_zone: found ? (found.current_zone || found.default_zone || "") : "",
      zone_area: "",
      zone_pillar: "",
      photo_base64: "",
      photo_info: ""
    };
    state.scannedMolds.push(entry);
    renderScannedMolds();
    return true;
  }

  // ====== 共用：手動輸入即時模糊比對候選下拉選單 ======
  function hideSuggestList(listId) {
    const listEl = document.getElementById(listId);
    if (!listEl) return;
    listEl.classList.remove("show");
    listEl.innerHTML = "";
  }

  function setupManualSuggest(inputId, listId, onSelectCode, onEnterSubmit) {
    const inputEl = document.getElementById(inputId);
    const listEl = document.getElementById(listId);
    if (!inputEl || !listEl) return;

    let currentItems = [];
    let activeIdx = -1;
    let timer = null;

    const closeList = () => {
      currentItems = [];
      activeIdx = -1;
      listEl.classList.remove("show");
      listEl.innerHTML = "";
    };

    const pickItem = (idx) => {
      const item = currentItems[idx];
      if (!item) return;
      inputEl.value = "";
      closeList();
      onSelectCode(item.code);
    };

    const highlightActive = () => {
      const btns = listEl.querySelectorAll(".suggest-item");
      btns.forEach((b, i) => b.classList.toggle("active", i === activeIdx));
      if (activeIdx >= 0 && btns[activeIdx]) {
        btns[activeIdx].scrollIntoView({ block: "nearest" });
      }
    };

    const renderList = () => {
      const q = inputEl.value.trim();
      if (!q) {
        closeList();
        return;
      }
      currentItems = MoldOCR.searchMasterSuggestions(q, state.masterIndex, 8);
      activeIdx = -1;
      if (currentItems.length === 0) {
        closeList();
        return;
      }
      listEl.innerHTML = currentItems.map((it, idx) => {
        const metaParts = [it.customer, it.zone];
        if (it.weight) metaParts.push(`${it.weight} kg`);
        const badge = it.fuzzy
          ? `<span class="suggest-badge suggest-badge-fuzzy">相近</span>`
          : `<span class="suggest-badge suggest-badge-add">＋ 選擇</span>`;
        return `
          <button type="button" class="suggest-item" role="option" data-idx="${idx}">
            <div class="suggest-main">
              <div class="suggest-code">${escapeHtml(it.code)}</div>
              <div class="suggest-meta">${escapeHtml(metaParts.join(" ｜ "))}</div>
            </div>
            ${badge}
          </button>
        `;
      }).join("");
      listEl.classList.add("show");
    };

    inputEl.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(renderList, 50);
    });

    inputEl.addEventListener("focus", () => {
      if (inputEl.value.trim()) renderList();
    });

    inputEl.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" && currentItems.length > 0) {
        e.preventDefault();
        activeIdx = (activeIdx + 1) % currentItems.length;
        highlightActive();
      } else if (e.key === "ArrowUp" && currentItems.length > 0) {
        e.preventDefault();
        activeIdx = (activeIdx - 1 + currentItems.length) % currentItems.length;
        highlightActive();
      } else if (e.key === "Escape") {
        closeList();
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (activeIdx >= 0 && currentItems[activeIdx]) {
          pickItem(activeIdx);
        } else {
          closeList();
          if (onEnterSubmit) onEnterSubmit();
        }
      }
    });

    listEl.addEventListener("mousedown", (e) => {
      // 防止點選候選列時先觸發 blur 導致手機點不到
      e.preventDefault();
    });

    listEl.addEventListener("click", (e) => {
      const btn = e.target.closest(".suggest-item");
      if (!btn) return;
      const idx = Number(btn.dataset.idx);
      if (!isNaN(idx)) pickItem(idx);
    });

    document.addEventListener("click", (e) => {
      if (e.target !== inputEl && !listEl.contains(e.target)) {
        closeList();
      }
    });
  }

  window.addManualCheckinMold = function () {
    const input = document.getElementById("checkinManualInput");
    const raw = input.value.trim();
    hideSuggestList("checkinSuggestList");
    if (!raw) return;
    if (!addScannedMoldId(raw)) {
      showBar("checkinStatusBar", `「${raw.toUpperCase()}」已在本次歸位清單中。`, true);
    } else {
      hideBar("checkinStatusBar");
    }
    input.value = "";
  };

  window.removeScannedMold = function (idx) {
    state.scannedMolds.splice(idx, 1);
    renderScannedMolds();
  };

  window.updateScannedMoldZone = function (idx, field, value) {
    const item = state.scannedMolds[idx];
    if (!item) return;
    if (field === "area") item.zone_area = String(value || "").trim();
    if (field === "pillar") item.zone_pillar = String(value || "").trim();
  };

  function renderScannedMolds() {
    const el = document.getElementById("scannedMoldsList");
    document.getElementById("qrScannedCount").textContent = state.scannedMolds.length;
    if (state.scannedMolds.length === 0) {
      el.innerHTML = `<div class="hint" style="text-align:center; padding:6px 0;">尚未掃描或加入木模（每掃入一筆可獨立選位置、拍照並存檔）</div>`;
      return;
    }
    el.innerHTML = state.scannedMolds.map((m, idx) => {
      const liveRec = state.molds.find((x) => x.mold_id_key === m.mold_id.toUpperCase());
      const savedZone = (liveRec ? (liveRec.current_zone || liveRec.default_zone || "") : (m.default_zone || "")).trim();
      const defLabel = savedZone ? `維持目前位置（${savedZone}）` : "維持預設固定區";
      const areaOptions = `<option value="">${escapeHtml(defLabel)}</option>` +
        state.zones.map((z) => `<option value="${escapeHtml(z)}"${m.zone_area === z ? " selected" : ""}>${escapeHtml(z)}</option>`).join("");
      const pillarOptions = `<option value="">柱號（選填）</option>` +
        PILLAR_OPTIONS.map((p) => `<option value="${p}"${m.zone_pillar === p ? " selected" : ""}>${p}</option>`).join("");
      const safeId = escapeHtml(m.mold_id).replace(/'/g, "\\'");
      const savedZoneHtml = savedZone
        ? `<span class="scanned-chip-saved-zone">${escapeHtml(savedZone)}</span>`
        : `<span class="scanned-chip-saved-zone is-empty">未填區域</span>`;
      const photoHtml = m.photo_base64
        ? `
          <div class="scanned-chip-photo-row">
            <img class="scanned-chip-thumb" src="${escapeHtml(m.photo_base64)}" alt="${escapeHtml(m.mold_id)} 放回照" onclick="openLightbox('${escapeHtml(m.photo_base64).replace(/'/g, "\\'")}', '${safeId} — 放回半景照')" />
            <div style="flex:1; min-width:0;">
              <div style="font-weight:700; font-size:0.86rem; color:#15803d;">✅ 已拍好放回照</div>
              <div class="hint" style="margin-top:2px; font-size:0.78rem;">${escapeHtml(m.photo_info || "已壓縮就緒")}</div>
            </div>
            <button type="button" class="btn btn-danger-outline btn-sm" onclick="clearScannedMoldPhoto(${idx})">刪照</button>
          </div>
        `
        : "";

      return `
        <div class="scanned-chip" data-idx="${idx}">
          <div class="scanned-chip-top">
            <div style="min-width:0; flex:1;">
              <div class="scanned-chip-code">${escapeHtml(m.mold_id)}</div>
              <div class="scanned-chip-meta">${escapeHtml(m.client_name)} ｜ 目前存檔位置：${savedZoneHtml}</div>
            </div>
            <button type="button" class="btn btn-danger-outline btn-sm" onclick="removeScannedMold(${idx})">移除</button>
          </div>
          <div class="scanned-chip-zone">
            <div class="scanned-chip-zone-label">放回位置（例：C1 ＋ 67 → C1-67）</div>
            <div class="zone-compose-row">
              <select aria-label="選擇區域" onchange="updateScannedMoldZone(${idx}, 'area', this.value)">${areaOptions}</select>
              <select aria-label="選擇柱號" onchange="updateScannedMoldZone(${idx}, 'pillar', this.value)">${pillarOptions}</select>
            </div>
          </div>
          ${photoHtml}
          <div class="scanned-chip-actions">
            <button type="button" class="btn btn-outline btn-sm" style="border-color: var(--primary); color: var(--primary);" onclick="triggerScannedMoldPhoto(${idx})">
              📸 ${m.photo_base64 ? "重拍放回照" : "拍攝放回照"}
            </button>
            <button type="button" class="btn btn-success btn-sm" onclick="saveSingleCheckIn(${idx})">
              💾 暫存這筆
            </button>
          </div>
        </div>
      `;
    }).join("");
  }

  // QR Code 連掃（使用 html5-qrcode）
  function beepSuccess() {
    try {
      if (navigator.vibrate) navigator.vibrate(70);
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = 1046;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      setTimeout(() => { osc.stop(); ctx.close(); }, 110);
    } catch (e) {}
  }

  function beepError() {
    try {
      if (navigator.vibrate) navigator.vibrate([120, 70, 120]);
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const playTone = (startOffset) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sawtooth";
        osc.frequency.value = 240;
        gain.gain.value = 0.09;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + startOffset);
        osc.stop(ctx.currentTime + startOffset + 0.13);
      };
      playTone(0);
      playTone(0.18);
      setTimeout(() => { try { ctx.close(); } catch (e2) {} }, 450);
    } catch (e) {}
  }

  async function processTodoQrScan(decodedText, targetTodoId) {
    const scanned = String(decodedText || "").trim();
    if (!scanned) return { matched: false, reason: "empty" };

    if (targetTodoId) {
      const target = state.todos.find((t) => t.id === targetTodoId);
      if (!target) {
        return { matched: false, reason: "missing", message: "找不到對應的待找項目。" };
      }
      if (!MoldOCR.isExactQrCodeMatch(scanned, target.code)) {
        return {
          matched: false,
          reason: "mismatch",
          message: `❌ 拿錯木模！掃到「${scanned.toUpperCase()}」，應為「${target.code}」`
        };
      }
      target.verified = true;
      target.done = true;
      target.verified_time = getShortTimeStr();
      await MoldDB.putTodo(target);
      state.todos = await MoldDB.getAllTodos();
      renderTodos();
      updateTopModeAndBadges();
      return { matched: true, item: target };
    }

    // 頂部「📷 掃 QR 驗證」：比對清單內尚未驗證的項目
    const unverifiedMatch = state.todos.find((t) => !t.verified && MoldOCR.isExactQrCodeMatch(scanned, t.code));
    if (unverifiedMatch) {
      unverifiedMatch.verified = true;
      unverifiedMatch.done = true;
      unverifiedMatch.verified_time = getShortTimeStr();
      await MoldDB.putTodo(unverifiedMatch);
      state.todos = await MoldDB.getAllTodos();
      renderTodos();
      updateTopModeAndBadges();
      return { matched: true, item: unverifiedMatch };
    }

    const alreadyVerified = state.todos.find((t) => t.verified && MoldOCR.isExactQrCodeMatch(scanned, t.code));
    if (alreadyVerified) {
      return {
        matched: false,
        reason: "already",
        message: `ℹ️ 「${alreadyVerified.code}」已完成驗證，請改掃其他尚未驗證的木模。`
      };
    }

    return {
      matched: false,
      reason: "not_in_list",
      message: `❌ 料號不符！掃到「${scanned.toUpperCase()}」，不在待找木模清單中，請確認是否拿錯木模！`
    };
  }

  window.openQrScanner = async function (mode, targetTodoId) {
    const scanMode = (mode === "catalog" || mode === "verify-all" || mode === "verify-one") ? mode : "checkin";
    const isVerifyMode = scanMode === "verify-all" || scanMode === "verify-one";
    const statusBarId = scanMode === "catalog"
      ? "moldPhotoStatusBar"
      : (isVerifyMode ? "todoVerifyStatusBar" : "checkinStatusBar");
    hideBar(statusBarId);

    if (isVerifyMode) {
      if (state.todos.length === 0) {
        showBar("todoVerifyStatusBar", "目前待找木模清單是空的，無需驗證。", true);
        return;
      }
      if (scanMode === "verify-all" && !state.todos.some((t) => !t.verified)) {
        showBar("todoVerifyStatusBar", "✅ 清單中所有木模皆已完成 QR Code 驗證！", false);
        return;
      }
    }

    if (typeof Html5Qrcode === "undefined") {
      showBar(statusBarId, "QR 掃碼元件尚未載入完成（請確認首次開啟已連網快取）。", true);
      return;
    }

    const modal = document.getElementById("qrModal");
    const titleEl = document.getElementById("qrModalTitle");
    const toastEl = document.getElementById("qrToast");
    const doneBtn = document.getElementById("qrDoneBtn");

    if (toastEl) toastEl.classList.remove("error");

    if (scanMode === "catalog") {
      if (titleEl) titleEl.textContent = "📷 掃描 QR Code 查詢木模";
      if (toastEl) toastEl.textContent = "將鏡頭對準木模 QR Code，掃到後自動跳轉查詢該筆資料";
      if (doneBtn) doneBtn.style.display = "none";
    } else if (scanMode === "verify-one") {
      const target = state.todos.find((t) => t.id === targetTodoId);
      if (!target) return;
      if (titleEl) titleEl.textContent = `📷 QR 驗證：${target.code}`;
      if (toastEl) toastEl.textContent = `請掃描木模「${target.code}」的鋁牌 QR Code 進行核對`;
      if (doneBtn) doneBtn.style.display = "none";
    } else if (scanMode === "verify-all") {
      if (titleEl) titleEl.textContent = "📷 掃描 QR Code 驗證木模";
      if (toastEl) toastEl.textContent = "將鏡頭對準找到的木模 QR Code，核對無誤立即打勾並返回清單";
      if (doneBtn) doneBtn.style.display = "none";
    } else {
      if (titleEl) titleEl.textContent = "📷 鋁牌 QR Code 連掃";
      if (toastEl) toastEl.textContent = "將鏡頭對準木模側面鋁牌 QR Code（可連續掃多塊）";
      if (doneBtn) doneBtn.style.display = "inline-flex";
    }

    modal.classList.add("show");
    modal.setAttribute("aria-hidden", "false");

    let handledSingle = false;
    let lastErrorKey = "";
    let lastErrorAt = 0;

    try {
      state.qrScanner = new Html5Qrcode("qrReaderBox");
      await state.qrScanner.start(
        { facingMode: "environment" },
        { fps: 10, qrbox: { width: 240, height: 240 } },
        async (decodedText) => {
          const code = String(decodedText || "").trim().toUpperCase();
          if (!code) return;

          if (scanMode === "catalog") {
            if (handledSingle) return;
            handledSingle = true;
            beepSuccess();
            await closeQrScanner();
            const kwEl = document.getElementById("searchKeyword");
            const clientEl = document.getElementById("filterClient");
            const zoneEl = document.getElementById("filterZone");
            if (clientEl) clientEl.value = "";
            if (zoneEl) zoneEl.value = "";
            if (kwEl) kwEl.value = code;
            state.searchVisibleCount = PAGE_SIZE;
            renderMoldCatalog();
            showBar("moldPhotoStatusBar", `✅ 已掃描 QR Code 並查詢：「${code}」`, false);
            return;
          }

          if (isVerifyMode) {
            if (handledSingle) return;
            const res = await processTodoQrScan(decodedText, scanMode === "verify-one" ? targetTodoId : "");
            if (res.matched) {
              handledSingle = true;
              beepSuccess();
              await closeQrScanner();
              showBar("todoVerifyStatusBar", `✅ QR 驗證成功：「${res.item.code}」已自動打勾並解鎖刪除！`, false);
            } else {
              const now = Date.now();
              if (lastErrorKey !== code || now - lastErrorAt >= 1800) {
                lastErrorKey = code;
                lastErrorAt = now;
                if (res.reason !== "already") beepError();
              }
              if (toastEl) {
                toastEl.textContent = res.message || "❌ 料號不符，請確認是否拿錯木模！";
                toastEl.classList.toggle("error", res.reason !== "already");
              }
            }
            return;
          }

          const now = Date.now();
          if (state.qrLastScanned[code] && now - state.qrLastScanned[code] < 2500) return;
          state.qrLastScanned[code] = now;
          const added = addScannedMoldId(code);
          beepSuccess();
          if (toastEl) {
            toastEl.classList.remove("error");
            toastEl.textContent = added
              ? `✅ 已掃入：${code}（共 ${state.scannedMolds.length} 塊，可繼續掃下一塊）`
              : `ℹ️ 已在清單中：${code}`;
          }
        },
        () => {}
      );
    } catch (err) {
      closeQrScanner();
      showBar(statusBarId, "無法啟動 QR 掃碼鏡頭：" + (err.message || err), true);
    }
  };

  window.closeQrScanner = async function () {
    const modal = document.getElementById("qrModal");
    modal.classList.remove("show");
    modal.setAttribute("aria-hidden", "true");
    if (state.qrScanner) {
      try { await state.qrScanner.stop(); } catch (e) {}
      try { state.qrScanner.clear(); } catch (e) {}
      state.qrScanner = null;
    }
  };

  // Canvas 現場照片壓縮（寬度約 1024px、檔案約 150KB～250KB）
  async function compressImageFile(file) {
    const dataUrl = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(file);
    });
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = dataUrl;
    });

    const maxW = 1024;
    const scale = img.width > maxW ? (maxW / img.width) : 1;
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, w, h);

    // 動態調整品質使 JPEG 檔案落在約 150KB～250KB
    let quality = 0.78;
    let out = canvas.toDataURL("image/jpeg", quality);
    let sizeKB = Math.round((out.length * 3 / 4) / 1024);
    while (sizeKB > 245 && quality > 0.42) {
      quality -= 0.08;
      out = canvas.toDataURL("image/jpeg", quality);
      sizeKB = Math.round((out.length * 3 / 4) / 1024);
    }
    return { dataUrl: out, sizeKB, width: w, height: h };
  }

  window.triggerScannedMoldPhoto = function (idx) {
    if (!state.scannedMolds[idx]) return;
    state.activeCheckinPhotoIdx = idx;
    const input = document.getElementById("checkinPhotoInput");
    input.value = "";
    input.click();
  };

  window.clearScannedMoldPhoto = function (idx) {
    const item = state.scannedMolds[idx];
    if (!item) return;
    item.photo_base64 = "";
    item.photo_info = "";
    renderScannedMolds();
  };

  async function handleCheckinPhotoSelected(e) {
    const file = e.target.files && e.target.files[0];
    const idx = state.activeCheckinPhotoIdx;
    e.target.value = "";
    state.activeCheckinPhotoIdx = -1;
    if (!file || idx < 0 || !state.scannedMolds[idx]) return;
    try {
      const compressed = await compressImageFile(file);
      state.scannedMolds[idx].photo_base64 = compressed.dataUrl;
      state.scannedMolds[idx].photo_info = `${compressed.width}×${compressed.height} · 約 ${compressed.sizeKB} KB`;
      renderScannedMolds();
      hideBar("checkinStatusBar");
    } catch (err) {
      showBar("checkinStatusBar", "照片壓縮失敗：" + (err.message || err), true);
    }
  }

  async function persistCheckInEntries(entries) {
    const status = "在庫";
    const actionTime = formatTimestamp();
    const baseTs = Date.now();

    for (let i = 0; i < entries.length; i++) {
      const m = entries[i];
      const composedZone = composeZonePair(m.zone_area, m.zone_pillar);
      const logId = `LOG-${baseTs}-${i}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      const photoData = m.photo_base64 || "";

      const record = {
        log_id: logId,
        mold_ids: [m.mold_id],
        action_time: actionTime,
        zone: composedZone,
        status: status,
        note: "",
        operator: "",
        photo_base64: photoData,
        created_at: baseTs + i
      };

      // 1. 寫入離線佇列 IndexedDB
      await MoldDB.addPendingCheckIn(record);

      // 2. 立即樂觀更新本機 Molds 主檔（只更新該料號各自的新位置與定位照，絕不碰獨立上下模照片）
      const existing = await MoldDB.getMold(m.mold_id);
      const nextZone = composedZone || (existing ? (existing.current_zone || existing.default_zone) : "");
      await MoldDB.putMold({
        ...(existing || {}),
        mold_id: existing ? existing.mold_id : m.mold_id,
        client_name: existing ? existing.client_name : "",
        part_name: existing ? existing.part_name : "",
        weight: existing ? (existing.weight || "") : "",
        default_zone: existing ? existing.default_zone : nextZone,
        current_zone: nextZone,
        status: status,
        latest_photo_url: existing ? existing.latest_photo_url : "",
        latest_photo_local: photoData || (existing ? existing.latest_photo_local : ""),
        last_updated: actionTime,
        last_note: existing ? existing.last_note : ""
      });
    }

    state.molds = await MoldDB.getAllMolds();
    state.masterIndex = MoldOCR.buildMasterIndex(state.molds);
    state.pendingCheckIns = await MoldDB.getAllPendingCheckIns();
  }

  window.saveSingleCheckIn = async function (idx) {
    const item = state.scannedMolds[idx];
    if (!item) return;
    await persistCheckInEntries([item]);
    state.scannedMolds.splice(idx, 1);
    renderAll();

    showBar("checkinStatusBar", `✅ 已暫存「${item.mold_id}」歸位紀錄！${isCloudReady() && navigator.onLine ? " 正在背景自動同步至雲端..." : " 待連網後可一鍵同步上傳。"}`, false);
    if (isCloudReady() && navigator.onLine) {
      syncPendingCheckIns(true);
    }
  };

  window.saveOfflineCheckIn = async function () {
    if (state.scannedMolds.length === 0) {
      showBar("checkinStatusBar", "請先掃描或手動輸入至少 1 塊木模編號。", true);
      return;
    }

    const entries = [...state.scannedMolds];
    await persistCheckInEntries(entries);
    state.scannedMolds = [];
    renderAll();

    showBar("checkinStatusBar", `✅ 已暫存 ${entries.length} 筆木模獨立歸位紀錄至手機！${isCloudReady() && navigator.onLine ? " 正在背景自動同步至雲端..." : " 待連網後可一鍵同步上傳。"}`, false);

    if (isCloudReady() && navigator.onLine) {
      syncPendingCheckIns(true);
    }
  };

  function renderPendingQueue() {
    const card = document.getElementById("pendingQueueCard");
    const countEl = document.getElementById("pendingQueueCount");
    const listEl = document.getElementById("pendingQueueList");
    countEl.textContent = state.pendingCheckIns.length;

    if (state.pendingCheckIns.length === 0) {
      card.style.display = "none";
      return;
    }
    card.style.display = "block";
    listEl.innerHTML = state.pendingCheckIns.map((rec) => `
      <div class="pending-item">
        <div style="min-width:0; flex:1;">
          <div style="font-family:Consolas,monospace; font-weight:800; word-break:break-all;">${escapeHtml(rec.mold_ids.join("、"))}</div>
          <div class="hint" style="margin-top:2px;">
            ${escapeHtml(rec.zone || "預設固定區")} ｜ ${escapeHtml(rec.action_time.slice(5, 16))}${rec.photo_base64 ? " ｜ 📷含照" : ""}
          </div>
        </div>
        <button type="button" class="btn btn-danger-outline btn-sm" onclick="deletePendingRecord('${escapeHtml(rec.log_id)}')">刪除</button>
      </div>
    `).join("");
  }

  window.deletePendingRecord = async function (logId) {
    if (!confirm("確定要刪除此筆尚未上傳的暫存紀錄嗎？")) return;
    await MoldDB.deletePendingCheckIn(logId);
    state.pendingCheckIns = await MoldDB.getAllPendingCheckIns();
    updateTopModeAndBadges();
    renderPendingQueue();
  };

  // 逐筆同步至 Google Apps Script（單筆成功即移出 IndexedDB，中途斷網安全保留未傳項）
  window.syncPendingCheckIns = async function (silent) {
    if (state.isSyncing) return;
    if (state.pendingCheckIns.length === 0) {
      if (!silent) showBar("checkinStatusBar", "目前沒有待上傳的紀錄。", false);
      return;
    }
    if (!isCloudReady()) {
      if (!silent) {
        showBar("checkinStatusBar", "尚未連線至 Google 試算表，請點右上角 ⚙️ 設定 GAS 網址與通行碼後即可同步。", true);
      }
      return;
    }
    if (!navigator.onLine) {
      if (!silent) showBar("checkinStatusBar", "目前離線中，恢復網路後將自動同步上傳。", true);
      return;
    }

    state.isSyncing = true;
    const syncBtn = document.getElementById("syncNowBtn");
    if (syncBtn) syncBtn.disabled = true;

    const cfg = getConfig();
    const queue = [...state.pendingCheckIns];
    let syncedCount = 0;

    try {
      for (let i = 0; i < queue.length; i++) {
        const rec = queue[i];
        showBar("checkinStatusBar", `☁️ 正在同步第 ${i + 1} / ${queue.length} 筆（${rec.mold_ids[0]}）...`, false);

        const res = await fetch(cfg.gasUrl, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({
            action: "syncCheckIn",
            passcode: cfg.passcode,
            client_id: getClientId(),
            records: [rec]
          })
        });
        const data = await res.json();
        if (!data.success) {
          throw new Error(data.error || "雲端寫入失敗");
        }

        // 若雲端回傳照片連結，更新本機主檔的 latest_photo_url
        const photoUrl = data.photo_urls && data.photo_urls[rec.log_id];
        if (photoUrl) {
          for (let m = 0; m < rec.mold_ids.length; m++) {
            const existing = await MoldDB.getMold(rec.mold_ids[m]);
            if (existing) {
              existing.latest_photo_url = photoUrl;
              await MoldDB.putMold(existing);
            }
          }
        }

        await MoldDB.deletePendingCheckIn(rec.log_id);
        syncedCount++;
        state.pendingCheckIns = await MoldDB.getAllPendingCheckIns();
        updateTopModeAndBadges();
        renderPendingQueue();
      }

      state.molds = await MoldDB.getAllMolds();
      state.masterIndex = MoldOCR.buildMasterIndex(state.molds);
      renderViewerMasterList();
      populateCatalogFilters();
      renderMoldCatalog();
      showBar("checkinStatusBar", `✅ 同步完成！已成功上傳 ${syncedCount} 筆歸位紀錄至雲端。`, false);
    } catch (err) {
      showBar("checkinStatusBar", `⚠️ 已同步 ${syncedCount} 筆，其餘保留於手機（原因：${err.message || err}）。`, true);
    } finally {
      state.isSyncing = false;
      if (syncBtn) syncBtn.disabled = false;
    }
  };

  // ====== 分頁 3：木模資料（獨立上模／下模照片圖鑑，與找木模定位照完全不關連） ======
  function populateCatalogFilters() {
    const clientSel = document.getElementById("filterClient");
    const zoneSel = document.getElementById("filterZone");
    if (!clientSel || !zoneSel) return;

    const prevClient = clientSel.value;
    const clients = [...new Set(state.molds.map((m) => m.client_name).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, "zh-Hant"));
    clientSel.innerHTML = `<option value="">全部客戶（${clients.length} 家）</option>` +
      clients.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
    if (prevClient && clients.includes(prevClient)) clientSel.value = prevClient;

    const prevZone = zoneSel.value;
    const zones = [...new Set(state.molds.map((m) => m.current_zone || m.default_zone).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, "zh-Hant"));
    zoneSel.innerHTML = `<option value="">全部區域（${zones.length} 區）</option>` +
      zones.map((z) => `<option value="${escapeHtml(z)}">${escapeHtml(z)}</option>`).join("");
    if (prevZone && zones.includes(prevZone)) zoneSel.value = prevZone;
  }

  function getFilteredCatalogMolds() {
    const kwEl = document.getElementById("searchKeyword");
    const cEl = document.getElementById("filterClient");
    const zEl = document.getElementById("filterZone");
    const kw = kwEl ? kwEl.value.trim().toUpperCase() : "";
    const client = cEl ? cEl.value : "";
    const zone = zEl ? zEl.value : "";

    const matched = state.molds.filter((m) => {
      if (client && m.client_name !== client) return false;
      const mZone = m.current_zone || m.default_zone || "";
      if (zone && mZone !== zone) return false;
      if (kw) {
        const hay = `${m.mold_id} ${m.client_name} ${m.part_name} ${m.weight || ""} ${mZone}`.toUpperCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    return matched.sort(MoldOCR.compareMoldsMasterOrder);
  }

  function renderMoldCatalog() {
    const listEl = document.getElementById("moldSearchList");
    const countEl = document.getElementById("searchCountLabel");
    const moreBtn = document.getElementById("loadMoreBtn");
    if (!listEl || !countEl) return;

    const filtered = getFilteredCatalogMolds();
    countEl.textContent = `共找到 ${filtered.length} 筆（總計 ${state.molds.length} 筆）`;

    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="empty-msg">查無符合條件的木模資料，請調整關鍵字或篩選條件。</div>`;
      if (moreBtn) moreBtn.style.display = "none";
      return;
    }

    const slice = filtered.slice(0, state.searchVisibleCount);
    listEl.innerHTML = slice.map((m) => {
      const zone = m.current_zone || m.default_zone || "未填區域";
      const weightText = m.weight ? `<span class="badge badge-weight">${escapeHtml(m.weight)} kg</span>` : "";
      const safeId = escapeHtml(m.mold_id).replace(/'/g, "\\'");
      // 嚴格只讀取獨立的上下模照片，不顯示歸位定位照 latest_photo_*
      const upperSrc = m.upper_photo_local || m.upper_photo_url || "";
      const lowerSrc = m.lower_photo_local || m.lower_photo_url || "";

      const upperImgHtml = upperSrc
        ? `<img class="mold-photo-img" src="${escapeHtml(upperSrc)}" alt="${escapeHtml(m.mold_id)} 上模" loading="lazy" onclick="openLightbox('${escapeHtml(upperSrc).replace(/'/g, "\\'")}', '${safeId} — 上模照片')" />`
        : `<div class="mold-photo-empty">尚無上模照片</div>`;

      const lowerImgHtml = lowerSrc
        ? `<img class="mold-photo-img" src="${escapeHtml(lowerSrc)}" alt="${escapeHtml(m.mold_id)} 下模" loading="lazy" onclick="openLightbox('${escapeHtml(lowerSrc).replace(/'/g, "\\'")}', '${safeId} — 下模照片')" />`
        : `<div class="mold-photo-empty">尚無下模照片</div>`;

      return `
        <div class="mold-card" data-mold-id="${escapeHtml(m.mold_id)}">
          <div class="mold-card-top">
            <div class="mold-card-body">
              <div class="mold-id-title">${escapeHtml(m.mold_id)}</div>
              <div class="mold-sub">${escapeHtml(m.client_name || "未填客戶")}${m.part_name ? " · " + escapeHtml(m.part_name) : ""}</div>
              <div class="mold-tags">
                <span class="badge badge-zone">${escapeHtml(zone)}</span>
                ${weightText}
              </div>
            </div>
            <div class="mold-card-actions">
              <button type="button" class="btn btn-outline btn-sm" onclick="addTodoItem('${safeId}')">＋ 待找</button>
              <button type="button" class="btn btn-outline btn-sm admin-only" onclick="openEditMoldModal('${safeId}')">✏️ 編輯</button>
            </div>
          </div>

          <div class="mold-photo-pair">
            <div class="mold-photo-slot" data-part="upper">
              <div class="mold-photo-slot-title">上模照片</div>
              ${upperImgHtml}
              <button type="button" class="btn btn-primary btn-sm mold-photo-btn photo-edit-only" onclick="triggerMoldPartPhoto('${safeId}', 'upper')">
                📷 ${upperSrc ? "更換上模" : "上傳上模"}
              </button>
            </div>
            <div class="mold-photo-slot" data-part="lower">
              <div class="mold-photo-slot-title">下模照片</div>
              ${lowerImgHtml}
              <button type="button" class="btn btn-primary btn-sm mold-photo-btn photo-edit-only" onclick="triggerMoldPartPhoto('${safeId}', 'lower')">
                📷 ${lowerSrc ? "更換下模" : "上傳下模"}
              </button>
            </div>
          </div>
        </div>
      `;
    }).join("");

    if (moreBtn) {
      moreBtn.style.display = filtered.length > state.searchVisibleCount ? "block" : "none";
      if (filtered.length > state.searchVisibleCount) {
        moreBtn.textContent = `顯示更多（尚餘 ${filtered.length - state.searchVisibleCount} 筆）`;
      }
    }
  }

  window.loadMoreMoldCatalog = function () {
    state.searchVisibleCount += PAGE_SIZE;
    renderMoldCatalog();
  };

  async function cacheSinglePhotoUrl(url, cacheObj) {
    if (!url || !/^https?:\/\//i.test(url)) return "skip";
    try {
      const existing = await cacheObj.match(url);
      if (existing) return "cached";
      const res = await fetch(url, { mode: "no-cors" });
      if (res && (res.ok || res.type === "opaque")) {
        await cacheObj.put(url, res);
        return "downloaded";
      }
      return "failed";
    } catch (e) {
      return "failed";
    }
  }

  function preloadUrlsInBackground(urls) {
    if (!navigator.onLine || !("caches" in window)) return;
    const valid = [...new Set((urls || []).filter((u) => u && /^https?:\/\//i.test(u)))];
    if (valid.length === 0) return;
    caches.open(PHOTO_CACHE_NAME).then((cache) => {
      valid.forEach((u) => { cacheSinglePhotoUrl(u, cache).catch(() => {}); });
    }).catch(() => {});
  }

  // 一鍵增量預載全部已建檔木模照片（上模照＋下模照＋歸位照）至手機持久快取，已快取者自動跳過
  let isPreloadingPhotos = false;
  window.preloadOfflineMoldPhotos = async function () {
    if (isPreloadingPhotos) return;
    if (!navigator.onLine) {
      showBar("moldPhotoStatusBar", "目前處於離線狀態，請連上 Wi-Fi 或行動網路後再預載照片。", true);
      return;
    }
    if (!("caches" in window)) {
      showBar("moldPhotoStatusBar", "目前瀏覽器環境不支援離線快取（請透過 HTTPS 網址開啟）。", true);
      return;
    }

    const urlSet = new Set();
    for (let i = 0; i < state.molds.length; i++) {
      const m = state.molds[i];
      if (m.upper_photo_url && /^https?:\/\//i.test(m.upper_photo_url)) urlSet.add(m.upper_photo_url);
      if (m.lower_photo_url && /^https?:\/\//i.test(m.lower_photo_url)) urlSet.add(m.lower_photo_url);
      if (m.latest_photo_url && /^https?:\/\//i.test(m.latest_photo_url)) urlSet.add(m.latest_photo_url);
    }

    const btn = document.getElementById("preloadPhotosBtn");
    isPreloadingPhotos = true;
    if (btn) btn.disabled = true;

    try {
      // 同步確保廠房位置配置圖已離線存妥
      if (isCloudReady() && !state.zoneMapDataUrl) {
        await syncZoneMapFromCloud();
      }

      const urls = Array.from(urlSet);
      if (urls.length === 0) {
        showBar("moldPhotoStatusBar", "ℹ️ 目前資料庫中尚無雲端木模照片可預載（廠房配置圖已同步確認）。", false);
        return;
      }

      const cache = await caches.open(PHOTO_CACHE_NAME);
      const total = urls.length;
      let cursor = 0;
      let done = 0;
      let downloaded = 0;
      let skipped = 0;
      let failed = 0;

      const updateProgress = () => {
        showBar(
          "moldPhotoStatusBar",
          `📥 正在離線預載木模照片：${done} / ${total} 張（新下載 ${downloaded}、已快取跳過 ${skipped}）...`,
          false
        );
      };
      updateProgress();

      const workerCount = Math.min(4, total);
      const workers = [];
      for (let w = 0; w < workerCount; w++) {
        workers.push((async () => {
          while (cursor < total) {
            const url = urls[cursor++];
            const status = await cacheSinglePhotoUrl(url, cache);
            if (status === "downloaded") downloaded++;
            else if (status === "cached") skipped++;
            else if (status === "failed") failed++;
            done++;
            if (done === total || done % 3 === 0) updateProgress();
          }
        })());
      }
      await Promise.all(workers);

      const failNote = failed > 0 ? `、失敗 ${failed} 張` : "";
      showBar(
        "moldPhotoStatusBar",
        `✅ 離線預載完成！共 ${total} 張木模照片已就緒（本次新下載 ${downloaded} 張、已快取跳過 ${skipped} 張${failNote}），進無網路區可直接查圖。`,
        failed > 0 && downloaded === 0 && skipped === 0
      );
    } catch (err) {
      showBar("moldPhotoStatusBar", "離線預載失敗：" + (err.message || err), true);
    } finally {
      isPreloadingPhotos = false;
      if (btn) btn.disabled = false;
    }
  };

  window.triggerMoldPartPhoto = function (moldId, partType) {
    if (!requirePhotoEditor()) return;
    state.activePhotoUploadTarget = { moldId, partType: partType === "lower" ? "lower" : "upper" };
    const input = document.getElementById("moldPartPhotoInput");
    input.value = "";
    input.click();
  };

  async function handleMoldPartPhotoSelected(e) {
    const file = e.target.files && e.target.files[0];
    const target = state.activePhotoUploadTarget;
    e.target.value = "";
    state.activePhotoUploadTarget = null;
    if (!file || !target) return;
    if (!requirePhotoEditor()) return;

    const partLabel = target.partType === "lower" ? "下模" : "上模";
    showBar("moldPhotoStatusBar", `⏳ 正在壓縮並儲存「${target.moldId}」${partLabel}照片...`, false);

    try {
      const compressed = await compressImageFile(file);
      const existing = await MoldDB.getMold(target.moldId);
      const updated = {
        ...(existing || {
          mold_id: target.moldId,
          client_name: "",
          part_name: "",
          default_zone: "",
          current_zone: "",
          status: "在庫",
          latest_photo_url: "",
          latest_photo_local: "",
          last_updated: "",
          last_note: ""
        }),
        upper_photo_local: target.partType === "upper" ? compressed.dataUrl : (existing ? existing.upper_photo_local : ""),
        lower_photo_local: target.partType === "lower" ? compressed.dataUrl : (existing ? existing.lower_photo_local : "")
      };
      await MoldDB.putMold(updated);

      const queueItem = {
        queue_id: `PHOTO-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
        mold_id: updated.mold_id,
        part_type: target.partType,
        photo_base64: compressed.dataUrl,
        action_time: formatTimestamp(),
        created_at: Date.now()
      };
      await MoldDB.addPendingMoldPhoto(queueItem);

      state.molds = await MoldDB.getAllMolds();
      state.pendingMoldPhotos = await MoldDB.getAllPendingMoldPhotos();
      updateTopModeAndBadges();
      renderMoldCatalog();

      showBar("moldPhotoStatusBar", `✅ 已儲存「${target.moldId}」${partLabel}照片（約 ${compressed.sizeKB} KB）。${isCloudReady() && navigator.onLine ? " 正在同步至雲端..." : " 離線已暫存於手機。"}`, false);

      if (isCloudReady() && navigator.onLine) {
        await syncPendingMoldPhotos(true);
      }
    } catch (err) {
      showBar("moldPhotoStatusBar", `${partLabel}照片儲存失敗：` + (err.message || err), true);
    }
  }

  async function syncPendingMoldPhotos(silent) {
    if (state.pendingMoldPhotos.length === 0) return;
    if (!isCloudReady() || !navigator.onLine) return;
    if (!canEditMoldPhotos()) return;

    const cfg = getConfig();
    const queue = [...state.pendingMoldPhotos];
    let syncedCount = 0;

    try {
      for (let i = 0; i < queue.length; i++) {
        const it = queue[i];
        const partLabel = it.part_type === "lower" ? "下模" : "上模";
        showBar("moldPhotoStatusBar", `☁️ 正在上傳「${it.mold_id}」${partLabel}照片（${i + 1}/${queue.length}）...`, false);

        const res = await fetch(cfg.gasUrl, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({
            action: "uploadMoldPartPhoto",
            passcode: cfg.passcode,
            client_id: getClientId(),
            items: [it]
          })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "雲端照片上傳失敗");

        const info = data.photo_urls && data.photo_urls[it.queue_id];
        if (info && info.photo_url) {
          const existing = await MoldDB.getMold(it.mold_id);
          if (existing) {
            if (it.part_type === "lower") existing.lower_photo_url = info.photo_url;
            else existing.upper_photo_url = info.photo_url;
            await MoldDB.putMold(existing);
          }
        }

        await MoldDB.deletePendingMoldPhoto(it.queue_id);
        syncedCount++;
        state.pendingMoldPhotos = await MoldDB.getAllPendingMoldPhotos();
        updateTopModeAndBadges();
      }

      state.molds = await MoldDB.getAllMolds();
      renderMoldCatalog();
      showBar("moldPhotoStatusBar", `✅ 已成功同步 ${syncedCount} 張上下模照片至雲端！`, false);
    } catch (err) {
      if (!silent) {
        showBar("moldPhotoStatusBar", `⚠️ 上下模照片同步中止（已傳 ${syncedCount} 張）：${err.message || err}`, true);
      }
    }
  }

  window.syncAllPending = async function (silent) {
    if (state.pendingCheckIns.length > 0) {
      await syncPendingCheckIns(silent);
    }
    if (state.pendingMoldPhotos.length > 0) {
      await syncPendingMoldPhotos(silent);
    }
  };

  // ====== 模組 3：唯讀四欄對齊清冊（直接抓取木模資料）＋ 木模資料維護與上傳 ======
  function renderViewerMasterList() {
    const countEl = document.getElementById("masterCount");
    if (countEl) countEl.textContent = state.molds.length;

    const listEl = document.getElementById("viewerMasterList");
    const filterEl = document.getElementById("viewerMasterFilter");
    const moreBtn = document.getElementById("viewerMasterMoreBtn");
    if (!listEl) return;

    const kw = filterEl ? filterEl.value.trim().toUpperCase() : "";
    const sorted = [...state.molds].sort(MoldOCR.compareMoldsMasterOrder);
    const filtered = kw
      ? sorted.filter((m) =>
          `${m.client_name} ${m.mold_id} ${m.weight || ""} ${m.current_zone} ${m.default_zone}`.toUpperCase().includes(kw)
        )
      : sorted;

    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="empty-msg" style="padding:12px;">查無符合「${escapeHtml(kw)}」的木模資料</div>`;
      if (moreBtn) moreBtn.style.display = "none";
      return;
    }

    const slice = filtered.slice(0, state.viewerMasterVisibleCount);
    listEl.innerHTML = slice.map((m) => {
      const client = m.client_name || "未填客戶";
      const weight = m.weight || "-";
      const zone = m.current_zone || m.default_zone || "未填區域";
      return `
        <div class="master-grid-row" role="row">
          <span class="mg-client" title="${escapeHtml(client)}">${escapeHtml(client)}</span>
          <span class="mg-code">${escapeHtml(m.mold_id)}</span>
          <span class="mg-weight">${escapeHtml(weight)}</span>
          <span class="mg-zone" title="${escapeHtml(zone)}">${escapeHtml(zone)}</span>
        </div>
      `;
    }).join("");

    if (moreBtn) {
      const remaining = filtered.length - state.viewerMasterVisibleCount;
      moreBtn.style.display = remaining > 0 ? "block" : "none";
      if (remaining > 0) {
        moreBtn.textContent = `顯示更多清冊（尚餘 ${remaining} 筆）`;
      }
    }
  }

  window.loadMoreViewerMaster = function () {
    state.viewerMasterVisibleCount += 100;
    renderViewerMasterList();
  };

  // ====== 管理者：單筆木模新增／編輯彈窗（位於木模資料分頁） ======
  window.openEditMoldModal = function (moldId) {
    if (!requireAdmin()) return;
    hideBar("editMoldStatusBar");
    const idInput = document.getElementById("editMoldId");
    const clientInput = document.getElementById("editMoldClient");
    const partInput = document.getElementById("editMoldPart");
    const weightInput = document.getElementById("editMoldWeight");
    const zoneInput = document.getElementById("editMoldZone");
    const titleEl = document.getElementById("editMoldModalTitle");

    const key = String(moldId || "").trim().toUpperCase();
    const existing = key ? state.molds.find((m) => m.mold_id_key === key) : null;

    if (existing) {
      state.editingMoldKey = existing.mold_id_key;
      titleEl.textContent = "✏️ 編輯木模資料";
      idInput.value = existing.mold_id;
      idInput.disabled = true;
      clientInput.value = existing.client_name || "";
      partInput.value = existing.part_name || "";
      weightInput.value = existing.weight || "";
      zoneInput.value = existing.default_zone || existing.current_zone || "";
    } else {
      state.editingMoldKey = "";
      titleEl.textContent = "➕ 新增木模資料";
      idInput.value = "";
      idInput.disabled = false;
      clientInput.value = "";
      partInput.value = "";
      weightInput.value = "";
      zoneInput.value = "";
    }

    const modal = document.getElementById("editMoldModal");
    modal.classList.add("show");
    modal.setAttribute("aria-hidden", "false");
  };

  window.closeEditMoldModal = function () {
    const modal = document.getElementById("editMoldModal");
    if (!modal) return;
    modal.classList.remove("show");
    modal.setAttribute("aria-hidden", "true");
    state.editingMoldKey = "";
  };

  window.saveMoldModalEdit = async function () {
    if (!requireAdmin()) return;
    const idRaw = document.getElementById("editMoldId").value.trim();
    const clientName = document.getElementById("editMoldClient").value.trim();
    const partName = document.getElementById("editMoldPart").value.trim();
    const weightRaw = document.getElementById("editMoldWeight").value.trim();
    const defaultZone = document.getElementById("editMoldZone").value.trim();

    if (!idRaw || idRaw.length < 2) {
      showBar("editMoldStatusBar", "請輸入有效的料號（至少 2 碼）。", true);
      return;
    }

    const normWeight = weightRaw ? MoldOCR.formatWeightValue(weightRaw) : "";
    if (weightRaw && !normWeight) {
      showBar("editMoldStatusBar", "重量格式不正確，請輸入正數（如 99.6）或留空。", true);
      return;
    }

    const key = idRaw.toUpperCase();
    const existing = await MoldDB.getMold(key);
    if (!state.editingMoldKey && existing && existing.mold_id_key) {
      showBar("editMoldStatusBar", `料號「${idRaw}」已存在清冊中（若剛在試算表刪除過，請先點「🔄 更新資料」後再新增，或直接從下方點「✏️ 編輯」修改）。`, true);
      return;
    }

    const btn = document.getElementById("saveMoldEditBtn");
    btn.disabled = true;

    try {
      const oldDefZone = existing ? (existing.default_zone || "") : "";
      const oldCurZone = existing ? (existing.current_zone || "") : "";
      const nextCurZone = (!oldCurZone || oldCurZone === oldDefZone) ? defaultZone : oldCurZone;

      const updated = {
        ...(existing || {
          status: "在庫",
          latest_photo_url: "",
          latest_photo_local: "",
          upper_photo_url: "",
          upper_photo_local: "",
          lower_photo_url: "",
          lower_photo_local: "",
          last_updated: "",
          last_note: ""
        }),
        mold_id: existing ? existing.mold_id : idRaw,
        client_name: clientName,
        part_name: partName,
        weight: normWeight,
        default_zone: defaultZone,
        current_zone: nextCurZone
      };

      await MoldDB.putMold(updated);
      const today = getTodayDateStr();
      await MoldDB.setMeta("master_load_date", today);
      document.getElementById("masterDate").textContent = today;

      state.molds = await MoldDB.getAllMolds();
      state.masterIndex = MoldOCR.buildMasterIndex(state.molds);
      renderAll();

      let cloudMsg = "";
      if (isCloudReady() && navigator.onLine) {
        showBar("editMoldStatusBar", "☁️ 正在同步寫入 Google 試算表...", false);
        const cfg = getConfig();
        const res = await fetch(cfg.gasUrl, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({
            action: "updateMold",
            passcode: cfg.passcode,
            client_id: getClientId(),
            mold: {
              mold_id: updated.mold_id,
              client_name: updated.client_name,
              part_name: updated.part_name,
              weight: updated.weight,
              default_zone: updated.default_zone
            }
          })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "雲端寫入失敗");
        cloudMsg = "（已同步雲端）";
      }

      closeEditMoldModal();
      showBar("moldPhotoStatusBar", `✅ 已儲存「${updated.mold_id}」資料${cloudMsg}。`, false);
    } catch (err) {
      showBar("editMoldStatusBar", "本機已儲存，但雲端同步失敗：" + (err.message || err), true);
    } finally {
      btn.disabled = false;
    }
  };

  async function mergeNewMasterRecords(records) {
    if (!records || records.length === 0) {
      showImportStatus("沒有解析到可匯入的料號，請確認內容格式正確。", true);
      return { added: [], updatedWeights: 0, skipped: 0 };
    }

    const existingMap = new Map(state.molds.map((m) => [m.mold_id_key, m]));
    const toPutLocal = [];
    const toSendCloud = [];
    const addedIds = [];
    let updatedWeights = 0;
    let skipped = 0;

    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      const cleanId = String(rec.mold_id || "").replace(/[,，]/g, " ").trim();
      const key = cleanId.toUpperCase();
      if (!key || key.length < 2) continue;

      const normWeight = MoldOCR.formatWeightValue(rec.weight);
      const existing = existingMap.get(key);

      if (existing) {
        // 既有料號：安全補齊／更新重量，絕不覆蓋歸位區域與照片
        if (normWeight && existing.weight !== normWeight) {
          const patched = { ...existing, weight: normWeight };
          existingMap.set(key, patched);
          toPutLocal.push(patched);
          toSendCloud.push({ mold_id: existing.mold_id, weight: normWeight });
          updatedWeights++;
        } else {
          skipped++;
        }
        continue;
      }

      const zone = String(rec.default_zone || "").replace(/[,，]/g, " / ").trim();
      const newObj = {
        mold_id: cleanId,
        client_name: String(rec.client_name || "").replace(/[,，]/g, " ").trim(),
        part_name: String(rec.part_name || "").trim(),
        weight: normWeight,
        default_zone: zone,
        current_zone: zone,
        status: "在庫",
        latest_photo_url: "",
        last_updated: "",
        last_note: "",
        upper_photo_url: "",
        lower_photo_url: ""
      };
      existingMap.set(key, newObj);
      toPutLocal.push(newObj);
      toSendCloud.push(newObj);
      addedIds.push(cleanId);
    }

    const today = getTodayDateStr();
    if (toPutLocal.length > 0) {
      await MoldDB.putManyMolds(toPutLocal);
      state.molds = await MoldDB.getAllMolds();
      state.masterIndex = MoldOCR.buildMasterIndex(state.molds);
      renderViewerMasterList();
      populateCatalogFilters();
      renderMoldCatalog();
    }

    await MoldDB.setMeta("master_load_date", today);
    document.getElementById("masterDate").textContent = today;

    // 若已連雲端且在線上，一併同步新料號與補齊之 D 欄重量至雲端 Molds
    let cloudNote = "";
    if (toSendCloud.length > 0 && isCloudReady() && navigator.onLine) {
      try {
        showImportStatus(`☁️ 正在同步 ${toSendCloud.length} 筆資料至 Google 試算表...`, false);
        const cfg = getConfig();
        const res = await fetch(cfg.gasUrl, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({
            action: "importNewMolds",
            passcode: cfg.passcode,
            client_id: getClientId(),
            backfill_weights: true,
            molds: toSendCloud
          })
        });
        const data = await res.json();
        if (data.success) {
          cloudNote = `（雲端新增 ${data.added || 0} 筆、補齊重量 ${data.updated_weights || 0} 筆）`;
        } else {
          cloudNote = `（雲端回覆：${data.error || "失敗"}）`;
        }
      } catch (e) {
        cloudNote = "（本機已儲存，雲端同步稍後重試）";
      }
    }

    const preview = addedIds.slice(0, 15).join("、") + (addedIds.length > 15 ? `…等 ${addedIds.length} 筆` : "");
    let msg = "";
    if (addedIds.length > 0 || updatedWeights > 0) {
      msg = `✅ 處理完成（${today}）：新增 ${addedIds.length} 筆、補齊重量 ${updatedWeights} 筆、略過無異動 ${skipped} 筆。${cloudNote}`;
      if (addedIds.length > 0) msg += `\n新增料號：${preview}`;
    } else {
      msg = `✅ 核對完成（${today}）：沒有新料號或需補齊的重量（略過已存在 ${skipped} 筆）。`;
    }
    showImportStatus(msg, false);
    return { added: addedIds, updatedWeights, skipped };
  }

  function handleMasterFileImport(e) {
    if (!requireAdmin()) { e.target.value = ""; return; }
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const name = (file.name || "").toLowerCase();

    if (name.endsWith(".csv") || name.endsWith(".txt")) {
      const r = new FileReader();
      r.onload = async (ev) => {
        try {
          const rows = MoldOCR.parseDelimitedText(ev.target.result);
          const records = MoldOCR.extractImportRecordsFromRows(rows);
          await mergeNewMasterRecords(records);
        } catch (err) {
          showImportStatus("讀取檔案失敗：" + (err.message || err), true);
        }
      };
      r.readAsText(file, "utf-8");
    } else {
      if (typeof XLSX === "undefined") {
        showImportStatus("無法載入 Excel 解析元件（離線時請改用複製貼上或 .csv 檔匯入）。", true);
        e.target.value = "";
        return;
      }
      const r = new FileReader();
      r.onload = async (ev) => {
        try {
          const wb = XLSX.read(new Uint8Array(ev.target.result), { type: "array" });
          const ws = wb.Sheets[wb.SheetNames[0]];
          const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" });
          const records = MoldOCR.extractImportRecordsFromRows(rows);
          await mergeNewMasterRecords(records);
        } catch (err) {
          showImportStatus("解析 Excel 失敗：" + (err.message || err), true);
        }
      };
      r.readAsArrayBuffer(file);
    }
    e.target.value = "";
  }

  window.exportMasterCsv = function () {
    if (!requireAdmin()) return;
    if (state.molds.length === 0) {
      showImportStatus("目前清冊是空的，無法匯出。", true);
      return;
    }

    const sorted = [...state.molds].sort(MoldOCR.compareMoldsMasterOrder);
    const dateTag = (document.getElementById("masterDate").textContent || getTodayDateStr()).trim();
    const headers = [
      "mold_id", "client_name", "part_name", "weight",
      "default_zone", "current_zone", "status",
      "latest_photo_url", "last_updated", "last_note",
      "upper_photo_url", "lower_photo_url"
    ];

    // 優先匯出真正的 Excel (.xlsx)：所有料號／文字欄鎖定為「文字格式 (@)」，Excel 開啟與編輯 0705、0911 絕不吃掉開頭 0
    if (typeof XLSX !== "undefined") {
      const ws = {};
      for (let c = 0; c < headers.length; c++) {
        const addr = XLSX.utils.encode_cell({ r: 0, c });
        ws[addr] = { t: "s", v: headers[c], z: "@" };
      }

      for (let i = 0; i < sorted.length; i++) {
        const m = sorted[i];
        const r = i + 1;
        const vals = [
          String(m.mold_id || ""),
          String(m.client_name || ""),
          String(m.part_name || ""),
          String(m.weight || ""),
          String(m.default_zone || ""),
          String(m.current_zone || m.default_zone || ""),
          String(m.status || "在庫"),
          String(m.latest_photo_url || ""),
          String(m.last_updated || ""),
          String(m.last_note || ""),
          String(m.upper_photo_url || ""),
          String(m.lower_photo_url || "")
        ];

        for (let c = 0; c < vals.length; c++) {
          const addr = XLSX.utils.encode_cell({ r, c });
          if (c === 3 && vals[c] !== "") {
            const wNum = Number(vals[c]);
            ws[addr] = (!isNaN(wNum) && isFinite(wNum) && wNum > 0)
              ? { t: "n", v: wNum }
              : { t: "s", v: vals[c], z: "@" };
          } else {
            ws[addr] = { t: "s", v: vals[c], z: "@" };
          }
        }
      }

      ws["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: sorted.length, c: headers.length - 1 } });
      ws["!cols"] = [
        { wch: 22 }, { wch: 14 }, { wch: 28 }, { wch: 10 },
        { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 26 },
        { wch: 20 }, { wch: 18 }, { wch: 26 }, { wch: 26 }
      ];

      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Molds");
      const fileName = `廠內木模定位資料庫_Molds_${dateTag}.xlsx`;
      XLSX.writeFile(wb, fileName);
      showImportStatus(`已匯出完整 12 欄 Excel 檔（共 ${sorted.length} 筆，${fileName}；料號已鎖定文字格式，0705／0911 不會變動）。`, false);
      return;
    }

    // 離線且未快取 Excel 套件時的備援 CSV 匯出
    const escCsv = (s) => {
      const str = String(s == null ? "" : s);
      return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, "\"\"")}"` : str;
    };
    const lines = [headers.join(",")];
    for (let i = 0; i < sorted.length; i++) {
      const m = sorted[i];
      lines.push([
        escCsv(m.mold_id),
        escCsv(m.client_name || ""),
        escCsv(m.part_name || ""),
        escCsv(m.weight || ""),
        escCsv(m.default_zone || ""),
        escCsv(m.current_zone || m.default_zone || ""),
        escCsv(m.status || "在庫"),
        escCsv(m.latest_photo_url || ""),
        escCsv(m.last_updated || ""),
        escCsv(m.last_note || ""),
        escCsv(m.upper_photo_url || ""),
        escCsv(m.lower_photo_url || "")
      ].join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const fileName = `廠內木模定位資料庫_Molds_${dateTag}.csv`;
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showImportStatus(`離線備援：已匯出 12 欄 CSV（${fileName}；連網時會自動改匯出鎖定文字格式的 .xlsx）。`, false);
  };

  // 全螢幕即時紅框 OCR 鏡頭（原封不動保留既有體驗）
  window.openOcrCamera = async function () {
    hideBar("statusBar");
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showBar("statusBar", "無法開啟紅框鏡頭：瀏覽器需要透過 HTTPS 網址（或 localhost）才能存取相機。", true);
      return;
    }

    const openBtn = document.getElementById("openCameraBtn");
    const captureBtn = document.getElementById("captureBtn");
    const modal = document.getElementById("cameraModal");
    const video = document.getElementById("cameraVideo");

    openBtn.disabled = true;
    captureBtn.disabled = true;

    try {
      state.ocrCameraStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1920 },
          height: { ideal: 1080 }
        },
        audio: false
      });

      video.srcObject = state.ocrCameraStream;
      modal.classList.add("show");
      modal.setAttribute("aria-hidden", "false");
      document.body.style.overflow = "hidden";

      await new Promise((resolve) => {
        if (video.readyState >= 2 && video.videoWidth > 0) { resolve(); return; }
        const onReady = () => { video.removeEventListener("loadedmetadata", onReady); resolve(); };
        video.addEventListener("loadedmetadata", onReady);
      });

      try { await video.play(); } catch (e) {}
      captureBtn.disabled = false;
    } catch (err) {
      closeOcrCamera();
      let msg = "無法開啟鏡頭：" + (err.message || err);
      if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
        msg = "相機權限被拒絕，請在瀏覽器網址列允許相機權限後再試。";
      } else if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
        msg = "找不到可用的相機裝置，請確認裝置鏡頭正常。";
      } else if (err.name === "NotReadableError") {
        msg = "相機目前正被其他應用程式佔用，請關閉其他相機程式後再試。";
      }
      showBar("statusBar", msg, true);
    } finally {
      openBtn.disabled = false;
    }
  };

  window.closeOcrCamera = function () {
    const modal = document.getElementById("cameraModal");
    const video = document.getElementById("cameraVideo");
    if (state.ocrCameraStream) {
      state.ocrCameraStream.getTracks().forEach((t) => t.stop());
      state.ocrCameraStream = null;
    }
    video.srcObject = null;
    modal.classList.remove("show");
    modal.setAttribute("aria-hidden", "true");
    document.body.style.overflow = "";
  };

  window.captureOcrFromCamera = function () {
    const video = document.getElementById("cameraVideo");
    const guideBox = document.getElementById("cameraGuideBox");
    const captureBtn = document.getElementById("captureBtn");
    if (!video.videoWidth || !video.videoHeight) return;
    captureBtn.disabled = true;

    const { sx, sy, sw, sh } = MoldOCR.computeGuideCropInVideo(video, guideBox);
    const cropCanvas = document.createElement("canvas");
    cropCanvas.width = Math.max(1, Math.round(sw));
    cropCanvas.height = Math.max(1, Math.round(sh));
    cropCanvas.getContext("2d").drawImage(video, sx, sy, sw, sh, 0, 0, cropCanvas.width, cropCanvas.height);
    state.capturedCropCanvas = cropCanvas;

    closeOcrCamera();
    document.getElementById("resultCard").style.display = "none";
    hideBar("statusBar");
    runOcrScan();
  };

  async function runOcrScan() {
    if (!state.capturedCropCanvas) return;
    const openBtn = document.getElementById("openCameraBtn");
    openBtn.disabled = true;

    try {
      const { matches, debugCanvas, debugLog } = await MoldOCR.recognizeCropCanvas(
        state.capturedCropCanvas,
        state.masterIndex,
        (msg) => showBar("statusBar", msg, false)
      );

      hideBar("statusBar");
      const dbgWrap = document.getElementById("debugPreviewWrap");
      const dbgCanvas = document.getElementById("ocrDebugCanvas");
      dbgCanvas.width = debugCanvas.width;
      dbgCanvas.height = debugCanvas.height;
      dbgCanvas.getContext("2d").drawImage(debugCanvas, 0, 0);
      dbgWrap.classList.add("show");

      document.getElementById("rawTextOutput").textContent = debugLog || "（未辨識出任何文字）";
      state.currentOcrMatches = matches;
      const resultCard = document.getElementById("resultCard");
      resultCard.style.display = "block";
      renderOcrResults();
      resultCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (err) {
      showBar("statusBar", "辨識發生錯誤：" + (err.message || err), true);
    } finally {
      openBtn.disabled = false;
    }
  }

  function renderOcrResults() {
    const listEl = document.getElementById("resultList");
    const addAllBtn = document.getElementById("addAllBtn");

    if (state.currentOcrMatches.length === 0) {
      listEl.innerHTML = `<div class="empty-msg">沒有抓到符合格式的料號。<br>請重新點「開啟紅框鏡頭拍照」，將「產品代號」正下方料號對準紅框拍近一點再試一次。</div>`;
      addAllBtn.style.display = "none";
      return;
    }

    addAllBtn.style.display = state.currentOcrMatches.length > 1 ? "inline-flex" : "none";
    listEl.innerHTML = state.currentOcrMatches.map((m, idx) => {
      let tagHtml = "";
      let infoText = "清冊無此料號（仍可手動修改後加入）";
      if (m.type === "exact") {
        tagHtml = `<span class="tag tag-exact">✅ 完全符合清冊</span>`;
        infoText = `${escapeHtml(m.master.customer)} ｜ ${escapeHtml(m.master.zone)}`;
      } else if (m.type === "fuzzy") {
        tagHtml = `<span class="tag tag-fuzzy">🔧 已自動修正（相似度 ${m.score}%）</span>`;
        infoText = `原辨識「${escapeHtml(m.raw)}」→ ${escapeHtml(m.master.customer)} ｜ ${escapeHtml(m.master.zone)}`;
      } else {
        tagHtml = `<span class="tag tag-unknown">⚠️ 清冊查無此號</span>`;
      }

      return `
        <div class="result-item">
          <div class="result-head">
            ${tagHtml}
            <span style="font-size:0.86rem; color:#475569;">${infoText}</span>
          </div>
          <div class="result-edit-row">
            <input type="text" id="resInput_${idx}" value="${escapeHtml(m.suggested)}" />
            <button type="button" class="btn btn-success btn-sm" onclick="addFromOcrResult(${idx})">＋ 加入待找</button>
          </div>
        </div>
      `;
    }).join("");
  }

  window.addFromOcrResult = function (idx) {
    const code = document.getElementById("resInput_" + idx).value.trim().toUpperCase();
    if (code) addTodoItem(code);
  };

  window.addAllMatches = async function () {
    for (let i = 0; i < state.currentOcrMatches.length; i++) {
      const el = document.getElementById("resInput_" + i);
      if (el && el.value.trim()) {
        await addTodoItem(el.value.trim().toUpperCase(), true);
      }
    }
    renderTodos();
    updateTopModeAndBadges();
  };

  window.manualTodoLookup = function () {
    const input = document.getElementById("manualCodeInput");
    const raw = input.value.trim().toUpperCase();
    hideSuggestList("todoSuggestList");
    if (!raw) return;
    const m = MoldOCR.matchAgainstMaster(raw, state.masterIndex);
    if (m && m.type === "fuzzy") {
      const useFixed = confirm(`您輸入的是「${raw}」，清冊中最接近的是「${m.suggested}」（${m.master.customer}）。\n\n按「確定」加入修正後的正確料號；按「取消」保留原輸入。`);
      addTodoItem(useFixed ? m.suggested : raw);
    } else {
      addTodoItem(m ? m.suggested : raw);
    }
    input.value = "";
  };

  // 加入待找木模清單（自動預載並快取該木模之區域、備註與照片，進無網路區依然看得到照片）
  window.addTodoItem = async function (code, silent) {
    const cleanCode = String(code || "").trim().toUpperCase();
    if (!cleanCode) return;
    if (state.todos.some((t) => t.code.toUpperCase() === cleanCode && !t.done)) {
      if (!silent) alert(`「${cleanCode}」已經在待找清單中了！`);
      return;
    }

    const found = state.molds.find((m) => m.mold_id_key === cleanCode);
    const todo = {
      id: "TODO-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      code: found ? found.mold_id : cleanCode,
      customer: found ? (found.client_name || "未建檔客戶") : "未建檔客戶",
      weight: found ? (found.weight || "") : "",
      zone: found ? (found.current_zone || found.default_zone || "未知區域") : "未知區域",
      status: found ? (found.status || "在庫") : "",
      note: found ? (found.last_note || "") : "",
      photo: found ? (found.latest_photo_local || found.latest_photo_url || "") : "",
      time: getShortTimeStr(),
      done: false,
      verified: false,
      verified_time: "",
      created_at: Date.now()
    };

    // 若目前在線上，背景順手將該料號的歸位照與上／下模照片一併寫入持久快取供無網路查閱
    if (navigator.onLine) {
      preloadUrlsInBackground([
        todo.photo,
        found ? found.upper_photo_url : "",
        found ? found.lower_photo_url : ""
      ]);
    }

    await MoldDB.putTodo(todo);
    state.todos = await MoldDB.getAllTodos();
    if (!silent) {
      renderTodos();
      updateTopModeAndBadges();
    }
  };

  window.toggleAllowUnverifiedTodo = async function (checked) {
    if (!requireAdmin()) {
      syncAllowUnverifiedPolicyUI();
      return;
    }
    const nextVal = !!checked;
    const prevVal = !!state.allowUnverifiedTodoActions;
    const chk = document.getElementById("cfgAllowUnverifiedTodo");

    state.allowUnverifiedTodoActions = nextVal;
    await MoldDB.setMeta("allow_unverified_todo_actions", nextVal);
    syncAllowUnverifiedPolicyUI();
    renderTodos();
    updateTopModeAndBadges();

    if (isCloudReady() && navigator.onLine) {
      if (chk) chk.disabled = true;
      showBar("authStatusBar", "☁️ 正在同步全廠權限開關至 Google 試算表...", false);
      try {
        const cfg = getConfig();
        const res = await fetch(cfg.gasUrl, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({
            action: "updateConfig",
            passcode: cfg.passcode,
            client_id: getClientId(),
            allow_unverified_todo_actions: nextVal
          })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "雲端寫入開關失敗");
        showBar(
          "authStatusBar",
          nextVal
            ? "✅ 已同步全廠設定：開放一般人員未驗證也可手動打勾、刪除與清空。"
            : "✅ 已同步全廠設定：恢復嚴格驗證模式（未掃 QR 不可手動打勾與刪除）。",
          false
        );
      } catch (err) {
        state.allowUnverifiedTodoActions = prevVal;
        await MoldDB.setMeta("allow_unverified_todo_actions", prevVal);
        syncAllowUnverifiedPolicyUI();
        renderTodos();
        updateTopModeAndBadges();
        showBar("authStatusBar", "雲端同步開關失敗（請確認已更新新版 Code.gs）：" + (err.message || err), true);
      } finally {
        if (chk) chk.disabled = false;
      }
    } else {
      showBar(
        "authStatusBar",
        nextVal
          ? "✅ 本機已開啟：允許一般人員未驗證也可手動打勾、刪除與清空。"
          : "✅ 本機已關閉：恢復嚴格驗證模式（未掃 QR 不可手動打勾與刪除）。",
        false
      );
    }
  };

  window.toggleTodo = async function (id) {
    if (!state.allowUnverifiedTodoActions) return;
    const item = state.todos.find((t) => t.id === id);
    if (!item || item.verified) return;
    item.done = !item.done;
    await MoldDB.putTodo(item);
    state.todos = await MoldDB.getAllTodos();
    renderTodos();
    updateTopModeAndBadges();
  };

  window.deleteTodo = async function (id, forceAdmin) {
    const item = state.todos.find((t) => t.id === id);
    if (!item) return;

    if (!item.verified && !state.allowUnverifiedTodoActions) {
      if (!isAdmin() || !forceAdmin) {
        showBar("todoVerifyStatusBar", `🔒 「${item.code}」尚未通過 QR Code 驗證，無法刪除！請先掃描木模鋁牌驗證。`, true);
        return;
      }
      if (!confirm(`⚠️「${item.code}」尚未通過 QR Code 驗證。\n確定要以管理者權限強制刪除嗎？（例如無鋁牌／誤加）`)) {
        return;
      }
    }

    await MoldDB.deleteTodo(id);
    state.todos = await MoldDB.getAllTodos();
    renderTodos();
    updateTopModeAndBadges();
  };

  window.clearTodos = async function () {
    if (state.todos.length === 0) return;

    // 開關開啟時：一般人員也可直接確認清空全部待找項目
    if (state.allowUnverifiedTodoActions) {
      if (!confirm(`確定要清空全部 ${state.todos.length} 筆待找木模清單嗎？`)) return;
      await MoldDB.clearTodos();
      state.todos = [];
      renderTodos();
      updateTopModeAndBadges();
      showBar("todoVerifyStatusBar", "✅ 已清空全部待找木模項目。", false);
      return;
    }

    const verifiedItems = state.todos.filter((t) => !!t.verified);
    const unverifiedCount = state.todos.length - verifiedItems.length;

    if (verifiedItems.length > 0) {
      const msg = unverifiedCount > 0
        ? `確定要清除 ${verifiedItems.length} 筆已驗證項目嗎？（尚有 ${unverifiedCount} 筆未驗證項目將會保留）`
        : `確定要清空全部 ${verifiedItems.length} 筆已驗證項目嗎？`;
      if (!confirm(msg)) return;
      for (let i = 0; i < verifiedItems.length; i++) {
        await MoldDB.deleteTodo(verifiedItems[i].id);
      }
      state.todos = await MoldDB.getAllTodos();
      renderTodos();
      updateTopModeAndBadges();
      showBar(
        "todoVerifyStatusBar",
        unverifiedCount > 0
          ? `✅ 已清除 ${verifiedItems.length} 筆已驗證項目，保留 ${unverifiedCount} 筆尚未驗證項目。`
          : `✅ 已清空 ${verifiedItems.length} 筆已驗證項目。`,
        false
      );
      return;
    }

    // 全部皆未驗證
    if (!isAdmin()) {
      showBar("todoVerifyStatusBar", `🔒 目前 ${unverifiedCount} 筆項目皆尚未完成 QR Code 驗證，無法清空！請先掃碼驗證。`, true);
      return;
    }
    if (!confirm(`⚠️ 清單中 ${unverifiedCount} 筆皆尚未通過 QR Code 驗證。\n確定要以管理者權限強制清空全部項目嗎？`)) {
      return;
    }
    await MoldDB.clearTodos();
    state.todos = [];
    renderTodos();
    updateTopModeAndBadges();
    showBar("todoVerifyStatusBar", `✅ 已由管理者強制清空 ${unverifiedCount} 筆未驗證項目。`, false);
  };

  function renderTodos() {
    document.getElementById("todoCount").textContent = state.todos.length;
    const el = document.getElementById("todoList");
    if (state.todos.length === 0) {
      el.innerHTML = `<div class="empty-msg">尚未加入任何待找木模</div>`;
      return;
    }
    const adminMode = isAdmin();
    const allowManual = !!state.allowUnverifiedTodoActions;
    el.innerHTML = state.todos.map((t) => {
      const isVerified = !!t.verified;
      const isChecked = isVerified || (allowManual && !!t.done);
      const thumbHtml = t.photo
        ? `<img class="todo-thumb" src="${escapeHtml(t.photo)}" alt="${escapeHtml(t.code)}" onclick="openLightbox('${escapeHtml(t.photo).replace(/'/g, "\\'")}', '${escapeHtml(t.code)}（${escapeHtml(t.zone)}）')" />`
        : "";
      const noteHtml = t.note ? `<div class="mold-note" style="margin-top:4px;">📝 ${escapeHtml(t.note)}</div>` : "";
      const weightPart = t.weight ? ` ｜ ${escapeHtml(t.weight)} kg` : "";
      const safeTodoId = escapeHtml(t.id).replace(/'/g, "\\'");

      const verifyBadgeHtml = isVerified
        ? `<span class="todo-badge-verified">✅ 已驗證${t.verified_time ? " " + escapeHtml(t.verified_time) : ""}</span>`
        : (allowManual && t.done
          ? `<span class="todo-badge-manual">已手動勾選</span>`
          : `<span class="todo-badge-unverified">待掃 QR 驗證</span>`);

      const checkboxHtml = (!isVerified && allowManual)
        ? `<input type="checkbox" ${t.done ? "checked" : ""} onchange="toggleTodo('${safeTodoId}')" aria-label="手動勾選狀態" style="cursor:pointer;" />`
        : `<input type="checkbox" ${isVerified ? "checked" : ""} disabled aria-label="QR 驗證狀態" />`;

      let actionsHtml = "";
      if (isVerified) {
        actionsHtml = `
          <div class="todo-actions">
            <button type="button" class="btn btn-outline btn-sm" onclick="deleteTodo('${safeTodoId}')">刪除</button>
          </div>
        `;
      } else {
        let delBtnHtml = "";
        if (allowManual) {
          delBtnHtml = `<button type="button" class="btn btn-outline btn-sm" onclick="deleteTodo('${safeTodoId}')">刪除</button>`;
        } else if (adminMode) {
          delBtnHtml = `<button type="button" class="btn btn-danger-outline btn-sm" onclick="deleteTodo('${safeTodoId}', true)">強制刪除</button>`;
        } else {
          delBtnHtml = `<button type="button" class="btn btn-sm btn-locked-del" disabled title="須先掃描 QR Code 驗證成功才可刪除">🔒 刪除</button>`;
        }
        actionsHtml = `
          <div class="todo-actions">
            <button type="button" class="btn btn-primary btn-sm" onclick="openQrScanner('verify-one', '${safeTodoId}')">📷 驗證</button>
            ${delBtnHtml}
          </div>
        `;
      }

      return `
        <div class="todo-item ${isChecked ? "todo-done" : ""}" data-todo-id="${escapeHtml(t.id)}" data-verified="${isVerified ? "1" : "0"}">
          <div class="todo-left">
            ${checkboxHtml}
            <div style="min-width:0; flex:1;">
              <div class="todo-code">${escapeHtml(t.code)}</div>
              <div class="todo-meta">${escapeHtml(t.customer)}${weightPart} ｜ <b>${escapeHtml(t.zone)}</b> ｜ ${escapeHtml(t.time)}</div>
              <div class="todo-verify-row">${verifyBadgeHtml}</div>
              ${noteHtml}
            </div>
          </div>
          ${thumbHtml}
          ${actionsHtml}
        </div>
      `;
    }).join("");
  }

  // ====== 全螢幕雙指縮放照片檢視器 ======
  let lbScale = 1, lbTx = 0, lbTy = 0;
  let pinchStartDist = 0, pinchStartScale = 1;
  let panStartX = 0, panStartY = 0, panStartTx = 0, panStartTy = 0;

  function applyLightboxTransform() {
    const img = document.getElementById("lightboxImg");
    img.style.transform = `translate(${lbTx}px, ${lbTy}px) scale(${lbScale})`;
  }

  window.openLightbox = function (src, title) {
    if (!src) return;
    document.getElementById("lightboxImg").src = src;
    document.getElementById("lightboxTitle").textContent = title || "木模照片";
    resetLightboxZoom();
    const lb = document.getElementById("photoLightbox");
    lb.classList.add("show");
    lb.setAttribute("aria-hidden", "false");
  };

  window.closeLightbox = function () {
    const lb = document.getElementById("photoLightbox");
    lb.classList.remove("show");
    lb.setAttribute("aria-hidden", "true");
  };

  window.resetLightboxZoom = function () {
    lbScale = 1; lbTx = 0; lbTy = 0;
    applyLightboxTransform();
  };

  function setupLightboxGestures() {
    const stage = document.getElementById("lightboxStage");
    let lastTap = 0;

    stage.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) {
        pinchStartDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        pinchStartScale = lbScale;
      } else if (e.touches.length === 1) {
        const now = Date.now();
        if (now - lastTap < 280) {
          lbScale = lbScale > 1.2 ? 1 : 2.5;
          if (lbScale === 1) { lbTx = 0; lbTy = 0; }
          applyLightboxTransform();
        }
        lastTap = now;
        panStartX = e.touches[0].clientX;
        panStartY = e.touches[0].clientY;
        panStartTx = lbTx;
        panStartTy = lbTy;
      }
    }, { passive: true });

    stage.addEventListener("touchmove", (e) => {
      if (e.touches.length === 2 && pinchStartDist > 0) {
        e.preventDefault();
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        lbScale = Math.max(1, Math.min(5, pinchStartScale * (dist / pinchStartDist)));
        if (lbScale === 1) { lbTx = 0; lbTy = 0; }
        applyLightboxTransform();
      } else if (e.touches.length === 1 && lbScale > 1.05) {
        e.preventDefault();
        lbTx = panStartTx + (e.touches[0].clientX - panStartX);
        lbTy = panStartTy + (e.touches[0].clientY - panStartY);
        applyLightboxTransform();
      }
    }, { passive: false });

    // 桌機滾輪縮放支援
    stage.addEventListener("wheel", (e) => {
      e.preventDefault();
      lbScale = Math.max(1, Math.min(5, lbScale + (e.deltaY < 0 ? 0.35 : -0.35)));
      if (lbScale === 1) { lbTx = 0; lbTy = 0; }
      applyLightboxTransform();
    }, { passive: false });
  }

  // ====== 提示訊息列 ======
  function showBar(id, msg, isError) {
    const bar = document.getElementById(id);
    if (!bar) return;
    bar.textContent = msg;
    bar.className = "status-bar show" + (isError ? " error" : "");
  }

  function hideBar(id) {
    const bar = document.getElementById(id);
    if (!bar) return;
    bar.className = "status-bar";
  }

  function showImportStatus(msg, isError) {
    const el = document.getElementById("importStatus");
    if (!el) return;
    el.textContent = msg;
    el.className = "import-status show" + (isError ? " error" : "");
  }

  // 匯出供測試檢視
  window.__MOLD_APP__ = { state, composeZonePair, syncPendingCheckIns, syncMoldsFromCloud, syncZoneMapFromCloud, processTodoQrScan };
})();
