/**
 * 白泽 · 4号精品工具「操作教程录制」交互控制器
 * 双轨同步完整闭环：
 *   1. 视频轨：真实 30fps 网页操作录屏（getDisplayMedia + MediaRecorder），原汁原味还原鼠标/滚动/弹窗/跳转
 *   2. 轨迹轨：pointerdown 点击前瞬时红圈截图 + CSS 选择器 + 视频时间戳，支持真实网页自动回放
 *   3. 本地持久保存（IndexedDB 原生存储 Blob 与步骤），支持历史列表回放、导出成片、删除与取消录制
 *   4. 双形态导出：内嵌真视频+时间戳跳转的离线 HTML 教程 + 直接导出原网页高清 .webm 视频
 */

import {
  bridgeStartStepRecorder,
  bridgeStopStepRecorder,
  bridgeReplayStep,
  onRecorderStep,
} from "./services/bridge-client.js";
import {
  annotateStepScreenshot,
  buildOfflineTutorialHtml,
  buildSrtFromTrajectory,
  synthesizeTutorialVideo,
} from "./services/tutorial-engine.js";
import {
  listSavedRecordings,
  saveRecordingItem,
  deleteRecordingItem,
  clearAllRecordings,
} from "./services/recorder-store.js";
import { streamChatCompletion, fetchVoices, synthesizeSpeechBlob } from "./services/llm.js";
import {
  listSavedSkills,
  saveSkillItem,
  deleteSkillItem,
  generateSkillFromRecording,
  chooseTargetElementWithAi,
} from "./services/skill-engine.js";
import { trackEvent } from "./services/analytics.js";

const $ = (id) => document.getElementById(id);

const recState = {
  isRecording: false,
  sessionSeq: 0,
  activeRecId: null,
  title: "网页操作教程",
  intro: "按以下步骤依次操作即可完成。",
  steps: [],
  videoBlob: null,
  videoMimeType: "",
  videoDurationSec: 0,
  introAudioBlob: null,
  introAudioKey: "",
  voiceId: "",
  voiceSpeed: 1.0,
  voicesLoaded: false,
  generatingVoice: false,
  previewAudio: null,
  savedList: [],
  skillsList: [],
  editingSkill: null,
  lastVideoUrl: "",
  screenCapture: {
    stream: null,
    recorder: null,
    chunks: [],
    startedAt: 0,
    mimeType: "",
  },
  replay: {
    rec: null,
    idx: 0,
    playing: false,
    timer: null,
  },
  webReplay: {
    running: false,
    aborted: false,
    pauseResolver: null,
  },
};

let switchTabFn = null;

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function extractJson(text) {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

function showVideoPreview(blob) {
  clearVideoPreview();
  if (!(blob instanceof Blob) || blob.size <= 0) return;
  const wrap = $("recVideoPreviewWrap");
  if (!wrap) return;
  recState.lastVideoUrl = URL.createObjectURL(blob);
  wrap.innerHTML = `<div style="font-size:11.5px;color:#059669;font-weight:600;margin-bottom:4px;">🎥 真实网页操作录屏预览（${(
    blob.size /
    1024 /
    1024
  ).toFixed(2)} MB）</div><video controls playsinline src="${recState.lastVideoUrl}" style="width:100%;border-radius:10px;border:1px solid #e2e8f0;background:#000;"></video>`;
  wrap.classList.remove("hidden");
}

function clearVideoPreview() {
  if (recState.lastVideoUrl) {
    URL.revokeObjectURL(recState.lastVideoUrl);
    recState.lastVideoUrl = "";
  }
  const wrap = $("recVideoPreviewWrap");
  if (wrap) {
    wrap.innerHTML = "";
    wrap.classList.add("hidden");
  }
}

async function startRealScreenVideo() {
  if (!navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === "undefined") {
    return { started: false, reason: "当前环境不支持标签页录屏" };
  }
  try {
    // 优先默认定位到「Chrome 标签页」并排除扩展自身界面，避免把右侧白泽插件窗口录进视频
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        displaySurface: "browser",
        frameRate: { ideal: 30, max: 30 },
      },
      audio: false,
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
    });
    const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp9")
      ? "video/webm;codecs=vp9"
      : MediaRecorder.isTypeSupported("video/webm;codecs=vp8")
      ? "video/webm;codecs=vp8"
      : "video/webm";
    const chunks = [];
    const recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: 2_500_000,
    });
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.addEventListener("ended", () => {
        // 用户点击浏览器顶部的「停止共享」时自动保存本次录制
        if (recState.isRecording) {
          finishAndSaveRecording();
        }
      });
    }
    recorder.start(250);
    recState.screenCapture = {
      stream,
      recorder,
      chunks,
      startedAt: Date.now(),
      mimeType,
    };
    return { started: true };
  } catch (err) {
    return { started: false, reason: err?.message || "未授权录屏" };
  }
}

async function stopRealScreenVideo(discard = false) {
  const sc = recState.screenCapture;
  if (!sc.recorder && !sc.stream) {
    return { blob: null, mimeType: "", durationSec: 0 };
  }
  const durationSec = sc.startedAt ? Number(((Date.now() - sc.startedAt) / 1000).toFixed(1)) : 0;
  const mimeType = sc.mimeType || "video/webm";
  const chunks = sc.chunks || [];

  let blob = null;
  if (sc.recorder && sc.recorder.state !== "inactive") {
    await new Promise((resolve) => {
      sc.recorder.onstop = () => resolve();
      try {
        sc.recorder.stop();
      } catch {
        resolve();
      }
    });
  }
  if (sc.stream) {
    sc.stream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {}
    });
  }
  if (!discard && chunks.length > 0) {
    blob = new Blob(chunks, { type: mimeType });
  }
  recState.screenCapture = { stream: null, recorder: null, chunks: [], startedAt: 0, mimeType: "" };
  return { blob, mimeType, durationSec };
}

async function persistActiveRecording() {
  if (!recState.steps.length && !(recState.videoBlob instanceof Blob && recState.videoBlob.size > 0)) {
    return null;
  }
  try {
    const saved = await saveRecordingItem({
      id: recState.activeRecId || undefined,
      title: recState.title,
      intro: recState.intro,
      steps: recState.steps,
      videoBlob: recState.videoBlob,
      videoMimeType: recState.videoMimeType,
      videoDurationSec: recState.videoDurationSec,
      introAudioBlob: recState.introAudioBlob,
      voiceId: recState.voiceId,
      voiceSpeed: recState.voiceSpeed,
    });
    recState.activeRecId = saved.id;
    await refreshSavedList();
    return saved;
  } catch {
    return null;
  }
}

async function refreshSavedList() {
  recState.savedList = await listSavedRecordings();
  renderSavedRecordingsList();
}

function loadRecordingIntoEditor(rec) {
  if (!rec) return;
  recState.activeRecId = rec.id;
  recState.title = rec.title || "网页操作教程";
  recState.intro = rec.intro || "按以下步骤依次操作即可完成。";
  recState.steps = Array.isArray(rec.steps) ? rec.steps.map((s) => ({ ...s })) : [];
  recState.videoBlob = rec.videoBlob instanceof Blob ? rec.videoBlob : null;
  recState.videoMimeType = rec.videoMimeType || "";
  recState.videoDurationSec = Number(rec.videoDurationSec) || 0;
  recState.introAudioBlob = rec.introAudioBlob instanceof Blob ? rec.introAudioBlob : null;
  recState.introAudioKey = "";
  recState.voiceId = String(rec.voiceId || "");
  recState.voiceSpeed = Number(rec.voiceSpeed) || 1.0;
  if ($("recTitleInput")) $("recTitleInput").value = recState.title;
  if ($("recIntroInput")) $("recIntroInput").value = recState.intro;
  if ($("recVoiceSelect")) $("recVoiceSelect").value = recState.voiceId;
  if ($("recVoiceSpeed")) $("recVoiceSpeed").value = String(recState.voiceSpeed);
  if (recState.videoBlob) {
    showVideoPreview(recState.videoBlob);
  } else {
    clearVideoPreview();
  }
  renderStepsList();
  renderSavedRecordingsList();
  updateVoiceStatsBadge();
}

