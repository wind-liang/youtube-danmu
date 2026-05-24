(() => {
  "use strict";

  const DEFAULT_SETTINGS = {
    enabled: true,
    fontSize: 22,
    opacity: 0.92,
    duration: 8.5,
    density: 0.85,
    showAuthor: true,
    showPaid: true
  };

  const STORAGE_KEY = "youtubeDanmuReplaySettings";
  const BUFFER_AHEAD_MS = 120_000;
  const FETCH_BATCH_LIMIT = 32;
  const FETCH_IDLE_DELAY_MS = 80;
  const SEEK_THRESHOLD_MS = 2500;
  const DISPATCH_LOOKAHEAD_MS = 180;
  const BUFFER_REQUEST_INTERVAL_MS = 700;
  const STATUS_UPDATE_INTERVAL_MS = 1200;
  const CHAT_FRAME_MESSAGE_DEDUPE_MS = 90_000;

  let app = null;
  let lastUrl = location.href;
  let pendingFrameMessages = [];
  const frameMessageKeys = new Map();

  bootstrap();

  function bootstrap() {
    if (window.top !== window) {
      if (isLiveChatFrame()) bootstrapChatFrameBridge();
      return;
    }

    observeYouTubeNavigation();
    void maybeStart();
  }

  function observeYouTubeNavigation() {
    window.addEventListener("yt-navigate-finish", () => void maybeStart(), true);
    window.addEventListener("yt-page-data-updated", () => void maybeStart(), true);

    const check = () => {
      if (lastUrl !== location.href) {
        lastUrl = location.href;
        void maybeStart();
      }
    };

    const wrapHistory = (name) => {
      const original = history[name];
      history[name] = function wrappedHistoryMethod(...args) {
        const result = original.apply(this, args);
        queueMicrotask(check);
        return result;
      };
    };

    wrapHistory("pushState");
    wrapHistory("replaceState");
    window.addEventListener("popstate", check, true);
    window.addEventListener("message", (event) => {
      if (event.source === window) return;
      if (event.origin !== location.origin) return;
      if (event.data?.source !== "youtube-danmu-replay" || event.data?.type !== "chat-frame-message") return;
      const message = event.data.message;
      const currentVideoId = app?.videoId || getVideoId();
      if (message?.videoId && currentVideoId && message.videoId !== currentVideoId) return;

      if (app?.host) {
        app.emitFrameMessage(message);
      } else {
        pendingFrameMessages.push(message);
        pendingFrameMessages = pendingFrameMessages.slice(-80);
      }
    });
    setInterval(check, 1000);

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes[STORAGE_KEY]) return;
      const next = normalizeSettings(changes[STORAGE_KEY].newValue || {});
      app?.updateSettings(next);
    });

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === "ydm:get-state") {
        sendResponse({
          active: Boolean(app),
          watchPage: isWatchPage(),
          settings: app?.settings || DEFAULT_SETTINGS,
          stats: app?.stats || null
        });
      }
    });
  }

  async function maybeStart() {
    if (!isWatchPage()) {
      app?.destroy();
      app = null;
      clearFrameMessageState();
      cleanupHiddenChatFrames("");
      return;
    }

    await waitForWatchPage();
    const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
    const player = document.querySelector(".html5-video-player") || document.querySelector("#movie_player");

    if (!video || !player) return;

    const videoId = getVideoId();
    if (!videoId) return;

    if (app?.videoId === videoId && app.video === video) {
      app.attachToPlayer(player);
      return;
    }

    app?.destroy();
    clearFrameMessageState();
    const settings = await loadSettings();
    app = new DanmuApp({ videoId, video, player, settings });
    void app.start();
  }

  function bootstrapChatFrameBridge() {
    const seen = new WeakSet();
    let started = false;
    const bridgeVideoId = getChatFrameVideoId();

    const start = () => {
      const root = document.querySelector("yt-live-chat-app") || document.body;
      if (!root || started) return;
      started = true;

      const scan = () => {
        for (const node of findChatMessageNodes()) {
          if (seen.has(node)) continue;
          seen.add(node);
          const message = parseChatFrameNode(node);
          if (!message?.text) continue;
          window.top.postMessage({
            source: "youtube-danmu-replay",
            type: "chat-frame-message",
            message: {
              ...message,
              videoId: bridgeVideoId || getChatFrameVideoId()
            }
          }, location.origin);
        }
      };

      scan();
      const observer = new MutationObserver(scan);
      observer.observe(root, { childList: true, subtree: true });
    };

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", start, { once: true });
    } else {
      start();
    }
  }

  function isWatchPage() {
    return location.hostname.endsWith("youtube.com") && (location.pathname === "/watch" || location.pathname.startsWith("/live/"));
  }

  function isLiveChatFrame() {
    return location.hostname.endsWith("youtube.com") && (
      location.pathname.includes("live_chat_replay") ||
      location.pathname.includes("live_chat")
    );
  }

  function getVideoId() {
    const url = new URL(location.href);
    const watchId = url.searchParams.get("v");
    if (watchId) return watchId;
    const liveMatch = location.pathname.match(/^\/live\/([^/?#]+)/);
    return liveMatch?.[1] || "";
  }

  function getChatFrameVideoId() {
    const hashParams = new URLSearchParams(location.hash.replace(/^#/, ""));
    const hashVideoId = hashParams.get("ydmVideoId");
    if (hashVideoId) return hashVideoId;

    const urlVideoId = new URL(location.href).searchParams.get("v");
    if (urlVideoId) return urlVideoId;

    try {
      const topUrl = new URL(window.top.location.href);
      return topUrl.searchParams.get("v") || topUrl.pathname.match(/^\/live\/([^/?#]+)/)?.[1] || "";
    } catch (_error) {
      return "";
    }
  }

  async function waitForWatchPage() {
    for (let i = 0; i < 60; i += 1) {
      if (document.querySelector("video") && (document.querySelector(".html5-video-player") || document.querySelector("#movie_player"))) {
        return;
      }
      await delay(250);
    }
  }

  async function loadSettings() {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    return normalizeSettings(stored[STORAGE_KEY] || {});
  }

  async function saveSettings(next) {
    const settings = normalizeSettings(next);
    await chrome.storage.local.set({ [STORAGE_KEY]: settings });
    return settings;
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

  function clearFrameMessageState() {
    pendingFrameMessages = [];
    frameMessageKeys.clear();
  }

  function cleanupHiddenChatFrames(currentVideoId) {
    for (const iframe of document.querySelectorAll("iframe.ydm-hidden-chat-frame")) {
      if (!currentVideoId || iframe.dataset.ydmHiddenChat !== currentVideoId) {
        iframe.remove();
      }
    }
  }

  function clampNumber(value, min, max, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
  }

  class DanmuApp {
    constructor({ videoId, video, player, settings }) {
      this.videoId = videoId;
      this.video = video;
      this.player = player;
      this.settings = settings;
      this.client = null;
      this.hiddenChatFrame = null;
      this.host = null;
      this.stage = null;
      this.toolbar = null;
      this.status = null;
      this.lanes = [];
      this.pausedFrameMessages = [];
      this.lastDispatchTimeMs = dispatchStartFor(video.currentTime * 1000);
      this.lastObservedTimeMs = video.currentTime * 1000;
      this.waitingForTimeline = true;
      this.pendingDispatchFromMs = this.lastDispatchTimeMs;
      this.lastBufferRequestAt = 0;
      this.lastStatusAt = 0;
      this.raf = 0;
      this.statusTimer = 0;
      this.destroyed = false;
      this.stats = {
        loaded: 0,
        shown: 0,
        mirrored: 0,
        dropped: 0,
        state: "idle"
      };
      this.boundTick = this.tick.bind(this);
      this.boundResize = this.resetLanes.bind(this);
      this.boundVisibility = this.syncPausedState.bind(this);
      this.boundSeek = this.handleSeek.bind(this);
    }

    async start() {
      if (this.destroyed) return;
      this.attachToPlayer(this.player);
      this.updateSettings(this.settings);
      this.syncPausedState();
      this.flushPendingFrameMessages();
      this.video.addEventListener("play", this.boundVisibility);
      this.video.addEventListener("pause", this.boundVisibility);
      this.video.addEventListener("seeking", this.boundSeek);
      window.addEventListener("resize", this.boundResize);

      this.raf = requestAnimationFrame(this.boundTick);
      this.setStatus("正在连接聊天回放...");

      try {
        const source = await discoverReplaySource(this.videoId);
        if (this.destroyed) return;
        if (!source?.continuation || !source?.apiKey || !source?.context) {
          this.stats.state = "unavailable";
          this.setStatus("这个视频没有发现可读取的实时聊天回放。", 5000);
          return;
        }

        cleanupHiddenChatFrames("");
        this.client = new YouTubeReplayClient(source);
        this.stats.state = "loading";
        this.setStatus("已找到聊天回放，正在预取弹幕...");
        await this.client.ensureBuffer(this.video.currentTime * 1000, this.video.currentTime * 1000 + 30_000);
        if (this.destroyed) return;
        this.syncStats();
        this.stats.state = this.client.exhausted ? "complete" : "ready";
        this.setStatus(this.formatReadyStatus(), 2600);
      } catch (error) {
        if (this.destroyed) return;
        console.warn("[YDM] failed to start", error);
        this.stats.state = "error";
        this.setStatus("聊天回放读取失败，可以刷新页面后重试。", 5200);
      }
    }

    ensureHiddenChatFrame(source) {
      if (!source?.continuation) return;
      cleanupHiddenChatFrames(this.videoId);
      const existing = document.querySelector(`iframe[data-ydm-hidden-chat="${CSS.escape(this.videoId)}"]`);
      if (existing) {
        this.hiddenChatFrame = existing;
        return;
      }

      const iframe = document.createElement("iframe");
      iframe.dataset.ydmHiddenChat = this.videoId;
      iframe.title = "YouTube danmu hidden live chat replay";
      iframe.src = `https://www.youtube.com/live_chat_replay?continuation=${encodeURIComponent(normalizeContinuationToken(source.continuation))}#ydmVideoId=${encodeURIComponent(this.videoId)}`;
      iframe.setAttribute("aria-hidden", "true");
      iframe.tabIndex = -1;
      iframe.className = "ydm-hidden-chat-frame";
      document.documentElement.append(iframe);
      this.hiddenChatFrame = iframe;
    }

    attachToPlayer(player) {
      this.player = player;
      if (!this.host) {
        this.host = document.createElement("div");
        this.host.className = "ydm-host";
        this.stage = document.createElement("div");
        this.stage.className = "ydm-stage";
        this.host.append(this.stage);
        this.host.append(this.createToolbar());
        this.status = document.createElement("div");
        this.status.className = "ydm-status";
        this.host.append(this.status);
      }

      const computedPosition = getComputedStyle(player).position;
      if (computedPosition === "static") {
        player.style.position = "relative";
      }

      if (this.host.parentElement !== player) {
        player.append(this.host);
      }
    }

    createToolbar() {
      this.toolbar = document.createElement("div");
      this.toolbar.className = "ydm-toolbar";

      const toggle = document.createElement("button");
      toggle.className = "ydm-pill";
      toggle.type = "button";
      toggle.textContent = "弹";
      toggle.title = "显示或隐藏弹幕";
      toggle.addEventListener("click", async () => {
        this.updateSettings(await saveSettings({ ...this.settings, enabled: !this.settings.enabled }));
      });
      this.toggleButton = toggle;

      const gear = document.createElement("button");
      gear.className = "ydm-icon-button";
      gear.type = "button";
      gear.title = "弹幕设置";
      gear.innerHTML = settingsIconSvg();
      gear.addEventListener("click", () => {
        this.toolbar.classList.toggle("is-open");
      });

      const panel = document.createElement("div");
      panel.className = "ydm-panel";
      panel.append(
        createElement("p", { className: "ydm-panel__title", textContent: "弹幕设置" }),
        this.createRangeField("字号", "fontSize", 14, 42, 1, "px"),
        this.createRangeField("透明", "opacity", 0.2, 1, 0.05, ""),
        this.createRangeField("时长", "duration", 4, 16, 0.5, "s"),
        this.createRangeField("密度", "density", 0.2, 1, 0.05, ""),
        this.createCheckField("显示昵称", "showAuthor"),
        this.createCheckField("显示醒目留言", "showPaid")
      );

      this.panel = panel;
      this.toolbar.append(toggle, gear, panel);
      return this.toolbar;
    }

    createRangeField(labelText, key, min, max, step, suffix, formatOutput) {
      const label = document.createElement("label");
      label.className = "ydm-field";
      const name = document.createElement("span");
      name.textContent = labelText;
      const input = document.createElement("input");
      input.type = "range";
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(this.settings[key]);
      const output = document.createElement("output");

      const render = () => {
        const value = Number(input.value);
        output.textContent = formatOutput ? formatOutput(value) : `${value}${suffix}`;
      };

      input.addEventListener("input", () => {
        render();
        this.updateSettings({ ...this.settings, [key]: Number(input.value) });
      });
      input.addEventListener("change", async () => {
        this.updateSettings(await saveSettings({ ...this.settings, [key]: Number(input.value) }));
      });

      render();
      this.controls ||= {};
      this.controls[key] = { input, output, render };
      label.append(name, input, output);
      return label;
    }

    createCheckField(labelText, key) {
      const label = document.createElement("label");
      label.className = "ydm-check";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = Boolean(this.settings[key]);
      const text = document.createElement("span");
      text.textContent = labelText;
      input.addEventListener("change", async () => {
        this.updateSettings(await saveSettings({ ...this.settings, [key]: input.checked }));
      });
      this.controls ||= {};
      this.controls[key] = { input };
      label.append(input, text);
      return label;
    }

    updateSettings(settings) {
      this.settings = normalizeSettings(settings);
      if (!this.host) return;

      this.host.style.setProperty("--ydm-font-size", `${this.settings.fontSize}px`);
      this.host.style.setProperty("--ydm-opacity", `${this.settings.opacity}`);
      this.host.style.setProperty("--ydm-duration", `${this.settings.duration}s`);
      this.host.classList.toggle("is-disabled", !this.settings.enabled);
      if (!this.settings.enabled && this.stage) {
        this.stage.textContent = "";
      }

      this.toggleButton?.setAttribute("aria-pressed", String(this.settings.enabled));

      if (this.controls) {
        for (const [key, control] of Object.entries(this.controls)) {
          if (control.input.type === "checkbox") {
            control.input.checked = Boolean(this.settings[key]);
          } else {
            control.input.value = String(this.settings[key]);
            control.render?.();
          }
        }
      }

      this.resetLanes();
    }

    tick() {
      if (this.destroyed) return;

      this.syncPausedState();

      if (this.settings.enabled && this.client && !this.video.paused && !this.video.seeking) {
        const currentTimeMs = this.video.currentTime * 1000;
        if (Math.abs(currentTimeMs - this.lastObservedTimeMs) > SEEK_THRESHOLD_MS) {
          this.handleSeek();
        }
        this.lastObservedTimeMs = currentTimeMs;

        this.requestBuffer(currentTimeMs);

        const dispatchReady = this.client.hasLoadedThrough(currentTimeMs + DISPATCH_LOOKAHEAD_MS);
        if (!dispatchReady) {
          if (!this.waitingForTimeline) {
            this.pendingDispatchFromMs = dispatchStartFor(currentTimeMs);
          }
          this.waitingForTimeline = true;
          this.syncStats(currentTimeMs);
          this.showTimelineProgress(currentTimeMs);
          this.raf = requestAnimationFrame(this.boundTick);
          return;
        }

        if (this.waitingForTimeline) {
          this.waitingForTimeline = false;
          this.lastDispatchTimeMs = this.pendingDispatchFromMs ?? dispatchStartFor(currentTimeMs);
          this.pendingDispatchFromMs = null;
          this.setStatus(this.formatReadyStatus(), 1800);
        }

        const from = Math.min(this.lastDispatchTimeMs, currentTimeMs + DISPATCH_LOOKAHEAD_MS);
        const to = currentTimeMs + DISPATCH_LOOKAHEAD_MS;
        if (to >= from) {
          const due = this.client.getMessagesBetween(from, to, this.settings.showPaid);
          for (const message of due) {
            this.emit(message);
          }
          this.lastDispatchTimeMs = to;
        }

        this.syncStats(currentTimeMs);
      }

      this.raf = requestAnimationFrame(this.boundTick);
    }

    requestBuffer(currentTimeMs) {
      const now = performance.now();
      if (now - this.lastBufferRequestAt < BUFFER_REQUEST_INTERVAL_MS) return;
      this.lastBufferRequestAt = now;

      void this.client.ensureBuffer(currentTimeMs, currentTimeMs + BUFFER_AHEAD_MS, FETCH_BATCH_LIMIT).then(() => {
        if (!this.destroyed && this.client) {
          this.syncStats(this.video.currentTime * 1000);
          this.stats.state = this.client.exhausted ? "complete" : "ready";
        }
      });
    }

    emit(message) {
      if (!this.stage || !message.text) return;

      const stageRect = this.stage.getBoundingClientRect();
      if (!stageRect.width || !stageRect.height) return;

      const lane = this.pickLane(stageRect);
      if (!lane) {
        this.stats.dropped += 1;
        return;
      }

      const node = document.createElement("div");
      node.className = `ydm-danmaku ${message.kind ? `is-${message.kind}` : ""}`.trim();
      node.dataset.time = String(message.timeMs);
      node.dataset.videoId = this.videoId;
      node.dataset.sourceVideoId = message.videoId || this.videoId;

      if (this.settings.showAuthor && message.author) {
        node.append(createElement("span", { className: "ydm-danmaku__author", textContent: `${message.author}:` }));
      }
      node.append(createElement("span", { className: "ydm-danmaku__message", textContent: message.text }));

      node.style.top = `${lane.top}px`;
      node.style.setProperty("--ydm-from", `${stageRect.width + 24}px`);
      this.stage.append(node);

      const width = Math.ceil(node.getBoundingClientRect().width);
      node.style.setProperty("--ydm-to", `${-width - 24}px`);
      lane.availableAt = performance.now() + this.computeLaneCooldown(stageRect.width, width);

      node.addEventListener("animationend", () => node.remove(), { once: true });
      this.stats.shown += 1;

      const maxLiveNodes = Math.max(40, Math.floor(this.lanes.length * 4));
      while (this.stage.childElementCount > maxLiveNodes) {
        this.stage.firstElementChild?.remove();
      }
    }

    emitFrameMessage(message) {
      if (!this.settings.enabled || !message?.text) return;
      if (message.videoId && message.videoId !== this.videoId) return;

      if (this.video.paused || this.video.seeking) {
        this.pausedFrameMessages.push(message);
        this.pausedFrameMessages = this.pausedFrameMessages.slice(-60);
        return;
      }

      const key = `${this.videoId}:${message.author || ""}:${message.text || ""}`;
      const now = performance.now();
      for (const [oldKey, seenAt] of frameMessageKeys) {
        if (now - seenAt > CHAT_FRAME_MESSAGE_DEDUPE_MS) {
          frameMessageKeys.delete(oldKey);
        }
      }
      if (frameMessageKeys.has(key)) return;
      frameMessageKeys.set(key, now);

      this.emit({
        id: `frame:${key}:${Date.now()}`,
        timeMs: this.video.currentTime * 1000,
        author: message.author || "",
        text: message.text,
        kind: message.kind || ""
      });
      this.stats.mirrored += 1;
    }

    flushPendingFrameMessages() {
      if (!pendingFrameMessages.length) return;
      const messages = pendingFrameMessages;
      pendingFrameMessages = [];
      for (const message of messages) {
        if (message?.videoId && message.videoId !== this.videoId) continue;
        this.emitFrameMessage(message);
      }
    }

    pickLane(stageRect) {
      if (!this.lanes.length) this.resetLanes();
      const now = performance.now();
      const usableLanes = Math.max(1, Math.floor(this.lanes.length * this.settings.density));
      const lanes = this.lanes.slice(0, usableLanes);
      const free = lanes.find((lane) => lane.availableAt <= now);
      if (free) return free;

      const soonest = lanes.reduce((best, lane) => (lane.availableAt < best.availableAt ? lane : best), lanes[0]);
      if (soonest.availableAt - now < 360) return soonest;
      return null;
    }

    computeLaneCooldown(stageWidth, bulletWidth) {
      const durationMs = this.settings.duration * 1000;
      const travel = stageWidth + bulletWidth + 48;
      const speed = travel / durationMs;
      const safeGapPx = Math.max(160, bulletWidth * 0.62);
      return Math.min(durationMs * 0.8, safeGapPx / speed);
    }

    resetLanes() {
      if (!this.stage) return;
      const rect = this.stage.getBoundingClientRect();
      const lineHeight = Math.max(22, this.settings.fontSize * 1.45);
      const reservedBottom = Math.max(56, rect.height * 0.12);
      const usableHeight = Math.max(lineHeight, rect.height - reservedBottom);
      const count = Math.max(1, Math.floor(usableHeight / lineHeight));
      this.lanes = Array.from({ length: count }, (_unused, index) => ({
        top: Math.round(index * lineHeight + 6),
        availableAt: 0
      }));
    }

    handleSeek() {
      if (this.stage) this.stage.textContent = "";
      const currentTimeMs = this.video.currentTime * 1000;
      this.lastDispatchTimeMs = dispatchStartFor(currentTimeMs);
      this.pendingDispatchFromMs = this.lastDispatchTimeMs;
      this.lastObservedTimeMs = currentTimeMs;
      this.waitingForTimeline = true;
      this.client?.seekTo(currentTimeMs);
      this.resetLanes();
    }

    syncPausedState() {
      this.host?.classList.toggle("is-paused", this.video.paused || this.video.seeking);
      if (!this.video.paused && !this.video.seeking && this.pausedFrameMessages.length) {
        const messages = this.pausedFrameMessages;
        this.pausedFrameMessages = [];
        for (const message of messages) {
          this.emitFrameMessage(message);
        }
      }
    }

    setStatus(text, timeoutMs = 0) {
      if (!this.status) return;
      clearTimeout(this.statusTimer);
      this.status.textContent = text;
      this.status.classList.toggle("is-visible", Boolean(text));
      this.toolbar?.classList.toggle("has-status", Boolean(text));

      if (timeoutMs > 0) {
        this.statusTimer = setTimeout(() => {
          this.status.textContent = "";
          this.status.classList.remove("is-visible");
          this.toolbar?.classList.remove("has-status");
        }, timeoutMs);
      }
    }

    syncStats(currentTimeMs = this.video.currentTime * 1000) {
      if (!this.client) return;
      this.stats.loaded = this.client.messages.length;
      this.stats.loadedThroughMs = this.client.lastFetchedOffsetMs;
      this.stats.currentTimeMs = currentTimeMs;
      this.stats.waitingForTimeline = this.waitingForTimeline;
      this.stats.firstMessageMs = this.client.messages[0]?.timeMs || 0;
      this.stats.lastMessageMs = this.client.messages[this.client.messages.length - 1]?.timeMs || 0;
    }

    showTimelineProgress(currentTimeMs) {
      const now = performance.now();
      if (now - this.lastStatusAt < STATUS_UPDATE_INTERVAL_MS) return;
      this.lastStatusAt = now;
      this.setStatus(
        `已缓冲 ${this.stats.loaded} 条，聊天时间线追到 ${formatTime(this.stats.loadedThroughMs || 0)} / 当前 ${formatTime(currentTimeMs)}。`
      );
    }

    formatReadyStatus() {
      if (!this.client?.messages.length) return "聊天回放暂时没有消息。";
      return `已缓冲 ${this.stats.loaded} 条弹幕，已追到 ${formatTime(this.stats.loadedThroughMs || 0)}。`;
    }

    destroy() {
      this.destroyed = true;
      cancelAnimationFrame(this.raf);
      clearTimeout(this.statusTimer);
      this.video.removeEventListener("play", this.boundVisibility);
      this.video.removeEventListener("pause", this.boundVisibility);
      this.video.removeEventListener("seeking", this.boundSeek);
      window.removeEventListener("resize", this.boundResize);
      this.host?.remove();
      this.hiddenChatFrame?.remove();
      this.client?.abort();
      this.pausedFrameMessages = [];
    }
  }

  class YouTubeReplayClient {
    constructor(source) {
      this.apiKey = source.apiKey;
      this.context = source.context;
      this.continuation = normalizeContinuationToken(source.continuation);
      this.endpoint = source.endpoint || "/youtubei/v1/live_chat/get_live_chat_replay";
      this.clickTrackingParams = source.clickTrackingParams || "";
      this.playerOffsetHintMs = 0;
      this.messages = [];
      this.messageKeys = new Set();
      this.lastFetchedOffsetMs = 0;
      this.exhausted = false;
      this.inFlight = null;
      this.abortController = new AbortController();
    }

    async ensureBuffer(currentTimeMs, untilMs, batchLimit = FETCH_BATCH_LIMIT) {
      if (this.exhausted) return;
      if (Number.isFinite(currentTimeMs) && currentTimeMs > this.lastFetchedOffsetMs + 10_000) {
        this.playerOffsetHintMs = Math.max(0, currentTimeMs - 5000);
      }
      if (this.inFlight) {
        await this.inFlight;
        return;
      }
      if (this.lastFetchedOffsetMs >= untilMs) return;

      this.inFlight = this.fetchUntil(untilMs, batchLimit).finally(() => {
        this.inFlight = null;
      });
      await this.inFlight;
    }

    async fetchUntil(untilMs, batchLimit) {
      let batches = 0;
      let previousOffset = this.lastFetchedOffsetMs;

      while (!this.exhausted && this.continuation && this.lastFetchedOffsetMs < untilMs && batches < batchLimit) {
        batches += 1;
        await this.fetchNext();
        if (this.lastFetchedOffsetMs <= previousOffset && batches > 2) {
          break;
        }
        previousOffset = this.lastFetchedOffsetMs;
        await delay(FETCH_IDLE_DELAY_MS);
      }
    }

    async fetchNext() {
      const body = {
        context: cloneInnertubeContext(this.context, this.clickTrackingParams),
        continuation: this.continuation
      };
      const playerOffsetMs = Math.max(
        this.playerOffsetHintMs,
        this.lastFetchedOffsetMs > 0 ? this.lastFetchedOffsetMs - 5000 : 0
      );
      if (playerOffsetMs > 0) {
        body.currentPlayerState = {
          playerOffsetMs: String(Math.floor(playerOffsetMs))
        };
      }

      const response = await fetch(`${this.endpoint}?key=${encodeURIComponent(this.apiKey)}`, {
        method: "POST",
        credentials: "include",
        signal: this.abortController.signal,
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify(body)
      });

      if (!response.ok) {
        throw new Error(`YouTube chat replay request failed: ${response.status}`);
      }

      const payload = await response.json();
      const continuation = payload?.continuationContents?.liveChatContinuation;
      const actions = continuation?.actions || [];
      let maxSeenOffset = 0;

      for (const action of actions) {
        const replayAction = action?.replayChatItemAction;
        const offset = toNumber(replayAction?.videoOffsetTimeMsec);
        if (!Number.isFinite(offset)) continue;
        maxSeenOffset = Math.max(maxSeenOffset, offset);
        this.lastFetchedOffsetMs = Math.max(this.lastFetchedOffsetMs, offset);

        for (const innerAction of replayAction?.actions || []) {
          const item = innerAction?.addChatItemAction?.item || innerAction?.addLiveChatTickerItemAction?.item;
          const message = parseChatItem(item, offset);
          if (!message) continue;
          const key = message.id || `${message.timeMs}:${message.author}:${message.text}`;
          if (this.messageKeys.has(key)) continue;
          this.messageKeys.add(key);
          this.messages.push(message);
        }
      }

      this.messages.sort((a, b) => a.timeMs - b.timeMs);

      const next = findNextContinuation(continuation?.continuations || []);
      const nextDelayMs = toNumber(next?.timeUntilLastMessageMsec);
      if (Number.isFinite(nextDelayMs) && nextDelayMs > 0) {
        this.lastFetchedOffsetMs = Math.max(this.lastFetchedOffsetMs, this.lastFetchedOffsetMs + nextDelayMs);
      }
      if (next?.continuation) {
        this.continuation = normalizeContinuationToken(next.continuation);
        this.clickTrackingParams = next.clickTrackingParams || "";
      } else {
        this.exhausted = true;
      }

      if (maxSeenOffset >= this.playerOffsetHintMs) {
        this.playerOffsetHintMs = 0;
      }
    }

    getMessagesBetween(fromMs, toMs, showPaid) {
      if (!this.messages.length) return [];
      const result = [];
      let index = lowerBoundMessages(this.messages, fromMs);

      while (index < this.messages.length) {
        const message = this.messages[index];
        if (message.timeMs > toMs) break;
        index += 1;
        if (message.timeMs <= fromMs) continue;
        if (!showPaid && message.kind === "paid") continue;
        result.push(message);
      }

      return result;
    }

    abort() {
      this.abortController.abort();
    }

    hasLoadedThrough(timeMs) {
      return this.exhausted || this.lastFetchedOffsetMs >= timeMs;
    }

    seekTo(timeMs) {
      if (!Number.isFinite(timeMs)) return;
      if (timeMs > this.lastFetchedOffsetMs + 10_000) {
        this.playerOffsetHintMs = Math.max(0, timeMs - 5000);
      }
    }
  }

  async function discoverReplaySource(videoId) {
    const { config, initialData, playerResponse } = await waitForFreshWatchData(videoId);
    const apiKey = config.INNERTUBE_API_KEY || findFirstString(initialData, "INNERTUBE_API_KEY") || findFirstString(playerResponse, "INNERTUBE_API_KEY");
    const context = normalizeInnertubeContext(config);
    let continuationInfo = null;
    if (apiKey && context) {
      const nextData = await fetchFreshNextData({ apiKey, context, videoId });
      continuationInfo = findInitialContinuation(nextData);
    }
    continuationInfo ||= findInitialContinuation(initialData) || findInitialContinuation(playerResponse);

    return {
      apiKey,
      context,
      continuation: normalizeContinuationToken(continuationInfo?.continuation || ""),
      clickTrackingParams: continuationInfo?.clickTrackingParams || "",
      endpoint: "/youtubei/v1/live_chat/get_live_chat_replay"
    };
  }

  async function fetchFreshNextData({ apiKey, context, videoId }) {
    const response = await fetch(`/youtubei/v1/next?key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({
        context,
        videoId,
        racyCheckOk: true,
        contentCheckOk: true
      })
    });

    if (!response.ok) return null;
    return response.json();
  }

  async function waitForFreshWatchData(videoId) {
    for (let i = 0; i < 40; i += 1) {
      const globals = await readPageGlobals();
      const config = { ...extractYtConfig(), ...(globals.config || {}) };
      const initialData = globals.initialData || extractInitialData();
      const playerResponse = globals.playerResponse || extractInitialPlayerResponse();
      if (config.INNERTUBE_API_KEY && initialData && isWatchDataForVideo({ initialData, playerResponse }, videoId)) {
        return { config, initialData, playerResponse };
      }
      await delay(250);
    }
    const globals = await readPageGlobals();
    const initialData = globals.initialData || extractInitialData();
    const playerResponse = globals.playerResponse || extractInitialPlayerResponse();
    return {
      config: { ...extractYtConfig(), ...(globals.config || {}) },
      initialData: isWatchDataForVideo({ initialData, playerResponse }, videoId) ? initialData : null,
      playerResponse: isWatchDataForVideo({ initialData, playerResponse }, videoId) ? playerResponse : null
    };
  }

  function readPageGlobals() {
    return new Promise((resolve) => {
      const id = `ydm:${Date.now()}:${Math.random().toString(36).slice(2)}`;
      const cleanup = () => {
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
      };
      const onMessage = (event) => {
        if (event.source !== window) return;
        if (event.data?.source !== "youtube-danmu-replay" || event.data?.type !== "globals" || event.data?.id !== id) return;
        cleanup();
        resolve(event.data.payload || {});
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve({});
      }, 600);
      window.addEventListener("message", onMessage);
      window.postMessage({
        source: "youtube-danmu-replay",
        type: "read-globals",
        id
      }, "*");
    });
  }

  function extractYtConfig() {
    const config = {};
    for (const script of document.scripts) {
      const text = script.textContent || "";
      if (!text.includes("ytcfg.set")) continue;

      let index = 0;
      while (index < text.length) {
        const markerIndex = text.indexOf("ytcfg.set(", index);
        if (markerIndex === -1) break;
        const objectText = extractBalancedObject(text, text.indexOf("{", markerIndex));
        if (objectText) {
          try {
            Object.assign(config, JSON.parse(objectText));
          } catch (_error) {
            // Ignore unrelated ytcfg fragments that are not plain JSON.
          }
          index = markerIndex + objectText.length;
        } else {
          index = markerIndex + 10;
        }
      }
    }
    return config;
  }

  function extractInitialData() {
    const markers = [
      "var ytInitialData =",
      "window[\"ytInitialData\"] =",
      "ytInitialData ="
    ];

    for (const script of document.scripts) {
      const text = script.textContent || "";
      if (!text.includes("ytInitialData")) continue;

      for (const marker of markers) {
        const markerIndex = text.indexOf(marker);
        if (markerIndex === -1) continue;
        const objectStart = text.indexOf("{", markerIndex + marker.length);
        const objectText = extractBalancedObject(text, objectStart);
        if (!objectText) continue;
        try {
          return JSON.parse(objectText);
        } catch (_error) {
          // Keep looking; YouTube can include several script fragments.
        }
      }
    }

    return null;
  }

  function extractInitialPlayerResponse() {
    const markers = [
      "var ytInitialPlayerResponse =",
      "window[\"ytInitialPlayerResponse\"] =",
      "ytInitialPlayerResponse ="
    ];

    for (const script of document.scripts) {
      const text = script.textContent || "";
      if (!text.includes("ytInitialPlayerResponse")) continue;

      for (const marker of markers) {
        const markerIndex = text.indexOf(marker);
        if (markerIndex === -1) continue;
        const objectStart = text.indexOf("{", markerIndex + marker.length);
        const objectText = extractBalancedObject(text, objectStart);
        if (!objectText) continue;
        try {
          return JSON.parse(objectText);
        } catch (_error) {
          // Keep looking; YouTube can include several script fragments.
        }
      }
    }

    return null;
  }

  function extractBalancedObject(text, startIndex) {
    if (startIndex < 0 || text[startIndex] !== "{") return "";
    let depth = 0;
    let inString = false;
    let quote = "";
    let escaped = false;

    for (let index = startIndex; index < text.length; index += 1) {
      const char = text[index];

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === quote) {
          inString = false;
        }
        continue;
      }

      if (char === "\"" || char === "'") {
        inString = true;
        quote = char;
        continue;
      }

      if (char === "{") depth += 1;
      if (char === "}") {
        depth -= 1;
        if (depth === 0) return text.slice(startIndex, index + 1);
      }
    }

    return "";
  }

  function normalizeInnertubeContext(config) {
    if (config.INNERTUBE_CONTEXT) return config.INNERTUBE_CONTEXT;

    const client = {
      clientName: config.INNERTUBE_CLIENT_NAME || "WEB",
      clientVersion: config.INNERTUBE_CLIENT_VERSION || config.INNERTUBE_CONTEXT_CLIENT_VERSION || "2.20240501.00.00",
      hl: config.HL || document.documentElement.lang || "en",
      gl: config.GL || "US"
    };

    return {
      client,
      request: {
        useSsl: true,
        internalExperimentFlags: [],
        consistencyTokenJars: []
      },
      user: {
        lockedSafetyMode: false
      }
    };
  }

  function isWatchDataForVideo({ initialData, playerResponse }, videoId) {
    if (!videoId) return true;
    const currentEndpointVideoId = initialData?.currentVideoEndpoint?.watchEndpoint?.videoId;
    if (currentEndpointVideoId) return currentEndpointVideoId === videoId;

    const playerVideoId = playerResponse?.videoDetails?.videoId;
    if (playerVideoId) return playerVideoId === videoId;
    return false;
  }

  function cloneInnertubeContext(context, clickTrackingParams) {
    const cloned = JSON.parse(JSON.stringify(context || {}));
    if (clickTrackingParams) {
      cloned.clickTracking = { clickTrackingParams };
    }
    return cloned;
  }

  function findInitialContinuation(data) {
    const candidates = [];

    walk(data, (node, path) => {
      if (!node || typeof node !== "object") return;
      const entries = [
        ["liveChatReplayContinuationData", 120],
        ["playerSeekContinuationData", 115],
        ["timedContinuationData", 90],
        ["reloadContinuationData", 80],
        ["invalidationContinuationData", 40]
      ];

      for (const [key, score] of entries) {
        const continuation = node[key]?.continuation;
        if (typeof continuation === "string") {
          const pathText = path.join(".");
          candidates.push({
            continuation,
            clickTrackingParams: node[key]?.clickTrackingParams || node.clickTrackingParams || "",
            score: score + scoreContinuationPath(pathText),
            path: pathText
          });
        }
      }

      const token = node.continuationCommand?.token || node.continuationEndpoint?.continuationCommand?.token;
      if (typeof token === "string") {
        const pathText = path.join(".");
        candidates.push({
          continuation: token,
          clickTrackingParams: node.continuationCommand?.clickTrackingParams || node.continuationEndpoint?.clickTrackingParams || "",
          score: 10 + scoreContinuationPath(pathText),
          path: pathText
        });
      }
    });

    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] || null;
  }

  function scoreContinuationPath(pathText) {
    let score = 0;
    if (pathText.includes("conversationBar.liveChatRenderer.continuations")) score += 80;
    if (pathText.includes("liveChatRenderer")) score += 30;
    if (pathText.includes("liveChat")) score += 20;
    if (pathText.includes("sortFilterSubMenuRenderer")) score -= 60;
    if (pathText.includes("secondaryResults")) score -= 80;
    if (pathText.includes("engagementPanels") && !pathText.includes("liveChat")) score -= 50;
    if (pathText.includes("commentsEntryPointHeaderRenderer")) score -= 80;
    return score;
  }

  function findNextContinuation(continuations) {
    for (const continuation of continuations) {
      const data =
        continuation.liveChatReplayContinuationData ||
        continuation.playerSeekContinuationData ||
        continuation.timedContinuationData ||
        continuation.reloadContinuationData ||
        continuation.invalidationContinuationData;
      if (typeof data?.continuation === "string") {
        return {
          continuation: data.continuation,
          clickTrackingParams: data.clickTrackingParams || continuation.clickTrackingParams || "",
          timeUntilLastMessageMsec: data.timeUntilLastMessageMsec
        };
      }
    }
    return null;
  }

  function normalizeContinuationToken(token) {
    let normalized = String(token || "");
    for (let i = 0; i < 3; i += 1) {
      if (!/%[0-9A-Fa-f]{2}/.test(normalized)) break;
      try {
        const decoded = decodeURIComponent(normalized);
        if (decoded === normalized) break;
        normalized = decoded;
      } catch (_error) {
        break;
      }
    }
    return normalized;
  }

  function parseChatItem(item, timeMs) {
    if (!item || typeof item !== "object") return null;

    const textRenderer = item.liveChatTextMessageRenderer;
    if (textRenderer) {
      return {
        id: textRenderer.id,
        timeMs,
        author: textFromRuns(textRenderer.authorName),
        text: textFromRuns(textRenderer.message),
        kind: textRenderer.authorBadges?.some((badge) => badge?.liveChatAuthorBadgeRenderer?.icon?.iconType === "OWNER") ? "owner" : ""
      };
    }

    const paidRenderer = item.liveChatPaidMessageRenderer || item.liveChatPaidStickerRenderer;
    if (paidRenderer) {
      const amount = textFromRuns(paidRenderer.purchaseAmountText);
      const message = textFromRuns(paidRenderer.message) || textFromRuns(paidRenderer.sticker?.accessibility?.accessibilityData?.label);
      return {
        id: paidRenderer.id,
        timeMs,
        author: textFromRuns(paidRenderer.authorName),
        text: [amount, message].filter(Boolean).join(" "),
        kind: "paid"
      };
    }

    const memberRenderer = item.liveChatMembershipItemRenderer;
    if (memberRenderer) {
      const header = textFromRuns(memberRenderer.headerSubtext);
      const message = textFromRuns(memberRenderer.message);
      return {
        id: memberRenderer.id,
        timeMs,
        author: textFromRuns(memberRenderer.authorName),
        text: [header, message].filter(Boolean).join(" "),
        kind: "member"
      };
    }

    const giftRenderer = item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer;
    if (giftRenderer) {
      return {
        id: giftRenderer.id,
        timeMs,
        author: textFromRuns(giftRenderer.authorName),
        text: textFromRuns(giftRenderer.header?.liveChatSponsorshipsHeaderRenderer?.primaryText) || "Membership gift",
        kind: "member"
      };
    }

    return null;
  }

  function textFromRuns(value) {
    if (!value) return "";
    if (typeof value === "string") return value;
    if (typeof value.simpleText === "string") return value.simpleText;
    if (value.accessibilityData?.label) return value.accessibilityData.label;
    if (!Array.isArray(value.runs)) return "";

    return value.runs.map((run) => {
      if (typeof run.text === "string") return run.text;
      if (run.emoji) return run.emoji.shortcuts?.[0] || run.emoji.image?.accessibility?.accessibilityData?.label || "";
      return "";
    }).join("").trim();
  }

  function findChatMessageNodes() {
    return document.querySelectorAll([
      "yt-live-chat-text-message-renderer",
      "yt-live-chat-paid-message-renderer",
      "yt-live-chat-membership-item-renderer",
      "yt-live-chat-paid-sticker-renderer"
    ].join(","));
  }

  function parseChatFrameNode(node) {
    const author = cleanText(
      node.querySelector("#author-name")?.textContent ||
      node.querySelector("#author-name-chip")?.textContent ||
      node.getAttribute("author-name") ||
      ""
    );
    const message = cleanText(
      node.querySelector("#message")?.textContent ||
      node.querySelector("#content")?.textContent ||
      node.querySelector("#primary-text")?.textContent ||
      node.textContent ||
      ""
    );
    const text = removeLeadingAuthor(message, author);
    if (!text) return null;

    return {
      author,
      text,
      kind: node.tagName.toLowerCase().includes("paid") ? "paid" : node.tagName.toLowerCase().includes("membership") ? "member" : ""
    };
  }

  function cleanText(text) {
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  function removeLeadingAuthor(text, author) {
    if (!author) return text;
    const normalized = text.trim();
    if (normalized.startsWith(author)) {
      return normalized.slice(author.length).replace(/^[:：\s]+/, "").trim();
    }
    return normalized;
  }

  function walk(value, visitor, path = []) {
    visitor(value, path);
    if (!value || typeof value !== "object") return;

    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, visitor, path.concat(String(index))));
      return;
    }

    for (const [key, child] of Object.entries(value)) {
      walk(child, visitor, path.concat(key));
    }
  }

  function findFirstString(value, keyName) {
    let found = "";
    walk(value, (node) => {
      if (found || !node || typeof node !== "object") return;
      if (typeof node[keyName] === "string") found = node[keyName];
    });
    return found;
  }

  function createElement(tagName, props) {
    const element = document.createElement(tagName);
    Object.assign(element, props);
    return element;
  }

  function settingsIconSvg() {
    return `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
        <path d="M12 15.5A3.5 3.5 0 1 0 12 8a3.5 3.5 0 0 0 0 7.5Z"/>
        <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.36a1.7 1.7 0 0 0-1 .57l-.02.02a2 2 0 0 1-3.41-1.42v-.09A1.7 1.7 0 0 0 9.56 17a1.7 1.7 0 0 0-1.87.34l-.06.06A2 2 0 0 1 4.8 14.57l.06-.06A1.7 1.7 0 0 0 5.2 12.6a1.7 1.7 0 0 0-1.56-1H3.5a2 2 0 0 1 0-4h.09A1.7 1.7 0 0 0 5.15 6a1.7 1.7 0 0 0-.34-1.87l-.06-.06A2 2 0 0 1 7.58 1.24l.06.06A1.7 1.7 0 0 0 9.55 1.64 1.7 1.7 0 0 0 10.55.07V0a2 2 0 0 1 4 0v.09A1.7 1.7 0 0 0 16.1 1.65a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 20.46 6c.16.54.58.96 1.12 1.12h.09a2 2 0 0 1 0 4h-.09A1.7 1.7 0 0 0 20.46 12c-.1.37-.46 2.63-1.06 3Z" transform="translate(1 1) scale(.92)"/>
      </svg>
    `;
  }

  function toNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : NaN;
  }

  function lowerBoundMessages(messages, timeMs) {
    let low = 0;
    let high = messages.length;

    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (messages[mid].timeMs <= timeMs) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }

    return low;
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

  function dispatchStartFor(currentTimeMs) {
    if (!Number.isFinite(currentTimeMs) || currentTimeMs < 8000) return -1;
    return Math.max(-1, currentTimeMs - 1500);
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
