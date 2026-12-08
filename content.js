(() => {
  if (window.__ytFullSubContentInstalled) return;
  window.__ytFullSubContentInstalled = true;

  const BRIDGE_CHANNEL = "YT_FULL_SUB_BRIDGE";
  const DB_NAME = "YTFullSubTranslatorDB";
  const DB_STORE = "translations";
  const DB_VERSION = 1;

  const state = {
    videoId: "",
    videoTitle: "",
    tracks: [],
    selectedTrackKey: "",
    cues: [], // [{ index, startMs, endMs, text, translated }]
    jobId: "",
    translating: false,
    progressText: "",
    progressPct: 0,
    errorText: "",
    fromCache: false,
    panelOpen: false,
    settings: {
      apiBaseUrl: "https://index-translate.bilibili.com/v1",
      apiKey: "",
      model: "Index-Nailong-9B",
      targetLang: "简体中文",
      batchSize: 25,
      concurrency: 2,
      autoTranslate: false,
      displayMode: "bilingual",
      fontSize: 20,
      bgOpacity: 0.72,
      bottomOffset: 56,
      maxWidthPct: 86,
      mergeAsr: true
    }
  };

  let pendingBridgeRequests = new Map();
  let reqSeq = 1;
  let rafId = null;
  let lastRenderedCueIdx = -2;
  let lastRenderedKey = "";
  let uiRefs = {};

  // =========================
  // 1. IndexedDB Local Cache
  // =========================
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          const store = db.createObjectStore(DB_STORE, { keyPath: "cacheKey" });
          store.createIndex("updatedAt", "updatedAt", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function getCachedTranslation(cacheKey) {
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, "readonly");
        const req = tx.objectStore(DB_STORE).get(cacheKey);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  async function saveCachedTranslation(record) {
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, "readwrite");
        tx.objectStore(DB_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {}
  }

  async function clearAllCache() {
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, "readwrite");
        tx.objectStore(DB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {}
  }

  // =========================
  // 2. Page Bridge Messaging
  // =========================
  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || event.data.channel !== BRIDGE_CHANNEL) return;
    const { type, requestId, payload } = event.data;
    if (requestId && pendingBridgeRequests.has(requestId)) {
      const resolver = pendingBridgeRequests.get(requestId);
      pendingBridgeRequests.delete(requestId);
      resolver(payload);
    }
  });

  function askBridge(type, payload = {}, timeoutMs = 8000) {
    return new Promise((resolve) => {
      const requestId = `req_${Date.now()}_${reqSeq++}`;
      const timer = setTimeout(() => {
        if (pendingBridgeRequests.has(requestId)) {
          pendingBridgeRequests.delete(requestId);
          resolve(null);
        }
      }, timeoutMs);

      pendingBridgeRequests.set(requestId, (data) => {
        clearTimeout(timer);
        resolve(data);
      });

      window.postMessage({ channel: BRIDGE_CHANNEL, type, requestId, payload }, "*");
    });
  }

  // =========================
  // 2b. Direct Track Extraction in content.js (no bridge dependency)
  // =========================
  function extractNonEmptyCaptionTracksFromText(text) {
    if (!text) return [];
    const marker = '"captionTracks":[';
    let searchFrom = 0;
    while (true) {
      const idx = text.indexOf(marker, searchFrom);
      if (idx === -1) break;
      const start = idx + marker.length - 1;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let parsed = null;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
        } else {
          if (ch === '"') inString = true;
          else if (ch === "[") depth++;
          else if (ch === "]") {
            depth--;
            if (depth === 0) {
              try {
                parsed = JSON.parse(text.slice(start, i + 1));
              } catch {}
              break;
            }
          }
        }
      }
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((t) => ({
          baseUrl: t.baseUrl || "",
          languageCode: t.languageCode || "",
          vssId: t.vssId || "",
          kind: t.kind || "",
          name:
            t.name?.simpleText ||
            (Array.isArray(t.name?.runs) ? t.name.runs.map((r) => r.text).join("") : "") ||
            t.languageCode ||
            "Unknown"
        }));
      }
      searchFrom = idx + marker.length;
    }
    return [];
  }

  function extractTracksFromDomScripts() {
    try {
      const scripts = document.querySelectorAll("script");
      for (const s of scripts) {
        const txt = s.textContent;
        if (txt && txt.includes('"captionTracks":[')) {
          const tracks = extractNonEmptyCaptionTracksFromText(txt);
          if (tracks.length > 0) return tracks;
        }
      }
    } catch {}
    return [];
  }

  async function extractTracksFromWatchHtmlDirect(videoId) {
    if (!videoId) return [];
    try {
      const resp = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
        credentials: "include"
      });
      if (!resp.ok) return [];
      const html = await resp.text();
      return extractNonEmptyCaptionTracksFromText(html);
    } catch {
      return [];
    }
  }

  function findTimedtextUrlsFromPerformance(videoId) {
    try {
      const entries = performance.getEntriesByType("resource") || [];
      const matches = entries
        .map((e) => e.name)
        .filter(
          (url) =>
            typeof url === "string" &&
            url.includes("/api/timedtext") &&
            (!videoId || url.includes(`v=${videoId}`))
        )
        .reverse();
      const original = matches.filter((u) => !u.includes("tlang="));
      return original.length > 0 ? original : matches;
    } catch {
      return [];
    }
  }

  async function tryFetchFromPerformanceDirect(videoId) {
    const urls = findTimedtextUrlsFromPerformance(videoId);
    for (const url of urls.slice(0, 5)) {
      try {
        const resp = await fetch(url, { credentials: "include" });
        if (resp.ok) {
          const text = await resp.text();
          if (text && text.trim().length > 2) {
            return { ok: true, body: text, source: "content_perf" };
          }
        }
      } catch {}
    }
    return null;
  }

  async function triggerCcAndFetchFromPerformance(videoId) {
    const player = getActivePlayer();
    const ccBtn = player?.querySelector(".ytp-subtitles-button");
    if (ccBtn) {
      const wasPressed = ccBtn.getAttribute("aria-pressed") === "true";
      if (wasPressed) {
        ccBtn.click();
        await new Promise((r) => setTimeout(r, 200));
      }
      ccBtn.click();
    }

    const start = Date.now();
    while (Date.now() - start < 4000) {
      const hit = await tryFetchFromPerformanceDirect(videoId);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  }

  async function detectTracksRobust(videoId) {
    const diag = { vid: videoId || "none", bridge: "skip", dom: 0, html: 0 };

    // 1. Direct scan of <script> tags in DOM (instant, no bridge needed)
    const domTracks = extractTracksFromDomScripts();
    diag.dom = domTracks.length;
    if (domTracks.length > 0) {
      return {
        tracks: domTracks,
        title: document.title.replace(/\s*-\s*YouTube$/, ""),
        diag
      };
    }

    // 2. Direct same-origin fetch of /watch?v=... HTML from content.js
    const htmlTracks = await extractTracksFromWatchHtmlDirect(videoId);
    diag.html = htmlTracks.length;
    if (htmlTracks.length > 0) {
      return {
        tracks: htmlTracks,
        title: document.title.replace(/\s*-\s*YouTube$/, ""),
        diag
      };
    }

    // 3. Fallback: Ask MAIN world bridge
    const meta = await askBridge("GET_TRACKS", { videoId }, 2500);
    if (meta === null) {
      diag.bridge = "timeout";
    } else {
      diag.bridge = `ok(${meta.tracks?.length || 0})`;
      if (meta.title) state.videoTitle = meta.title;
      if (Array.isArray(meta.tracks) && meta.tracks.length > 0) {
        return { tracks: meta.tracks, title: meta.title || "", diag };
      }
    }

    return { tracks: [], title: document.title.replace(/\s*-\s*YouTube$/, ""), diag };
  }

  // =========================
  // 3. Subtitle Parsing & Smart ASR Merging
  // =========================
  function decodeHtmlEntities(str) {
    if (!str) return "";
    const txt = document.createElement("textarea");
    txt.innerHTML = str;
    return txt.value;
  }

  function cleanCueText(str) {
    return decodeHtmlEntities(str)
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function parseJson3(rawText) {
    const data = JSON.parse(rawText);
    const events = Array.isArray(data?.events) ? data.events : [];
    const cues = [];

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || !Array.isArray(ev.segs)) continue;
      const text = cleanCueText(ev.segs.map((s) => s.utf8 || "").join(""));
      if (!text || text === "\n") continue;

      const startMs = Number(ev.tStartMs) || 0;
      let durMs = Number(ev.dDurationMs) || 0;
      if (durMs <= 0) {
        const nextEv = events[i + 1];
        durMs = nextEv && nextEv.tStartMs > startMs ? Math.min(nextEv.tStartMs - startMs, 5000) : 2500;
      }
      cues.push({
        startMs,
        endMs: startMs + durMs,
        text
      });
    }
    return cues;
  }

  function parseVttTime(ts) {
    const parts = ts.trim().split(":");
    let h = 0, m = 0, s = 0;
    if (parts.length === 3) {
      h = parseInt(parts[0], 10) || 0;
      m = parseInt(parts[1], 10) || 0;
      s = parseFloat(parts[2].replace(",", ".")) || 0;
    } else if (parts.length === 2) {
      m = parseInt(parts[0], 10) || 0;
      s = parseFloat(parts[1].replace(",", ".")) || 0;
    }
    return Math.round((h * 3600 + m * 60 + s) * 1000);
  }

  function parseVtt(rawText) {
    const blocks = rawText.replace(/\r/g, "").split(/\n\n+/);
    const cues = [];
    for (const block of blocks) {
      const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
      const timeLineIdx = lines.findIndex((l) => l.includes("-->"));
      if (timeLineIdx === -1) continue;
      const [startStr, endPart] = lines[timeLineIdx].split("-->");
      const endStr = (endPart || "").trim().split(/\s+/)[0];
      const text = cleanCueText(lines.slice(timeLineIdx + 1).join(" "));
      if (!text) continue;
      cues.push({
        startMs: parseVttTime(startStr),
        endMs: parseVttTime(endStr),
        text
      });
    }
    return cues;
  }

  function parseXml(rawText) {
    const doc = new DOMParser().parseFromString(rawText, "text/xml");
    const nodes = Array.from(doc.querySelectorAll("text, p"));
    const cues = [];
    for (const node of nodes) {
      const text = cleanCueText(node.textContent || "");
      if (!text) continue;
      let startMs = 0;
      let endMs = 0;
      if (node.tagName.toLowerCase() === "text") {
        startMs = Math.round((parseFloat(node.getAttribute("start")) || 0) * 1000);
        const dur = parseFloat(node.getAttribute("dur")) || 2.5;
        endMs = startMs + Math.round(dur * 1000);
      } else {
        startMs = parseInt(node.getAttribute("t"), 10) || 0;
        const dur = parseInt(node.getAttribute("d"), 10) || 2500;
        endMs = startMs + dur;
      }
      cues.push({ startMs, endMs, text });
    }
    return cues;
  }

  function parseTranscriptJson(data) {
    const cues = [];
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (node.transcriptSegmentRenderer) {
        const seg = node.transcriptSegmentRenderer;
        const startMs = parseInt(seg.startMs, 10) || 0;
        const endMs = parseInt(seg.endMs, 10) || startMs + 3000;
        const runs = seg.snippet?.runs || [];
        const text = cleanCueText(runs.map((r) => r.text || "").join(""));
        if (text) cues.push({ startMs, endMs, text });
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
      } else {
        for (const val of Object.values(node)) walk(val);
      }
    };
    walk(data);
    return cues;
  }

  function parseTimestampToMs(tsText) {
    const cleaned = (tsText || "").trim();
    const parts = cleaned.split(":").map((p) => parseInt(p, 10));
    if (parts.some((n) => Number.isNaN(n))) return -1;
    if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
    if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
    return -1;
  }

  function readTranscriptDomCues() {
    // Support both classic ytd-transcript-segment-renderer and newer transcript-segment-view-model
    const items = Array.from(
      document.querySelectorAll("ytd-transcript-segment-renderer, transcript-segment-view-model")
    );
    if (!items.length) return [];

    const raw = [];
    for (const el of items) {
      const tsEl = el.querySelector(
        ".segment-timestamp, .ytwTranscriptSegmentViewModelTimestamp, [class*='Timestamp']"
      );
      const txtEl = el.querySelector(
        ".segment-text, yt-formatted-string.segment-text, .yt-core-attributed-string, [class*='Text']"
      );
      const startMs = parseTimestampToMs(tsEl?.textContent || "");
      const text = cleanCueText(txtEl?.textContent || "");
      if (startMs >= 0 && text) {
        raw.push({ startMs, endMs: startMs + 3500, text });
      }
    }

    // Refine endMs using next segment's startMs
    for (let i = 0; i < raw.length - 1; i++) {
      if (raw[i + 1].startMs > raw[i].startMs) {
        raw[i].endMs = Math.min(raw[i + 1].startMs, raw[i].startMs + 8000);
      }
    }
    return raw;
  }

  async function extractCuesFromTranscriptPanel() {
    // 1. Already rendered in DOM?
    let cues = readTranscriptDomCues();
    if (cues.length > 0) return cues;

    // 2. Try expanding description ("...more") if transcript button is collapsed inside description
    const expandBtn = document.querySelector("#expand.ytd-text-inline-expander, tp-yt-paper-button#expand");
    if (expandBtn && expandBtn.offsetParent !== null) {
      expandBtn.click();
      await new Promise((r) => setTimeout(r, 350));
    }

    // 3. Click native "Show transcript / 显示内容转文字" button
    const transcriptBtn =
      document.querySelector("ytd-video-description-transcript-section-renderer button") ||
      Array.from(document.querySelectorAll("button")).find((b) =>
        /show transcript|内容转文字|转录稿|文字稿/i.test(b.textContent || b.getAttribute("aria-label") || "")
      );

    if (!transcriptBtn) return [];

    transcriptBtn.click();

    const start = Date.now();
    while (Date.now() - start < 4500) {
      cues = readTranscriptDomCues();
      if (cues.length > 0) {
        // Close the transcript engagement panel so it doesn't clutter the page
        const closeBtn = document.querySelector(
          'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"] #visibility-button button'
        );
        if (closeBtn) closeBtn.click();
        return cues;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return [];
  }

  function parseSubtitleBody(rawText) {
    const trimmed = (rawText || "").trim();
    if (!trimmed) return [];
    try {
      if (trimmed.startsWith("{")) return parseJson3(trimmed);
      if (trimmed.startsWith("WEBVTT")) return parseVtt(trimmed);
      if (trimmed.startsWith("<")) return parseXml(trimmed);
    } catch {}
    try {
      return parseJson3(trimmed);
    } catch {}
    return [];
  }

  function mergeCuesIfNeeded(rawCues, isAsr, shouldMerge) {
    if (!rawCues.length) return [];

    // First fix overlapping timestamps so binary search works cleanly
    const normalized = rawCues
      .filter((c) => c.text && c.text.trim())
      .sort((a, b) => a.startMs - b.startMs);

    if (!shouldMerge) {
      return normalized.map((c, idx) => ({
        index: idx,
        startMs: c.startMs,
        endMs: c.endMs,
        text: c.text,
        translated: ""
      }));
    }

    const merged = [];
    let buf = null;
    const maxChars = isAsr ? 120 : 100;
    const maxDurMs = isAsr ? 6200 : 5200;
    const maxGapMs = isAsr ? 750 : 450;

    const flush = () => {
      if (!buf) return;
      merged.push({
        index: merged.length,
        startMs: buf.startMs,
        endMs: buf.endMs,
        text: buf.text.trim(),
        translated: ""
      });
      buf = null;
    };

    for (const cue of normalized) {
      if (!buf) {
        buf = { ...cue };
        continue;
      }

      const gap = cue.startMs - buf.endMs;
      const endsSentence = /[.?!。？！…]["'”’)\]]*$/.test(buf.text.trim());
      const combinedText = `${buf.text} ${cue.text}`.replace(/\s+/g, " ").trim();
      const combinedDur = cue.endMs - buf.startMs;

      if (!endsSentence && gap <= maxGapMs && combinedText.length <= maxChars && combinedDur <= maxDurMs) {
        buf.text = combinedText;
        buf.endMs = Math.max(buf.endMs, cue.endMs);
      } else {
        // Clamp previous endMs so it doesn't overlap the next cue
        if (buf.endMs > cue.startMs) {
          buf.endMs = cue.startMs;
        }
        flush();
        buf = { ...cue };
      }
    }
    flush();

    return merged;
  }

  // =========================
  // 4. Helpers: Video & Track Selection
  // =========================
  function getCurrentVideoId() {
    try {
      const u = new URL(location.href);
      if (u.pathname === "/watch") return u.searchParams.get("v") || "";
      const m = u.pathname.match(/^\/shorts\/([^/?]+)/);
      if (m) return m[1];
    } catch {}
    return "";
  }

  function makeTrackKey(track) {
    return `${track.languageCode}|${track.kind || ""}|${track.vssId || ""}`;
  }

  function pickDefaultTrack(tracks) {
    if (!tracks || tracks.length === 0) return null;
    // Prefer manual English, then any non-Chinese manual, then English ASR, then first available
    const manualEn = tracks.find((t) => t.languageCode.startsWith("en") && t.kind !== "asr");
    if (manualEn) return manualEn;
    const manualNonZh = tracks.find((t) => !t.languageCode.startsWith("zh") && t.kind !== "asr");
    if (manualNonZh) return manualNonZh;
    const asrEn = tracks.find((t) => t.languageCode.startsWith("en"));
    if (asrEn) return asrEn;
    const nonZh = tracks.find((t) => !t.languageCode.startsWith("zh"));
    if (nonZh) return nonZh;
    return tracks[0];
  }

  function getSelectedTrack() {
    return state.tracks.find((t) => makeTrackKey(t) === state.selectedTrackKey) || state.tracks[0] || null;
  }

  function buildCacheKey(videoId, trackKey) {
    const model = (state.settings.model || "Index-Translate-35B-A3B").trim();
    const lang = (state.settings.targetLang || "简体中文").trim();
    const mergeFlag = state.settings.mergeAsr ? "m1" : "m0";
    return `${videoId}::${trackKey}::${lang}::${model}::${mergeFlag}`;
  }

  // =========================
  // 5. Translation Workflow
  // =========================
  async function loadSettings() {
    try {
      const resp = await chrome.runtime.sendMessage({ type: "GET_SETTINGS" });
      if (resp?.ok && resp.settings) {
        state.settings = { ...state.settings, ...resp.settings };
        applySubtitleStyle();
      }
    } catch {}
  }

  async function cancelCurrentJob() {
    if (state.jobId) {
      const oldJobId = state.jobId;
      state.jobId = "";
      state.translating = false;
      try {
        await chrome.runtime.sendMessage({ type: "CANCEL_TRANSLATION", jobId: oldJobId });
      } catch {}
    }
  }

  async function startFullTranslation({ forceRefresh = false } = {}) {
    if (!state.videoId) return;
    await loadSettings();

    const track = getSelectedTrack();
    if (!track) {
      const d = state.lastDiag;
      const diagStr = d ? ` [vid=${d.vid}, bridge=${d.bridge}, dom=${d.dom}, html=${d.html}]` : "";
      state.errorText = `该视频没有检测到可用的字幕轨（请确认视频本身有 CC 字幕）${diagStr}`;
      updatePanelUI();
      return;
    }

    await cancelCurrentJob();
    state.errorText = "";
    state.fromCache = false;
    state.progressPct = 0;

    const trackKey = makeTrackKey(track);
    const cacheKey = buildCacheKey(state.videoId, trackKey);

    // Check IndexedDB cache first unless user explicitly requested re-translate
    if (!forceRefresh) {
      const cached = await getCachedTranslation(cacheKey);
      if (cached && Array.isArray(cached.cues) && cached.cues.length > 0) {
        state.cues = cached.cues;
        state.fromCache = true;
        state.translating = false;
        state.progressPct = 100;
        state.progressText = `已从本地缓存加载（共 ${cached.cues.length} 句）`;
        if (state.settings.displayMode === "off") {
          state.settings.displayMode = "bilingual";
        }
        syncNativeCaptionVisibility();
        updatePanelUI();
        renderSubtitleAtCurrentTime(true);
        return;
      }
    }

    state.translating = true;
    state.progressText = "正在提取整条 YouTube 字幕...";
    updatePanelUI();

    // Strategy 1 (fastest & immune to bridge issues): Read pot-signed timedtext URL directly from Performance timeline
    let fetchRes = await tryFetchFromPerformanceDirect(state.videoId);

    // Strategy 2: Auto-toggle YouTube CC button to trigger pot-signed timedtext, then read from Performance timeline
    if (!fetchRes || !fetchRes.ok) {
      state.progressText = "正在触发 YouTube 加载字幕...";
      updatePanelUI();
      fetchRes = await triggerCcAndFetchFromPerformance(state.videoId);
    }

    // Strategy 3: Direct fetch of track.baseUrl in content.js
    if ((!fetchRes || !fetchRes.ok || !fetchRes.body) && track.baseUrl) {
      try {
        const u = new URL(track.baseUrl, location.origin);
        u.searchParams.set("fmt", "json3");
        const r1 = await fetch(u.toString(), { credentials: "include" });
        const t1 = r1.ok ? await r1.text() : "";
        if (t1 && t1.trim().length > 2) {
          fetchRes = { ok: true, body: t1, source: "content_direct_json3" };
        } else {
          const r2 = await fetch(track.baseUrl, { credentials: "include" });
          const t2 = r2.ok ? await r2.text() : "";
          if (t2 && t2.trim().length > 2) {
            fetchRes = { ok: true, body: t2, source: "content_direct_xml" };
          }
        }
      } catch {}
    }

    // Strategy 4: Ask bridge as fallback (short 3s timeout)
    if (!fetchRes || !fetchRes.ok || !fetchRes.body) {
      const bridgeRes = await askBridge("FETCH_SUBTITLE", { videoId: state.videoId, track }, 3000);
      if (bridgeRes && bridgeRes.ok) {
        fetchRes = bridgeRes;
      }
    }

    let rawCues = [];
    if (fetchRes?.ok && fetchRes.body) {
      rawCues = parseSubtitleBody(fetchRes.body);
    } else if (fetchRes?.ok && fetchRes.transcriptJson) {
      rawCues = parseTranscriptJson(fetchRes.transcriptJson);
    }

    // Strategy 5: Read from YouTube's native transcript panel DOM
    let transcriptDiag = "";
    if (!rawCues.length) {
      state.progressText = "正在通过 YouTube 原生转录稿读取整条字幕...";
      updatePanelUI();
      rawCues = await extractCuesFromTranscriptPanel();
      transcriptDiag = `transcriptDom=${rawCues.length}`;
    }

    if (!rawCues.length) {
      state.translating = false;
      const perfUrls = findTimedtextUrlsFromPerformance(state.videoId).length;
      state.errorText = `提取字幕失败 [perfUrls=${perfUrls}; ${transcriptDiag}]。请先手动点开播放器右下角 CC 按钮让字幕显示出来，再点“一键全文翻译”。`;
      state.progressText = "";
      updatePanelUI();
      return;
    }

    const cues = mergeCuesIfNeeded(rawCues, track.kind === "asr", state.settings.mergeAsr);
    state.cues = cues;
    if (state.settings.displayMode === "off") {
      state.settings.displayMode = "bilingual";
    }
    syncNativeCaptionVisibility();

    const jobId = `job_${state.videoId}_${Date.now()}`;
    state.jobId = jobId;
    state.progressText = `准备全文翻译（共 ${cues.length} 句）...`;
    updatePanelUI();

    try {
      const startResp = await chrome.runtime.sendMessage({
        type: "START_FULL_TRANSLATION",
        jobId,
        videoId: state.videoId,
        videoTitle: state.videoTitle,
        cues: cues.map((c) => ({ index: c.index, text: c.text }))
      });
      if (!startResp?.ok) {
        throw new Error(startResp?.error || "无法启动后台翻译任务");
      }
    } catch (err) {
      state.translating = false;
      state.jobId = "";
      state.errorText = err?.message || "启动翻译失败";
      updatePanelUI();
    }
  }

  // Receive batch progress updates from background.js
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === "CLEAR_LOCAL_CACHE") {
      clearAllCache().then(() => sendResponse({ ok: true }));
      return true;
    }

    if (msg.type === "SETTINGS_UPDATED") {
      state.settings = { ...state.settings, ...(msg.settings || {}) };
      applySubtitleStyle();
      syncNativeCaptionVisibility();
      updatePanelUI();
      renderSubtitleAtCurrentTime(true);
      return;
    }

    if (!msg.jobId || msg.jobId !== state.jobId) return;

    if (msg.type === "TRANSLATION_PROGRESS") {
      state.progressPct = 2;
      state.progressText = `正在全文翻译：0 / ${msg.totalBatches} 批（共 ${msg.totalCues} 句）`;
      updatePanelUI();
      return;
    }

    if (msg.type === "TRANSLATION_STREAM_PATCH") {
      const patch = msg.patch || {};
      for (const [idxStr, translatedText] of Object.entries(patch)) {
        const idx = Number(idxStr);
        if (state.cues[idx]) {
          state.cues[idx].translated = translatedText;
        }
      }
      const pct = Math.min(99, Math.round((msg.translatedCount / Math.max(1, msg.totalCues)) * 100));
      state.progressPct = Math.max(state.progressPct, pct);
      state.progressText = `正在流式全文翻译：${msg.translatedCount} / ${msg.totalCues} 句（${state.progressPct}%）`;
      updatePanelUI();
      renderSubtitleAtCurrentTime(true);
      return;
    }

    if (msg.type === "TRANSLATION_STATUS") {
      state.progressText = msg.statusText || state.progressText;
      updatePanelUI();
      return;
    }

    if (msg.type === "TRANSLATION_BATCH_DONE") {
      const patch = msg.patch || {};
      for (const [idxStr, translatedText] of Object.entries(patch)) {
        const idx = Number(idxStr);
        if (state.cues[idx]) {
          state.cues[idx].translated = translatedText;
        }
      }
      const pct = Math.round((msg.completedBatches / Math.max(1, msg.totalBatches)) * 100);
      state.progressPct = pct;
      state.progressText = `正在全文翻译：${msg.completedBatches} / ${msg.totalBatches} 批（${msg.completedCues}/${msg.totalCues} 句，${pct}%）`;
      updatePanelUI();
      renderSubtitleAtCurrentTime(true);
      return;
    }

    if (msg.type === "TRANSLATION_COMPLETE") {
      state.translating = false;
      state.progressPct = 100;
      state.progressText = `全文翻译完成（${msg.translatedCount}/${msg.totalCues} 句，已缓存）`;
      const track = getSelectedTrack();
      if (track && state.videoId && state.cues.length > 0) {
        const cacheKey = buildCacheKey(state.videoId, makeTrackKey(track));
        saveCachedTranslation({
          cacheKey,
          videoId: state.videoId,
          videoTitle: state.videoTitle,
          trackKey: makeTrackKey(track),
          cues: state.cues,
          updatedAt: Date.now()
        });
      }
      updatePanelUI();
      renderSubtitleAtCurrentTime(true);
      return;
    }

    if (msg.type === "TRANSLATION_CANCELLED") {
      state.translating = false;
      state.progressText = "已取消翻译（保留已翻部分）";
      updatePanelUI();
      return;
    }

    if (msg.type === "TRANSLATION_ERROR") {
      state.translating = false;
      state.errorText = msg.error || "翻译失败";
      state.progressText = "";
      updatePanelUI();
    }
  });

  // =========================
  // 6. Subtitle Overlay & Playback Sync
  // =========================
  function findCueIndexAtTime(ms) {
    const cues = state.cues;
    if (!cues.length) return -1;
    let lo = 0;
    let hi = cues.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = cues[mid];
      if (ms < c.startMs) {
        hi = mid - 1;
      } else if (ms > c.endMs) {
        lo = mid + 1;
      } else {
        return mid;
      }
    }
    return -1;
  }

  function getActivePlayer() {
    const watchPlayer = document.querySelector("ytd-watch-flexy #movie_player, #player #movie_player, #movie_player");
    if (watchPlayer && watchPlayer.offsetWidth > 0 && watchPlayer.offsetHeight > 0) {
      return watchPlayer;
    }
    const shortsPlayer = document.querySelector("#shorts-player");
    if (shortsPlayer && shortsPlayer.offsetWidth > 0) {
      return shortsPlayer;
    }
    return document.getElementById("movie_player") || shortsPlayer || null;
  }

  function renderSubtitleAtCurrentTime(force = false) {
    const overlay = uiRefs.overlay;
    const player = getActivePlayer();
    const video = player?.querySelector("video.html5-main-video, video") || document.querySelector("video.html5-main-video");
    if (!overlay || !video) return;

    if (state.settings.displayMode === "off" || state.cues.length === 0) {
      if (overlay.style.display !== "none") {
        overlay.style.display = "none";
      }
      lastRenderedCueIdx = -2;
      return;
    }

    const nowMs = Math.round(video.currentTime * 1000);
    const idx = findCueIndexAtTime(nowMs);
    const cue = idx >= 0 ? state.cues[idx] : null;
    const renderKey = cue ? `${idx}|${cue.translated}|${state.settings.displayMode}` : "none";

    if (!force && idx === lastRenderedCueIdx && renderKey === lastRenderedKey) {
      return;
    }

    lastRenderedCueIdx = idx;
    lastRenderedKey = renderKey;

    if (!cue) {
      overlay.style.display = "none";
      return;
    }

    const showOriginal = state.settings.displayMode === "bilingual";
    const translatedLine = cue.translated || (state.translating ? "（正在翻译该段...）" : "");

    if (!translatedLine && !showOriginal) {
      overlay.style.display = "none";
      return;
    }

    uiRefs.translatedEl.textContent = translatedLine;
    uiRefs.translatedEl.style.display = translatedLine ? "block" : "none";

    uiRefs.originalEl.textContent = cue.text;
    uiRefs.originalEl.style.display = showOriginal ? "block" : "none";

    overlay.style.display = "flex";
  }

  function startSyncLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    const tick = () => {
      renderSubtitleAtCurrentTime(false);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function syncNativeCaptionVisibility() {
    const player = getActivePlayer();
    if (!player) return;
    const shouldHide = state.settings.displayMode !== "off" && state.cues.length > 0;
    player.classList.toggle("yt-fullsub-hide-native", shouldHide);
  }

  function applySubtitleStyle() {
    const overlay = uiRefs.overlay;
    if (!overlay) return;
    overlay.style.setProperty("--yt-fullsub-font-size", `${state.settings.fontSize || 20}px`);
    overlay.style.setProperty("--yt-fullsub-bg-opacity", String(state.settings.bgOpacity ?? 0.72));
    overlay.style.setProperty("--yt-fullsub-bottom", `${state.settings.bottomOffset ?? 56}px`);
    overlay.style.setProperty("--yt-fullsub-max-width", `${state.settings.maxWidthPct ?? 86}%`);
  }

  function bindOverlayResizeAndDrag(overlay, player) {
    const box = overlay.querySelector(".yt-fullsub-box");
    const leftHandle = overlay.querySelector(".yt-fullsub-resize-left");
    const rightHandle = overlay.querySelector(".yt-fullsub-resize-right");
    const sizeTip = overlay.querySelector(".yt-fullsub-size-tip");
    if (!box || !leftHandle || !rightHandle) return;

    const showTip = (text) => {
      if (!sizeTip) return;
      sizeTip.textContent = text;
      sizeTip.style.display = "block";
    };
    const hideTip = () => {
      if (sizeTip) sizeTip.style.display = "none";
    };

    const startWidthResize = (side) => (e) => {
      e.preventDefault();
      e.stopPropagation();
      const playerWidth = player.getBoundingClientRect().width || window.innerWidth;
      const startX = e.clientX;
      const startPct = Number(state.settings.maxWidthPct ?? 86);
      overlay.classList.add("is-resizing");

      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        // Centered overlay expands/shrinks symmetrically on both sides
        const deltaPct = ((side === "right" ? dx : -dx) * 2 / playerWidth) * 100;
        const nextPct = Math.round(Math.max(30, Math.min(96, startPct + deltaPct)));
        state.settings.maxWidthPct = nextPct;
        applySubtitleStyle();
        showTip(`宽度 ${nextPct}%`);
      };

      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        overlay.classList.remove("is-resizing");
        hideTip();
        chrome.runtime.sendMessage({
          type: "SAVE_SETTINGS",
          settings: { maxWidthPct: state.settings.maxWidthPct }
        }).catch(() => {});
      };

      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    };

    leftHandle.addEventListener("mousedown", startWidthResize("left"));
    rightHandle.addEventListener("mousedown", startWidthResize("right"));

    // Also allow vertical drag on the subtitle box to adjust bottom offset
    box.addEventListener("mousedown", (e) => {
      if (e.target === leftHandle || e.target === rightHandle) return;
      e.preventDefault();
      e.stopPropagation();
      const startY = e.clientY;
      const startBottom = Number(state.settings.bottomOffset ?? 56);
      let moved = false;

      const onMove = (ev) => {
        const dy = startY - ev.clientY;
        if (Math.abs(dy) > 3) moved = true;
        if (!moved) return;
        const nextBottom = Math.round(Math.max(16, Math.min(360, startBottom + dy)));
        state.settings.bottomOffset = nextBottom;
        applySubtitleStyle();
        showTip(`高度 ${nextBottom}px`);
      };

      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        hideTip();
        if (moved) {
          chrome.runtime.sendMessage({
            type: "SAVE_SETTINGS",
            settings: { bottomOffset: state.settings.bottomOffset }
          }).catch(() => {});
        }
      };

      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });

    // Prevent clicking subtitle box from toggling YouTube play/pause
    box.addEventListener("click", (e) => e.stopPropagation());
  }

  // =========================
  // 7. Export SRT
  // =========================
  function formatSrtTime(ms) {
    const clamped = Math.max(0, Math.round(ms));
    const h = Math.floor(clamped / 3600000);
    const m = Math.floor((clamped % 3600000) / 60000);
    const s = Math.floor((clamped % 60000) / 1000);
    const rem = clamped % 1000;
    const pad = (n, len = 2) => String(n).padStart(len, "0");
    return `${pad(h)}:${pad(m)}:${pad(s)},${pad(rem, 3)}`;
  }

  function exportSrt(bilingual) {
    if (!state.cues.length) return;
    const lines = [];
    state.cues.forEach((c, i) => {
      lines.push(String(i + 1));
      lines.push(`${formatSrtTime(c.startMs)} --> ${formatSrtTime(c.endMs)}`);
      if (bilingual) {
        if (c.translated) lines.push(c.translated);
        lines.push(c.text);
      } else {
        lines.push(c.translated || c.text);
      }
      lines.push("");
    });

    const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeTitle = (state.videoTitle || state.videoId || "youtube_sub")
      .replace(/[\\/:*?"<>|]/g, "_")
      .slice(0, 60);
    a.href = url;
    a.download = `${safeTitle}_${bilingual ? "bilingual" : "translated"}.srt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // =========================
  // 8. Inject Player UI & Panel
  // =========================
  function ensurePlayerUI() {
    const player = getActivePlayer();
    if (!player) return false;
    const rightControls = player.querySelector(".ytp-right-controls");

    // Clean up any stale elements attached to a different/hidden player container
    const staleBtn = document.getElementById("yt-fullsub-ctrl-btn");
    if (staleBtn && !player.contains(staleBtn)) staleBtn.remove();
    const staleFab = document.getElementById("yt-fullsub-fab");
    if (staleFab && !player.contains(staleFab)) staleFab.remove();
    const staleOverlay = document.getElementById("yt-fullsub-overlay");
    if (staleOverlay && !player.contains(staleOverlay)) staleOverlay.remove();
    const stalePanel = document.getElementById("yt-fullsub-panel");
    if (stalePanel && !player.contains(stalePanel)) stalePanel.remove();

    // 1. Subtitle overlay inside active player (works in normal, theater, and fullscreen)
    let overlay = player.querySelector("#yt-fullsub-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "yt-fullsub-overlay";
      overlay.className = "yt-fullsub-overlay";
      overlay.style.display = "none";
      overlay.innerHTML = `
        <div class="yt-fullsub-box">
          <div class="yt-fullsub-resize-handle yt-fullsub-resize-left" title="拖拽调节字幕宽度"></div>
          <div class="yt-fullsub-resize-handle yt-fullsub-resize-right" title="拖拽调节字幕宽度"></div>
          <div class="yt-fullsub-size-tip" style="display:none;"></div>
          <div class="yt-fullsub-translated"></div>
          <div class="yt-fullsub-original"></div>
        </div>
      `;
      player.appendChild(overlay);
      bindOverlayResizeAndDrag(overlay, player);
    }
    uiRefs.overlay = overlay;
    uiRefs.translatedEl = overlay.querySelector(".yt-fullsub-translated");
    uiRefs.originalEl = overlay.querySelector(".yt-fullsub-original");
    applySubtitleStyle();

    // 2. Control bar button inside the active player's .ytp-right-controls
    let btn = player.querySelector("#yt-fullsub-ctrl-btn");
    if (!btn && rightControls) {
      btn = document.createElement("button");
      btn.id = "yt-fullsub-ctrl-btn";
      btn.className = "ytp-button yt-fullsub-ctrl-btn";
      btn.type = "button";
      btn.title = "YT 全文大模型字幕翻译";
      btn.innerHTML = `
        <span class="yt-fullsub-btn-inner">
          <span class="yt-fullsub-btn-icon">译</span>
          <span class="yt-fullsub-btn-badge"></span>
        </span>
      `;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.panelOpen = !state.panelOpen;
        updatePanelUI();
      });
      rightControls.insertBefore(btn, rightControls.firstChild);
    }
    uiRefs.ctrlBtn = btn;
    uiRefs.btnBadge = btn ? btn.querySelector(".yt-fullsub-btn-badge") : null;

    // 2b. Floating quick-access pill in top-right of player (always visible on hover / fallback for Shorts)
    let fab = player.querySelector("#yt-fullsub-fab");
    if (!fab) {
      fab = document.createElement("button");
      fab.id = "yt-fullsub-fab";
      fab.className = "yt-fullsub-fab";
      fab.type = "button";
      fab.title = "点击打开全文大模型字幕翻译面板";
      fab.innerHTML = `<span class="yt-fullsub-fab-dot"></span><span class="yt-fullsub-fab-text">全文译</span>`;
      fab.addEventListener("click", (e) => {
        e.stopPropagation();
        state.panelOpen = !state.panelOpen;
        updatePanelUI();
      });
      player.appendChild(fab);
    }
    uiRefs.fab = fab;
    uiRefs.fabText = fab.querySelector(".yt-fullsub-fab-text");
    uiRefs.fabDot = fab.querySelector(".yt-fullsub-fab-dot");

    // 3. Floating control panel inside active player
    let panel = player.querySelector("#yt-fullsub-panel");
    if (!panel) {
      panel = document.createElement("div");
      panel.id = "yt-fullsub-panel";
      panel.className = "yt-fullsub-panel";
      panel.style.display = "none";
      panel.innerHTML = `
        <div class="yt-fullsub-panel-header">
          <span class="yt-fullsub-panel-title">YT 全文大模型字幕</span>
          <button class="yt-fullsub-close-btn" title="关闭面板">×</button>
        </div>
        <div class="yt-fullsub-panel-body">
          <div class="yt-fullsub-row">
            <label>源字幕轨</label>
            <select class="yt-fullsub-track-select"></select>
          </div>
          <div class="yt-fullsub-row">
            <label>显示模式</label>
            <div class="yt-fullsub-seg">
              <button data-mode="bilingual">双语</button>
              <button data-mode="translated">仅译文</button>
              <button data-mode="off">关闭</button>
            </div>
          </div>
          <div class="yt-fullsub-actions">
            <button class="yt-fullsub-primary-btn">一键全文翻译</button>
            <button class="yt-fullsub-secondary-btn" title="忽略缓存重新全文翻译">重翻</button>
          </div>
          <div class="yt-fullsub-progress-wrap" style="display:none;">
            <div class="yt-fullsub-progress-bar"><div class="yt-fullsub-progress-fill"></div></div>
            <div class="yt-fullsub-progress-text"></div>
          </div>
          <div class="yt-fullsub-error" style="display:none;"></div>
          <div class="yt-fullsub-footer">
            <span class="yt-fullsub-model-tag"></span>
            <div class="yt-fullsub-export-btns">
              <button class="yt-fullsub-link-btn" data-export="bilingual">导出双语SRT</button>
              <button class="yt-fullsub-link-btn" data-export="translated">仅中文SRT</button>
            </div>
          </div>
        </div>
      `;
      // Stop click/keydown propagation so interacting with panel doesn't pause video
      panel.addEventListener("click", (e) => e.stopPropagation());
      panel.addEventListener("keydown", (e) => e.stopPropagation());

      panel.querySelector(".yt-fullsub-close-btn").addEventListener("click", () => {
        state.panelOpen = false;
        updatePanelUI();
      });

      panel.querySelector(".yt-fullsub-track-select").addEventListener("change", (e) => {
        state.selectedTrackKey = e.target.value;
      });

      panel.querySelectorAll(".yt-fullsub-seg button").forEach((b) => {
        b.addEventListener("click", () => {
          state.settings.displayMode = b.dataset.mode;
          chrome.runtime.sendMessage({
            type: "SAVE_SETTINGS",
            settings: { displayMode: state.settings.displayMode }
          }).catch(() => {});
          syncNativeCaptionVisibility();
          updatePanelUI();
          renderSubtitleAtCurrentTime(true);
        });
      });

      panel.querySelector(".yt-fullsub-primary-btn").addEventListener("click", async () => {
        if (state.translating) {
          cancelCurrentJob();
          return;
        }
        // If tracks weren't detected yet, try fetching tracks on-demand right before translating
        if (state.tracks.length === 0 && state.videoId) {
          state.progressText = "正在检测视频字幕轨...";
          state.errorText = "";
          updatePanelUI();
          const detected = await detectTracksRobust(state.videoId);
          state.lastDiag = detected.diag;
          if (detected.title) state.videoTitle = detected.title;
          if (detected.tracks.length > 0) {
            state.tracks = detected.tracks;
            const def = pickDefaultTrack(detected.tracks);
            state.selectedTrackKey = def ? makeTrackKey(def) : "";
            updatePanelUI();
          }
        }
        startFullTranslation({ forceRefresh: false });
      });

      panel.querySelector(".yt-fullsub-secondary-btn").addEventListener("click", () => {
        startFullTranslation({ forceRefresh: true });
      });

      panel.querySelectorAll(".yt-fullsub-link-btn").forEach((b) => {
        b.addEventListener("click", () => {
          exportSrt(b.dataset.export === "bilingual");
        });
      });

      player.appendChild(panel);
    }

    uiRefs.panel = panel;
    uiRefs.trackSelect = panel.querySelector(".yt-fullsub-track-select");
    uiRefs.primaryBtn = panel.querySelector(".yt-fullsub-primary-btn");
    uiRefs.secondaryBtn = panel.querySelector(".yt-fullsub-secondary-btn");
    uiRefs.progressWrap = panel.querySelector(".yt-fullsub-progress-wrap");
    uiRefs.progressFill = panel.querySelector(".yt-fullsub-progress-fill");
    uiRefs.progressText = panel.querySelector(".yt-fullsub-progress-text");
    uiRefs.errorEl = panel.querySelector(".yt-fullsub-error");
    uiRefs.modelTag = panel.querySelector(".yt-fullsub-model-tag");
    uiRefs.segBtns = panel.querySelectorAll(".yt-fullsub-seg button");
    uiRefs.exportBtns = panel.querySelectorAll(".yt-fullsub-link-btn");

    return true;
  }

  function updatePanelUI() {
    if (!uiRefs.panel) return;

    uiRefs.panel.style.display = state.panelOpen ? "block" : "none";

    // Update control bar badge & floating pill
    if (uiRefs.btnBadge) {
      if (state.translating) {
        uiRefs.btnBadge.textContent = `${state.progressPct}%`;
        uiRefs.btnBadge.className = "yt-fullsub-btn-badge is-loading";
      } else if (state.cues.length > 0 && state.settings.displayMode !== "off") {
        uiRefs.btnBadge.textContent = "✓";
        uiRefs.btnBadge.className = "yt-fullsub-btn-badge is-ready";
      } else {
        uiRefs.btnBadge.textContent = "";
        uiRefs.btnBadge.className = "yt-fullsub-btn-badge";
      }
    }
    if (uiRefs.fabText && uiRefs.fabDot) {
      if (state.translating) {
        uiRefs.fabText.textContent = `翻译中 ${state.progressPct}%`;
        uiRefs.fabDot.className = "yt-fullsub-fab-dot is-loading";
      } else if (state.cues.length > 0 && state.settings.displayMode !== "off") {
        uiRefs.fabText.textContent = "全文译 ✓";
        uiRefs.fabDot.className = "yt-fullsub-fab-dot is-ready";
      } else {
        uiRefs.fabText.textContent = "全文译";
        uiRefs.fabDot.className = "yt-fullsub-fab-dot";
      }
    }

    // Track selector (always render placeholder when empty)
    const sel = uiRefs.trackSelect;
    const currentKeys = Array.from(sel.options).map((o) => o.value).join(",");
    const nextKeys = state.tracks.map(makeTrackKey).join(",");
    if (sel.options.length === 0 || currentKeys !== nextKeys) {
      sel.innerHTML = "";
      if (state.tracks.length === 0) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "未检测到字幕轨（可点下方按钮重试）";
        sel.appendChild(opt);
      } else {
        for (const t of state.tracks) {
          const opt = document.createElement("option");
          opt.value = makeTrackKey(t);
          opt.textContent = `${t.name}${t.kind === "asr" ? " (自动生成)" : ""}`;
          sel.appendChild(opt);
        }
      }
    }
    if (state.selectedTrackKey) {
      sel.value = state.selectedTrackKey;
    }

    // Segmented mode buttons
    uiRefs.segBtns.forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === state.settings.displayMode);
    });

    // Primary/secondary action buttons
    if (state.translating) {
      uiRefs.primaryBtn.textContent = "停止翻译";
      uiRefs.primaryBtn.classList.add("is-danger");
      uiRefs.secondaryBtn.disabled = true;
    } else {
      uiRefs.primaryBtn.textContent = state.cues.length > 0 ? "已就绪 / 检查缓存" : "一键全文翻译";
      uiRefs.primaryBtn.classList.remove("is-danger");
      uiRefs.secondaryBtn.disabled = state.tracks.length === 0;
    }
    uiRefs.primaryBtn.disabled = false;

    // Progress
    if (state.progressText) {
      uiRefs.progressWrap.style.display = "block";
      uiRefs.progressFill.style.width = `${state.progressPct}%`;
      uiRefs.progressText.textContent = state.progressText;
    } else {
      uiRefs.progressWrap.style.display = "none";
    }

    // Error
    if (state.errorText) {
      uiRefs.errorEl.style.display = "block";
      uiRefs.errorEl.textContent = state.errorText;
    } else {
      uiRefs.errorEl.style.display = "none";
    }

    // Model tag & export buttons
    uiRefs.modelTag.textContent = state.settings.model || "Index-Translate-35B-A3B";
    const hasCues = state.cues.length > 0;
    uiRefs.exportBtns.forEach((b) => {
      b.disabled = !hasCues;
    });
  }

  // =========================
  // 9. SPA Navigation & Init
  // =========================
  async function initForVideo(videoId) {
    await cancelCurrentJob();

    state.videoId = videoId;
    state.videoTitle = "";
    state.tracks = [];
    state.selectedTrackKey = "";
    state.cues = [];
    state.progressText = "";
    state.progressPct = 0;
    state.errorText = "";
    state.fromCache = false;
    lastRenderedCueIdx = -2;
    lastRenderedKey = "";

    await loadSettings();

    // Wait for YouTube player DOM to mount
    for (let i = 0; i < 20; i++) {
      if (ensurePlayerUI()) break;
      await new Promise((r) => setTimeout(r, 300));
    }

    syncNativeCaptionVisibility();
    updatePanelUI();
    startSyncLoop();

    // Detect captionTracks robustly (bridge + DOM scripts + direct /watch HTML)
    for (let attempt = 0; attempt < 3; attempt++) {
      if (state.videoId !== videoId) return;
      const detected = await detectTracksRobust(videoId);
      state.lastDiag = detected.diag;
      if (detected.title) state.videoTitle = detected.title;
      if (detected.tracks.length > 0) {
        state.tracks = detected.tracks;
        const def = pickDefaultTrack(detected.tracks);
        state.selectedTrackKey = def ? makeTrackKey(def) : "";
        break;
      }
      await new Promise((r) => setTimeout(r, 800));
    }

    updatePanelUI();

    if (state.videoId !== videoId || state.tracks.length === 0) return;

    // Check if we already have cached translation for this video + track
    const track = getSelectedTrack();
    if (track) {
      const cacheKey = buildCacheKey(videoId, makeTrackKey(track));
      const cached = await getCachedTranslation(cacheKey);
      if (cached && Array.isArray(cached.cues) && cached.cues.length > 0) {
        state.cues = cached.cues;
        state.fromCache = true;
        state.progressPct = 100;
        state.progressText = `已加载本地缓存（共 ${cached.cues.length} 句）`;
        syncNativeCaptionVisibility();
        updatePanelUI();
        renderSubtitleAtCurrentTime(true);
        return;
      }

      // If autoTranslate is enabled and track is not already Chinese, start automatically
      const isAlreadyChinese = track.languageCode.toLowerCase().startsWith("zh");
      if (state.settings.autoTranslate && !isAlreadyChinese) {
        startFullTranslation({ forceRefresh: false });
      }
    }
  }

  function checkNavigation() {
    const vid = getCurrentVideoId();
    if (vid && vid !== state.videoId) {
      initForVideo(vid);
    } else if (!vid && state.videoId) {
      cancelCurrentJob();
      state.videoId = "";
      state.cues = [];
      if (uiRefs.overlay) uiRefs.overlay.style.display = "none";
      if (uiRefs.panel) uiRefs.panel.style.display = "none";
    }
  }

  window.addEventListener("yt-navigate-finish", () => {
    setTimeout(checkNavigation, 200);
  });

  // Fallback interval for YouTube SPA edge cases & player DOM re-renders
  setInterval(() => {
    checkNavigation();
    if (state.videoId) {
      const player = getActivePlayer();
      if (player && (!player.querySelector("#yt-fullsub-fab") || (player.querySelector(".ytp-right-controls") && !player.querySelector("#yt-fullsub-ctrl-btn")))) {
        ensurePlayerUI();
        updatePanelUI();
      }
    }
  }, 1500);

  // Initial check
  checkNavigation();
})();
