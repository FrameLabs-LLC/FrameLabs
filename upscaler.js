/* ==========================================================================
   Frame Labs — Browser Video Upscaler
   Real WebGL2 preview (separable Lanczos3 + detail) and MediaRecorder export.
   ========================================================================== */
(function () {
  "use strict";

  var $ = function (sel, root) { return (root || document).querySelector(sel); };

  var MAX_DIM = 8192;
  var MAX_PIXELS = 34 * 1000 * 1000;

  var els = {
    video: $("#video"),
    canvas: $("#glCanvas"),
    compare: $("#wsCompare"),
    drop: $("#wsDrop"),
    sample: $("#sampleBtn"),
    file: $("#fileInput"),
    name: $("#clipName"),
    meta: $("#clipMeta"),
    out: $("#outLabel"),
    status: $("#wsStatus"),
    statusText: $("#wsStatusText"),
    busy: $("#wsBusy"),
    busyText: $("#busyText"),
    busyBar: $("#busyBar"),
    play: $("#playBtn"),
    time: $("#timeLabel"),
    seek: $("#seek"),
    mute: $("#muteBtn"),
    statSource: $("#statSource"),
    statOutput: $("#statOutput"),
    statEngine: $("#statEngine"),
    statFps: $("#statFps"),
    scaleHint: $("#scaleHint"),
    detail: $("#detailRange"),
    detailValue: $("#detailValue"),
    fps: $("#fpsSelect"),
    format: $("#formatSelect"),
    bitrate: $("#bitrateRange"),
    bitrateValue: $("#bitrateValue"),
    bitrateNote: $("#bitrateNote"),
    audio: $("#audioToggle"),
    exportBtn: $("#exportBtn"),
    cancelBtn: $("#cancelBtn"),
    progress: $("#exportProgress"),
    exportStage: $("#exportStage"),
    exportPct: $("#exportPct"),
    exportBar: $("#exportBar"),
    download: $("#downloadLink"),
    limit: $("#limitNote"),
    toast: $("#toast"),
    handle: $("#compareHandle"),
    openBtn: $("#openBtn")
  };
  var state = {
    name: "",
    url: null,
    srcW: 0,
    srcH: 0,
    duration: 0,
    scale: 2,
    detail: 35,
    fps: 30,
    bitrate: 16,
    keepAudio: true,
    split: 50,
    ready: false,
    playing: false,
    exporting: false,
    discard: false,
    muted: false,
    lastTime: -1,
    frames: 0,
    fpsAt: 0,
    firstRender: false,
    chunks: [],
    recorder: null,
    recorderMime: "video/webm",
    downloadUrl: null,
    format: null,
    formats: [],
    dragging: false
  };

  var gl = null;
  var ctx2d = null;
  var progL = null;
  var progS = null;
  var vao = null;
  var srcTex = null;
  var locL = {};
  var locS = {};
  var targets = null;
  var targetW = 0;
  var targetH = 0;
  var rafId = 0;
  var toastTimer = 0;

  /* ------------------------------------------------------------- shaders */
  var VS = [
    "#version 300 es",
    "layout(location = 0) in vec2 aPos;",
    "out vec2 vUV;",
    "void main() {",
    "  vUV = aPos * 0.5 + 0.5;",
    "  gl_Position = vec4(aPos, 0.0, 1.0);",
    "}"
  ].join("\n");

  var FS_LANCZOS = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 vUV;",
    "uniform sampler2D uTex;",
    "uniform vec2 uTexSize;",
    "uniform int uAxis;",
    "out vec4 outColor;",
    "const float PI = 3.141592653589793;",
    "float sincf(float x) { if (abs(x) < 1e-5) return 1.0; x *= PI; return sin(x) / x; }",
    "float lanczos(float x) { if (abs(x) >= 3.0) return 0.0; return sincf(x) * sincf(x / 3.0); }",
    "void main() {",
    "  vec2 uv = vUV;",
    "  float coord = (uAxis == 0 ? uv.x * uTexSize.x : uv.y * uTexSize.y) - 0.5;",
    "  float base = floor(coord);",
    "  float frac = coord - base;",
    "  vec4 sum = vec4(0.0);",
    "  float wsum = 0.0;",
    "  for (int i = -2; i <= 3; i++) {",
    "    float w = lanczos(float(i) - frac);",
    "    float pos = (base + float(i) + 0.5) / (uAxis == 0 ? uTexSize.x : uTexSize.y);",
    "    vec2 suv = uv;",
    "    if (uAxis == 0) suv.x = pos; else suv.y = pos;",
    "    sum += texture(uTex, suv) * w;",
    "    wsum += w;",
    "  }",
    "  outColor = sum / max(wsum, 1e-5);",
    "}"
  ].join("\n");

  var FS_SHARPEN = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 vUV;",
    "uniform sampler2D uTex;",
    "uniform vec2 uTexel;",
    "uniform float uAmount;",
    "out vec4 outColor;",
    "void main() {",
    "  vec4 c = texture(uTex, vUV);",
    "  vec4 n = texture(uTex, vUV + vec2(0.0, uTexel.y));",
    "  vec4 s = texture(uTex, vUV - vec2(0.0, uTexel.y));",
    "  vec4 e = texture(uTex, vUV + vec2(uTexel.x, 0.0));",
    "  vec4 w = texture(uTex, vUV - vec2(uTexel.x, 0.0));",
    "  vec4 blur = (n + s + e + w) * 0.25;",
    "  vec3 rgb = c.rgb + (c.rgb - blur.rgb) * uAmount;",
    "  outColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);",
    "}"
  ].join("\n");

  /* ---------------------------------------------------------------- gl */
  function compile(context, type, source) {
    var shader = context.createShader(type);
    context.shaderSource(shader, source);
    context.compileShader(shader);
    if (!context.getShaderParameter(shader, context.COMPILE_STATUS)) {
      var log = context.getShaderInfoLog(shader);
      context.deleteShader(shader);
      throw new Error("Shader: " + log);
    }
    return shader;
  }

  function makeProgram(context, vs, fs) {
    var program = context.createProgram();
    var v = compile(context, context.VERTEX_SHADER, vs);
    var f = compile(context, context.FRAGMENT_SHADER, fs);
    context.attachShader(program, v);
    context.attachShader(program, f);
    context.linkProgram(program);
    context.deleteShader(v);
    context.deleteShader(f);
    if (!context.getProgramParameter(program, context.LINK_STATUS)) {
      throw new Error("Link: " + context.getProgramInfoLog(program));
    }
    return program;
  }

  function setEngine(label) {
    els.statEngine.textContent = label;
    document.body.dataset.engine = label;
  }

  function fallbackTo2D() {
    var fresh = els.canvas.cloneNode(false);
    els.canvas.replaceWith(fresh);
    els.canvas = fresh;
    gl = null;
    ctx2d = fresh.getContext("2d");
    setEngine("CPU · Canvas 2D");
    els.limit.textContent = "The GPU path is unavailable, so this session uses Canvas 2D smoothing. Detail is ignored and exports may be slower. Output is still capped at 8192 px.";
  }

  function initGL() {
    var context = null;
    try {
      context = els.canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
        powerPreference: "high-performance"
      });
    } catch (error) {
      context = null;
    }

    if (!context) {
      fallbackTo2D();
      return;
    }

    gl = context;
    try {
      progL = makeProgram(gl, VS, FS_LANCZOS);
      progS = makeProgram(gl, VS, FS_SHARPEN);
    } catch (error) {
      console.warn(error);
      fallbackTo2D();
      return;
    }

    locL = {
      tex: gl.getUniformLocation(progL, "uTex"),
      texSize: gl.getUniformLocation(progL, "uTexSize"),
      axis: gl.getUniformLocation(progL, "uAxis")
    };
    locS = {
      tex: gl.getUniformLocation(progS, "uTex"),
      texel: gl.getUniformLocation(progS, "uTexel"),
      amount: gl.getUniformLocation(progS, "uAmount")
    };

    var buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    srcTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    var maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || MAX_DIM;
    MAX_DIM = Math.min(MAX_DIM, maxTex);
    els.limit.textContent = "Output is capped at " + MAX_DIM + " px per side and " + Math.round(MAX_PIXELS / 1e6) +
      " MP. The browser build is a GPU resampler, not a neural network.";
    setEngine("WebGL2 · GPU");

    els.canvas.addEventListener("webglcontextlost", function (event) {
      event.preventDefault();
      toast("The GPU context was lost. Reload the tab to rebuild the pipeline.");
      setStatus("GPU context lost", "error");
    }, false);
  }

  function makeTarget(w, h) {
    var texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    var framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(texture);
      throw new Error("Framebuffer is incomplete at " + w + "×" + h + ".");
    }
    return { texture: texture, framebuffer: framebuffer };
  }

  function disposeTargets() {
    if (!targets || !gl) return;
    gl.deleteFramebuffer(targets.a.framebuffer);
    gl.deleteTexture(targets.a.texture);
    gl.deleteFramebuffer(targets.b.framebuffer);
    gl.deleteTexture(targets.b.texture);
    targets = null;
  }

  function rebuildTargets(w, h) {
    disposeTargets();
    if (!gl) return;
    targets = {
      a: makeTarget(w, state.srcH),
      b: makeTarget(w, h)
    };
  }

  function drawPass(program, framebuffer, width, height, texture, loc, texW, texH, axis, extra) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.viewport(0, 0, width, height);
    gl.useProgram(program);
    gl.bindVertexArray(vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (loc.tex) gl.uniform1i(loc.tex, 0);
    if (loc.texSize) gl.uniform2f(loc.texSize, texW, texH);
    if (loc.axis) gl.uniform1i(loc.axis, axis);
    if (extra) extra();
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  function renderGLFrame() {
    if (!gl || !targets) return;

    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, els.video);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    drawPass(progL, targets.a.framebuffer, targetW, state.srcH, srcTex, locL, state.srcW, state.srcH, 0, null);
    drawPass(progL, targets.b.framebuffer, targetW, targetH, targets.a.texture, locL, targetW, state.srcH, 1, null);
    drawPass(progS, null, targetW, targetH, targets.b.texture, locS, 1, 1, 0, function () {
      gl.uniform2f(locS.texel, 1 / targetW, 1 / targetH);
      gl.uniform1f(locS.amount, (state.detail / 100) * 1.0);
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
  }

  function renderFrame() {
    if (!state.ready || !targetW || !targetH) return;

    try {
      if (gl) {
        renderGLFrame();
      } else if (ctx2d) {
        ctx2d.imageSmoothingEnabled = true;
        ctx2d.imageSmoothingQuality = "high";
        ctx2d.drawImage(els.video, 0, 0, targetW, targetH);
      }
    } catch (error) {
      toast("The frame could not be rendered: " + error.message);
      return;
    }

    if (!state.firstRender) {
      state.firstRender = true;
      document.body.dataset.ready = "1";
      document.body.dataset.output = targetW + "x" + targetH;
      document.body.dataset.mode = gl ? "webgl2" : "canvas2d";
      els.busy.hidden = true;
    }

    state.frames += 1;
    var now = performance.now();
    if (!state.fpsAt) state.fpsAt = now;
    if (now - state.fpsAt >= 500) {
      var fps = (state.frames * 1000) / (now - state.fpsAt);
      els.statFps.textContent = fps >= 10 ? Math.round(fps) + " fps" : fps.toFixed(1) + " fps";
      state.frames = 0;
      state.fpsAt = now;
    }
  }

  /* --------------------------------------------------------------- helpers */
  function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }

  function formatTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) return "0:00";
    var total = Math.floor(seconds);
    var mins = Math.floor(total / 60);
    var secs = total % 60;
    return mins + ":" + String(secs).padStart(2, "0");
  }

  function formatBytes(bytes) {
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function baseName(name) {
    return String(name || "video").replace(/\.[^.]+$/, "").replace(/[^\w\-]+/g, "-").replace(/^-+|-+$/g, "") || "video";
  }

  function setStatus(text, kind) {
    els.statusText.textContent = text;
    els.status.classList.remove("is-live", "is-rec", "is-error", "is-done");
    if (kind) els.status.classList.add("is-" + kind);
  }

  function toast(message) {
    if (!els.toast) return;
    els.toast.textContent = message;
    els.toast.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.classList.remove("is-visible"); }, 3600);
  }

  function showBusy(text, pct) {
    els.busy.hidden = false;
    els.busyText.textContent = text;
    els.busyBar.style.width = (pct || 0) + "%";
  }

  function hideBusy() {
    els.busy.hidden = true;
  }

  function setExportProgress(ratio) {
    var pct = clamp(ratio * 100, 0, 100);
    els.exportBar.style.width = pct.toFixed(1) + "%";
    els.exportPct.textContent = Math.round(pct) + "%";
  }

  /* --------------------------------------------------------------- loading */
  function resetOutputUi() {
    els.download.hidden = true;
    if (state.downloadUrl) {
      URL.revokeObjectURL(state.downloadUrl);
      state.downloadUrl = null;
    }
    els.progress.hidden = true;
    els.cancelBtn.hidden = true;
    els.exportBtn.hidden = false;
  }

  function loadSource(url, name, revoke) {
    if (state.exporting && state.recorder) {
      state.discard = true;
      try { state.recorder.stop(); } catch (error) { /* ignore */ }
    }

    if (state.url && state.url !== url && state.url.indexOf("blob:") === 0) {
      URL.revokeObjectURL(state.url);
    }
    state.url = revoke ? url : null;
    state.name = name || "video";
    state.ready = false;
    state.firstRender = false;
    state.lastTime = -1;
    targetW = 0;
    targetH = 0;
    disposeTargets();

    resetOutputUi();
    els.compare.hidden = true;
    els.drop.hidden = false;
    els.name.textContent = state.name;
    els.meta.textContent = "Reading metadata…";
    els.out.textContent = "Output —";
    els.statSource.textContent = "—";
    els.statOutput.textContent = "—";
    els.statFps.textContent = "—";
    els.seek.value = "0";
    els.time.textContent = "0:00 / 0:00";
    els.play.disabled = true;
    els.seek.disabled = true;
    els.mute.disabled = true;
    els.exportBtn.disabled = true;
    setStatus("Loading", "live");
    showBusy("Loading video", 18);

    els.video.src = url;
    els.video.load();
  }

  function onLoadedMetadata() {
    state.srcW = els.video.videoWidth;
    state.srcH = els.video.videoHeight;
    state.duration = isFinite(els.video.duration) ? els.video.duration : 0;

    if (!state.srcW || !state.srcH) return;

    els.meta.textContent = state.srcW + " × " + state.srcH + " · " + formatTime(state.duration);
    els.statSource.textContent = state.srcW + " × " + state.srcH;
    els.time.textContent = "0:00 / " + formatTime(state.duration);
    showBusy("Preparing pipeline", 45);
  }

  function onLoadedData() {
    if (!state.srcW) return;
    state.ready = true;
    state.playing = false;
    state.lastTime = -1;
    els.drop.hidden = true;
    els.compare.hidden = false;
    els.play.disabled = false;
    els.seek.disabled = false;
    els.mute.disabled = false;

    els.video.pause();
    els.video.currentTime = Math.min(0.05, state.duration ? state.duration / 2 : 0);

    if (!applyOutputSize()) {
      hideBusy();
      return;
    }
    renderFrame();
    hideBusy();
    setStatus("Ready", "done");
    els.statFps.textContent = "Ready";
    els.exportBtn.disabled = !state.ready || !state.formats.length;
    els.exportBtn.hidden = false;

    if (els.video.muted !== state.muted) els.video.muted = state.muted;
    updatePlayButton();
  }

  function onVideoError() {
    hideBusy();
    setStatus("Cannot decode", "error");
    toast("This browser could not decode that video. Try an MP4 (H.264) or WebM file.");
    els.meta.textContent = "Unsupported or unreadable file";
  }

  /* -------------------------------------------------------------- sizing */
  function computeOutput() {
    if (!state.srcW || !state.srcH) return null;
    var w = Math.round(state.srcW * state.scale);
    var h = Math.round(state.srcH * state.scale);
    if (w > MAX_DIM || h > MAX_DIM || w * h > MAX_PIXELS) {
      return {
        error: state.scale + "× would produce " + w + " × " + h + " (" + (w * h / 1e6).toFixed(1) +
          " MP). The limit is " + MAX_DIM + " px per side and " + Math.round(MAX_PIXELS / 1e6) +
          " MP. Pick a smaller scale."
      };
    }
    return { w: w, h: h };
  }

  function applyOutputSize() {
    var out = computeOutput();
    if (!out || out.error) {
      els.out.textContent = "Output over limit";
      els.statOutput.textContent = "Over limit";
      els.exportBtn.disabled = true;
      els.scaleHint.textContent = state.scale + "× · too large";
      toast(out ? out.error : "Load a video first.");
      return false;
    }

    targetW = out.w;
    targetH = out.h;
    els.canvas.width = out.w;
    els.canvas.height = out.h;
    els.compare.style.setProperty("--ar", (out.w / out.h).toFixed(5));
    els.out.textContent = "Output " + out.w + " × " + out.h;
    els.statOutput.textContent = out.w + " × " + out.h;
    document.body.dataset.output = out.w + "x" + out.h;
    els.scaleHint.textContent = state.scale + "× · " + out.w + " × " + out.h;
    els.limit.textContent = "Output is capped at " + MAX_DIM + " px per side and " +
      Math.round(MAX_PIXELS / 1e6) + " MP. The browser build is a GPU resampler, not a neural network.";

    if (gl) {
      try {
        rebuildTargets(out.w, out.h);
      } catch (error) {
        toast(error.message);
        els.exportBtn.disabled = true;
        return false;
      }
    }
    return true;
  }

  /* ------------------------------------------------------------ transport */
  function updatePlayButton() {
    var playing = !els.video.paused && !els.video.ended;
    var playIcon = els.play.querySelector(".icon-play");
    var pauseIcon = els.play.querySelector(".icon-pause");
    if (playIcon) playIcon.hidden = playing;
    if (pauseIcon) pauseIcon.hidden = !playing;
    els.play.setAttribute("aria-label", playing ? "Pause" : "Play");
  }

  function updateTransport() {
    var duration = state.duration || els.video.duration || 0;
    els.time.textContent = formatTime(els.video.currentTime) + " / " + formatTime(duration);
    if (!state.dragging && duration) {
      els.seek.value = String(Math.round((els.video.currentTime / duration) * 1000));
    }
    if (state.exporting && duration) {
      setExportProgress(els.video.currentTime / duration);
    }
  }

  function loop() {
    cancelAnimationFrame(rafId);
    var tick = function (now) {
      if (els.video.paused || els.video.ended) return;
      if (els.video.currentTime !== state.lastTime) {
        state.lastTime = els.video.currentTime;
        renderFrame();
      }
      updateTransport();
      if (now - state.fpsAt >= 500) {
        var fps = (state.frames * 1000) / (now - state.fpsAt);
        els.statFps.textContent = fps >= 10 ? Math.round(fps) + " fps" : fps.toFixed(1) + " fps";
        state.frames = 0;
        state.fpsAt = now;
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function togglePlay() {
    if (!state.ready || state.exporting) return;
    if (els.video.paused) {
      els.video.play().then(function () {
        state.lastTime = -1;
        state.playing = true;
        updatePlayButton();
        loop();
      }).catch(function () {
        toast("Playback was blocked. Click play again.");
      });
    } else {
      els.video.pause();
      state.playing = false;
      updatePlayButton();
      renderFrame();
    }
  }

  /* ------------------------------------------------------------- compare */
  function setSplit(value) {
    state.split = clamp(value, 0, 100);
    els.compare.style.setProperty("--split", state.split + "%");
  }

  function initCompare() {
    var compare = els.compare;
    var dragging = false;

    var move = function (event) {
      var rect = compare.getBoundingClientRect();
      if (!rect.width) return;
      setSplit(((event.clientX - rect.left) / rect.width) * 100);
    };

    compare.addEventListener("pointerdown", function (event) {
      if (event.button !== undefined && event.button !== 0) return;
      dragging = true;
      if (compare.setPointerCapture) {
        try { compare.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }
      }
      move(event);
      event.preventDefault();
    });
    compare.addEventListener("pointermove", function (event) { if (dragging) move(event); });
    var stop = function () { dragging = false; };
    compare.addEventListener("pointerup", stop);
    compare.addEventListener("pointercancel", stop);
    compare.addEventListener("lostpointercapture", stop);

    compare.addEventListener("keydown", function (event) {
      if (event.key === "ArrowLeft") { setSplit(state.split - (event.shiftKey ? 10 : 2)); event.preventDefault(); }
      if (event.key === "ArrowRight") { setSplit(state.split + (event.shiftKey ? 10 : 2)); event.preventDefault(); }
      if (event.key === "Home") { setSplit(0); event.preventDefault(); }
      if (event.key === "End") { setSplit(100); event.preventDefault(); }
    });

    setSplit(50);
  }

  /* -------------------------------------------------------------- formats */
  function supports(type) {
    try {
      return typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(type);
    } catch (error) {
      return false;
    }
  }

  function buildFormats() {
    var list = [];
    if (supports("video/mp4;codecs=avc1.42E01E,mp4a.40.2")) {
      list.push({ label: "MP4 · H.264 + AAC", ext: "mp4", withAudio: "video/mp4;codecs=avc1.42E01E,mp4a.40.2", videoOnly: "video/mp4;codecs=avc1.42E01E" });
    } else if (supports("video/mp4")) {
      list.push({ label: "MP4 · H.264", ext: "mp4", withAudio: "video/mp4", videoOnly: "video/mp4" });
    }
    if (supports("video/webm;codecs=vp9,opus")) {
      list.push({ label: "WebM · VP9 + Opus", ext: "webm", withAudio: "video/webm;codecs=vp9,opus", videoOnly: "video/webm;codecs=vp9" });
    }
    if (supports("video/webm;codecs=vp8,opus")) {
      list.push({ label: "WebM · VP8 + Opus", ext: "webm", withAudio: "video/webm;codecs=vp8,opus", videoOnly: "video/webm;codecs=vp8" });
    }
    if (!list.length && supports("video/webm")) {
      list.push({ label: "WebM", ext: "webm", withAudio: "video/webm", videoOnly: "video/webm" });
    }

    state.formats = list;
    els.format.innerHTML = "";
    if (!list.length) {
      var option = document.createElement("option");
      option.textContent = "Not supported in this browser";
      els.format.appendChild(option);
      els.format.disabled = true;
      els.exportBtn.disabled = true;
      els.limit.textContent = "This browser cannot record canvas video with MediaRecorder. Preview still works, but export is unavailable.";
      return;
    }
    list.forEach(function (format, index) {
      var opt = document.createElement("option");
      opt.value = String(index);
      opt.textContent = format.label;
      els.format.appendChild(opt);
    });
    els.format.disabled = false;
    state.format = list[0];
    els.format.value = "0";
  }

  function updateBitrateNote() {
    state.bitrate = Number(els.bitrate.value);
    els.bitrateValue.textContent = state.bitrate + " Mbps";
    var mbPerMin = (state.bitrate * 60) / 8;
    els.bitrateNote.textContent = "About " + mbPerMin.toFixed(0) + " MB per minute of output.";
  }

  function lockPanel(locked) {
    var controls = document.querySelectorAll(".ws-panel input, .ws-panel select");
    controls.forEach(function (control) { control.disabled = locked; });
    els.exportBtn.disabled = locked || !state.ready || !state.formats.length;
  }

  /* ---------------------------------------------------------------- export */
  function cleanupRecorder() {
    state.recorder = null;
    state.chunks = [];
    state.exporting = false;
    state.discard = false;
    els.cancelBtn.hidden = true;
    els.exportBtn.hidden = false;
    els.progress.hidden = true;
    lockPanel(false);
    updatePlayButton();
  }

  function finalizeExport() {
    var chunks = state.chunks.slice();
    var mime = state.recorderMime;
    var discard = state.discard;
    cleanupRecorder();

    els.video.pause();
    state.playing = false;
    updatePlayButton();

    if (discard) {
      setStatus("Export cancelled", "error");
      return;
    }
    if (!chunks.length) {
      setStatus("Export failed", "error");
      toast("No video data was recorded. Try a lower frame rate or bitrate.");
      return;
    }

    var blob = new Blob(chunks, { type: mime });
    if (state.downloadUrl) URL.revokeObjectURL(state.downloadUrl);
    state.downloadUrl = URL.createObjectURL(blob);
    var ext = mime.indexOf("mp4") !== -1 ? "mp4" : "webm";
    els.download.href = state.downloadUrl;
    els.download.download = baseName(state.name) + "-" + state.scale + "x." + ext;
    els.download.textContent = "Download ." + ext + " · " + formatBytes(blob.size);
    els.download.hidden = false;
    setStatus("Export ready", "done");
    toast("Export finished — download it below.");
  }

  function startExport() {
    if (!state.ready || state.exporting || !state.formats.length) return;
    if (!applyOutputSize()) return;

    state.exporting = true;
    state.discard = false;
    state.chunks = [];
    els.download.hidden = true;
    els.exportBtn.hidden = true;
    els.cancelBtn.hidden = false;
    els.progress.hidden = false;
    els.exportStage.textContent = "Recording";
    setExportProgress(0);
    lockPanel(true);
    setStatus("Recording", "rec");

    els.video.pause();
    els.video.muted = false;
    state.muted = false;
    updateMute();
    els.video.currentTime = 0;

    var begin = function () {
      renderFrame();
      try {
        var canvasStream = els.canvas.captureStream(state.fps);
        var tracks = canvasStream.getVideoTracks().slice();
        var audioTracks = [];
        var hasAudio = false;

        if (state.keepAudio) {
          try {
            var media = els.video;
            var captured = media.captureStream ? media.captureStream() : (media.mozCaptureStream ? media.mozCaptureStream() : null);
            if (captured) {
              audioTracks = captured.getAudioTracks();
              hasAudio = audioTracks.length > 0;
            }
          } catch (error) {
            hasAudio = false;
          }
        }

        if (hasAudio) {
          audioTracks.forEach(function (track) { tracks.push(track); });
        }

        var stream = new MediaStream(tracks);
        var format = state.format || state.formats[0];
        var mime = hasAudio ? format.withAudio : format.videoOnly;
        if (!supports(mime)) mime = hasAudio ? format.withAudio : format.videoOnly;

        var recorder;
        try {
          recorder = new MediaRecorder(stream, {
            mimeType: mime,
            videoBitsPerSecond: state.bitrate * 1000 * 1000,
            audioBitsPerSecond: 128000
          });
        } catch (error) {
          try {
            recorder = new MediaRecorder(stream, { mimeType: mime });
          } catch (second) {
            throw new Error("This browser refused to start the recorder: " + second.message);
          }
        }

        state.recorder = recorder;
        state.recorderMime = recorder.mimeType || mime;
        recorder.ondataavailable = function (event) {
          if (event.data && event.data.size) state.chunks.push(event.data);
        };
        recorder.onstop = finalizeExport;
        recorder.onerror = function () {
          state.discard = true;
          try { recorder.stop(); } catch (error) { /* ignore */ }
          toast("The recorder stopped with an error. Try WebM or a lower bitrate.");
        };
        recorder.start(500);

        els.exportStage.textContent = hasAudio ? "Recording · video + audio" : "Recording · video only";
        els.video.play().then(function () {
          state.lastTime = -1;
          state.playing = true;
          updatePlayButton();
          loop();
        }).catch(function () {
          toast("Playback was blocked, so the recording was cancelled.");
          state.discard = true;
          try { recorder.stop(); } catch (error) { /* ignore */ }
        });
      } catch (error) {
        toast(error.message);
        state.discard = true;
        finalizeExport();
      }
    };

    var seeked = false;
    var onSeeked = function () {
      if (seeked) return;
      seeked = true;
      els.video.removeEventListener("seeked", onSeeked);
      begin();
    };
    els.video.addEventListener("seeked", onSeeked, false);
    setTimeout(function () {
      if (!seeked) onSeeked();
    }, 1200);
  }

  function cancelExport() {
    if (!state.exporting || !state.recorder) return;
    state.discard = true;
    try { state.recorder.stop(); } catch (error) { finalizeExport(); }
  }

  function updateMute() {
    els.video.muted = state.muted;
    var wave = els.mute.querySelector(".wave");
    var cross = els.mute.querySelector(".cross");
    if (wave) wave.hidden = state.muted;
    if (cross) cross.hidden = !state.muted;
    els.mute.setAttribute("aria-label", state.muted ? "Unmute preview" : "Mute preview");
  }

  /* ---------------------------------------------------------------- wire */
  function wire() {
    els.openBtn.addEventListener("click", function () { els.file.click(); });
    els.drop.addEventListener("click", function (event) {
      if (event.target.closest("#sampleBtn")) return;
      els.file.click();
    });
    els.drop.addEventListener("keydown", function (event) {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); els.file.click(); }
    });
    els.sample.addEventListener("click", function (event) {
      event.stopPropagation();
      loadSource("assets/sample.webm", "Frame Labs sample", false);
    });

    els.file.addEventListener("change", function () {
      var file = els.file.files && els.file.files[0];
      if (file) loadSource(URL.createObjectURL(file), file.name, true);
      els.file.value = "";
    });

    ["dragenter", "dragover"].forEach(function (type) {
      els.drop.addEventListener(type, function (event) {
        event.preventDefault();
        els.drop.classList.add("is-over");
      });
    });
    ["dragleave", "drop"].forEach(function (type) {
      els.drop.addEventListener(type, function (event) {
        event.preventDefault();
        els.drop.classList.remove("is-over");
      });
    });
    els.drop.addEventListener("drop", function (event) {
      var file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
      if (!file) return;
      if (!/^video\//.test(file.type) && !/\.(mp4|webm|mov|m4v|ogv|ogg)$/i.test(file.name)) {
        toast("That is not a video file.");
        return;
      }
      loadSource(URL.createObjectURL(file), file.name, true);
    });

    els.video.addEventListener("loadedmetadata", onLoadedMetadata);
    els.video.addEventListener("loadeddata", onLoadedData);
    els.video.addEventListener("error", onVideoError);
    els.video.addEventListener("play", function () { updatePlayButton(); });
    els.video.addEventListener("pause", function () { updatePlayButton(); });
    els.video.addEventListener("ended", function () {
      state.playing = false;
      updatePlayButton();
      updateTransport();
      if (state.exporting && state.recorder) {
        setTimeout(function () {
          if (state.recorder) {
            try { state.recorder.stop(); } catch (error) { finalizeExport(); }
          }
        }, 260);
      }
    });
    els.video.addEventListener("seeked", function () { renderFrame(); updateTransport(); });
    els.video.addEventListener("timeupdate", updateTransport);

    els.play.addEventListener("click", togglePlay);
    els.seek.addEventListener("input", function () {
      state.dragging = true;
      var duration = state.duration || els.video.duration || 0;
      if (duration) els.video.currentTime = (Number(els.seek.value) / 1000) * duration;
    });
    els.seek.addEventListener("change", function () {
      state.dragging = false;
      renderFrame();
      updateTransport();
    });
    els.mute.addEventListener("click", function () {
      state.muted = !state.muted;
      updateMute();
    });

    document.querySelectorAll('input[name="scale"]').forEach(function (input) {
      input.addEventListener("change", function () {
        if (state.exporting) return;
        state.scale = Number(input.value);
        if (!state.ready) {
          els.scaleHint.textContent = state.scale + "×";
          return;
        }
        var ok = applyOutputSize();
        if (ok) {
          renderFrame();
          setStatus("Ready", "done");
        } else {
          setStatus("Scale too large", "error");
        }
      });
    });

    els.detail.addEventListener("input", function () {
      state.detail = Number(els.detail.value);
      els.detailValue.textContent = String(state.detail);
      if (state.ready && !state.exporting) renderFrame();
    });

    els.fps.addEventListener("change", function () {
      state.fps = Number(els.fps.value);
    });

    els.format.addEventListener("change", function () {
      state.format = state.formats[Number(els.format.value)] || state.formats[0];
    });

    els.bitrate.addEventListener("input", updateBitrateNote);

    els.audio.addEventListener("change", function () {
      state.keepAudio = els.audio.checked;
    });

    els.exportBtn.addEventListener("click", startExport);
    els.cancelBtn.addEventListener("click", cancelExport);
    els.download.addEventListener("click", function () {
      toast("Saving the exported file…");
    });

    document.addEventListener("keydown", function (event) {
      var tag = (event.target.tagName || "").toLowerCase();
      if (tag === "input" || tag === "select" || tag === "textarea") return;
      if (event.code === "Space" && state.ready && !state.exporting) {
        event.preventDefault();
        togglePlay();
      }
    });

    window.addEventListener("beforeunload", function () {
      if (state.downloadUrl) URL.revokeObjectURL(state.downloadUrl);
      if (state.url && state.url.indexOf("blob:") === 0) URL.revokeObjectURL(state.url);
    });
  }

  /* ------------------------------------------------------------------ boot */
  function boot() {
    initGL();
    buildFormats();
    updateBitrateNote();
    updateMute();
    initCompare();
    wire();
    els.video.muted = state.muted;

    var params = new URLSearchParams(window.location.search);
    if (params.get("sample") === "1") {
      loadSource("assets/sample.webm", "Frame Labs sample", false);
    }
  }

  boot();
})();
