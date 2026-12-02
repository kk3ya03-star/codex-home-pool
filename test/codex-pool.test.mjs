import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildResetIdempotencyKey,
  evaluateAlerts,
  looksLikeRateLimitFailure,
  normalizeAccountSnapshot,
  selectBestAccount,
  validateAccountName
} from "../skills/codex-pool/scripts/lib/core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../skills/codex-pool/scripts/codex-pool.mjs");

function makeSnap({
  name,
  email = `${name}@example.com`,
  allowed = true,
  primaryUsed = 0,
  secondaryUsed = 0,
  credits = []
}) {
  return normalizeAccountSnapshot(
    { name, codexHome: `/pool/${name}`, email, planType: "team" },
    {
      ok: true,
      result: {
        ordinaryUsageAllowed: allowed,
        accountId: `ws-${name}`,
        rateLimits: {
          planType: "team",
          rateLimitReachedType: allowed ? null : "rate_limit_reached",
          primary: { usedPercent: primaryUsed, windowDurationMins: 300, resetsAt: 1800010000 },
          secondary: { usedPercent: secondaryUsed, windowDurationMins: 10080, resetsAt: 1800500000 }
        },
        rateLimitResetCredits: {
          availableCount: credits.length,
          credits
        }
      }
    },
    1800000000000
  );
}