export function initStepRecorderTool({ getLlmConfig, switchTab }) {
  switchTabFn = typeof switchTab === "function" ? switchTab : null;

  onRecorderStep(async (rawStep) => {
    if (!recState.isRecording) return;
    // 严格过滤插件自身页面与扩展内部操作，绝不写入轨迹或字幕
    const stepUrl = String(rawStep?.pageUrl || "");
    if (/^(chrome-extension|edge|chrome):/i.test(stepUrl) || stepUrl.includes("ailearning.top/plugin")) {
      return;
    }
    const mySeq = recState.sessionSeq;
    const stepNum = recState.steps.length + 1;
    const videoTimeSec = recState.screenCapture.startedAt
      ? Math.max(0, Number(((Date.now() - recState.screenCapture.startedAt) / 1000).toFixed(1)))
      : null;

    const entry = {
      id: `st_${Date.now()}_${stepNum}`,
      action: rawStep.action || "click",
      label: rawStep.label || "点击页面元素",
      caption: rawStep.label || "点击页面元素",
      selector: rawStep.selector || "",
      tag: rawStep.tag || "",
      text: rawStep.text || "",
      value: rawStep.value ?? "",
      key: rawStep.key || "",
      isPassword: Boolean(rawStep.isPassword),
      scrollX: typeof rawStep.scrollX === "number" ? rawStep.scrollX : 0,
      scrollY: typeof rawStep.scrollY === "number" ? rawStep.scrollY : 0,
      videoTimeSec,
      note: "",
      narration: "",
      xPct: rawStep.xPct ?? 50,
      yPct: rawStep.yPct ?? 50,
      pageTitle: rawStep.pageTitle || "",
      pageUrl: rawStep.pageUrl || "",
      screenshot: rawStep.screenshot || "",
      annotatedScreenshot: rawStep.screenshot || "",
    };
    recState.steps.push(entry);
    if (stepNum === 1 && rawStep.pageTitle) {
      recState.title = `${rawStep.pageTitle.slice(0, 20)}操作指南`;
      if ($("recTitleInput")) $("recTitleInput").value = recState.title;
    }
    renderStepsList();

    const annotatedScreenshot = await annotateStepScreenshot(
      entry.screenshot,
      entry.xPct,
      entry.yPct,
      stepNum
    );
    if (recState.sessionSeq !== mySeq) return;
    entry.annotatedScreenshot = annotatedScreenshot;
    renderStepsList();
  });

  $("recToggleBtn")?.addEventListener("click", () => toggleRecording());
  $("recCancelBtn")?.addEventListener("click", () => cancelRecording());
  $("recStopWebReplayBtn")?.addEventListener("click", () => stopWebpageReplay());
  $("recClearAllSavedBtn")?.addEventListener("click", async () => {
    await clearAllRecordings();
    recState.activeRecId = null;
    recState.steps = [];
    recState.videoBlob = null;
    recState.videoDurationSec = 0;
    clearVideoPreview();
    renderStepsList();
    await refreshSavedList();
    const tip = $("recStatusTip");
    if (tip) tip.innerHTML = `<span style="color:#64748b;">✅ 已清空全部历史录制记录。</span>`;
  });
  $("recClearBtn")?.addEventListener("click", () => {
    recState.activeRecId = null;
    recState.steps = [];
    recState.videoBlob = null;
    recState.videoDurationSec = 0;
    recState.introAudioBlob = null;
    recState.introAudioKey = "";
    recState.title = "网页操作教程";
    recState.intro = "按以下步骤依次操作即可完成。";
    if ($("recTitleInput")) $("recTitleInput").value = recState.title;
    if ($("recIntroInput")) $("recIntroInput").value = recState.intro;
    clearVideoPreview();
    renderStepsList();
    renderSavedRecordingsList();
    updateVoiceStatsBadge();
    $("recStatusTip").textContent = "已新建空白画布（历史保存的录制仍在下方列表中）。";
  });
  $("recAiPolishBtn")?.addEventListener("click", () => runAiPolish(getLlmConfig, $("recStatusTip")));
  $("recLearnSkillBtn")?.addEventListener("click", () => learnSkillFromCurrentRecording());
  $("recSkillCloseBtn")?.addEventListener("click", () => closeSkillModal());
  $("recSkillCancelBtn")?.addEventListener("click", () => closeSkillModal());
  $("recSkillSaveBtn")?.addEventListener("click", () => saveSkillFromModal());
  $("recSkillModal")?.addEventListener("click", (e) => {
    if (e.target === $("recSkillModal")) closeSkillModal();
  });
  $("recContinueReplayBtn")?.addEventListener("click", () => resolveSkillPause());
  $("recGenScriptBtn")?.addEventListener("click", () => runAiPolish(getLlmConfig, $("recExportTip")));
  $("recGenAllVoiceBtn")?.addEventListener("click", () => generateAllVoiceovers());
  $("recVoiceSelect")?.addEventListener("change", (e) => {
    recState.voiceId = e.target.value;
    if (recState.activeRecId) persistActiveRecording();
  });
  $("recVoiceSpeed")?.addEventListener("change", (e) => {
    recState.voiceSpeed = Number(e.target.value) || 1.0;
    if (recState.activeRecId) persistActiveRecording();
  });
  $("recExportHtmlBtn")?.addEventListener("click", () => exportHtmlTutorial());
  $("recRenderVoiceVideoBtn")?.addEventListener("click", () => renderVoiceTutorialVideo());
  $("recRenderVideoBtn")?.addEventListener("click", () => exportOrRenderVideo());
  $("recExportSrtBtn")?.addEventListener("click", () => exportSrtSubtitles());

  $("recVoiceSelect")?.addEventListener("pointerdown", () => ensureVoicesLoaded());
  $("recVoiceSelect")?.addEventListener("focus", () => ensureVoicesLoaded());
  updateVoiceStatsBadge();

  $("recTitleInput")?.addEventListener("input", (e) => {
    recState.title = e.target.value;
    if (recState.activeRecId) persistActiveRecording();
  });
  $("recIntroInput")?.addEventListener("input", (e) => {
    recState.intro = e.target.value;
    if (recState.activeRecId) persistActiveRecording();
  });

  $("recReplayCloseBtn")?.addEventListener("click", () => closeReplayModal());
  $("recReplayPrevBtn")?.addEventListener("click", () => stepReplay(-1));
  $("recReplayNextBtn")?.addEventListener("click", () => stepReplay(1));
  $("recReplayPlayBtn")?.addEventListener("click", () => toggleReplayAutoPlay());
  $("recReplayModal")?.addEventListener("click", (e) => {
    if (e.target === $("recReplayModal")) closeReplayModal();
  });

  refreshSavedList();
  refreshSkillsList();
}

function setRecordingButtonsUI(recording) {
  const btn = $("recToggleBtn");
  const cancelBtn = $("recCancelBtn");
  const polishBtn = $("recAiPolishBtn");
  const learnBtn = $("recLearnSkillBtn");
  const clearBtn = $("recClearBtn");
  const chk = $("recWithVideoChk");
  if (recording) {
    if (btn) {
      btn.textContent = "⏹️ 结束并保存";
      btn.classList.remove("btn-primary");
      btn.style.background = "#dc2626";
      btn.style.color = "#fff";
    }
    cancelBtn?.classList.remove("hidden");
    polishBtn?.classList.add("hidden");
    learnBtn?.classList.add("hidden");
    clearBtn?.classList.add("hidden");
    if (chk) chk.disabled = true;
  } else {
    if (btn) {
      btn.textContent = "🔴 开始录制";
      btn.classList.add("btn-primary");
      btn.style.background = "";
      btn.style.color = "";
    }
    cancelBtn?.classList.add("hidden");
    polishBtn?.classList.remove("hidden");
    learnBtn?.classList.remove("hidden");
    clearBtn?.classList.remove("hidden");
    if (chk) chk.disabled = false;
  }
}

async function cancelRecording() {
  if (!recState.isRecording) return;
  recState.isRecording = false;
  recState.sessionSeq += 1;
  try {
    await bridgeStopStepRecorder();
  } catch {}
  await stopRealScreenVideo(true);
  recState.activeRecId = null;
  recState.steps = [];
  recState.videoBlob = null;
  recState.videoDurationSec = 0;
  recState.title = "网页操作教程";
  recState.intro = "按以下步骤依次操作即可完成。";
  if ($("recTitleInput")) $("recTitleInput").value = recState.title;
  if ($("recIntroInput")) $("recIntroInput").value = recState.intro;
  clearVideoPreview();
  setRecordingButtonsUI(false);
  renderStepsList();
  renderSavedRecordingsList();
  const tip = $("recStatusTip");
  if (tip) tip.innerHTML = `<span style="color:#64748b;">已取消本次录制，未保存到历史列表。</span>`;
  trackEvent("rec_cancel", "step_recorder");
}

