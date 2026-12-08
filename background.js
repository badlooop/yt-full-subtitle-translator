const DEFAULT_SETTINGS = {
  apiBaseUrl: "https://index-translate.bilibili.com/v1",
  apiKey: "",
  model: "Index-Nailong-9B",
  targetLang: "简体中文",
  batchSize: 25,
  concurrency: 2,
  autoTranslate: false,
  displayMode: "bilingual", // "bilingual" | "translated" | "off"
  fontSize: 20,
  bgOpacity: 0.72,
  bottomOffset: 56,
  maxWidthPct: 86,
  mergeAsr: true
};

// Active translation jobs keyed by jobId so tabs can cancel cleanly
const activeJobs = new Map();

async function getSettings() {
  const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

function buildChatCompletionsUrl(baseUrl) {
  const trimmed = (baseUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "https://index-translate.bilibili.com/v1/chat/completions";
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  return `${trimmed}/chat/completions`;
}

function stripThinkingTags(text) {
  if (!text) return "";
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

function parseNumberedLines(rawText, expectedIndices) {
  const cleaned = stripThinkingTags(rawText);
  const result = new Map();
  const expectedSet = new Set(expectedIndices);

  const lines = cleaned.split(/\r?\n/);
  let currentIdx = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Match formats like [12] text, [12]: text, 12. text (prefer [12])
    const bracketMatch = line.match(/^\[(\d+)\]\s*[:：]?\s*(.*)$/);
    if (bracketMatch) {
      const idx = Number(bracketMatch[1]);
      if (expectedSet.has(idx)) {
        currentIdx = idx;
        result.set(idx, bracketMatch[2].trim());
        continue;
      }
    }

    // Continuation line for the previous index if model wrapped a sentence
    if (currentIdx !== null && result.has(currentIdx)) {
      const prev = result.get(currentIdx);
      result.set(currentIdx, prev ? `${prev} ${line}` : line);
    }
  }

  // Fallback: if model omitted [idx] completely but returned the exact same number of non-empty lines
  if (result.size === 0) {
    const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
    if (nonEmpty.length === expectedIndices.length) {
      expectedIndices.forEach((idx, i) => {
        result.set(idx, nonEmpty[i].replace(/^\[\d+\]\s*/, "").trim());
      });
    }
  }

  return result;
}

async function callLLM({ settings, messages, signal, temperature = 0.2, onLine = null }) {
  const url = buildChatCompletionsUrl(settings.apiBaseUrl);
  const headers = {
    "Content-Type": "application/json"
  };
  const key = (settings.apiKey || "").trim() || "EMPTY";
  headers["Authorization"] = `Bearer ${key}`;

  const useStream = typeof onLine === "function";
  const body = {
    model: (settings.model || "Index-Nailong-9B").trim(),
    messages,
    temperature,
    stream: useStream
  };

  const resp = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal
  });

  if (!resp.ok) {
    let errDetail = "";
    try {
      errDetail = await resp.text();
    } catch {}
    throw new Error(`API HTTP ${resp.status}: ${errDetail.slice(0, 160)}`);
  }

  const contentType = (resp.headers.get("content-type") || "").toLowerCase();
  if (useStream && contentType.includes("text/event-stream") && resp.body) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let sseBuf = "";
    let fullText = "";
    let lineBuf = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });

      const frames = sseBuf.split(/\r?\n/);
      sseBuf = frames.pop() || "";

      for (const frame of frames) {
        const trimmed = frame.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const obj = JSON.parse(payload);
          const delta = obj?.choices?.[0]?.delta?.content;
          if (typeof delta === "string" && delta.length > 0) {
            fullText += delta;
            lineBuf += delta;
            let nlIdx;
            while ((nlIdx = lineBuf.indexOf("\n")) !== -1) {
              const completedLine = lineBuf.slice(0, nlIdx).trim();
              lineBuf = lineBuf.slice(nlIdx + 1);
              if (completedLine) onLine(completedLine);
            }
          }
        } catch {}
      }
    }

    if (lineBuf.trim()) {
      onLine(lineBuf.trim());
    }
    if (!fullText.trim()) {
      throw new Error("大模型流式返回内容为空");
    }
    return fullText;
  }

  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("大模型返回内容为空");
  }
  return content;
}

