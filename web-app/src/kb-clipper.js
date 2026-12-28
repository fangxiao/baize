import { bridgeGetActiveTab } from "./services/bridge-client.js";
import { storageGet, storageSet } from "./services/llm.js";
import { trackEvent } from "./services/analytics.js";

const KB_AUTH_STORAGE_KEY = "baize_kb_clip_auth_v1";

function $(id) {
  return document.getElementById(id);
}

function buildAuthHeaders(token) {
  const t = String(token || "").trim();
  if (!t) return {};
  if (t.startsWith("ap_")) {
    return { "X-Agent-PAT": t };
  }
  return { "X-KB-Access-Code": t };
}

export function initKbClipper() {
  const openBtn = $("openKbClipBtn");
  const modal = $("kbClipModal");
  const closeBtn = $("closeKbClipBtn");
  const authBox = $("kbClipAuthBox");
  const formBox = $("kbClipFormBox");
  const tokenInput = $("kbClipTokenInput");
  const authConnectBtn = $("kbClipAuthConnectBtn");
  const hideEntryBtn = $("kbClipHideBtn");
  const authStatus = $("kbClipAuthStatus");

  const sourceBadge = $("kbClipSourceBadge");
  const selectEl = $("kbClipSelect");
  const refreshKbBtn = $("kbClipRefreshBtn");
  const suggestBadge = $("kbClipSuggestBadge");
  const titleInput = $("kbClipTitleInput");
  const urlPreview = $("kbClipUrlPreview");
  const modeRawBtn = $("kbClipModeRawBtn");
  const modeSummaryBtn = $("kbClipModeSummaryBtn");
  const contentArea = $("kbClipContentInput");
  const tagsInput = $("kbClipTagsInput");
  const saveStatus = $("kbClipSaveStatus");
  const changeAuthBtn = $("kbClipChangeAuthBtn");
  const saveBtn = $("kbClipSaveBtn");

  if (!openBtn || !modal) return;

  const kbState = {
    token: "",
    kbs: [],
    rawContent: "",
    summaryContent: "",
    sourceUrl: "",
    mode: "raw",
    userChangedKb: false,
    userChangedTitle: false,
    saving: false,
    suggestSeq: 0,
  };

  function showStatus(el, text, type = "") {
    if (!el) return;
    if (!text) {
      el.classList.add("hidden");
      el.textContent = "";
      el.className = "test-status hidden";
      return;
    }
    el.textContent = text;
    el.className = `test-status ${type}`.trim();
  }

  async function loadSavedToken() {
    try {
      const saved = await storageGet(KB_AUTH_STORAGE_KEY);
      if (saved && typeof saved === "object" && saved.token) {
        kbState.token = String(saved.token).trim();
      } else if (typeof saved === "string" && saved.trim()) {
        kbState.token = saved.trim();
      }
    } catch {}
    return kbState.token;
  }

  function syncEntryButtonVisibility() {
    openBtn.classList.toggle("hidden", !kbState.token);
  }

  async function saveToken(token) {
    kbState.token = String(token || "").trim();
    syncEntryButtonVisibility();
    try {
      await storageSet(KB_AUTH_STORAGE_KEY, { token: kbState.token });
    } catch {}
  }

  function showAuthView(errorMsg = "") {
    authBox.classList.remove("hidden");
    formBox.classList.add("hidden");
    tokenInput.value = kbState.token || "";
    hideEntryBtn?.classList.toggle("hidden", !kbState.token);
    showStatus(authStatus, errorMsg, errorMsg ? "err" : "");
    setTimeout(() => tokenInput.focus(), 60);
  }

  function showFormView() {
    authBox.classList.add("hidden");
    formBox.classList.remove("hidden");
    showStatus(saveStatus, "");
  }

  function renderKbOptions(selectedId = "") {
    if (!kbState.kbs.length) {
      selectEl.innerHTML = `<option value="">暂无可写知识库</option>`;
      return;
    }
    selectEl.innerHTML = kbState.kbs
      .map((kb) => {
        const count = Number.isFinite(Number(kb.doc_count)) ? ` (${kb.doc_count} 篇)` : "";
        const label = `${kb.name || kb.id}${count}`;
        const safeId = String(kb.id).replace(/"/g, "&quot;");
        const safeLabel = label.replace(/</g, "&lt;").replace(/>/g, "&gt;");
        return `<option value="${safeId}">${safeLabel}</option>`;
      })
      .join("");
    if (selectedId && kbState.kbs.some((k) => String(k.id) === String(selectedId))) {
      selectEl.value = String(selectedId);
    }
  }

  function applyContentMode(mode) {
    kbState.mode = mode;
    modeRawBtn.classList.toggle("active", mode === "raw");
    modeSummaryBtn.classList.toggle("active", mode === "summary");
    if (mode === "summary") {
      if (kbState.summaryContent) {
        contentArea.value = kbState.summaryContent;
      } else {
        contentArea.value = kbState.rawContent;
        showStatus(saveStatus, "AI 要点正在提炼中，生成后将自动填入...", "");
      }
    } else {
      contentArea.value = kbState.rawContent;
      showStatus(saveStatus, "");
    }
  }

  async function fetchKbList(force = false) {
    if (!force && kbState.kbs.length > 0) {
      return { ok: true, data: kbState.kbs };
    }
    const resp = await fetch("./api/kb/list", {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...buildAuthHeaders(kbState.token),
      },
      cache: "no-store",
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, status: resp.status, error: json.error || `HTTP ${resp.status}` };
    }
    kbState.kbs = Array.isArray(json.data) ? json.data : [];
    return { ok: true, data: kbState.kbs };
  }

  async function runAiSuggest() {
    const seq = ++kbState.suggestSeq;
    if (!kbState.kbs.length || !kbState.rawContent) {
      suggestBadge.textContent = "请选择目标知识库并确认入库";
      return;
    }
    suggestBadge.textContent = "✨ AI 正在匹配最适合的知识库并提炼要点...";
    try {
      const resp = await fetch("./api/kb/suggest", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...buildAuthHeaders(kbState.token),
        },
        body: JSON.stringify({
          title: titleInput.value.trim(),
          content: kbState.rawContent.slice(0, 6000),
          source_url: kbState.sourceUrl,
          knowledge_bases: kbState.kbs,
        }),
      });
      if (seq !== kbState.suggestSeq) return;
      if (!resp.ok) {
        suggestBadge.textContent = "请手动确认目标知识库";
        return;
      }
      const data = await resp.json().catch(() => ({}));
      if (seq !== kbState.suggestSeq) return;

      if (data.kb_id && !kbState.userChangedKb) {
        selectEl.value = String(data.kb_id);
      }
      if (data.suggested_title && !kbState.userChangedTitle) {
        titleInput.value = String(data.suggested_title).slice(0, 120);
      }
      if (data.summary_markdown) {
        kbState.summaryContent = String(data.summary_markdown).trim();
        if (kbState.mode === "summary") {
          contentArea.value = kbState.summaryContent;
          showStatus(saveStatus, "");
        }
      }
      const matchedKb = kbState.kbs.find((k) => String(k.id) === String(data.kb_id));
      const kbName = matchedKb ? `「${matchedKb.name}」` : "";
      suggestBadge.textContent = data.reason
        ? `✨ AI 推荐${kbName}：${data.reason}`
        : `✨ AI 推荐归档至${kbName || "当前选中知识库"}`;
    } catch {
      if (seq === kbState.suggestSeq) {
        suggestBadge.textContent = "请手动确认目标知识库";
      }
    }
  }

  async function prepareClipForm(forceRefreshKbs = false) {
    showFormView();
    kbState.userChangedKb = false;
    kbState.userChangedTitle = false;
    kbState.summaryContent = "";
    kbState.mode = "raw";
    modeRawBtn.classList.add("active");
    modeSummaryBtn.classList.remove("active");
    saveBtn.disabled = false;
    saveBtn.textContent = "✅ 确认入库";
    showStatus(saveStatus, "");
    suggestBadge.textContent = "⏳ 正在读取当前网页内容与知识库列表...";

    const [tabRes, kbRes] = await Promise.all([
      bridgeGetActiveTab({ includeSelection: true, includePageText: true }).catch(() => null),
      fetchKbList(forceRefreshKbs),
    ]);

    if (!kbRes.ok) {
      if (kbRes.status === 401 || kbRes.status === 403) {
        await saveToken("");
        kbState.kbs = [];
        showAuthView(kbRes.error || "密钥无效或无权限，请重新输入");
        return;
      }
      showStatus(saveStatus, kbRes.error || "拉取知识库列表失败", "err");
      suggestBadge.textContent = "知识库列表加载失败";
      return;
    }

    renderKbOptions();

    const selection = String(tabRes?.selectionText || "").trim();
    const pageText = String(tabRes?.pageText || "").trim();
    const pageTitle = String(tabRes?.title || "").trim();
    const pageUrl = String(tabRes?.url || "").trim();

    kbState.sourceUrl = pageUrl;
    if (selection.length >= 2) {
      kbState.rawContent = selection;
      sourceBadge.textContent = `✂️ 已抓取网页划词（${selection.length} 字）`;
    } else if (pageText.length > 0) {
      kbState.rawContent = pageText.slice(0, 30000);
      sourceBadge.textContent = `📄 已抓取网页正文（${kbState.rawContent.length} 字）`;
    } else {
      kbState.rawContent = "";
      sourceBadge.textContent = "📝 未检测到网页文本，可直接粘贴内容入库";
    }

    titleInput.value = (pageTitle || "网页剪藏笔记").slice(0, 120);
    urlPreview.textContent = pageUrl || "当前页面无外部链接";
    contentArea.value = kbState.rawContent;
    if (!tagsInput.value.trim()) {
      tagsInput.value = "网页剪藏";
    }

    runAiSuggest();
  }

  async function openClipModal() {
    modal.classList.remove("hidden");
    await loadSavedToken();
    if (!kbState.token) {
      showAuthView("");
      return;
    }
    await prepareClipForm(false);
  }

  function closeClipModal() {
    modal.classList.add("hidden");
  }

  openBtn.addEventListener("click", () => {
    openClipModal();
  });

  closeBtn?.addEventListener("click", closeClipModal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeClipModal();
  });

  authConnectBtn?.addEventListener("click", async () => {
    const val = String(tokenInput.value || "").trim();
    if (!val) {
      showStatus(authStatus, "请输入个人平台 PAT（ap_...）或作者口令", "err");
      return;
    }
    authConnectBtn.disabled = true;
    authConnectBtn.textContent = "验证中...";
    showStatus(authStatus, "正在连接知识库并校验写权限...", "");
    await saveToken(val);
    kbState.kbs = [];
    const res = await fetchKbList(true);
    authConnectBtn.disabled = false;
    authConnectBtn.textContent = "🔗 连接知识库";
    if (!res.ok) {
      await saveToken("");
      showStatus(authStatus, res.error || "连接失败，请检查 PAT 或口令是否正确", "err");
      return;
    }
    if (!res.data.length) {
      showStatus(authStatus, "已连通，但当前账号下暂无有写权限的知识库", "err");
      return;
    }
    await prepareClipForm(false);
  });

  hideEntryBtn?.addEventListener("click", async () => {
    kbState.kbs = [];
    await saveToken("");
    closeClipModal();
  });

  tokenInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      authConnectBtn?.click();
    }
  });

  refreshKbBtn?.addEventListener("click", async () => {
    refreshKbBtn.disabled = true;
    const prevVal = selectEl.value;
    const res = await fetchKbList(true);
    refreshKbBtn.disabled = false;
    if (res.ok) {
      renderKbOptions(prevVal);
      showStatus(saveStatus, `已刷新，共 ${kbState.kbs.length} 个可写知识库`, "ok");
      setTimeout(() => showStatus(saveStatus, ""), 1800);
    } else {
      showStatus(saveStatus, res.error || "刷新失败", "err");
    }
  });

  selectEl?.addEventListener("change", () => {
    kbState.userChangedKb = true;
  });

  titleInput?.addEventListener("input", () => {
    kbState.userChangedTitle = true;
  });

  modeRawBtn?.addEventListener("click", () => applyContentMode("raw"));
  modeSummaryBtn?.addEventListener("click", () => applyContentMode("summary"));

  changeAuthBtn?.addEventListener("click", () => {
    showAuthView("");
  });

  saveBtn?.addEventListener("click", async () => {
    if (kbState.saving) return;
    const kbId = String(selectEl.value || "").trim();
    const title = String(titleInput.value || "").trim().slice(0, 120);
    const content = String(contentArea.value || "").trim();
    const tags = String(tagsInput.value || "")
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 8);

    if (!kbId) {
      showStatus(saveStatus, "请先选择目标知识库", "err");
      return;
    }
    if (!content) {
      showStatus(saveStatus, "入库内容不能为空", "err");
      return;
    }

    kbState.saving = true;
    saveBtn.disabled = true;
    saveBtn.textContent = "入库中...";
    showStatus(saveStatus, "正在写入知识库并触发异步向量化...", "");

    try {
      const resp = await fetch("./api/kb/save", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...buildAuthHeaders(kbState.token),
        },
        body: JSON.stringify({
          kb_id: kbId,
          title: title || "网页剪藏笔记",
          content,
          source_url: kbState.sourceUrl,
          tags: tags.length ? tags : ["网页剪藏"],
          replace_existing: true,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        if (resp.status === 401) {
          await saveToken("");
          showAuthView(json.error || "平台 PAT 无效或已过期，请重新配置");
        } else {
          showStatus(saveStatus, json.error || `入库失败（HTTP ${resp.status}）`, "err");
        }
        return;
      }

      const matchedKb = kbState.kbs.find((k) => String(k.id) === kbId);
      const kbName = matchedKb?.name || "目标知识库";
      const replacedCount = Number(json?.replaced_count || 0);
      if (matchedKb && Number.isFinite(Number(matchedKb.doc_count)) && replacedCount === 0) {
        matchedKb.doc_count = Number(matchedKb.doc_count) + 1;
        renderKbOptions(kbId);
      }
      trackEvent("kb_clip_save", kbName);
      const actionDesc = replacedCount > 0 ? "已覆盖更新旧版文档" : "后台切片向量化中";
      showStatus(saveStatus, `✅ 已存入「${kbName}」，${actionDesc}！`, "ok");
      saveBtn.textContent = "✅ 已入库";
      setTimeout(() => {
        if (!modal.classList.contains("hidden")) {
          closeClipModal();
        }
      }, 1500);
    } catch (err) {
      showStatus(saveStatus, `网络异常：${err?.message || "请重试"}`, "err");
    } finally {
      kbState.saving = false;
      saveBtn.disabled = false;
      if (saveBtn.textContent === "入库中...") {
        saveBtn.textContent = "✅ 确认入库";
      }
    }
  });

  // 仅已在本机验证过密钥的浏览器自动显示入口，普通用户界面完全不可见
  loadSavedToken().then(() => {
    syncEntryButtonVisibility();
  });

  // 隐藏唤醒手势：连续点击工具箱底部白泽图标 5 次
  const secretLogo = document.querySelector(".author-brand img");
  if (secretLogo) {
    let tapCount = 0;
    let tapTimer = null;
    secretLogo.addEventListener("click", () => {
      tapCount += 1;
      clearTimeout(tapTimer);
      if (tapCount >= 5) {
        tapCount = 0;
        openClipModal();
      } else {
        tapTimer = setTimeout(() => {
          tapCount = 0;
        }, 2500);
      }
    });
  }

  return { openClipModal };
}
