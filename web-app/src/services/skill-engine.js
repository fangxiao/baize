/**
 * 白泽 · AI Web Skill 引擎（示范学习 → 语义化 Skill → 混合 AI 自愈回放）
 * 1. 存储：使用 IndexedDB（baize_skills_db）本地持久化保存用户确认后的 Skill
 * 2. 学习：将随意录制的杂乱操作轨迹提炼为可读、可改、带变量与安全停点的语义 Skill
 * 3. 决策：快路径失败时，读取当前页面精简可交互元素列表，由 AI 决定目标元素编号或暂停提示
 */

import { llmComplete } from "./llm.js";

const DB_NAME = "baize_skills_db";
const DB_VERSION = 1;
const STORE_NAME = "skills";

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("当前环境不支持 IndexedDB"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("updatedAt", "updatedAt", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("无法打开 Skill 存储库"));
  });
}

export async function listSavedSkills() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        rows.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
        resolve(rows);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function saveSkillItem(skill) {
  const db = await openDb();
  const now = Date.now();
  const record = {
    id: skill.id || `skill_${now}_${Math.random().toString(36).slice(2, 7)}`,
    name: String(skill.name || "未命名 Skill").trim().slice(0, 48) || "未命名 Skill",
    description: String(skill.description || "").trim().slice(0, 160),
    inputs: Array.isArray(skill.inputs) ? skill.inputs : [],
    steps: Array.isArray(skill.steps) ? skill.steps : [],
    createdAt: skill.createdAt || now,
    updatedAt: now,
  };
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return record;
}

