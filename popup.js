const PRESETS = {
  "bili-nailong": {
    apiBaseUrl: "https://index-translate.bilibili.com/v1",
    apiKey: "",
    model: "Index-Nailong-9B",
    batchSize: 25,
    concurrency: 2
  },
  "bili-9b": {
    apiBaseUrl: "https://index-translate.bilibili.com/v1",
    apiKey: "",
    model: "Index-Translate-9B",
    batchSize: 25,
    concurrency: 2
  },
  ollama: {
    apiBaseUrl: "http://localhost:11434/v1",
    apiKey: "ollama",
    model: "qwen2.5:7b",
    batchSize: 20,
    concurrency: 1
  }
};

const els = {
  apiBaseUrl: document.getElementById("apiBaseUrl"),
  model: document.getElementById("model"),
  apiKey: document.getElementById("apiKey"),
  targetLang: document.getElementById("targetLang"),
  batchSize: document.getElementById("batchSize"),
  concurrency: document.getElementById("concurrency"),
  fontSize: document.getElementById("fontSize"),
  fontSizeVal: document.getElementById("fontSizeVal"),
  maxWidthPct: document.getElementById("maxWidthPct"),
  maxWidthPctVal: document.getElementById("maxWidthPctVal"),
  autoTranslate: document.getElementById("autoTranslate"),
  mergeAsr: document.getElementById("mergeAsr"),
  saveBtn: document.getElementById("saveBtn"),
  testBtn: document.getElementById("testBtn"),
  clearCacheBtn: document.getElementById("clearCacheBtn"),
  statusBox: document.getElementById("statusBox")
};

function showStatus(text, kind = "info") {
  els.statusBox.style.display = "block";
  els.statusBox.className = `status ${kind}`;
  els.statusBox.textContent = text;
}

function readForm() {
  return {
    apiBaseUrl: els.apiBaseUrl.value.trim() || "https://index-translate.bilibili.com/v1",
    model: els.model.value.trim() || "Index-Translate-35B-A3B",
    apiKey: els.apiKey.value.trim(),
    targetLang: els.targetLang.value,
    batchSize: Math.max(10, Math.min(120, Number(els.batchSize.value) || 40)),
    concurrency: Math.max(1, Math.min(4, Number(els.concurrency.value) || 2)),
    fontSize: Number(els.fontSize.value) || 20,
    maxWidthPct: Number(els.maxWidthPct.value) || 86,
    autoTranslate: els.autoTranslate.checked,
    mergeAsr: els.mergeAsr.checked
  };
}

function fillForm(s) {
  els.apiBaseUrl.value = s.apiBaseUrl || "https://index-translate.bilibili.com/v1";
  els.model.value = s.model || "Index-Translate-35B-A3B";
  els.apiKey.value = s.apiKey || "";
  els.targetLang.value = s.targetLang || "简体中文";
  els.batchSize.value = s.batchSize ?? 40;
  els.concurrency.value = s.concurrency ?? 2;
  els.fontSize.value = s.fontSize ?? 20;
  els.fontSizeVal.textContent = String(s.fontSize ?? 20);
  els.maxWidthPct.value = s.maxWidthPct ?? 86;
  els.maxWidthPctVal.textContent = String(s.maxWidthPct ?? 86);
  els.autoTranslate.checked = Boolean(s.autoTranslate);
  els.mergeAsr.checked = s.mergeAsr !== false;
}

els.fontSize.addEventListener("input", () => {
  els.fontSizeVal.textContent = els.fontSize.value;
});

els.maxWidthPct.addEventListener("input", () => {
  els.maxWidthPctVal.textContent = els.maxWidthPct.value;
});

document.querySelectorAll(".preset-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const p = PRESETS[btn.dataset.preset];
    if (!p) return;
    els.apiBaseUrl.value = p.apiBaseUrl;
    els.apiKey.value = p.apiKey;
    els.model.value = p.model;
    els.batchSize.value = p.batchSize;
    els.concurrency.value = p.concurrency;
    showStatus(`已填入预设：${p.model}，记得点“保存设置”`, "info");
  });
});

els.saveBtn.addEventListener("click", async () => {
  const settings = readForm();
  await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings });

  // Notify active YouTube tabs immediately
  try {
    const tabs = await chrome.tabs.query({ url: "https://www.youtube.com/*" });
    for (const tab of tabs) {
      chrome.tabs.sendMessage(tab.id, { type: "SETTINGS_UPDATED", settings }).catch(() => {});
    }
  } catch {}

  showStatus("设置已保存！", "ok");
});

els.testBtn.addEventListener("click", async () => {
  const settings = readForm();
  showStatus(`正在测试连接 ${settings.model} ...`, "info");
  try {
    const resp = await chrome.runtime.sendMessage({ type: "TEST_API", settings });
    if (resp?.ok) {
      showStatus(`连接成功（${resp.latencyMs}ms）\n示例译文：${resp.sample}`, "ok");
    } else {
      showStatus(`连接失败：${resp?.error || "未知错误"}`, "err");
    }
  } catch (err) {
    showStatus(`连接异常：${err?.message || err}`, "err");
  }
});

els.clearCacheBtn.addEventListener("click", async () => {
  try {
    const tabs = await chrome.tabs.query({ url: "https://www.youtube.com/*" });
    if (!tabs.length) {
      showStatus("请先打开任意一个 YouTube 标签页后再清缓存", "info");
      return;
    }
    for (const tab of tabs) {
      await chrome.tabs.sendMessage(tab.id, { type: "CLEAR_LOCAL_CACHE" }).catch(() => {});
    }
    showStatus("已清空本地字幕缓存！", "ok");
  } catch (err) {
    showStatus(`清空失败：${err?.message || err}`, "err");
  }
});

// Load saved settings on open
chrome.runtime.sendMessage({ type: "GET_SETTINGS" }).then((resp) => {
  if (resp?.ok && resp.settings) {
    fillForm(resp.settings);
  }
});
