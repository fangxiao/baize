/**
 * 白泽 · 网页表格数据引擎（纯前端零依赖）
 * 覆盖三大闭环：
 *   1. 清洗过滤列 + 翻页追加去重合并 + UTF-8 BOM CSV / Markdown 导出
 *   2. 毫秒级本地精确统计（自动识别数值列求和均值极值 + 分类列分组占比，0 AI 幻觉）
 *   3. 跨网页两表按主键对账（找出 A有B无 / B有A无 / 同键数值不一致，支持导出差异 CSV）
 */

export function parseNumber(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  // 去掉千分位逗号、货币符号、百分号等常见装饰
  const cleaned = s.replace(/[¥$€£,\s]/g, "").replace(/%$/, "");
  if (!/^[-+]?\d+(\.\d+)?$/.test(cleaned)) return null;
  const val = Number(cleaned);
  return Number.isFinite(val) ? val : null;
}

export function sliceSelectedColumns(headers, rows, selectedColIndices) {
  const cols = selectedColIndices.filter((i) => i >= 0 && i < headers.length);
  return {
    headers: cols.map((i) => headers[i]),
    rows: rows.map((r) => cols.map((i) => r[i] ?? "")),
  };
}

/**
 * 翻页追加合并：按列数对齐并自动去重完全相同的行
 */
export function appendTableRows(baseHeaders, baseRows, incomingHeaders, incomingRows) {
  const colCount = baseHeaders.length;
  const seen = new Set(baseRows.map((r) => r.join("\u0001")));
  let addedCount = 0;
  const merged = baseRows.slice();

  for (const row of incomingRows) {
    const normalized = Array.from({ length: colCount }, (_, i) => row[i] ?? "");
    const sig = normalized.join("\u0001");
    if (!seen.has(sig)) {
      seen.add(sig);
      merged.push(normalized);
      addedCount++;
    }
  }
  return { rows: merged, addedCount };
}

/**
 * 导出带 UTF-8 BOM 的 CSV（Excel 双击直接打开绝不乱码）
 */
export function buildCsvBlob(headers, rows) {
  const esc = (cell) => {
    const s = String(cell ?? "");
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const lines = [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))];
  return new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
}

export function buildMarkdownTable(headers, rows, maxRows = 200) {
  const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const head = `| ${headers.map(esc).join(" | ")} |`;
  const sep = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.slice(0, maxRows).map((r) => `| ${r.map(esc).join(" | ")} |`);
  return [head, sep, ...body].join("\n");
}

/**
 * 本地毫秒级精确统计（数值列求和/均值/极值 + 分类列 Top 分布）
 */
export function analyzeTableStats(headers, rows) {
  const rowCount = rows.length;
  const numericCols = [];
  const categoryCols = [];

  for (let c = 0; c < headers.length; c++) {
    const name = headers[c];
    const nonEmpty = [];
    const nums = [];

    for (const r of rows) {
      const v = String(r[c] ?? "").trim();
      if (!v) continue;
      nonEmpty.push(v);
      const n = parseNumber(v);
      if (n !== null) nums.push(n);
    }

    if (nonEmpty.length === 0) continue;

    // 数值列判定：>= 70% 非空单元格可解析为数字，且不是纯长编号（如 11 位手机号/订单号）
    const isLikelyId = /(id|单号|编号|手机|电话|账号|工号|code|no\.?)/i.test(name);
    if (!isLikelyId && nums.length >= Math.max(1, Math.ceil(nonEmpty.length * 0.7))) {
      const sum = nums.reduce((a, b) => a + b, 0);
      const avg = sum / nums.length;
      const min = Math.min(...nums);
      const max = Math.max(...nums);
      numericCols.push({
        colIndex: c,
        name,
        count: nums.length,
        sum: Number(sum.toFixed(2)),
        avg: Number(avg.toFixed(2)),
        min: Number(min.toFixed(2)),
        max: Number(max.toFixed(2)),
      });
      continue;
    }

    // 分类列判定：去重后种类在 2 ~ 12 之间且小于总行数
    const freq = new Map();
    for (const v of nonEmpty) {
      freq.set(v, (freq.get(v) || 0) + 1);
    }
    if (freq.size >= 2 && freq.size <= Math.min(12, Math.max(2, rowCount - 1))) {
      const top = Array.from(freq.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([label, count]) => ({
          label,
          count,
          pct: Number(((count / nonEmpty.length) * 100).toFixed(1)),
        }));
      categoryCols.push({ colIndex: c, name, distinct: freq.size, top });
    }
  }

  return { rowCount, colCount: headers.length, numericCols, categoryCols };
}

