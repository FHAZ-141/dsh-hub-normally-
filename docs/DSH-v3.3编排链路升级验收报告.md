# DSH 编排链路 v3.3 结构性升级 — 验收报告

生成时间：2026-12-14 13:35 (Asia/Hong_Kong)
执行人：Lead（DSH 桌面端）
任务来源：用户 v3.3 任务单（4 项改造 + 5 场景单测 + 冒烟验收）

---

## 0. 一句话结论

四项改造全部落地并通过验收：**17 项纯逻辑单测 + 20 项 MCP 集成测试 + 27 项 Hub 端到端探针 + 13 项真实 worker 中止/检查点断言，全部 PASS**，另有一条真实派发冒烟（`pc-dsh-bf8368`）跑通并实测到「两阶段降步」与「Win32Error 5 停 shell 改内置工具」两条新行为。

---

## 1. 备份清单（可回滚）

| 节点 | 文件 | 改前大小 | 备份 | 校验 |
|---|---|---|---|---|
| PC | `C:\Users\19522\.dsh\agent-hub-worker.mjs` | 65,483 B | `.bak-v3.3` | sha256 一致 |
| PC | `C:\Users\19522\.dsh\agent-hub-mcp.mjs` | 25,342 B | `.bak-v3.3` | sha256 一致 |
| PC | `C:\Users\19522\.agents\skills\dsh-orchestrator\SKILL.md` | 12,846 B | `.bak-v3.3` | sha256 一致 |
| LA VPS | `/opt/fhaz-tasks/tasks-hub.py` | 74,129 B | `.bak-v3.3` | sha256 `bd590651…d525` |
| LA VPS | `/opt/fhaz-tasks/index.html` | 156,625 B | `.bak-v3.3`（另存 `.bak-v3.3-2`） | sha256 `69f7974b…424e` |
| LA VPS | `/var/lib/fhaz-tasks/tasks.db` | 2.7 MB | `.bak-v3.3-<时间戳>`（先 `wal_checkpoint(TRUNCATE)`） | — |

新增文件（非替换，无需备份）：
- `C:\Users\19522\.dsh\agent-hub-watchdog.mjs` — 看门狗/检查点纯逻辑（零 I/O）
- `C:\Users\19522\.dsh\agent-hub-watchdog.test.mjs` — 17 项单测

**未触碰**：`E:\Deepseek Workspace` 的任何 NTFS ACL、任何凭据/密钥目录。

---

## 2. 四项改造实现位置与做法

### 改造一：语义兜圈看门狗（替代 60 步一刀切）

**核心变更**：`agent-hub-worker.mjs` 的 `abortTimer`（每 3s 巡检）从「>60 步即杀」改为四道闸。

| 闸 | 触发条件 | 位置 |
|---|---|---|
| `ABORT_LOOP_NOOP`（**新增，主熔断**） | 最近 10 次工具调用滑窗内，**无写操作插入**时，同一 `(tool, argsHash)` ≥3 次；或同一 `(tool, argsHash, resultHash)` ≥3 次 | `agent-hub-watchdog.mjs` `createNoopWindow().note()` |
| `ABORT_STALLED` | 无新事件 > 5 分钟（原样保留） | worker `abortTimer` |
| `ABORT_LOOP_ERROR` | 连续 3 次同类报错（原样保留） | worker `abortTimer` |
| `ABORT_MAX_STEPS`（**退居防爆底线**） | 工具步数 > 分档上限 | `resolveStepLimit()` |

**关键设计决策**：
1. **写操作清空只读重复史**——这是 `edit → npm test → edit → npm test` 不被误杀的根本原因。写操作即「有进展」。
2. **只在 `tool/result` 落窗**（不在 `tool/call` 也落）。若两端都落，一次调用会被算成两条，同一 `(tool,args)` 调两次就到 4 条，条件 a 立刻误熔断。这是实现过程中发现并修掉的真实缺陷。
3. **先判条件 b 再判条件 a**。b 是 a 的严格子集，先判 a 会让 b 永远不可达、报错原因失真。**这是单测抓出来的**（原实现顺序反了）。
4. **步数分档**：`simple=80 / standard=180 / complex=250`，`mode=readonly` 抬到不低于 180；`max_steps` 优先、封顶 300。

