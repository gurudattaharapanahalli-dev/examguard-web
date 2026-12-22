(function (global) {
  const API_BASE = ["https://", "examguard-api-f573", ".onrender", ".com/v1"].join("");
  const COOLDOWN_MS = 3000;

  let sessionId = null;
  let videoEl = null;
  let mediaStream = null;
  let faceLandmarker = null;
  let cocoModel = null;
  let audioCtx = null;
  let isExamActive = false;
  let lastKeyTime = Date.now();
  let burstChars = 0;
  let lastObjectCheck = 0;
  let speechFrames = 0;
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

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) return resolve();
      const s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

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

    return {
      blocked: meanBrightness < 35 || avgEdgeSharpness < 6.5,
      brightness: Math.round(meanBrightness),
      sharpness: Number(avgEdgeSharpness.toFixed(1))
    };
  }

  async function initAIVision() {
    try {
      const mpBase = ["https://cdn", ".jsdelivr", ".net/npm/@mediapipe/tasks-vision@0.10.14"].join("");
      const visionPkg = await import(mpBase + "/+esm");
      const { FaceLandmarker, FilesetResolver } = visionPkg;
      const vision = await FilesetResolver.forVisionTasks(mpBase + "/wasm");

      const modelUrl = [
        "https://storage",
        ".googleapis",
        ".com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task"
      ].join("");

      faceLandmarker = await FaceLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: modelUrl,
          delegate: "GPU"
        },
        runningMode: "VIDEO",
        numFaces: 3
      });
    } catch (err) {
      console.warn("ExamGuard MediaPipe fallback:", err);
    }

    try {
      const tfUrl = ["https://cdn", ".jsdelivr", ".net/npm/@tensorflow/tfjs@4.17.0/dist/tf.min.js"].join("");
      const cocoUrl = ["https://cdn", ".jsdelivr", ".net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js"].join("");
      await loadScript(tfUrl);
      await loadScript(cocoUrl);
      if (global.cocoSsd) {
        cocoModel = await global.cocoSsd.load({ base: "lite_mobilenet_v2" });
      }
    } catch (err) {
      console.warn("ExamGuard COCO-SSD fallback:", err);
    }

    runAIDetectionLoop();
  }

    function initAudioMonitoring(stream) {
    try {
      const AudioContextClass = global.AudioContext || global.webkitAudioContext;
      if (!AudioContextClass || stream.getAudioTracks().length === 0) return;

      audioCtx = new AudioContextClass();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.7;
      source.connect(analyser);

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      const binSize = audioCtx.sampleRate / analyser.fftSize;

      // Low-frequency AC/fan rumble band (60Hz - 220Hz)
      const lowMin = Math.max(1, Math.floor(60 / binSize));
      const lowMax = Math.floor(220 / binSize);

      // Human vocal formants band (350Hz - 3000Hz)
      const voiceMin = Math.floor(350 / binSize);
      const voiceMax = Math.min(dataArray.length - 1, Math.ceil(3000 / binSize));

      let noiseFloor = 35;
      let calibrationSamples = 0;
      let speechBurstCount = 0;
      let lastWasSpeech = false;

      const audioInterval = setInterval(() => {
        if (!isExamActive) {
          clearInterval(audioInterval);
          return;
        }
        analyser.getByteFrequencyData(dataArray);

        let lowSum = 0, lowCount = 0;
        for (let i = lowMin; i <= lowMax; i++) {
          lowSum += dataArray[i];
          lowCount++;
        }
        const lowRumble = lowSum / (lowCount || 1);

        let voiceSum = 0, voiceCount = 0;
        for (let i = voiceMin; i <= voiceMax; i++) {
          voiceSum += dataArray[i];
          voiceCount++;
        }
        const voiceLevel = voiceSum / (voiceCount || 1);

        // Calibrate room AC/fan baseline during first 3 seconds (12 ticks @ 250ms)
        if (calibrationSamples < 12) {
          noiseFloor = calibrationSamples === 0 ? voiceLevel : (noiseFloor * 0.7 + voiceLevel * 0.3);
          calibrationSamples++;
          return;
        }

        // Speech must rise clearly above AC baseline AND dominate low-frequency AC rumble
        const isSpeechFrame = (voiceLevel > noiseFloor + 16) && (voiceLevel > lowRumble * 0.85) && (voiceLevel > 38);

        if (isSpeechFrame) {
          // Count syllable transitions (speech modulation) rather than flat constant hum
          if (!lastWasSpeech) {
            speechBurstCount++;
          } else {
            speechBurstCount += 0.5;
          }
          lastWasSpeech = true;

          if (speechBurstCount >= 3.5) {
            postEvent(
              "VOICE_DETECTED",
              { voiceLevel: Math.round(voiceLevel), baseline: Math.round(noiseFloor) },
              true,
              "AUDIO_VOICE"
            );
            speechBurstCount = 0;
          }
        } else {
          lastWasSpeech = false;
          speechBurstCount = Math.max(0, speechBurstCount - 0.4);
          // Slowly adapt noise floor to steady AC/fan background noise
          noiseFloor = noiseFloor * 0.95 + voiceLevel * 0.05;
        }
      }, 250);
    } catch (err) {
      console.warn("ExamGuard Audio Monitor fallback:", err);
    }
  }


  async function runAIDetectionLoop() {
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
      } else {
        if (faceLandmarker) {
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

        const now = Date.now();
        if (cocoModel && now - lastObjectCheck > 2000) {
          lastObjectCheck = now;
          try {
            const predictions = await cocoModel.detect(videoEl);
            const phone = predictions.find((p) => p.class === "cell phone" && p.score >= 0.55);
            if (phone) {
              postEvent(
                "PHONE_DETECTED",
                { object: phone.class, confidence: Number(phone.score.toFixed(2)) },
                true,
                "OBJECT_PHONE"
              );
            }
          } catch (_) {}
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
function enforceTermination(note) {
  if (!isExamActive) return;
  isExamActive = false;
  window.postMessage({ type: "STOP_EXAM" }, "*");

  if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());
  document.querySelectorAll("video").forEach((v) => {
    if (v.srcObject) v.srcObject.getTracks().forEach((t) => t.stop());
  });
  if (audioCtx && audioCtx.state !== "closed") audioCtx.close().catch(() => {});


  const overlay = document.createElement("div");
  overlay.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,0.96);color:#fff;z-index:999999;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:24px;font-family:system-ui,sans-serif;";
  overlay.innerHTML = `
    <div style="background:#dc2626;color:#fff;font-weight:700;font-size:12px;padding:4px 12px;border-radius:999px;margin-bottom:12px;">SESSION TERMINATED</div>
    <h1 style="margin:0 0 10px;font-size:26px;">Examination Terminated by Proctor</h1>
    <p style="color:#cbd5e1;max-width:460px;font-size:14px;line-height:1.6;">Your assessment session has been locked by the examination administrator.${note ? `<br/><strong>Reason:</strong> ${note}` : ""}</p>
  `;
  document.body.appendChild(overlay);
}

function startTerminationWatchdog() {
  const poll = setInterval(async () => {
    if (!isExamActive || !sessionId) {
      clearInterval(poll);
      return;
    }
    try {
      const res = await fetch(`${API_BASE}/sessions/${sessionId}/status`);
      if (res.ok) {
        const data = await res.json();
        if (data.terminated) {
          clearInterval(poll);
          enforceTermination(data.note);
        }
      }
    } catch (_) {}
  }, 5000);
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

      mediaStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      videoEl = document.createElement("video");
      videoEl.srcObject = mediaStream;
      videoEl.muted = true;
      await videoEl.play();

      window.postMessage({ type: "EXAM_START", sessionId }, "*");
      attachSecurityListeners();
      initAudioMonitoring(mediaStream);
      initAIVision();
      startTerminationWatchdog();
      return sessionId;
    },

    async complete() {
      if (!sessionId) return;
      isExamActive = false;
      window.postMessage({ type: "STOP_EXAM" }, "*");

      if (mediaStream) {
mediaStream.getTracks().forEach((track) => track.stop());
}
if (audioCtx && audioCtx.state !== "closed") {
audioCtx.close().catch(() => {});
}
const res = await fetch(`${API_BASE}/sessions/${sessionId}/complete`, { method: "POST" });
      return res.json();
    }
  };
})(window);
