(function (global) {
  const HOST = "https://onrender.com";
  const API_BASE = "https://" + HOST + "/v1";
  const COOLDOWN_MS = 3000;

  let sessionId = null;
  let videoEl = null;
  let faceLandmarker = null;
  let isExamActive = false;
  let lastKeyTime = Date.now();
  let burstChars = 0;
  const lastEventTimestamps = {};

  function canTrigger(cooldownKey) {
    const now = Date.now();
    if (lastEventTimestamps[cooldownKey] && now - lastEventTimestamps[cooldownKey] < COOLDOWN_MS) {
      return false;
    }
    lastEventTimestamps[cooldownKey] = now;
    return true;
  }

  async function postEvent(eventType, metadata = {}, captureFrame = false, cooldownKey = eventType) {
    if (!sessionId || !isExamActive) return;
    if (!canTrigger(cooldownKey)) return;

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

  // Detects palm/cloth covering camera via darkness OR out-of-focus edge loss
  function isCameraBlocked(video) {
    const w = 64;
    const h = 48;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    ctx.drawImage(video, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;

    const gray = new Float32Array(w * h);
    let sum = 0;
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      const b = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      gray[p] = b;
      sum += b;
    }
    const meanBrightness = sum / (w * h);

    // Measure edge sharpness (neighbor pixel differences)
    let edgeSum = 0;
    let count = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        const dx = Math.abs(gray[idx + 1] - gray[idx - 1]);
        const dy = Math.abs(gray[idx + w] - gray[idx - w]);
        edgeSum += dx + dy;
        count++;
      }
    }
    const avgEdgeSharpness = edgeSum / count;

    // Palm near lens = very blurry (avgEdgeSharpness < 6.5) OR very dark (meanBrightness < 35)
    return {
      blocked: meanBrightness < 35 || avgEdgeSharpness < 6.5,
      brightness: Math.round(meanBrightness),
      sharpness: Number(avgEdgeSharpness.toFixed(1))
    };
  }

  async function initAIVision() {
    try {
      const visionPkg = await import("https://jsdelivr.net");
      const { FaceLandmarker, FilesetResolver } = visionPkg;

      const vision = await FilesetResolver.forVisionTasks(
        "https://jsdelivr.net"
      );

      faceLandmarker = await FaceLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: "https://googleapis.com",
          delegate: "GPU"
        },
        runningMode: "VIDEO",
        numFaces: 3
      });
      console.log("ExamGuard AI FaceLandmarker active");
    } catch (err) {
      console.warn("ExamGuard MediaPipe fallback (occlusion + browser lockdown active):", err);
    }

    runAIDetectionLoop();
  }

  function runAIDetectionLoop() {
    if (!isExamActive || !videoEl) return;

    if (videoEl.readyState >= 2) {
      const camCheck = isCameraBlocked(videoEl);
      if (camCheck.blocked) {
        postEvent(
          "NO_FACE_DETECTED",
          { reason: "CAMERA_COVERED", brightness: camCheck.brightness, sharpness: camCheck.sharpness },
          true,
          "AI_FACE_CHECK"
        );
      } else if (faceLandmarker) {
        const results = faceLandmarker.detectForVideo(videoEl, performance.now());
        const faces = results.faceLandmarks || [];

        if (faces.length === 0) {
          postEvent("NO_FACE_DETECTED", {}, true, "AI_FACE_CHECK");
        } else if (faces.length > 1) {
          postEvent("MULTIPLE_FACES", { count: faces.length }, true, "AI_FACE_CHECK");
        } else {
          const lm = faces[0];
          const noseX = lm[1].x;
          const leftEyeX = lm[33].x;
          const rightEyeX = lm[263].x;
          const eyeMidX = (leftEyeX + rightEyeX) / 2;
          const eyeSpan = Math.abs(rightEyeX - leftEyeX) || 0.01;
          const yawOffset = Math.abs(noseX - eyeMidX) / eyeSpan;

          if (yawOffset > 0.38) {
            postEvent("LOOKING_AWAY_FROM_SCREEN", { yawOffset: Number(yawOffset.toFixed(2)) }, true, "AI_FACE_CHECK");
          }
        }
      }
    }

    setTimeout(() => requestAnimationFrame(runAIDetectionLoop), 1000);
  }

  function attachSecurityListeners() {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) postEvent("TAB_SWITCH", {}, true, "FOCUS_LOSS");
    });

    window.addEventListener("blur", () => {
      postEvent("WINDOW_BLUR_APP_SWITCH", {}, true, "FOCUS_LOSS");
    });

    ["copy", "paste", "contextmenu"].forEach((evt) => {
      document.addEventListener(evt, (e) => {
        e.preventDefault();
        postEvent(`BLOCKED_${evt.toUpperCase()}`, {}, false, "CLIPBOARD_BLOCK");
      });
    });

    document.addEventListener("keydown", (e) => {
      const now = Date.now();
      if (e.key.length === 1 && now - lastKeyTime < 25) {
        burstChars++;
        if (burstChars === 30) {
          postEvent("AI_PASTE_BURST", { charsPerSec: ">40" }, true, "AI_PASTE");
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
      isExamActive = true;

      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      videoEl = document.createElement("video");
      videoEl.srcObject = stream;
      await videoEl.play();

      window.postMessage({ type: "EXAM_START", sessionId }, "*");
      attachSecurityListeners();
      initAIVision();
      return sessionId;
    },

    async complete() {
      if (!sessionId) return;
      isExamActive = false;
      window.postMessage({ type: "STOP_EXAM" }, "*");

      if (videoEl && videoEl.srcObject) {
        videoEl.srcObject.getTracks().forEach((track) => track.stop());
      }

      const res = await fetch(`${API_BASE}/sessions/${sessionId}/complete`, { method: "POST" });
      return res.json();
    }
  };
})(window);
