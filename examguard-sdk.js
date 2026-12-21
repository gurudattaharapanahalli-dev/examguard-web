(function (global) {
  const API_BASE = "https://examguard-api-f573.onrender.com/v1";
  let sessionId = null;
  let videoEl = null;
  let lastKeyTime = Date.now();
  let burstChars = 0;

  async function postEvent(eventType, metadata = {}, captureFrame = false) {
    if (!sessionId) return;
    let snapshotBase64 = null;

    if (captureFrame && videoEl && videoEl.readyState >= 2) {
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 240;
      canvas.getContext("2d").drawImage(videoEl, 0, 0, 320, 240);
      snapshotBase64 = canvas.toDataURL("image/jpeg", 0.6);
    }

    await fetch(`${API_BASE}/sessions/${sessionId}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ eventType, metadata, snapshotBase64 })
    }).catch(() => {});
  }

  function attachSecurityListeners() {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) postEvent("TAB_SWITCH", {}, true);
    });
    window.addEventListener("blur", () => postEvent("WINDOW_BLUR_APP_SWITCH", {}, true));

    ["copy", "paste", "contextmenu"].forEach((evt) => {
      document.addEventListener(evt, (e) => {
        e.preventDefault();
        postEvent(`BLOCKED_${evt.toUpperCase()}`);
      });
    });

    document.addEventListener("keydown", (e) => {
      const now = Date.now();
      if (e.key.length === 1 && now - lastKeyTime < 25) {
        burstChars++;
        if (burstChars === 30) {
          postEvent("AI_PASTE_BURST", { charsPerSec: ">40" }, true);
          burstChars = 0;
        }
      } else {
        burstChars = 0;
      }
      lastKeyTime = now;
    });
  }

  global.ExamGuard = {
    async init(config) {
      const res = await fetch(`${API_BASE}/sessions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.apiKey
        },
        body: JSON.stringify(config)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to initialize ExamGuard session");
      sessionId = data.sessionId;

      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      videoEl = document.createElement("video");
      videoEl.srcObject = stream;
      await videoEl.play();

      window.postMessage({ type: "EXAM_START", sessionId }, "*");
      attachSecurityListeners();
      return sessionId;
    },

    async complete() {
      if (!sessionId) return;
      window.postMessage({ type: "STOP_EXAM" }, "*");
      const res = await fetch(`${API_BASE}/sessions/${sessionId}/complete`, { method: "POST" });
      return res.json();
    }
  };
})(window);
