import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  AgySessionScanner,
  buildStatusBarReading,
  rowsToCsv
} from "./scanner.mjs";

const execFileAsync = promisify(execFile);
const PLUGIN_ID = "agy-usage-monitor";
const VALID_INTERVALS = [5, 10, 20, 30];

let stopWorker;

async function runOrcaCli(args) {
  const resources =
    process.resourcesPath ||
    path.resolve(
      path.dirname(process.execPath),
      process.platform === "darwin" ? "../Resources" : "resources"
    );
  const entry = path.join(resources, "app.asar.unpacked", "out", "cli", "index.js");
  const bundled = existsSync(entry);
  const binary = bundled
    ? process.execPath
    : process.env.ORCA_CLI_COMMAND || (process.platform === "linux" ? "orca-ide" : "orca");

  const { stdout } = await execFileAsync(binary, [...(bundled ? [entry] : []), ...args, "--json"], {
    timeout: 10000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    env: bundled ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" } : process.env
  });
  return JSON.parse(stdout).result;
}

function resolveOwnPluginKey(root, plugins) {
  const candidates = (plugins || []).filter((p) => p.pluginKey?.endsWith("." + PLUGIN_ID));
  const dirKey = path.basename(path.dirname(root));
  const installed = candidates.find((p) => p.pluginKey === dirKey);
  if (/^[a-f0-9]{64}$/i.test(path.basename(root)) && installed) {
    return installed.pluginKey;
  }
  const devMatch = candidates.find(
    (p) =>
      p.isDev &&
      p.source?.path &&
      existsSync(p.source.path) &&
      realpathSync(p.source.path) === realpathSync(root)
  );
  if (devMatch) return devMatch.pluginKey;
  if (candidates.length === 1) return candidates[0].pluginKey;
  return candidates[0]?.pluginKey || `local.${PLUGIN_ID}`;
}

async function openMonitorPanel() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const { plugins } = await runOrcaCli(["plugin", "list"]);
  const pluginKey = resolveOwnPluginKey(root, plugins);
  await runOrcaCli(["plugin", "open", pluginKey, "--panel", "monitor"]);
}

function normalizeSettings(raw = {}) {
  const interval = Number(raw.statusInterval);
  return {
    statusInterval: VALID_INTERVALS.includes(interval) ? interval : 10,
    statusShowSpeed: raw.statusShowSpeed !== false,
    statusShowLatency: raw.statusShowLatency !== false,
    statusShowCacheHit: raw.statusShowCacheHit !== false,
    statusShowCost: raw.statusShowCost === true,
    scanOrcaSessions: raw.scanOrcaSessions !== false,
    scanDefaultCli: raw.scanDefaultCli !== false,
    scanDesktopApp: raw.scanDesktopApp !== false,
    extraScanDirs: typeof raw.extraScanDirs === "string" ? raw.extraScanDirs : "",
    customPricing: typeof raw.customPricing === "string" ? raw.customPricing : "{}"
  };
}

