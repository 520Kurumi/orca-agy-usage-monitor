import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  parseErrorDetails,
  parseGenMetadata,
  parseStepMetadata
} from "./protobuf.mjs";
import {
  calcCacheHitRate,
  calcOutputSpeed,
  estimateCostUsd,
  parseCustomPricing,
  totalPromptTokens
} from "./pricing.mjs";

const MAX_CACHE_ENTRIES = 500;

/**
 * Resolve default cross-platform Orca `agy-sessions` root directory.
 */
export function resolveOrcaAgySessionsDir(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "orca", "agy-sessions");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "orca", "agy-sessions");
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(configHome, "orca", "agy-sessions");
}

/**
 * Resolve default `~/.gemini` directory.
 */
export function resolveGeminiDir(env = process.env, home = os.homedir()) {
  if (env.GEMINI_DIR && env.GEMINI_DIR.trim()) {
    return path.resolve(env.GEMINI_DIR.trim());
  }
  return path.join(home, ".gemini");
}

/**
 * Resolve default cross-platform Antigravity Desktop data directory (for `app_storage.json`).
 */
export function resolveAntigravityAppDir(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "Antigravity");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Antigravity");
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(configHome, "Antigravity");
}

function readEmailFromLogFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(24 * 1024);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return null;
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const match = text.match(/applyAuthResult:\s*email=([^\s,]+)(?:,\s*authMethod=([^\s,]+))?(?:,\s*quotaProject=([^\s,\r\n]*))?/);
    if (!match || !match[1]) return null;
    return {
      email: match[1].trim(),
      authMethod: (match[2] || "").trim(),
      quotaProject: (match[3] || "").trim()
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* noop */ }
    }
  }
}

/**
 * Read Antigravity's actual logged-in account from a specific slot/appDataDir's logs.
 * Returns `{ email, authMethod, quotaProject }` or `null`.
 */
