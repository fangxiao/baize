/**
 * 白泽 · 工具注册中心与分层解锁引擎
 *
 * 每个工具通过 accessMode 声明开放策略，随时可热更切换：
 *   - "free"          : 默认免费开放（如北森考勤冲刺）
 *   - "wechat_soft"   : 极简公众号扫码关注解锁（无需回复关键词或输入口令，停留几秒点「我已关注」即解锁）
 *   - "wechat_code"   : 公众号欢迎语短码解锁（关注即弹出 4 位短码，经 CF Worker /plugin/api/unlock 校验）
 *   - "sponsor_click" : 赞助/推荐链接点击解锁（打开指定推广页后自动解锁指定天数或永久）
 */

import { bridgeStorageGet, bridgeStorageSet } from "./bridge-client.js";

const STORAGE_KEY_UNLOCKS = "baize_unlocked_tools_v1";

export const TOOL_REGISTRY = [
  {
    id: "attendance",
    title: "海尔&北森助手",
    icon: "📅",
    accentBg: "#eff6ff",
    shortDesc: "考勤冲刺 · 补签 · 休假规划",
    desc: "自动同步北森打卡与实时假期余额：考勤值冲刺、月度趋势、补签闭环、海尔年假防作废与拼假规划。",
    defaultTab: "attendance",
    tabs: [
      { id: "attendance", label: "📅 考勤" },
      { id: "vacation", label: "🏖️ 休假" },
    ],
    aiWelcome:
      "你好！我是白泽随身 AI —— 既能直接阅读你正在浏览的任意网页、回答各类工作与技术问题，也已自动关联你的北森实时考勤与假期余额。",
    aiChips: [
      {
        label: "📄 总结当前网页",
        prompt: "请帮我提炼当前正在浏览网页的核心要点、关键结论与值得关注的信息。",
      },
      {
        label: "📊 月底排班建议",
        prompt: "结合我本月的实时考勤数据，帮我给出最省精力的月底收官排班建议。",
      },
      {
        label: "🏖️ 年假防作废规划",
        prompt: "结合我当前的年假和海尔年假余额，按『必须先休完当年年假才能休海尔假』的规则，帮我制定年底最优休假方案。",
      },
    ],
    accessMode: "free",
  },
  {
    id: "haifu",
    title: "海付助手",
    icon: "💼",
    accentBg: "#eef2ff",
    shortDesc: "团队工时 · 部门聚合 · 低填预警",
    desc: "登录后自动匹配你所在部门，一键汇总全员近 7 天或自定义区间的海付工时投入、业务线占比与偏低预警。",
    defaultTab: "haifu_team",
    tabs: [{ id: "haifu_team", label: "💼 海付看板" }],
    aiWelcome:
      "你好！我是白泽随身 AI —— 已自动关联你当前筛选的海付团队工时明细与各业务线投入占比，随时可以让我帮你分析负荷或写周报。",
    aiChips: [
      {
        label: "📊 团队工时简报",
        prompt: "请结合当前海付团队工时数据，写一段简洁明了的团队投入周报（含总人天、核心业务线占比、高负荷与低工时关注点）。",
      },
      {
        label: "🚨 排查偏低与高负荷",
        prompt: "请列出当前工时偏低（可能漏填或请假）以及高负荷的成员名单，并给出管理跟进建议。",
      },
      {
        label: "🧩 业务线投入分布",
        prompt: "请分析我们团队近期在各个业务线/成本中心的工时分布结构，指出投入最集中的方向。",
      },
    ],
    accessMode: "free",
  },
  {
    id: "web_table",
    title: "网页表格助手",
    icon: "📊",
    accentBg: "#ecfdf5",
    shortDesc: "抓表合并 · 导表 · 两表对账",
    desc: "一键抓取中后台网页表格，支持翻页追加合并、导 Excel、本地精算/AI 写简报及跨网页两表对账。",
    defaultTab: "table_extract",
    tabs: [
      { id: "table_extract", label: "📊 抓表分析" },
      { id: "table_diff", label: "⚖️ 两表对账" },
    ],
    aiWelcome:
      "你好！我是白泽随身 AI —— 可回答任意问题、阅读当前网页，并已自动关联你刚抓取的表格与本地精确统计。",
    aiChips: [
      {
        label: "📄 总结当前网页",
        prompt: "请帮我提炼当前正在浏览网页的核心要点与关键结论。",
      },
      {
        label: "📈 表格核心发现",
        prompt: "请基于当前抓取的表格和精确统计结果，帮我提炼 3 条最关键的业务发现。",
      },
      {
        label: "🚨 排查表格异常",
        prompt: "请帮我检查当前表格中是否存在明显异常值、失败项、空缺项或值得警惕的记录，并列出来。",
      },
    ],
    accessMode: "free",
  },
  {
    id: "browser_mgr",
    title: "浏览器管家",
    icon: "🧭",
    accentBg: "#f5f3ff",
    shortDesc: "AI 标签分组 · 瘦身 · 搜历史",
    desc: "AI 智能整理多标签页（原生彩色分组 + 安全瘦身建议）与模糊印象语义搜历史网页。",
    defaultTab: "bm_tabs",
    tabs: [
      { id: "bm_tabs", label: "🗂️ 标签整理" },
      { id: "bm_history", label: "🔍 历史搜索" },
    ],
    aiWelcome:
      "你好！我是白泽随身 AI —— 可随时回答各类问题、阅读当前网页，也已关联你当前窗口打开的标签页清单。",
    aiChips: [
      {
        label: "📄 总结当前网页",
        prompt: "请帮我提炼当前正在浏览网页的核心要点与关键结论。",
      },
      {
        label: "🗂️ 梳理当前在忙什么",
        prompt: "根据我当前打开的标签页列表，帮我按主题总结一下我手头正在推进哪几件事，并提醒哪些页面可以关掉了。",
      },
    ],
    accessMode: "free",
  },
  {
    id: "step_recorder",
    title: "操作教程录制",
    icon: "🎬",
    accentBg: "#fff7ed",
    shortDesc: "操作录屏 · 红圈标注 · 导教程",
    desc: "在网页上操作一遍，自动截图画红圈、AI 润色步骤文案，一键导出离线图文教程或动效字幕视频。",
    defaultTab: "rec_steps",
    tabs: [
      { id: "rec_steps", label: "🎬 录制步骤" },
      { id: "rec_export", label: "🎞️ 导出成片" },
    ],
    aiWelcome:
      "你好！我是白泽随身 AI —— 可随时回答各类问题、阅读当前网页，并已关联你当前录制的教程步骤。",
    aiChips: [
      {
        label: "📄 总结当前网页",
        prompt: "请帮我提炼当前正在浏览网页的核心要点与关键结论。",
      },
      {
        label: "📝 转成公众号图文稿",
        prompt: "请基于我刚才录制的步骤，写一篇生动易懂的微信公众号操作教程正文（含引言、分步说明与避坑小贴士）。",
      },
      {
        label: "🎙️ 生成短视频口播脚本",
        prompt: "请把我刚才录制的步骤改写成一段 45 秒以内的短视频口播旁白脚本，节奏明快、口语自然。",
      },
    ],
    accessMode: "free",
  },
  // 后续新增 2 号 / 3 号精品工具时，直接在这里追加配置项即可热更上线：
  // {
  //   id: "tool_demo_wechat",
  //   title: "示例工具（公众号解锁）",
  //   icon: "✨",
  //   desc: "工具一句话介绍。",
  //   targetTab: "tool_demo",
  //   accessMode: "wechat_soft", // 或 "wechat_code"
  //   unlockConfig: {
  //     qrUrl: "./wechat-qr.png",
  //     accountName: "你的公众号名称",
  //     hint: "微信扫码关注支持作者，即可解锁使用",
  //     waitSeconds: 5,
  //     ttlDays: 0, // 0 表示永久解锁
  //   },
  // },
  // {
  //   id: "tool_demo_sponsor",
  //   title: "示例工具（赞助点击解锁）",
  //   icon: "🎁",
  //   desc: "工具一句话介绍。",
  //   targetTab: "tool_sponsor",
  //   accessMode: "sponsor_click",
  //   unlockConfig: {
  //     sponsorUrl: "https://ailearning.top/",
  //     buttonText: "访问赞助商页面并解锁（7天）",
  //     hint: "点击支持一下即可立即免费使用 7 天",
  //     ttlDays: 7,
  //   },
  // },
];