export default async function activate(orca) {
  const scanner = new AgySessionScanner();
  let settings = normalizeSettings();
  let timer = null;
  let stopped = false;
  let lastStatusSignature = "";
  let lastUpdatedAt = 0;

  async function updateStatusBar(todayData) {
    if (stopped) return;
    const reading = buildStatusBarReading(todayData, settings);
    const payload = {
      id: "agy-usage",
      text: reading.text,
      tooltip: reading.tooltip,
      tone: reading.tone
    };
    const sig = JSON.stringify(payload);
    if (sig === lastStatusSignature) return;
    lastStatusSignature = sig;
    try {
      await orca.host.call("statusBar.update", payload);
    } catch {
      if (lastStatusSignature === sig) lastStatusSignature = "";
    }
  }

  async function loadSettings(clearCache = false) {
    const raw = await orca.settings.get();
    const prevKey = JSON.stringify([
      settings.scanOrcaSessions,
      settings.scanDefaultCli,
      settings.scanDesktopApp,
      settings.extraScanDirs,
      settings.customPricing
    ]);
    settings = normalizeSettings(raw);
    const nextKey = JSON.stringify([
      settings.scanOrcaSessions,
      settings.scanDefaultCli,
      settings.scanDesktopApp,
      settings.extraScanDirs,
      settings.customPricing
    ]);
    if (clearCache || prevKey !== nextKey) {
      scanner.clearCache();
    }
  }

  async function pollTick(force = false) {
    if (stopped) return;
    clearTimeout(timer);
    try {
      const todayData = scanner.query(settings, {
        period: "today",
        limit: 10,
        force,
        maxAgeMs: Math.max(1000, settings.statusInterval * 1000 - 500)
      });
      await updateStatusBar(todayData);
      if (todayData.updatedAt !== lastUpdatedAt) {
        lastUpdatedAt = todayData.updatedAt;
        orca.panels.post("agy.tick", {
          updatedAt: todayData.updatedAt,
          todayCalls: todayData.summary.calls,
          todayTokens: todayData.summary.totalTokens
        });
      }
    } catch (err) {
      orca.log(`AGY scan failed: ${err?.message || String(err)}`);
      await orca.host
        .call("statusBar.update", {
          id: "agy-usage",
          text: "AGY · 读取异常",
          tooltip: err?.message || "读取本地 Antigravity 会话失败",
          tone: "warning"
        })
        .catch(() => {});
    }
    if (!stopped) {
      timer = setTimeout(() => void pollTick(false), settings.statusInterval * 1000);
    }
  }

  const cmdDisposable = orca.commands.register("open-monitor", async () => {
    try {
      await openMonitorPanel();
    } catch (err) {
      if (orca.host.has?.("commands.run")) {
        await orca.host.call("commands.run", { action: "sidebar.right.toggle" });
        return;
      }
      throw err;
    }
  });

  const handleConfig = orca.panels.handle("agy.config", async () => {
    await loadSettings(false);
    const prefs = (await orca.storage.get("uiPrefs")) || {};
    return {
      settings,
      prefs: typeof prefs === "object" && prefs !== null ? prefs : {}
    };
  });

  const handleRead = orca.panels.handle("agy.read", async (input) => {
    const req = input && typeof input === "object" ? input : {};
    if (req.force) {
      await loadSettings(false);
    }
    const result = scanner.query(settings, {
      period: req.period || "today",
      source: req.source || "",
      model: req.model || "",
      status: req.status || "",
      search: req.search || "",
      limit: req.limit || 250,
      force: req.force === true,
      maxAgeMs: req.force ? 0 : 1500
    });

    // Keep status bar in sync when querying today's unfiltered view or forcing refresh
    if (req.force || (result.period === "today" && !req.source && !req.model && !req.status && !req.search)) {
      const todayForBar =
        result.period === "today" && !req.source && !req.model && !req.status && !req.search
          ? result
          : scanner.query(settings, { period: "today", limit: 5, maxAgeMs: 5000 });
      void updateStatusBar(todayForBar);
    }

    return result;
  });

  const handleSaveSettings = orca.panels.handle("agy.saveSettings", async (input) => {
    const patch = input && typeof input === "object" ? input : {};
    const keys = [
      "statusInterval",
      "statusShowSpeed",
      "statusShowLatency",
      "statusShowCacheHit",
      "statusShowCost",
      "scanOrcaSessions",
      "scanDefaultCli",
      "scanDesktopApp",
      "extraScanDirs",
      "customPricing"
    ];
    // Validate customPricing JSON before saving
    if (typeof patch.customPricing === "string" && patch.customPricing.trim()) {
      try {
        const parsed = JSON.parse(patch.customPricing);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("customPricing must be a JSON object");
        }
      } catch (err) {
        const error = new Error(`自定义价格 JSON 格式错误: ${err.message}`);
        error.code = "invalid_params";
        throw error;
      }
    }

    for (const key of keys) {
      if (patch[key] !== undefined) {
        await orca.settings.set(key, patch[key]);
      }
    }
    await loadSettings(true);
    await pollTick(true);
    orca.panels.post("agy.changed", { updatedAt: Date.now() });
    return { ok: true, settings };
  });

  const handleSavePref = orca.panels.handle("agy.savePref", async (input) => {
    const patch = input && typeof input === "object" ? input : {};
    const current = (await orca.storage.get("uiPrefs")) || {};
    const next = {
      ...(typeof current === "object" && current !== null ? current : {}),
      ...patch
    };
    await orca.storage.set("uiPrefs", next);
    return { ok: true, prefs: next };
  });

  const handleExport = orca.panels.handle("agy.export", async (input) => {
    const req = input && typeof input === "object" ? input : {};
    const format = req.format === "json" ? "json" : "csv";
    const result = scanner.query(settings, {
      period: req.period || "today",
      source: req.source || "",
      model: req.model || "",
      status: req.status || "",
      search: req.search || "",
      limit: 2000,
      force: false,
      maxAgeMs: 5000
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    if (format === "json") {
      return {
        filename: `agy-usage-${result.period}-${stamp}.json`,
        mimeType: "application/json",
        content: JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            period: result.period,
            summary: result.summary,
            byModel: result.byModel,
            rows: result.rows
          },
          null,
          2
        )
      };
    }
    return {
      filename: `agy-usage-${result.period}-${stamp}.csv`,
      mimeType: "text/csv;charset=utf-8",
      content: rowsToCsv(result.rows)
    };
  });

  const onSettingsChange = orca.settings.onDidChange(() => {
    void loadSettings(false)
      .then(() => pollTick(true))
      .then(() => orca.panels.post("agy.changed", { updatedAt: Date.now() }))
      .catch((err) => orca.log(`AGY settings reload error: ${err?.message || String(err)}`));
  });

  stopWorker = () => {
    stopped = true;
    clearTimeout(timer);
    cmdDisposable.dispose();
    handleConfig.dispose();
    handleRead.dispose();
    handleSaveSettings.dispose();
    handleSavePref.dispose();
    handleExport.dispose();
    onSettingsChange.dispose();
    scanner.clearCache();
  };

  await loadSettings(false);
  await pollTick(true);
}

export function deactivate() {
  stopWorker?.();
}
