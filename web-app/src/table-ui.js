/**
 * 白泽 · 2号精品工具「网页表格助手」交互控制器
 * 三层完整闭环：
 *   1. 抓表清洗 + 翻页追加合并 + 导出不乱码 CSV / 复制 Markdown
 *   2. 本地毫秒级精确统计 + 一键 AI 数据简报 + 侧边栏 AI 助手追问
 *   3. 跨网页两表按主键对账（A有B无 / B有A无 / 同键数值不一致）+ 导出差异 CSV
 */

import { bridgeExtractPageTables } from "./services/bridge-client.js";
import {
  sliceSelectedColumns,
  appendTableRows,
  buildCsvBlob,
  buildMarkdownTable,
  analyzeTableStats,
  buildTableAiContext,
  reconcileTables,
} from "./services/table-engine.js";
import { streamChatCompletion } from "./services/llm.js";
import { trackEvent } from "./services/analytics.js";

const $ = (id) => document.getElementById(id);

const tblState = {
  sourceTitle: "",
  sourceUrl: "",
  rawTables: [],
  selectedTableIdx: 0,
  headers: [],
  rows: [],
  selectedCols: [],
  pageMergeCount: 1,
  // 对账槽位
  slotA: null, // { title, headers, rows }
  slotB: null,
  lastReconcile: null,
};

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function getCleanActiveTable() {
  if (!tblState.headers.length || !tblState.rows.length) return null;
  const cols = tblState.selectedCols.length
    ? tblState.selectedCols
    : tblState.headers.map((_, i) => i);
  return sliceSelectedColumns(tblState.headers, tblState.rows, cols);
}