### 改造二：源头降步与只读检查点

**模板静态后缀**（`TEMPLATE_STATIC_SUFFIX`，`audit_readonly` / `redteam_review`）新增：
- 两阶段执行：阶段 A 单次只读脚本批量提取，阶段 B 仅对疑点精准复核；禁止不分阶段逐文件全量扫描
- 平台红线：`Win32Error 5` / `grantWrite` ACL 拒绝时立即停 shell，改 `read/glob/grep` 分块完成，禁止反复触发同一报错
- 检查点：每完成一个模块/文件组输出 `## [CHECKPOINT]` 阶段结论块；**readonly 严禁为此写盘**

**路由微调**（`agent-hub-mcp.mjs` `resolveAutoTarget`）：纯 `audit_readonly`（prompt/cwd 无本机盘符、无 `git status`/`pwsh`）在 `node:"auto"` 下默认走 `ibx_dsh`。

**Worker 内存缓冲**：`createCheckpointBuffer()` 在内存累积，运行期**不写同步树**（避免 bisync 抖动）。只在 `finish()` 走到非 completed 且 `hasSalvageable()` 时一次性 flush。

### 改造三：`partial_completed` 全链路收口 + 无损续跑

| 位置 | 变更 |
|---|---|
| `tasks-hub.py` `TERMINAL` | 加入 `"partial_completed"` |
| `tasks-hub.py` `/api/stats/7d` | 单独 `partial_completed` 计数，同时计入 `completed` 桶，不算 `failed` |
| `tasks-hub.py` `_nodes_health()` | 无需改（`inflight` 本就只算 running/queued） |
| `tasks-hub.py` PATCH 终态钩子 | 无需改（已按 `TERMINAL` 集合判断，加值即生效） |
| `tasks-hub.py` `_retry_task` | 新增 `resume:true` 分支，注入检查点路径 + 读写区分铁律 |
| `tasks-hub.py` `/api/settings` | 下发 `watchdog` 生效参数 |
| `tasks-hub.py` `WD_DEFAULTS` | 新增 `max_steps/noop_window/noop_repeat` |
| `agent-hub-mcp.mjs` `TERMINAL` | 加入 `partial_completed`（`agent_wait` 立即返回） |
| `agent-hub-mcp.mjs` `agent_submit` | 新增 `max_steps`、`resume_from` 两个可选参数 |
| `index.html` | `.status-partial_completed` 样式、`statusLabel` 映射、`resumeTaskFrom()`、抽屉「从检查点续跑」按钮、KPI 分列 |

**Resume 语义**（与原任务继承关系）：
- `readonly`：先读检查点确认已完成项，**严禁重复扫描**，只处理剩余项并合并结论
- `write`：动手前先 `git status` + `git diff` 核对磁盘实际状态，再续做，交付前执行自检门禁
- 继承：`parent_task_id` / `cwd` / `mode` / `preset` / `template` / `allowed_write_paths`

### 改造四：规则同步 + 单测 + 验收

`SKILL.md` 更新三处：§2 新增「大范围文档校验/审计按文件域拆片并发 2–4 子任务」硬要求 + auto 路由说明；§4 重写止损条款为四道闸 + 新增 `partial_completed` 处置优先级；常见坑新增 3 条（把 partial 当 aborted、终态清单漏改、readonly 写检查点文件）；验收清单新增 2 条。

---

## 3. 测试与验收结果

### 3.1 语法检查（全绿）

```
watchdog.mjs = 0   worker.mjs = 0   mcp.mjs = 0   watchdog.test = 0
tasks-hub.py → python3 -m py_compile OK（服务器同版本校验）
```

