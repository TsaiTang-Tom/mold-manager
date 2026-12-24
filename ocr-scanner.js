/**
 * 派工單紅框 OCR 掃描、料號規則引擎、模糊比對與 ERP 增量解析模組 (ocr-scanner.js)
 * 完整保留原已驗證通過之點陣字除表格線 OCR 主題程式，並新增支援 C1-6 區碼＋柱號過濾。
 */
(function (global) {
  // ====== 料號字元正規化與規則工具（依本廠 A 欄 6 大類規則＋派工單格式設計） ======
  const MATERIAL_GRADE_RE = /^FCD?\d{2,3}$/;
  const DATE_LIKE_RE = /^(19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}$/;
  const ROC_DATE_RE = /^1\d{2}[-./](0?[1-9]|1[0-2])[-./](0?[1-9]|[12]\d|3[01])$/;
  const ORDER_NO_RE = /^1\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{4}$/;
  const PHONE_RE = /^(0\d{1,2}-\d{6,8}|09\d{8})$/;
  const PRINTER_CODE_RE = /^KA\d{6}$/;
  const ZONE_LIKE_RE = /^[A-Z][12]?-(?:\d{1,2}|910|1011|1112|1213|1314|1415|1516)\.?$/; // 涵蓋 E-8、C1-67、C1-910～C1-1516（區碼＋柱號）
  const YEAR_ONLY_RE = /^(199\d|20[0-3]\d)$/;
  const LABEL_NOISE_RE = /^(QTY|PCS|PAGE|NO|TEL|FAX|TOTAL|DATE|KG)\d+$/;

  const CONFUSABLE_PAIRS = new Set([
    "5S", "S5", "0O", "O0", "0D", "D0", "OD", "DO", "0Q", "Q0", "OQ", "QO",
    "1I", "I1", "1L", "L1", "IL", "LI", "8B", "B8", "2Z", "Z2", "6G", "G6",
    "UV", "VU", "CG", "GC"
  ]);

  const EXCLUDE_IMPORT_CODES = new Set(["1", "Z", "99", "00000", "不良扣款"]);
  const IMPORT_HEADER_SET = new Set(["料號", "產品料號", "產品代號", "品號", "MOLD_ID", "CODE"]);
  const ERP_ROW_DATE_RE = /^(19|20)\d{2}[./-]\d{1,2}[./-]\d{1,2}$|^1\d{2}[./-]\d{1,2}[./-]\d{1,2}$/;

  function normalizePartSymbols(str) {
    return String(str || "")
      .toUpperCase()
      .replace(/[—–−‐‑‒―~_]/g, "-")
      .replace(/[×✕✖]/g, "*")
      .replace(/（/g, "(")
      .replace(/）/g, ")")
      .replace(/\s*-\s*/g, "-");
  }

  function extractAsciiCore(code) {
    let s = normalizePartSymbols(code);
    s = s.replace(/\([^)]*[\u4e00-\u9fff][^)]*\)/g, " ");
    s = s.replace(/[^A-Z0-9\-\*\.\(\)\s]/g, " ");
    s = s.replace(/\s+/g, " ").trim().replace(/^[-\.]+|[-\.]+$/g, "");
    const head = s.split(/\s+/)[0].replace(/^[-\.]+|[-\.]+$/g, "");
    return { core: s, head };
  }

  function toCompactAlnum(str) {
    return String(str || "").toUpperCase().replace(/[^A-Z0-9\*]/g, "");
  }

  function buildMasterIndex(molds) {
    return (molds || []).map((m) => {
      const code = String(m.mold_id || "").trim().toUpperCase();
      const { core, head } = extractAsciiCore(code);
      return {
        code,
        asciiCore: core,
        asciiHead: head,
        compactCode: toCompactAlnum(core || code),
        customer: m.client_name || "未填客戶",
        zone: m.current_zone || m.default_zone || "未填區域",
        mold: m
      };
    }).filter((item) => item.code.length >= 2);
  }

  function weightedDistance(a, b) {
    const m = a.length, n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 1; i <= m; i++) dp[i][0] = dp[i - 1][0] + (a[i - 1] === "-" ? 0.35 : 1);
    for (let j = 1; j <= n; j++) dp[0][j] = dp[0][j - 1] + (b[j - 1] === "-" ? 0.35 : 1);

    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        let subCost = 1.0;
        if (a[i - 1] === b[j - 1]) {
          subCost = 0;
        } else if (CONFUSABLE_PAIRS.has(a[i - 1] + b[j - 1])) {
          subCost = 0.3;
        }
        const delCost = a[i - 1] === "-" ? 0.35 : 1.0;
        const insCost = b[j - 1] === "-" ? 0.35 : 1.0;
        dp[i][j] = Math.min(
          dp[i - 1][j] + delCost,
          dp[i][j - 1] + insCost,
          dp[i - 1][j - 1] + subCost
        );
      }
    }
    return dp[m][n];
  }

  function isLikelyPartCode(rawToken, masterIndex, isCroppedMode) {
    const t = normalizePartSymbols(rawToken).trim().replace(/^[-\.]+|[-\.]+$/g, "");
    if (!t || t.length < 4 || t.length > 26) return false;

    const compactT = toCompactAlnum(t);
    if ((masterIndex || []).some((m) =>
      m.code === t ||
      (m.asciiCore && m.asciiCore === t) ||
      (m.asciiHead && m.asciiHead === t) ||
      (compactT.length >= 4 && m.compactCode === compactT)
    )) {
      return true;
    }

    if (DATE_LIKE_RE.test(t)) return false;
    if (ROC_DATE_RE.test(t)) return false;
    if (ORDER_NO_RE.test(t)) return false;
    if (PHONE_RE.test(t)) return false;
    if (PRINTER_CODE_RE.test(t)) return false;
    if (MATERIAL_GRADE_RE.test(t)) return false;
    if (ZONE_LIKE_RE.test(t)) return false;
    if (LABEL_NOISE_RE.test(t)) return false;
    if (!isCroppedMode && YEAR_ONLY_RE.test(t)) return false;

    if (/^\d{2,4}(\.\d+)?\*\d{1,4}(\.\d+)?(\*\d{1,4}(\.\d+)?)?$/.test(t)) return true;
    if (/^\d+(-\d+){1,4}$/.test(t) && t.length >= 5) return true;
    if (/[A-Z]/.test(t) && /[0-9]/.test(t) && /^[A-Z0-9][A-Z0-9\-\(\)]{3,25}$/.test(t)) return true;
    if (/^\d{4,12}$/.test(t)) return true;

    return false;
  }

  function searchMasterSuggestions(query, masterIndex, limit) {
    const maxItems = limit || 8;
    const qRaw = String(query || "").trim();
    if (!qRaw || !Array.isArray(masterIndex) || masterIndex.length === 0) return [];

    const qUpper = normalizePartSymbols(qRaw).trim();
    const qPlain = qRaw.toUpperCase();
    const qCompact = toCompactAlnum(qUpper);
    const hits = [];

    for (let i = 0; i < masterIndex.length; i++) {
      const item = masterIndex[i];
      const code = item.code || "";
      const compact = item.compactCode || "";
      const customer = String(item.customer || "");
      const partName = String((item.mold && item.mold.part_name) || "");
      const weight = String((item.mold && item.mold.weight) || "");

      let score = 0;
      let fuzzy = false;

      if (code === qUpper || code === qPlain || (qCompact.length >= 2 && compact === qCompact)) {
        score = 1000;
      } else if (code.startsWith(qUpper) || code.startsWith(qPlain) || (qCompact.length >= 2 && compact.startsWith(qCompact))) {
        score = 920 - Math.min(40, code.length * 0.2);
      } else if (code.endsWith("-" + qUpper) || code.endsWith(qUpper) || (qCompact.length >= 2 && compact.endsWith(qCompact))) {
        score = 860 - Math.min(30, code.length * 0.2);
      } else {
        const idxCode = code.indexOf(qUpper);
        const idxCompact = qCompact.length >= 2 ? compact.indexOf(qCompact) : -1;
        if (idxCode >= 0 || idxCompact >= 0) {
          const pos = idxCode >= 0 ? idxCode : idxCompact;
          score = 800 - Math.min(80, pos * 2) - Math.min(20, code.length * 0.1);
        } else if (customer.toUpperCase().includes(qPlain) || partName.toUpperCase().includes(qPlain)) {
          score = 650;
        } else if (qCompact.length >= 3 && compact.length >= 2) {
          const lenDiff = Math.abs(compact.length - qCompact.length);
          if (lenDiff <= Math.max(3, Math.ceil(qCompact.length * 0.5))) {
            const dist = weightedDistance(qCompact, compact);
            const maxLen = Math.max(qCompact.length, compact.length);
            const sim = 1 - dist / maxLen;
            if (sim >= 0.62) {
              score = 500 + sim * 140;
              fuzzy = true;
            }
          }
        }
      }

      if (score > 0) {
        hits.push({
          code: (item.mold && item.mold.mold_id) || item.code,
          customer: customer || "未填客戶",
          zone: item.zone || "未填區域",
          weight,
          part_name: partName,
          fuzzy,
          score
        });
      }
    }

    hits.sort((a, b) => (b.score - a.score) || a.code.localeCompare(b.code, "en", { numeric: true }));
    return hits.slice(0, maxItems);
  }

  function isExactQrCodeMatch(scannedText, expectedCode) {
    const a = String(scannedText || "").trim().toUpperCase();
    const b = String(expectedCode || "").trim().toUpperCase();
    return !!a && !!b && a === b;
  }

  function matchCandidatesAgainstMaster(rawToken, masterIndex) {
    const normalized = normalizePartSymbols(rawToken).trim().replace(/^[-\.]+|[-\.]+$/g, "");
    if (!normalized) return [];
    const compactToken = toCompactAlnum(normalized);
    const list = masterIndex || [];

    const exactItems = list.filter((item) =>
      normalized === item.code ||
      (item.asciiCore && normalized === item.asciiCore) ||
      (item.asciiHead && item.asciiHead.length >= 4 && normalized === item.asciiHead)
    );
    if (exactItems.length > 0) {
      return exactItems.map((item) => ({
        raw: normalized,
        suggested: item.code,
        master: item,
        type: "exact",
        score: 100
      }));
    }

    if (compactToken.length >= 5) {
      const compactItems = list.filter((item) => item.compactCode === compactToken);
      if (compactItems.length > 0) {
        return compactItems.map((item) => ({
          raw: normalized,
          suggested: item.code,
          master: item,
          type: "fuzzy",
          score: 96
        }));
      }
    }

    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const target = item.asciiCore || item.code;
      if (target.length >= 6 && normalized.includes(target)) {
        return [{ raw: normalized, suggested: item.code, master: item, type: "exact", score: 100 }];
      }
    }

    let bestItem = null;
    let bestScore = 0;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const targets = [item.asciiCore || item.code];
      if (item.asciiHead && item.asciiHead !== targets[0] && item.asciiHead.length >= 4) {
        targets.push(item.asciiHead);
      }
      for (let t = 0; t < targets.length; t++) {
        const target = targets[t];
        if (Math.abs(normalized.length - target.length) > Math.max(3, Math.floor(target.length * 0.4))) continue;
        const dist = weightedDistance(normalized, target);
        const maxLen = Math.max(normalized.length, target.length);
        const score = Math.max(0, Math.round((1 - dist / maxLen) * 100));
        if (score > bestScore) {
          bestScore = score;
          bestItem = item;
        }
      }
    }

    const minThreshold = normalized.length <= 5 ? 74 : 68;
    if (bestItem && bestScore >= minThreshold) {
      return [{ raw: normalized, suggested: bestItem.code, master: bestItem, type: "fuzzy", score: bestScore }];
    }

    return [{ raw: normalized, suggested: normalized, master: null, type: "unknown", score: 0 }];
  }

  function matchAgainstMaster(rawToken, masterIndex) {
    const res = matchCandidatesAgainstMaster(rawToken, masterIndex);
    return res.length > 0 ? res[0] : null;
  }

  function extractMatchesFromText(rawText, masterIndex, isCroppedMode) {
    const normalizedText = normalizePartSymbols(rawText || "");
    const lines = normalizedText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const candidates = [];

    for (let i = 0; i < lines.length; i++) {
      const cleanLine = lines[i].replace(/[^A-Z0-9\-\*\.\(\)\s]/g, " ").replace(/\s+/g, " ").trim();
      if (!cleanLine) continue;

      if (isCroppedMode) {
        if (cleanLine.length >= 4 && cleanLine.length <= 26) {
          if ((masterIndex || []).some((m) => m.asciiCore === cleanLine || m.code === cleanLine)) {
            candidates.push(cleanLine);
          }
        }
        if (/^\d[\d\-]*(\s+\d[\d\-]*){1,4}$/.test(cleanLine)) {
          const hyphenJoined = cleanLine.replace(/\s+/g, "-");
          if (hyphenJoined.length >= 5 && hyphenJoined.length <= 24) {
            candidates.push(hyphenJoined);
          }
        }
      }

      const tokenMatches = cleanLine.match(/[A-Z0-9][A-Z0-9\-\*\.\(\)]{3,25}/g) || [];
      for (let j = 0; j < tokenMatches.length; j++) {
        candidates.push(tokenMatches[j].replace(/^[-\.]+|[-\.]+$/g, ""));
      }

      const noSpace = cleanLine.replace(/\s+/g, "").replace(/^[-\.]+|[-\.]+$/g, "");
      if (
        noSpace.length >= 4 &&
        noSpace.length <= 26 &&
        !/\d{4}\.\d{2}\.\d{2}/.test(noSpace) &&
        !ROC_DATE_RE.test(noSpace)
      ) {
        if (isCroppedMode || (masterIndex || []).some((m) => m.asciiCore === noSpace || m.compactCode === toCompactAlnum(noSpace))) {
          candidates.push(noSpace);
        }
      }
    }

    const uniqueCandidates = [...new Set(candidates.filter(Boolean))];
    let tokens = uniqueCandidates.filter((t) => isLikelyPartCode(t, masterIndex, isCroppedMode));
    if (tokens.length === 0 && isCroppedMode && uniqueCandidates.length > 0) {
      tokens = uniqueCandidates.filter((t) => !ZONE_LIKE_RE.test(t)).slice(0, 3);
    }

    const seen = new Set();
    let matches = [];
    for (let i = 0; i < tokens.length; i++) {
      const matchedList = matchCandidatesAgainstMaster(tokens[i], masterIndex);
      for (let j = 0; j < matchedList.length; j++) {
        const res = matchedList[j];
        if (seen.has(res.suggested)) continue;
        seen.add(res.suggested);
        matches.push(res);
      }
    }

    const shapePriority = (code) => {
      if (/^\d+(-\d+){2,4}$/.test(code)) return 3;
      if (/[A-Z]/.test(code) && /[0-9]/.test(code) && code.includes("-")) return 2.5;
      if (/[A-Z]/.test(code) && /[0-9]/.test(code)) return 2;
      if (/^\d+(-\d+)$/.test(code)) return 1.8;
      return 1;
    };

    matches.sort((a, b) => {
      const rank = { exact: 0, fuzzy: 1, unknown: 2 };
      if (rank[a.type] !== rank[b.type]) return rank[a.type] - rank[b.type];
      if (b.score !== a.score) return b.score - a.score;
      const pa = shapePriority(a.suggested);
      const pb = shapePriority(b.suggested);
      if (pb !== pa) return pb - pa;
      return b.suggested.length - a.suggested.length;
    });

    if (isCroppedMode && matches.some((m) => m.type === "exact" || (m.type === "fuzzy" && m.score >= 82))) {
      matches = matches.filter((m) => m.type !== "unknown");
    } else if (isCroppedMode && matches.length > 1) {
      const topCompact = toCompactAlnum(matches[0].suggested);
      matches = matches.filter((m, idx) => idx === 0 || toCompactAlnum(m.suggested) !== topCompact);
    }

    return matches;
  }

  function scoreOcrPass(matches, confidence) {
    if (!matches || matches.length === 0) return -1;
    const top = matches[0];
    let base = 0;
    if (top.type === "exact") base = 1000;
    else if (top.type === "fuzzy") base = 700 + top.score * 2;
    else {
      const s = top.suggested || "";
      if (/^\d+(-\d+){2,4}$/.test(s)) base = 520 + Math.min(60, s.length * 4);
      else if (/^\d+(-\d+)$/.test(s) && s.length >= 6) base = 460 + Math.min(50, s.length * 3);
      else if (/[A-Z]/.test(s) && /[0-9]/.test(s) && s.length >= 5) base = 450 + Math.min(50, s.length * 3);
      else if (/^\d{4,12}$/.test(s)) base = 360 + Math.min(40, s.length * 3);
      else base = 100;
    }
    return base + Math.round((confidence || 0) * 0.5);
  }

  // ====== 點陣字專用影像前處理（局部自適應二值化＋防空心＋自動除表格線＋補實） ======
  function adaptiveBinarize(grays, w, h, radius, sensitivity) {
    const stride = w + 1;
    const sat = new Float64Array(stride * (h + 1));
    for (let y = 0; y < h; y++) {
      let rowSum = 0;
      const yOff = y * w;
      const satRow = (y + 1) * stride;
      const satPrev = y * stride;
      for (let x = 0; x < w; x++) {
        rowSum += grays[yOff + x];
        sat[satRow + x + 1] = sat[satPrev + x + 1] + rowSum;
      }
    }

    const hist = new Uint32Array(256);
    for (let i = 0; i < grays.length; i++) hist[grays[i]]++;
    const totalPx = grays.length;
    let acc = 0, p10 = 0, p75 = 200;
    for (let g = 0; g < 256; g++) {
      acc += hist[g];
      if (p10 === 0 && acc >= totalPx * 0.10) p10 = g;
      if (acc >= totalPx * 0.75) { p75 = g; break; }
    }
    const solidInkFloor = Math.min(105, p75 - Math.max(48, Math.round((p75 - p10) * 0.55)));

    const bin = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const y1 = Math.max(0, y - radius);
      const y2 = Math.min(h - 1, y + radius);
      const r1 = y1 * stride;
      const r2 = (y2 + 1) * stride;
      const yOff = y * w;
      for (let x = 0; x < w; x++) {
        const x1 = Math.max(0, x - radius);
        const x2 = Math.min(w - 1, x + radius);
        const area = (x2 - x1 + 1) * (y2 - y1 + 1);
        const sum = sat[r2 + x2 + 1] - sat[r1 + x2 + 1] - sat[r2 + x1] + sat[r1 + x1];
        const localMean = sum / area;
        const delta = Math.max(13, localMean * sensitivity);
        const g = grays[yOff + x];
        bin[yOff + x] = (g < localMean - delta || g < solidInkFloor) ? 1 : 0;
      }
    }
    return bin;
  }

  function removeTableLines(bin, w, h) {
    const minHRun = Math.max(42, Math.round(w * 0.42));
    const maxHBand = Math.max(18, Math.round(h * 0.16));
    const hMark = new Uint8Array(w * h);

    for (let y = 0; y < h; y++) {
      const yOff = y * w;
      let x = 0;
      while (x < w) {
        if (bin[yOff + x] === 0) { x++; continue; }
        const start = x;
        let lastBlack = x;
        let gap = 0;
        while (x < w) {
          if (bin[yOff + x] === 1) { lastBlack = x; gap = 0; }
          else { gap++; if (gap > 2) break; }
          x++;
        }
        if (lastBlack - start + 1 >= minHRun) {
          for (let k = start; k <= lastBlack; k++) hMark[yOff + k] = 1;
        }
      }
    }

    let y = 0;
    while (y < h) {
      let hasLine = false;
      const yOff = y * w;
      for (let x = 0; x < w; x++) { if (hMark[yOff + x]) { hasLine = true; break; } }
      if (!hasLine) { y++; continue; }
      const yTop = y;
      while (y < h) {
        let rowHas = false;
        const off = y * w;
        for (let x = 0; x < w; x++) { if (hMark[off + x]) { rowHas = true; break; } }
        if (!rowHas) break;
        y++;
      }
      const yBot = y - 1;
      if (yBot - yTop + 1 <= maxHBand) {
        for (let x = 0; x < w; x++) {
          let inBand = false;
          for (let ry = yTop; ry <= yBot; ry++) { if (hMark[ry * w + x]) { inBand = true; break; } }
          if (!inBand) continue;
          const aboveInk = yTop >= 3 && (bin[(yTop - 2) * w + x] || bin[(yTop - 3) * w + x]);
          const belowInk = yBot + 3 < h && (bin[(yBot + 2) * w + x] || bin[(yBot + 3) * w + x]);
          if (aboveInk && belowInk) continue;
          for (let ry = Math.max(0, yTop - 1); ry <= Math.min(h - 1, yBot + 1); ry++) bin[ry * w + x] = 0;
        }
      }
    }

    const minVRun = Math.max(28, Math.round(h * 0.48));
    const maxVBand = Math.max(16, Math.round(w * 0.08));
    const vMark = new Uint8Array(w * h);

    for (let x = 0; x < w; x++) {
      let ry = 0;
      while (ry < h) {
        if (bin[ry * w + x] === 0) { ry++; continue; }
        const start = ry;
        let lastBlack = ry;
        let gap = 0;
        while (ry < h) {
          if (bin[ry * w + x] === 1) { lastBlack = ry; gap = 0; }
          else { gap++; if (gap > 2) break; }
          ry++;
        }
        if (lastBlack - start + 1 >= minVRun) {
          for (let k = start; k <= lastBlack; k++) vMark[k * w + x] = 1;
        }
      }
    }

    let x = 0;
    while (x < w) {
      let hasLine = false;
      for (let ry = 0; ry < h; ry++) { if (vMark[ry * w + x]) { hasLine = true; break; } }
      if (!hasLine) { x++; continue; }
      const xLeft = x;
      while (x < w) {
        let colHas = false;
        for (let ry = 0; ry < h; ry++) { if (vMark[ry * w + x]) { colHas = true; break; } }
        if (!colHas) break;
        x++;
      }
      const xRight = x - 1;
      if (xRight - xLeft + 1 <= maxVBand) {
        for (let ry = 0; ry < h; ry++) {
          let inBand = false;
          for (let rx = xLeft; rx <= xRight; rx++) { if (vMark[ry * w + rx]) { inBand = true; break; } }
          if (!inBand) continue;
          const leftInk = xLeft >= 3 && (bin[ry * w + (xLeft - 2)] || bin[ry * w + (xLeft - 3)]);
          const rightInk = xRight + 3 < w && (bin[ry * w + (xRight + 2)] || bin[ry * w + (xRight + 3)]);
          if (leftInk && rightInk) continue;
          for (let rx = Math.max(0, xLeft - 1); rx <= Math.min(w - 1, xRight + 1); rx++) bin[ry * w + rx] = 0;
        }
      }
    }
  }

  function removeSpeckles(bin, w, h) {
    const copy = new Uint8Array(bin);
    for (let y = 1; y < h - 1; y++) {
      const yOff = y * w;
      for (let x = 1; x < w - 1; x++) {
        if (copy[yOff + x] === 0) continue;
        const neighbors =
          copy[yOff - w + x - 1] + copy[yOff - w + x] + copy[yOff - w + x + 1] +
          copy[yOff + x - 1] + copy[yOff + x + 1] +
          copy[yOff + w + x - 1] + copy[yOff + w + x] + copy[yOff + w + x + 1];
        if (neighbors <= 1) bin[yOff + x] = 0;
      }
    }
  }

  function bridgeDotMatrixGaps(bin, w, h) {
    const copy = new Uint8Array(bin);
    for (let y = 1; y < h - 1; y++) {
      const yOff = y * w;
      for (let x = 1; x < w - 1; x++) {
        if (copy[yOff + x] === 1) continue;
        const hBridge = copy[yOff + x - 1] === 1 && copy[yOff + x + 1] === 1;
        const vBridge = copy[yOff - w + x] === 1 && copy[yOff + w + x] === 1;
        const diag1 = copy[yOff - w + x - 1] === 1 && copy[yOff + w + x + 1] === 1;
        const diag2 = copy[yOff - w + x + 1] === 1 && copy[yOff + w + x - 1] === 1;
        if (hBridge || vBridge || diag1 || diag2) bin[yOff + x] = 1;
      }
    }
  }

  function preprocessCropCanvas(sourceCanvas, ocrOptions) {
    const opts = ocrOptions || {};
    const sw = sourceCanvas.width;
    const sh = sourceCanvas.height;

    let outW = sw, outH = sh;
    if (sh < 180) {
      const zoom = Math.min(3.5, 200 / Math.max(1, sh));
      outW = Math.round(sw * zoom);
      outH = Math.round(sh * zoom);
    }
    if (outW > 1800) {
      const ratio = 1800 / outW;
      outW = Math.round(outW * ratio);
      outH = Math.round(outH * ratio);
    }

    const off = document.createElement("canvas");
    off.width = outW;
    off.height = outH;
    const octx = off.getContext("2d");
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = "high";
    octx.drawImage(sourceCanvas, 0, 0, sw, sh, 0, 0, outW, outH);

    const imgData = octx.getImageData(0, 0, outW, outH);
    const d = imgData.data;
    const grays = new Uint8Array(outW * outH);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      grays[p] = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
    }

    const radius = Math.max(14, Math.min(34, Math.round(Math.min(outW, outH) * 0.18)));
    const sensitivity = opts.sensitivity || 0.095;
    const bin = adaptiveBinarize(grays, outW, outH, radius, sensitivity);
    removeTableLines(bin, outW, outH);
    removeSpeckles(bin, outW, outH);
    if (opts.bridgeDots) bridgeDotMatrixGaps(bin, outW, outH);

    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      const v = bin[p] === 1 ? 0 : 255;
      d[i] = d[i + 1] = d[i + 2] = v;
      d[i + 3] = 255;
    }
    octx.putImageData(imgData, 0, 0);

    const pad = 28;
    const padded = document.createElement("canvas");
    padded.width = outW + pad * 2;
    padded.height = outH + pad * 2;
    const pctx = padded.getContext("2d");
    pctx.fillStyle = "#ffffff";
    pctx.fillRect(0, 0, padded.width, padded.height);
    pctx.drawImage(off, pad, pad);
    padded._ocrMeta = { hasCrop: true, aspectRatio: sw / Math.max(1, sh) };
    return padded;
  }

  function computeGuideCropInVideo(video, guideBox) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const vRect = video.getBoundingClientRect();
    const gRect = guideBox.getBoundingClientRect();

    const scale = Math.max(vRect.width / vw, vRect.height / vh);
    const renderedW = vw * scale;
    const renderedH = vh * scale;
    const offsetX = (vRect.width - renderedW) / 2;
    const offsetY = (vRect.height - renderedH) / 2;

    const sx = Math.max(0, Math.min(vw, (gRect.left - vRect.left - offsetX) / scale));
    const sy = Math.max(0, Math.min(vh, (gRect.top - vRect.top - offsetY) / scale));
    const sw = Math.max(1, Math.min(vw - sx, gRect.width / scale));
    const sh = Math.max(1, Math.min(vh - sy, gRect.height / scale));
    return { sx, sy, sw, sh, vw, vh };
  }

  // ====== ERP Excel / CSV 增量匯入解析工具 ======
  function cleanImportCell(val) {
    return String(val == null ? "" : val).replace(/^\uFEFF/, "").replace(/[\r\n\t]+/g, " ").trim();
  }

  function parseDelimitedText(text, forcedDelimiter) {
    const cleanedText = String(text || "").replace(/^\uFEFF/, "");
    if (!cleanedText.trim()) return [];

    let delim = forcedDelimiter;
    if (!delim) {
      let inQuotes = false;
      let tabCount = 0;
      const limit = Math.min(cleanedText.length, 4000);
      for (let i = 0; i < limit; i++) {
        const ch = cleanedText[i];
        if (ch === "\"") inQuotes = !inQuotes;
        else if (!inQuotes && ch === "\t") tabCount++;
      }
      delim = tabCount > 0 ? "\t" : ",";
    }

    const rows = [];
    let row = [];
    let cell = "";
    let inQuotes = false;

    for (let i = 0; i < cleanedText.length; i++) {
      const ch = cleanedText[i];
      if (inQuotes) {
        if (ch === "\"") {
          if (cleanedText[i + 1] === "\"") { cell += "\""; i++; }
          else { inQuotes = false; }
        } else {
          cell += ch;
        }
      } else {
        if (ch === "\"" && cell.length === 0) {
          inQuotes = true;
        } else if (ch === delim || (delim === "," && ch === "，")) {
          row.push(cell);
          cell = "";
        } else if (ch === "\r") {
          if (cleanedText[i + 1] === "\n") i++;
          row.push(cell);
          rows.push(row);
          row = [];
          cell = "";
        } else if (ch === "\n") {
          row.push(cell);
          rows.push(row);
          row = [];
          cell = "";
        } else {
          cell += ch;
        }
      }
    }
    if (cell.length > 0 || row.length > 0) {
      row.push(cell);
      rows.push(row);
    }
    return rows;
  }

  const FEE_WEIGHT_RE = /單重差|補.*單重|費用|修理|整修|補強|扣款|處理費|修正請款|補請|重做|修補|退貨|折讓/i;

  function parseWeightValue(raw) {
    if (raw === null || raw === undefined || raw === "") return null;
    const s = String(raw).replace(/,/g, "").replace(/kg$/i, "").trim();
    if (!s) return null;
    const n = Number(s);
    return (!isNaN(n) && isFinite(n) && n > 0) ? n : null;
  }

  function formatWeightValue(val) {
    const n = typeof val === "number" ? (val > 0 && isFinite(val) ? val : null) : parseWeightValue(val);
    if (n === null) return "";
    return n.toFixed(2).replace(/\.?0+$/, "");
  }

  function compareMoldsMasterOrder(a, b) {
    const cA = String((a && a.client_name) || "").trim();
    const cB = String((b && b.client_name) || "").trim();
    if (cA !== cB) {
      if (!cA) return 1;
      if (!cB) return -1;
      const cmpClient = cA.localeCompare(cB, "zh-Hant", { numeric: true });
      if (cmpClient !== 0) return cmpClient;
    }

    const idA = String((a && a.mold_id) || "").trim();
    const idB = String((b && b.mold_id) || "").trim();
    if (idA !== idB) {
      const cmpId = idA.localeCompare(idB, "en", { numeric: true, sensitivity: "base" });
      if (cmpId !== 0) return cmpId;
    }

    const wA = parseWeightValue(a && a.weight);
    const wB = parseWeightValue(b && b.weight);
    if (wA !== wB) {
      if (wA === null) return 1;
      if (wB === null) return -1;
      if (wA !== wB) return wA - wB;
    }

    const zA = String((a && (a.current_zone || a.default_zone)) || "").trim();
    const zB = String((b && (b.current_zone || b.default_zone)) || "").trim();
    if (!zA && !zB) return 0;
    if (!zA) return 1;
    if (!zB) return -1;
    return zA.localeCompare(zB, "zh-Hant", { numeric: true });
  }

  function pickBestWeight(cleanList, allList) {
    const target = cleanList.length > 0 ? cleanList : allList;
    if (target.length === 0) return "";
    target.sort((x, y) => String(x.date || "").localeCompare(String(y.date || "")));
    return formatWeightValue(target[target.length - 1].val);
  }

  function detectHeaderCols(row0) {
    if (!Array.isArray(row0) || row0.length < 2) return null;
    const norm = row0.map((c) => cleanImportCell(c).toLowerCase());
    const findIdx = (patterns) => norm.findIndex((h) => patterns.some((p) => h === p || h.includes(p)));
    const idIdx = findIdx(["mold_id", "料號", "產品代號", "產品編號", "模號"]);
    if (idIdx < 0) return null;
    const clientIdx = findIdx(["client_name", "客戶名稱", "客戶"]);
    const partIdx = findIdx(["part_name", "品名", "產品名稱"]);
    const weightIdx = findIdx(["weight", "重量", "單重"]);
    const zoneIdx = findIdx(["default_zone", "current_zone", "固定區域", "區域", "位置"]);
    // 確保至少辨識到料號以外另一個已知表頭，避免誤判一般資料列
    if (clientIdx < 0 && weightIdx < 0 && zoneIdx < 0 && partIdx < 0) return null;
    return { idIdx, clientIdx, partIdx, weightIdx, zoneIdx };
  }

  function extractImportRecordsFromRows(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return [];

    // 1. 若第一列為明確中／英表頭（如 molds_seed.csv 或匯出的四欄 CSV），直接依表頭解析
    const headerCols = detectHeaderCols(rows[0]);
    const isErpFormat = !headerCols && rows.some((r) => {
      if (!Array.isArray(r)) return false;
      const colB = cleanImportCell(r[1]);
      return r.length >= 6 || ERP_ROW_DATE_RE.test(colB);
    });

    const dedupMap = new Map();

    if (headerCols) {
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i] || [];
        const a = cleanImportCell(r[headerCols.idIdx]);
        if (!a || IMPORT_HEADER_SET.has(a.toUpperCase())) continue;
        const key = a.toUpperCase();
        if (a.length < 2 || EXCLUDE_IMPORT_CODES.has(key)) continue;

        const client_name = headerCols.clientIdx >= 0 ? cleanImportCell(r[headerCols.clientIdx]) : "";
        const part_name = headerCols.partIdx >= 0 ? cleanImportCell(r[headerCols.partIdx]) : "";
        const weight = headerCols.weightIdx >= 0 ? formatWeightValue(r[headerCols.weightIdx]) : "";
        const default_zone = headerCols.zoneIdx >= 0 ? cleanImportCell(r[headerCols.zoneIdx]) : "";

        const cleanClient = client_name === "未填客戶" ? "" : client_name;
        const cleanZone = default_zone === "未填區域" ? "" : default_zone;

        if (!dedupMap.has(key)) {
          dedupMap.set(key, {
            mold_id: a,
            date: "",
            client_name: cleanClient,
            part_name,
            weight,
            default_zone: cleanZone
          });
        } else {
          const prev = dedupMap.get(key);
          if (!prev.client_name && cleanClient) prev.client_name = cleanClient;
          if (!prev.part_name && part_name) prev.part_name = part_name;
          if (!prev.weight && weight) prev.weight = weight;
          if (!prev.default_zone && cleanZone) prev.default_zone = cleanZone;
        }
      }
      return Array.from(dedupMap.values());
    }

    if (isErpFormat) {
      let currentKey = "";
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i] || [];
        const a = cleanImportCell(r[0]);
        const b = cleanImportCell(r[1]);
        const c = cleanImportCell(r[2]);
        const e = cleanImportCell(r[4]);
        const h = r.length > 7 ? r[7] : "";
        if (!a && !b && !c && !h) continue;
        if (a && IMPORT_HEADER_SET.has(a.toUpperCase())) continue;

        if (a && (b || c)) {
          let zone = "";
          if (i + 1 < rows.length) {
            const nr = rows[i + 1] || [];
            const na = cleanImportCell(nr[0]);
            const nb = cleanImportCell(nr[1]);
            const nc = cleanImportCell(nr[2]);
            if (na && !nb && !nc && !IMPORT_HEADER_SET.has(na.toUpperCase())) {
              zone = na;
            }
          }
          const key = a.toUpperCase();
          if (a.length < 2 || EXCLUDE_IMPORT_CODES.has(key)) {
            currentKey = "";
            continue;
          }
          currentKey = key;

          const partName = e ? e.split("  ")[0].trim().slice(0, 60) : "";
          const wNum = parseWeightValue(h);
          const isFee = FEE_WEIGHT_RE.test(e || "");

          let rec = dedupMap.get(key);
          if (!rec) {
            rec = {
              mold_id: a,
              date: b,
              client_name: c,
              part_name: partName,
              default_zone: zone,
              _cleanWeights: [],
              _allWeights: []
            };
            dedupMap.set(key, rec);
          } else {
            if (b >= rec.date) {
              rec.date = b;
              if (c) rec.client_name = c;
              if (partName) rec.part_name = partName;
              if (zone) rec.default_zone = zone;
            } else {
              if (!rec.client_name && c) rec.client_name = c;
              if (!rec.default_zone && zone) rec.default_zone = zone;
              if (!rec.part_name && partName) rec.part_name = partName;
            }
          }
          if (wNum !== null) {
            rec._allWeights.push({ date: b, val: wNum });
            if (!isFee) rec._cleanWeights.push({ date: b, val: wNum });
          }
        } else if (!a && (b || c || h) && currentKey && dedupMap.has(currentKey)) {
          // 同一料號的後續明細列（A 欄空白、H 欄可能有更新單重）
          const wNum = parseWeightValue(h);
          if (wNum !== null) {
            const rec = dedupMap.get(currentKey);
            const isFee = FEE_WEIGHT_RE.test(e || "");
            rec._allWeights.push({ date: b, val: wNum });
            if (!isFee) rec._cleanWeights.push({ date: b, val: wNum });
          }
        }
      }

      return Array.from(dedupMap.values()).map((rec) => ({
        mold_id: rec.mold_id,
        date: rec.date,
        client_name: rec.client_name,
        part_name: rec.part_name,
        weight: pickBestWeight(rec._cleanWeights, rec._allWeights),
        default_zone: rec.default_zone
      }));
    }

    // 3. 簡易清冊格式（支援 料號,客戶,區域 或 料號,客戶,區域,重量 或 料號,客戶,重量,區域）
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || [];
      const a = cleanImportCell(r[0]);
      if (!a || IMPORT_HEADER_SET.has(a.toUpperCase())) continue;
      const key = a.toUpperCase();
      if (a.length < 2 || EXCLUDE_IMPORT_CODES.has(key)) continue;

      const client_name = cleanImportCell(r[1]);
      let default_zone = "";
      let weight = "";
      const c2 = cleanImportCell(r[2]);
      const c3 = cleanImportCell(r[3]);

      if (r.length >= 4 && c3) {
        if (parseWeightValue(c3) !== null && /^\d+(\.\d+)?(\s*kg)?$/i.test(c3.replace(/,/g, ""))) {
          default_zone = c2;
          weight = formatWeightValue(c3);
        } else if (parseWeightValue(c2) !== null && /^\d+(\.\d+)?(\s*kg)?$/i.test(c2.replace(/,/g, ""))) {
          weight = formatWeightValue(c2);
          default_zone = c3;
        } else {
          default_zone = r.slice(2).map(cleanImportCell).filter(Boolean).join(" / ");
        }
      } else {
        default_zone = c2;
      }

      if (!dedupMap.has(key)) {
        dedupMap.set(key, {
          mold_id: a,
          date: "",
          client_name: client_name === "未填客戶" ? "" : client_name,
          part_name: "",
          weight,
          default_zone: default_zone === "未填區域" ? "" : default_zone
        });
      } else {
        const prev = dedupMap.get(key);
        if (!prev.client_name && client_name && client_name !== "未填客戶") prev.client_name = client_name;
        if (!prev.weight && weight) prev.weight = weight;
        if (!prev.default_zone && default_zone && default_zone !== "未填區域") prev.default_zone = default_zone;
      }
    }
    return Array.from(dedupMap.values());
  }

  // ====== Tesseract 雙輪容錯執行器 ======
  let ocrWorker = null;

  async function recognizeCropCanvas(cropCanvas, masterIndex, onStatus) {
    if (typeof Tesseract === "undefined") {
      throw new Error("無法載入 OCR 元件，首次使用需要連上網路下載辨識檔。");
    }
    if (onStatus) onStatus("⏳ 正在辨識料號中（第一次使用需下載辨識模型，約需 5～15 秒）...");
    const pass1Canvas = preprocessCropCanvas(cropCanvas, { sensitivity: 0.095, bridgeDots: false });
    const meta = pass1Canvas._ocrMeta || { hasCrop: true, aspectRatio: 4 };

    if (!ocrWorker) {
      ocrWorker = await Tesseract.createWorker("eng", 1, {
        logger: (m) => {
          if (m.status === "recognizing text" && onStatus) {
            onStatus("⏳ 正在辨識料號... " + Math.round(m.progress * 100) + "%");
          }
        }
      });
    }

    await ocrWorker.setParameters({
      tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_*(). \n",
      tessedit_pageseg_mode: "6"
    });

    const res1 = await ocrWorker.recognize(pass1Canvas);
    const text1 = res1.data.text || "";
    const conf1 = res1.data.confidence || 0;
    const matches1 = extractMatchesFromText(text1, masterIndex, true);
    const score1 = scoreOcrPass(matches1, conf1);

    let bestCanvas = pass1Canvas;
    let bestMatches = matches1;
    let debugLog = `[Pass 1｜PSM 6｜信心度 ${Math.round(conf1)}%]\n${text1.trim() || "（空）"}`;

    const pass1Satisfactory =
      matches1.length > 0 &&
      (matches1[0].type === "exact" ||
        (matches1[0].type === "fuzzy" && matches1[0].score >= 82) ||
        (score1 >= 550 && conf1 >= 72));

    if (!pass1Satisfactory) {
      if (onStatus) onStatus("⏳ 正在啟動點陣字補實二次辨識...");
      const pass2Canvas = preprocessCropCanvas(cropCanvas, { sensitivity: 0.075, bridgeDots: true });
      const psm2 = meta.aspectRatio >= 1.8 ? "7" : "6";
      await ocrWorker.setParameters({
        tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_*(). \n",
        tessedit_pageseg_mode: psm2
      });
      const res2 = await ocrWorker.recognize(pass2Canvas);
      const text2 = res2.data.text || "";
      const conf2 = res2.data.confidence || 0;
      const matches2 = extractMatchesFromText(text2, masterIndex, true);
      const score2 = scoreOcrPass(matches2, conf2);

      debugLog += `\n\n[Pass 2｜點陣補實｜PSM ${psm2}｜信心度 ${Math.round(conf2)}%]\n${text2.trim() || "（空）"}`;
      if (score2 > score1) {
        bestCanvas = pass2Canvas;
        bestMatches = matches2;
      }
    }

    return { matches: bestMatches, debugCanvas: bestCanvas, debugLog };
  }

  global.MoldOCR = {
    normalizePartSymbols,
    extractAsciiCore,
    toCompactAlnum,
    buildMasterIndex,
    weightedDistance,
    searchMasterSuggestions,
    isExactQrCodeMatch,
    isLikelyPartCode,
    matchCandidatesAgainstMaster,
    matchAgainstMaster,
    extractMatchesFromText,
    scoreOcrPass,
    adaptiveBinarize,
    removeTableLines,
    removeSpeckles,
    bridgeDotMatrixGaps,
    preprocessCropCanvas,
    computeGuideCropInVideo,
    parseDelimitedText,
    parseWeightValue,
    formatWeightValue,
    compareMoldsMasterOrder,
    extractImportRecordsFromRows,
    recognizeCropCanvas
  };
})(typeof window !== "undefined" ? window : globalThis);
