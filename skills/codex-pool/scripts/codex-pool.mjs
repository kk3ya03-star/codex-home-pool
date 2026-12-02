#!/usr/bin/env node
// codex-pool.mjs — Multi-account CODEX_HOME pool manager using official `codex app-server --stdio`.
// Zero external dependencies (Node.js 18.18+ built-ins only).
//
// Commands:
//   add    <name>                                         create isolated CODEX_HOME and run `codex login`
//   status [--fresh] [--ttl <sec>] [--json]               report live 5h/weekly quotas & reset credits
//   pick   [--fresh] [--exclude a,b] [--auto-reset-under-mins 60] [--json]
//   reset  <account> [--credit-id <id>] [--json]          idempotently redeem a reset credit
//   ack    <credit-id> <24h|3h> [--json]                  record reminder ack to prevent repeated prompts
//   exec   [--fresh] [--auto-reset-under-mins 60] [--retries 2] -- <codex args...>

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  TIER_1H_SEC,
  buildResetIdempotencyKey,
  evaluateAlerts,
  getActiveCredits,
  looksLikeRateLimitFailure,
  normalizeAccountSnapshot,
  renderMarkdownSummary,
  selectBestAccount,
  validateAccountName
} from "./lib/core.mjs";
import {
  callAppServerRpc,
  discoverAccounts,
  ensureSecureDir,
  loadState,
  resolveCodexInvocation,
  saveState
} from "./lib/rpc.mjs";

const DEFAULT_POOL_DIR = process.env.CODEX_POOL_DIR || path.join(os.homedir(), ".codex-accounts");
const DEFAULT_CACHE_TTL_SEC = Number(process.env.CODEX_POOL_TTL ?? 60) || 60;

function buildMinimalAccountConfig(platform = process.platform) {
  const lines = [
    'cli_auth_credentials_store = "file"',
    'service_tier = "default"'
  ];
  if (platform === "win32") {
    lines.push("", "[windows]", 'sandbox = "unelevated"');
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// CLI arg parsing (supports `--` passthrough for `exec`)
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = argv.slice(2);
  const valueFlags = new Set(["pool-dir", "ttl", "exclude", "auto-reset-under-mins", "credit-id", "retries"]);
  const boolFlags = new Set(["fresh", "json", "help", "device-auth"]);
  let command = null;
  const flags = {};
  const rest = [];
  const passthrough = [];
  let inPassthrough = false;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (inPassthrough) {
      passthrough.push(tok);
      continue;
    }
    if (tok === "--") {
      inPassthrough = true;
      continue;
    }
    if (tok === "-h") {
      flags.help = true;
      continue;
    }
    if (tok.startsWith("--") && tok.length > 2) {
      const eq = tok.indexOf("=");
      const name = eq !== -1 ? tok.slice(2, eq) : tok.slice(2);
      if (valueFlags.has(name)) {
        if (eq !== -1) {
          flags[name] = tok.slice(eq + 1);
        } else if (i + 1 < args.length) {
          flags[name] = args[++i];
        } else {
          throw new Error(`Option --${name} requires a value.`);
        }
        continue;
      }
      if (boolFlags.has(name)) {
        flags[name] = eq !== -1 ? !["false", "0", "no"].includes(tok.slice(eq + 1).toLowerCase()) : true;
        continue;
      }
      throw new Error(`Unknown option: --${name} (for \`exec\`, put Codex arguments after \`--\`).`);
    }
    if (!command) {
      command = tok;
    } else {
      rest.push(tok);
    }
  }
  return { command: command || "help", flags, rest, passthrough };
}