### 3.2 单测 `node --test`（17/17 PASS）

| 场景 | 用例 | 结果 |
|---|---|---|
| **场景 1** | `edit → npm test → edit → npm test` 循环 5 轮不触发任何熔断 | PASS |
| 1b | 只读 2 次 + 写 1 次 + 只读 2 次，写操作清空计数后不熔断 | PASS |
| **场景 2** | 无写插入的 3 次同参数只读调用精准拦截（条件 a） | PASS |
| 2b | 参数与输出完全一致触发条件 b | PASS |
| 2c | 参数不同视为不同调用，不熔断 | PASS |
| 2d | 滑窗越界后旧记录不再计入 | PASS |
| 2e | 键序不同的等价参数得到同一哈希 | PASS |
| **场景 3** | 检查点从 `## [CHECKPOINT]` 处截取到末尾 | PASS |
| 3b | 无 CHECKPOINT 但文本够长仍可 salvage | PASS |
| 3c | 启动即崩不得判定为可 salvage | PASS |
| 3d | 落盘内容含 `status=partial_completed` 与任务 ID | PASS |
| 步数 | simple=80 / standard=180 / complex=250 | PASS |
| 步数 | readonly 不低于 180 | PASS |
| 步数 | max_steps 封顶 300、0/非法回落默认 | PASS |
| 事件 | 真实 `tool/result` 结构取文本 | PASS |
| 事件 | 报错事件仍可取到可哈希信号 | PASS |
| 事件 | `tool/call` 的 arguments 字符串/对象同一哈希 | PASS |

### 3.3 MCP stdio 集成测试（20/20 PASS）

验证 `tools/list` 暴露 `max_steps`(max=300)/`resume_from`、`required` 仍只有 `preset/prompt`、模板枚举未变、`agent_wait` 对 `partial_completed` **1ms 立即返回**（不挂到超时）、`resume_from` 对不存在/已完成任务返回 `RESUME_DENIED`、`max_steps=999` 被钳到 300、未传新参数时 spec 不含 `max_steps`、`readonly + allowed_write_paths` 仍被 `POLICY_DENIED`。

### 3.4 Hub 端到端探针（27/27 PASS，`probe-hub-v33.sh`）

**场景 4（partial_completed 全链路）12 项**：写锁获取 → 同路径排队 + `lock_waiting_for` 指向持锁者 → 置 `partial_completed` 后**锁自动释放** + `finished_at` 补齐 → **排队任务自动唤醒为 running 并取得锁** → `inflight` 不计 `partial_completed` → 全终态后 `inflight` 归零 → `stats/7d` 含 `partial_completed` 字段且有计数 → 看门狗不改写 partial 任务。

**场景 5（Resume）15 项**：write 任务续跑创建成功、`caller=dashboard-resume`、标题带续跑标记、注入检查点路径、**未误用 readonly 铁律**、带 `git status` 铁律、继承 `parent_task_id`/`mode`/`allowed_write_paths`；readonly 任务续跑带「严禁重复扫描」铁律、未误用 git 铁律、继承 `mode=readonly`/`template=audit_readonly`。探针结束自动清理全部 `probe-` 记录。

### 3.5 真实 worker 中止/检查点冒烟（13/13 PASS，`smoke-v33b.mjs`）

起真实 worker 跑 `audit_readonly` → 等日志出现 `[checkpoint] captured` → 写 abort 文件 → 断言：

- 终态降级为 `partial_completed`（**不是空壳 aborted**）
- `current_step` = 部分完成（已留检查点）
- `result_text` 是 4 栏摘要 + 已完成边界 + 未完成边界 + 检查点路径
- 检查点落盘 `E:\Deepseek Workspace\scratch\pc-dsh-smku6qon.md`，头部 `status=partial_completed`，含任务 ID、模式、步数、阶段产出原文
- `error_text` 记录中止原因