let unlockedMap = {};

export async function loadUnlockedTools() {
  const saved = await bridgeStorageGet(STORAGE_KEY_UNLOCKS);
  unlockedMap = saved && typeof saved === "object" ? saved : {};
  return unlockedMap;
}

export function isToolUnlocked(tool) {
  if (!tool || tool.accessMode === "free") return true;
  const rec = unlockedMap[tool.id];
  if (!rec) return false;
  if (!rec.expiresAt || rec.expiresAt === 0) return true;
  return Date.now() < rec.expiresAt;
}

export async function unlockToolLocally(toolId, ttlDays = 0, method = "manual") {
  const expiresAt = ttlDays > 0 ? Date.now() + ttlDays * 24 * 60 * 60 * 1000 : 0;
  unlockedMap[toolId] = {
    unlockedAt: Date.now(),
    expiresAt,
    method,
  };
  await bridgeStorageSet(STORAGE_KEY_UNLOCKS, unlockedMap);
  return unlockedMap[toolId];
}

export async function verifyUnlockCode(toolId, code) {
  const cleanCode = String(code || "").trim();
  if (!cleanCode) {
    throw new Error("请输入解锁码");
  }
  const resp = await fetch("./api/unlock", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ toolId, code: cleanCode }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data?.ok) {
    throw new Error(data?.error || "解锁码无效，请核对公众号欢迎语中的短码");
  }
  await unlockToolLocally(toolId, Number(data.ttlDays) || 0, "wechat_code");
  return data;
}
