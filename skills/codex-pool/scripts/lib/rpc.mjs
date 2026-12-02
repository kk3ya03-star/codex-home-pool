// Cross-platform official `codex` executable resolution, `codex app-server --stdio` JSON-RPC client,
// secure directory/state persistence, and clean process-tree teardown.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { decodeJwtPayload } from "./core.mjs";

export const DEFAULT_RPC_TIMEOUT_MS = 25000;

export function resolveJsFromNpmCmd(cmdPath) {
  const dir = path.dirname(cmdPath);
  const direct = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
  if (fs.existsSync(direct)) return direct;
  try {
    const text = fs.readFileSync(cmdPath, "utf8");
    const quotedMatch = text.match(/"%~?dp0%?[\\/]([^"\r\n]+\.(?:c|m)?js)"/i);
    if (quotedMatch) {
      const candidate = path.resolve(dir, quotedMatch[1]);
      if (fs.existsSync(candidate)) return candidate;
    }
    const unquotedMatch = text.match(/%~?dp0%?[\\/]([^\s"\r\n]+\.(?:c|m)?js)/i);
    if (unquotedMatch) {
      const candidate = path.resolve(dir, unquotedMatch[1]);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // fall through
  }
  return null;
}

export function resolveCodexInvocation() {
  if (process.env.CODEX_BIN) {
    if (!fs.existsSync(process.env.CODEX_BIN)) {
      throw new Error(`CODEX_BIN does not exist: ${process.env.CODEX_BIN}`);
    }
    const lower = process.env.CODEX_BIN.toLowerCase();
    if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
      return { command: process.execPath, prefixArgs: [process.env.CODEX_BIN], shell: false };
    }
    if (process.platform === "win32" && (lower.endsWith(".cmd") || lower.endsWith(".bat"))) {
      const js = resolveJsFromNpmCmd(process.env.CODEX_BIN);
      if (js) return { command: process.execPath, prefixArgs: [js], shell: false };
      return { command: process.env.CODEX_BIN, prefixArgs: [], shell: true };
    }
    return { command: process.env.CODEX_BIN, prefixArgs: [], shell: false };
  }

  if (process.platform === "win32") {
    const appData = process.env.APPDATA || "";
    const archDir = process.arch === "arm64" ? "codex-win32-arm64" : "codex-win32-x64";
    const triple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
    const nativeCandidates = [
      appData
        ? path.join(
            appData,
            "npm",
            "node_modules",
            "@openai",
            "codex",
            "node_modules",
            "@openai",
            archDir,
            "vendor",
            triple,
            "bin",
            "codex.exe"
          )
        : null,
      path.join(
        os.homedir(),
        ".npm-global",
        "node_modules",
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        archDir,
        "vendor",
        triple,
        "bin",
        "codex.exe"
      ),
      path.join(os.homedir(), ".local", "bin", "codex.exe")
    ].filter(Boolean);

    for (const c of nativeCandidates) {
      if (fs.existsSync(c)) return { command: c, prefixArgs: [], shell: false };
    }

    const probe = spawnSync("where.exe", ["codex"], { encoding: "utf8", windowsHide: true });
    if (probe.status === 0 && probe.stdout) {
      const lines = probe.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const exe = lines.find((l) => l.toLowerCase().endsWith(".exe") && fs.existsSync(l));
      if (exe) return { command: exe, prefixArgs: [], shell: false };
      const cmd = lines.find((l) => /\.(cmd|bat)$/i.test(l) && fs.existsSync(l));
      if (cmd) {
        const js = resolveJsFromNpmCmd(cmd);
        if (js) return { command: process.execPath, prefixArgs: [js], shell: false };
      }
    }

    const jsFallback = appData
      ? path.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js")
      : null;
    if (jsFallback && fs.existsSync(jsFallback)) {
      return { command: process.execPath, prefixArgs: [jsFallback], shell: false };
    }
    throw new Error("Official codex CLI executable not found. Install via `npm i -g @openai/codex` or set CODEX_BIN.");
  }

  const probe = spawnSync("which", ["codex"], { encoding: "utf8" });
  if (probe.status === 0 && probe.stdout.trim()) {
    return { command: probe.stdout.trim().split(/\r?\n/)[0], prefixArgs: [], shell: false };
  }
  const unixCandidates = [
    path.join(os.homedir(), ".local", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex"
  ];
  for (const c of unixCandidates) {
    if (fs.existsSync(c)) return { command: c, prefixArgs: [], shell: false };
  }
  throw new Error("Official codex CLI executable not found. Install via `npm i -g @openai/codex` or set CODEX_BIN.");
}

export function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
    } else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  } catch {
    // already exited
  }
}

