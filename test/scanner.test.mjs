import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  calcCacheHitRate,
  calcOutputSpeed,
  estimateCostUsd,
  parseCustomPricing
} from "../runtime/pricing.mjs";
import {
  parseErrorDetails,
  parseGenMetadata,
  parseStepMetadata
} from "../runtime/protobuf.mjs";
import {
  AgySessionScanner,
  buildStatusBarReading,
  resolveOrcaAgySessionsDir,
  rowsToCsv
} from "../runtime/scanner.mjs";

// Minimal protobuf encoder helpers for deterministic synthetic tests
function encodeVarint(value) {
  let v = BigInt(value);
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}

function pbVarint(field, val) {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(val)]);
}

function pbBytes(field, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, "utf8");
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(b.length), b]);
}

function pbDuration(sec, nanos) {
  return Buffer.concat([
    sec ? pbVarint(1, sec) : Buffer.alloc(0),
    nanos ? pbVarint(2, nanos) : Buffer.alloc(0)
  ]);
}

function pbKv(k, v) {
  return Buffer.concat([pbBytes(1, k), pbBytes(2, v)]);
}

test("resolveOrcaAgySessionsDir resolves macOS, Windows, and Linux paths", () => {
  const mac = resolveOrcaAgySessionsDir("darwin", {}, "/Users/alice");
  assert.equal(mac, path.join("/Users/alice", "Library", "Application Support", "orca", "agy-sessions"));

  const win = resolveOrcaAgySessionsDir("win32", { APPDATA: "C:\\Users\\Admin\\AppData\\Roaming" }, "C:\\Users\\Admin");
  assert.equal(win, path.join("C:\\Users\\Admin\\AppData\\Roaming", "orca", "agy-sessions"));

  const linux = resolveOrcaAgySessionsDir("linux", { XDG_CONFIG_HOME: "/home/bob/.cfg" }, "/home/bob");
  assert.equal(linux, path.join("/home/bob/.cfg", "orca", "agy-sessions"));
});

test("protobuf parser decodes gen_metadata, step timestamps, and error_details", () => {
  const usageMsg = Buffer.concat([
    pbVarint(1, 1532),
    pbVarint(2, 2500),   // uncached input
    pbVarint(3, 600),    // output
    pbVarint(5, 7500),   // cache read
    pbVarint(6, 24),     // Google provider
    pbBytes(7, "resp-123"),
    pbVarint(9, 400),    // thinking
    pbVarint(10, 200)    // text
  ]);
  const inner = Buffer.concat([
    pbVarint(3, 1532),
    pbBytes(4, usageMsg),
    pbBytes(11, pbDuration(3, 500_000_000)), // 3.5s TTFT
    pbBytes(12, pbDuration(4, 0)),           // 4.0s stream
    pbBytes(19, "gemini-4-neon"),
    pbBytes(20, pbKv("request_id", "req-001")),
    pbBytes(21, "Gemini 4 Neon (High)")
  ]);
  const genBlob = Buffer.concat([
    pbBytes(2, Buffer.concat([encodeVarint(1), encodeVarint(2)])),
    pbBytes(1, inner)
  ]);

  const parsed = parseGenMetadata(genBlob);
  assert.deepEqual(parsed.stepIndices, [1, 2]);
  assert.equal(parsed.requestedModel, "Gemini 4 Neon (High)");
  assert.equal(parsed.actualModel, "gemini-4-neon");
  assert.equal(parsed.ttftMs, 3500);
  assert.equal(parsed.streamMs, 4000);
  assert.equal(parsed.usage.inputTokens, 2500);
  assert.equal(parsed.usage.cacheReadTokens, 7500);
  assert.equal(parsed.usage.outputTokens, 600);
  assert.equal(parsed.usage.thinkingTokens, 400);
  assert.equal(parsed.attrs.request_id, "req-001");

  const stepBlob = Buffer.concat([
    pbBytes(1, pbDuration(1796872000, 123_000_000)),
    pbBytes(6, pbDuration(1796872003, 623_000_000)),
    pbBytes(7, pbDuration(1796872007, 623_000_000))
  ]);
  const stepMeta = parseStepMetadata(stepBlob);
  assert.equal(stepMeta.createdAtMs, 1796872000123);
  assert.equal(stepMeta.firstTokenAtMs, 1796872003623);
  assert.equal(stepMeta.completedAtMs, 1796872007623);

  const errBlob = pbBytes(2, "stream reading error: tls: bad record MAC");
  assert.equal(parseErrorDetails(errBlob), "stream reading error: tls: bad record MAC");
});

test("pricing, cache hit rate, and output speed calculations", () => {
  const custom = parseCustomPricing('{"gemini-4-neon": {"input": 2.0, "output": 10.0, "cacheRead": 0.5}}');
  const row = {
    requestedModel: "Gemini 4 Neon (High)",
    actualModel: "gemini-4-neon",
    input: 100_000,
    cacheRead: 900_000,
    cacheWrite: 0,
    output: 10_000,
    ttftMs: 2000,
    streamMs: 5000,
    durationMs: 7000,
    status: "succeeded"
  };

  assert.equal(calcCacheHitRate(row), 90);
  const { cost, priced } = estimateCostUsd(row, custom);
  assert.equal(priced, true);
  // 0.1*2.0 + 0.9*0.5 + 0.01*10.0 = 0.2 + 0.45 + 0.1 = 0.75
  assert.ok(Math.abs(cost - 0.75) < 1e-9);

  const spd = calcOutputSpeed(row);
  assert.equal(spd.speed, 2000);
  assert.equal(spd.estimatedFloor, false);

  // Guard against tiny single-chunk burst spike
  const spikeRow = { ...row, output: 200, ttftMs: 18000, streamMs: 50, durationMs: 18050 };
  const spikeSpd = calcOutputSpeed(spikeRow);
  assert.equal(spikeSpd.estimatedFloor, true);
  assert.ok(spikeSpd.speed < 20);
});