function buildBatchMessages({ videoTitle, targetLang, batchItems, contextItems }) {
  const systemPrompt = [
    `You are an expert video subtitle translator specializing in natural, idiomatic ${targetLang}.`,
    `Translate the numbered subtitle lines into ${targetLang} while maintaining consistent terminology, speaker tone, and narrative flow across the whole video.`,
    `Rules:`,
    `1. Keep the EXACT "[number]" prefix at the start of every line.`,
    `2. Output ONE translated line per input line, in the exact same order. Never merge, skip, or add extra lines.`,
    `3. Do NOT translate the reference context section.`,
    `4. Output ONLY the translated numbered lines with no explanations, markdown fences, or extra commentary.`
  ].join("\n");

  const userParts = [];
  if (videoTitle) {
    userParts.push(`Video title: ${videoTitle}`);
  }
  if (contextItems && contextItems.length > 0) {
    userParts.push(
      `Previous context (for reference ONLY, DO NOT include in your output):`
    );
    for (const ctx of contextItems) {
      userParts.push(`- ${ctx.text}${ctx.translated ? ` => ${ctx.translated}` : ""}`);
    }
  }

  userParts.push(`\nTranslate the following subtitle lines into ${targetLang}:`);
  for (const item of batchItems) {
    const cleanText = item.text.replace(/\s+/g, " ").trim();
    userParts.push(`[${item.index}] ${cleanText}`);
  }

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: userParts.join("\n") }
  ];
}

async function translateBatchWithRetry({
  settings,
  videoTitle,
  batchItems,
  contextItems,
  signal,
  onStreamLine,
  onStatus
}) {
  const expectedIndices = batchItems.map((b) => b.index);
  const expectedSet = new Set(expectedIndices);
  const messages = buildBatchMessages({
    videoTitle,
    targetLang: settings.targetLang,
    batchItems,
    contextItems
  });

  let lastErr = null;
  let parsed = new Map();

  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal.aborted) throw new Error("CANCELLED");
    try {
      const raw = await callLLM({
        settings,
        messages,
        signal,
        onLine: (line) => {
          const m = line.match(/^\[(\d+)\]\s*[:：]?\s*(.+)$/);
          if (m) {
            const idx = Number(m[1]);
            const text = m[2].trim();
            if (expectedSet.has(idx) && text && typeof onStreamLine === "function") {
              onStreamLine(idx, text);
            }
          }
        }
      });
      parsed = parseNumberedLines(raw, expectedIndices);
      if (parsed.size > 0) break;
      lastErr = new Error("解析译文格式失败");
    } catch (err) {
      if (signal.aborted) throw new Error("CANCELLED");
      lastErr = err;
      if (typeof onStatus === "function") {
        onStatus(`第 ${attempt + 1} 次请求异常（${err.message}），正在重试...`);
      }
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
  }

  if (parsed.size === 0 && lastErr) {
    throw lastErr;
  }

  // Repair missing indices if any lines were skipped by the LLM
  const missing = batchItems.filter((item) => !parsed.has(item.index));
  if (missing.length > 0 && missing.length < batchItems.length && !signal.aborted) {
    try {
      const repairMessages = buildBatchMessages({
        videoTitle,
        targetLang: settings.targetLang,
        batchItems: missing,
        contextItems
      });
      const rawRepair = await callLLM({ settings, messages: repairMessages, signal });
      const repaired = parseNumberedLines(rawRepair, missing.map((m) => m.index));
      for (const [k, v] of repaired.entries()) {
        parsed.set(k, v);
      }
    } catch {
      // Non-fatal: keep what we already translated
    }
  }

  return parsed;
}

