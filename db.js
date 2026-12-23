/**
 * IndexedDB 離線資料庫封裝 (db.js)
 * 儲存：
 * - molds: 木模主檔清冊（1,751 筆內建 + 雲端同步 + ERP 增量追加）
 * - pending_checkins: 離線歸位暫存佇列（含壓縮後的照片 Base64）
 * - todo_list: 待找木模清單（含離線快取的照片 DataURL、區域、備註與勾選狀態）
 * - meta: 系統中繼資料（載入日期、上次雲端同步時間、區域清單等）
 */
(function (global) {
  const DB_NAME = "MoldManagerDB";
  const DB_VERSION = 2;
  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains("molds")) {
          const store = db.createObjectStore("molds", { keyPath: "mold_id_key" });
          store.createIndex("client_name", "client_name", { unique: false });
          store.createIndex("status", "status", { unique: false });
        }
        if (!db.objectStoreNames.contains("pending_checkins")) {
          db.createObjectStore("pending_checkins", { keyPath: "log_id" });
        }
        if (!db.objectStoreNames.contains("pending_mold_photos")) {
          db.createObjectStore("pending_mold_photos", { keyPath: "queue_id" });
        }
        if (!db.objectStoreNames.contains("todo_list")) {
          db.createObjectStore("todo_list", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function runTx(storeName, mode, fn) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let result;
      try {
        result = fn(store, tx);
      } catch (err) {
        reject(err);
        return;
      }
      tx.oncomplete = () => {
        if (result && typeof result === "object" && "result" in result) {
          resolve(result.result);
        } else {
          resolve(result);
        }
      };
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
    }));
  }

  function normalizeMoldRecord(item) {
    const id = String(item.mold_id || "").trim();
    const defZone = String(item.default_zone || "").trim();
    const curZone = String(item.current_zone || defZone || "").trim();
    return {
      mold_id_key: id.toUpperCase(),
      mold_id: id,
      client_name: String(item.client_name || "").trim(),
      part_name: String(item.part_name || "").trim(),
      weight: String(item.weight != null ? item.weight : "").trim(),
      default_zone: defZone,
      current_zone: curZone,
      status: String(item.status || "在庫").trim() || "在庫",
      latest_photo_url: String(item.latest_photo_url || "").trim(),
      latest_photo_local: String(item.latest_photo_local || "").trim(),
      upper_photo_url: String(item.upper_photo_url || "").trim(),
      upper_photo_local: String(item.upper_photo_local || "").trim(),
      lower_photo_url: String(item.lower_photo_url || "").trim(),
      lower_photo_local: String(item.lower_photo_local || "").trim(),
      last_updated: String(item.last_updated || "").trim(),
      last_note: String(item.last_note || "").trim()
    };
  }

  const MoldDB = {
    async getMeta(key, fallback) {
      const rec = await runTx("meta", "readonly", (s) => s.get(key));
      return rec && rec.value !== undefined ? rec.value : fallback;
    },

    async setMeta(key, value) {
      await runTx("meta", "readwrite", (s) => s.put({ key, value }));
    },

    async getAllMolds() {
      const list = await runTx("molds", "readonly", (s) => s.getAll());
      return list || [];
    },

    async getMold(moldId) {
      const key = String(moldId || "").trim().toUpperCase();
      if (!key) return null;
      return runTx("molds", "readonly", (s) => s.get(key));
    },

    async putMold(item) {
      const norm = normalizeMoldRecord(item);
      if (!norm.mold_id_key) return;
      await runTx("molds", "readwrite", (s) => s.put(norm));
      return norm;
    },

    async putManyMolds(items) {
      if (!Array.isArray(items) || items.length === 0) return;
      await runTx("molds", "readwrite", (s) => {
        for (let i = 0; i < items.length; i++) {
          const norm = normalizeMoldRecord(items[i]);
          if (norm.mold_id_key) s.put(norm);
        }
      });
    },

    async replaceAllMolds(items) {
      await runTx("molds", "readwrite", (s) => {
        s.clear();
        for (let i = 0; i < items.length; i++) {
          const norm = normalizeMoldRecord(items[i]);
          if (norm.mold_id_key) s.put(norm);
        }
      });
    },

    // 待上傳歸位佇列
    async getAllPendingCheckIns() {
      const list = await runTx("pending_checkins", "readonly", (s) => s.getAll());
      return (list || []).sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
    },

    async addPendingCheckIn(record) {
      await runTx("pending_checkins", "readwrite", (s) => s.put(record));
    },

    async deletePendingCheckIn(logId) {
      await runTx("pending_checkins", "readwrite", (s) => s.delete(logId));
    },

    // 待上傳「木模資料上下模照片」佇列（與歸位照片完全獨立）
    async getAllPendingMoldPhotos() {
      const list = await runTx("pending_mold_photos", "readonly", (s) => s.getAll());
      return (list || []).sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
    },

    async addPendingMoldPhoto(item) {
      await runTx("pending_mold_photos", "readwrite", (s) => s.put(item));
    },

    async deletePendingMoldPhoto(queueId) {
      await runTx("pending_mold_photos", "readwrite", (s) => s.delete(queueId));
    },

    // 待找木模清單
    async getAllTodos() {
      const list = await runTx("todo_list", "readonly", (s) => s.getAll());
      return (list || []).sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    },

    async putTodo(item) {
      await runTx("todo_list", "readwrite", (s) => s.put(item));
    },

    async deleteTodo(id) {
      await runTx("todo_list", "readwrite", (s) => s.delete(id));
    },

    async clearTodos() {
      await runTx("todo_list", "readwrite", (s) => s.clear());
    }
  };

  global.MoldDB = MoldDB;
})(window);