export function readSlotAntigravityAccount(appDataDir) {
  if (!appDataDir) return null;

  // 1. Check newest logs inside `<appDataDir>/log/` (acp-server-*.log / cli-*.log)
  const logDir = path.join(appDataDir, "log");
  if (fs.existsSync(logDir)) {
    const entries = safeReadDir(logDir)
      .filter((ent) => (ent.isFile() || ent.isSymbolicLink()) && ent.name.endsWith(".log"))
      .map((ent) => {
        const full = path.join(logDir, ent.name);
        const st = safeStat(full);
        return st ? { full, mtimeMs: st.mtimeMs } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const item of entries.slice(0, 8)) {
      const found = readEmailFromLogFile(item.full);
      if (found?.email) return found;
    }
  }

  // 2. Check `<appDataDir>/cli.log` directly
  const cliLog = path.join(appDataDir, "cli.log");
  if (fs.existsSync(cliLog)) {
    const found = readEmailFromLogFile(cliLog);
    if (found?.email) return found;
  }

  return null;
}

/**
 * Read global Antigravity account fallback from Antigravity's own `app_storage.json`
 * or `~/.gemini/antigravity-cli` logs. Never reads Gemini CLI's `google_accounts.json`.
 */
export function readAntigravityAccountFallback(config = {}) {
  const {
    platform = process.platform,
    env = process.env,
    home = os.homedir(),
    geminiDir = resolveGeminiDir(env, home)
  } = config;

  // 1. Antigravity Desktop `app_storage.json` -> `agy.onboarding.lastLoginUsername`
  try {
    const appDir = resolveAntigravityAppDir(platform, env, home);
    const storagePath = path.join(appDir, "app_storage.json");
    if (fs.existsSync(storagePath)) {
      const parsed = JSON.parse(fs.readFileSync(storagePath, "utf8"));
      const username = parsed?.["agy.onboarding.lastLoginUsername"];
      if (typeof username === "string" && username.trim()) {
        return { email: username.trim(), authMethod: "", quotaProject: "" };
      }
    }
  } catch {
    // Ignore missing or unreadable app_storage.json
  }

  // 2. Fallback to `~/.gemini/antigravity-cli` logs
  const cliAccount = readSlotAntigravityAccount(path.join(geminiDir, "antigravity-cli"));
  if (cliAccount?.email) return cliAccount;

  return { email: "", authMethod: "", quotaProject: "" };
}

function safeReadDir(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function listDbFilesInConversations(convDir) {
  const entries = safeReadDir(convDir);
  const files = [];
  for (const ent of entries) {
    if (!ent.isFile() && !ent.isSymbolicLink()) continue;
    if (!ent.name.endsWith(".db")) continue;
    files.push(path.join(convDir, ent.name));
  }
  return files;
}

/**
 * Expand a root path into concrete `{ sourceKind, sourceLabel, slotId, appDataDir, conversationsDir, dbFiles }` targets.
 */
function expandTargetDir(rootPath, sourceKind, sourceLabel) {
  const targets = [];
  const resolved = path.resolve(rootPath);
  if (!fs.existsSync(resolved)) return targets;

  // Case 1: Path is directly a `conversations` directory containing `.db` files
  if (path.basename(resolved) === "conversations") {
    const dbFiles = listDbFilesInConversations(resolved);
    targets.push({
      sourceKind,
      sourceLabel,
      slotId: path.basename(path.dirname(resolved)),
      appDataDir: path.dirname(resolved),
      conversationsDir: resolved,
      dbFiles
    });
    return targets;
  }

  // Case 2: Path is an app-data directory containing `conversations/`
  const directConv = path.join(resolved, "conversations");
  if (fs.existsSync(directConv) && safeStat(directConv)?.isDirectory()) {
    targets.push({
      sourceKind,
      sourceLabel,
      slotId: sourceKind === "orca" ? path.basename(resolved) : "",
      appDataDir: resolved,
      conversationsDir: directConv,
      dbFiles: listDbFilesInConversations(directConv)
    });
    return targets;
  }

  // Case 3: Path is a parent directory containing slot subdirectories (e.g. `orca/agy-sessions/`)
  for (const ent of safeReadDir(resolved)) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const childDir = path.join(resolved, ent.name);
    const childConv = path.join(childDir, "conversations");
    if (fs.existsSync(childConv) && safeStat(childConv)?.isDirectory()) {
      targets.push({
        sourceKind,
        sourceLabel,
        slotId: ent.name,
        appDataDir: childDir,
        conversationsDir: childConv,
        dbFiles: listDbFilesInConversations(childConv)
      });
    }
  }

  return targets;
}

export function discoverTargets(config = {}) {
  const {
    scanOrcaSessions = true,
    scanDefaultCli = true,
    scanDesktopApp = true,
    extraScanDirs = "",
    platform = process.platform,
    env = process.env,
    home = os.homedir()
  } = config;

  const geminiDir = resolveGeminiDir(env, home);
  const orcaSessionsDir = resolveOrcaAgySessionsDir(platform, env, home);
  const roots = [];

  if (scanOrcaSessions) {
    roots.push({ dir: orcaSessionsDir, kind: "orca", label: "Antigravity (Orca)" });
  }
  if (scanDefaultCli) {
    roots.push({ dir: path.join(geminiDir, "antigravity-cli"), kind: "cli", label: "Antigravity CLI" });
  }
  if (scanDesktopApp) {
    roots.push({ dir: path.join(geminiDir, "antigravity"), kind: "desktop", label: "Antigravity IDE" });
  }

  if (typeof extraScanDirs === "string" && extraScanDirs.trim()) {
    for (const rawLine of extraScanDirs.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const expanded = trimmed.startsWith("~/") || trimmed === "~"
        ? path.join(home, trimmed.slice(1))
        : trimmed;
      roots.push({ dir: expanded, kind: "custom", label: "Antigravity (Custom)" });
    }
  }

  const seenConvDirs = new Set();
  const targets = [];
  const scannedRoots = [];

  for (const root of roots) {
    const exists = fs.existsSync(root.dir);
    const found = exists ? expandTargetDir(root.dir, root.kind, root.label) : [];
    let dbCount = 0;
    let slotCount = 0;
    for (const t of found) {
      let canonical = t.conversationsDir;
      try {
        canonical = fs.realpathSync(t.conversationsDir);
      } catch {
        // fallback to resolved path
      }
      if (seenConvDirs.has(canonical)) continue;
      seenConvDirs.add(canonical);
      targets.push(t);
      dbCount += t.dbFiles.length;
      slotCount += 1;
    }
    scannedRoots.push({
      dir: root.dir,
      kind: root.kind,
      label: root.label,
      exists,
      slotCount,
      dbCount
    });
  }

  return { targets, scannedRoots, geminiDir, orcaSessionsDir };
}

function inferProviderName(providerEnum, actualModel, requestedModel, responseId, authMethod = "") {
  const model = (actualModel || requestedModel || "").toLowerCase();
  if (authMethod === "enterprise") {
    return "Antigravity Enterprise";
  }
  if (providerEnum === 26 || responseId?.startsWith("req_vrtx_") || model.includes("claude")) {
    return "Antigravity (Vertex)";
  }
  if (providerEnum === 24 || model.includes("gemini")) {
    return "Antigravity";
  }
  return "Antigravity";
}

function resolveStepStatus(primaryStep, linkedSteps, hasUsage) {
  if (primaryStep) {
    if (primaryStep.status === 7 || primaryStep.error) return { status: "failed", error: primaryStep.error || "Request failed" };
    if (primaryStep.status === 6) return { status: "canceled", error: "" };
    if (primaryStep.status === 1 || primaryStep.status === 2) return { status: "active", error: "" };
    if (primaryStep.status === 3) return { status: "succeeded", error: "" };
  }
  for (const st of linkedSteps) {
    if (st.status === 7 || st.error) return { status: "failed", error: st.error || "Request failed" };
  }
  if (!hasUsage) {
    return { status: "failed", error: "No completion usage recorded" };
  }
  return { status: "succeeded", error: "" };
}

function dbFingerprint(dbPath) {
  const main = safeStat(dbPath);
  if (!main) return null;
  const wal = safeStat(dbPath + "-wal");
  return {
    key: `${main.mtimeMs}:${main.size}:${wal ? wal.mtimeMs : 0}:${wal ? wal.size : 0}`,
    mtimeMs: Math.max(main.mtimeMs, wal ? wal.mtimeMs : 0),
    size: main.size + (wal ? wal.size : 0)
  };
}

function readConversationTitles(appDataDir, titleCache) {
  const summaryDbPath = path.join(appDataDir, "conversation_summaries.db");
  const fp = dbFingerprint(summaryDbPath);
  if (!fp) return new Map();

  const cached = titleCache.get(summaryDbPath);
  if (cached && cached.key === fp.key) {
    return cached.titles;
  }

  const titles = new Map();
  let db;
  try {
    db = new DatabaseSync(summaryDbPath, { readOnly: true });
    const rows = db.prepare("SELECT conversation_id, title FROM conversation_summaries WHERE title != ''").all();
    for (const r of rows) {
      if (r.conversation_id && r.title) titles.set(String(r.conversation_id), String(r.title));
    }
  } catch {
    // Ignore missing/locked summaries DB
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }

  titleCache.set(summaryDbPath, { key: fp.key, titles });
  return titles;
}

/**
 * Parse all LLM generation records from a single Antigravity conversation SQLite `.db` file.
 */
export function parseConversationDb(dbPath, context) {
  const rows = [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });

    // Verify expected tables exist
    const tableRows = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('gen_metadata', 'steps', 'trajectory_meta')"
    ).all();
    const tables = new Set(tableRows.map((r) => r.name));
    if (!tables.has("gen_metadata")) {
      return { rows, warning: null };
    }

    let cascadeId = path.basename(dbPath, ".db");
    let trajectorySource = null;
    if (tables.has("trajectory_meta")) {
      const meta = db.prepare("SELECT cascade_id, source FROM trajectory_meta LIMIT 1").get();
      if (meta?.cascade_id) cascadeId = String(meta.cascade_id);
      if (meta?.source !== undefined && meta?.source !== null) trajectorySource = Number(meta.source);
    }

    // Load steps metadata
    const stepMap = new Map();
    if (tables.has("steps")) {
      const stepRows = db.prepare("SELECT idx, step_type, status, metadata, error_details FROM steps").all();
      for (const s of stepRows) {
        const parsedMeta = s.metadata ? parseStepMetadata(s.metadata) : null;
        const errorText = s.error_details ? parseErrorDetails(s.error_details) : "";
        stepMap.set(Number(s.idx), {
          idx: Number(s.idx),
          stepType: Number(s.step_type),
          status: Number(s.status),
          meta: parsedMeta,
          error: errorText
        });
      }
    }

    const genRows = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC").all();
    const fallbackMtime = context.fileMtimeMs || Date.now();
    const sessionTitle = context.titles?.get(cascadeId) || "";

    for (const g of genRows) {
      if (!g.data || g.data.length === 0) continue;
      const genIdx = Number(g.idx);
      const parsed = parseGenMetadata(g.data);
      if (!parsed) continue;

      const linkedSteps = parsed.stepIndices
        .map((i) => stepMap.get(i))
        .filter(Boolean);
      const primaryStep = linkedSteps.find((s) => s.stepType === 15) || linkedSteps[0] || null;

      // Determine request timestamp
      let timeMs = primaryStep?.meta?.createdAtMs || null;
      if (!timeMs) {
        for (const st of linkedSteps) {
          if (st.meta?.createdAtMs) {
            timeMs = st.meta.createdAtMs;
            break;
          }
        }
      }
      if (!timeMs && parsed.attrs.last_step_index !== undefined) {
        const lastIdx = Number(parsed.attrs.last_step_index);
        const refStep = stepMap.get(lastIdx);
        if (refStep?.meta?.createdAtMs) timeMs = refStep.meta.createdAtMs;
      }
      if (!timeMs) {
        timeMs = fallbackMtime;
      }

      // Usage tokens (with step fallback)
      const usage = parsed.usage || primaryStep?.meta?.usage || null;
      const input = usage?.inputTokens || 0;
      const output = usage?.outputTokens || 0;
      const cacheRead = usage?.cacheReadTokens || 0;
      const cacheWrite = usage?.cacheWriteTokens || 0;
      const thinking = usage?.thinkingTokens || 0;
      const textTokens = usage?.textTokens || Math.max(0, output - thinking);
      const hasUsage = Boolean(input || output || cacheRead || cacheWrite);

      // Latency (prefer gen_metadata durations; fallback to step timestamps)
      let ttftMs = parsed.ttftMs || 0;
      let streamMs = parsed.streamMs || 0;
      if (!ttftMs && primaryStep?.meta?.createdAtMs && primaryStep?.meta?.firstTokenAtMs) {
        const diff = primaryStep.meta.firstTokenAtMs - primaryStep.meta.createdAtMs;
        if (diff > 0 && diff < 3_600_000) ttftMs = diff;
      }
      if (!streamMs && primaryStep?.meta?.firstTokenAtMs && primaryStep?.meta?.completedAtMs) {
        const diff = primaryStep.meta.completedAtMs - primaryStep.meta.firstTokenAtMs;
        if (diff > 0 && diff < 3_600_000) streamMs = diff;
      }
      const durationMs = ttftMs + streamMs > 0
        ? Math.round(ttftMs + streamMs)
        : (primaryStep?.meta?.createdAtMs && primaryStep?.meta?.completedAtMs
            ? Math.max(0, primaryStep.meta.completedAtMs - primaryStep.meta.createdAtMs)
            : 0);

      const { status, error } = resolveStepStatus(primaryStep, linkedSteps, hasUsage);

      const requestedModel = parsed.requestedModel || parsed.actualModel || (parsed.modelEnumInt ? `model-${parsed.modelEnumInt}` : "unknown");
      const actualModel = parsed.actualModel || "";
      const provider = inferProviderName(
        usage?.providerEnum ?? null,
        actualModel,
        requestedModel,
        usage?.responseId || "",
        context.authMethod || ""
      );
      const account = context.accountEmail || "";
      const providerAccount = account ? `${provider} · ${account}` : provider;

      const requestId = parsed.attrs.request_id || usage?.responseId || `${cascadeId}:${genIdx}`;
      const dedupeKey = parsed.attrs.request_id || (usage?.responseId ? `resp:${usage.responseId}` : `${cascadeId}:${genIdx}`);

      rows.push({
        id: requestId,
        dedupeKey,
        cascadeId,
        genIdx,
        timeMs,
        agent: context.sourceLabel,
        sourceKind: context.sourceKind,
        slotId: context.slotId || "",
        trajectorySource,
        sessionTitle,
        requestedModel,
        actualModel,
        provider,
        account,
        providerAccount,
        input,
        cacheRead,
        cacheWrite,
        totalInput: input + cacheRead + cacheWrite,
        output,
        thinking,
        textTokens,
        totalTokens: input + cacheRead + cacheWrite + output,
        ttftMs: Math.round(ttftMs),
        streamMs: Math.round(streamMs),
        durationMs: Math.round(durationMs),
        status,
        error,
        responseId: usage?.responseId || "",
        contextUsed: parsed.contextUsed || 0,
        contextLimit: parsed.contextLimit || 0,
        dbFile: path.basename(dbPath)
      });
    }
  } catch (err) {
    return { rows, warning: `${path.basename(dbPath)}: ${err?.message || String(err)}` };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }

  return { rows, warning: null };
}

