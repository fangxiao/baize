/**
 * 白泽 · 操作教程渲染与本地视频合成引擎（零外部依赖）
 *   1. 红圈高亮 + 步骤号标注（Canvas）
 *   2. 离线单文件精美图文教程导出（含自动幻灯片播放模式）
 *   3. 纯前端 HD 1280x720 动效字幕视频合成（Ken Burns 聚焦红圈 + 底部字幕条 -> .webm）
 */

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function drawRedMarker(ctx, cx, cy, stepNum, pulse = 0) {
  const r = 24 + Math.sin(pulse * Math.PI * 2) * 5;
  ctx.save();
  // 外圈柔光
  ctx.beginPath();
  ctx.arc(cx, cy, r + 10, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(239, 68, 68, 0.22)";
  ctx.fill();

  // 红色主高亮圆环
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.lineWidth = 5;
  ctx.strokeStyle = "#ef4444";
  ctx.stroke();

  // 右上角步骤序号圆徽章
  const bx = cx + r * 0.85;
  const by = cy - r * 0.85;
  ctx.beginPath();
  ctx.arc(bx, by, 15, 0, Math.PI * 2);
  ctx.fillStyle = "#dc2626";
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();

  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 16px -apple-system, BlinkMacSystemFont, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(stepNum), bx, by + 1);
  ctx.restore();
}

/**
 * 为单张截图叠加红色点击高亮圆圈与步骤序号
 */
