---
name: codex-pool
description: Manage multiple isolated CODEX_HOME accounts for Codex CLI reviews and /interrogate, report live 5h/weekly quotas and reset-credit expiries via official `codex app-server`, auto-select and failover accounts, and enforce 24h/3h ask + <1h auto reset-credit policies. Activate when checking Codex quotas/reset cards, rotating Codex accounts, or running Codex/interrogate reviews with `~/.codex-accounts` present.
---

# Codex Home Pool Manager

Coordinates isolated `CODEX_HOME` accounts under `~/.codex-accounts/` (`acc1`, `acc2`, `acc3`, ...) via the official local `codex app-server --stdio` JSON-RPC protocol — zero third-party proxy, zero client-fingerprint spoofing, and zero conflict with `~/.codex`.

## Script Path

Resolve [codex-pool.mjs](./scripts/codex-pool.mjs) relative to this `SKILL.md` file (`<skill-dir>/scripts/codex-pool.mjs`):

- **Windows PowerShell**:
```powershell
$pool = "<skill-dir>\scripts\codex-pool.mjs"
```
- **macOS / Linux**:
```bash
POOL="<skill-dir>/scripts/codex-pool.mjs"
```

*(Override the default pool directory `~/.codex-accounts` with `--pool-dir <dir>` or `$CODEX_POOL_DIR`, and default 60s cache TTL with `--ttl <sec>` or `$CODEX_POOL_TTL`.)*

## Commands

| Goal | Command |
| :--- | :--- |
| Add & sign in a new isolated account | `node $pool add <name> [--device-auth]` |
| Inspect live 5h/weekly quotas & reset credits | `node $pool status` (add `--fresh` to bypass cache) |
| Pick best account + apply `<1h` auto-reset rule | `node $pool pick --auto-reset-under-mins 60 --json` |
| Force-refresh and pick excluding a rate-limited account | `node $pool pick --fresh --exclude acc1 --auto-reset-under-mins 60 --json` |
| Redeem a reset credit (explicit confirmation only) | `node $pool reset <account> [--credit-id <id>]` |
| Record user ack so a credit is not re-prompted in the same tier | `node $pool ack <credit-id> <24h\|3h>` |
| Run any `codex` command directly with auto-pick & failover | `node $pool exec --auto-reset-under-mins 60 -- exec review --uncommitted` |

## Mandatory Workflow Before Every Codex Review / `/interrogate`

1. **Pre-flight select & report**:
   - Run `node $pool pick --auto-reset-under-mins 60 --json`.
   - Always include the compact `markdown` quota & reset-credit table from the JSON output so the user sees live 5h remaining, weekly remaining, reset timestamps, and soonest reset-credit expiry every time.
   - If `autoResets` is non-empty, explicitly report which account and `creditId` were auto-redeemed and the post-reset quota.
2. **Reset-credit expiry policy** (from `alerts` in the JSON output):
   - **`action === "ask_24h"`** (expires within 24h, usage > 0%, not yet prompted in 24h tier): report expiry & used quota and ask whether to redeem now. Once answered, run `node $pool ack <credit-id> 24h`.
   - **`action === "ask_3h"`** (expires within 3h, usage > 0%, not yet prompted in 3h tier): ask again whether to redeem now. Once answered, run `node $pool ack <credit-id> 3h`.
   - **`action === "auto_reset_1h"`** (expires within 1h and usage > 0%): handled automatically when `--auto-reset-under-mins 60` is passed, using deterministic `idempotencyKey = codex-pool-reset-<creditId>` so later credits can never be double-consumed.
   - **`action === "skip_full_1h"`**: 5h and weekly are both 100% remaining — do NOT consume; report skipped.
   - Do **not** block a normal review solely for a 24h/3h inquiry when an eligible account is available: proceed with `selected.codexHome` and surface the inquiry in your reply. If `allLimited === true`, stop and ask before redeeming a non-`<1h` credit.
3. **Pass the selected account**:
   - Pass `--codex-home "<selected.codexHome>"` to `codex-runner.mjs` / `interrogate-runner.mjs`, or inject `CODEX_HOME` for that single child process only.
4. **Automatic failover on mid-run rate limit**:
   - If a Codex run fails with a rate-limit error, re-run `node $pool pick --fresh --exclude <failedAccount> --auto-reset-under-mins 60 --json` and retry with the backup account.

## Operating Guardrails

- **Concurrency & write isolation**: Running multiple accounts concurrently is safe for **read-only** reviews sharing the same `--cwd`; for concurrent `--write` edits, each account must operate in its own isolated `git worktree`.
- **Cache discipline**: Rely on the built-in 60s local cache by default; only pass `--fresh` on explicit refresh requests, post-reset, or mid-run failover. Never place `status --fresh` in tight polling loops.

## Selection Priority (Deterministic)

1. Exclude accounts with `ordinaryUsageAllowed === false`, 5h remaining `<= 5%`, or weekly remaining `<= 2%`.
2. Prefer eligible accounts holding a reset credit expiring within `24h` (earliest expiry first) so quota is actively used before the credit expires.
3. Otherwise pick highest **5h remaining %**, tie-breaking by highest **weekly remaining %**, then account name.
