# macOS（OPD2413 平板）复现 agent-hub 外派 + 新增 `mac_dsh` 方案 v1

> 生成：2026-12-18 · Full Track（Wave 1 由 DSH `pc-dsh-44d633` / `pc-dsh-69a1a8` 只读勘察，关键点已由 Lead 回读原文核实）
> 状态：v2（已吸收双路审计，见 §5.5），待用户拍板；**本文件之外尚未改动任何代码或配置**

## 0. 勘察得到的硬事实（决定架构）

| # | 事实 | 依据 |
|---|---|---|
| F1 | Hub **没有任务认领（claim）接口**；worker 由**提交方本机**的 MCP 为每条任务 `spawn` 一个 detached 进程，跑完就退出 | `agent-hub-mcp.mjs:532-536`；Wave 1-B |
| F2 | `ibx_dsh` 也是从提交方本机 worker 经 `npx instabox ssh` 远程执行 | `agent-hub-worker.mjs:691-698, 959-1000` |
| F3 | 服务端 `_create_task` 只要求 target 非空，**不做枚举校验**；DB 无 CHECK | `tasks-hub.py.new:1213-1226` |
| F4 | 服务端写死两节点的地方只有：catalog 默认项 L83-84、健康循环 L1530、重试前缀 L1604、检查点路径 L1613-1615、catalog 校验 L1672/L1686、下拉 L1821-1822 + 线上 `index.html` 胶囊 | `tasks-hub.py.new`（本地 12-14 副本，线上真源 `/opt/fhaz-tasks/`） |
| F5 | 客户端 Windows 耦合涉及 5 个文件：mcp / worker / watchdog / wait / **catalog**（Gemini 清单漏了 catalog L139-142 的 `cmd.exe`） | Wave 1-A 详表 |
| F6 | 平板 macOS 用户是 `erhai`（不是 `fhaz`）；刷机状态待确认；`opd-mac` 当前 SSH 不通（USB NCM 链路未接） | `handoff-onepluspad-2pro-macos.md`；12-18 19:25 实测 |

**推论**：由 F1，「节点」的本质是**提交方本机能执行的位置**。Mac 上的 MCP 只能派 `mac_dsh`（本机）和 `ibx_dsh`（远程），**派不到 `pc_dsh`**；PC 同理派不到 `mac_dsh`。因此复用 `pc_dsh` 这个标识会让在途计数（满 4 溢出）、cwd 归一、检查点路径、重试前缀、看板胶囊全部和 PC 混在一起，**不推荐**；改造量和直接加 `mac_dsh` 几乎一样。

## 1. 决策：本机节点按平台推导（推荐）

- 新增单一真源模块 `~/.dsh/agent-hub-platform.mjs`（零依赖），导出：
  - `LOCAL_TARGET` = `AGENT_HUB_LOCAL_TARGET` ‖ (`darwin` → `mac_dsh`，否则 `pc_dsh`)
  - `DATA_DIR`：win32 → `%LOCALAPPDATA%\agent-hub`（**保持现状**）；darwin → `~/Library/Application Support/agent-hub`
  - `WORKSPACE_ROOT` = `AGENT_HUB_WORKSPACE` ‖ (win32 → `E:\Deepseek Workspace`；darwin → `os.homedir()/Workspace`，不写死用户名)
  - `SCRATCH_DIR`、`killTree(child)`（win32 `taskkill /T /F`；POSIX `process.kill(-pid,'SIGTERM')`，5 s 后 `SIGKILL`，需配合 `detached:true`）
  - `localDshLaunch(args)`（win32 `cmd.exe /c dsh`；POSIX 直接 `dsh`，可用 `AGENT_HUB_DSH_BIN` 覆盖）
  - `npxLaunch()`（win32 现逻辑；POSIX 先找 `dirname(process.execPath)/npx`，再退回 PATH `npx`）
  - `hasCmd(c)`（win32 `where.exe`；POSIX `command -v`，python 探 `python3`）
  - `notify()`（win32 现 WinForms；darwin `osascript display notification`；失败静默）
  - `PULL_SCRIPT`：win32 现 `dshfiles.ps1`；darwin `null` → 回拉写 `workspace_sync:{skipped:true,reason:'no_pull_script_on_platform'}`