function usage() {
  return [
    "codex-home-pool — Official Codex app-server multi-account CODEX_HOME manager",
    "",
    "Usage:",
    "  codex-home-pool add    <name> [--device-auth] [--pool-dir <dir>]",
    "  codex-home-pool status [--fresh] [--ttl <sec>] [--json]",
    "  codex-home-pool pick   [--fresh] [--exclude a,b] [--auto-reset-under-mins 60] [--json]",
    "  codex-home-pool reset  <account> [--credit-id <id>] [--json]",
    "  codex-home-pool ack    <credit-id> <24h|3h> [--json]",
    "  codex-home-pool exec   [--fresh] [--auto-reset-under-mins 60] [--retries 2] -- <codex args...>",
    "",
    "Options:",
    `  --pool-dir <dir>              Pool directory (default: ${DEFAULT_POOL_DIR} or $CODEX_POOL_DIR)`,
    `  --ttl <sec>                   Cache TTL in seconds (default: ${DEFAULT_CACHE_TTL_SEC} or $CODEX_POOL_TTL)`,
    "  --fresh                       Bypass local cache and query live app-server RPC",
    "  --exclude <a,b>               Comma-separated account names to skip when picking",
    "  --auto-reset-under-mins <N>   Auto-redeem expiring reset credit when remaining <= N mins and usage > 0%",
    "  --credit-id <id>              Explicit reset credit ID for `reset`",
    "  --retries <N>                 Max failover retries on rate-limit errors in `exec` (default: 2)",
    "  --json                        Emit machine-readable JSON"
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Live snapshot retrieval & cache management
// ---------------------------------------------------------------------------

async function fetchAllSnapshots(poolDir, { fresh = false, ttlSec = DEFAULT_CACHE_TTL_SEC } = {}) {
  const discovered = discoverAccounts(poolDir);
  if (discovered.length === 0) {
    throw new Error(
      `No logged-in accounts found under ${poolDir}. Run \`codex-home-pool add acc1\` to sign in your first account.`
    );
  }

  const state = loadState(poolDir);
  const nowMs = Date.now();
  const discoveredNames = discovered.map((a) => a.name).join(",");

  if (
    !fresh &&
    ttlSec > 0 &&
    state.cache &&
    typeof state.cache.fetchedAtMs === "number" &&
    nowMs - state.cache.fetchedAtMs <= ttlSec * 1000 &&
    Array.isArray(state.cache.accounts) &&
    state.cache.accounts.map((a) => a.name).join(",") === discoveredNames &&
    state.cache.accounts.every((a) => a.ok)
  ) {
    return {
      accounts: state.cache.accounts,
      fromCache: true,
      cacheAgeSec: Math.round((nowMs - state.cache.fetchedAtMs) / 1000),
      state
    };
  }

  const inv = resolveCodexInvocation();
  const rpcResults = await Promise.all(
    discovered.map((acct) =>
      callAppServerRpc(inv, acct.codexHome, "account/rateLimits/read", {
        excludeResetCreditDetails: false
      })
    )
  );
  const fetchedAtMs = Date.now();
  const snapshots = discovered.map((acct, i) => normalizeAccountSnapshot(acct, rpcResults[i], fetchedAtMs));

  state.cache = { fetchedAtMs, accounts: snapshots };
  saveState(poolDir, state);

  return { accounts: snapshots, fromCache: false, cacheAgeSec: 0, state };
}

async function fetchSingleSnapshot(inv, acct) {
  const rpcRes = await callAppServerRpc(inv, acct.codexHome, "account/rateLimits/read", {
    excludeResetCreditDetails: false
  });
  return normalizeAccountSnapshot(acct, rpcRes, Date.now());
}

async function redeemResetCredit(poolDir, accountName, explicitCreditId = null) {
  validateAccountName(accountName);
  const discovered = discoverAccounts(poolDir);
  const acct = discovered.find((a) => a.name === accountName);
  if (!acct) {
    throw new Error(`Account "${accountName}" not found under ${poolDir}.`);
  }

  const inv = resolveCodexInvocation();
  const before = await fetchSingleSnapshot(inv, acct);
  if (!before.ok) {
    throw new Error(`Failed to query ${accountName} before reset: ${before.error}`);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const activeCredits = getActiveCredits(before, nowSec);
  let targetCreditId = explicitCreditId;

  if (targetCreditId) {
    const found = activeCredits.find((c) => c.id === targetCreditId);
    if (!found) {
      throw new Error(`Credit ID "${targetCreditId}" is not available on ${accountName}.`);
    }
  } else {
    if (activeCredits.length === 0) {
      return {
        ok: false,
        account: accountName,
        email: before.email,
        creditId: null,
        idempotencyKey: null,
        outcome: "noCredit",
        before,
        after: before
      };
    }
    targetCreditId = activeCredits[0].id;
  }

  const idempotencyKey = buildResetIdempotencyKey(targetCreditId);
  const consumeRes = await callAppServerRpc(inv, acct.codexHome, "account/rateLimitResetCredit/consume", {
    creditId: targetCreditId,
    idempotencyKey
  });

  if (!consumeRes.ok) {
    throw new Error(`consume RPC failed for ${accountName}: ${consumeRes.error}`);
  }

  const outcome = consumeRes.result?.outcome || "unknown";
  const after = await fetchSingleSnapshot(inv, acct);

  const state = loadState(poolDir);
  state.cache = null;
  if (outcome === "reset" || outcome === "alreadyRedeemed") {
    delete state.creditAcks[targetCreditId];
  }
  state.resetHistory.push({
    at: new Date().toISOString(),
    account: accountName,
    email: before.email,
    creditId: targetCreditId,
    idempotencyKey,
    outcome,
    beforePrimaryUsed: before.primary?.usedPercent ?? null,
    beforeSecondaryUsed: before.secondary?.usedPercent ?? null,
    afterPrimaryUsed: after.ok ? after.primary?.usedPercent ?? null : null,
    afterSecondaryUsed: after.ok ? after.secondary?.usedPercent ?? null : null
  });
  if (state.resetHistory.length > 50) {
    state.resetHistory = state.resetHistory.slice(-50);
  }
  saveState(poolDir, state);

  return {
    ok: outcome === "reset" || outcome === "alreadyRedeemed",
    account: accountName,
    email: before.email,
    creditId: targetCreditId,
    idempotencyKey,
    outcome,
    before,
    after
  };
}

// ---------------------------------------------------------------------------
// Pick helper (shared by `pick` and `exec`)
// ---------------------------------------------------------------------------

async function pickWithPolicy(poolDir, { fresh = false, ttlSec = DEFAULT_CACHE_TTL_SEC, excludedSet = new Set(), autoResetMins = 0 }) {
  let { accounts, fromCache, cacheAgeSec, state } = await fetchAllSnapshots(poolDir, { fresh, ttlSec });

  const autoResets = [];
  if (autoResetMins > 0) {
    const thresholdSec = autoResetMins * 60;
    const nowSec = Math.floor(Date.now() / 1000);
    const initialAlerts = evaluateAlerts(accounts, state.creditAcks, nowSec, thresholdSec);
    const toAutoReset = initialAlerts.filter((a) => a.action === "auto_reset_1h");
    if (toAutoReset.length > 0) {
      for (const item of toAutoReset) {
        try {
          const res = await redeemResetCredit(poolDir, item.account, item.creditId);
          autoResets.push(res);
        } catch (err) {
          autoResets.push({
            ok: false,
            account: item.account,
            creditId: item.creditId,
            outcome: "error",
            error: err.message
          });
        }
      }
      ({ accounts, fromCache, cacheAgeSec, state } = await fetchAllSnapshots(poolDir, {
        fresh: true,
        ttlSec: 0
      }));
    }
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const alerts = evaluateAlerts(accounts, state.creditAcks, nowSec, autoResetMins > 0 ? autoResetMins * 60 : TIER_1H_SEC);
  const selection = selectBestAccount(accounts, excludedSet, nowSec);
  const markdown = renderMarkdownSummary({ accounts, alerts, selection, autoResets, fromCache, cacheAgeSec, nowSec });

  return {
    poolDir,
    fromCache,
    cacheAgeSec,
    selected: selection.selected
      ? {
          name: selection.selected.name,
          email: selection.selected.email,
          codexHome: selection.selected.codexHome,
          primaryRemainingPercent: selection.selected.primary?.remainingPercent ?? null,
          secondaryRemainingPercent: selection.selected.secondary?.remainingPercent ?? null
        }
      : null,
    reason: selection.reason,
    allLimited: selection.allLimited,
    suggestedReset: selection.suggestedReset,
    skipped: selection.skipped,
    autoResets,
    alerts,
    accounts,
    markdown
  };
}

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

function cmdAdd(poolDir, flags, rest) {
  const name = rest[0];
  if (!name) {
    throw new Error("Usage: codex-home-pool add <account-name> [--device-auth]");
  }
  validateAccountName(name);
  const acctDir = path.join(poolDir, name);
  ensureSecureDir(poolDir);
  ensureSecureDir(acctDir);

  const configPath = path.join(acctDir, "config.toml");
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, buildMinimalAccountConfig(), { encoding: "utf8", mode: 0o600 });
    process.stderr.write(`Created isolated config: ${configPath}\n`);
  } else {
    process.stderr.write(`Keeping existing config: ${configPath}\n`);
  }

  const inv = resolveCodexInvocation();
  const loginArgs = ["login"];
  if (flags["device-auth"]) {
    loginArgs.push("--device-auth");
  }
  process.stderr.write(
    `Launching official \`codex ${loginArgs.join(" ")}\` for "${name}" (CODEX_HOME=${acctDir})...\n` +
      `Tip: open the login URL in an incognito/private window if adding a second ChatGPT account.\n`
  );

  const res = spawnSync(inv.command, [...inv.prefixArgs, ...loginArgs], {
    stdio: "inherit",
    shell: Boolean(inv.shell),
    env: { ...process.env, CODEX_HOME: acctDir }
  });

  if (res.error) {
    throw new Error(`Failed to launch codex login: ${res.error.message}`);
  }
  const code = typeof res.status === "number" ? res.status : 1;
  if (code === 0) {
    const state = loadState(poolDir);
    state.cache = null;
    saveState(poolDir, state);
  }
  return code;
}

async function cmdStatus(poolDir, flags) {
  const ttlSec = flags.ttl !== undefined ? Number(flags.ttl) : DEFAULT_CACHE_TTL_SEC;
  const { accounts, fromCache, cacheAgeSec, state } = await fetchAllSnapshots(poolDir, {
    fresh: Boolean(flags.fresh),
    ttlSec: Number.isFinite(ttlSec) ? ttlSec : DEFAULT_CACHE_TTL_SEC
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const alerts = evaluateAlerts(accounts, state.creditAcks, nowSec, TIER_1H_SEC);
  const markdown = renderMarkdownSummary({ accounts, alerts, fromCache, cacheAgeSec, nowSec });

  if (flags.json) {
    process.stdout.write(JSON.stringify({ poolDir, fromCache, cacheAgeSec, accounts, alerts, markdown }, null, 2) + "\n");
  } else {
    process.stdout.write(markdown);
  }
  return accounts.some((a) => a.ok) ? 0 : 1;
}

async function cmdPick(poolDir, flags) {
  const ttlSec = flags.ttl !== undefined ? Number(flags.ttl) : DEFAULT_CACHE_TTL_SEC;
  const excludedSet = new Set(
    String(flags.exclude || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const autoResetMins =
    flags["auto-reset-under-mins"] !== undefined ? Number(flags["auto-reset-under-mins"]) : 0;
  if (!Number.isFinite(autoResetMins) || autoResetMins < 0) {
    throw new Error(`Invalid --auto-reset-under-mins: ${flags["auto-reset-under-mins"]}`);
  }

  const payload = await pickWithPolicy(poolDir, {
    fresh: Boolean(flags.fresh),
    ttlSec: Number.isFinite(ttlSec) ? ttlSec : DEFAULT_CACHE_TTL_SEC,
    excludedSet,
    autoResetMins
  });

  if (flags.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  } else {
    process.stdout.write(payload.markdown);
  }
  return payload.selected ? 0 : 2;
}

async function cmdReset(poolDir, flags, rest) {
  const accountName = rest[0];
  if (!accountName) {
    throw new Error("Usage: codex-home-pool reset <account> [--credit-id <id>] [--json]");
  }
  const result = await redeemResetCredit(poolDir, accountName, flags["credit-id"] || null);
  if (flags.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    const lines = [
      `## Codex Reset Credit Result — \`${result.account}\``,
      `- Credit ID: \`${result.creditId || "-"}\``,
      `- Idempotency Key: \`${result.idempotencyKey || "-"}\``,
      `- Outcome: **${result.outcome}**`
    ];
    if (result.after?.ok) {
      lines.push(
        `- Quota after reset: 5h **${result.after.primary?.remainingPercent}%** / weekly **${result.after.secondary?.remainingPercent}%** / credits left **${result.after.resetCreditsAvailableCount}**`
      );
    }
    process.stdout.write(lines.join("\n") + "\n");
  }
  return result.ok ? 0 : 1;
}

function cmdAck(poolDir, flags, rest) {
  const [creditId, tier] = rest;
  if (!creditId || !["24h", "3h"].includes(tier)) {
    throw new Error("Usage: codex-home-pool ack <credit-id> <24h|3h>");
  }
  const state = loadState(poolDir);
  state.creditAcks[creditId] = { tier, ackedAt: new Date().toISOString() };
  saveState(poolDir, state);
  const out = { ok: true, creditId, tier, ackedAt: state.creditAcks[creditId].ackedAt };
  if (flags.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  } else {
    process.stdout.write(`Recorded ${tier} acknowledgement for credit ${creditId}.\n`);
  }
  return 0;
}

function runCodexWithAccount(inv, codexHome, codexArgs) {
  return new Promise((resolve) => {
    const child = spawn(inv.command, [...inv.prefixArgs, ...codexArgs], {
      stdio: ["inherit", "pipe", "pipe"],
      shell: Boolean(inv.shell),
      windowsHide: false,
      env: { ...process.env, CODEX_HOME: path.resolve(codexHome) }
    });

    let tail = "";
    const appendTail = (chunk) => {
      tail += chunk.toString("utf8");
      if (tail.length > 8192) tail = tail.slice(-8192);
    };

    child.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      appendTail(chunk);
    });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
      appendTail(chunk);
    });

    child.on("error", (err) => {
      resolve({ code: 1, tail: `${tail}\n${err.message}` });
    });
    child.on("close", (code) => {
      resolve({ code: typeof code === "number" ? code : 1, tail });
    });
  });
}

async function cmdExec(poolDir, flags, rest, passthrough) {
  const codexArgs = passthrough.length > 0 ? passthrough : rest;
  if (codexArgs.length === 0) {
    throw new Error("Usage: codex-home-pool exec [pool-options] -- <codex args...>");
  }
  const ttlSec = flags.ttl !== undefined ? Number(flags.ttl) : DEFAULT_CACHE_TTL_SEC;
  const autoResetMins =
    flags["auto-reset-under-mins"] !== undefined ? Number(flags["auto-reset-under-mins"]) : 0;
  const maxRetries = flags.retries !== undefined ? Number(flags.retries) : 2;
  if (!Number.isFinite(maxRetries) || maxRetries < 0) {
    throw new Error(`Invalid --retries: ${flags.retries}`);
  }

  const excludedSet = new Set(
    String(flags.exclude || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );

  const inv = resolveCodexInvocation();

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const pick = await pickWithPolicy(poolDir, {
      fresh: Boolean(flags.fresh) || attempt > 0,
      ttlSec: Number.isFinite(ttlSec) ? ttlSec : DEFAULT_CACHE_TTL_SEC,
      excludedSet,
      autoResetMins
    });

    process.stderr.write("\n" + pick.markdown + "\n");
    if (!pick.selected) {
      return 2;
    }

    const res = await runCodexWithAccount(inv, pick.selected.codexHome, codexArgs);
    if (res.code === 0) {
      return 0;
    }

    if (attempt < maxRetries && looksLikeRateLimitFailure(res.tail)) {
      process.stderr.write(
        `\n[codex-home-pool] Account "${pick.selected.name}" hit a rate limit; rotating to next available account...\n`
      );
      excludedSet.add(pick.selected.name);
      continue;
    }
    return res.code;
  }
  return 1;
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main() {
  const { command, flags, rest, passthrough } = parseArgs(process.argv);
  if (flags.help || command === "help" || command === "--help") {
    process.stdout.write(usage() + "\n");
    return 0;
  }
  const poolDir = path.resolve(flags["pool-dir"] || DEFAULT_POOL_DIR);

  switch (command) {
    case "add":
      return cmdAdd(poolDir, flags, rest);
    case "status":
      return await cmdStatus(poolDir, flags);
    case "pick":
      return await cmdPick(poolDir, flags);
    case "reset":
      return await cmdReset(poolDir, flags, rest);
    case "ack":
      return cmdAck(poolDir, flags, rest);
    case "exec":
      return await cmdExec(poolDir, flags, rest, passthrough);
    default:
      throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  }
}

function checkIsEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    const argvReal = fs.realpathSync(process.argv[1]);
    const selfReal = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? argvReal.toLowerCase() === selfReal.toLowerCase()
      : argvReal === selfReal;
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (checkIsEntrypoint()) {
  main()
    .then((code) => {
      if (typeof code === "number") process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`codex-home-pool error: ${err?.message || err}\n`);
      process.exitCode = 1;
    });
}