describe("core policy unit tests", () => {
  it("validates account names against path traversal", () => {
    assert.equal(validateAccountName("acc1"), "acc1");
    assert.equal(validateAccountName("team_work-02.a"), "team_work-02.a");
    assert.throws(() => validateAccountName("../escape"));
    assert.throws(() => validateAccountName("a/b"));
    assert.throws(() => validateAccountName(""));
    assert.throws(() => validateAccountName(".hidden"));
  });

  it("prioritizes eligible account with <24h expiring reset credit (earliest expiry first)", () => {
    const now = 1800000000;
    const acc1 = makeSnap({
      name: "acc1",
      primaryUsed: 0,
      secondaryUsed: 0,
      credits: [{ id: "c-far", status: "available", expiresAt: now + 5 * 86400 }]
    });
    const acc2 = makeSnap({
      name: "acc2",
      primaryUsed: 40,
      secondaryUsed: 10,
      credits: [{ id: "c-soon-b", status: "available", expiresAt: now + 5 * 3600 }]
    });
    const acc3 = makeSnap({
      name: "acc3",
      primaryUsed: 50,
      secondaryUsed: 20,
      credits: [{ id: "c-soon-a", status: "available", expiresAt: now + 2 * 3600 }]
    });

    const pick = selectBestAccount([acc1, acc2, acc3], new Set(), now);
    assert.equal(pick.allLimited, false);
    assert.equal(pick.selected.name, "acc3");
  });

  it("falls back to highest 5h then weekly headroom when no credit expires within 24h", () => {
    const now = 1800000000;
    const acc1 = makeSnap({ name: "acc1", primaryUsed: 20, secondaryUsed: 10 }); // 5h 80%, 7d 90%
    const acc2 = makeSnap({ name: "acc2", primaryUsed: 10, secondaryUsed: 30 }); // 5h 90%, 7d 70%
    const acc3 = makeSnap({ name: "acc3", primaryUsed: 10, secondaryUsed: 5 });  // 5h 90%, 7d 95%

    const pick = selectBestAccount([acc1, acc2, acc3], new Set(), now);
    assert.equal(pick.selected.name, "acc3");
  });

  it("skips rate-limited, low-buffer, and excluded accounts and suggests reset when all limited", () => {
    const now = 1800000000;
    const limited = makeSnap({
      name: "acc1",
      allowed: false,
      primaryUsed: 100,
      secondaryUsed: 15,
      credits: [{ id: "c1", status: "available", expiresAt: now + 4 * 3600 }]
    });
    const low5h = makeSnap({ name: "acc2", allowed: true, primaryUsed: 96, secondaryUsed: 10 });
    const low7d = makeSnap({ name: "acc3", allowed: true, primaryUsed: 10, secondaryUsed: 99 });

    const pick = selectBestAccount([limited, low5h, low7d], new Set(), now);
    assert.equal(pick.allLimited, true);
    assert.equal(pick.selected, null);
    assert.equal(pick.suggestedReset.account, "acc1");
    assert.equal(pick.suggestedReset.creditId, "c1");
  });

  it("evaluates 24h/3h ack deduplication and <1h auto-reset vs full-skip accurately", () => {
    const now = 1800000000;
    const s24 = makeSnap({
      name: "a24",
      primaryUsed: 10,
      credits: [{ id: "c24", status: "available", expiresAt: now + 12 * 3600 }]
    });
    const s3 = makeSnap({
      name: "a3",
      secondaryUsed: 5,
      credits: [{ id: "c3", status: "available", expiresAt: now + 2 * 3600 }]
    });
    const s1Used = makeSnap({
      name: "a1u",
      secondaryUsed: 4,
      credits: [{ id: "c1u", status: "available", expiresAt: now + 30 * 60 }]
    });
    const s1Full = makeSnap({
      name: "a1f",
      primaryUsed: 0,
      secondaryUsed: 0,
      credits: [{ id: "c1f", status: "available", expiresAt: now + 30 * 60 }]
    });
    const sExpired = makeSnap({
      name: "aexp",
      primaryUsed: 50,
      credits: [{ id: "cexp", status: "available", expiresAt: now - 60 }]
    });

    const alerts1 = evaluateAlerts([s24, s3, s1Used, s1Full, sExpired], {}, now, 3600);
    const byAcc = Object.fromEntries(alerts1.map((a) => [a.account, a.action]));
    assert.equal(byAcc.a24, "ask_24h");
    assert.equal(byAcc.a3, "ask_3h");
    assert.equal(byAcc.a1u, "auto_reset_1h");
    assert.equal(byAcc.a1f, "skip_full_1h");
    assert.equal(byAcc.aexp, undefined);

    // After 24h ack: c24 becomes acked_24h, while c3 in 3h window still escalates to ask_3h!
    const acks = { c24: { tier: "24h" }, c3: { tier: "24h" } };
    const alerts2 = evaluateAlerts([s24, s3], acks, now, 3600);
    const byAcc2 = Object.fromEntries(alerts2.map((a) => [a.account, a.action]));
    assert.equal(byAcc2.a24, "acked_24h");
    assert.equal(byAcc2.a3, "ask_3h");

    // After 3h ack: c3 becomes acked_3h
    const alerts3 = evaluateAlerts([s3], { c3: { tier: "3h" } }, now, 3600);
    assert.equal(alerts3[0].action, "acked_3h");
  });

  it("detects rate-limit text without false positives on normal compiler errors", () => {
    assert.equal(looksLikeRateLimitFailure("Error 429: You hit your usage limit. Try again later."), true);
    assert.equal(looksLikeRateLimitFailure("workspace_member_credits_depleted"), true);
    assert.equal(looksLikeRateLimitFailure("TypeError: Cannot read properties of undefined"), false);
    assert.equal(buildResetIdempotencyKey("credit_abc"), "codex-pool-reset-credit_abc");
  });
});