export async function deleteSkillItem(id) {
  if (!id) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function extractJson(text) {
  if (!text) return null;
  const s = String(text).trim();
  try {
    return JSON.parse(s);
  } catch {}
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

function buildHeuristicSkill(title, steps) {
  const outSteps = [];
  const firstUrl = steps?.[0]?.pageUrl || "";
  if (firstUrl && /^https?:\/\//i.test(firstUrl)) {
    outSteps.push({
      op: "navigate",
      goal: `打开起始页面：${steps[0].pageTitle || firstUrl.slice(0, 40)}`,
      url: firstUrl,
      value: "",
      inputKey: "",
      listMode: "exact",
      pauseAfter: false,
      hint: {},
    });
  }
  const inputs = [];
  let hasClipboard = false;
  for (const s of steps || []) {
    const isInput = s.action === "input" && !s.isPassword;
    let inputKey = "";
    if (isInput && String(s.value || "").length >= 20 && !hasClipboard) {
      hasClipboard = true;
      inputKey = "content";
      inputs.push({ key: "content", label: "要输入的动态内容", source: "clipboard" });
    }
    const op = isInput ? (String(s.value || "").length >= 20 ? "paste_rich" : "input") : s.action === "keydown" ? "keydown" : "click";
    outSteps.push({
      op,
      goal: String(s.caption || s.label || "执行页面操作").slice(0, 60),
      url: s.pageUrl || "",
      value: isInput && !inputKey ? String(s.value || "") : "",
      inputKey,
      listMode: "exact",
      pauseAfter: /(发布|发送|删除|支付|提交|确认付款)/.test(String(s.caption || s.label || "")),
      hint: {
        selector: s.selector || "",
        text: s.text || "",
        tag: s.tag || "",
        key: s.key || "",
        xPct: typeof s.xPct === "number" ? s.xPct : 50,
        yPct: typeof s.yPct === "number" ? s.yPct : 50,
        scrollX: typeof s.scrollX === "number" ? s.scrollX : 0,
        scrollY: typeof s.scrollY === "number" ? s.scrollY : 0,
      },
    });
  }
  return {
    name: String(title || "网页自动化 Skill").slice(0, 32),
    description: `由 ${steps?.length || 0} 个录制步骤整理而成，支持语义回放与 AI 自愈定位。`,
    inputs,
    steps: outSteps,
  };
}

/**
 * 将随意录制的轨迹提炼为语义化、带变量槽位与安全停点的 Skill
 */
export async function generateSkillFromRecording({ title, steps }) {
  if (!Array.isArray(steps) || !steps.length) {
    throw new Error("请先录制至少 1 个操作步骤");
  }
  const compactSteps = steps.map((s, i) => ({
    idx: i,
    action: s.action || "click",
    label: s.caption || s.label || "",
    tag: s.tag || "",
    text: String(s.text || "").slice(0, 40),
    value: s.isPassword ? "[PASSWORD_REDACTED]" : String(s.value || "").slice(0, 120),
    pageUrl: s.pageUrl || "",
    pageTitle: String(s.pageTitle || "").slice(0, 40),
  }));

  try {
    const raw = await llmComplete({
      system:
        "你是『白泽』浏览器自动化架构师。请将用户随意录制的网页操作步骤，去噪（剔除误点空白/重复动作），提炼为一个可复用、语义化的 Web Skill，严格输出 JSON：\n" +
        `{"name":"Skill名称(14字内)","description":"一句话用途(30字内)","inputs":[{"key":"article","label":"中文名","source":"clipboard或prompt"}],"steps":[{"sourceIdx":0,"op":"navigate|click|input|paste_rich|keydown","goal":"大白话语义目标(如：选择最新发布的第1篇文章)","url":"仅navigate需要","value":"固定输入值(若用变量则留空)","inputKey":"对应inputs的key(否则留空)","listMode":"exact或first","pauseAfter":false}]}\n` +
        "规则：\n" +
        "1. 若第一步有 http/https 页面，建议先放一条 navigate 起始步骤；\n" +
        "2. 若某个列表条目可能是『最新/第一条』等每次都会变化的内容，设为 listMode=\"first\" 并在 goal 写清；\n" +
        "3. 若某个输入内容明显是每次不同的文章/正文/搜索词，在 inputs 里建变量（长文优先 source=\"clipboard\"），对应步骤用 op=\"paste_rich\" 或 \"input\" 并填 inputKey；\n" +
        "4. 若涉及『发布、发送、删除、付款、提交审核』等高危操作，设 pauseAfter=true；\n" +
        "5. sourceIdx 指向原始录制步骤的 idx（navigate 可为 -1），以便保留原有定位提示。",
      prompt: JSON.stringify({ title: title || "网页操作", steps: compactSteps }),
      response_format: "json_object",
      temperature: 0.2,
      max_tokens: 1500,
      model_tier: "fast",
    });
    const parsed = extractJson(raw);
    if (!parsed || !Array.isArray(parsed.steps) || !parsed.steps.length) {
      return buildHeuristicSkill(title, steps);
    }
    const mergedSteps = parsed.steps.map((ps) => {
      const src = typeof ps.sourceIdx === "number" && ps.sourceIdx >= 0 ? steps[ps.sourceIdx] : null;
      return {
        op: ["navigate", "click", "input", "paste_rich", "keydown"].includes(ps.op) ? ps.op : "click",
        goal: String(ps.goal || src?.caption || src?.label || "执行操作").slice(0, 80),
        url: ps.url || src?.pageUrl || "",
        value: String(ps.value ?? ""),
        inputKey: String(ps.inputKey || ""),
        listMode: ps.listMode === "first" ? "first" : "exact",
        pauseAfter: Boolean(ps.pauseAfter),
        hint: src
          ? {
              selector: src.selector || "",
              text: ps.listMode === "first" ? "" : src.text || "",
              tag: src.tag || "",
              key: src.key || "",
              xPct: typeof src.xPct === "number" ? src.xPct : 50,
              yPct: typeof src.yPct === "number" ? src.yPct : 50,
              scrollX: typeof src.scrollX === "number" ? src.scrollX : 0,
              scrollY: typeof src.scrollY === "number" ? src.scrollY : 0,
            }
          : {},
      };
    });
    return {
      name: String(parsed.name || title || "网页自动化 Skill").slice(0, 36),
      description: String(parsed.description || "").slice(0, 120),
      inputs: Array.isArray(parsed.inputs)
        ? parsed.inputs
            .filter((x) => x && x.key)
            .map((x) => ({
              key: String(x.key).trim().slice(0, 24),
              label: String(x.label || x.key).trim().slice(0, 24),
              source: x.source === "prompt" ? "prompt" : "clipboard",
            }))
        : [],
      steps: mergedSteps,
    };
  } catch {
    return buildHeuristicSkill(title, steps);
  }
}

/**
 * AI 自愈决策：快路径找不到目标元素时，根据当前页面精简可交互元素编号表选择目标
 */
export async function chooseTargetElementWithAi({ goal, pageUrl, pageTitle, elements }) {
  if (!Array.isArray(elements) || !elements.length) {
    return { pause: true, reason: "当前页面未检测到可交互元素，请确认页面已加载完成" };
  }
  try {
    const raw = await llmComplete({
      system:
        "你是浏览器自动化执行助手。用户正在回放一个 Web Skill，快路径未找到目标元素。\n" +
        "请根据语义目标 `goal` 和当前页面可交互元素清单 `elements`，选出最匹配的唯一 `idx`。\n" +
        "严格返回 JSON：\n" +
        `{"idx": 12, "reason": "简短原因"}\n` +
        "若当前页面明显是登录/扫码/验证码页或没有匹配元素，返回：\n" +
        `{"idx": null, "pause": true, "reason": "原因及给用户的提示"}`,
      prompt: JSON.stringify({
        goal,
        pageUrl: String(pageUrl || "").slice(0, 120),
        pageTitle: String(pageTitle || "").slice(0, 60),
        elements: elements.slice(0, 100),
      }),
      response_format: "json_object",
      temperature: 0,
      max_tokens: 240,
      model_tier: "fast",
    });
    const parsed = extractJson(raw);
    if (parsed && Number.isFinite(Number(parsed.idx)) && Number(parsed.idx) > 0) {
      return { idx: Number(parsed.idx), reason: String(parsed.reason || "AI 匹配成功"), pause: false };
    }
    return {
      idx: null,
      pause: true,
      reason: String(parsed?.reason || "未找到匹配元素，请人工处理后继续"),
    };
  } catch (err) {
    return {
      idx: null,
      pause: true,
      reason: `AI 定位不可用（${err?.message || "网络异常"}），请人工点击后继续`,
    };
  }
}