export class AgySessionScanner {
  constructor() {
    this._dbCache = new Map();
    this._titleCache = new Map();
    this._lastScan = null;
  }

  clearCache() {
    this._dbCache.clear();
    this._titleCache.clear();
    this._lastScan = null;
  }

  /**
   * Scan all configured directories and return deduplicated, cost-enriched request records + diagnostics.
   */
  scan(config = {}) {
    const startedAt = Date.now();
    const discovery = discoverTargets(config);
    const fallbackAccount = readAntigravityAccountFallback({
      platform: config.platform || process.platform,
      env: config.env || process.env,
      home: config.home || os.homedir(),
      geminiDir: discovery.geminiDir
    });
    const customPricing = parseCustomPricing(config.customPricing || "");

    const warnings = [];
    const seenPaths = new Set();
    const deduped = new Map();
    let totalDbFiles = 0;
    let cacheHits = 0;
    let detectedAccountEmail = fallbackAccount.email || "";

    for (const target of discovery.targets) {
      const titles = readConversationTitles(target.appDataDir, this._titleCache);
      const slotAccount = readSlotAntigravityAccount(target.appDataDir) || fallbackAccount;
      const accountEmail = slotAccount?.email || "";
      const authMethod = slotAccount?.authMethod || "";
      if (accountEmail && !detectedAccountEmail) {
        detectedAccountEmail = accountEmail;
      }

      for (const dbPath of target.dbFiles) {
        totalDbFiles++;
        seenPaths.add(dbPath);
        const fp = dbFingerprint(dbPath);
        if (!fp) continue;

        let parsedRows;
        const cached = this._dbCache.get(dbPath);
        if (cached && cached.key === fp.key && cached.accountEmail === accountEmail && cached.authMethod === authMethod) {
          parsedRows = cached.rows;
          cacheHits++;
        } else {
          const result = parseConversationDb(dbPath, {
            sourceKind: target.sourceKind,
            sourceLabel: target.sourceLabel,
            slotId: target.slotId,
            fileMtimeMs: fp.mtimeMs,
            accountEmail,
            authMethod,
            titles
          });
          if (result.warning) warnings.push(result.warning);
          parsedRows = result.rows;
          this._dbCache.set(dbPath, {
            key: fp.key,
            accountEmail,
            authMethod,
            rows: parsedRows,
            lastSeen: startedAt
          });
        }

        for (const rawRow of parsedRows) {
          const existing = deduped.get(rawRow.dedupeKey);
          if (!existing || shouldReplaceDuplicate(existing, rawRow)) {
            deduped.set(rawRow.dedupeKey, rawRow);
          }
        }
      }
    }

    // Evict stale cache entries if cache grows large
    if (this._dbCache.size > MAX_CACHE_ENTRIES) {
      for (const key of this._dbCache.keys()) {
        if (!seenPaths.has(key)) this._dbCache.delete(key);
      }
    }

    // Enrich with pricing, cache hit rate, and output speed
    const allRows = [];
    for (const raw of deduped.values()) {
      const { cost, priced } = estimateCostUsd(raw, customPricing);
      const cacheHitRate = calcCacheHitRate(raw);
      const { speed, estimatedFloor } = calcOutputSpeed(raw);
      allRows.push({
        ...raw,
        cost,
        priced,
        cacheHitRate,
        speed,
        speedIsFloor: estimatedFloor
      });
    }

    allRows.sort((a, b) => b.timeMs - a.timeMs || b.genIdx - a.genIdx);

    const orcaSlotCount = discovery.targets.filter((t) => t.sourceKind === "orca").length;
    const scanResult = {
      updatedAt: Date.now(),
      scanDurationMs: Date.now() - startedAt,
      rows: allRows,
      diagnostics: {
        platform: process.platform,
        orcaSessionsDir: discovery.orcaSessionsDir,
        geminiDir: discovery.geminiDir,
        accountEmail: detectedAccountEmail,
        orcaSlotCount,
        totalTargets: discovery.targets.length,
        totalDbFiles,
        cacheHits,
        totalRequests: allRows.length,
        scannedRoots: discovery.scannedRoots,
        warnings: warnings.slice(0, 20)
      }
    };

    this._lastScan = scanResult;
    return scanResult;
  }