async function finishAndSaveRecording() {
  if (!recState.isRecording) return;
  recState.isRecording = false;
  setRecordingButtonsUI(false);
  const tip = $("recStatusTip");

  try {
    await bridgeStopStepRecorder();
  } catch {}
  const videoRes = await stopRealScreenVideo(false);
  recState.videoBlob = videoRes.blob;
  recState.videoMimeType = videoRes.mimeType;
  recState.videoDurationSec = videoRes.durationSec;

  if (recState.videoBlob) {
    showVideoPreview(recState.videoBlob);
  }

  if (recState.steps.length > 0 || recState.videoBlob) {
    await persistActiveRecording();
    const vTxt = recState.videoBlob
      ? ` + 真实操作视频（${fmtDuration(recState.videoDurationSec)}）`
      : "";
    tip.innerHTML = `<span style="color:#059669;">✅ 已保存：<strong>${recState.steps.length}</strong> 个操作步骤${vTxt}。可在下方列表回放或导出成片。</span>`;
  } else {
    tip.innerHTML = `<span style="color:#64748b;">已停止录制（未捕获到操作步骤或视频）。</span>`;
  }
  trackEvent("rec_stop", String(recState.steps.length));
}

async function toggleRecording() {
  const tip = $("recStatusTip");
  if (!recState.isRecording) {
    try {
      const wantVideo = Boolean($("recWithVideoChk")?.checked);
      let videoNotice = "";
      let videoStarted = false;

      if (wantVideo) {
        if (tip) tip.innerHTML = `<span style="color:#2563eb;">🎥 请在弹窗中选择「标签页」里的目标网页（仅录网页本身，不含白泽侧边栏）...</span>`;
        const vRes = await startRealScreenVideo();
        videoStarted = vRes.started;
        if (!vRes.started) {
          videoNotice = `（未开启真视频：${escHtml(vRes.reason)}，已切换为纯步骤轨迹录制）`;
        }
      }

      const res = await bridgeStartStepRecorder();
      recState.sessionSeq += 1;
      recState.isRecording = true;
      recState.activeRecId = null;
      recState.steps = [];
      recState.videoBlob = null;
      recState.videoDurationSec = 0;
      clearVideoPreview();
      recState.title = res?.title ? `${res.title.slice(0, 20)}操作指南` : "网页操作教程";
      recState.intro = "按以下步骤依次操作即可完成。";
      if ($("recTitleInput")) $("recTitleInput").value = recState.title;
      if ($("recIntroInput")) $("recIntroInput").value = recState.intro;
      renderStepsList();
      renderSavedRecordingsList();
      setRecordingButtonsUI(true);

      tip.innerHTML = `<span style="color:#dc2626;font-weight:700;">🔴 正在录制「${escHtml(
        (res?.title || "当前网页").slice(0, 22)
      )}」${videoStarted ? "（🎥 真视频+步骤双轨）" : ""}</span>${videoNotice}`;
      trackEvent("rec_start", videoStarted ? "dual_track" : "steps_only");
    } catch (err) {
      await stopRealScreenVideo(true);
      tip.innerHTML = `<span style="color:#dc2626;">⚠️ ${escHtml(err.message)}</span>`;
    }
  } else {
    await finishAndSaveRecording();
  }
}

async function renumberAnnotatedSteps() {
  for (let i = 0; i < recState.steps.length; i++) {
    const s = recState.steps[i];
    if (s.screenshot) {
      s.annotatedScreenshot = await annotateStepScreenshot(s.screenshot, s.xPct, s.yPct, i + 1);
    }
  }
}

function renderSavedRecordingsList() {
  const wrap = $("recSavedList");
  const countEl = $("recSavedCount");
  if (!wrap) return;

  const list = recState.savedList || [];
  if (countEl) countEl.textContent = `${list.length} 条`;
  $("recClearAllSavedBtn")?.classList.toggle("hidden", list.length === 0);

  if (list.length === 0) {
    wrap.innerHTML = `<div class="empty-hint" style="padding:12px;">暂无已保存的录制，完成一次录制后会自动保存在这里。</div>`;
    return;
  }

  wrap.innerHTML = list
    .map((rec) => {
      const isCurrent = rec.id === recState.activeRecId;
      const videoTag = rec.hasVideo
        ? `<span style="color:#059669;font-weight:600;"> · 🎥 含真视频</span>`
        : "";
      return `
      <div style="border:1px solid ${isCurrent ? "#3b82f6" : "#e2e8f0"};background:${
        isCurrent ? "#f8fbff" : "#fff"
      };border-radius:10px;padding:9px;display:flex;flex-direction:column;gap:8px;">
        <div class="rec-saved-head" data-id="${escHtml(rec.id)}" style="display:flex;gap:8px;align-items:center;cursor:pointer;">
          ${
            rec.coverThumb
              ? `<img src="${rec.coverThumb}" alt="" style="width:52px;height:36px;object-fit:cover;border-radius:6px;border:1px solid #e2e8f0;flex:none;" />`
              : `<div style="width:52px;height:36px;border-radius:6px;background:#f1f5f9;display:flex;align-items:center;justify-content:center;font-size:14px;flex:none;">🎬</div>`
          }
          <div style="min-width:0;flex:1;">
            <div style="font-size:12.5px;font-weight:700;color:#0f172a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escHtml(rec.title)}">${escHtml(rec.title)}</div>
            <div style="font-size:11px;color:#64748b;margin-top:2px;">${rec.stepCount || rec.steps?.length || 0} 步 · ${fmtTime(rec.updatedAt || rec.createdAt)}${videoTag}${
              isCurrent ? ' · <span style="color:#2563eb;font-weight:600;">当前编辑中</span>' : ""
            }</div>
          </div>
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn btn-secondary btn-sm rec-item-replay" data-id="${escHtml(rec.id)}" style="flex:1;">▶ 回放</button>
          <button type="button" class="btn btn-primary btn-sm rec-item-export" data-id="${escHtml(rec.id)}" style="flex:1;">🎞️ 导出成片</button>
          <button type="button" class="btn btn-ghost btn-sm rec-item-delete" data-id="${escHtml(rec.id)}" style="color:#dc2626;padding:4px 8px;">删除</button>
        </div>
      </div>`;
    })
    .join("");

  wrap.querySelectorAll(".rec-saved-head").forEach((el) => {
    el.addEventListener("click", () => {
      const rec = list.find((x) => x.id === el.dataset.id);
      if (rec) loadRecordingIntoEditor(rec);
    });
  });

  wrap.querySelectorAll(".rec-item-replay").forEach((btn) => {
    btn.addEventListener("click", () => {
      const rec = list.find((x) => x.id === btn.dataset.id);
      if (rec) runWebpageReplay(rec);
    });
  });

  wrap.querySelectorAll(".rec-item-export").forEach((btn) => {
    btn.addEventListener("click", () => {
      const rec = list.find((x) => x.id === btn.dataset.id);
      if (!rec) return;
      loadRecordingIntoEditor(rec);
      if (switchTabFn) switchTabFn("rec_export");
    });
  });

  wrap.querySelectorAll(".rec-item-delete").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      await deleteRecordingItem(id);
      if (recState.activeRecId === id) {
        recState.activeRecId = null;
        recState.steps = [];
        recState.videoBlob = null;
        recState.videoDurationSec = 0;
        clearVideoPreview();
        renderStepsList();
      }
      await refreshSavedList();
    });
  });
}

function stopWebpageReplay() {
  recState.webReplay.aborted = true;
  resolveSkillPause();
  bridgeReplayStep({ op: "cleanup" }).catch(() => {});
}

function resolveSkillPause() {
  $("recContinueReplayBtn")?.classList.add("hidden");
  if (typeof recState.webReplay.pauseResolver === "function") {
    const fn = recState.webReplay.pauseResolver;
    recState.webReplay.pauseResolver = null;
    fn();
  }
}

function waitForUserContinue(statusMessage) {
  const statusTxt = $("recWebReplayText");
  const contBtn = $("recContinueReplayBtn");
  if (statusTxt) statusTxt.textContent = statusMessage;
  if (contBtn) contBtn.classList.remove("hidden");
  return new Promise((resolve) => {
    recState.webReplay.pauseResolver = resolve;
  });
}

async function refreshSkillsList() {
  recState.skillsList = await listSavedSkills();
  renderSkillsList();
}

