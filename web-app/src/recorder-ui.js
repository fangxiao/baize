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
import { streamChatCompletion } from "./services/llm.js";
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
  savedList: [],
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
  if ($("recTitleInput")) $("recTitleInput").value = recState.title;
  if ($("recIntroInput")) $("recIntroInput").value = recState.intro;
  if (recState.videoBlob) {
    showVideoPreview(recState.videoBlob);
  } else {
    clearVideoPreview();
  }
  renderStepsList();
  renderSavedRecordingsList();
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
    recState.title = "网页操作教程";
    recState.intro = "按以下步骤依次操作即可完成。";
    if ($("recTitleInput")) $("recTitleInput").value = recState.title;
    if ($("recIntroInput")) $("recIntroInput").value = recState.intro;
    clearVideoPreview();
    renderStepsList();
    renderSavedRecordingsList();
    $("recStatusTip").textContent = "已新建空白画布（历史保存的录制仍在下方列表中）。";
  });
  $("recAiPolishBtn")?.addEventListener("click", () => runAiPolish(getLlmConfig));
  $("recExportHtmlBtn")?.addEventListener("click", () => exportHtmlTutorial());
  $("recRenderVideoBtn")?.addEventListener("click", () => exportOrRenderVideo());
  $("recExportSrtBtn")?.addEventListener("click", () => exportSrtSubtitles());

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
}

function setRecordingButtonsUI(recording) {
  const btn = $("recToggleBtn");
  const cancelBtn = $("recCancelBtn");
  const polishBtn = $("recAiPolishBtn");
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
  bridgeReplayStep({ op: "cleanup" }).catch(() => {});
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

function renderStepsList() {
  const wrap = $("recStepsList");
  const polishBtn = $("recAiPolishBtn");
  const countEl = $("recStepCount");
  if (!wrap) return;

  if (countEl) countEl.textContent = `${recState.steps.length} 步`;
  if (polishBtn) polishBtn.disabled = recState.steps.length === 0;

  if (recState.steps.length === 0) {
    wrap.innerHTML = `<div class="empty-hint" style="padding:14px;">点击上方「🔴 开始录制」后在网页正常操作，结束后会自动保存到下方列表。</div>`;
    return;
  }

  wrap.innerHTML = recState.steps
    .map(
      (s, idx) => `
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
      ${s.note ? `<div class="rec-step-note">${escHtml(s.note)}</div>` : ""}
      ${s.annotatedScreenshot ? `<img class="rec-thumb" src="${s.annotatedScreenshot}" alt="步骤 ${idx + 1}" />` : ""}
    </div>`
    )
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

async function runAiPolish(getLlmConfig) {
  if (!recState.steps.length) return;
  const btn = $("recAiPolishBtn");
  const tip = $("recStatusTip");
  btn.disabled = true;
  btn.textContent = "AI 润色中...";
  tip.textContent = "✨ 正在用内置 AI 把原始点击动作润色成专业易懂的教程步骤...";
  trackEvent("rec_ai_polish", String(recState.steps.length));

  try {
    const rawList = recState.steps.map((s, i) => ({
      step: i + 1,
      rawAction: s.caption || s.label,
      pageTitle: s.pageTitle || "",
    }));
    const messages = [
      {
        role: "system",
        content:
          "你是专业的技术文档与产品教学编导『白泽』。请根据用户录制的网页操作步骤，润色出清晰、友好、适合发给同事或做公众号教程的中文文案，严格返回 JSON：\n" +
          `{"title":"简洁教程标题(12字内)","intro":"一句话说明本教程目的","steps":[{"step":1,"caption":"精炼步骤标题(18字内)","note":"一句补充提示(可选)","narration":"适合语音朗读的一句自然旁白"}]}\n` +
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
    tip.innerHTML = `<span style="color:#059669;">✅ AI 润色完成并已自动保存！可点击「🎞️ 导出成片」生成图文或视频。</span>`;
  } catch (err) {
    tip.innerHTML = `<span style="color:#dc2626;">⚠️ AI 润色失败：${escHtml(err.message)}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "✨ AI 润色文案";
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

  const html = buildOfflineTutorialHtml({
    title,
    intro,
    steps: recState.steps,
    videoDataUrl,
    videoDurationSec: recState.videoDurationSec,
  });
  const safeName = title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 36);
  downloadBlob(new Blob([html], { type: "text/html;charset=utf-8" }), `${safeName}_操作教程.html`);
  tip.innerHTML = videoDataUrl
    ? `<span style="color:#059669;">✅ 已导出离线 HTML 教程（内嵌真实操作视频 + 实时轨迹字幕叠加 + 一键自动演示播放）！</span>`
    : `<span style="color:#059669;">✅ 已导出离线图文教程 HTML（含红圈高清图、轨迹字幕与沉浸式幻灯片自动演示）！</span>`;
  trackEvent("rec_export_html", videoDataUrl ? "with_video" : String(recState.steps.length));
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