export async function annotateStepScreenshot(screenshotDataUrl, xPct, yPct, stepNum) {
  if (!screenshotDataUrl) return "";
  try {
    const img = await loadImage(screenshotDataUrl);
    const canvas = document.createElement("canvas");
    const maxW = 1280;
    const scale = img.width > maxW ? maxW / img.width : 1;
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const cx = (Math.min(98, Math.max(2, Number(xPct) || 50)) / 100) * canvas.width;
    const cy = (Math.min(98, Math.max(2, Number(yPct) || 50)) / 100) * canvas.height;
    drawRedMarker(ctx, cx, cy, stepNum, 0);
    return canvas.toDataURL("image/jpeg", 0.84);
  } catch {
    return screenshotDataUrl;
  }
}

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function fmtSrtTime(sec) {
  const msTotal = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const h = Math.floor(msTotal / 3600000);
  const m = Math.floor((msTotal % 3600000) / 60000);
  const s = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

/**
 * 根据录制轨迹（steps）生成带时间轴的字幕数组
 */
export function buildTrajectorySubtitles(steps, totalDurationSec = 0) {
  const list = Array.isArray(steps) ? steps : [];
  if (!list.length) return [];

  return list.map((s, idx) => {
    const hasTs = typeof s.videoTimeSec === "number" && Number.isFinite(s.videoTimeSec);
    const rawStart = hasTs ? Math.max(0, s.videoTimeSec - 0.3) : idx * 3.0;
    const next = list[idx + 1];
    const nextHasTs = next && typeof next.videoTimeSec === "number" && Number.isFinite(next.videoTimeSec);
    let endSec;
    if (nextHasTs) {
      endSec = Math.max(rawStart + 0.8, next.videoTimeSec - 0.35);
    } else if (next) {
      endSec = rawStart + 2.9;
    } else {
      endSec = Math.max(rawStart + 3.0, Number(totalDurationSec) || rawStart + 3.2);
    }
    const text = String(s.narration || s.caption || s.label || `第 ${idx + 1} 步`).trim();
    return {
      index: idx + 1,
      stepIdx: idx,
      startSec: Number(rawStart.toFixed(2)),
      endSec: Number(endSec.toFixed(2)),
      text: `步骤 ${idx + 1}/${list.length}：${text}`,
    };
  });
}

/**
 * 根据录制轨迹导出标准 SRT 字幕文件文本（可直接导入剪映 / PR / 播放器）
 */
export function buildSrtFromTrajectory(steps, totalDurationSec = 0) {
  const cues = buildTrajectorySubtitles(steps, totalDurationSec);
  return cues
    .map((c) => `${c.index}\n${fmtSrtTime(c.startSec)} --> ${fmtSrtTime(c.endSec)}\n${c.text}\n`)
    .join("\n");
}

/**
 * 生成单文件离线精美图文教程 HTML（支持真实操作视频+实时轨迹字幕叠加、沉浸式自动演示播放与步骤跳转）
 */
export function buildOfflineTutorialHtml({ title, intro, steps, videoDataUrl = "", videoDurationSec = 0, introAudioDataUrl = "" }) {
  const safeTitle = escHtml(title || "操作教程指南");
  const safeIntro = escHtml(intro || "由白泽自动录制生成的操作指引，按以下顺序操作即可完成。");
  const hasVideo = Boolean(videoDataUrl);
  const hasAnyAudio = Boolean(introAudioDataUrl) || (steps || []).some((s) => Boolean(s.audioDataUrl));
  const subtitles = buildTrajectorySubtitles(steps, videoDurationSec);
  const slideData = (steps || []).map((s, i) => ({
    num: i + 1,
    caption: String(s.narration || s.caption || s.label || `第 ${i + 1} 步`),
    note: String(s.note || ""),
    img: s.annotatedScreenshot || s.screenshot || "",
    audio: s.audioDataUrl || "",
    videoTimeSec: typeof s.videoTimeSec === "number" && Number.isFinite(s.videoTimeSec) ? s.videoTimeSec : null,
  }));

  const stepsHtml = (steps || [])
    .map(
      (s, i) => `
    <article class="step-card" data-step="${i}">
      <div class="step-head">
        <span class="step-num">${i + 1}</span>
        <div style="flex:1;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <h3>${escHtml(s.caption || s.label)}</h3>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${
                s.audioDataUrl
                  ? `<button type="button" class="ts-btn audio-btn" onclick="playStepAudio(${i})">🔊 听讲解</button>`
                  : ""
              }
              ${
                hasVideo && typeof s.videoTimeSec === "number"
                  ? `<button type="button" class="ts-btn" onclick="seekVideo(${s.videoTimeSec})">▶ 跳至 ${fmtSec(s.videoTimeSec)}</button>`
                  : ""
              }
            </div>
          </div>
          ${s.narration ? `<p class="step-narration">🎙️ ${escHtml(s.narration)}</p>` : ""}
          ${s.note ? `<p class="step-note">${escHtml(s.note)}</p>` : ""}
        </div>
      </div>
      ${s.annotatedScreenshot ? `<img src="${s.annotatedScreenshot}" alt="步骤 ${i + 1}" />` : ""}
    </article>`
    )
    .join("");

  const videoSectionHtml = hasVideo
    ? `<section class="video-card" id="videoSection">
        <div class="video-label">🎥 真实网页操作录屏（播放时自动同步下方轨迹字幕）</div>
        <div class="video-stage">
          <video id="tutVideo" controls playsinline src="${videoDataUrl}"></video>
          <div class="video-subtitle hidden" id="videoSubtitleBar"></div>
        </div>
      </section>`
    : "";

  const slideStageHtml = `
    <section class="slide-stage hidden" id="slideStage">
      <div class="slide-top">
        <strong id="slideProgress">正在演示：第 1 / ${Math.max(1, slideData.length)} 步</strong>
        <div class="slide-controls">
          <button type="button" class="s-btn" onclick="stepSlide(-1)">← 上一步</button>
          <button type="button" class="s-btn primary" id="slidePauseBtn" onclick="toggleSlidePause()">⏸ 暂停</button>
          <button type="button" class="s-btn" onclick="stepSlide(1)">下一步 →</button>
          <button type="button" class="s-btn" onclick="stopDemo()">✕ 退出</button>
        </div>
      </div>
      <div class="slide-frame">
        <img id="slideImg" src="" alt="步骤演示" />
        <div class="slide-sub" id="slideSubtitle"></div>
      </div>
    </section>`;

  const safeJson = (obj) => JSON.stringify(obj).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${safeTitle}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #f4f6fb; color: #1e293b; margin: 0; padding: 28px 16px; }
  .wrap { max-width: 880px; margin: 0 auto; }
  .hidden { display: none !important; }
  .hero { background: linear-gradient(135deg, #1e3a8a, #2563eb); color: #fff; border-radius: 16px; padding: 24px 26px; margin-bottom: 20px; display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; }
  .hero h1 { margin: 0 0 6px; font-size: 22px; }
  .hero p { margin: 0; opacity: 0.9; font-size: 13.5px; }
  .play-btn { border: none; background: #fff; color: #1d4ed8; font-weight: 700; padding: 9px 16px; border-radius: 999px; cursor: pointer; font-size: 13px; }
  .video-card, .slide-stage { background: #fff; border-radius: 14px; padding: 16px; margin-bottom: 18px; border: 1px solid #e2e8f0; box-shadow: 0 4px 16px rgba(15,23,42,0.06); }
  .video-label { font-size: 13px; font-weight: 700; color: #1e293b; margin-bottom: 10px; }
  .video-stage, .slide-frame { position: relative; background: #0f172a; border-radius: 10px; overflow: hidden; }
  .video-stage video { width: 100%; max-height: 520px; display: block; }
  .video-subtitle, .slide-sub { position: absolute; left: 16px; right: 16px; bottom: 48px; background: rgba(15, 23, 42, 0.86); color: #fff; padding: 9px 14px; border-radius: 10px; font-size: 14px; font-weight: 600; text-align: center; border-top: 2px solid #38bdf8; pointer-events: none; line-height: 1.45; }
  .slide-sub { bottom: 14px; }
  .slide-top { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 10px; font-size: 13px; }
  .slide-controls { display: flex; gap: 6px; }
  .s-btn { border: 1px solid #cbd5e1; background: #fff; color: #1e293b; border-radius: 8px; padding: 5px 10px; font-size: 12px; font-weight: 600; cursor: pointer; }
  .s-btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  .slide-frame img { width: 100%; max-height: 500px; object-fit: contain; display: block; background: #0f172a; }
  .step-card { background: #fff; border-radius: 14px; padding: 18px; margin-bottom: 16px; border: 1px solid #e2e8f0; box-shadow: 0 2px 8px rgba(15,23,42,0.04); transition: outline 0.2s; }
  .step-card.playing { outline: 3px solid #2563eb; }
  .step-head { display: flex; align-items: flex-start; gap: 12px; margin-bottom: 12px; }
  .step-num { width: 28px; height: 28px; border-radius: 50%; background: #dc2626; color: #fff; font-weight: 800; display: flex; align-items: center; justify-content: center; flex-shrink: 0; font-size: 14px; }
  .step-head h3 { margin: 2px 0 0; font-size: 15.5px; }
  .ts-btn { border: 1px solid #bfdbfe; background: #eff6ff; color: #1d4ed8; font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; cursor: pointer; }
  .ts-btn:hover { background: #dbeafe; }
  .audio-btn { border-color: #bbf7d0; background: #f0fdf4; color: #15803d; }
  .audio-btn:hover { background: #dcfce7; }
  .step-narration { margin: 5px 0 0; font-size: 13px; color: #334155; background: #f8fafc; border-left: 3px solid #38bdf8; padding: 5px 9px; border-radius: 4px; line-height: 1.45; }
  .step-note { margin: 4px 0 0; font-size: 13px; color: #64748b; }
  .step-card img { width: 100%; border-radius: 10px; border: 1px solid #e2e8f0; display: block; }
  .foot { text-align: center; color: #94a3b8; font-size: 12px; margin-top: 24px; }
</style>
</head>
<body>
<div class="wrap">
  <header class="hero">
    <div>
      <h1>${safeTitle}</h1>
      <p>${safeIntro}</p>
    </div>
    <button class="play-btn" id="playBtn" onclick="toggleDemo()">▶️ ${hasAnyAudio ? "有声自动演示" : "自动演示播放"}</button>
  </header>
  ${
    hasAnyAudio
      ? `<div style="display:flex;align-items:center;gap:8px;margin-bottom:14px;font-size:12.5px;color:#475569;">
          <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;">
            <input type="checkbox" id="voiceSyncChk" checked />
            <span>🔊 开启 AI 语音讲解（${hasVideo ? "播到对应步骤自动讲解，未说完自动暂停画面防叠音" : "每步播完语音自动翻页"}）</span>
          </label>
        </div>`
      : ""
  }
  ${videoSectionHtml}
  ${slideStageHtml}
  ${stepsHtml}
  <div class="foot">共 ${(steps || []).length} 个步骤 · 由「白泽」浏览器助手自动生成</div>
</div>
<script>
const SUBTITLES = ${safeJson(subtitles)};
const SLIDES = ${safeJson(slideData)};
const INTRO_AUDIO = ${safeJson(introAudioDataUrl || "")};
const videoEl = document.getElementById('tutVideo');
const videoSubEl = document.getElementById('videoSubtitleBar');
const voiceSyncChk = document.getElementById('voiceSyncChk');
let slideTimer = null, slideIdx = 0, slidePaused = false, activeAudio = null, lastSpokenStep = -1;

function highlightStepCard(stepIdx) {
  document.querySelectorAll('.step-card').forEach((c, i) => c.classList.toggle('playing', i === stepIdx));
}

function stopActiveAudio() {
  if (activeAudio) {
    try { activeAudio.pause(); activeAudio.currentTime = 0; } catch {}
    activeAudio = null;
  }
}

function playAudioSrc(src, onEnded) {
  stopActiveAudio();
  if (!src) {
    if (onEnded) onEnded();
    return null;
  }
  const a = new Audio(src);
  activeAudio = a;
  a.onended = () => {
    if (activeAudio === a) activeAudio = null;
    if (onEnded) onEnded();
  };
  a.onerror = () => {
    if (activeAudio === a) activeAudio = null;
    if (onEnded) onEnded();
  };
  a.play().catch(() => {
    if (activeAudio === a) activeAudio = null;
    if (onEnded) onEnded();
  });
  return a;
}

function playStepAudio(idx) {
  const s = SLIDES[idx];
  if (!s || !s.audio) return;
  highlightStepCard(idx);
  playAudioSrc(s.audio);
}

if (videoEl && videoSubEl) {
  videoEl.addEventListener('timeupdate', () => {
    const t = videoEl.currentTime;
    const cue = SUBTITLES.find((c) => t >= c.startSec && t <= c.endSec);
    if (cue) {
      videoSubEl.textContent = cue.text;
      videoSubEl.classList.remove('hidden');
      highlightStepCard(cue.stepIdx);
      const voiceOn = !voiceSyncChk || voiceSyncChk.checked;
      const slide = SLIDES[cue.stepIdx];
      if (voiceOn && slide && slide.audio && lastSpokenStep !== cue.stepIdx && !videoEl.paused) {
        lastSpokenStep = cue.stepIdx;
        videoEl.pause();
        playAudioSrc(slide.audio, () => {
          if (videoEl && !videoEl.ended) {
            videoEl.play().catch(() => {});
          }
        });
      }
    } else {
      videoSubEl.classList.add('hidden');
    }
  });
  videoEl.addEventListener('seeked', () => {
    lastSpokenStep = -1;
    stopActiveAudio();
  });
  videoEl.addEventListener('pause', () => {
    // 只有用户主动暂停时才停止旁白，智能等待旁白时不打断 activeAudio
  });
  videoEl.addEventListener('ended', () => {
    stopActiveAudio();
    lastSpokenStep = -1;
    const btn = document.getElementById('playBtn');
    if (btn) btn.textContent = '▶️ 自动演示播放';
  });
}

function seekVideo(sec) {
  if (!videoEl) return;
  lastSpokenStep = -1;
  stopActiveAudio();
  videoEl.currentTime = Math.max(0, sec - 0.4);
  videoEl.play().catch(() => {});
  videoEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function renderSlide() {
  if (!SLIDES.length) return;
  const s = SLIDES[slideIdx];
  document.getElementById('slideProgress').textContent = '正在演示：第 ' + s.num + ' / ' + SLIDES.length + ' 步';
  document.getElementById('slideImg').src = s.img;
  document.getElementById('slideSubtitle').textContent = '步骤 ' + s.num + '/' + SLIDES.length + '：' + s.caption + (s.note ? '（' + s.note + '）' : '');
  highlightStepCard(slideIdx);
}

function scheduleNextSlide() {
  if (slideTimer) { clearTimeout(slideTimer); slideTimer = null; }
  stopActiveAudio();
  if (slidePaused || !SLIDES.length) return;
  const s = SLIDES[slideIdx];
  const voiceOn = !voiceSyncChk || voiceSyncChk.checked;
  const goNext = () => {
    if (slidePaused) return;
    slideIdx = (slideIdx + 1) % SLIDES.length;
    renderSlide();
    scheduleNextSlide();
  };
  if (voiceOn && s && s.audio) {
    playAudioSrc(s.audio, () => {
      slideTimer = setTimeout(goNext, 450);
    });
  } else {
    slideTimer = setTimeout(goNext, 3000);
  }
}

function startSlideTimer() {
  scheduleNextSlide();
}

function stepSlide(delta) {
  if (!SLIDES.length) return;
  slideIdx = (slideIdx + delta + SLIDES.length) % SLIDES.length;
  renderSlide();
  if (!slidePaused) scheduleNextSlide();
}

function toggleSlidePause() {
  slidePaused = !slidePaused;
  const pBtn = document.getElementById('slidePauseBtn');
  if (slidePaused) {
    if (slideTimer) { clearTimeout(slideTimer); slideTimer = null; }
    stopActiveAudio();
    if (pBtn) pBtn.textContent = '▶ 继续';
  } else {
    scheduleNextSlide();
    if (pBtn) pBtn.textContent = '⏸ 暂停';
  }
}

function stopDemo() {
  if (slideTimer) { clearTimeout(slideTimer); slideTimer = null; }
  stopActiveAudio();
  lastSpokenStep = -1;
  slidePaused = false;
  document.getElementById('slideStage')?.classList.add('hidden');
  if (videoEl && !videoEl.paused) videoEl.pause();
  highlightStepCard(-1);
  const btn = document.getElementById('playBtn');
  if (btn) btn.textContent = '▶️ ' + (INTRO_AUDIO || SLIDES.some((x) => x.audio) ? '有声自动演示' : '自动演示播放');
}

function toggleDemo() {
  const btn = document.getElementById('playBtn');
  if (videoEl) {
    if (videoEl.paused && !activeAudio) {
      if (videoEl.ended) videoEl.currentTime = 0;
      lastSpokenStep = -1;
      videoEl.play().catch(() => {});
      videoEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (btn) btn.textContent = '⏸️ 暂停演示';
    } else {
      stopActiveAudio();
      videoEl.pause();
      if (btn) btn.textContent = '▶️ 自动演示播放';
    }
    return;
  }
  if (!SLIDES.length) return;
  const stage = document.getElementById('slideStage');
  if (!stage.classList.contains('hidden')) {
    stopDemo();
    return;
  }
  slideIdx = 0;
  slidePaused = false;
  stage.classList.remove('hidden');
  stage.scrollIntoView({ behavior: 'smooth', block: 'center' });
  renderSlide();
  const voiceOn = !voiceSyncChk || voiceSyncChk.checked;
  if (voiceOn && INTRO_AUDIO) {
    playAudioSrc(INTRO_AUDIO, () => {
      if (!slidePaused) scheduleNextSlide();
    });
  } else {
    scheduleNextSlide();
  }
  if (btn) btn.textContent = '⏹️ 停止演示';
}
</script>
</body>
</html>`;
}

function drawSubtitleBar(ctx, width, height, stepText) {
  const padX = 36;
  const barH = 82;
  const y = height - barH;
  ctx.save();
  ctx.fillStyle = "rgba(15, 23, 42, 0.86)";
  ctx.fillRect(0, y, width, barH);
  ctx.fillStyle = "#38bdf8";
  ctx.fillRect(0, y, width, 3);

  ctx.fillStyle = "#ffffff";
  ctx.font = "600 24px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const maxChars = 40;
  const text = String(stepText || "");
  if (text.length <= maxChars) {
    ctx.fillText(text, width / 2, y + barH / 2);
  } else {
    ctx.fillText(text.slice(0, maxChars), width / 2, y + barH / 2 - 15);
    ctx.fillText(text.slice(maxChars, maxChars * 2), width / 2, y + barH / 2 + 17);
  }
  ctx.restore();
}

/**
 * 纯前端 Canvas + AudioContext + MediaRecorder 合成 HD 1280x720 有声动效聚焦字幕教程视频 (.webm)
 * - 若步骤含 audioBlob，自动解码并合入音轨，且每一步画面停留时长严格跟随语音时长（绝不抢话/截断）
 */
export async function synthesizeTutorialVideo({ title, steps, secondsPerStep = 3.2, introAudioBlob = null, onProgress = null }) {
  if (typeof MediaRecorder === "undefined") {
    throw new Error("当前浏览器不支持 MediaRecorder 视频合成");
  }
  const width = 1280;
  const height = 720;
  const fps = 24;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");

  const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus")
    ? "video/webm;codecs=vp9,opus"
    : MediaRecorder.isTypeSupported("video/webm;codecs=vp8,opus")
    ? "video/webm;codecs=vp8,opus"
    : MediaRecorder.isTypeSupported("video/webm;codecs=vp9")
    ? "video/webm;codecs=vp9"
    : MediaRecorder.isTypeSupported("video/webm;codecs=vp8")
    ? "video/webm;codecs=vp8"
    : "video/webm";

  const hasAnyAudio =
    (introAudioBlob instanceof Blob && introAudioBlob.size > 0) ||
    steps.some((s) => s.audioBlob instanceof Blob && s.audioBlob.size > 0);

  let audioCtx = null;
  let audioDest = null;
  let introAudioBuf = null;
  const stepAudioBufs = [];

  if (hasAnyAudio && typeof AudioContext !== "undefined") {
    try {
      audioCtx = new AudioContext();
      if (audioCtx.state === "suspended") await audioCtx.resume().catch(() => {});
      audioDest = audioCtx.createMediaStreamDestination();
      if (introAudioBlob instanceof Blob && introAudioBlob.size > 0) {
        try {
          introAudioBuf = await audioCtx.decodeAudioData(await introAudioBlob.arrayBuffer());
        } catch {}
      }
      for (const s of steps) {
        if (s.audioBlob instanceof Blob && s.audioBlob.size > 0) {
          try {
            const ab = await s.audioBlob.arrayBuffer();
            stepAudioBufs.push(await audioCtx.decodeAudioData(ab));
          } catch {
            stepAudioBufs.push(null);
          }
        } else {
          stepAudioBufs.push(null);
        }
      }
    } catch {
      audioCtx = null;
      audioDest = null;
    }
  }

  const canvasStream = canvas.captureStream(fps);
  const combinedTracks = [...canvasStream.getVideoTracks()];
  if (audioDest?.stream?.getAudioTracks?.().length) {
    combinedTracks.push(...audioDest.stream.getAudioTracks());
  }
  const stream = new MediaStream(combinedTracks);
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_800_000 });
  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const donePromise = new Promise((resolve) => {
    recorder.onstop = () => {
      if (audioCtx) audioCtx.close().catch(() => {});
      resolve(new Blob(chunks, { type: mimeType }));
    };
  });

  const playAudioBuf = (buf) => {
    if (!audioCtx || !audioDest || !buf) return;
    try {
      const src = audioCtx.createBufferSource();
      src.buffer = buf;
      src.connect(audioDest);
      src.start();
    } catch {}
  };

  // 预加载全部步骤原图
  const loadedImgs = [];
  for (const s of steps) {
    if (s.screenshot) {
      try {
        loadedImgs.push(await loadImage(s.screenshot));
      } catch {
        loadedImgs.push(null);
      }
    } else {
      loadedImgs.push(null);
    }
  }

  recorder.start(100);
  const frameMs = Math.round(1000 / fps);
  const sleepFrame = () => new Promise((r) => setTimeout(r, frameMs));

  // 1. 片头卡片（有片头配音时跟随配音时长）
  const introDurationSec = introAudioBuf ? Math.max(1.6, introAudioBuf.duration + 0.35) : 1.4;
  const introFrames = Math.round(introDurationSec * fps);
  if (introAudioBuf) playAudioBuf(introAudioBuf);
  for (let f = 0; f < introFrames; f++) {
    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, "#0f172a");
    grad.addColorStop(0.55, "#1d4ed8");
    grad.addColorStop(1, "#06b6d4");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = "bold 46px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif";
    ctx.fillText(String(title || "操作教程演示").slice(0, 26), width / 2, height / 2 - 20);
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    ctx.font = "22px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif";
    ctx.fillText(`共 ${steps.length} 个核心步骤 · 白泽自动生成`, width / 2, height / 2 + 44);
    await sleepFrame();
  }

  // 2. 逐步骤渲染（平滑聚焦放大红圈 + 动态脉冲 + 底部字幕条 + 同步旁白音轨）
  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    const img = loadedImgs[idx];
    const audioBuf = stepAudioBufs[idx] || null;
    const stepDurationSec = audioBuf ? Math.max(1.8, audioBuf.duration + 0.45) : secondsPerStep;
    const stepFrames = Math.round(stepDurationSec * fps);

    if (onProgress) onProgress(Math.round(((idx + 0.2) / steps.length) * 100), idx + 1, steps.length);
    if (audioBuf) playAudioBuf(audioBuf);

    const xRatio = Math.min(0.95, Math.max(0.05, (Number(step.xPct) || 50) / 100));
    const yRatio = Math.min(0.95, Math.max(0.05, (Number(step.yPct) || 50) / 100));
    const subText = String(step.narration || step.caption || step.label || `第 ${idx + 1} 步`);

    for (let f = 0; f < stepFrames; f++) {
      const t = f / Math.max(1, stepFrames - 1);
      const ease = t < 0.3 ? (t / 0.3) * (2 - t / 0.3) : 1;
      const zoom = 1 + 0.16 * ease;

      ctx.fillStyle = "#0f172a";
      ctx.fillRect(0, 0, width, height);

      if (img) {
        const availH = height - 82;
        const baseScale = Math.min(width / img.width, availH / img.height);
        const drawW = img.width * baseScale * zoom;
        const drawH = img.height * baseScale * zoom;

        const focusOffsetX = (0.5 - xRatio) * (drawW - width);
        const focusOffsetY = (0.5 - yRatio) * (drawH - availH);
        const dx = (width - drawW) / 2 + (drawW > width ? focusOffsetX * ease : 0);
        const dy = (availH - drawH) / 2 + (drawH > availH ? focusOffsetY * ease : 0);

        ctx.drawImage(img, dx, dy, drawW, drawH);

        const markerX = dx + xRatio * drawW;
        const markerY = dy + yRatio * drawH;
        drawRedMarker(ctx, markerX, markerY, idx + 1, t * 2);
      }

      drawSubtitleBar(ctx, width, height, `步骤 ${idx + 1}/${steps.length}：${subText}`);
      await sleepFrame();
    }
  }

  if (onProgress) onProgress(100, steps.length, steps.length);
  recorder.stop();
  return donePromise;
}
