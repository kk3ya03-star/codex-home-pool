# Codex Home Pool

简体中文 | [English](README_EN.md)

`codex-home-pool` 管理多个独立的 OpenAI Codex CLI 账号目录。它直接调用本机官方 `codex app-server --stdio` 接口查询 5 小时额度、每周额度与重置卡到期时间，自动选择可用账号并在限流时切换，同时提供独立 CLI 与 Agent Skill 两种用法。

本项目只使用 Node.js 18.18 及以上内置模块，不安装任何第三方依赖，也不启动本地代理或后台常驻进程。

## 为什么采用独立 CODEX_HOME 方案

现有的 Codex CLI 多账号方案通常走两条路。第一种是把不同账号的 `auth.json` 反复覆盖写进同一个 `~/.codex/` 目录。OpenAI OAuth 使用单次轮换的刷新令牌，多进程或外部工具共用同一份刷新令牌会触发 `refresh_token_reused` 掉线，且无法同时运行两个账号。第二种是启动本地反代转发官方 OAuth 请求。这类代理需要模拟官方客户端请求头并长期常驻，上游收紧校验时容易返回 `403: This account only allows Codex official clients`。

`codex-home-pool` 给每个账号分配独立目录，让每次调用都直接走官方 `codex` 可执行文件。

| 对比项 | codex-home-pool | 覆写默认 `~/.codex/auth.json` | 本地反代路由 |
| :--- | :--- | :--- | :--- |
| 请求客户端 | 本机官方 `codex` 二进制 | 本机官方 `codex` 二进制 | 第三方代理转发 |
| 刷新令牌隔离 | 每个目录独立 OAuth 会话 | 易触发 `refresh_token_reused` | 由代理集中托管 |
| 对默认 `~/.codex` 的影响 | 不修改原目录与桌面端 | 频繁覆盖登录态 | 需要改写客户端配置 |
| 并发只读审查 | 支持，各进程读写独立目录 | 不支持 | 取决于代理实现 |
| 重置卡到期管理 | 支持 24h、3h 提醒与 1h 内幂等重置 | 无 | 少数支持 |
| 依赖与常驻进程 | 零依赖，按需执行，无后台进程 | 无后台进程 | 需要常驻代理 |

## 工作机制

1. 脚本自动扫描 `~/.codex-accounts/` 下所有包含 `auth.json` 的子目录，并发启动官方 `codex app-server --stdio` 进程。
2. 每个子进程通过 JSON-RPC 执行 `initialize`、`initialized` 与 `account/rateLimits/read`，获取 5 小时窗口、每周窗口、重置时间戳与每张重置卡明细。在 3 个账号的本机实测中，并发实时查询耗时约 2.4 秒，命中 60 秒本地缓存时耗时约 0.09 秒。查询完成后脚本立即终止子进程树。
3. 选号按固定顺序执行。脚本先过滤掉已限流账号，以及 5 小时剩余不超过 5% 或每周剩余不超过 2% 的账号。在剩余可用账号中，持有 24 小时内过期重置卡的账号排在最前，到期越早越优先。如果都不存在临期重置卡，按 5 小时剩余百分比从高到低排，相同再按每周剩余百分比从高到低排。
4. 重置卡分三档处理。距离过期在 24 小时内且账号已有用量时，提醒一次并在确认后写入 `state.json` 去重。进入 3 小时内时再提醒一次。进入 1 小时内且账号已有用量时，传入 `--auto-reset-under-mins 60` 会自动调用官方 `account/rateLimitResetCredit/consume`，并传入明确的 `creditId` 与固定幂等键 `codex-pool-reset-<creditId>`，防止重试误扣后续重置卡。如果 5 小时和每周额度均为 100% 剩余，脚本会跳过自动重置。

## 前置要求

- Node.js 18.18 或更高版本。
- 已安装官方 OpenAI Codex CLI 0.172 或更高版本，可执行 `npm install -g @openai/codex` 安装。

## 安装

