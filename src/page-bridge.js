(() => {
  "use strict";

  const SOURCE = "youtube-danmu-replay";

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.data?.source !== SOURCE || event.data?.type !== "read-globals") return;

    const id = event.data.id;
    let payload;

    try {
      payload = JSON.parse(JSON.stringify({
        config: pickConfig(),
        initialData: window.ytInitialData || null,
        playerResponse: window.ytInitialPlayerResponse || null
      }));
    } catch (_error) {
      payload = { config: pickConfig() };
    }

    window.postMessage({
      source: SOURCE,
      type: "globals",
      id,
      payload
    }, "*");
  });

  function pickConfig() {
    const cfg = window.ytcfg;
    const data = cfg?.data_ ? { ...cfg.data_ } : {};
    const keys = [
      "INNERTUBE_API_KEY",
      "INNERTUBE_CLIENT_NAME",
      "INNERTUBE_CLIENT_VERSION",
      "INNERTUBE_CONTEXT",
      "INNERTUBE_CONTEXT_CLIENT_VERSION",
      "HL",
      "GL"
    ];

    if (cfg && typeof cfg.get === "function") {
      for (const key of keys) {
        if (data[key] === undefined) data[key] = cfg.get(key);
      }
    }

    return data;
  }
})();