  /**
   * Filter & aggregate scanned data for the panel or status bar.
   */
  query(config = {}, filters = {}) {
    const force = filters.force === true;
    const maxAgeMs = typeof filters.maxAgeMs === "number" ? filters.maxAgeMs : 2000;
    const scanData = !force && this._lastScan && Date.now() - this._lastScan.updatedAt < maxAgeMs
      ? this._lastScan
      : this.scan(config);

    return buildQueryResponse(scanData, filters);
  }
}

function shouldReplaceDuplicate(existing, candidate) {
  if (candidate.totalTokens > existing.totalTokens) return true;
  if (candidate.totalTokens < existing.totalTokens) return false;
  if (candidate.sourceKind === "orca" && existing.sourceKind !== "orca") return true;
  return candidate.timeMs > existing.timeMs;
}

export function periodStartMs(period, nowMs = Date.now()) {
  const now = new Date(nowMs);
  if (period === "today") {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  }
  if (period === "7d") {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    start.setDate(start.getDate() - 6);
    return start.getTime();
  }
  if (period === "30d") {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    start.setDate(start.getDate() - 29);
    return start.getTime();
  }
  return 0;
}

export function buildQueryResponse(scanData, filters = {}) {
  const period = ["today", "7d", "30d", "all"].includes(filters.period) ? filters.period : "today";
  const source = typeof filters.source === "string" ? filters.source : "";
  const model = typeof filters.model === "string" ? filters.model : "";
  const status = typeof filters.status === "string" ? filters.status : "";
  const search = typeof filters.search === "string" ? filters.search.trim().toLowerCase() : "";
  const limit = Number.isFinite(Number(filters.limit)) && Number(filters.limit) > 0
    ? Math.min(2000, Number(filters.limit))
    : 200;

  const nowMs = filters.nowMs || Date.now();
  const cutoffMs = periodStartMs(period, nowMs);

  // Collect facets across the selected period (before narrowing by model/status/search)
  const sourceCounts = new Map();
  const modelCounts = new Map();
  const periodRows = [];

  for (const row of scanData.rows) {
    if (cutoffMs > 0 && row.timeMs < cutoffMs) continue;
    periodRows.push(row);

    const srcKey = row.sourceKind;
    sourceCounts.set(srcKey, (sourceCounts.get(srcKey) || 0) + 1);
    const mKey = row.actualModel || row.requestedModel;
    modelCounts.set(mKey, (modelCounts.get(mKey) || 0) + 1);
  }

  const filtered = [];
  for (const row of periodRows) {
    if (source && row.sourceKind !== source && row.slotId !== source) continue;
    if (model && row.actualModel !== model && row.requestedModel !== model) continue;
    if (status && row.status !== status) continue;
    if (search) {
      const hay = `${row.agent} ${row.requestedModel} ${row.actualModel} ${row.providerAccount} ${row.sessionTitle} ${row.slotId} ${row.error} ${row.id}`.toLowerCase();
      if (!hay.includes(search)) continue;
    }
    filtered.push(row);
  }

  // Summary metrics & model grouping
  let input = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let output = 0;
  let thinking = 0;
  let cost = 0;
  let pricedCalls = 0;
  let unpricedCalls = 0;
  let succeeded = 0;
  let failed = 0;
  let canceled = 0;
  let active = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let durationSum = 0;
  let durationCount = 0;
  let speedOutSum = 0;
  let speedStreamMsSum = 0;
  let speedCount = 0;

  const byModelMap = new Map();

  for (const r of filtered) {
    input += r.input;
    cacheRead += r.cacheRead;
    cacheWrite += r.cacheWrite;
    output += r.output;
    thinking += r.thinking;
    cost += r.cost;
    if (r.priced) pricedCalls++;
    else unpricedCalls++;

    if (r.status === "succeeded") succeeded++;
    else if (r.status === "failed") failed++;
    else if (r.status === "canceled") canceled++;
    else if (r.status === "active") active++;

    if (r.ttftMs > 0) {
      ttftSum += r.ttftMs;
      ttftCount++;
    }
    if (r.durationMs > 0) {
      durationSum += r.durationMs;
      durationCount++;
    }
    if (r.speed !== null && !r.speedIsFloor && r.streamMs > 0) {
      speedOutSum += r.output;
      speedStreamMsSum += r.streamMs;
      speedCount++;
    }

    const mId = r.actualModel || r.requestedModel;
    let m = byModelMap.get(mId);
    if (!m) {
      m = {
        id: mId,
        name: r.requestedModel || mId,
        actualModel: r.actualModel || mId,
        calls: 0,
        failed: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        tokens: 0,
        cost: 0,
        ttftSum: 0,
        ttftCount: 0,
        speedOutSum: 0,
        speedStreamMsSum: 0
      };
      byModelMap.set(mId, m);
    }
    m.calls++;
    if (r.status === "failed") m.failed++;
    m.input += r.input;
    m.cacheRead += r.cacheRead;
    m.cacheWrite += r.cacheWrite;
    m.output += r.output;
    m.tokens += r.totalTokens;
    m.cost += r.cost;
    if (r.ttftMs > 0) {
      m.ttftSum += r.ttftMs;
      m.ttftCount++;
    }
    if (r.speed !== null && !r.speedIsFloor && r.streamMs > 0) {
      m.speedOutSum += r.output;
      m.speedStreamMsSum += r.streamMs;
    }
  }

  const totalPrompt = input + cacheRead + cacheWrite;
  const avgCacheHitRate = totalPrompt > 0 ? Number(((cacheRead / totalPrompt) * 100).toFixed(1)) : null;
  const avgSpeed = speedStreamMsSum > 0 ? Number((speedOutSum / (speedStreamMsSum / 1000)).toFixed(1)) : null;

  const byModel = [...byModelMap.values()]
    .map((m) => {
      const mPrompt = m.input + m.cacheRead + m.cacheWrite;
      return {
        id: m.id,
        name: m.name,
        actualModel: m.actualModel,
        calls: m.calls,
        failed: m.failed,
        input: m.input,
        cacheRead: m.cacheRead,
        cacheWrite: m.cacheWrite,
        output: m.output,
        tokens: m.tokens,
        cost: m.cost,
        cacheHitRate: mPrompt > 0 ? Number(((m.cacheRead / mPrompt) * 100).toFixed(1)) : null,
        avgTtftMs: m.ttftCount > 0 ? Math.round(m.ttftSum / m.ttftCount) : 0,
        avgSpeed: m.speedStreamMsSum > 0 ? Number((m.speedOutSum / (m.speedStreamMsSum / 1000)).toFixed(1)) : null
      };
    })
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls);

  const series = buildTimeSeries(filtered, period, nowMs);

  const sourceLabels = {
    orca: "Orca 隔离槽 (agy-sessions)",
    cli: "Antigravity CLI",
    desktop: "Antigravity IDE",
    custom: "自定义目录"
  };

  return {
    period,
    updatedAt: scanData.updatedAt,
    scanDurationMs: scanData.scanDurationMs,
    summary: {
      calls: filtered.length,
      succeeded,
      failed,
      canceled,
      active,
      input,
      cacheRead,
      cacheWrite,
      totalInput: totalPrompt,
      output,
      thinking,
      totalTokens: totalPrompt + output,
      avgCacheHitRate,
      cost,
      pricedCalls,
      unpricedCalls,
      avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : 0,
      avgDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : 0,
      avgSpeed,
      timedCalls: speedCount
    },
    byModel,
    series,
    totalFilteredRows: filtered.length,
    rows: filtered.slice(0, limit),
    facets: {
      sources: [...sourceCounts.entries()].map(([id, count]) => ({
        id,
        label: sourceLabels[id] || id,
        count
      })),
      models: [...modelCounts.entries()]
        .map(([id, count]) => ({ id, count }))
        .sort((a, b) => b.count - a.count)
    },
    diagnostics: scanData.diagnostics
  };
}