function renderSkillsList() {
  const wrap = $("recSkillsList");
  const countEl = $("recSkillCount");
  if (!wrap) return;
  const list = recState.skillsList || [];
  if (countEl) countEl.textContent = `${list.length} 个`;
  if (!list.length) {
    wrap.innerHTML = `<div class="empty-hint" style="padding:12px;">录完操作后点「🧠 学成Skill」，AI 会把动作提炼成带变量与安全停点的语义流程，确认后即可反复一键执行。</div>`;
    return;
  }
  wrap.innerHTML = list
    .map((sk) => {
      const inputTags = (sk.inputs || [])
        .map((inp) => `<span class="badge" style="background:#eff6ff;color:#2563eb;font-size:10px;">${inp.source === "clipboard" ? "📋" : "✏️"} ${escHtml(inp.label || inp.key)}</span>`)
        .join(" ");
      return `
      <div style="border:1px solid #ddd6fe;background:#faf5ff;border-radius:10px;padding:9px;display:flex;flex-direction:column;gap:6px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
          <div style="font-size:12.5px;font-weight:700;color:#1e1b4b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">⚡ ${escHtml(sk.name)}</div>
          <span style="font-size:10.5px;color:#6d28d9;flex:none;">${sk.steps?.length || 0} 步</span>
        </div>
        ${sk.description ? `<div style="font-size:11px;color:#64748b;line-height:1.4;">${escHtml(sk.description)}</div>` : ""}
        ${inputTags ? `<div style="display:flex;flex-wrap:wrap;gap:4px;">${inputTags}</div>` : ""}
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn btn-primary btn-sm rec-skill-run" data-id="${escHtml(sk.id)}" style="flex:1;">▶ 运行 Skill</button>
          <button type="button" class="btn btn-secondary btn-sm rec-skill-edit" data-id="${escHtml(sk.id)}">✏️ 查看/改</button>
          <button type="button" class="btn btn-ghost btn-sm rec-skill-del" data-id="${escHtml(sk.id)}" style="color:#dc2626;padding:4px 8px;">删除</button>
        </div>
      </div>`;
    })
    .join("");

  wrap.querySelectorAll(".rec-skill-run").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sk = list.find((x) => x.id === btn.dataset.id);
      if (sk) runAiSkill(sk);
    });
  });
  wrap.querySelectorAll(".rec-skill-edit").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sk = list.find((x) => x.id === btn.dataset.id);
      if (sk) openSkillModal(sk);
    });
  });
  wrap.querySelectorAll(".rec-skill-del").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await deleteSkillItem(btn.dataset.id);
      await refreshSkillsList();
    });
  });
}

async function learnSkillFromCurrentRecording() {
  const tip = $("recStatusTip");
  const btn = $("recLearnSkillBtn");
  if (!recState.steps.length) {
    if (tip) tip.innerHTML = `<span style="color:#b45309;">请先录制或打开至少 1 个包含操作步骤的记录。</span>`;
    return;
  }
  if (btn) {
    btn.disabled = true;
    btn.textContent = "学习中...";
  }
  if (tip) tip.textContent = "🧠 AI 正在分析你的操作轨迹、去噪并提炼可复用的 Skill...";
  trackEvent("rec_learn_skill", String(recState.steps.length));
  try {
    const skillDraft = await generateSkillFromRecording({
      title: recState.title,
      steps: recState.steps,
    });
    openSkillModal(skillDraft);
    if (tip) tip.innerHTML = `<span style="color:#7c3aed;">✅ AI 已生成 Skill 草案，请确认变量与步骤后保存。</span>`;
  } catch (err) {
    if (tip) tip.innerHTML = `<span style="color:#dc2626;">⚠️ 生成 Skill 失败：${escHtml(err.message)}</span>`;
  } finally {
    if (btn) {
      btn.disabled = recState.steps.length === 0;
      btn.textContent = "🧠 学成Skill";
    }
  }
}

function openSkillModal(skill) {
  recState.editingSkill = {
    id: skill.id || "",
    name: skill.name || "网页自动化 Skill",
    description: skill.description || "",
    inputs: Array.isArray(skill.inputs) ? skill.inputs.map((x) => ({ ...x })) : [],
    steps: Array.isArray(skill.steps) ? skill.steps.map((s) => ({ ...s, hint: { ...(s.hint || {}) } })) : [],
    createdAt: skill.createdAt || null,
  };
  if ($("recSkillNameInput")) $("recSkillNameInput").value = recState.editingSkill.name;
  if ($("recSkillDescInput")) $("recSkillDescInput").value = recState.editingSkill.description;
  renderSkillModalDraft();
  $("recSkillModal")?.classList.remove("hidden");
}

function closeSkillModal() {
  recState.editingSkill = null;
  $("recSkillModal")?.classList.add("hidden");
}

function renderSkillModalDraft() {
  const sk = recState.editingSkill;
  if (!sk) return;
  const inputsWrap = $("recSkillInputsWrap");
  if (inputsWrap) {
    if (!sk.inputs.length) {
      inputsWrap.innerHTML = "";
    } else {
      inputsWrap.innerHTML =
        `<div style="font-size:12px;font-weight:700;color:#1e293b;margin-bottom:5px;">动态变量</div>` +
        sk.inputs
          .map(
            (inp, i) => `
          <div style="display:flex;gap:6px;align-items:center;margin-bottom:5px;">
            <span class="badge" style="background:#eff6ff;color:#2563eb;flex:none;">{{${escHtml(inp.key)}}}</span>
            <input type="text" class="sk-inp-label" data-idx="${i}" value="${escHtml(inp.label || inp.key)}" style="flex:1;min-width:0;padding:4px 7px;border:1px solid #cbd5e1;border-radius:7px;font-size:11.5px;" />
            <select class="sk-inp-source feishu-select" data-idx="${i}" style="width:98px;flex:none;font-size:11.5px;">
              <option value="clipboard" ${inp.source === "clipboard" ? "selected" : ""}>📋 剪贴板</option>
              <option value="prompt" ${inp.source === "prompt" ? "selected" : ""}>✏️ 运行时填</option>
            </select>
          </div>`
          )
          .join("");
      inputsWrap.querySelectorAll(".sk-inp-label").forEach((el) => {
        el.addEventListener("input", () => {
          sk.inputs[Number(el.dataset.idx)].label = el.value;
        });
      });
      inputsWrap.querySelectorAll(".sk-inp-source").forEach((el) => {
        el.addEventListener("change", () => {
          sk.inputs[Number(el.dataset.idx)].source = el.value;
        });
      });
    }
  }

  const stepsWrap = $("recSkillStepsWrap");
  if (!stepsWrap) return;
  stepsWrap.innerHTML = sk.steps
    .map(
      (st, i) => `
      <div style="border:1px solid #e2e8f0;background:#fff;border-radius:9px;padding:8px;display:flex;flex-direction:column;gap:5px;">
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="rec-num-badge" style="width:20px;height:20px;font-size:11px;">${i + 1}</span>
          <span style="font-size:10.5px;color:#475569;background:#f1f5f9;padding:1px 6px;border-radius:6px;flex:none;">${escHtml(st.op)}</span>
          <input type="text" class="sk-step-goal" data-idx="${i}" value="${escHtml(st.goal || "")}" style="flex:1;min-width:0;padding:3px 6px;border:1px solid #cbd5e1;border-radius:6px;font-size:11.5px;" />
          <button type="button" class="icon-close sk-step-del" data-idx="${i}" title="移除此步">✕</button>
        </div>
        <div style="display:flex;align-items:center;gap:10px;font-size:11px;color:#64748b;padding-left:26px;flex-wrap:wrap;">
          ${
            st.op === "click"
              ? `<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;">
                  <input type="checkbox" class="sk-step-first" data-idx="${i}" ${st.listMode === "first" ? "checked" : ""} />
                  <span>动态列表第1项</span>
                </label>`
              : ""
          }
          <label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;">
            <input type="checkbox" class="sk-step-pause" data-idx="${i}" ${st.pauseAfter ? "checked" : ""} />
            <span>执行后暂停确认</span>
          </label>
          ${st.inputKey ? `<span style="color:#2563eb;">绑定 {{${escHtml(st.inputKey)}}}</span>` : ""}
        </div>
      </div>`
    )
    .join("");

  stepsWrap.querySelectorAll(".sk-step-goal").forEach((el) => {
    el.addEventListener("input", () => {
      sk.steps[Number(el.dataset.idx)].goal = el.value;
    });
  });
  stepsWrap.querySelectorAll(".sk-step-first").forEach((el) => {
    el.addEventListener("change", () => {
      sk.steps[Number(el.dataset.idx)].listMode = el.checked ? "first" : "exact";
    });
  });
  stepsWrap.querySelectorAll(".sk-step-pause").forEach((el) => {
    el.addEventListener("change", () => {
      sk.steps[Number(el.dataset.idx)].pauseAfter = el.checked;
    });
  });
  stepsWrap.querySelectorAll(".sk-step-del").forEach((el) => {
    el.addEventListener("click", () => {
      sk.steps.splice(Number(el.dataset.idx), 1);
      renderSkillModalDraft();
    });
  });
}

