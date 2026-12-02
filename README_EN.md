# Codex Home Pool

[简体中文](README.md) | English

`codex-home-pool` manages multiple isolated OpenAI Codex CLI accounts. It calls the local official `codex app-server --stdio` RPC interface to read 5-hour limits, weekly limits, and reset-credit expiries, picks the best available account, and rotates on rate-limit failures. You can run it as a standalone CLI or install it as an Agent Skill.

It runs on Node.js 18.18+ built-ins with zero external dependencies, no local reverse proxy, and no background daemon.

## Why isolated CODEX_HOME directories

Most multi-account tools for Codex CLI take one of two approaches. The first swaps different `auth.json` files into the single `~/.codex/` directory. Because OpenAI uses single-use OAuth refresh token rotation, sharing or copying a refresh token across processes causes `refresh_token_reused` sign-outs and blocks concurrent runs. The second runs a local HTTP proxy that replays official OAuth traffic, which requires a running daemon and risks client-identity errors such as `403: This account only allows Codex official clients`.

`codex-home-pool` gives each account its own `CODEX_HOME` directory so every call runs through the official `codex` binary.

| Aspect | codex-home-pool | Overwriting `~/.codex/auth.json` | Local reverse proxy |
| :--- | :--- | :--- | :--- |
| Upstream client | Official `codex` binary | Official `codex` binary | Third-party proxy replay |
| Refresh token isolation | Separate OAuth chain per directory | Prone to `refresh_token_reused` | Managed by proxy |
| Impact on default `~/.codex` | Leaves `~/.codex` and desktop app untouched | Rewrites live credentials | Rewrites client config |
| Concurrent read-only reviews | Supported across isolated directories | Not supported | Depends on proxy |
| Reset-credit scheduling | 24h and 3h alerts, idempotent auto-reset under 1h | None | Rarely supported |
| Runtime footprint | Zero dependencies, runs on demand | No daemon | Background proxy daemon |

## How it works

1. The script discovers every subdirectory under `~/.codex-accounts/` that contains `auth.json`, then spawns official `codex app-server --stdio` processes in parallel.
2. Each process completes `initialize`, `initialized`, and `account/rateLimits/read` over JSON-RPC to fetch 5-hour usage, weekly usage, reset timestamps, and per-credit expiry details. On a 3-account local pool, a live concurrent query takes about 2.4 seconds and a 60-second cached lookup takes about 0.09 seconds. The script kills the child process tree immediately after reading the response.
3. Account selection follows a deterministic order. First, the script filters out rate-limited accounts and accounts with 5-hour remaining at or below 5% or weekly remaining at or below 2%. Among eligible accounts, any account holding a reset credit expiring within 24 hours comes first, ordered by earliest expiry. Otherwise, accounts are ordered by highest 5-hour remaining percentage, then highest weekly remaining percentage.
4. Reset credits follow three time thresholds. Credits expiring within 24 hours on accounts with nonzero usage emit one prompt and record acknowledgement in `state.json`. Credits entering the 3-hour window emit one more prompt. Credits under 1 hour on accounts with nonzero usage are redeemed automatically when `--auto-reset-under-mins 60` is passed, calling `account/rateLimitResetCredit/consume` with the explicit `creditId` and deterministic idempotency key `codex-pool-reset-<creditId>`. Accounts at 100% remaining on both windows are skipped.

## Prerequisites

- Node.js 18.18 or later.
- Official OpenAI Codex CLI 0.172 or later. Install it with `npm install -g @openai/codex`.

## Install

```bash
git clone https://github.com/kk3ya03-star/codex-home-pool.git
cd codex-home-pool
npm link
```

If you prefer not to link globally, replace `codex-home-pool` below with `node skills/codex-pool/scripts/codex-pool.mjs`.

## Add and sign in accounts

Each account lives in `~/.codex-accounts/<name>/`. The `add` command writes a minimal `config.toml` with `cli_auth_credentials_store = "file"` so credentials stay inside that directory's `auth.json` instead of sharing the OS keyring, leaving your default `~/.codex/` untouched.

### Use the add command

Run `add` once per account with any name you choose:

```bash
codex-home-pool add acc1
codex-home-pool add acc2
codex-home-pool add acc3
```

On headless or SSH machines, pass `--device-auth` to use the device code flow:

```bash
codex-home-pool add acc1 --device-auth
```

### Create the directory manually

On Windows, include the `[windows]` section to enable the non-admin sandbox backend so `codex exec` does not fail with `blocked by policy`. Windows PowerShell:

```powershell
mkdir "$env:USERPROFILE\.codex-accounts\acc1" -Force | Out-Null
@'
cli_auth_credentials_store = "file"
service_tier = "default"

[windows]
sandbox = "unelevated"
'@ | Set-Content "$env:USERPROFILE\.codex-accounts\acc1\config.toml" -Encoding UTF8
try { $env:CODEX_HOME = "$env:USERPROFILE\.codex-accounts\acc1"; codex login } finally { Remove-Item Env:\CODEX_HOME -ErrorAction SilentlyContinue }
```

