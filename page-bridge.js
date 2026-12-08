(() => {
  if (window.__ytFullSubBridgeInstalled) return;
  window.__ytFullSubBridgeInstalled = true;

  const CHANNEL = "YT_FULL_SUB_BRIDGE";
  const capturedTracks = new Map();
  const capturedPlayerResponses = new Map();
  const capturedTranscripts = new Map();

  function getCurrentVideoId() {
    try {
      const u = new URL(location.href);
      if (u.pathname === "/watch") return u.searchParams.get("v") || "";
      const m = u.pathname.match(/^\/shorts\/([^/?]+)/);
      if (m) return m[1];
    } catch {}
    return "";
  }

  function getActivePlayer() {
    const watchPlayer = document.querySelector("ytd-watch-flexy #movie_player, #player #movie_player");
    if (watchPlayer && watchPlayer.offsetWidth > 0) return watchPlayer;
    const shortsPlayer = document.querySelector("#shorts-player");
    if (shortsPlayer && shortsPlayer.offsetWidth > 0) return shortsPlayer;
    return document.getElementById("movie_player") || shortsPlayer || null;
  }

  function parseTrackKeyFromUrl(urlStr) {
    try {
      const u = new URL(urlStr, location.origin);
      const v = u.searchParams.get("v") || getCurrentVideoId() || "";
      const lang = u.searchParams.get("lang") || "";
      const kind = u.searchParams.get("kind") || "";
      const tlang = u.searchParams.get("tlang") || "";
      return { v, lang, kind, tlang, key: `${v}|${lang}|${kind}|${tlang}` };
    } catch {
      return null;
    }
  }

  function storeCapturedTimedtext(urlStr, bodyText) {
    if (!bodyText || bodyText.trim().length < 2) return;
    const info = parseTrackKeyFromUrl(urlStr);
    if (!info || !info.v) return;
    capturedTracks.set(info.key, {
      url: urlStr,
      body: bodyText,
      v: info.v,
      lang: info.lang,
      kind: info.kind,
      tlang: info.tlang,
      ts: Date.now()
    });
    window.postMessage(
      {
        channel: CHANNEL,
        type: "TIMEDTEXT_CAPTURED",
        payload: { v: info.v, lang: info.lang, kind: info.kind, tlang: info.tlang }
      },
      "*"
    );
  }

  function storePlayerResponseJson(jsonText) {
    try {
      const data = JSON.parse(jsonText);
      const vid = data?.videoDetails?.videoId;
      if (vid) {
        capturedPlayerResponses.set(vid, data);
      }
    } catch {}
  }

  function storeTranscriptJson(jsonText) {
    try {
      const data = JSON.parse(jsonText);
      const vid = getCurrentVideoId();
      if (vid && jsonText.includes("transcriptSegmentRenderer")) {
        capturedTranscripts.set(vid, data);
      }
    } catch {}
  }

  // Hook fetch
  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const resp = await origFetch.apply(this, args);
    try {
      const reqUrl = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
      if (reqUrl.includes("/api/timedtext")) {
        resp.clone().text().then((text) => storeCapturedTimedtext(reqUrl, text)).catch(() => {});
      } else if (reqUrl.includes("/youtubei/v1/player")) {
        resp.clone().text().then((text) => storePlayerResponseJson(text)).catch(() => {});
      } else if (reqUrl.includes("/youtubei/v1/get_transcript")) {
        resp.clone().text().then((text) => storeTranscriptJson(text)).catch(() => {});
      }
    } catch {}
    return resp;
  };

  // Hook XHR
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__ytSubUrl = typeof url === "string" ? url : "";
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    if (this.__ytSubUrl) {
      if (this.__ytSubUrl.includes("/api/timedtext")) {
        this.addEventListener("load", function () {
          try {
            if (this.status >= 200 && this.status < 300 && this.responseText) {
              storeCapturedTimedtext(this.__ytSubUrl, this.responseText);
            }
          } catch {}
        });
      } else if (this.__ytSubUrl.includes("/youtubei/v1/player")) {
        this.addEventListener("load", function () {
          try {
            if (this.status >= 200 && this.status < 300 && this.responseText) {
              storePlayerResponseJson(this.responseText);
            }
          } catch {}
        });
      } else if (this.__ytSubUrl.includes("/youtubei/v1/get_transcript")) {
        this.addEventListener("load", function () {
          try {
            if (this.status >= 200 && this.status < 300 && this.responseText) {
              storeTranscriptJson(this.responseText);
            }
          } catch {}
        });
      }
    }
    return origSend.apply(this, args);
  };

  function getTracksFromPlayerResponse(pr) {
    const arr = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    return Array.isArray(arr) ? arr : [];
  }

  function normalizeTracks(rawTracks) {
    if (!Array.isArray(rawTracks)) return [];
    const seen = new Set();
    const out = [];
    for (const t of rawTracks) {
      if (!t) continue;
      const languageCode = t.languageCode || t.lang || "";
      const kind = t.kind || "";
      const vssId = t.vssId || "";
      const dedupeKey = `${languageCode}|${kind}|${vssId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        baseUrl: t.baseUrl || t.url || "",
        languageCode,
        vssId,
        kind,
        name:
          t.name?.simpleText ||
          (Array.isArray(t.name?.runs) ? t.name.runs.map((r) => r.text).join("") : "") ||
          t.displayName ||
          t.languageName ||
          languageCode ||
          "Unknown"
      });
    }
    return out;
  }

  function extractJsonArrayAfter(text, marker) {
    const idx = text.indexOf(marker);
    if (idx === -1) return null;
    const start = text.indexOf("[", idx + marker.length - 1);
    if (start === -1) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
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
              return JSON.parse(text.slice(start, i + 1));
            } catch {
              return null;
            }
          }
        }
      }
    }
    return null;
  }

  async function fetchTracksViaInnertube(videoId) {
    if (!videoId) return null;
    try {
      const apiKey = window.ytcfg?.get?.("INNERTUBE_API_KEY");
      const context = window.ytcfg?.get?.("INNERTUBE_CONTEXT");
      if (!apiKey || !context) return null;

      const resp = await origFetch.call(
        window,
        `/youtubei/v1/player?key=${encodeURIComponent(apiKey)}&prettyPrint=false`,
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ videoId, context })
        }
      );
      if (!resp.ok) return null;
      const data = await resp.json();
      if (data?.videoDetails?.videoId === videoId) {
        capturedPlayerResponses.set(videoId, data);
        return data;
      }
    } catch {}
    return null;
  }

  async function fetchTracksFromWatchHtml(videoId) {
    if (!videoId) return [];
    try {
      const resp = await origFetch.call(window, `/watch?v=${encodeURIComponent(videoId)}`, {
        credentials: "include"
      });
      if (!resp.ok) return [];
      const html = await resp.text();
      const tracks = extractJsonArrayAfter(html, '"captionTracks":[');
      if (Array.isArray(tracks) && tracks.length > 0) {
        return tracks;
      }
    } catch {}
    return [];
  }

  async function extractTracksAndMeta(requestedVideoId) {
    const vid = requestedVideoId || getCurrentVideoId();
    let title = document.title.replace(/\s*-\s*YouTube$/, "");
    let rawTracks = [];

    const tryCandidatePR = (pr) => {
      if (!pr) return false;
      const prVid = pr?.videoDetails?.videoId;
      if (vid && prVid && prVid !== vid) return false;
      if (pr?.videoDetails?.title) title = pr.videoDetails.title;
      const tracks = getTracksFromPlayerResponse(pr);
      if (tracks.length > 0) {
        rawTracks = tracks;
        return true;
      }
      return false;
    };

    // Source 1: Captured /youtubei/v1/player
    if (vid && capturedPlayerResponses.has(vid)) {
      tryCandidatePR(capturedPlayerResponses.get(vid));
    }

    // Source 2: Active player getPlayerResponse()
    if (!rawTracks.length) {
      const player = getActivePlayer();
      if (player && typeof player.getPlayerResponse === "function") {
        try {
          tryCandidatePR(player.getPlayerResponse());
        } catch {}
      }
    }

    // Source 3: ytd-watch-flexy internal playerData
    if (!rawTracks.length) {
      try {
        const flexy = document.querySelector("ytd-watch-flexy");
        tryCandidatePR(flexy?.playerData || flexy?.__data?.playerData);
      } catch {}
    }

    // Source 4: window.ytInitialPlayerResponse (only when videoId matches)
    if (!rawTracks.length && window.ytInitialPlayerResponse) {
      tryCandidatePR(window.ytInitialPlayerResponse);
    }

    // Source 5: Player captions module tracklist
    if (!rawTracks.length) {
      const player = getActivePlayer();
      if (player) {
        try {
          if (typeof player.loadModule === "function") player.loadModule("captions");
          for (let i = 0; i < 4; i++) {
            const list = typeof player.getOption === "function" ? player.getOption("captions", "tracklist") : null;
            if (Array.isArray(list) && list.length > 0) {
              rawTracks = list;
              break;
            }
            await new Promise((r) => setTimeout(r, 250));
          }
        } catch {}
      }
    }

    // Source 6: Same-origin YouTube Innertube /youtubei/v1/player
    if (!rawTracks.length && vid) {
      const pr = await fetchTracksViaInnertube(vid);
      if (pr) tryCandidatePR(pr);
    }

    // Source 7: Same-origin /watch?v=... HTML parse of "captionTracks":[...]
    if (!rawTracks.length && vid) {
      const htmlTracks = await fetchTracksFromWatchHtml(vid);
      if (htmlTracks.length > 0) {
        rawTracks = htmlTracks;
      }
    }

    // Source 8: Any already-captured timedtext request for this videoId
    if (!rawTracks.length && vid) {
      for (const entry of capturedTracks.values()) {
        if (entry.v === vid && !entry.tlang) {
          rawTracks.push({
            baseUrl: entry.url,
            languageCode: entry.lang || "auto",
            kind: entry.kind || "",
            name: { simpleText: entry.lang || "已捕获字幕" }
          });
        }
      }
    }

    return {
      videoId: vid,
      title,
      tracks: normalizeTracks(rawTracks)
    };
  }

  function findCaptured(videoId, lang, kind) {
    const exactKey = `${videoId}|${lang}|${kind || ""}|`;
    if (capturedTracks.has(exactKey)) return capturedTracks.get(exactKey);

    for (const entry of capturedTracks.values()) {
      if (entry.v === videoId && entry.lang === lang && !entry.tlang) {
        return entry;
      }
    }
    for (const entry of capturedTracks.values()) {
      if (entry.v === videoId && !entry.tlang) {
        return entry;
      }
    }
    return null;
  }

  async function tryFetchTrackDirectly(baseUrl) {
    if (!baseUrl) return "";
    try {
      const u = new URL(baseUrl, location.origin);
      u.searchParams.set("fmt", "json3");
      const resp = await origFetch.call(window, u.toString(), { credentials: "include" });
      if (resp.ok) {
        const text = await resp.text();
        if (text && text.trim().length > 2) return text;
      }
    } catch {}

    try {
      const resp = await origFetch.call(window, baseUrl, { credentials: "include" });
      if (resp.ok) {
        const text = await resp.text();
        if (text && text.trim().length > 2) return text;
      }
    } catch {}

    return "";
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

  async function tryFetchFromPerformance(videoId) {
    const urls = findTimedtextUrlsFromPerformance(videoId);
    for (const url of urls.slice(0, 4)) {
      try {
        const resp = await origFetch.call(window, url, { credentials: "include" });
        if (resp.ok) {
          const text = await resp.text();
          if (text && text.trim().length > 2) {
            return { body: text, url };
          }
        }
      } catch {}
    }
    return null;
  }

  async function triggerPlayerCaptionLoad(videoId, track) {
    const player = getActivePlayer();
    if (!player) return null;

    const ccBtn = player.querySelector(".ytp-subtitles-button");
    const wasPressed = ccBtn ? ccBtn.getAttribute("aria-pressed") === "true" : false;

    try {
      if (typeof player.loadModule === "function") {
        player.loadModule("captions");
      }
      if (ccBtn) {
        if (wasPressed) {
          ccBtn.click();
          await new Promise((r) => setTimeout(r, 200));
        }
        ccBtn.click();
      }
      if (typeof player.setOption === "function" && track?.languageCode) {
        player.setOption("captions", "track", {
          languageCode: track.languageCode,
          kind: track.kind || undefined
        });
      }

      const start = Date.now();
      while (Date.now() - start < 4500) {
        const hit = findCaptured(videoId, track?.languageCode || "", track?.kind || "");
        if (hit && hit.body) return hit;

        const perfHit = await tryFetchFromPerformance(videoId);
        if (perfHit && perfHit.body) return perfHit;

        await new Promise((r) => setTimeout(r, 300));
      }
    } catch {}
    return null;
  }

  async function fetchSubtitleViaAndroidClient(videoId, track) {
    if (!videoId) return "";
    try {
      const apiKey = window.ytcfg?.get?.("INNERTUBE_API_KEY");
      if (!apiKey) return "";
      const resp = await origFetch.call(
        window,
        `/youtubei/v1/player?key=${encodeURIComponent(apiKey)}&prettyPrint=false`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            videoId,
            context: {
              client: {
                clientName: "ANDROID",
                clientVersion: "20.10.38"
              }
            }
          })
        }
      );
      if (!resp.ok) return "";
      const data = await resp.json();
      const tracks = normalizeTracks(getTracksFromPlayerResponse(data));
      const matched =
        tracks.find((t) => t.languageCode === track?.languageCode && t.kind === (track?.kind || "")) ||
        tracks.find((t) => t.languageCode === track?.languageCode) ||
        tracks[0];
      if (!matched?.baseUrl) return "";
      return await tryFetchTrackDirectly(matched.baseUrl);
    } catch {
      return "";
    }
  }

  async function fetchSubtitleContent(videoId, track) {
    const trace = [];

    const cached = findCaptured(videoId, track?.languageCode || "", track?.kind || "");
    if (cached && cached.body) {
      return { ok: true, body: cached.body, source: "captured" };
    }
    trace.push("hook=0");

    // PerformanceResourceTiming contains the real pot-signed timedtext URL requested by YouTube itself,
    // even if another extension (like FluentRead) overrode fetch/XHR!
    const perfInitial = await tryFetchFromPerformance(videoId);
    if (perfInitial && perfInitial.body) {
      return { ok: true, body: perfInitial.body, source: "performance" };
    }
    trace.push(`perf0=${findTimedtextUrlsFromPerformance(videoId).length}`);

    if (track?.baseUrl) {
      const direct = await tryFetchTrackDirectly(track.baseUrl);
      if (direct) {
        return { ok: true, body: direct, source: "direct" };
      }
    }
    trace.push("direct=0");

    const triggered = await triggerPlayerCaptionLoad(videoId, track);
    if (triggered && triggered.body) {
      return { ok: true, body: triggered.body, source: "triggered" };
    }
    trace.push(`perf1=${findTimedtextUrlsFromPerformance(videoId).length}`);

    const androidBody = await fetchSubtitleViaAndroidClient(videoId, track);
    if (androidBody) {
      return { ok: true, body: androidBody, source: "android_innertube" };
    }
    trace.push("android=0");

    if (capturedTranscripts.has(videoId)) {
      return {
        ok: true,
        transcriptJson: capturedTranscripts.get(videoId),
        source: "captured_transcript"
      };
    }

    return {
      ok: false,
      error: `timedtext无数据(${trace.join(",")})`
    };
  }

  window.addEventListener("message", async (event) => {
    if (event.source !== window || !event.data || event.data.channel !== CHANNEL) return;
    const { type, requestId, payload } = event.data;

    try {
      if (type === "GET_TRACKS") {
        const data = await extractTracksAndMeta(payload?.videoId);
        window.postMessage(
          { channel: CHANNEL, type: "GET_TRACKS_RESULT", requestId, payload: data },
          "*"
        );
        return;
      }

      if (type === "FETCH_SUBTITLE") {
        const result = await fetchSubtitleContent(payload.videoId, payload.track);
        window.postMessage(
          { channel: CHANNEL, type: "FETCH_SUBTITLE_RESULT", requestId, payload: result },
          "*"
        );
      }
    } catch (err) {
      window.postMessage(
        {
          channel: CHANNEL,
          type: `${type}_RESULT`,
          requestId,
          payload: { ok: false, tracks: [], error: err?.message || "Bridge error" }
        },
        "*"
      );
    }
  });
})();