test("AgySessionScanner scans Orca agy-sessions slots, deduplicates, and exports CSV", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-plugin-test-"));
  try {
    const geminiDir = path.join(tmp, ".gemini");
    const orcaSlotDir = path.join(tmp, "orca-sessions", "deadbeef1234");
    const orcaSlotConv = path.join(orcaSlotDir, "conversations");
    const orcaSlotLog = path.join(orcaSlotDir, "log");
    const cliDir = path.join(geminiDir, "antigravity-cli");
    const cliConv = path.join(cliDir, "conversations");
    fs.mkdirSync(orcaSlotConv, { recursive: true });
    fs.mkdirSync(orcaSlotLog, { recursive: true });
    fs.mkdirSync(cliConv, { recursive: true });

    // Gemini CLI's google_accounts.json has a DIFFERENT email and MUST NOT be used for Antigravity
    fs.writeFileSync(path.join(geminiDir, "google_accounts.json"), JSON.stringify({ active: "wrong-gemini-cli@example.com" }));
    // Actual Antigravity slot account in acp-server log + CLI log
    fs.writeFileSync(
      path.join(orcaSlotLog, "acp-server-20261210_160000-1234.log"),
      "I1210 16:00:00.100 1 server_oauth.go:251] applyAuthResult: email=slot-user@example.com, authMethod=consumer, quotaProject=\n"
    );
    fs.writeFileSync(
      path.join(cliDir, "cli.log"),
      "I1210 16:01:00.100 1 server_oauth.go:251] applyAuthResult: email=cli-user@example.com, authMethod=consumer, quotaProject=\n"
    );

    const nowSec = Math.floor(Date.now() / 1000) - 60;
    const makeDb = (filePath, reqId, status, errText = "") => {
      const db = new DatabaseSync(filePath);
      db.exec(`
        CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer);
        CREATE TABLE steps (idx integer, step_type integer, status integer, metadata blob, error_details blob);
        CREATE TABLE gen_metadata (idx integer, data blob, size integer);
      `);
      db.prepare("INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)").run("traj-1", "cascade-1");
      const stepMeta = pbBytes(1, pbDuration(nowSec, 0));
      const errBuf = errText ? pbBytes(2, errText) : null;
      db.prepare("INSERT INTO steps VALUES (1, 15, ?, ?, ?)").run(status, stepMeta, errBuf);

      const usageMsg = Buffer.concat([
        pbVarint(1, 1532),
        pbVarint(2, 2000),
        pbVarint(3, 500),
        pbVarint(5, 8000),
        pbVarint(6, 24),
        pbBytes(7, "resp-" + reqId)
      ]);
      const inner = Buffer.concat([
        pbVarint(3, 1532),
        pbBytes(4, usageMsg),
        pbBytes(11, pbDuration(2, 0)),
        pbBytes(12, pbDuration(5, 0)),
        pbBytes(19, "gemini-4-neon"),
        pbBytes(20, pbKv("request_id", reqId)),
        pbBytes(21, "Gemini 4 Neon (High)")
      ]);
      const genBlob = Buffer.concat([pbBytes(2, encodeVarint(1)), pbBytes(1, inner)]);
      db.prepare("INSERT INTO gen_metadata VALUES (0, ?, 0)").run(genBlob);
      db.close();
    };

    // Orca slot DB (succeeded) + duplicate in CLI + unique failed request in CLI
    makeDb(path.join(orcaSlotConv, "cascade-1.db"), "req-dup", 3);
    makeDb(path.join(cliConv, "cascade-1-copy.db"), "req-dup", 3);
    makeDb(path.join(cliConv, "cascade-2.db"), "req-fail", 7, "tls handshake timeout");

    const scanner = new AgySessionScanner();
    const res = scanner.query(
      {
        scanOrcaSessions: false,
        scanDefaultCli: true,
        scanDesktopApp: false,
        extraScanDirs: path.join(tmp, "orca-sessions"),
        env: { GEMINI_DIR: geminiDir },
        home: tmp
      },
      { period: "today", force: true }
    );

    assert.equal(res.summary.calls, 2); // Deduplicated!
    assert.equal(res.summary.succeeded, 1);
    assert.equal(res.summary.failed, 1);
    assert.equal(res.summary.avgCacheHitRate, 80);
    assert.notEqual(res.diagnostics.accountEmail, "wrong-gemini-cli@example.com");

    const failRow = res.rows.find((r) => r.status === "failed");
    assert.equal(failRow.error, "tls handshake timeout");
    assert.equal(failRow.providerAccount, "Antigravity · cli-user@example.com");

    const okRow = res.rows.find((r) => r.status === "succeeded");
    assert.ok(okRow.providerAccount.includes("Antigravity · "));
    assert.ok(!okRow.providerAccount.includes("wrong-gemini-cli@example.com"));

    const bar = buildStatusBarReading(res, { statusShowCost: true });
    assert.match(bar.text, /AGY/);
    assert.match(bar.text, /缓存 80%/);

    const csv = rowsToCsv(res.rows);
    assert.ok(csv.includes("时间,AGENT,槽位,请求模型,供应商·账号,实际模型"));
    assert.ok(csv.includes("tls handshake timeout"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
