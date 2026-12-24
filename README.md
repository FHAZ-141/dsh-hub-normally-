# DSH Hub (`agent-hub` + `tasks-hub`)

本仓库为 **DSH Hub**（Antigravity / Codex / DSH 跨节点任务编排与看板系统）的独立归档仓库，位于同步树外（`E:\AgentLocal\dsh-hub`），采用**白名单单向快照**机制管理，不直接对 `~/.dsh` 运行目录建库，也不包含任何密钥、Token、数据库或历史 `.bak*` 文件。

> **安全提示**：本仓库仅供私有归档使用。代码保留了运行期域名与路径映射引用，但**所有凭据均从本机独立密钥文件读取，严禁将任何 Token / Key / `.env` / `.db` 提交至本仓库**。

## 目录结构

| 目录 | 线上/本机真源位置 | 说明 |
|---|---|---|
| `client/` | `C:\Users\19522\.dsh\` | 7 个零外部 npm 依赖的现役 `agent-hub-*.mjs`（含 2 个单测）与 `sdk-lean.yml` |
| `server/` | LA VPS `/opt/fhaz-tasks/` | 线上 Hub 服务端 `tasks-hub.py` 与看板前端 `index.html` |
| `docs/` | `E:\Deepseek Workspace\` & `~/.agents/skills/` | 编排手册（`dsh-orchestrator-SKILL.md`）、v3.3 验收报告与 macOS 复现方案 |
| `scripts/` | 本仓库 | 单向快照同步脚本（`sync-from-live.ps1`）与推前脱敏/单测门禁（`pre-push-check.ps1`） |

## 运行期外部依赖说明（不在本仓库中）

客户端运行期会按需读取以下本机外部路径（均未纳入 Git）：

- `~/.config/fhaz-tasks/token`：Tasks Hub 认证 Token
- `~/.config/instabox/key`：InstaBox API 密钥
- `~/.dsh/sdk-lean.yml`：已随 `client/sdk-lean.yml` 归档，部署时放回 `~/.dsh/`
- `%LOCALAPPDATA%\agent-hub\`：本地任务状态与设置缓存
- `E:\Deepseek Workspace\vps-nodes\dshfiles.ps1`：PC 侧工作区回拉脚本

## 常用命令

```powershell
# 1. 运行客户端单元测试（需 Node.js >= 22.15）
node --test client\agent-hub-cwdfix.test.mjs client\agent-hub-watchdog.test.mjs

# 2. 从本机真源单向刷新快照（可选 -IncludeServer 拉取 LA 线上白名单）
pwsh -NoProfile -File scripts\sync-from-live.ps1

# 3. 推前门禁自检（敏感文件/密钥模式扫描 + 单元测试）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pre-push-check.ps1
```