落盘样例（761 B）：
```
<!-- agent-hub checkpoint: task=pc-dsh-smku6qon status=partial_completed captured=2026-12-14T05:33:24.939Z -->
# 检查点：v3.3 冒烟B：中止后 partial_completed
- 任务 ID：`pc-dsh-smku6qon`   - 目标节点：`pc_dsh`   - 模式：`readonly`
- 已用工具步数：6   - 捕获检查点次数：2
## 阶段产出（检查点原文）
## [CHECKPOINT]
- 已确认：`smoke-v33.mjs` 存在，前 10 行已读到……
```

### 3.6 真实派发冒烟（`pc-dsh-bf8368`，completed，21s，6 步）

`agent_submit({template:'audit_readonly', mode:'readonly', preset:'standard'})` 全链路跑通。**两条新行为被实测命中**：

1. **两阶段降步生效**：子任务主动说明「用一条命令批量清点，改用内置 glob 工具一次取全」
2. **`Win32Error 5` 红线生效**：原话「执行时先报 `Win32Error 5`，在 grantWrite 阶段被 ACL 拒绝，于是**按红线改用 read、glob、grep 内置工具完成，未再重试 shell**」

Hub 记录核对：`status=completed`、`tool_count=6`、`template=audit_readonly`、`mode=readonly`、`model=deepseek-v4.1-flash`、`effort=high`、`finished_at=2026-12-14T05:35:07Z`；`/api/nodes/health` 显示 `inflight=0`、`active_locks=0`（无残留锁）。

---

## 4. 需注意的既有问题（**非本次改动引入**）

### 4.1 `simple` 档的 effort 配置矛盾（建议修复，本次未动）

首次冒烟用 `preset:'simple'` 失败：
```
initialize 失败：provider "opencode-go" model "hy4-flash" does not support reasoning effort "medium"
```

根因链：
- Hub `DEFAULT_PRESETS` 里 `simple` = `{model:'hy4-flash', effort:'low'}`
- `agent-hub-mcp.mjs` 的 `MODEL_EFFORTS['hy4-flash'] = ['medium','high','xhigh','max']`（**不含 low**）
- `resolveEffortUpward('hy4-flash','low')` 向上映射到 `medium`
- 但 SDK 侧对 `hy4-flash` 只接受 high/xhigh/max，`medium` 被拒

**这是 v3.3 之前就存在的配置不一致，与本次改动无关**（改动用 `standard` 档跑通）。建议后续把 `MODEL_EFFORTS['hy4-flash']` 改为 `['high','xhigh','max']`，或把 `simple` 预设的 effort 改成 `high`。

### 4.2 SDK 流式事件无实时 context 字段（已按指令跳过）

任务单要求「若核查确认 SDK 流式事件包含实时单轮 context 大小，增加告警；若不含则跳过并注明」。

实测 12 个大 `session.v4.jsonl.zstd`：
- `request/context` 事件的 data **只有** `{provider, model, contextWindow}`，`contextWindow` 是模型上限（如 192000 / 1048576），**不是当前占用**
- `step/end` / `turn/end` 的 data 不含 usage
- usage 只在 `assistant/attempt.stream[].chunk.usage`（`inputTokens/outputTokens/totalTokens`）

**结论：无法从流式事件稳定取得实时单轮 context 大小 → 该项按指令跳过，未写空判断。**

### 4.3 运行中的 MCP 进程需重启才吃到新代码

当前两个 `agent-hub-mcp.mjs` 进程（PID 20884 / 38364，12:12 启动）是**旧代码**。`agent_submit` 的 `max_steps` / `resume_from` 参数要等桌面端重启（或插件重载）后才对 Lead 会话可见。

**但 worker 侧改动已全程生效**——每个任务都 `spawn(process.execPath, [WORKER_PATH, taskId])` 起新进程，所以看门狗、检查点、partial_completed 降级、模板两阶段指令在冒烟里都已经实测到了。

