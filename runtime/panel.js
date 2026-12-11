(() => {
  const PALETTE = [
    "#60a5fa",
    "#34d399",
    "#f59e0b",
    "#a78bfa",
    "#f472b6",
    "#2dd4bf",
    "#fb7185",
    "#94a3b8"
  ];

  const STATUS_META = {
    succeeded: { label: "成功", cls: "succeeded" },
    failed: { label: "失败", cls: "failed" },
    canceled: { label: "已取消", cls: "canceled" },
    active: { label: "进行中", cls: "active" }
  };

  // All 13 configurable columns/items shared by 明细表 & 紧凑视图
  const COLUMN_DEFS = [
    { key: "time", label: "时间", desc: "请求发起时间", align: "left", minW: 86 },
    { key: "agent", label: "AGENT", desc: "来源与 Orca 槽位", align: "left", minW: 155 },
    { key: "requestedModel", label: "请求模型", desc: "展示模型名", align: "left", minW: 145 },
    { key: "providerAccount", label: "供应商 · 账号", desc: "Antigravity 登录账号", align: "left", minW: 175 },
    { key: "actualModel", label: "实际模型", desc: "实际后端模型 ID", align: "left", minW: 130 },
    { key: "input", label: "输入", desc: "总输入（新输入+缓存读）", align: "num", minW: 96 },
    { key: "output", label: "输出", desc: "总输出（含思考）", align: "num", minW: 72 },
    { key: "cacheHitRate", label: "缓存命中率", desc: "缓存读 / 总输入", align: "num", minW: 76 },
    { key: "cost", label: "费用", desc: "本地估算美元费用", align: "num", minW: 70 },
    { key: "ttft", label: "首字耗时", desc: "首 Token 延迟", align: "num", minW: 70 },
    { key: "duration", label: "耗时", desc: "总耗时", align: "num", minW: 66 },
    { key: "speed", label: "速度", desc: "输出速度 tok/s", align: "num", minW: 74 },
    { key: "status", label: "状态", desc: "成功 / 失败 / 取消", align: "left", minW: 68 }
  ];

  const COLUMN_BY_KEY = new Map(COLUMN_DEFS.map((c) => [c.key, c]));

  const DEFAULT_TABLE_COLUMNS = COLUMN_DEFS.map((c) => ({ key: c.key, visible: true }));

  const DEFAULT_COMPACT_COLUMNS = [
    { key: "actualModel", visible: true },
    { key: "ttft", visible: true },
    { key: "duration", visible: true },
    { key: "speed", visible: true },
    { key: "cacheHitRate", visible: true },
    { key: "status", visible: true },
    { key: "agent", visible: true },
    { key: "input", visible: true },
    { key: "output", visible: true },
    { key: "cost", visible: true },
    { key: "time", visible: true },
    { key: "requestedModel", visible: false },
    { key: "providerAccount", visible: false }
  ];

  function cloneCols(list) {
    return list.map((item) => ({ key: item.key, visible: Boolean(item.visible) }));
  }

  function normalizeColumns(saved, defaults) {
    if (!Array.isArray(saved) || !saved.length) return cloneCols(defaults);
    const seen = new Set();
    const out = [];
    for (const item of saved) {
      if (!item || typeof item.key !== "string" || !COLUMN_BY_KEY.has(item.key) || seen.has(item.key)) {
        continue;
      }
      seen.add(item.key);
      out.push({ key: item.key, visible: item.visible !== false });
    }
    for (const def of defaults) {
      if (!seen.has(def.key)) {
        seen.add(def.key);
        out.push({ key: def.key, visible: def.visible });
      }
    }
    if (!out.some((c) => c.visible) && out.length) {
      out[0].visible = true;
    }
    return out;
  }

  const state = {
    period: "today",
    source: "",
    model: "",
    status: "",
    search: "",
    viewMode: "table",
    metric: "tokens",
    tableColumns: cloneCols(DEFAULT_TABLE_COLUMNS),
    compactColumns: cloneCols(DEFAULT_COMPACT_COLUMNS),
    colConfigMode: "table",
    settings: null,
    data: null,
    loading: false,
    expandedIds: new Set(),
    searchTimer: null
  };

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtTokens(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000_000) return (v / 1_000_000_000).toFixed(2) + "B";
    if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + "M";
    if (v >= 10_000) return (v / 1_000).toFixed(1) + "K";
    return v.toLocaleString("en-US");
  }

  function fmtExact(n) {
    return (Number(n) || 0).toLocaleString("en-US");
  }

  function fmtCost(v, priced = true) {
    if (!priced) return "-";
    const n = Number(v) || 0;
    if (n === 0) return "$0.00";
    if (n < 0.001) return "<$0.001";
    if (n < 0.1) return "$" + n.toFixed(4);
    if (n < 10) return "$" + n.toFixed(3);
    return "$" + n.toFixed(2);
  }

  function fmtDuration(ms) {
    const v = Number(ms) || 0;
    if (v <= 0) return "-";
    if (v < 1000) return `${Math.round(v)}ms`;
    if (v < 60_000) return `${(v / 1000).toFixed(v < 10_000 ? 2 : 1)}s`;
    const m = Math.floor(v / 60_000);
    const s = ((v % 60_000) / 1000).toFixed(0);
    return `${m}m${String(s).padStart(2, "0")}s`;
  }

  function latencyTone(ms) {
    if (!ms || ms <= 0) return "tone-muted";
    if (ms <= 10_000) return "tone-good";
    if (ms <= 30_000) return "tone-warn";
    return "tone-bad";
  }

  function cacheTone(rate) {
    if (rate === null || rate === undefined) return "tone-muted";
    if (rate >= 70) return "tone-good";
    if (rate >= 30) return "tone-warn";
    return "tone-muted";
  }

  function fmtSpeed(speed, isFloor) {
    if (speed === null || speed === undefined || speed <= 0) return "-";
    const rounded = speed >= 100 ? Math.round(speed) : Number(speed.toFixed(1));
    return `${isFloor ? "≥" : ""}${rounded} t/s`;
  }

  function fmtTimeShort(ms, period) {
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return "-";
    const pad = (n) => String(n).padStart(2, "0");
    const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    if (period === "today") return hms;
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
  }

  function fmtTimeFull(ms) {
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return "-";
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function showError(msg) {
    const el = $("error-banner");
    if (!msg) {
      el.hidden = true;
      el.textContent = "";
    } else {
      el.hidden = false;
      el.textContent = msg;
    }
  }

  function setLoading(busy) {
    state.loading = busy;
    $("btn-refresh").classList.toggle("spinning", busy);
    $("btn-refresh").disabled = busy;
  }

  async function workerRequest(name, input) {
    if (!window.orca?.plugin?.request) {
      throw new Error("Orca 插件通信通道不可用");
    }
    return window.orca.plugin.request(name, input);
  }

  function syncToggleButtons(containerId, attr, value) {
    const container = $(containerId);
    if (!container) return;
    for (const btn of container.querySelectorAll("button")) {
      btn.setAttribute("aria-pressed", String(btn.dataset[attr] === value));
    }
  }

  function getColumnsForMode(mode) {
    return mode === "compact" ? state.compactColumns : state.tableColumns;
  }

  function setColumnsForMode(mode, cols) {
    if (mode === "compact") state.compactColumns = cols;
    else state.tableColumns = cols;
  }

  function persistColumnPrefs() {
    void workerRequest("agy.savePref", {
      tableColumns: state.tableColumns,
      compactColumns: state.compactColumns
    }).catch(() => {});
  }

  function moveColumnItem(mode, fromKey, toKey, placeAfter) {
    const list = getColumnsForMode(mode);
    const fromIdx = list.findIndex((c) => c.key === fromKey);
    const toIdx = list.findIndex((c) => c.key === toKey);
    if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return false;
    const next = list.slice();
    const [moved] = next.splice(fromIdx, 1);
    let insertIdx = next.findIndex((c) => c.key === toKey);
    if (placeAfter) insertIdx += 1;
    next.splice(insertIdx, 0, moved);
    setColumnsForMode(mode, next);
    persistColumnPrefs();
    return true;
  }

  function stepColumnItem(mode, key, delta) {
    const list = getColumnsForMode(mode);
    const idx = list.findIndex((c) => c.key === key);
    const targetIdx = idx + delta;
    if (idx === -1 || targetIdx < 0 || targetIdx >= list.length) return false;
    const next = list.slice();
    const [moved] = next.splice(idx, 1);
    next.splice(targetIdx, 0, moved);
    setColumnsForMode(mode, next);
    persistColumnPrefs();
    return true;
  }

  function toggleColumnVisible(mode, key, visible) {
    const list = getColumnsForMode(mode);
    const visibleCount = list.filter((c) => c.visible).length;
    if (!visible && visibleCount <= 1) return false;
    const next = list.map((c) => (c.key === key ? { ...c, visible } : c));
    setColumnsForMode(mode, next);
    persistColumnPrefs();
    return true;
  }

  function renderTableCell(key, r, period) {
    const st = STATUS_META[r.status] || STATUS_META.succeeded;
    const hitText = r.cacheHitRate !== null ? `${r.cacheHitRate}%` : "-";
    const slotHtml = r.slotId
      ? `<span class="slot-tag" title="Orca 槽位 ${esc(r.slotId)}">${esc(r.slotId.slice(0, 6))}</span>`
      : "";
    const inSub = r.cacheRead > 0 ? `<span class="sub-val">新 ${fmtTokens(r.input)} · 缓 ${fmtTokens(r.cacheRead)}</span>` : "";
    const outSub = r.thinking > 0 ? `<span class="sub-val">思 ${fmtTokens(r.thinking)}</span>` : "";

    switch (key) {
      case "time":
        return `<td title="${esc(fmtTimeFull(r.timeMs))}">${esc(fmtTimeShort(r.timeMs, period))}</td>`;
      case "agent":
        return `<td><span class="agent-pill ${esc(r.sourceKind)}">${esc(r.agent)}</span>${slotHtml}</td>`;
      case "requestedModel":
        return `<td title="${esc(r.requestedModel)}">${esc(r.requestedModel)}</td>`;
      case "providerAccount":
        return `<td title="${esc(r.providerAccount)}">${esc(r.providerAccount)}</td>`;
      case "actualModel":
        return `<td class="mono" title="${esc(r.actualModel || "-")}">${esc(r.actualModel || "-")}</td>`;
      case "input":
        return `<td class="num" title="未缓存 ${fmtExact(r.input)} + 缓存读 ${fmtExact(r.cacheRead)} = 总输入 ${fmtExact(r.totalInput)}">${fmtTokens(r.totalInput)}${inSub}</td>`;
      case "output":
        return `<td class="num" title="输出 ${fmtExact(r.output)}${r.thinking ? `（思考 ${fmtExact(r.thinking)}）` : ""}">${fmtTokens(r.output)}${outSub}</td>`;
      case "cacheHitRate":
        return `<td class="num ${cacheTone(r.cacheHitRate)}">${hitText}</td>`;
      case "cost":
        return `<td class="num tone-good" title="本地参考估算价">${fmtCost(r.cost, r.priced)}</td>`;
      case "ttft":
        return `<td class="num ${latencyTone(r.ttftMs)}">${fmtDuration(r.ttftMs)}</td>`;
      case "duration":
        return `<td class="num ${latencyTone(r.durationMs)}">${fmtDuration(r.durationMs)}</td>`;
      case "speed":
        return `<td class="num">${fmtSpeed(r.speed, r.speedIsFloor)}</td>`;
      case "status":
        return `<td><span class="status-badge ${st.cls}" title="${esc(r.error || st.label)}"><span class="status-dot"></span>${st.label}</span></td>`;
      default:
        return "<td>-</td>";
    }
  }

  function renderCompactField(key, r, period, isLead) {
    const st = STATUS_META[r.status] || STATUS_META.succeeded;
    const hitText = r.cacheHitRate !== null ? `${r.cacheHitRate}%` : "-";
    const leadCls = isLead ? " compact-lead" : "";

    switch (key) {
      case "time":
        return `<span class="compact-field${leadCls} tone-muted" title="时间: ${esc(fmtTimeFull(r.timeMs))}">${esc(fmtTimeShort(r.timeMs, period))}</span>`;
      case "agent":
        return `<span class="compact-field${leadCls}"><span class="agent-pill ${esc(r.sourceKind)}">${esc(r.agent)}</span>${r.slotId ? `<span class="slot-tag">${esc(r.slotId.slice(0, 6))}</span>` : ""}</span>`;
      case "requestedModel":
        return `<span class="compact-field${leadCls}" title="请求模型: ${esc(r.requestedModel)}">${isLead ? "" : '<span class="compact-field-k">请求</span>'}${esc(r.requestedModel)}</span>`;
      case "providerAccount":
        return `<span class="compact-field${leadCls} tone-muted" title="供应商 · 账号: ${esc(r.providerAccount)}">${esc(r.providerAccount)}</span>`;
      case "actualModel":
        return `<span class="compact-field${leadCls} mono" title="实际模型: ${esc(r.actualModel || r.requestedModel)}">${esc(r.actualModel || r.requestedModel)}</span>`;
      case "input":
        return `<span class="compact-field${leadCls}" title="总输入 ${fmtExact(r.totalInput)}（新 ${fmtExact(r.input)} / 缓 ${fmtExact(r.cacheRead)}）"><span class="compact-field-k">入</span>${fmtTokens(r.totalInput)}</span>`;
      case "output":
        return `<span class="compact-field${leadCls}" title="输出 ${fmtExact(r.output)}${r.thinking ? `（思 ${fmtExact(r.thinking)}）` : ""}"><span class="compact-field-k">出</span>${fmtTokens(r.output)}</span>`;
      case "cacheHitRate":
        return `<span class="compact-field${leadCls} ${cacheTone(r.cacheHitRate)}" title="缓存命中率"><span class="compact-field-k">缓</span>${hitText}</span>`;
      case "cost":
        return `<span class="compact-field${leadCls} tone-good" title="估算费用">${fmtCost(r.cost, r.priced)}</span>`;
      case "ttft":
        return `<span class="compact-field${leadCls} ${latencyTone(r.ttftMs)}" title="首字耗时"><span class="compact-field-k">首</span>${fmtDuration(r.ttftMs)}</span>`;
      case "duration":
        return `<span class="compact-field${leadCls} ${latencyTone(r.durationMs)}" title="总耗时"><span class="compact-field-k">总</span>${fmtDuration(r.durationMs)}</span>`;
      case "speed":
        return `<span class="compact-field${leadCls}" title="输出速度">${fmtSpeed(r.speed, r.speedIsFloor)}</span>`;
      case "status":
        return `<span class="compact-field${leadCls}"><span class="status-badge ${st.cls}" title="${esc(r.error || st.label)}"><span class="status-dot"></span>${st.label}</span></span>`;
      default:
        return "";
    }
  }

  function renderFacets(facets) {
    const sourceSel = $("filter-source");
    const prevSource = state.source;
    const srcOpts = ['<option value="">全部来源</option>'];
    for (const s of facets?.sources || []) {
      srcOpts.push(`<option value="${esc(s.id)}">${esc(s.label)} (${s.count})</option>`);
    }
    sourceSel.innerHTML = srcOpts.join("");
    sourceSel.value = [...sourceSel.options].some((o) => o.value === prevSource) ? prevSource : "";

    const modelSel = $("filter-model");
    const prevModel = state.model;
    const modOpts = ['<option value="">全部模型</option>'];
    for (const m of facets?.models || []) {
      modOpts.push(`<option value="${esc(m.id)}">${esc(m.id)} (${m.count})</option>`);
    }
    modelSel.innerHTML = modOpts.join("");
    modelSel.value = [...modelSel.options].some((o) => o.value === prevModel) ? prevModel : "";
  }

  function renderSummary(data) {
    const s = data.summary;
    const d = data.diagnostics;

    $("slot-badge").textContent = `Orca ${d.orcaSlotCount} 槽位 · ${d.totalDbFiles} 库`;
    $("sync-time").textContent = `更新于 ${fmtTimeShort(data.updatedAt, "today")}`;

    $("kpi-tokens").textContent = fmtTokens(s.totalTokens);
    $("kpi-calls-pill").textContent = `${fmtExact(s.calls)} 次请求`;
    $("kpi-tokens-sub").textContent = `新输入 ${fmtTokens(s.input)} · 缓存读 ${fmtTokens(s.cacheRead)} · 输出 ${fmtTokens(s.output)}`;

    $("kpi-cache").textContent = s.avgCacheHitRate !== null ? `${s.avgCacheHitRate}%` : "-";
    $("kpi-cache-pill").textContent = s.totalInput > 0 ? `总输入 ${fmtTokens(s.totalInput)}` : "-";
    $("kpi-cache-sub").textContent = `缓存读 ${fmtTokens(s.cacheRead)}${s.cacheWrite > 0 ? ` · 缓存写 ${fmtTokens(s.cacheWrite)}` : ""}`;

    $("kpi-cost").textContent = `~${fmtCost(s.cost, true)}`;
    $("kpi-cost-sub").innerHTML =
      `${fmtExact(s.succeeded)} 成功` +
      (s.failed > 0 ? ` · <span class="err">${fmtExact(s.failed)} 失败</span>` : "") +
      (s.canceled > 0 ? ` · ${fmtExact(s.canceled)} 取消` : "") +
      (s.active > 0 ? ` · ${fmtExact(s.active)} 进行中` : "");

    $("kpi-speed").textContent = s.avgSpeed !== null ? `${s.avgSpeed} tok/s` : "-";
    $("kpi-timed-pill").textContent = `${fmtExact(s.timedCalls)} 次有效计时`;
    $("kpi-latency-sub").textContent = `均首字 ${fmtDuration(s.avgTtftMs)} · 均耗时 ${fmtDuration(s.avgDurationMs)}`;
  }

  function renderChart(data) {
    const plot = $("chart-plot");
    const chips = $("model-chips");
    const series = data.series || [];
    const byModel = data.byModel || [];
    const metric = state.metric;

    const topModels = byModel.slice(0, 6).map((m) => m.id);
    const colorMap = new Map();
    topModels.forEach((id, i) => colorMap.set(id, PALETTE[i % PALETTE.length]));
    const otherColor = PALETTE[PALETTE.length - 1];

    const values = series.map((b) => (metric === "cost" ? b.cost : metric === "calls" ? b.calls : b.tokens));
    const maxVal = Math.max(...values, 0);

    if (!series.length || maxVal <= 0) {
      plot.innerHTML = '<div class="empty-box" style="padding:14px 0">当前筛选范围内暂无趋势数据</div>';
    } else {
      const W = 560;
      const H = 128;
      const padL = 44;
      const padR = 8;
      const padT = 10;
      const padB = 22;
      const chartW = W - padL - padR;
      const chartH = H - padT - padB;
      const slotW = chartW / Math.max(series.length, 1);
      const barW = Math.max(4, Math.min(28, slotW * 0.68));

      const fmtY = (v) => (metric === "cost" ? fmtCost(v) : metric === "calls" ? String(Math.round(v)) : fmtTokens(v));
      const gridLines = [0, 0.5, 1]
        .map((ratio) => {
          const y = padT + chartH * (1 - ratio);
          return `<line class="grid-line" x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"></line>` +
            `<text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end">${esc(fmtY(maxVal * ratio))}</text>`;
        })
        .join("");

      const labelStep = Math.max(1, Math.ceil(series.length / 8));
      const bars = series
        .map((b, idx) => {
          const x = padL + idx * slotW + (slotW - barW) / 2;
          let yCursor = padT + chartH;
          const segments = [];
          const modelEntries = Object.entries(b.byModel || {});
          let otherVal = 0;

          for (const mId of topModels) {
            const entry = b.byModel?.[mId];
            if (!entry) continue;
            const v = metric === "cost" ? entry.cost : metric === "calls" ? entry.calls : entry.tokens;
            if (v <= 0) continue;
            const h = Math.max(1, (v / maxVal) * chartH);
            yCursor -= h;
            segments.push(
              `<rect x="${x.toFixed(1)}" y="${yCursor.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${colorMap.get(mId)}"><title>${esc(b.label)} · ${esc(mId)}: ${esc(fmtY(v))}</title></rect>`
            );
          }

          for (const [mId, entry] of modelEntries) {
            if (colorMap.has(mId)) continue;
            otherVal += metric === "cost" ? entry.cost : metric === "calls" ? entry.calls : entry.tokens;
          }
          if (otherVal > 0) {
            const h = Math.max(1, (otherVal / maxVal) * chartH);
            yCursor -= h;
            segments.push(
              `<rect x="${x.toFixed(1)}" y="${yCursor.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${otherColor}"><title>${esc(b.label)} · 其他模型: ${esc(fmtY(otherVal))}</title></rect>`
            );
          }

          const showLabel = idx % labelStep === 0 || idx === series.length - 1;
          const xLabel = showLabel
            ? `<text x="${(x + barW / 2).toFixed(1)}" y="${H - 5}" text-anchor="middle">${esc(b.label)}</text>`
            : "";
          return segments.join("") + xLabel;
        })
        .join("");

      plot.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${gridLines}${bars}</svg>`;
    }

    if (!byModel.length) {
      chips.innerHTML = "";
      return;
    }

    chips.innerHTML = byModel
      .slice(0, 8)
      .map((m) => {
        const color = colorMap.get(m.id) || otherColor;
        const valText =
          metric === "cost"
            ? fmtCost(m.cost)
            : metric === "calls"
              ? `${m.calls} 次`
              : fmtTokens(m.tokens);
        const hitText = m.cacheHitRate !== null ? ` · 缓存 ${m.cacheHitRate}%` : "";
        return `<button type="button" class="model-chip" data-model-pick="${esc(m.id)}" title="点击筛选模型: ${esc(m.id)}">
          <span class="swatch" style="background:${color}"></span>
          <span>${esc(m.id)}</span>
          <span class="chip-meta">${esc(valText)} · ${m.calls}次${esc(hitText)}</span>
        </button>`;
      })
      .join("");
  }

  function renderDetailMarkup(r) {
    return `<div class="detail-grid">
      <div class="detail-item"><span>完整时间</span><strong>${esc(fmtTimeFull(r.timeMs))}</strong></div>
      <div class="detail-item"><span>AGENT / 槽位</span><strong>${esc(r.agent)}${r.slotId ? ` · <span class="mono">${esc(r.slotId)}</span>` : ""}</strong></div>
      <div class="detail-item"><span>请求模型 / 实际模型</span><strong>${esc(r.requestedModel)} → <span class="mono">${esc(r.actualModel || "-")}</span></strong></div>
      <div class="detail-item"><span>供应商 · 账号</span><strong>${esc(r.providerAccount)}</strong></div>
      <div class="detail-item"><span>输入明细</span><strong>总 ${fmtExact(r.totalInput)}（未缓存 ${fmtExact(r.input)} / 缓存读 ${fmtExact(r.cacheRead)}${r.cacheWrite ? ` / 缓存写 ${fmtExact(r.cacheWrite)}` : ""}）</strong></div>
      <div class="detail-item"><span>输出明细</span><strong>总 ${fmtExact(r.output)}${r.thinking ? `（思考 ${fmtExact(r.thinking)} / 正文 ${fmtExact(r.textTokens)}）` : ""}</strong></div>
      <div class="detail-item"><span>延迟与速度</span><strong>首字 ${fmtDuration(r.ttftMs)} · 流式 ${fmtDuration(r.streamMs)} · 总耗时 ${fmtDuration(r.durationMs)} · ${fmtSpeed(r.speed, r.speedIsFloor)}</strong></div>
      <div class="detail-item"><span>估算费用 / 上下文</span><strong>${r.priced ? "~" + fmtCost(r.cost, true) : "未定价"}${r.contextUsed ? ` · 上下文 ${fmtTokens(r.contextUsed)} / ${fmtTokens(r.contextLimit)}` : ""}</strong></div>
      ${r.sessionTitle ? `<div class="detail-item"><span>会话标题</span><strong>${esc(r.sessionTitle)}</strong></div>` : ""}
      <div class="detail-item"><span>请求 ID / 会话 DB</span><strong class="mono">${esc(r.id)} (${esc(r.dbFile)})</strong></div>
      ${r.error ? `<div class="detail-error">错误详情: ${esc(r.error)}</div>` : ""}
    </div>`;
  }

  function renderLedger(data) {
    const container = $("ledger-container");
    const rows = data.rows || [];
    const total = data.totalFilteredRows ?? rows.length;
    $("ledger-count").textContent =
      total > rows.length
        ? `显示最新 ${rows.length} / 共 ${fmtExact(total)} 条`
        : `共 ${fmtExact(rows.length)} 条记录`;

    $("ledger-tip").textContent =
      state.viewMode === "table"
        ? "点击行展开详情 · 可拖动表头调序"
        : "点击行展开详情 · 点击右侧「列配置」调整显示项";

    if (!rows.length) {
      container.innerHTML = '<div class="empty-box">所选时间与筛选条件下暂无 Antigravity 请求记录</div>';
      return;
    }

    if (state.viewMode === "compact") {
      const visibleCols = state.compactColumns.filter((c) => c.visible);
      container.innerHTML = `<div class="compact-list">${rows
        .map((r) => {
          const isOpen = state.expandedIds.has(r.id) ? " open" : "";
          const fieldsHtml = visibleCols
            .map((col, idx) => renderCompactField(col.key, r, data.period, idx === 0))
            .join("");
          return `<details class="compact-row" data-row-id="${esc(r.id)}"${isOpen}>
            <summary>
              <div class="compact-fields">${fieldsHtml}</div>
            </summary>
            <div class="compact-detail">${renderDetailMarkup(r)}</div>
          </details>`;
        })
        .join("")}</div>`;
      return;
    }

    // Dynamic customizable table view
    const visibleCols = state.tableColumns.filter((c) => c.visible);
    const minWidth = visibleCols.reduce((sum, c) => sum + (COLUMN_BY_KEY.get(c.key)?.minW || 80), 0);

    const headHtml = visibleCols
      .map((col) => {
        const def = COLUMN_BY_KEY.get(col.key);
        const cls = def?.align === "num" ? ' class="num"' : "";
        return `<th${cls} draggable="true" data-col-key="${esc(col.key)}" title="拖动调整列顺序">${esc(def?.label || col.key)}</th>`;
      })
      .join("");

    const bodyHtml = rows
      .map((r) => {
        const expanded = state.expandedIds.has(r.id);
        const cellsHtml = visibleCols.map((col) => renderTableCell(col.key, r, data.period)).join("");
        const mainTr = `<tr class="data-row${expanded ? " expanded" : ""}" data-row-id="${esc(r.id)}">${cellsHtml}</tr>`;
        if (!expanded) return mainTr;
        return (
          mainTr +
          `<tr class="detail-row"><td colspan="${visibleCols.length}">${renderDetailMarkup(r)}</td></tr>`
        );
      })
      .join("");

    container.innerHTML = `<div class="table-scroll">
      <table class="agy-table" style="min-width:${minWidth}px">
        <thead><tr>${headHtml}</tr></thead>
        <tbody>${bodyHtml}</tbody>
      </table>
    </div>`;
  }

  function renderColumnsDialogList() {
    const mode = state.colConfigMode;
    const list = getColumnsForMode(mode);
    const visibleCount = list.filter((c) => c.visible).length;
    syncToggleButtons("col-mode-toggle", "colMode", mode);
    $("col-visible-count").textContent = `已显示 ${visibleCount} / ${list.length} 项`;

    $("col-config-list").innerHTML = list
      .map((item, idx) => {
        const def = COLUMN_BY_KEY.get(item.key);
        if (!def) return "";
        const disableUncheck = item.visible && visibleCount <= 1;
        return `<li class="col-item${item.visible ? "" : " is-hidden"}" draggable="true" data-col-key="${esc(item.key)}">
          <span class="col-handle" title="按住拖动排序" aria-hidden="true">⋮⋮</span>
          <label class="col-check">
            <input type="checkbox" data-col-toggle="${esc(item.key)}"${item.visible ? " checked" : ""}${disableUncheck ? " disabled" : ""}>
            <span class="col-name">${esc(def.label)}</span>
            <span class="col-desc">${esc(def.desc)}</span>
          </label>
          <span class="col-move-btns">
            <button type="button" class="col-move-btn" data-col-move="-1" data-col-key="${esc(item.key)}" title="上移"${idx === 0 ? " disabled" : ""}>↑</button>
            <button type="button" class="col-move-btn" data-col-move="1" data-col-key="${esc(item.key)}" title="下移"${idx === list.length - 1 ? " disabled" : ""}>↓</button>
          </span>
        </li>`;
      })
      .join("");
  }

  function openColumnsDialog() {
    state.colConfigMode = state.viewMode === "compact" ? "compact" : "table";
    renderColumnsDialogList();
    $("columns-dialog").showModal();
  }

  function renderAll() {
    if (!state.data) return;
    renderFacets(state.data.facets);
    renderSummary(state.data);
    renderChart(state.data);
    renderLedger(state.data);
  }

  async function refresh(force = false) {
    setLoading(true);
    try {
      const res = await workerRequest("agy.read", {
        period: state.period,
        source: state.source,
        model: state.model,
        status: state.status,
        search: state.search,
        limit: 250,
        force
      });
      state.data = res;
      showError("");
      renderAll();
    } catch (err) {
      showError(err?.message || "读取 Antigravity 本地会话数据失败");
    } finally {
      setLoading(false);
    }
  }

  function openSettingsDialog() {
    const s = state.settings || {};
    $("set-scan-orca").checked = s.scanOrcaSessions !== false;
    $("set-scan-cli").checked = s.scanDefaultCli !== false;
    $("set-scan-desktop").checked = s.scanDesktopApp !== false;
    $("set-status-cost").checked = s.statusShowCost === true;
    $("set-interval").value = String(s.statusInterval || 10);
    $("set-extra-dirs").value = s.extraScanDirs || "";
    $("set-pricing").value = s.customPricing || "{}";
    $("dlg-error").hidden = true;
    $("settings-dialog").showModal();
  }

  async function exportCsv() {
    try {
      const file = await workerRequest("agy.export", {
        format: "csv",
        period: state.period,
        source: state.source,
        model: state.model,
        status: state.status,
        search: state.search
      });
      if (window.orca?.files?.saveAs) {
        await window.orca.files.saveAs({
          suggestedName: file.filename,
          mimeType: file.mimeType,
          data: file.content
        });
      } else {
        const blob = new Blob([file.content], { type: file.mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = file.filename;
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      showError(`导出失败: ${err?.message || String(err)}`);
    }
  }

  function bindTableHeaderDrag() {
    const container = $("ledger-container");
    let dragKey = "";

    const clearDropMarks = () => {
      for (const th of container.querySelectorAll("th.drop-before, th.drop-after, th.dragging")) {
        th.classList.remove("drop-before", "drop-after", "dragging");
      }
    };

    container.addEventListener("dragstart", (e) => {
      const th = e.target.closest("th[data-col-key]");
      if (!th) return;
      dragKey = th.dataset.colKey;
      th.classList.add("dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", dragKey);
      }
    });

    container.addEventListener("dragover", (e) => {
      if (!dragKey) return;
      const th = e.target.closest("th[data-col-key]");
      if (!th || th.dataset.colKey === dragKey) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      for (const el of container.querySelectorAll("th.drop-before, th.drop-after")) {
        if (el !== th) el.classList.remove("drop-before", "drop-after");
      }
      const rect = th.getBoundingClientRect();
      const after = e.clientX > rect.left + rect.width / 2;
      th.classList.toggle("drop-after", after);
      th.classList.toggle("drop-before", !after);
    });

    container.addEventListener("drop", (e) => {
      if (!dragKey) return;
      const th = e.target.closest("th[data-col-key]");
      if (!th || th.dataset.colKey === dragKey) {
        clearDropMarks();
        dragKey = "";
        return;
      }
      e.preventDefault();
      const rect = th.getBoundingClientRect();
      const after = e.clientX > rect.left + rect.width / 2;
      const moved = moveColumnItem("table", dragKey, th.dataset.colKey, after);
      clearDropMarks();
      dragKey = "";
      if (moved && state.data) renderLedger(state.data);
    });

    container.addEventListener("dragend", () => {
      clearDropMarks();
      dragKey = "";
    });
  }

  function bindColumnsDialog() {
    const listEl = $("col-config-list");
    let dragKey = "";

    const clearDropMarks = () => {
      for (const li of listEl.querySelectorAll(".drop-before, .drop-after, .dragging")) {
        li.classList.remove("drop-before", "drop-after", "dragging");
      }
    };

    $("btn-columns").addEventListener("click", () => openColumnsDialog());
    $("col-dlg-close").addEventListener("click", () => $("columns-dialog").close());
    $("col-dlg-done").addEventListener("click", () => $("columns-dialog").close());

    $("col-mode-toggle").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-col-mode]");
      if (!btn || btn.dataset.colMode === state.colConfigMode) return;
      state.colConfigMode = btn.dataset.colMode;
      renderColumnsDialogList();
    });

    $("col-select-all").addEventListener("click", () => {
      const mode = state.colConfigMode;
      const next = getColumnsForMode(mode).map((c) => ({ ...c, visible: true }));
      setColumnsForMode(mode, next);
      persistColumnPrefs();
      renderColumnsDialogList();
      if (state.data && state.viewMode === mode) renderLedger(state.data);
    });

    $("col-reset").addEventListener("click", () => {
      const mode = state.colConfigMode;
      setColumnsForMode(
        mode,
        cloneCols(mode === "compact" ? DEFAULT_COMPACT_COLUMNS : DEFAULT_TABLE_COLUMNS)
      );
      persistColumnPrefs();
      renderColumnsDialogList();
      if (state.data && state.viewMode === mode) renderLedger(state.data);
    });

    listEl.addEventListener("change", (e) => {
      const cb = e.target.closest("input[data-col-toggle]");
      if (!cb) return;
      const key = cb.dataset.colToggle;
      const ok = toggleColumnVisible(state.colConfigMode, key, cb.checked);
      if (!ok) {
        cb.checked = true;
        return;
      }
      renderColumnsDialogList();
      if (state.data && state.viewMode === state.colConfigMode) renderLedger(state.data);
    });

    listEl.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-col-move]");
      if (!btn) return;
      const delta = Number(btn.dataset.colMove);
      const key = btn.dataset.colKey;
      if (stepColumnItem(state.colConfigMode, key, delta)) {
        renderColumnsDialogList();
        if (state.data && state.viewMode === state.colConfigMode) renderLedger(state.data);
      }
    });

    listEl.addEventListener("dragstart", (e) => {
      const li = e.target.closest("li.col-item[data-col-key]");
      if (!li) return;
      dragKey = li.dataset.colKey;
      li.classList.add("dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", dragKey);
      }
    });

    listEl.addEventListener("dragover", (e) => {
      if (!dragKey) return;
      const li = e.target.closest("li.col-item[data-col-key]");
      if (!li || li.dataset.colKey === dragKey) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      for (const el of listEl.querySelectorAll(".drop-before, .drop-after")) {
        if (el !== li) el.classList.remove("drop-before", "drop-after");
      }
      const rect = li.getBoundingClientRect();
      const after = e.clientY > rect.top + rect.height / 2;
      li.classList.toggle("drop-after", after);
      li.classList.toggle("drop-before", !after);
    });

    listEl.addEventListener("drop", (e) => {
      if (!dragKey) return;
      const li = e.target.closest("li.col-item[data-col-key]");
      if (!li || li.dataset.colKey === dragKey) {
        clearDropMarks();
        dragKey = "";
        return;
      }
      e.preventDefault();
      const rect = li.getBoundingClientRect();
      const after = e.clientY > rect.top + rect.height / 2;
      const moved = moveColumnItem(state.colConfigMode, dragKey, li.dataset.colKey, after);
      clearDropMarks();
      dragKey = "";
      if (moved) {
        renderColumnsDialogList();
        if (state.data && state.viewMode === state.colConfigMode) renderLedger(state.data);
      }
    });

    listEl.addEventListener("dragend", () => {
      clearDropMarks();
      dragKey = "";
    });
  }

  function bindEvents() {
    bindTableHeaderDrag();
    bindColumnsDialog();

    $("period-toggle").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-period]");
      if (!btn || btn.dataset.period === state.period) return;
      state.period = btn.dataset.period;
      syncToggleButtons("period-toggle", "period", state.period);
      void workerRequest("agy.savePref", { period: state.period }).catch(() => {});
      void refresh(false);
    });

    $("view-toggle").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-view]");
      if (!btn || btn.dataset.view === state.viewMode) return;
      state.viewMode = btn.dataset.view;
      syncToggleButtons("view-toggle", "view", state.viewMode);
      void workerRequest("agy.savePref", { viewMode: state.viewMode }).catch(() => {});
      if (state.data) renderLedger(state.data);
    });

    $("metric-toggle").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-metric]");
      if (!btn || btn.dataset.metric === state.metric) return;
      state.metric = btn.dataset.metric;
      syncToggleButtons("metric-toggle", "metric", state.metric);
      void workerRequest("agy.savePref", { metric: state.metric }).catch(() => {});
      if (state.data) renderChart(state.data);
    });

    $("filter-source").addEventListener("change", (e) => {
      state.source = e.target.value;
      void refresh(false);
    });
    $("filter-model").addEventListener("change", (e) => {
      state.model = e.target.value;
      void refresh(false);
    });
    $("filter-status").addEventListener("change", (e) => {
      state.status = e.target.value;
      void refresh(false);
    });
    $("filter-search").addEventListener("input", (e) => {
      state.search = e.target.value;
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => void refresh(false), 180);
    });

    $("model-chips").addEventListener("click", (e) => {
      const chip = e.target.closest("button[data-model-pick]");
      if (!chip) return;
      const picked = chip.dataset.modelPick;
      state.model = state.model === picked ? "" : picked;
      $("filter-model").value = state.model;
      void refresh(false);
    });

    $("ledger-container").addEventListener("click", (e) => {
      const tr = e.target.closest("tr.data-row[data-row-id]");
      if (!tr) return;
      const id = tr.dataset.rowId;
      if (state.expandedIds.has(id)) state.expandedIds.delete(id);
      else state.expandedIds.add(id);
      if (state.data) renderLedger(state.data);
    });

    $("ledger-container").addEventListener(
      "toggle",
      (e) => {
        const det = e.target.closest("details.compact-row[data-row-id]");
        if (!det) return;
        const id = det.dataset.rowId;
        if (det.open) state.expandedIds.add(id);
        else state.expandedIds.delete(id);
      },
      true
    );

    $("btn-refresh").addEventListener("click", () => void refresh(true));
    $("btn-export").addEventListener("click", () => void exportCsv());
    $("btn-settings").addEventListener("click", () => openSettingsDialog());
    $("dlg-close").addEventListener("click", () => $("settings-dialog").close());
    $("dlg-cancel").addEventListener("click", () => $("settings-dialog").close());

    $("settings-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("dlg-error");
      errEl.hidden = true;
      $("dlg-save").disabled = true;
      try {
        const res = await workerRequest("agy.saveSettings", {
          scanOrcaSessions: $("set-scan-orca").checked,
          scanDefaultCli: $("set-scan-cli").checked,
          scanDesktopApp: $("set-scan-desktop").checked,
          statusShowCost: $("set-status-cost").checked,
          statusInterval: Number($("set-interval").value),
          extraScanDirs: $("set-extra-dirs").value,
          customPricing: $("set-pricing").value
        });
        state.settings = res.settings;
        $("settings-dialog").close();
        await refresh(true);
      } catch (err) {
        errEl.textContent = err?.message || "保存失败";
        errEl.hidden = false;
      } finally {
        $("dlg-save").disabled = false;
      }
    });

    if (window.orca?.plugin?.on) {
      window.orca.plugin.on("agy.tick", () => {
        if (!state.loading && !document.hidden) {
          void refresh(false);
        }
      });
      window.orca.plugin.on("agy.changed", async () => {
        try {
          const cfg = await workerRequest("agy.config");
          state.settings = cfg.settings;
        } catch {
          // ignore
        }
        void refresh(true);
      });
    }
  }

  async function init() {
    bindEvents();
    try {
      const cfg = await workerRequest("agy.config");
      state.settings = cfg.settings;
      if (cfg.prefs?.viewMode === "compact" || cfg.prefs?.viewMode === "table") {
        state.viewMode = cfg.prefs.viewMode;
        syncToggleButtons("view-toggle", "view", state.viewMode);
      }
      if (["today", "7d", "30d", "all"].includes(cfg.prefs?.period)) {
        state.period = cfg.prefs.period;
        syncToggleButtons("period-toggle", "period", state.period);
      }
      if (["tokens", "cost", "calls"].includes(cfg.prefs?.metric)) {
        state.metric = cfg.prefs.metric;
        syncToggleButtons("metric-toggle", "metric", state.metric);
      }
      state.tableColumns = normalizeColumns(cfg.prefs?.tableColumns, DEFAULT_TABLE_COLUMNS);
      state.compactColumns = normalizeColumns(cfg.prefs?.compactColumns, DEFAULT_COMPACT_COLUMNS);
    } catch (err) {
      showError(err?.message || "初始化插件配置失败");
    }
    await refresh(true);
  }

  void init();
})();
