const STORAGE_KEY = "youtubeDanmuReplaySettings";

const DEFAULT_SETTINGS = {
  enabled: true,
  fontSize: 22,
  opacity: 0.92,
  duration: 8.5,
  density: 0.85,
  showAuthor: true,
  showPaid: true
};

const controls = {
  enabled: document.querySelector("#enabled"),
  fontSize: document.querySelector("#fontSize"),
  opacity: document.querySelector("#opacity"),
  duration: document.querySelector("#duration"),
  density: document.querySelector("#density"),
  showAuthor: document.querySelector("#showAuthor"),
  showPaid: document.querySelector("#showPaid")
};

const outputs = {
  fontSize: document.querySelector("#fontSizeValue"),
  opacity: document.querySelector("#opacityValue"),
  duration: document.querySelector("#durationValue"),
  density: document.querySelector("#densityValue")
};

const status = document.querySelector("#status");
let settings = { ...DEFAULT_SETTINGS };

init();

async function init() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  settings = normalizeSettings(stored[STORAGE_KEY] || {});
  render();
  bindControls();
  await refreshTabStatus();
}

function bindControls() {
  for (const [key, input] of Object.entries(controls)) {
    const eventName = input.type === "range" ? "input" : "change";
    input.addEventListener(eventName, () => {
      const value = input.type === "checkbox" ? input.checked : Number(input.value);
      settings = normalizeSettings({ ...settings, [key]: value });
      render();
      void chrome.storage.local.set({ [STORAGE_KEY]: settings });
    });
  }
}

function render() {
  controls.enabled.checked = settings.enabled;
  controls.fontSize.value = settings.fontSize;
  controls.opacity.value = settings.opacity;
  controls.duration.value = settings.duration;
  controls.density.value = settings.density;
  controls.showAuthor.checked = settings.showAuthor;
  controls.showPaid.checked = settings.showPaid;

  outputs.fontSize.textContent = `${settings.fontSize}px`;
  outputs.opacity.textContent = `${Math.round(settings.opacity * 100)}%`;
  outputs.duration.textContent = `${settings.duration}s`;
  outputs.density.textContent = `${Math.round(settings.density * 100)}%`;
}

async function refreshTabStatus() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url?.includes("youtube.com")) {
    status.textContent = "打开 YouTube 直播回放页后自动显示。";
    return;
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: "ydm:get-state" });
    if (!response?.watchPage) {
      status.textContent = "当前不是 YouTube 播放页。";
      return;
    }
    if (!response.active) {
      status.textContent = "正在等待播放器载入。";
      return;
    }
    const stats = response.stats;
    if (stats?.state === "unavailable") {
      status.textContent = "这个视频没有可读取的聊天回放。";
      return;
    }
    const loadedThrough = formatTime(stats?.loadedThroughMs || 0);
    const current = formatTime(stats?.currentTimeMs || 0);
    const waiting = stats?.waitingForTimeline ? "，正在追当前播放点" : "";
    const mirrored = stats?.mirrored ? `，同步面板 ${stats.mirrored} 条` : "";
    status.textContent = `已缓冲 ${stats?.loaded || 0} 条，显示 ${stats?.shown || 0} 条${mirrored}。聊天 ${loadedThrough} / 当前 ${current}${waiting}。`;
  } catch (_error) {
    status.textContent = "刷新 YouTube 页面后即可启用。";
  }
}

function normalizeSettings(value) {
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : DEFAULT_SETTINGS.enabled,
    fontSize: clampNumber(value.fontSize, 14, 42, DEFAULT_SETTINGS.fontSize),
    opacity: clampNumber(value.opacity, 0.2, 1, DEFAULT_SETTINGS.opacity),
    duration: clampNumber(value.duration, 4, 16, DEFAULT_SETTINGS.duration),
    density: clampNumber(value.density, 0.2, 1, DEFAULT_SETTINGS.density),
    showAuthor: typeof value.showAuthor === "boolean" ? value.showAuthor : DEFAULT_SETTINGS.showAuthor,
    showPaid: typeof value.showPaid === "boolean" ? value.showPaid : DEFAULT_SETTINGS.showPaid
  };
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function formatTime(timeMs) {
  const totalSeconds = Math.max(0, Math.floor(timeMs / 1000));
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const parts = hours > 0
    ? [hours, minutes.toString().padStart(2, "0"), seconds.toString().padStart(2, "0")]
    : [minutes, seconds.toString().padStart(2, "0")];
  return parts.join(":");
}