async function runFullTranslationJob({ jobId, tabId, videoId, videoTitle, cues }) {
  const controller = new AbortController();
  activeJobs.set(jobId, controller);
  const signal = controller.signal;

  const settings = await getSettings();
  const batchSize = Math.max(10, Math.min(120, Number(settings.batchSize) || 40));
  const concurrency = Math.max(1, Math.min(4, Number(settings.concurrency) || 2));

  const batches = [];
  for (let i = 0; i < cues.length; i += batchSize) {
    batches.push(cues.slice(i, i + batchSize));
  }

  const translatedMap = new Map();
  let completedCues = 0;
  let completedBatches = 0;

  const sendUpdate = (type, payload) => {
    chrome.tabs.sendMessage(tabId, { type, jobId, videoId, ...payload }).catch(() => {});
  };

  sendUpdate("TRANSLATION_PROGRESS", {
    completedCues: 0,
    totalCues: cues.length,
    completedBatches: 0,
    totalBatches: batches.length
  });

  try {
    // Process in waves of `concurrency` so each wave can still receive previous wave's translated tail as context
    for (let waveStart = 0; waveStart < batches.length; waveStart += concurrency) {
      if (signal.aborted) throw new Error("CANCELLED");

      const wave = batches.slice(waveStart, waveStart + concurrency);
      const wavePromises = wave.map(async (batchItems, offset) => {
        const batchIdx = waveStart + offset;
        // Take last 3 cues from previous batch as narrative context
        const contextItems = [];
        if (batchIdx > 0) {
          const prevBatch = batches[batchIdx - 1];
          const tail = prevBatch.slice(-3);
          for (const item of tail) {
            contextItems.push({
              text: item.text,
              translated: translatedMap.get(item.index) || ""
            });
          }
        }

        const resultMap = await translateBatchWithRetry({
          settings,
          videoTitle,
          batchItems,
          contextItems,
          signal,
          onStreamLine: (idx, text) => {
            if (!translatedMap.has(idx)) {
              translatedMap.set(idx, text);
              sendUpdate("TRANSLATION_STREAM_PATCH", {
                patch: { [idx]: text },
                translatedCount: translatedMap.size,
                totalCues: cues.length
              });
            }
          },
          onStatus: (statusText) => {
            sendUpdate("TRANSLATION_STATUS", { statusText });
          }
        });

        const patch = {};
        for (const item of batchItems) {
          const t = resultMap.get(item.index) || "";
          if (t) {
            translatedMap.set(item.index, t);
            patch[item.index] = t;
          }
        }

        completedBatches += 1;
        completedCues += batchItems.length;

        sendUpdate("TRANSLATION_BATCH_DONE", {
          patch,
          completedCues: Math.min(completedCues, cues.length),
          totalCues: cues.length,
          completedBatches,
          totalBatches: batches.length
        });
      });

      await Promise.all(wavePromises);
    }

    sendUpdate("TRANSLATION_COMPLETE", {
      totalCues: cues.length,
      translatedCount: translatedMap.size
    });
  } catch (err) {
    if (err?.message === "CANCELLED" || signal.aborted) {
      sendUpdate("TRANSLATION_CANCELLED", {});
    } else {
      sendUpdate("TRANSLATION_ERROR", {
        error: err?.message || "翻译过程中发生未知错误"
      });
    }
  } finally {
    activeJobs.delete(jobId);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === "GET_SETTINGS") {
    getSettings().then((settings) => sendResponse({ ok: true, settings }));
    return true;
  }

  if (message.type === "SAVE_SETTINGS") {
    chrome.storage.sync.set(message.settings || {}).then(() => {
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === "TEST_API") {
    const testSettings = { ...DEFAULT_SETTINGS, ...(message.settings || {}) };
    const start = Date.now();
    callLLM({
      settings: testSettings,
      messages: [
        { role: "system", content: "Translate to Simplified Chinese. Output only the translation." },
        { role: "user", content: "[0] Hello YouTube, full subtitle translation is ready!" }
      ],
      signal: AbortSignal.timeout(20000)
    })
      .then((content) => {
        sendResponse({
          ok: true,
          latencyMs: Date.now() - start,
          sample: stripThinkingTags(content)
        });
      })
      .catch((err) => {
        sendResponse({
          ok: false,
          error: err?.message || "连接失败"
        });
      });
    return true;
  }

  if (message.type === "START_FULL_TRANSLATION") {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "找不到标签页" });
      return;
    }
    const { jobId, videoId, videoTitle, cues } = message;
    // Cancel any existing job with same id
    if (activeJobs.has(jobId)) {
      activeJobs.get(jobId).abort();
      activeJobs.delete(jobId);
    }
    runFullTranslationJob({ jobId, tabId, videoId, videoTitle, cues });
    sendResponse({ ok: true });
    return true;
  }

  if (message.type === "CANCEL_TRANSLATION") {
    const { jobId } = message;
    if (jobId && activeJobs.has(jobId)) {
      activeJobs.get(jobId).abort();
      activeJobs.delete(jobId);
    }
    sendResponse({ ok: true });
    return true;
  }
});