```bash
git clone https://github.com/kk3ya03-star/codex-home-pool.git
cd codex-home-pool
npm link
```

如果不想全局链接命令，可以把下文中的 `codex-home-pool` 直接替换为 `node skills/codex-pool/scripts/codex-pool.mjs`。

## 如何添加和登录多个账号

每个账号会在 `~/.codex-accounts/<账号名>/` 下保存独立配置。脚本会自动创建 `config.toml` 并写入 `cli_auth_credentials_store = "file"`，确保凭据落盘在各自目录的 `auth.json` 中，不走操作系统凭据管理器，也不会改动你原有的 `~/.codex/` 目录。

### 使用 add 命令一键登录

依次为每个账号执行登录命令，名字可以自由命名，例如 `acc1`、`acc2`、`acc3`：

```bash
codex-home-pool add acc1
codex-home-pool add acc2
codex-home-pool add acc3
```

如果在无图形界面的 SSH 服务器上登录，加上 `--device-auth` 使用设备码流程：

```bash
codex-home-pool add acc1 --device-auth
```

### 手动配置并登录

如果不想通过 `add` 命令，也可以手动创建目录、写入最小配置，再用临时 `CODEX_HOME` 调用官方 `codex login`。

在 Windows 上需要额外添加 `[windows]` 段启用免管理员权限的沙箱后端，避免 `codex exec` 报 `blocked by policy`。Windows PowerShell 示例：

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

macOS 与 Linux 示例：

```bash
mkdir -p "$HOME/.codex-accounts/acc1"
chmod 700 "$HOME/.codex-accounts/acc1"
cat <<'EOF' > "$HOME/.codex-accounts/acc1/config.toml"
cli_auth_credentials_store = "file"
service_tier = "default"
EOF
CODEX_HOME="$HOME/.codex-accounts/acc1" codex login
```

### 防止多个目录登成同一个账号

浏览器默认会复用已登录的 ChatGPT 会话。登录第 2 个和第 3 个账号时，请按下面两步操作：

1. 运行 `codex-home-pool add acc2` 后，复制终端打印出的登录链接，粘贴到浏览器的无痕或隐私窗口中再登录第二个账号并点击授权。
2. 所有账号登录完成后，运行一次实时状态检查：

```bash
codex-home-pool status --fresh
```

核对输出表格中每一行的邮箱各不相同，且状态显示为 `ready` 或 `rate-limited`，即说明全部隔离登录成功。因为每次 `codex login` 都会签发独立的 OAuth 会话链，在独立目录中重新登录不会把网页端、Codex 桌面端或 CC Switch 里的现有登录挤掉线。

### 移除单个账号或卸载

删除单个目录即可将该账号移出账号池，例如删除 `~/.codex-accounts/acc2`。删除整个 `~/.codex-accounts/` 目录即可彻底停用，原有的 `~/.codex/` 不受任何影响。

## 日常使用

查看所有账号的实时 5 小时剩余、每周剩余与重置卡到期时间：

```bash
codex-home-pool status --fresh
```

输出示例：

```markdown
### Codex Account Pool (live)

| Account | 5h Remaining (Reset) | Weekly Remaining (Reset) | Reset Credits (Soonest Expiry) | Status |
| :--- | :--- | :--- | :--- | :--- |
| `acc1` (a***@example.com) | **100%** (12-03 02:14) | **96%** (12-09 12:35) | 3 (12-03 00:42, in 3h28m) | ready |
| `acc2` (b***@example.com) | **0%** (12-03 00:11) | **84%** (12-09 19:11) | 3 (12-03 00:44, in 3h30m) | rate-limited |
| `acc3` (c***@example.com) | **93%** (12-03 02:02) | **97%** (12-09 15:49) | 3 (12-03 00:51, in 3h37m) | ready |
```

直接通过账号池运行官方 Codex，并在撞到限流时自动切换下一个可用账号重试：

```bash
codex-home-pool exec --auto-reset-under-mins 60 -- exec review --uncommitted
```