- 原 5 个脚本只把硬编码换成对上述导出的引用；**Windows 默认取值与现行为逐字节一致**。
- 节点枚举：MCP 工具 schema 暴露 `['auto', LOCAL_TARGET, 'ibx_dsh']`（PC 上看不到 `mac_dsh`，Mac 上看不到 `pc_dsh`，避免误派）；`resolveAutoTarget`、`countInflightByTarget`、taskId 前缀（`mac-dsh-xxxxxx`）、`normalizeCwdForTarget`（mac ↔ `/data/home/workspace` 互转，`/Users/...` 不再被当成 ibx 路径）、`SENSITIVE_RE`（追加 `~/Library/Keychains`）全部以 `LOCAL_TARGET` 泛化。
- `write_tests` 模板里的 `E:\DSH-Workspace\sandbox-test` / `pwsh` 提示按 target 条件化。

## 2. 分期

| 期 | 内容 | 改动面 | 是否需你确认 |
|---|---|---|---|
| P0 前置核实 | 平板刷机完成且 `ssh opd-mac` 通；`node -v` ≥ 24（`zlib.zstdDecompressSync`）；macOS 上有可用的 `dsh` CLI（arm64）且 `dsh --profile sdk` 能跑、opencode-go 模型就绪；`npx instabox` 可用 | 只读 | 否 |
| P1 客户端双端化（PC 先落地） | 新增 platform 模块 + 改 5 个脚本；扩 `agent-hub-cwdfix.test.mjs` 加 mac 用例、新增 `agent-hub-platform.test.mjs`；PC 上 `node --test` 全绿 + 派 1 条 `pc_dsh` simple 与 1 条 `ibx_dsh` simple 回归 | `C:\Users\19522\.dsh\`（改前 `.bak-mac-v1` 备份） | **是**（改编排链路） |
| P2 服务端 `mac_dsh` | 先只读拉取线上 `/opt/fhaz-tasks/tasks-hub.py`、`index.html` 与本地副本比对 → 按 F4 七处 + 胶囊打补丁 → 出 diff 给你 → 备份后替换并 `systemctl restart fhaz-tasks` | LA VPS | **是**（服务端） |
| P3 Mac 部署与验收 | scp 6 个 `.mjs` + `sdk-lean.yml` 到 `/Users/erhai/.dsh/`；拷 token / instabox key 并 `chmod 600`（Lead 亲做）；配 3 个宿主（见 §3）；验收（见 §4） | 平板 | **是**（拷凭据） |

> P1 不依赖 P2：由 F3，服务端未改前 `mac_dsh` 任务也能入库、流转、出 Token 统计，只是看板没有 Mac 胶囊、模型目录上报会被拒、看板「重试」会生成错误的 `ibx-dsh-` 前缀。P2 可以在 P1 之后任何时间做。

## 3. Mac 端宿主挂载（P3）

| 宿主 | 文件 | 关键字段 |
|---|---|---|
| Antigravity | `~/.gemini/config/mcp_config.json` | `command: <node 绝对路径>`，`args: ["/Users/erhai/.dsh/agent-hub-mcp.mjs"]`，`env: {AGENT_HUB_CALLER: "mac_antigravity"}` |
| Codex | `~/.codex/config.toml` | `[mcp_servers.agent-hub]` 同上，`AGENT_HUB_CALLER = "mac_codex"` |
| DSH | `~/.dsh/cordis.patch.yml` | 同名 stdio 服务，`AGENT_HUB_CALLER: mac_dsh`；如启用 `dsh-agy-link`，desktop patch 保持 `mcpSchemaDoctor: false` |

另需同步一份 Mac 版全局规则：把规则/技能里的 `node C:\Users\19522\.dsh\agent-hub-wait.mjs` 改写为 `node ~/.dsh/agent-hub-wait.mjs`（不改 PC 原文件）。

## 4. 验收

1. Mac：`node --test ~/.dsh/agent-hub-*.test.mjs` 全绿。
2. Mac Antigravity 派 1 条 `mac_dsh` `audit_readonly`（`simple`）+ 1 条 `ibx_dsh` simple；Mac Codex 派 1 条 `mac_dsh`。
3. 看板核对：状态流转、`caller` 正确、Token 统计、会话自动清理、（P2 后）Mac 胶囊与在途数独立。
4. 中止测试：Mac 上 `agent_abort` 一条运行中的任务，`ps` 确认无残留 `dsh` / `instabox ssh` 孤儿进程。
5. PC 回归：P1 后 PC 派 `pc_dsh` + `ibx_dsh` 各 1 条，行为不变。

## 5. Wave 3 分工（拍板后）

- **Lead 亲做**：`agent-hub-platform.mjs`、worker 的 spawn/kill/回拉核心分支、mcp 路由与枚举、服务端补丁与 `index.html` 胶囊（UI）、凭据拷贝、终验。
- **DSH（`standard`，写白名单互斥）**：① `agent-hub-platform.test.mjs` + cwdfix mac 用例（只写这两个测试文件）；② catalog.mjs 双端化（只写该文件）；③ 线上/本地 `tasks-hub.py` 差异压缩（`log_compress`，只读）。

## 5.5 审计吸收（v2，2026-12-19）

审计结果：A=`PASS_WITH_NOTES`（`pc-dsh-7153d6`），B=`BLOCK`（`pc-dsh-c66903`）。下列条目均已由 Lead 回读原文核实（`mcp:523-537`、`worker:1660-1676`、`hub:1287/1593-1662`），并并入方案：

| # | 审计发现 | 性质 | v2 处置 |
|---|---|---|---|
| 1 | LA 登记失败仍 spawn worker（`mcp:530`）；worker 等锁 30 分钟超时后直接开跑（`worker:1663-1674`），写路径锁可被绕开 | 现有缺陷，Mac 增加写入方 | **mac_dsh 首期只开 `readonly`**；`mode=write` 在 Mac 上 fail-closed（Hub 登记失败或锁等待超时 → 任务置 `failed`，不开跑）。PC 现行为不动，另列待办 |
| 2 | 看板「重试/续跑」只写库、无人执行；mac 的检查点路径会沿用 ibx 路径（`hub:1604-1615`） | 现有行为 | 方案 §6 改为定论：重试记录无执行方；P2 补 mac 检查点路径与 `mac-dsh` 前缀 |
| 3 | taskId 仅 24 bit 且 mac 会落到 `ibx-dsh-` 前缀；`_patch_task` 无归属校验（`hub:1287`） | 部分由本方案引入 | 新增 `mac-dsh-` 前缀；随机段由 3 字节增至 4 字节；归属校验列为 Hub 待办，不阻塞 |
| 4 | `SENSITIVE_RE` 漏 `fhaz-tasks/token`、`instabox/key`、`~/Library/Keychains`（`mcp:386`、`worker:281`） | 现有缺口，Mac 放大 | P1 一并补全，mcp 与 worker 两处同步 |
| 5 | POSIX 下 spawn 无 `detached`（`worker:976-998`）；退出前需等 SIGKILL 完成（`worker:1600/1650`） | 方案遗漏 | `killTree` 要求所有子进程 `detached:true`；退出路径 await 5 s |
| 6 | `osascript` 通知文本未转义 | 方案遗漏 | 任务标题经 `JSON.stringify` 转义并截断 80 字符；或默认静默 |
| 7 | worker 里仍有按 `pc_dsh` 分支的点：`:967`（runSdk）、`:305`（capabilities）、`:1462`（会话清理）、`:1613`（finalize）、`:948/1692`（锁重试）、`:1043-1064`（pull scope） | 方案 §1 导出不足 | 全部改为「`target === LOCAL_TARGET`」泛化，补进 P1 改动清单 |
| 8 | catalog 写死 `cmd.exe`/`pc_dsh`（`catalog:139/195/221`） | 已列 | 保持 |
| 9 | `zstdDecompressSync` 最低 Node 22.15 / 23.8，非必须 24 | 原结论有误 | P0 前置改为 Node ≥ 22.15 |
| 10 | APFS 大小写不敏感与软链可绕过路径锁 | 仅影响写 | 首期只读，暂不处理；开写任务前再规范化路径 |

**取舍**：B 建议「Mac 先只派 `ibx_dsh`」。v2 折中：Mac 首期同时支持 `mac_dsh`（只读）与 `ibx_dsh`，写任务一律走 `ibx_dsh`；这样既拿到 Mac 本机检索能力，又不引入新的写锁风险。

## 6. 已知限制 / 不做

- 不做跨设备派发（PC → `mac_dsh`、Mac → `pc_dsh`）：没有 claim 接口，若要做需新增 Hub 拉取式 worker，属另一个项目。
- Mac 暂无三端同步：`mac_dsh` 产物留在 Mac 本地 `~/Workspace`；`ibx_dsh` 回拉在 Mac 上跳过（等一月底换 VPS 后的同步方案）。
- 看板「重试/续跑」按钮（`_retry_task`）只写库、无人执行（`hub:1593-1662`，PC 同理）；Mac 上续跑一律在宿主里用 `resume_from`。
- `mac_dsh` 首期仅 `readonly`；写任务走 `ibx_dsh`。