> 未擅自重启桌面端：会中断用户当前会话。已通过独立 MCP 子进程（3.3 节）完整验证新代码可用。

---

## 5. 受限制未完成项

| 项 | 原因 |
|---|---|
| `ibx_dsh` 侧 worker 端冒烟 | 本机改动只落在 PC 侧 `~/.dsh/`。ibx 任务由同一 worker 经 ssh 拉起远端 dsh，检查点落盘走同步树回落路径（已在代码里做双候选目录），但未在 ibx 上实跑一次中止场景。建议下次有 ibx 任务时顺带观察。 |
| 图上看板「从检查点续跑」按钮的 UI 点击验证 | 仅验证了后端 `/api/tasks/<id>/retry {"resume":true}` 与前端函数存在（`resumeTaskFrom` 在 serve 出的页面里出现 2 次），未做浏览器实点。 |
| 老任务历史数据 | `partial_completed` 是新状态，历史 249 条 completed / 56 aborted / 13 failed 不受影响；`stats/7d` 里 `partial_completed` 从 0 起算。 |

---

## 6. 回滚方法

```powershell
# PC 侧
Copy-Item "C:\Users\19522\.dsh\agent-hub-worker.mjs.bak-v3.3" "C:\Users\19522\.dsh\agent-hub-worker.mjs" -Force
Copy-Item "C:\Users\19522\.dsh\agent-hub-mcp.mjs.bak-v3.3"    "C:\Users\19522\.dsh\agent-hub-mcp.mjs" -Force
Copy-Item "C:\Users\19522\.agents\skills\dsh-orchestrator\SKILL.md.bak-v3.3" "C:\Users\19522\.agents\skills\dsh-orchestrator\SKILL.md" -Force
# agent-hub-watchdog.mjs / .test.mjs 可直接删除（worker 不再引用）
```

```bash
# LA VPS
cp -p /opt/fhaz-tasks/tasks-hub.py.bak-v3.3 /opt/fhaz-tasks/tasks-hub.py
cp -p /opt/fhaz-tasks/index.html.bak-v3.3 /opt/fhaz-tasks/index.html
systemctl restart fhaz-tasks
```

数据库无需回滚（`partial_completed` 只是 status 文本值，加进 `TERMINAL` 集合即兼容；若回滚代码，历史里若有 partial 记录会被当活动任务——回滚时建议先 `UPDATE tasks SET status='aborted' WHERE status='partial_completed';`）。

---

## 7. 交付物清单

| 文件 | 说明 |
|---|---|
| `C:\Users\19522\.dsh\agent-hub-watchdog.mjs` | 新增：看门狗/检查点纯逻辑（零 I/O，可单测） |
| `C:\Users\19522\.dsh\agent-hub-watchdog.test.mjs` | 新增：17 项单测 |
| `C:\Users\19522\.dsh\agent-hub-worker.mjs` | 改造：看门狗四道闸、检查点缓冲+落盘、partial_completed 降级、两阶段模板 |
| `C:\Users\19522\.dsh\agent-hub-mcp.mjs` | 改造：TERMINAL、max_steps、resume_from、auto 路由 |
| `C:\Users\19522\.agents\skills\dsh-orchestrator\SKILL.md` | 改造：四道闸说明、partial 处置优先级、拆片并发规则 |
| LA `/opt/fhaz-tasks/tasks-hub.py` | 改造：TERMINAL、stats 分桶、resume 分支、watchdog settings |
| LA `/opt/fhaz-tasks/index.html` | 改造：partial 徽章、续跑按钮、KPI 分列 |
| `E:\DSH-Workspace\scratch\v33\probe-hub-v33.sh` | 验收探针：场景 4+5 共 27 项 |
| `E:\DSH-Workspace\scratch\v33\smoke-v33b.mjs` | 验收探针：真实 worker 中止+检查点 13 项 |
| `E:\DSH-Workspace\scratch\v33\mcp-v33.test.mjs` | 验收探针：MCP stdio 集成 20 项 |