async function saveSkillFromModal() {
  const sk = recState.editingSkill;
  if (!sk || !sk.steps.length) return;
  sk.name = ($("recSkillNameInput")?.value || sk.name || "网页自动化 Skill").trim();
  sk.description = ($("recSkillDescInput")?.value || sk.description || "").trim();
  await saveSkillItem(sk);
  closeSkillModal();
  await refreshSkillsList();
  const tip = $("recStatusTip");
  if (tip) tip.innerHTML = `<span style="color:#059669;">✅ Skill「${escHtml(sk.name)}」已保存！以后点击「▶ 运行 Skill」即可自动执行。</span>`;
}

async function runAiSkill(skill) {
  if (!skill?.steps?.length) return;
  if (recState.isRecording) {
    $("recStatusTip").innerHTML = `<span style="color:#d97706;">请先结束当前录制，再运行 Skill。</span>`;
    return;
  }
  if (recState.webReplay.running) {
    stopWebpageReplay();
    return;
  }

  // 解析运行时变量（支持剪贴板读取或弹窗输入）
  const vars = {};
  for (const inp of skill.inputs || []) {
    if (inp.source === "clipboard") {
      try {
        vars[inp.key] = await navigator.clipboard.readText();
      } catch {
        vars[inp.key] = window.prompt(`无法自动读取剪贴板，请输入「${inp.label || inp.key}」：`, "") ?? "";
      }
    } else {
      const val = window.prompt(`请输入「${inp.label || inp.key}」：`, "");
      if (val === null) return;
      vars[inp.key] = val;
    }
  }

  recState.webReplay.running = true;
  recState.webReplay.aborted = false;
  const bar = $("recWebReplayBar");
  const statusTxt = $("recWebReplayText");
  const tip = $("recStatusTip");
  bar?.classList.remove("hidden");
  $("recContinueReplayBtn")?.classList.add("hidden");

  let fastCount = 0;
  let aiCount = 0;
  trackEvent("rec_run_skill", String(skill.steps.length));

  try {
    for (let i = 0; i < skill.steps.length; i++) {
      if (recState.webReplay.aborted) break;
      const st = skill.steps[i];
      const prefix = `⚡ ${i + 1}/${skill.steps.length}`;
      if (statusTxt) statusTxt.textContent = `${prefix}：${(st.goal || "").slice(0, 22)}`;

      if (st.op === "navigate" && st.url) {
        await bridgeReplayStep({ op: "navigate", url: st.url });
        fastCount++;
        continue;
      }

      const resolvedVal = st.inputKey ? String(vars[st.inputKey] ?? "") : String(st.value ?? "");
      const execStep = {
        action: st.op,
        caption: st.goal,
        label: st.goal,
        value: resolvedVal,
        listMode: st.listMode || "exact",
        ...(st.hint || {}),
      };

      // 1. 先走快路径（0.2s/步、零模型开销）
      let stepRes = await bridgeReplayStep({
        op: "exec",
        step: execStep,
        stepIndex: i + 1,
        totalSteps: skill.steps.length,
      });

      if (stepRes?.ok) {
        fastCount++;
      } else if (!recState.webReplay.aborted) {
        // 2. 快路径未命中：自动切换 AI 语义定位自愈
        if (statusTxt) statusTxt.textContent = `🧠 AI 定位第 ${i + 1} 步：${(st.goal || "").slice(0, 18)}`;
        const snap = await bridgeReplayStep({ op: "snapshot_interactive" });
        const aiPick = await chooseTargetElementWithAi({
          goal: st.goal,
          pageUrl: snap?.url || "",
          pageTitle: snap?.title || "",
          elements: snap?.items || [],
        });
        if (aiPick?.idx && !aiPick.pause) {
          stepRes = await bridgeReplayStep({
            op: "click_ai_idx",
            idx: aiPick.idx,
            label: st.goal,
          });
          if (stepRes?.ok) aiCount++;
        } else {
          await waitForUserContinue(`⏸️ ${aiPick?.reason || "未找到目标，请手动操作后点继续"}`);
        }
      }

      if (st.pauseAfter && !recState.webReplay.aborted) {
        await waitForUserContinue(`⏸️ 已停在「${(st.goal || "").slice(0, 16)}」，确认无误后点继续`);
      }

      if (i < skill.steps.length - 1 && !recState.webReplay.aborted) {
        await new Promise((r) => setTimeout(r, 700));
      }
    }

    await bridgeReplayStep({ op: "cleanup" }).catch(() => {});
    if (tip) {
      tip.innerHTML = recState.webReplay.aborted
        ? `<span style="color:#64748b;">⏹️ 已停止 Skill「${escHtml(skill.name)}」。</span>`
        : `<span style="color:#059669;">✅ Skill「${escHtml(skill.name)}」执行完成（快路径 ${fastCount} 步，AI 自愈 ${aiCount} 步）！</span>`;
    }
  } catch (err) {
    if (tip) tip.innerHTML = `<span style="color:#dc2626;">⚠️ Skill 执行异常：${escHtml(err.message)}</span>`;
  } finally {
    recState.webReplay.running = false;
    recState.webReplay.aborted = false;
    $("recContinueReplayBtn")?.classList.add("hidden");
    bar?.classList.add("hidden");
  }
}

async function runWebpageReplay(rec) {
  if (!rec?.steps?.length) return;
  if (recState.isRecording) {
    $("recStatusTip").innerHTML = `<span style="color:#d97706;">请先结束当前录制，再回放网页操作。</span>`;
    return;
  }
  if (recState.webReplay.running) {
    stopWebpageReplay();
    return;
  }

  loadRecordingIntoEditor(rec);
  recState.webReplay.running = true;
  recState.webReplay.aborted = false;

  const bar = $("recWebReplayBar");
  const statusTxt = $("recWebReplayText");
  const tip = $("recStatusTip");
  if (bar) bar.classList.remove("hidden");

  let okCount = 0;
  let skippedCount = 0;
  trackEvent("rec_web_replay", String(rec.steps.length));

  try {
    const firstUrl = rec.steps[0]?.pageUrl || "";
    if (firstUrl && /^https?:\/\//i.test(firstUrl)) {
      if (statusTxt) statusTxt.textContent = `正在打开起始页面...`;
      await bridgeReplayStep({ op: "navigate", url: firstUrl });
    }

    for (let i = 0; i < rec.steps.length; i++) {
      if (recState.webReplay.aborted) break;
      const st = rec.steps[i];
      if (statusTxt) {
        statusTxt.textContent = `▶ 第 ${i + 1}/${rec.steps.length} 步：${(st.caption || st.label || "").slice(0, 24)}`;
      }
      const res = await bridgeReplayStep({
        op: "exec",
        step: st,
        stepIndex: i + 1,
        totalSteps: rec.steps.length,
      });
      if (res?.ok) {
        okCount++;
      } else {
        skippedCount++;
      }
      if (i < rec.steps.length - 1 && !recState.webReplay.aborted) {
        await new Promise((r) => setTimeout(r, 850));
      }
    }

    await bridgeReplayStep({ op: "cleanup" }).catch(() => {});
    if (recState.webReplay.aborted) {
      if (tip) tip.innerHTML = `<span style="color:#64748b;">⏹️ 已手动停止网页回放（已执行 ${okCount}/${rec.steps.length} 步）。</span>`;
    } else if (skippedCount > 0) {
      if (tip) tip.innerHTML = `<span style="color:#d97706;">✅ 网页回放结束：成功 ${okCount} 步，${skippedCount} 步未在当前页面找到对应元素。</span>`;
    } else {
      if (tip) tip.innerHTML = `<span style="color:#059669;">✅ 网页操作回放完成（全部 ${okCount} 步执行成功）！</span>`;
    }
  } catch (err) {
    const msg = String(err?.message || "");
    if (/不支持指令|REPLAY_STEP/i.test(msg)) {
      if (tip) {
        tip.innerHTML = `<span style="color:#d97706;">⚠️ 真实网页回放需升级到插件壳 v1.4.5，已为你打开截图预览。</span>`;
      }
      openReplayModal(rec);
    } else if (tip) {
      tip.innerHTML = `<span style="color:#dc2626;">⚠️ 回放中断：${escHtml(msg || "未知错误")}</span>`;
    }
  } finally {
    recState.webReplay.running = false;
    recState.webReplay.aborted = false;
    if (bar) bar.classList.add("hidden");
  }
}

function openReplayModal(rec) {
  if (!rec?.steps?.length) return;
  stopReplayTimer();
  recState.replay.rec = rec;
  recState.replay.idx = 0;
  recState.replay.playing = true;
  $("recReplayTitle").textContent = `▶ ${rec.title}`;
  $("recReplayModal").classList.remove("hidden");
  renderReplayFrame();
  startReplayTimer();
}