需要显式启用某个账号最快过期的重置卡时，手动执行：

```bash
codex-home-pool reset acc2
```

## 命令参考

| 命令 | 作用 |
| :--- | :--- |
| `add <name> [--device-auth]` | 创建 `~/.codex-accounts/<name>/config.toml` 并调用官方 `codex login` |
| `status [--fresh] [--ttl <sec>] [--json]` | 查询全池 5 小时额度、每周额度与重置卡预警，默认 60 秒本地缓存 |
| `pick [--fresh] [--exclude a,b] [--auto-reset-under-mins 60] [--json]` | 按策略选出最佳账号目录，传入阈值时自动执行 1 小时内临期重置 |
| `reset <account> [--credit-id <id>] [--json]` | 调用官方接口幂等消耗指定或最早过期的重置卡并回报最新额度 |
| `ack <credit-id> <24h\|3h>` | 记录某张重置卡在 24h 或 3h 档的已读确认，避免同档重复询问 |
| `exec [选项] -- <codex 参数...>` | 自动选号运行官方 `codex`，检测到限流失败时自动排除当前账号并重试 |

可用环境变量如下：

- `CODEX_POOL_DIR` 覆盖默认账号池目录 `~/.codex-accounts`。
- `CODEX_POOL_TTL` 覆盖默认本地缓存秒数 `60`。该缓存仅在主动调用时用于防抖，不启动后台定时刷新。
- `CODEX_BIN` 显式指定本机官方 `codex` 可执行文件路径。

## 接入各类编程 Agent

[skills/codex-pool/SKILL.md](skills/codex-pool/SKILL.md) 遵循通用的 Agent Skill 格式，适用于所有支持 `SKILL.md` 或本地命令行调用的编程 Agent，例如 Claude Code、Codex CLI、Cursor、OpenCode 和 Google Antigravity。

- 通用接入方式是将 `skills/codex-pool` 复制或链接到所用 Agent 的 skills 目录，例如 `~/.agents/skills/codex-pool`、`~/.claude/skills/codex-pool` 或仓库内的 `.agents/skills/codex-pool`，也可以执行 `npx skills add kk3ya03-star/codex-home-pool` 安装。
- 如果使用 Google Antigravity，仓库根目录已附带 [plugin.json](plugin.json)，可直接放入 `~/.gemini/config/plugins/codex-pool` 作为纯 Skill 插件加载，不包含自定义 Agent，不会触发额外倍率扣费。
- 配合任意调用 `codex` 的代码审查流程使用时，先运行 `codex-pool.mjs pick --auto-reset-under-mins 60 --json` 输出额度表，再将 `selected.codexHome` 传给 `--codex-home` 或当次子进程的环境变量 `CODEX_HOME`。例如搭配 [codex-skill-antigravity](https://github.com/kk3ya03-star/codex-skill-antigravity) 或 `/interrogate` 时，直接透传 `--codex-home` 即可生效。

## 离线测试

测试套件基于 Node.js 内置 `node:test`，全部使用本地模拟进程，不联网也不读取真实账号目录：

```bash
npm test
```

## 安全与使用边界

- `state.json` 只保存额度快照、提醒去重记录与重置历史，不保存 `access_token`、`refresh_token` 或 `id_token`。
- 各账号的 `auth.json` 以文件形式存放在 `~/.codex-accounts/<账号名>/` 下，在 macOS 和 Linux 上目录权限默认为 `0700`，配置与状态文件默认为 `0600`。请勿将该目录同步到公共云盘或提交到 Git 仓库。
- 多个账号可以同时运行只读代码审查并共用同一个项目目录。涉及 `--write` 并发修改代码时，每个进程必须使用独立的 `git worktree`。
- 本工具只调用官方 Codex CLI 公开支持的 `CODEX_HOME` 机制与 `codex app-server` 协议，不绕过服务端限流。请遵守 OpenAI 服务条款，并保持代理出口地区合规稳定。

## License

[MIT](LICENSE)