/**
 * 将精确统计 + 表格样本打包成发给内置 AI 的上下文
 */
export function buildTableAiContext(title, headers, rows, stats) {
  const numLines = stats.numericCols.map(
    (c) => `- 数值列「${c.name}」：有效 ${c.count} 项，总和=${c.sum}，均值=${c.avg}，最小=${c.min}，最大=${c.max}`
  );
  const catLines = stats.categoryCols.map(
    (c) => `- 分类列「${c.name}」：${c.top.map((x) => `${x.label} ${x.count}条(${x.pct}%)`).join("、")}`
  );
  const sampleMd = buildMarkdownTable(headers, rows, 40);
  return [
    `当前抓取的网页表格来源：《${title || "当前网页"}》（共 ${stats.rowCount} 行 × ${stats.colCount} 列）`,
    numLines.length ? `【本地程序已精确算好的数值统计（请直接引用，切勿重新心算）】：\n${numLines.join("\n")}` : "",
    catLines.length ? `【本地程序已精确算好的分类分布】：\n${catLines.join("\n")}` : "",
    `【表格数据样本（最多展示前 40 行）】：\n${sampleMd}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * 跨网页两表按主键对账
 */
export function reconcileTables(tableA, tableB, keyColA, keyColB) {
  const mapA = new Map();
  for (const r of tableA.rows) {
    const k = String(r[keyColA] ?? "").trim();
    if (k) mapA.set(k, r);
  }
  const mapB = new Map();
  for (const r of tableB.rows) {
    const k = String(r[keyColB] ?? "").trim();
    if (k) mapB.set(k, r);
  }

  // 找出两表同名非主键列用于比对数值差异
  const commonCols = [];
  for (let i = 0; i < tableA.headers.length; i++) {
    if (i === keyColA) continue;
    const h = tableA.headers[i];
    const j = tableB.headers.findIndex((bh, idx) => idx !== keyColB && bh === h);
    if (j !== -1) commonCols.push({ name: h, idxA: i, idxB: j });
  }

  const onlyInA = [];
  const onlyInB = [];
  const diffs = [];
  let exactMatchCount = 0;

  for (const [key, rowA] of mapA.entries()) {
    if (!mapB.has(key)) {
      onlyInA.push({ key, row: rowA });
      continue;
    }
    const rowB = mapB.get(key);
    const colDiffs = [];
    for (const cc of commonCols) {
      const va = String(rowA[cc.idxA] ?? "").trim();
      const vb = String(rowB[cc.idxB] ?? "").trim();
      const na = parseNumber(va);
      const nb = parseNumber(vb);
      const same = na !== null && nb !== null ? Math.abs(na - nb) < 1e-6 : va === vb;
      if (!same) {
        colDiffs.push({ col: cc.name, valA: va, valB: vb });
      }
    }
    if (colDiffs.length > 0) {
      diffs.push({ key, colDiffs });
    } else {
      exactMatchCount++;
    }
  }

  for (const [key, rowB] of mapB.entries()) {
    if (!mapA.has(key)) {
      onlyInB.push({ key, row: rowB });
    }
  }

  return {
    totalA: mapA.size,
    totalB: mapB.size,
    exactMatchCount,
    onlyInA,
    onlyInB,
    diffs,
    comparedColNames: commonCols.map((c) => c.name),
  };
}