function closeReplayModal() {
  stopReplayTimer();
  recState.replay.playing = false;
  recState.replay.rec = null;
  $("recReplayModal")?.classList.add("hidden");
}

function stopReplayTimer() {
  if (recState.replay.timer) {
    clearInterval(recState.replay.timer);
    recState.replay.timer = null;
  }
}

function startReplayTimer() {
  stopReplayTimer();
  const playBtn = $("recReplayPlayBtn");
  if (playBtn) playBtn.textContent = "⏸ 暂停";
  recState.replay.timer = setInterval(() => {
    const rec = recState.replay.rec;
    if (!rec?.steps?.length) return;
    recState.replay.idx = (recState.replay.idx + 1) % rec.steps.length;
    renderReplayFrame();
  }, 2500);
}

function toggleReplayAutoPlay() {
  if (recState.replay.playing) {
    recState.replay.playing = false;
    stopReplayTimer();
    if ($("recReplayPlayBtn")) $("recReplayPlayBtn").textContent = "▶ 自动播放";
  } else {
    recState.replay.playing = true;
    startReplayTimer();
  }
}

function stepReplay(delta) {
  const rec = recState.replay.rec;
  if (!rec?.steps?.length) return;
  recState.replay.idx = (recState.replay.idx + delta + rec.steps.length) % rec.steps.length;
  renderReplayFrame();
  if (recState.replay.playing) startReplayTimer();
}

function renderReplayFrame() {
  const rec = recState.replay.rec;
  if (!rec?.steps?.length) return;
  const idx = recState.replay.idx;
  const step = rec.steps[idx];
  const img = $("recReplayImg");
  const cap = $("recReplayCaption");
  const counter = $("recReplayCounter");
  if (img) img.src = step.annotatedScreenshot || step.screenshot || "";
  if (cap) {
    cap.innerHTML = `<strong>第 ${idx + 1} 步：</strong>${escHtml(step.caption || step.label || "")}${
      step.note ? `<div style="font-size:11.5px;color:#64748b;margin-top:3px;">${escHtml(step.note)}</div>` : ""
    }`;
  }
  if (counter) counter.textContent = `${idx + 1} / ${rec.steps.length}`;
}

async function measureAudioDuration(blob) {
  if (!(blob instanceof Blob) || blob.size <= 0) return 0;
  try {
    const url = URL.createObjectURL(blob);
    const dur = await new Promise((resolve) => {
      const a = new Audio();
      const done = (v) => {
        URL.revokeObjectURL(url);
        resolve(Number.isFinite(v) && v > 0 ? Number(v.toFixed(2)) : 0);
      };
      a.onloadedmetadata = () => done(a.duration);
      a.onerror = () => done(0);
      a.src = url;
    });
    if (dur > 0) return dur;
  } catch {}
  if (typeof AudioContext !== "undefined") {
    try {
      const ctx = new AudioContext();
      const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
      const d = Number(buf.duration.toFixed(2));
      ctx.close().catch(() => {});
      return d;
    } catch {}
  }
  return 0;
}

function getVoiceKeyForText(text) {
  return `${recState.voiceId || "default"}|${recState.voiceSpeed || 1.0}|${String(text || "").trim()}`;
}

function updateVoiceStatsBadge() {
  const badge = $("recVoiceStatsBadge");
  if (!badge) return;
  const total = recState.steps.length;
  const voiced = recState.steps.filter((s) => s.audioBlob instanceof Blob && s.audioBlob.size > 0).length;
  const totalDur = recState.steps.reduce((acc, s) => acc + (Number(s.audioDurationSec) || 0), 0);
  if (total === 0) {
    badge.textContent = "未录制";
    badge.style.background = "#f1f5f9";
    badge.style.color = "#64748b";
  } else if (voiced === 0) {
    badge.textContent = "未配音";
    badge.style.background = "#eff6ff";
    badge.style.color = "#2563eb";
  } else if (voiced < total) {
    badge.textContent = `已配 ${voiced}/${total} 步`;
    badge.style.background = "#fef3c7";
    badge.style.color = "#b45309";
  } else {
    badge.textContent = `✅ 已配音 · ${totalDur.toFixed(1)}s`;
    badge.style.background = "#dcfce7";
    badge.style.color = "#15803d";
  }
}

async function ensureVoicesLoaded() {
  if (recState.voicesLoaded) return;
  const sel = $("recVoiceSelect");
  if (!sel) return;
  recState.voicesLoaded = true;
  try {
    const voices = await fetchVoices("zh-CN");
    if (!voices.length) return;
    sel.innerHTML =
      `<option value="">默认中文音色</option>` +
      voices
        .map((v) => `<option value="${escHtml(v.id)}">${escHtml(v.name)}${v.gender ? `（${escHtml(v.gender)}）` : ""}</option>`)
        .join("");
    if (recState.voiceId) sel.value = recState.voiceId;
  } catch {
    // 音色拉取失败时保留默认选项，不影响 TTS 调用
  }
}

function stopPreviewAudio() {
  if (recState.previewAudio) {
    try {
      recState.previewAudio.pause();
    } catch {}
    recState.previewAudio = null;
  }
}

function playPreviewBlob(blob) {
  stopPreviewAudio();
  if (!(blob instanceof Blob) || blob.size <= 0) return;
  const url = URL.createObjectURL(blob);
  const a = new Audio(url);
  recState.previewAudio = a;
  const cleanup = () => {
    URL.revokeObjectURL(url);
    if (recState.previewAudio === a) recState.previewAudio = null;
  };
  a.onended = cleanup;
  a.onerror = cleanup;
  a.play().catch(cleanup);
}

async function synthesizeSingleStep(idx, tipEl = null, autoPlay = false, force = false) {
  const step = recState.steps[idx];
  if (!step) return false;
  const speakText = String(step.narration || step.caption || step.label || "").trim();
  if (!speakText) return false;
  const key = getVoiceKeyForText(speakText);
  if (!force && step.audioBlob instanceof Blob && step.audioBlob.size > 0 && step.audioKey === key) {
    if (autoPlay) playPreviewBlob(step.audioBlob);
    return true;
  }
  const blob = await synthesizeSpeechBlob({
    text: speakText,
    voice: recState.voiceId,
    lang: "zh-CN",
    speed: recState.voiceSpeed || 1.0,
  });
  step.audioBlob = blob;
  step.audioDurationSec = await measureAudioDuration(blob);
  step.audioKey = key;
  if (autoPlay) playPreviewBlob(blob);
  updateVoiceStatsBadge();
  return true;
}

async function generateAllVoiceovers() {
  const tip = $("recExportTip") || $("recStatusTip");
  const btn = $("recGenAllVoiceBtn");
  if (recState.generatingVoice) return;
  if (!recState.steps.length) {
    if (tip) tip.innerHTML = `<span style="color:#b45309;">请先在「🎬 录制步骤」中选择或录制至少 1 条记录。</span>`;
    return;
  }

  recState.generatingVoice = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "配音中...";
  }
  trackEvent("rec_gen_voice_all", String(recState.steps.length));

  try {
    // 1. 若有片头简介，先生成片头配音
    const introText = String($("recIntroInput")?.value || recState.intro || "").trim();
    if (introText) {
      const introKey = getVoiceKeyForText(introText);
      if (!(recState.introAudioBlob instanceof Blob) || recState.introAudioKey !== introKey) {
        if (tip) tip.textContent = "🎙️ 正在生成片头开场白语音...";
        try {
          recState.introAudioBlob = await synthesizeSpeechBlob({
            text: introText,
            voice: recState.voiceId,
            lang: "zh-CN",
            speed: recState.voiceSpeed || 1.0,
          });
          recState.introAudioKey = introKey;
        } catch {}
      }
    }

    // 2. 分步生成旁白（并发度 2，兼顾速度与接口限流）
    let done = 0;
    const total = recState.steps.length;
    const indices = recState.steps.map((_, i) => i);
    const worker = async () => {
      while (indices.length > 0) {
        const i = indices.shift();
        await synthesizeSingleStep(i, tip, false, false);
        done++;
        if (btn) btn.textContent = `配音中 ${done}/${total}`;
        if (tip) tip.textContent = `🎙️ 正在合成语音（已完成 ${done}/${total} 步）...`;
      }
    };
    await Promise.all([worker(), worker()]);

    renderStepsList();
    updateVoiceStatsBadge();
    await persistActiveRecording();
    const totalDur = recState.steps.reduce((acc, s) => acc + (Number(s.audioDurationSec) || 0), 0);
    if (tip) {
      tip.innerHTML = `<span style="color:#059669;">✅ 全部 ${total} 步配音完成（总时长约 <strong>${totalDur.toFixed(1)}s</strong>）！现在可导出有声 HTML 或合成音画同步 .webm 视频。</span>`;
    }
  } catch (err) {
    if (tip) tip.innerHTML = `<span style="color:#dc2626;">⚠️ 配音失败：${escHtml(err.message)}</span>`;
  } finally {
    recState.generatingVoice = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = "🎙️ 一键配音";
    }
  }
}