function buildTimeSeries(rows, period, nowMs) {
  const buckets = new Map();
  const now = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, "0");

  if (period === "today") {
    const currentHour = now.getHours();
    for (let h = 0; h <= currentHour; h++) {
      const key = pad(h);
      buckets.set(key, { key, label: `${key}:00`, tokens: 0, cost: 0, calls: 0, byModel: {} });
    }
    for (const r of rows) {
      const d = new Date(r.timeMs);
      const key = pad(d.getHours());
      if (!buckets.has(key)) {
        buckets.set(key, { key, label: `${key}:00`, tokens: 0, cost: 0, calls: 0, byModel: {} });
      }
      addRowToBucket(buckets.get(key), r);
    }
    return [...buckets.values()];
  }

  if (period === "7d" || period === "30d") {
    const days = period === "7d" ? 7 : 30;
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const label = `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
      buckets.set(key, { key, label, tokens: 0, cost: 0, calls: 0, byModel: {} });
    }
    for (const r of rows) {
      const d = new Date(r.timeMs);
      const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const b = buckets.get(key);
      if (b) addRowToBucket(b, r);
    }
    return [...buckets.values()];
  }

  // "all": group by YYYY-MM-DD in ascending order
  for (const r of rows) {
    const d = new Date(r.timeMs);
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        label: `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`,
        tokens: 0,
        cost: 0,
        calls: 0,
        byModel: {}
      });
    }
    addRowToBucket(buckets.get(key), r);
  }
  return [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function addRowToBucket(bucket, r) {
  bucket.tokens += r.totalTokens;
  bucket.cost += r.cost;
  bucket.calls += 1;
  const mId = r.actualModel || r.requestedModel;
  if (!bucket.byModel[mId]) {
    bucket.byModel[mId] = { tokens: 0, cost: 0, calls: 0 };
  }
  bucket.byModel[mId].tokens += r.totalTokens;
  bucket.byModel[mId].cost += r.cost;
  bucket.byModel[mId].calls += 1;
}

/**
 * Format compact status bar text & tooltip from the latest request and today's summary.
 */
export function buildStatusBarReading(todayData, options = {}) {
  const show = {
    speed: options.statusShowSpeed !== false,
    latency: options.statusShowLatency !== false,
    cacheHit: options.statusShowCacheHit !== false,
    cost: options.statusShowCost === true
  };
  const rows = todayData?.rows || [];
  const summary = todayData?.summary;
  if (!rows.length) {
    const slots = todayData?.diagnostics?.orcaSlotCount || 0;
    return {
      text: "AGY · 今日暂无请求",
      tooltip: `Antigravity 本地统计 · 已监控 ${slots} 个 Orca 槽位 · 点击打开面板`,
      tone: "neutral"
    };
  }

  const latest = rows[0];
  const shortModel = shortenModel(latest.actualModel || latest.requestedModel);
  const parts = ["AGY", shortModel];
  const tipParts = [
    `模型: ${latest.requestedModel} (${latest.actualModel})`,
    `来源: ${latest.agent}${latest.slotId ? ` [${latest.slotId.slice(0, 8)}]` : ""}`
  ];

  if (show.speed) {
    const spd = latest.speed !== null ? `${latest.speedIsFloor ? "≥" : ""}${Math.round(latest.speed)} tok/s` : "- tok/s";
    parts.push(spd);
    tipParts.push(`输出速度: ${spd}`);
  }
  if (show.latency) {
    const ttft = formatCompactSec(latest.ttftMs);
    const total = formatCompactSec(latest.durationMs);
    parts.push(`首/总 ${ttft}/${total}s`);
    tipParts.push(`首字耗时: ${ttft}s · 总耗时: ${total}s`);
  }
  if (show.cacheHit) {
    const hit = latest.cacheHitRate !== null ? `${latest.cacheHitRate}%` : "-";
    parts.push(`缓存 ${hit}`);
    tipParts.push(`缓存命中率: ${hit}`);
  }
  if (show.cost && summary) {
    const c = `~$${summary.cost.toFixed(summary.cost >= 1 ? 2 : 3)}`;
    parts.push(c);
    tipParts.push(`今日估算费用: ${c}`);
  }

  tipParts.push(`今日累计: ${summary?.calls || rows.length} 次请求 · ${formatCompactTokens(summary?.totalTokens || 0)} tokens`);
  const tone = latest.status === "failed" ? "warning" : latest.status === "active" ? "accent" : "neutral";

  return {
    text: parts.join(" · "),
    tooltip: tipParts.join(" | "),
    tone
  };
}

function shortenModel(name) {
  if (!name) return "-";
  const clean = String(name).split("/").pop() || name;
  return clean.length > 24 ? clean.slice(0, 14) + "…" + clean.slice(-9) : clean;
}

function formatCompactSec(ms) {
  if (!ms || ms <= 0) return "-";
  return String(Number((ms / 1000).toFixed(ms < 1000 ? 2 : 1)));
}

function formatCompactTokens(n) {
  if (!n) return "0";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return String(n);
}

/**
 * Convert filtered rows into UTF-8 CSV (with BOM for Excel compatibility on Windows!).
 */
export function rowsToCsv(rows) {
  const headers = [
    "时间",
    "AGENT",
    "槽位",
    "请求模型",
    "供应商·账号",
    "实际模型",
    "输入(未缓存)",
    "缓存读取",
    "缓存写入",
    "输入总计",
    "输出",
    "思考输出",
    "缓存命中率(%)",
    "估算费用(USD)",
    "首字耗时(ms)",
    "耗时(ms)",
    "速度(tok/s)",
    "状态",
    "错误信息",
    "会话标题",
    "请求ID"
  ];
  const esc = (v) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.map(esc).join(",")];
  for (const r of rows) {
    lines.push([
      new Date(r.timeMs).toISOString(),
      r.agent,
      r.slotId,
      r.requestedModel,
      r.providerAccount,
      r.actualModel,
      r.input,
      r.cacheRead,
      r.cacheWrite,
      totalPromptTokens(r),
      r.output,
      r.thinking,
      r.cacheHitRate ?? "",
      r.priced ? r.cost.toFixed(6) : "",
      r.ttftMs,
      r.durationMs,
      r.speed ?? "",
      r.status,
      r.error,
      r.sessionTitle,
      r.id
    ].map(esc).join(","));
  }
  return "\uFEFF" + lines.join("\r\n");
}