describe("end-to-end CLI integration with mock codex app-server", () => {
  it("supports add, status caching, ack, <1h idempotent auto-reset, and exec failover", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-pool-test-"));
    try {
      const poolDir = path.join(tmp, "pool");
      const mockBin = path.join(tmp, "mock-codex.mjs");
      const mockStatePath = path.join(tmp, "mock-backend.json");

      const nowSec = Math.floor(Date.now() / 1000);
      const makeJwt = (email) => {
        const hdr = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
        const pay = Buffer.from(
          JSON.stringify({ email, "https://api.openai.com/auth": { chatgpt_plan_type: "team" } })
        ).toString("base64url");
        return `${hdr}.${pay}.sig`;
      };

      // Seed 3 fake accounts with fake tokens (never real credentials)
      const seedAccount = (name, email) => {
        const dir = path.join(poolDir, name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "config.toml"), 'cli_auth_credentials_store = "file"\n', "utf8");
        fs.writeFileSync(
          path.join(dir, "auth.json"),
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: {
              access_token: "mock-access-token-" + name,
              refresh_token: "mock-refresh-token-" + name,
              id_token: makeJwt(email)
            }
          }),
          "utf8"
        );
      };
      seedAccount("acc1", "one@example.com");
      seedAccount("acc2", "two@example.com");
      seedAccount("acc3", "three@example.com");

      // Backend fixture:
      // - acc1: available, 5h used 20%, has <1h expiring credit (should auto-reset when enabled)
      // - acc2: available, 5h used 0%, weekly 0%, has <1h expiring credit (full -> should skip)
      // - acc3: available, 5h used 10%, has 12h credit (should trigger ask_24h)
      fs.writeFileSync(
        mockStatePath,
        JSON.stringify({
          consumed: [],
          execCalls: [],
          accounts: {
            acc1: {
              ordinaryUsageAllowed: true,
              primaryUsed: 20,
              secondaryUsed: 15,
              credits: [{ id: "cred-acc1-1h", status: "available", expiresAt: nowSec + 1800, title: "Full reset" }]
            },
            acc2: {
              ordinaryUsageAllowed: true,
              primaryUsed: 0,
              secondaryUsed: 0,
              credits: [{ id: "cred-acc2-full", status: "available", expiresAt: nowSec + 1800, title: "Full reset" }]
            },
            acc3: {
              ordinaryUsageAllowed: true,
              primaryUsed: 10,
              secondaryUsed: 5,
              credits: [{ id: "cred-acc3-12h", status: "available", expiresAt: nowSec + 12 * 3600, title: "Full reset" }]
            }
          }
        }),
        "utf8"
      );

      // Write mock codex executable supporting `login`, `app-server --stdio`, and `exec`
      fs.writeFileSync(
        mockBin,
        `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const home = process.env.CODEX_HOME || "";
const acctName = path.basename(home);
const stateFile = ${JSON.stringify(mockStatePath)};

const load = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2), "utf8");

if (args[0] === "login") {
  fs.writeFileSync(
    path.join(home, "auth.json"),
    JSON.stringify({ auth_mode: "chatgpt", deviceAuth: args.includes("--device-auth"), tokens: {} }),
    "utf8"
  );
  process.exit(0);
}

if (args[0] === "app-server") {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
    } else if (msg.method === "account/rateLimits/read") {
      const db = load();
      const a = db.accounts[acctName];
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          ordinaryUsageAllowed: a.ordinaryUsageAllowed,
          accountId: "ws-" + acctName,
          rateLimits: {
            planType: "team",
            primary: { usedPercent: a.primaryUsed, windowDurationMins: 300, resetsAt: ${nowSec + 10000} },
            secondary: { usedPercent: a.secondaryUsed, windowDurationMins: 10080, resetsAt: ${nowSec + 500000} }
          },
          rateLimitResetCredits: { availableCount: a.credits.length, credits: a.credits }
        }
      }) + "\\n");
    } else if (msg.method === "account/rateLimitResetCredit/consume") {
      const db = load();
      const a = db.accounts[acctName];
      db.consumed.push({ acctName, creditId: msg.params.creditId, idempotencyKey: msg.params.idempotencyKey });
      a.primaryUsed = 0;
      a.secondaryUsed = 0;
      a.credits = a.credits.filter((c) => c.id !== msg.params.creditId);
      save(db);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: "reset" } }) + "\\n");
    }
  });
} else if (args[0] === "exec") {
  const db = load();
  db.execCalls.push(acctName);
  save(db);
  // First account fails with simulated rate limit; second succeeds
  if (db.execCalls.length === 1) {
    process.stderr.write("Error 429: You hit your usage limit.\\n");
    process.exit(1);
  }
  process.stdout.write("REVIEW_OK_FROM_" + acctName + "\\n");
  process.exit(0);
}
`,
        "utf8"
      );

      const runCli = (cliArgs) =>
        spawnSync(process.execPath, [CLI_PATH, "--pool-dir", poolDir, ...cliArgs], {
          encoding: "utf8",
          env: { ...process.env, CODEX_BIN: mockBin }
        });

      // 1. status --fresh
      const st1 = runCli(["status", "--fresh", "--json"]);
      assert.equal(st1.status, 0, st1.stderr);
      const st1Json = JSON.parse(st1.stdout);
      assert.equal(st1Json.fromCache, false);
      assert.equal(st1Json.accounts.length, 3);

      // Verify zero tokens leaked into state.json
      const rawState = fs.readFileSync(path.join(poolDir, "state.json"), "utf8");
      assert.equal(/mock-access-token|mock-refresh-token/.test(rawState), false);

      // 2. status (cached)
      const st2 = runCli(["status", "--json"]);
      assert.equal(st2.status, 0);
      assert.equal(JSON.parse(st2.stdout).fromCache, true);

      // 3. ack cred-acc3-12h 24h -> silences ask_24h
      const ackRes = runCli(["ack", "cred-acc3-12h", "24h", "--json"]);
      assert.equal(ackRes.status, 0);

      // 4. pick --auto-reset-under-mins 60 -> auto-resets acc1 ONLY (acc2 is 100% full so skipped!)
      const pickRes = runCli(["pick", "--auto-reset-under-mins", "60", "--json"]);
      assert.equal(pickRes.status, 0, pickRes.stderr);
      const pickJson = JSON.parse(pickRes.stdout);
      assert.equal(pickJson.autoResets.length, 1);
      assert.equal(pickJson.autoResets[0].account, "acc1");
      assert.equal(pickJson.autoResets[0].creditId, "cred-acc1-1h");
      assert.equal(pickJson.autoResets[0].idempotencyKey, "codex-pool-reset-cred-acc1-1h");
      assert.equal(pickJson.autoResets[0].outcome, "reset");

      const alertMap = Object.fromEntries(pickJson.alerts.map((a) => [a.account, a.action]));
      assert.equal(alertMap.acc2, "skip_full_1h");
      assert.equal(alertMap.acc3, "acked_24h");

      // 5. exec failover: 1st picked account hits 429, auto-rotates to 2nd and succeeds
      const execRes = runCli(["exec", "--", "exec", "review"]);
      assert.equal(execRes.status, 0, execRes.stderr);
      assert.match(execRes.stdout, /REVIEW_OK_FROM_/);
      const backendAfter = JSON.parse(fs.readFileSync(mockStatePath, "utf8"));
      assert.equal(backendAfter.execCalls.length, 2);
      assert.notEqual(backendAfter.execCalls[0], backendAfter.execCalls[1]);

      // 6. add acc4 creates config.toml + runs login (--device-auth passthrough); invalid name fails
      const addOk = runCli(["add", "acc4", "--device-auth"]);
      assert.equal(addOk.status, 0, addOk.stderr);
      const addedCfgPath = path.join(poolDir, "acc4", "config.toml");
      assert.equal(fs.existsSync(addedCfgPath), true);
      const addedCfg = fs.readFileSync(addedCfgPath, "utf8");
      assert.match(addedCfg, /cli_auth_credentials_store = "file"/);
      assert.equal(addedCfg.includes("disable_response_storage"), false);
      if (process.platform === "win32") {
        assert.match(addedCfg, /\[windows\]\r?\nsandbox = "unelevated"/);
      }
      const addedAuth = JSON.parse(fs.readFileSync(path.join(poolDir, "acc4", "auth.json"), "utf8"));
      assert.equal(addedAuth.deviceAuth, true);
      const addBad = runCli(["add", "../evil"]);
      assert.notEqual(addBad.status, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