export function initWebTableTool({ getLlmConfig, renderMarkdown }) {
  $("tblScanBtn")?.addEventListener("click", () => handleScanTables(false));
  $("tblAppendBtn")?.addEventListener("click", () => handleScanTables(true));

  $("tblSelect")?.addEventListener("change", (e) => {
    selectRawTable(Number(e.target.value) || 0);
  });

  $("tblExportCsvBtn")?.addEventListener("click", () => {
    const clean = getCleanActiveTable();
    if (!clean) return;
    const safeTitle = (tblState.sourceTitle || "web_table").replace(/[\\/:*?"<>|]/g, "_").slice(0, 36);
    triggerDownload(buildCsvBlob(clean.headers, clean.rows), `${safeTitle}_${clean.rows.length}行.csv`);
    trackEvent("table_export_csv", String(clean.rows.length));
  });

  $("tblCopyMdBtn")?.addEventListener("click", async () => {
    const clean = getCleanActiveTable();
    if (!clean) return;
    try {
      await navigator.clipboard.writeText(buildMarkdownTable(clean.headers, clean.rows));
      const btn = $("tblCopyMdBtn");
      const old = btn.textContent;
      btn.textContent = "✅ 已复制";
      setTimeout(() => (btn.textContent = old), 1500);
      trackEvent("table_copy_md", String(clean.rows.length));
    } catch {}
  });

  $("tblAiReportBtn")?.addEventListener("click", () => handleGenerateAiReport(getLlmConfig, renderMarkdown));

  $("tblSendToSlotABtn")?.addEventListener("click", () => saveActiveToSlot("A"));
  $("tblSendToSlotBBtn")?.addEventListener("click", () => saveActiveToSlot("B"));

  // 对账面板按钮
  $("diffGrabABtn")?.addEventListener("click", () => grabDirectlyToSlot("A"));
  $("diffGrabBBtn")?.addEventListener("click", () => grabDirectlyToSlot("B"));
  $("diffRunBtn")?.addEventListener("click", () => runReconciliation());
  $("diffExportCsvBtn")?.addEventListener("click", () => exportDiffCsv());
}

async function handleScanTables(isAppend = false) {
  const statusEl = $("tblStatusTip");
  const btn = isAppend ? $("tblAppendBtn") : $("tblScanBtn");
  btn.disabled = true;
  statusEl.className = "feishu-meta-tip";
  statusEl.textContent = isAppend ? "正在抓取当前页并追加合并..." : "正在扫描当前网页（含嵌套框架）中的表格...";

  try {
    const res = await bridgeExtractPageTables();
    const tables = res?.tables || [];
    if (tables.length === 0) {
      statusEl.innerHTML = `<span style="color:#b45309;">⚠️ 当前网页未检测到 DOM 表格（注：Canvas 画布类在线表暂不支持）。</span>`;
      return;
    }

    if (isAppend && tblState.headers.length > 0) {
      // 优先找与当前表列数一致的表来追加
      const matched = tables.find((t) => t.headers.length === tblState.headers.length) || tables[0];
      const { rows: merged, addedCount } = appendTableRows(
        tblState.headers,
        tblState.rows,
        matched.headers,
        matched.rows
      );
      tblState.rows = merged;
      tblState.pageMergeCount += 1;
      statusEl.innerHTML = `<span style="color:#059669;">✅ 已追加合并第 ${tblState.pageMergeCount} 页：新增 <strong>${addedCount}</strong> 行（去重后共 <strong>${merged.length}</strong> 行）。</span>`;
      trackEvent("table_append_page", String(addedCount));
      renderTableWorkspace();
      return;
    }

    tblState.sourceTitle = (res.title || "当前网页").trim();
    tblState.sourceUrl = res.url || "";
    tblState.rawTables = tables;
    tblState.pageMergeCount = 1;

    const sel = $("tblSelect");
    sel.innerHTML = tables.map((t, idx) => `<option value="${idx}">${escHtml(t.name)}</option>`).join("");
    $("tblSelectRow").classList.toggle("hidden", tables.length <= 1);

    // 默认选中行数最多的那个主业务表
    let bestIdx = 0;
    for (let i = 1; i < tables.length; i++) {
      if (tables[i].rows.length > tables[bestIdx].rows.length) bestIdx = i;
    }
    sel.value = String(bestIdx);
    selectRawTable(bestIdx);

    statusEl.innerHTML = `<span style="color:#059669;">✅ 识别到 <strong>${tables.length}</strong> 个表格，已自动清洗无用操作列（来源：${escHtml(tblState.sourceTitle.slice(0, 26))}）。</span>`;
    trackEvent("table_scan_ok", String(tables.length));
  } catch (err) {
    statusEl.innerHTML = `<span style="color:#dc2626;">⚠️ ${escHtml(err.message)}</span>`;
  } finally {
    btn.disabled = false;
  }
}

function selectRawTable(idx) {
  const t = tblState.rawTables[idx];
  if (!t) return;
  tblState.selectedTableIdx = idx;
  tblState.headers = t.headers.slice();
  tblState.rows = t.rows.map((r) => r.slice());
  const junkSet = new Set(t.junkCols || []);
  tblState.selectedCols = t.headers.map((_, i) => i).filter((i) => !junkSet.has(i));
  if (tblState.selectedCols.length === 0) {
    tblState.selectedCols = t.headers.map((_, i) => i);
  }
  tblState.pageMergeCount = 1;
  $("tblWorkspace").classList.remove("hidden");
  $("tblAiReportBox").classList.add("hidden");
  renderTableWorkspace();
}

function renderTableWorkspace() {
  // 1. 列过滤芯片
  const colWrap = $("tblColChips");
  const selSet = new Set(tblState.selectedCols);
  colWrap.innerHTML = tblState.headers
    .map(
      (h, idx) => `
    <label class="col-chip ${selSet.has(idx) ? "checked" : ""}">
      <input type="checkbox" class="tbl-col-chk" data-col="${idx}" ${selSet.has(idx) ? "checked" : ""} />
      <span>${escHtml(h)}</span>
    </label>`
    )
    .join("");
  colWrap.querySelectorAll(".tbl-col-chk").forEach((chk) => {
    chk.addEventListener("change", () => {
      const checked = Array.from(colWrap.querySelectorAll(".tbl-col-chk:checked")).map((el) =>
        Number(el.dataset.col)
      );
      if (checked.length === 0) {
        chk.checked = true;
        return;
      }
      tblState.selectedCols = checked;
      renderTableWorkspace();
    });
  });

  const clean = getCleanActiveTable();
  if (!clean) return;

  // 2. 顶部汇总计数
  $("tblSummaryLine").innerHTML = `当前保留 <strong>${clean.rows.length}</strong> 行 × <strong>${clean.headers.length}</strong> 列${
    tblState.pageMergeCount > 1 ? `（已拼合 ${tblState.pageMergeCount} 页）` : ""
  }`;

  // 3. 预览前 6 行
  const preview = $("tblPreviewWrap");
  const headHtml = `<tr>${clean.headers.map((h) => `<th>${escHtml(h)}</th>`).join("")}</tr>`;
  const bodyHtml = clean.rows
    .slice(0, 6)
    .map((r) => `<tr>${r.map((c) => `<td>${escHtml(c.slice(0, 40))}</td>`).join("")}</tr>`)
    .join("");
  preview.innerHTML = `<table class="mini-table"><thead>${headHtml}</thead><tbody>${bodyHtml}</tbody></table>${
    clean.rows.length > 6
      ? `<div style="font-size:11px;color:#64748b;text-align:center;padding:4px 0;">仅预览前 6 行，导出/分析将包含全部 ${clean.rows.length} 行</div>`
      : ""
  }`;

  // 4. 本地毫秒级精确统计
  const stats = analyzeTableStats(clean.headers, clean.rows);
  const statsBox = $("tblLocalStatsBox");
  const parts = [];
  for (const nc of stats.numericCols.slice(0, 4)) {
    parts.push(
      `<div class="stat-line"><strong>${escHtml(nc.name)}</strong>：总和 <span class="stat-hi">${nc.sum}</span> · 均值 ${nc.avg} · 区间 [${nc.min} ~ ${nc.max}]</div>`
    );
  }
  for (const cc of stats.categoryCols.slice(0, 3)) {
    const dist = cc.top.map((x) => `${escHtml(x.label)} ${x.count}(${x.pct}%)`).join(" / ");
    parts.push(`<div class="stat-line"><strong>${escHtml(cc.name)}</strong>：${dist}</div>`);
  }
  if (parts.length > 0) {
    statsBox.innerHTML = `<div style="font-weight:700;margin-bottom:4px;color:#1e293b;">⚡ 本地精确统计（0 幻觉）</div>${parts.join("")}`;
    statsBox.classList.remove("hidden");
  } else {
    statsBox.classList.add("hidden");
  }
}

async function handleGenerateAiReport(getLlmConfig, renderMarkdown) {
  const clean = getCleanActiveTable();
  if (!clean) return;
  const out = $("tblAiReportBox");
  const btn = $("tblAiReportBtn");
  out.classList.remove("hidden");
  out.innerHTML = `<p style="color:#64748b;">🤖 正在基于本地精确统计与表格数据生成简报...</p>`;
  btn.disabled = true;
  trackEvent("table_ai_report", String(clean.rows.length));

  try {
    const stats = analyzeTableStats(clean.headers, clean.rows);
    const ctx = buildTableAiContext(tblState.sourceTitle, clean.headers, clean.rows, stats);
    const messages = [
      {
        role: "system",
        content:
          "你是精准干练的数据分析助手『白泽』。请严格引用本地程序已算好的精确统计值（绝不自己心算篡改数字），输出一份可直接发给老板或贴群里的极简数据简报：\n1. **核心指标概览**（1~2 句）\n2. **关键发现与异常预警**（3 条以内无序列表，指出极值、失败项、集中度或明显异常）\n3. **下一步建议**（1 句）",
      },
      { role: "user", content: ctx },
    ];
    await streamChatCompletion(getLlmConfig(), messages, (chunk) => {
      out.innerHTML = renderMarkdown(chunk);
    });
  } catch (err) {
    out.innerHTML = `<p style="color:#dc2626;">⚠️ 简报生成失败：${escHtml(err.message)}</p>`;
  } finally {
    btn.disabled = false;
  }
}

function saveActiveToSlot(slotName) {
  const clean = getCleanActiveTable();
  if (!clean) return;
  const payload = {
    title: tblState.sourceTitle || `表格 ${slotName}`,
    headers: clean.headers.slice(),
    rows: clean.rows.map((r) => r.slice()),
  };
  if (slotName === "A") tblState.slotA = payload;
  else tblState.slotB = payload;
  renderDiffSlots();
  const statusEl = $("tblStatusTip");
  statusEl.innerHTML = `<span style="color:#2563eb;">💾 已将当前表（${clean.rows.length} 行）存入「两表对账 → 表 ${slotName === "A" ? "1" : "2"}」，切换上方「⚖️ 两表对账」即可比对。</span>`;
}

async function grabDirectlyToSlot(slotName) {
  const tip = $("diffStatusTip");
  tip.textContent = `正在抓取当前网页主表作为表 ${slotName === "A" ? "1" : "2"}...`;
  try {
    const res = await bridgeExtractPageTables();
    const tables = res?.tables || [];
    if (!tables.length) {
      tip.innerHTML = `<span style="color:#b45309;">⚠️ 当前网页未检测到 DOM 表格。</span>`;
      return;
    }
    let best = tables[0];
    for (const t of tables) {
      if (t.rows.length > best.rows.length) best = t;
    }
    const junkSet = new Set(best.junkCols || []);
    const keepCols = best.headers.map((_, i) => i).filter((i) => !junkSet.has(i));
    const clean = sliceSelectedColumns(best.headers, best.rows, keepCols.length ? keepCols : best.headers.map((_, i) => i));
    const payload = {
      title: (res.title || `网页表 ${slotName}`).slice(0, 26),
      headers: clean.headers,
      rows: clean.rows,
    };
    if (slotName === "A") tblState.slotA = payload;
    else tblState.slotB = payload;
    tip.innerHTML = `<span style="color:#059669;">✅ 已抓取「${escHtml(payload.title)}」（${payload.rows.length} 行）存入表 ${slotName === "A" ? "1" : "2"}。</span>`;
    renderDiffSlots();
  } catch (err) {
    tip.innerHTML = `<span style="color:#dc2626;">⚠️ ${escHtml(err.message)}</span>`;
  }
}

function renderDiffSlots() {
  const infoA = $("diffSlotAInfo");
  const infoB = $("diffSlotBInfo");
  const selA = $("diffKeyA");
  const selB = $("diffKeyB");

  if (tblState.slotA) {
    infoA.innerHTML = `<strong>${escHtml(tblState.slotA.title)}</strong>（${tblState.slotA.rows.length} 行 × ${tblState.slotA.headers.length} 列）`;
    selA.innerHTML = tblState.slotA.headers.map((h, i) => `<option value="${i}">${escHtml(h)}</option>`).join("");
  } else {
    infoA.textContent = "尚未载入表 1";
    selA.innerHTML = `<option value="0">请先抓取表 1</option>`;
  }

  if (tblState.slotB) {
    infoB.innerHTML = `<strong>${escHtml(tblState.slotB.title)}</strong>（${tblState.slotB.rows.length} 行 × ${tblState.slotB.headers.length} 列）`;
    selB.innerHTML = tblState.slotB.headers.map((h, i) => `<option value="${i}">${escHtml(h)}</option>`).join("");
  } else {
    infoB.textContent = "尚未载入表 2";
    selB.innerHTML = `<option value="0">请先抓取表 2</option>`;
  }

  // 如果两表都有，自动匹配同名列作为默认主键
  if (tblState.slotA && tblState.slotB) {
    const commonIdx = tblState.slotA.headers.findIndex((h) => tblState.slotB.headers.includes(h));
    if (commonIdx >= 0) {
      selA.value = String(commonIdx);
      selB.value = String(tblState.slotB.headers.indexOf(tblState.slotA.headers[commonIdx]));
    }
  }
}

function runReconciliation() {
  const out = $("diffResultBox");
  const expBtn = $("diffExportCsvBtn");
  out.classList.remove("hidden");
  expBtn.classList.add("hidden");

  if (!tblState.slotA || !tblState.slotB) {
    out.innerHTML = `<p style="color:#b45309;">请先分别载入「表 1」和「表 2」（可在不同网页标签页分别点击抓取）。</p>`;
    return;
  }

  const keyA = Number($("diffKeyA").value) || 0;
  const keyB = Number($("diffKeyB").value) || 0;
  const res = reconcileTables(tblState.slotA, tblState.slotB, keyA, keyB);
  tblState.lastReconcile = { res, keyNameA: tblState.slotA.headers[keyA] };
  trackEvent("table_reconcile_run", `${res.totalA}_vs_${res.totalB}`);

  const lines = [];
  lines.push(
    `<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-bottom:8px;text-align:center;">
      <div style="background:#ecfdf5;padding:6px 4px;border-radius:8px;"><div style="font-size:11px;color:#059669;">完全一致</div><div style="font-size:15px;font-weight:800;color:#047857;">${res.exactMatchCount}</div></div>
      <div style="background:#fef2f2;padding:6px 4px;border-radius:8px;"><div style="font-size:11px;color:#dc2626;">仅表1有</div><div style="font-size:15px;font-weight:800;color:#b91c1c;">${res.onlyInA.length}</div></div>
      <div style="background:#fffbeb;padding:6px 4px;border-radius:8px;"><div style="font-size:11px;color:#b45309;">仅表2有</div><div style="font-size:15px;font-weight:800;color:#92400e;">${res.onlyInB.length}</div></div>
      <div style="background:#eff6ff;padding:6px 4px;border-radius:8px;"><div style="font-size:11px;color:#2563eb;">字段差异</div><div style="font-size:15px;font-weight:800;color:#1d4ed8;">${res.diffs.length}</div></div>
    </div>`
  );

  if (res.onlyInA.length === 0 && res.onlyInB.length === 0 && res.diffs.length === 0) {
    lines.push(`<p style="color:#059669;">🎉 两张表按主键 <strong>${escHtml(tblState.slotA.headers[keyA])}</strong> 核对完全一致，0 差异！</p>`);
  } else {
    if (res.diffs.length > 0) {
      lines.push(
        `<div style="font-weight:700;margin-top:6px;">⚡ 同主键字段不一致（前 15 条）：</div><ul>` +
          res.diffs
            .slice(0, 15)
            .map(
              (d) =>
                `<li><strong>${escHtml(d.key)}</strong>：` +
                d.colDiffs.map((c) => `${escHtml(c.col)} [表1: ${escHtml(c.valA)} → 表2: ${escHtml(c.valB)}]`).join("；") +
                `</li>`
            )
            .join("") +
          `</ul>`
      );
    }
    if (res.onlyInA.length > 0) {
      lines.push(
        `<div style="font-weight:700;margin-top:6px;color:#b91c1c;">🔴 仅表 1 存在（${res.onlyInA.length} 条）：</div>` +
          `<div style="font-size:11.5px;color:#475569;">${res.onlyInA.slice(0, 20).map((x) => escHtml(x.key)).join("、")}${res.onlyInA.length > 20 ? " 等..." : ""}</div>`
      );
    }
    if (res.onlyInB.length > 0) {
      lines.push(
        `<div style="font-weight:700;margin-top:6px;color:#b45309;">🟠 仅表 2 存在（${res.onlyInB.length} 条）：</div>` +
          `<div style="font-size:11.5px;color:#475569;">${res.onlyInB.slice(0, 20).map((x) => escHtml(x.key)).join("、")}${res.onlyInB.length > 20 ? " 等..." : ""}</div>`
      );
    }
    expBtn.classList.remove("hidden");
  }

  out.innerHTML = lines.join("");
}

function exportDiffCsv() {
  if (!tblState.lastReconcile) return;
  const { res, keyNameA } = tblState.lastReconcile;
  const headers = ["差异类型", keyNameA || "主键", "差异详情"];
  const rows = [];
  for (const d of res.diffs) {
    rows.push([
      "字段值不一致",
      d.key,
      d.colDiffs.map((c) => `${c.col}: 表1(${c.valA}) vs 表2(${c.valB})`).join(" | "),
    ]);
  }
  for (const x of res.onlyInA) rows.push(["仅表1存在", x.key, x.row.join(" | ")]);
  for (const x of res.onlyInB) rows.push(["仅表2存在", x.key, x.row.join(" | ")]);
  triggerDownload(buildCsvBlob(headers, rows), `两表对账差异_${rows.length}条.csv`);
  trackEvent("table_reconcile_export", String(rows.length));
}

/**
 * 供全局「💬 AI 助手」在网页表格模式下自动注入当前已抓取表格的精确统计与数据上下文
 */
export function getWebTableAiContext() {
  const clean = getCleanActiveTable();
  if (!clean) {
    return "当前用户处于『网页表格助手』模式，但尚未抓取任何表格。请礼貌引导用户先在「📊 抓表分析」Tab 点击「🔍 抓取当前页表格」，抓完后即可在这里自由提问、筛选和写汇报。";
  }
  const stats = analyzeTableStats(clean.headers, clean.rows);
  return buildTableAiContext(tblState.sourceTitle, clean.headers, clean.rows, stats);
}
