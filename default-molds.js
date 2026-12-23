// 雲端同步版（公開部署用，不含任何廠內木模清冊與客戶資料）
// 現場手機登入密碼後，會自動由 Google Sheets 同步全部木模資料並離線快取於手機本機 IndexedDB。
window.DEFAULT_MASTER_DATE = "";
window.DEFAULT_ZONES = ["A1", "A2", "B1", "B2", "C1", "C2", "D1", "D2", "E1", "E2", "散客共用區", "緩衝／封存區"];
window.DEFAULT_MOLDS_RAW = [];
window.getDefaultMolds = function() {
  return [];
};