macOS and Linux:

```bash
mkdir -p "$HOME/.codex-accounts/acc1"
chmod 700 "$HOME/.codex-accounts/acc1"
cat <<'EOF' > "$HOME/.codex-accounts/acc1/config.toml"
cli_auth_credentials_store = "file"
service_tier = "default"
EOF
CODEX_HOME="$HOME/.codex-accounts/acc1" codex login
```

### Avoid signing two directories into the same account

Your browser reuses the active ChatGPT session by default. When signing in the second and third accounts:

1. Copy the login URL printed by `codex-home-pool add acc2` into an incognito or private browser window, sign in to the second ChatGPT account, and approve access.
2. After all accounts are signed in, verify them with a live query:

```bash
codex-home-pool status --fresh
```

Confirm that every row shows a distinct email address and a status of `ready` or `rate-limited`. Because each `codex login` creates a separate OAuth session, signing in here does not sign out your browser, Codex Desktop app, or CC Switch.

### Remove an account or uninstall

Delete a subdirectory such as `~/.codex-accounts/acc2` to remove that account from the pool. Delete `~/.codex-accounts/` to stop using the pool completely without affecting `~/.codex/`.

## Daily usage

Check live 5-hour limits, weekly limits, and reset-credit expiries across all accounts:

```bash
codex-home-pool status --fresh
```

Run any Codex CLI command with automatic account selection and failover on rate limits:

```bash
codex-home-pool exec --auto-reset-under-mins 60 -- exec review --uncommitted
```

Redeem the soonest expiring reset credit on a specific account manually:

```bash
codex-home-pool reset acc2
```

## CLI reference

| Command | Action |
| :--- | :--- |
| `add <name> [--device-auth]` | Create `~/.codex-accounts/<name>/config.toml` and run official `codex login` |
| `status [--fresh] [--ttl <sec>] [--json]` | Query 5-hour limits, weekly limits, and expiring credits with a 60-second local cache |
| `pick [--fresh] [--exclude a,b] [--auto-reset-under-mins 60] [--json]` | Select the best `CODEX_HOME` and optionally auto-redeem credits expiring within `N` minutes |
| `reset <account> [--credit-id <id>] [--json]` | Idempotently redeem a reset credit via `account/rateLimitResetCredit/consume` |
| `ack <credit-id> <24h\|3h>` | Record acknowledgement for a credit in the 24h or 3h tier |
| `exec [options] -- <codex args...>` | Run official `codex` under the selected account and rotate on rate-limit errors |

Environment variables:

- `CODEX_POOL_DIR` overrides the default pool path `~/.codex-accounts`.
- `CODEX_POOL_TTL` overrides the default 60-second on-demand cache TTL. No background timer runs between calls.
- `CODEX_BIN` points explicitly to the official `codex` executable.

## Use with coding agents

[skills/codex-pool/SKILL.md](skills/codex-pool/SKILL.md) uses the standard Agent Skill format and works with any coding agent that supports `SKILL.md` or local shell commands, including Claude Code, Codex CLI, Cursor, OpenCode, and Google Antigravity.

- Copy or link `skills/codex-pool` into your agent's skills folder such as `~/.agents/skills/codex-pool`, `~/.claude/skills/codex-pool`, or `.agents/skills/codex-pool`, or install it with `npx skills add kk3ya03-star/codex-home-pool`.
- For Google Antigravity, the root [plugin.json](plugin.json) packages the repository as a pure skill plugin at `~/.gemini/config/plugins/codex-pool` with zero custom agents, so it does not trigger 4x custom-agent quota multipliers.
- In any Codex review workflow, run `codex-pool.mjs pick --auto-reset-under-mins 60 --json`, include the returned quota table in the response, and pass `selected.codexHome` through `--codex-home` or the child process `CODEX_HOME` environment variable. It pairs directly with [codex-skill-antigravity](https://github.com/kk3ya03-star/codex-skill-antigravity) and `/interrogate`.

## Offline tests

The test suite uses Node.js built-in `node:test` with a local mock binary. It makes no network calls and does not read real accounts:

```bash
npm test
```

## Security and limits

- `state.json` stores quota snapshots, reminder acknowledgements, and reset history. It never writes `access_token`, `refresh_token`, or `id_token`.
- Each account stores its credentials in `~/.codex-accounts/<name>/auth.json`. On macOS and Linux, directories use mode `0700` and config or state files use mode `0600`. Do not sync this folder to cloud drives or commit it to Git.
- Concurrent read-only reviews can share one `--cwd`. Concurrent `--write` runs require separate `git worktree` checkouts.
- This tool only invokes documented official Codex CLI mechanisms (`CODEX_HOME` and `codex app-server`). Comply with OpenAI terms of service and use a stable, supported network exit.

## License

[MIT](LICENSE)