export function ensureSecureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore on filesystems that disallow chmod
    }
  }
}

export function discoverAccounts(poolDir) {
  if (!fs.existsSync(poolDir) || !fs.statSync(poolDir).isDirectory()) {
    return [];
  }
  const entries = fs
    .readdirSync(poolDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const accounts = [];
  for (const name of entries) {
    const dir = path.join(poolDir, name);
    const authFile = path.join(dir, "auth.json");
    if (!fs.existsSync(authFile)) continue;
    let email = null;
    let planType = null;
    try {
      const raw = JSON.parse(fs.readFileSync(authFile, "utf8"));
      const payload = decodeJwtPayload(raw?.tokens?.id_token);
      email = payload?.email || null;
      planType = payload?.["https://api.openai.com/auth"]?.chatgpt_plan_type || null;
    } catch {
      // ignore malformed metadata; live RPC validates actual auth
    }
    accounts.push({ name, codexHome: dir, email, planType });
  }
  return accounts;
}

export function statePath(poolDir) {
  return path.join(poolDir, "state.json");
}

export function loadState(poolDir) {
  const p = statePath(poolDir);
  if (!fs.existsSync(p)) {
    return { version: 1, cache: null, creditAcks: {}, resetHistory: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return {
      version: 1,
      cache: parsed?.cache || null,
      creditAcks: parsed?.creditAcks && typeof parsed.creditAcks === "object" ? parsed.creditAcks : {},
      resetHistory: Array.isArray(parsed?.resetHistory) ? parsed.resetHistory : []
    };
  } catch {
    return { version: 1, cache: null, creditAcks: {}, resetHistory: [] };
  }
}

export function saveState(poolDir, state) {
  ensureSecureDir(poolDir);
  const p = statePath(poolDir);
  const tmp = `${p}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, p);
}

export function callAppServerRpc(inv, codexHome, method, params, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, CODEX_HOME: path.resolve(codexHome) };
    const child = spawn(inv.command, [...inv.prefixArgs, "app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: Boolean(inv.shell),
      detached: process.platform !== "win32",
      windowsHide: true,
      env
    });

    let settled = false;
    let buf = "";
    let stderr = "";
    let rpcSent = false;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      killProcessTree(child);
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: `app-server RPC timeout after ${timeoutMs}ms (${method})` });
    }, timeoutMs);

    const send = (obj) => {
      try {
        child.stdin.write(JSON.stringify(obj) + "\n", "utf8");
      } catch (err) {
        finish({ ok: false, error: `stdin write failed: ${err.message}` });
      }
    };

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1 && !rpcSent) {
          if (msg.error) {
            finish({ ok: false, error: `initialize error: ${JSON.stringify(msg.error)}` });
            return;
          }
          rpcSent = true;
          send({ jsonrpc: "2.0", method: "initialized", params: {} });
          send({ jsonrpc: "2.0", id: 2, method, params });
          continue;
        }
        if (msg.id === 2) {
          if (msg.error) {
            finish({ ok: false, error: msg.error.message || JSON.stringify(msg.error), rpcError: msg.error });
          } else {
            finish({ ok: true, result: msg.result });
          }
          return;
        }
      }
    });

    child.on("error", (err) => {
      finish({ ok: false, error: `spawn error: ${err.message}` });
    });

    child.on("close", (code) => {
      if (!settled) {
        finish({
          ok: false,
          error: `app-server exited early (code=${code})${stderr.trim() ? `: ${stderr.trim().slice(-400)}` : ""}`
        });
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "codex-home-pool", title: "Codex Home Pool", version: "0.1.0" }
      }
    });
  });
}