function renderStepsList() {
  const wrap = $("recStepsList");
  const polishBtn = $("recAiPolishBtn");
  const learnBtn = $("recLearnSkillBtn");
  const countEl = $("recStepCount");
  if (!wrap) return;

  if (countEl) countEl.textContent = `${recState.steps.length} 步`;
  if (polishBtn) polishBtn.disabled = recState.steps.length === 0;
  if (learnBtn) learnBtn.disabled = recState.steps.length === 0;
  updateVoiceStatsBadge();

  if (recState.steps.length === 0) {
    wrap.innerHTML = `<div class="empty-hint" style="padding:14px;">点击上方「🔴 开始录制」后在网页正常操作，结束后会自动保存到下方列表。</div>`;
    return;
  }

  wrap.innerHTML = recState.steps
    .map((s, idx) => {
      const hasAudio = s.audioBlob instanceof Blob && s.audioBlob.size > 0;
      const durTxt = hasAudio && s.audioDurationSec > 0 ? ` ${Number(s.audioDurationSec).toFixed(1)}s` : "";
      return `
    <div class="rec-step-card" data-idx="${idx}">
      <div class="rec-step-top">
        <span class="rec-num-badge">${idx + 1}</span>
        <input type="text" class="rec-caption-input" data-idx="${idx}" value="${escHtml(s.caption)}" />
        ${
          typeof s.videoTimeSec === "number"
            ? `<span style="font-size:10.5px;color:#2563eb;background:#eff6ff;padding:2px 6px;border-radius:999px;flex:none;">${fmtDuration(s.videoTimeSec)}</span>`
            : ""
        }
        <button type="button" class="icon-close rec-del-btn" data-idx="${idx}" title="删除此步">✕</button>
      </div>
      <div style="display:flex;align-items:center;gap:5px;margin-top:6px;">
        <input type="text" class="rec-narration-input" data-idx="${idx}" value="${escHtml(s.narration || "")}" placeholder="🎙️ 口播旁白（留空默认朗读上方步骤标题）" style="flex:1;min-width:0;font-size:11.5px;padding:4px 7px;border:1px solid #e2e8f0;border-radius:7px;background:#f8fafc;color:#334155;" />
        <button type="button" class="btn btn-secondary btn-sm rec-voice-play-btn" data-idx="${idx}" style="flex:none;padding:3px 7px;font-size:11px;" title="${hasAudio ? "试听本步语音（若改过文案会自动重配）" : "生成并试听本步语音"}">${hasAudio ? `🔊${durTxt}` : "🎙️ 配音"}</button>
        ${
          hasAudio
            ? `<button type="button" class="btn btn-ghost btn-sm rec-voice-regen-btn" data-idx="${idx}" style="flex:none;padding:3px 5px;font-size:11px;" title="强制重新合成本步语音">↻</button>`
            : ""
        }
      </div>
      ${s.note ? `<div class="rec-step-note">${escHtml(s.note)}</div>` : ""}
      ${s.annotatedScreenshot ? `<img class="rec-thumb" src="${s.annotatedScreenshot}" alt="步骤 ${idx + 1}" />` : ""}
    </div>`;
    })
    .join("");

  wrap.querySelectorAll(".rec-caption-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const i = Number(inp.dataset.idx);
      if (recState.steps[i]) {
        recState.steps[i].caption = inp.value;
        if (recState.activeRecId) persistActiveRecording();
      }
    });
  });

  wrap.querySelectorAll(".rec-narration-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const i = Number(inp.dataset.idx);
      if (recState.steps[i]) {
        recState.steps[i].narration = inp.value;
        if (recState.activeRecId) persistActiveRecording();
      }
    });
  });

  wrap.querySelectorAll(".rec-voice-play-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const i = Number(btn.dataset.idx);
      const oldTxt = btn.textContent;
      btn.disabled = true;
      btn.textContent = "⏳";
      try {
        await synthesizeSingleStep(i, $("recStatusTip"), true, false);
        await persistActiveRecording();
        renderStepsList();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = oldTxt;
        if ($("recStatusTip")) {
          $("recStatusTip").innerHTML = `<span style="color:#dc2626;">⚠️ 第 ${i + 1} 步配音失败：${escHtml(err.message)}</span>`;
        }
      }
    });
  });

  wrap.querySelectorAll(".rec-voice-regen-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const i = Number(btn.dataset.idx);
      btn.disabled = true;
      btn.textContent = "⏳";
      try {
        await synthesizeSingleStep(i, $("recStatusTip"), true, true);
        await persistActiveRecording();
        renderStepsList();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = "↻";
        if ($("recStatusTip")) {
          $("recStatusTip").innerHTML = `<span style="color:#dc2626;">⚠️ 第 ${i + 1} 步重配失败：${escHtml(err.message)}</span>`;
        }
      }
    });
  });

  wrap.querySelectorAll(".rec-del-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const i = Number(btn.dataset.idx);
      recState.steps.splice(i, 1);
      await renumberAnnotatedSteps();
      renderStepsList();
      if (recState.activeRecId && (recState.steps.length > 0 || recState.videoBlob)) {
        await persistActiveRecording();
      }
    });
  });
}

async function runAiPolish(getLlmConfig, tipTarget = null) {
  if (!recState.steps.length) return;
  const btn = $("recAiPolishBtn");
  const scriptBtn = $("recGenScriptBtn");
  const tip = tipTarget || $("recStatusTip");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "AI 润色中...";
  }
  if (scriptBtn) {
    scriptBtn.disabled = true;
    scriptBtn.textContent = "生成中...";
  }
  if (tip) tip.textContent = "✨ 正在用内置 AI 把原始点击动作润色成适合朗读的口播稿与教程步骤...";
  trackEvent("rec_ai_polish", String(recState.steps.length));

  try {
    const rawList = recState.steps.map((s, i) => ({
      step: i + 1,
      rawAction: s.caption || s.label,
      pageTitle: s.pageTitle || "",
      gapSec:
        i > 0 && typeof s.videoTimeSec === "number" && typeof recState.steps[i - 1]?.videoTimeSec === "number"
          ? Number((s.videoTimeSec - recState.steps[i - 1].videoTimeSec).toFixed(1))
          : null,
    }));
    const messages = [
      {
        role: "system",
        content:
          "你是专业的技术文档与产品教学编导『白泽』。请根据用户录制的网页操作步骤，润色出清晰、友好、适合朗读配音的中文教程与口播稿，严格返回 JSON：\n" +
          `{"title":"简洁教程标题(12字内)","intro":"一句话自然开场白(25字内，适合直接朗读)","steps":[{"step":1,"caption":"精炼步骤标题(18字内)","note":"一句补充提示(可选)","narration":"口语化、自然流畅的一句旁白(15~32字，绝不念出密码等隐私内容；若gapSec小于2秒则更简短)"}]}\n` +
          "步骤数量必须与输入完全一致。",
      },
      { role: "user", content: JSON.stringify(rawList) },
    ];
    const raw = await streamChatCompletion(getLlmConfig(), messages, () => {});
    const parsed = extractJson(raw);
    if (!parsed || !Array.isArray(parsed.steps)) {
      throw new Error("AI 返回格式异常，请重试");
    }
    if (parsed.title) {
      recState.title = String(parsed.title);
      if ($("recTitleInput")) $("recTitleInput").value = recState.title;
    }
    if (parsed.intro) {
      recState.intro = String(parsed.intro);
      if ($("recIntroInput")) $("recIntroInput").value = recState.intro;
    }
    parsed.steps.forEach((ps, idx) => {
      if (!recState.steps[idx]) return;
      if (ps.caption) recState.steps[idx].caption = String(ps.caption);
      if (ps.note) recState.steps[idx].note = String(ps.note);
      if (ps.narration) recState.steps[idx].narration = String(ps.narration);
    });
    renderStepsList();
    await persistActiveRecording();
    if (tip) {
      tip.innerHTML = `<span style="color:#059669;">✅ 口播稿与步骤文案已生成并保存！点击「🎙️ 一键配音」即可合成语音。</span>`;
    }
  } catch (err) {
    if (tip) tip.innerHTML = `<span style="color:#dc2626;">⚠️ AI 润色失败：${escHtml(err.message)}</span>`;
  } finally {
    if (btn) {
      btn.disabled = recState.steps.length === 0;
      btn.textContent = "✨ AI 润色文案";
    }
    if (scriptBtn) {
      scriptBtn.disabled = false;
      scriptBtn.textContent = "✨ AI 口播稿";
    }
  }
}

async function exportHtmlTutorial() {
  const tip = $("recExportTip");
  if (!recState.steps.length && !recState.videoBlob) {
    tip.innerHTML = `<span style="color:#b45309;">请先在「🎬 录制步骤」中选择或录制至少 1 条记录。</span>`;
    return;
  }
  const title = ($("recTitleInput")?.value || recState.title || "操作教程").trim();
  const intro = ($("recIntroInput")?.value || recState.intro || "").trim();

  let videoDataUrl = "";
  if (recState.videoBlob instanceof Blob && recState.videoBlob.size > 0) {
    if (recState.videoBlob.size <= 35 * 1024 * 1024) {
      tip.textContent = "正在将真实操作视频打包进离线 HTML 教程...";
      try {
        videoDataUrl = await blobToDataUrl(recState.videoBlob);
      } catch {}
    }
  }

  // 将已合成的语音转 base64 内嵌进单文件离线 HTML
  let introAudioDataUrl = "";
  if (recState.introAudioBlob instanceof Blob && recState.introAudioBlob.size > 0) {
    try {
      introAudioDataUrl = await blobToDataUrl(recState.introAudioBlob);
    } catch {}
  }
  let embeddedAudioCount = 0;
  const exportSteps = [];
  for (const s of recState.steps) {
    let audioDataUrl = "";
    if (s.audioBlob instanceof Blob && s.audioBlob.size > 0) {
      try {
        audioDataUrl = await blobToDataUrl(s.audioBlob);
        embeddedAudioCount++;
      } catch {}
    }
    exportSteps.push({ ...s, audioDataUrl });
  }

  const html = buildOfflineTutorialHtml({
    title,
    intro,
    steps: exportSteps,
    videoDataUrl,
    videoDurationSec: recState.videoDurationSec,
    introAudioDataUrl,
  });
  const safeName = title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 36);
  downloadBlob(new Blob([html], { type: "text/html;charset=utf-8" }), `${safeName}_操作教程.html`);
  const voiceTag = embeddedAudioCount > 0 ? ` + ${embeddedAudioCount} 段 AI 语音讲解` : "";
  tip.innerHTML = videoDataUrl
    ? `<span style="color:#059669;">✅ 已导出离线 HTML 教程（真实操作视频 + 实时轨迹字幕${voiceTag}）！</span>`
    : `<span style="color:#059669;">✅ 已导出离线图文教程 HTML（红圈高清图 + 幻灯片自动演示${voiceTag}）！</span>`;
  trackEvent("rec_export_html", embeddedAudioCount > 0 ? "with_voice" : videoDataUrl ? "with_video" : String(recState.steps.length));
}

async function renderVoiceTutorialVideo() {
  const tip = $("recExportTip");
  const btn = $("recRenderVoiceVideoBtn");
  if (!recState.steps.length) {
    tip.innerHTML = `<span style="color:#b45309;">请先在「🎬 录制步骤」中录制至少 1 个操作步骤。</span>`;
    return;
  }
  const voicedCount = recState.steps.filter((s) => s.audioBlob instanceof Blob && s.audioBlob.size > 0).length;
  const title = ($("recTitleInput")?.value || recState.title || "操作教程").trim();
  const safeName = title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 36);

  btn.disabled = true;
  btn.textContent = "🎙️ 合成有声视频 0%...";
  tip.textContent =
    voicedCount > 0
      ? `正在将 ${voicedCount} 段语音与 1280×720 聚焦红圈动画合成为音画同步视频（时长自动跟随语音）...`
      : "当前尚未配音，正在合成无声 1280×720 动效字幕视频（建议先点上方「🎙️ 一键配音」）...";
  trackEvent("rec_render_voice_video", `${voicedCount}/${recState.steps.length}`);

  try {
    const blob = await synthesizeTutorialVideo({
      title,
      steps: recState.steps,
      secondsPerStep: 3.0,
      introAudioBlob: recState.introAudioBlob,
      onProgress: (pct, cur, total) => {
        btn.textContent = `🎙️ 合成中 ${pct}% (${cur}/${total})`;
      },
    });
    downloadBlob(blob, `${safeName}_${voicedCount > 0 ? "有声讲解视频" : "动效教程视频"}.webm`);
    showVideoPreview(blob);
    tip.innerHTML =
      voicedCount > 0
        ? `<span style="color:#059669;">✅ 有声讲解视频合成完成并已下载（${(blob.size / 1024 / 1024).toFixed(2)} MB，含 ${voicedCount} 段旁白）！</span>`
        : `<span style="color:#059669;">✅ 动效字幕视频合成完成（${(blob.size / 1024 / 1024).toFixed(2)} MB）！先配音再合成即可带上旁白。</span>`;
  } catch (err) {
    tip.innerHTML = `<span style="color:#dc2626;">⚠️ 视频合成失败：${escHtml(err.message)}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "🎙️ 合成有声讲解视频 (.webm，音画同步)";
  }
}

function exportSrtSubtitles() {
  const tip = $("recExportTip");
  if (!recState.steps.length) {
    tip.innerHTML = `<span style="color:#b45309;">当前录制暂无操作轨迹步骤，无法生成字幕。</span>`;
    return;
  }
  const title = ($("recTitleInput")?.value || recState.title || "操作教程").trim();
  const srt = buildSrtFromTrajectory(recState.steps, recState.videoDurationSec);
  const safeName = title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 36);
  downloadBlob(new Blob(["\uFEFF" + srt], { type: "text/plain;charset=utf-8" }), `${safeName}_轨迹字幕.srt`);
  tip.innerHTML = `<span style="color:#059669;">✅ 已根据操作轨迹生成 ${recState.steps.length} 条时间轴字幕 (.srt)，可直接拖入剪映或视频播放器！</span>`;
  trackEvent("rec_export_srt", String(recState.steps.length));
}

async function exportOrRenderVideo() {
  const tip = $("recExportTip");
  const btn = $("recRenderVideoBtn");
  if (!recState.steps.length && !recState.videoBlob) {
    tip.innerHTML = `<span style="color:#b45309;">请先在「🎬 录制步骤」中选择或录制至少 1 条记录。</span>`;
    return;
  }
  const title = ($("recTitleInput")?.value || recState.title || "操作教程").trim();
  const safeName = title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 36);

  // 优先直接导出录制的真实 30fps 网页操作视频（100% 还原原网页操作，零等待！）
  if (recState.videoBlob instanceof Blob && recState.videoBlob.size > 0) {
    downloadBlob(recState.videoBlob, `${safeName}_真实操作视频.webm`);
    showVideoPreview(recState.videoBlob);
    tip.innerHTML = `<span style="color:#059669;">✅ 已直接导出真实网页操作视频（${(
      recState.videoBlob.size /
      1024 /
      1024
    ).toFixed(2)} MB，100% 原网页操作画面）！</span>`;
    trackEvent("rec_export_real_video", String(recState.steps.length));
    return;
  }

  // 若录制时未勾选「同时录真视频」，回落为步骤图文动效合成视频
  btn.disabled = true;
  btn.textContent = "🎬 合成中 0%...";
  tip.textContent = "该条录制未开启真视频，正在用步骤截图合成 1280×720 动效教程视频...";
  trackEvent("rec_render_video", String(recState.steps.length));

  try {
    const blob = await synthesizeTutorialVideo({
      title,
      steps: recState.steps,
      secondsPerStep: 3.0,
      onProgress: (pct, cur, total) => {
        btn.textContent = `🎬 合成中 ${pct}% (${cur}/${total})`;
      },
    });
    downloadBlob(blob, `${safeName}_教程视频.webm`);
    showVideoPreview(blob);
    tip.innerHTML = `<span style="color:#059669;">✅ 教程视频合成完成并已开始下载（${(blob.size / 1024 / 1024).toFixed(2)} MB）！</span>`;
  } catch (err) {
    tip.innerHTML = `<span style="color:#dc2626;">⚠️ 视频合成失败：${escHtml(err.message)}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "🎬 导出操作视频 (.webm)";
  }
}

export function getRecorderAiContext() {
  if (!recState.steps.length) {
    return "当前用户处于『操作教程录制』模式，尚未录制步骤。可引导用户点击「🔴 开始录制」在网页上操作后，再生成教程与视频。";
  }
  const lines = recState.steps.map((s, i) => `${i + 1}. ${s.caption}${s.note ? `（${s.note}）` : ""}`).join("\n");
  return `当前已录制的教程《${recState.title}》（共 ${recState.steps.length} 步）：\n${lines}`;
}
