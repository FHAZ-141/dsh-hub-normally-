#!/usr/bin/env node
/**
 * agent-hub-worker.mjs — 单个任务的后台执行器（Node 24 原生 ESM，零第三方依赖）
 * 用法：node agent-hub-worker.mjs <task_id>
 */
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  readFileSync, writeFileSync, renameSync, appendFileSync,
  existsSync, mkdirSync, unlinkSync, readdirSync, rmSync, statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';
// v3.3 看门狗/检查点纯逻辑（零 I/O，可被 node --test 直接覆盖）。
// worker 只在这里 import 一次，保证「被测代码 == 线上代码」。
import {
  createNoopWindow,
  createCheckpointBuffer,
  stableArgsHash,
  extractToolResultText,
  sha16,
  resolveStepLimit as resolveStepLimitPure,
  normalizeCwdForTarget,
  extractTurnEndError,
  formatNoResultError,
} from './agent-hub-watchdog.mjs';

const taskId = process.argv[2];
if (!taskId) {
  process.stderr.write('用法：node agent-hub-worker.mjs <task_id>\n');
  process.exit(2);
}

const TASK_DIR = path.join(
  process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'),
  'agent-hub', 'tasks',
);
const SPEC_PATH = path.join(TASK_DIR, `${taskId}.json`);
const LOG_PATH = path.join(TASK_DIR, `${taskId}.log`);
const ABORT_PATH = path.join(TASK_DIR, `${taskId}.abort`);
const TOKEN_PATH = path.join(homedir(), '.config', 'fhaz-tasks', 'token');
const TASKS_BASE = 'https://tasks.fhaz141.com';
const IBX_BASE = process.env.INSTABOX_API_BASE || 'https://api.instabox.sh/v1';
const MACHINE = 'fhaz141';
const PULL_SCRIPT = 'E:\\Deepseek Workspace\\vps-nodes\\dshfiles.ps1';
const PULL_TIMEOUT_MS = 75000;   // dshfiles -Pull 硬上限，超时只记 workspace_sync
const SHUTDOWN_TIMEOUT_MS = 3000; // shutdown 短超时，超时直接杀进程树
// v3.2：pc_dsh 瘦身 overlay（禁用 cua-driver / zafiro-phone / zafiro-tab）。
// 仅作用于 --profile sdk 的派发子进程，不改全局 cordis.patch.yml，不影响 desktop。
const SDK_LEAN_PATCH = path.join(homedir(), '.dsh', 'sdk-lean.yml');
mkdirSync(TASK_DIR, { recursive: true });

function log(...a) {
  try {
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${a.join(' ')}\n`);
  } catch {}
}
function safeErr(e) { return e && e.message ? e.message : String(e); }

// ---------- 本地任务状态（原子写） ----------
let state = {};
try { state = JSON.parse(readFileSync(SPEC_PATH, 'utf8')); } catch { state = {}; }
state.task_id = taskId;
state.status = state.status || 'running';
state.current_step = state.current_step || '准备中';
state.tool_count = Number(state.tool_count) || 0;
state.recent_events = Array.isArray(state.recent_events) ? state.recent_events : [];
state.started_at = state.started_at || new Date().toISOString();
state.updated_at = new Date().toISOString();

const calledTools = new Set();
let sawUnnamedTool = false;
let lastEventAt = Date.now();
let lastErrSig = '';
let consecutiveErrCount = 0;
let readonlyNetRetried = false;
let fallbackIdx = 0;

// ==================== v3.3 语义兜圈看门狗 ====================
// 设计目标：取消「60 步一刀切强杀」，改为按「有没有实际进展」判断。
// 滑窗只保留最近 NOOP_WINDOW 次工具调用，每条记录
// { tool, argsHash, resultHash, isWrite }。
// 判定（二选一命中即熔断）：
//   a) 无写操作插入时，同一 (tool, argsHash) 在窗内出现 >= NOOP_REPEAT 次；
//   b) 同一 (tool, argsHash, resultHash)（参数与输出完全一致）在窗内出现 >= NOOP_REPEAT 次。
// 只要有写/编辑类工具调用，就把「只读类」的重复计数整体清零，避免
// `edit -> npm test -> edit -> npm test` 这种正常开发循环被误判为兜圈。
const noopWindow = createNoopWindow();
const pendingCalls = new Map();   // callId -> { tool, argsHash, isWrite }，等 tool/result 补齐 resultHash
let toolCallCount = 0;            // 独立的工具调用计数（落窗只在 result 侧，避免同一次调用记两条）
let noopAbortArmed = true;        // 熔断只触发一次（finish 幂等已兜住，这里再省一次日志噪音）
let pendingNoopReason = '';       // onEvent 里检出兜圈后挂起原因，交给看门狗定时器统一收尾

// 看门狗定时器调用：把 onEvent 检出的兜圈原因取走（一次性）。
function detectNoopLoop() {
  const r = pendingNoopReason;
  pendingNoopReason = '';
  return r;
}

function toolIsWrite(normName) {
  return WRITE_TOOL_NAMES.has(normName);
}

// 记录一次工具调用到滑窗；返回 null 表示未触发，返回字符串表示触发原因。
// 判定逻辑在 agent-hub-watchdog.mjs 里（零 I/O，可被 node --test 直接覆盖），
// 这里只做转调——保证「被测的代码就是线上跑的代码」。
function noteToolCall(entry) {
  return noopWindow.note(entry);
}

// 步数上限：退居「防爆底线」。实现在 watchdog 模块里（同样为了可单测）。
function resolveStepLimit() {
  return resolveStepLimitPure(state);
}

// ==================== v3.3 检查点（CHECKPOINT）内存缓冲 ====================
// 约定：长任务每完成一个模块/文件组，在助手输出流里输出 `## [CHECKPOINT]` 阶段结论块。
// worker 只在内存里累积（运行期绝不写同步树，避免 dshfiles bisync 抖动）；
// 只在「止损 / 用户中止 / 有检查点但没跑到终态」时一次性落盘 scratch/<taskId>.md。
// 缓冲实现同样在 watchdog 模块里（可单测）；worker 只负责在事件流里喂文本。
const checkpointBuf = createCheckpointBuffer();

function captureCheckpoint(text) {
  const s = String(text || '');
  if (!s.trim()) return;
  const hit = checkpointBuf.capture(s);
  if (hit) log('[checkpoint] captured #' + checkpointBuf.count() + ' len=' + checkpointBuf.best().length);
}

function hasSalvageableOutput() {
  return checkpointBuf.hasSalvageable();
}

function bestSalvageText() {
  return checkpointBuf.best();
}

// 把检查点一次性落盘，返回落盘路径（失败返回 ''）
function flushCheckpointToDisk(text) {
  try {
    const body = String(text || '').trim();
    if (!body) return '';
    const head = [
      `<!-- agent-hub checkpoint: task=${taskId} status=partial_completed captured=${new Date().toISOString()} -->`,
      `# 检查点：${state.title || taskId}`,
      '',
      `- 任务 ID：\`${taskId}\``,
      `- 目标节点：\`${state.target || '-'}\``,
      `- 模式：\`${state.mode || '-'}\``,
      `- 模板：\`${state.template || '-'}\``,
      `- 工作目录：\`${state.cwd || '-'}\``,
      `- 已用工具步数：${Number(state.tool_count) || 0}`,
      `- 捕获检查点次数：${checkpointBuf.count()}`,
      '',
      '## 阶段产出（检查点原文）',
      '',
      body,
      '',
    ].join('\n');
    // 首选双端统一的同步树目录（ibx 任务经 InstaBox 同步链回落到同一路径）；
    // 若同步树因 ACL/bisync 暂时不可写，退到本机任务目录，保证检查点绝不丢。
    const candidates = [
      'E:\\Deepseek Workspace\\scratch',
      path.join(TASK_DIR, 'scratch'),
    ];
    for (const dir of candidates) {
      try {
        mkdirSync(dir, { recursive: true });
        const p = path.join(dir, `${taskId}.md`);
        writeFileSync(p, head, 'utf8');
        log('[checkpoint] flushed:', p, 'len=' + head.length);
        return p;
      } catch (e) { log('[checkpoint] flush to', dir, 'failed:', safeErr(e)); }
    }
    return '';
  } catch (e) { log('[checkpoint] flush failed:', safeErr(e)); return ''; }
}

// 绝对静态前缀（字节级恒定：严禁含时间戳、taskId 或动态路径，确保同波次命中 Prompt Cache）
const STATIC_PREFIX_COMMON = [
  '【Agent Hub 子任务执行契约】',
  '1. 安全红线：严禁读取/打印 .env*、*.pem、*.key、*secret*、*credential*、Token 或密码；严禁调用 cua-driver；严禁再次调用 agent_submit 套娃。',
  '2. 短回包契约：最终回复严格控制在 400 字以内，固定使用以下 4 栏结构：',
  '   - 结论：...',
  '   - 变更或涉及文件：...',
  '   - 阻塞项：无 / ...',
  '   - 详单路径：见任务正文附带路径（无则填 无）',
].join('\n');

const TEMPLATE_STATIC_SUFFIX = {
  audit_readonly: [
    '3. 模板约束（audit_readonly）：严格只读，禁止修改任何文件或运行写入命令，缺工具如实报告。',
    '4. 两阶段执行（降步硬要求）：阶段 A——先用单次只读脚本一次性批量提取差异/结构/清单（能用一条命令取到的绝不拆成多条）；阶段 B——仅对阶段 A 暴露出的疑点做精准逐点复核。禁止不分阶段地逐文件全量扫描。',
    '5. 平台红线：若在 pc_dsh 上 shell 返回 `Win32Error 5` 或 `grantWrite`/ACL 拒绝，立即停止重试 shell，改用内置文件读取工具（read/glob/grep）分块读取完成同一目标；禁止反复触发同一个 shell 报错。',
    '6. 检查点：每完成一个模块/文件组，在回复流中输出一行 `## [CHECKPOINT]` 起头的阶段结论块（已确认结论 + 待复核项）。readonly 模式严禁为此写盘，检查点只出现在回复流里。',
  ].join('\n'),
  redteam_review: [
    '3. 模板约束（redteam_review）：严格只读红队评审，按 P0/P1/P2 分级列出边界缺陷与可执行修复建议。',
    '4. 两阶段执行：阶段 A 先批量取到攻击面清单/配置/入口代码，阶段 B 再对高危项逐点深挖。shell 报 `Win32Error 5`/ACL 拒绝时立即改内置读取工具，不重试 shell。',
    '5. 检查点：每完成一类攻击面（认证/权限/注入/依赖）输出一行 `## [CHECKPOINT]` 起头的阶段结论块。',
  ].join('\n'),
  log_compress: [
    '3. 模板约束（log_compress）：将输入报错/测试日志归因压缩为 <=10 行关键根因与定位行号，严禁整段粘贴原日志。',
  ].join('\n'),
  write_tests: '3. 模板约束（write_tests）：【自检门禁】交付前必须自行跑通最小校验（如 node --check / py_compile / 对应单测；PC 需跑 pwsh 时优先用 E:\\DSH-Workspace\\sandbox-test），最终回复必须附退出码与最后 5 行输出；未通过则在止损前自修至通过。',
  static_deliverable: '3. 模板约束（static_deliverable）：仅生成零外链静态交付页或指定白名单文件，交付前自检 HTML/UTF-8 完整性。',
};

// v3.1(A1)：静态前缀必须逐字节恒定。此前 buildPromptText 把含动态 taskId 的
// [详单归档路径] 行插在 STATIC_PREFIX_COMMON 与任务正文之间，导致每个任务的
// 前缀都不同、prompt cache 前缀命中被打断。现在拆成两段：
//   STATIC_BLOCK  = STATIC_PREFIX_COMMON + 模板/写任务约束行（同模板/同 mode 完全一致）
//   DYNAMIC_BLOCK = 详单归档路径 + 任务正文（taskId 只出现在这一段末尾）
// 并且模板约束行统一成 "3." 编号，不再分叉成两种拼接顺序。
function buildStaticBlock(st) {
  const tpl = st && st.template ? TEMPLATE_STATIC_SUFFIX[st.template] : '';
  const writeGate = (!tpl && st && st.mode === 'write')
    ? '3. 写任务自检门禁：修改后交付前必须自检（node --check / py_compile / 单测），并在结论中附退出码与最后 5 行输出。'
    : tpl;
  return writeGate ? `${STATIC_PREFIX_COMMON}\n${writeGate}` : STATIC_PREFIX_COMMON;
}

function buildPromptText(st) {
  const staticBlock = buildStaticBlock(st);
  const scratchPath = st.target === 'pc_dsh'
    ? `E:\\Deepseek Workspace\\scratch\\${taskId}.md`
    : `/data/home/workspace/scratch/${taskId}.md`;
  const rawPrompt = String(st.prompt || '');
  const dynamicBlock = `[详单归档路径]: ${scratchPath}\n\n[任务正文]\n${rawPrompt}`;
  return `${staticBlock}\n\n${dynamicBlock}`;
}

// v3.1(A3)：写任务自检证据的轻量校验。只判断"回包里有没有自检痕迹"，
// 不解析、不阻断；命中缺失时返回一行告警，由 finish() 追加到 result_text 尾部。
const SELF_CHECK_MARKERS = [
  /退出码\s*[:=：]?\s*-?\d+/, /exit\s*(code)?\s*[:=]\s*-?\d+/i, /\brc\s*=\s*-?\d+/i,
  /node\s+--check/i, /py_compile/i, /npm\s+test/i, /node\s+--test/i, /pytest/i,
  /\bPASS(ED)?\b/, /\bOK\b/, /通过/, /自检/,
];
function writeSelfCheckWarning(status, text) {
  try {
    if (status !== 'completed') return '';
    if (!state || state.mode !== 'write') return '';
    const s = String(text || '');
    if (SELF_CHECK_MARKERS.some((re) => re.test(s))) return '';
    return '[WARN: 未检测到写任务自检退出码] 本任务 mode=write，但回包中没有退出码/编译或单测结果等自检证据，请人工复核改动。';
  } catch { return ''; }
}

function truncateUtf8(str, maxBytes = 16384) {
  const s = String(str || '');
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

function archiveScratchDetail(text) {
  try {
    if (!text || text.length <= 400) return;
    // v3.1(A2)：pc_dsh 与 ibx_dsh 统一落盘。ibx 任务经 InstaBox 同步链回到
    // E:\Deepseek Workspace\scratch，因此两节点都写同一个本地目录，便于统一检索。
    const dir = 'E:\\Deepseek Workspace\\scratch';
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${taskId}.md`), String(text), 'utf8');
  } catch (e) { log('[scratch] archive failed:', safeErr(e)); }
}
// 保守只读工具白名单：仅限确定无写入、无命令执行、无网络外发与无子代理派生的纯本地/远端文件只读工具。
const READ_ONLY_TOOL_NAMES = new Set([
  'read', 'read_file', 'glob', 'grep', 'grep_search', 'find_by_name',
  'list', 'ls', 'list_dir', 'view', 'view_file', 'view_file_outline', 'view_code_item',
]);
const WRITE_TOOL_NAMES = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'apply_patch',
  'create_file', 'replace_file_content', 'multi_replace_file_content',
]);
const SENSITIVE_PATH_RE = /(?:DSH-敏感文件-20261101|\/data\/home\/\.dsh\/secrets|[\\/]\.ssh(?:[\\/]|$)|[\\/]\.gnupg(?:[\\/]|$))/i;

function normPathCmp(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
function extractToolTargetPaths(ev) {
  const raw = ev?.data?.input || ev?.data?.arguments || ev?.data?.call?.input || ev?.data?.call?.arguments;
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return []; }
  }
  if (!obj || typeof obj !== 'object') return [];
  const out = [];
  for (const k of ['path', 'file_path', 'target_file', 'TargetFile', 'Path', 'file', 'dir', 'cwd']) {
    if (typeof obj[k] === 'string' && obj[k].trim()) out.push(obj[k].trim());
  }
  return out;
}
async function detectLocalCapabilities() {
  // v3.1(B9)：原实现只对 pc_dsh 探测，且硬编码 where.exe（Linux 无此命令），
  // 导致 ibx_dsh 侧 capabilities 恒为 null、/api/nodes/health 节点胶囊退化。
  // 注意：本 Worker 进程始终跑在 PC 上，ibx_dsh 任务是通过 ssh 拉起的远端 dsh，
  // 所以 ibx 的 capabilities 必须经 InstaBox exec 在远端探测，不能拿本机结果冒充。
  try {
    if (state.target === 'pc_dsh') {
      const hasCmd = (c) => spawnSync('where.exe', [c], { windowsHide: true, stdio: 'ignore' }).status === 0;
      return {
        node: process.version, platform: process.platform,
        rg: hasCmd('rg'), python: hasCmd('python'), git: hasCmd('git'),
      };
    }
    const mid = await ensureRunning();
    const cmd = [
      'printf "node=%s\\n" "$(node -v 2>/dev/null)"',
      'printf "arch=%s\\n" "$(uname -m 2>/dev/null)"',
      'command -v rg >/dev/null 2>&1 && printf "rg=1\\n" || printf "rg=0\\n"',
      'command -v python3 >/dev/null 2>&1 && printf "python=1\\n" || printf "python=0\\n"',
      'command -v git >/dev/null 2>&1 && printf "git=1\\n" || printf "git=0\\n"',
    ].join('; ');
    const r = await ibx(`/machines/${mid}/exec`, { method: 'POST', body: { cmd } });
    const kv = {};
    for (const line of String(r?.stdout || '').split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    if (!kv.node) return null;
    return {
      node: kv.node, platform: 'linux', arch: kv.arch || undefined,
      rg: kv.rg === '1', python: kv.python === '1', git: kv.git === '1',
    };
  } catch { return null; }
}

// ---------- Token 用量累加（只计数，不涉及任何凭据） ----------
// 事件结构：session.event -> ev.data.usage / ev.data.message.usage。
// SDK 为 camelCase：inputTokens / outputTokens / reasoningTokens /
// cacheReadTokens / cacheWriteTokens / totalTokens；同时兼容 snake_case 与
// OpenAI 的 prompt/completion 命名。SDK 中 input/cacheRead/cacheWrite/output
// 四个桶互斥，因此缺 totalTokens 时用四者相加。
const usage = {
  input_tokens: 0,
  output_tokens: 0,
  reasoning_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  total_tokens: 0,
  cost: 0,
};
let usageEvents = 0;       // 带 usage 的事件条数
let turnCount = 0;         // turn/end 轮数
let turnHasUsage = false;  // 当前轮是否已逐条累加过（避免 turn/end 重复计）
let costSeen = false;
const usageStartedAt = Date.parse(state.started_at) || Date.now();

function numOf(...vals) {
  for (const v of vals) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  }
  return 0;
}

function pickUsage(ev) {
  const cands = [
    ev?.data?.usage,
    ev?.data?.message?.usage,
    ev?.data?.result?.usage,
    ev?.data?.delta?.usage,
    ev?.usage,
  ];
  for (const u of cands) if (u && typeof u === 'object' && !Array.isArray(u)) return u;
  return null;
}

function addUsage(u) {
  const input = numOf(u.inputTokens, u.input_tokens, u.promptTokens, u.prompt_tokens);
  const output = numOf(u.outputTokens, u.output_tokens, u.completionTokens, u.completion_tokens);
  const reasoning = numOf(
    u.reasoningTokens, u.reasoning_tokens,
    u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens,
    u.output_tokens_details && u.output_tokens_details.reasoning_tokens,
  );
  const cacheRead = numOf(
    u.cacheReadTokens, u.cache_read_tokens, u.cache_read_input_tokens,
    u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens,
  );
  const cacheWrite = numOf(u.cacheWriteTokens, u.cache_write_tokens, u.cache_creation_input_tokens);
  let total = numOf(u.totalTokens, u.total_tokens);
  if (!total) total = input + output + cacheRead + cacheWrite;
  const cost = numOf(u.cost, u.costUsd, u.cost_usd, u.totalCost, u.total_cost);
  usage.input_tokens += input;
  usage.output_tokens += output;
  usage.reasoning_tokens += reasoning;
  usage.cache_read_tokens += cacheRead;
  usage.cache_write_tokens += cacheWrite;
  usage.total_tokens += total;
  if (cost > 0) { usage.cost += cost; costSeen = true; }
  usageEvents += 1;
}

function hasUsage() { return usageEvents > 0; }

function usageSnapshot() {
  return {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    reasoning_tokens: usage.reasoning_tokens,
    cache_read_tokens: usage.cache_read_tokens,
    cache_write_tokens: usage.cache_write_tokens,
    total_tokens: usage.total_tokens,
    cost: usage.cost,
    turns: turnCount,
    duration_ms: Math.max(0, Date.now() - usageStartedAt),
    events: usageEvents,
  };
}

function saveState() {
  state.updated_at = new Date().toISOString();
  const payload = JSON.stringify(state, null, 2);
  const tmp = `${SPEC_PATH}.tmp-${process.pid}`;
  const retryCodes = new Set(['EPERM', 'EACCES', 'EBUSY']);
  const sab = new Int32Array(new SharedArrayBuffer(4));
  try {
    writeFileSync(tmp, payload, 'utf8');
    for (let i = 0; i < 5; i++) {
      try {
        renameSync(tmp, SPEC_PATH);
        return;
      } catch (e) {
        if (!retryCodes.has(e?.code) || i === 4) throw e;
        Atomics.wait(sab, 0, 0, 25 * (i + 1));
      }
    }
  } catch (e) {
    try { writeFileSync(SPEC_PATH, payload, 'utf8'); return; } catch {}
    log('[state] write failed:', safeErr(e));
  }
}
function setState(patch) { Object.assign(state, patch); saveState(); schedulePatch(); }

// ---------- LA 上报（token 不存在则跳过；网络错误只记 log） ----------
function laToken() {
  try {
    if (existsSync(TOKEN_PATH)) return readFileSync(TOKEN_PATH, 'utf8').trim() || null;
  } catch {}
  return null;
}
async function laApi(pathname, { method = 'GET', body } = {}) {
  const token = laToken();
  if (!token) return null;
  const headers = { Authorization: `Bearer ${token}` };
  if (body) headers['Content-Type'] = 'application/json; charset=utf-8';
  const res = await fetch(TASKS_BASE + pathname, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error(`LA ${method} ${pathname} -> ${res.status} ${String(text).slice(0, 200)}`);
  return data;
}

let lastPatchAt = 0;
let patchTimer = null;
function schedulePatch(force = false) {
  if (!laToken()) return;
  const wait = force ? 0 : Math.max(0, 2000 - (Date.now() - lastPatchAt));
  if (wait === 0) { void doPatch(); return; }
  if (patchTimer) return;
  patchTimer = setTimeout(() => { patchTimer = null; void doPatch(); }, wait);
  if (patchTimer.unref) patchTimer.unref();
}
let patchPromise = null;
async function doPatch({ force = false } = {}) {
  // 合并并发上报；但终态（force=true）必须等在途旧 PATCH 结束后再补发一次最新终态，
  // 避免复用了旧的 running 请求而漏报 completed/failed/aborted。
  if (patchPromise) {
    if (!force) return patchPromise;
    await patchPromise;
  }
  patchPromise = (async () => {
    lastPatchAt = Date.now();
    const body = {
      status: state.status,
      current_step: state.current_step,
      tool_count: state.tool_count,
      recent_events: state.recent_events.slice(-20),
      started_at: state.started_at,
      finished_at: state.finished_at,
      result_text: state.result_text,
      error_text: state.error_text,
    };
    if (state.preset) body.preset = state.preset;
    if (state.context_json && typeof state.context_json === 'object') body.context_json = state.context_json;
    // v3.1(B9)：capabilities 此前只在启动时 setState 落本地 state，从未进入 PATCH body，
    // 服务端 tasks.capabilities 列永远为空 → /api/nodes/health 的 capabilities 恒为 null。
    // 这里随每次上报携带，服务端 normalize_payload 已把 capabilities 列入 FIELDS 并做 JSON 化。
    if (state.capabilities && typeof state.capabilities === 'object') body.capabilities = state.capabilities;
    // 只有真正采到 usage 才上报，老任务/无 usage 的 provider 保持原样。
    if (hasUsage()) body.usage_json = usageSnapshot();
    // 看板 API 对 workspace_sync 字段会返回 502（实测：同一 body 去掉该字段即 200），
    // 所以先可靠上报终态，再单独 best-effort 补推工作区同步结果。
    let r = null;
    let backfilled = false;
    for (let i = 0; i < 8; i++) {
      try { r = await laApi(`/api/tasks/${taskId}`, { method: 'PATCH', body }); break; }
      catch (e) {
        const msg = safeErr(e);
        log('[patch] failed (try ' + (i + 1) + '/8):', msg.slice(0, 120));
        // 若 LA 侧因提交瞬间网络抖动/旧 token 漏建任务返回 404，自动 POST 补建一次后再重试 PATCH。
        if (!backfilled && msg.includes('-> 404')) {
          backfilled = true;
          try {
            await laApi('/api/tasks', { method: 'POST', body: state });
            log('[patch] auto-backfilled missing task via POST /api/tasks');
            continue;
          } catch (be) {
            log('[patch] auto-backfill POST failed:', safeErr(be).slice(0, 120));
          }
        }
        if (i < 7) await new Promise((res) => setTimeout(res, Math.min(2000, 600 * (i + 1))));
      }
    }
    if (r && (r.abort_requested === 1 || r.abort_requested === true)) {
      void requestAbort('LA 请求中止');
    }
    if (state.workspace_sync) {
      try {
        await laApi(`/api/tasks/${taskId}`, { method: 'PATCH', body: { workspace_sync: state.workspace_sync } });
      } catch (e) { log('[patch] workspace_sync skipped:', safeErr(e).slice(0, 120)); }
    }
  })().finally(() => { patchPromise = null; });
  return patchPromise;
}

// ---------- 中止检测 ----------
let aborted = false;
let finished = false;
async function requestAbort(reason) {
  if (aborted || finished) return;
  aborted = true;
  log('[abort] requested:', reason);
  if (child && child.pid) {
    try {
      const r = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' });
      log('[abort] taskkill exit:', r.status);
    } catch (e) { log('[abort] taskkill failed:', safeErr(e)); }
  }
  await finish('aborted', `任务已中止（${reason}）`);
}
const abortTimer = setInterval(() => {
  if (existsSync(ABORT_PATH)) { void requestAbort('abort 文件'); return; }
  // 内置看门狗（v3.3）：语义兜圈优先，步数只作防爆底线。
  //   1) ABORT_STALLED   5 分钟无新事件
  //   2) ABORT_LOOP_NOOP 最近 10 步内同 (tool,args) 或 (tool,args,result) 重复 >=3 次且无写插入
  //   3) ABORT_LOOP_ERROR 连续 3 次同类报错
  //   4) ABORT_MAX_STEPS 分档防爆底线（simple=80/standard=180/complex=250，readonly>=180，可被 max_steps 覆盖）
  if (!aborted && !finished && state.status === 'running') {
    if (Date.now() - lastEventAt > 300000) { void requestAbort('ABORT_STALLED: 超过5分钟无新事件'); return; }
    const noop = detectNoopLoop();
    if (noop && noopAbortArmed) { noopAbortArmed = false; void requestAbort(noop); return; }
    if (consecutiveErrCount >= 3) { void requestAbort('ABORT_LOOP_ERROR: 连续3次同类错误'); return; }
    const stepLimit = resolveStepLimit();
    if ((Number(state.tool_count) || 0) > stepLimit) {
      void requestAbort(`ABORT_MAX_STEPS: 工具步数超过防爆底线 ${stepLimit}`);
      return;
    }
  }
  if (!laToken() || aborted || finished) return;
  void laApi(`/api/tasks/${taskId}`).then((r) => {
    if (r && (r.abort_requested === 1 || r.abort_requested === true)) {
      void requestAbort('LA GET 响应');
    }
  }).catch(() => {});
}, 3000);
if (abortTimer.unref) abortTimer.unref();

// ---------- 完成提醒（异步 detached，失败静默） ----------
function psQuote(s) {
  return `'${String(s || '').replace(/[\r\n]/g, ' ').replace(/'/g, "''").slice(0, 200)}'`;
}
function notify(status) {
  try {
    const label = { completed: '已完成', partial_completed: '部分完成', failed: '失败', aborted: '已中止' }[status] || status;
    const title = String(state.title || taskId).slice(0, 80);
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      '$n = New-Object System.Windows.Forms.NotifyIcon',
      '$n.Icon = [System.Drawing.SystemIcons]::Information',
      `$n.BalloonTipTitle = ${psQuote('Agent Hub ' + label)}`,
      `$n.BalloonTipText = ${psQuote(title)}`,
      '$n.Visible = $true',
      '$n.ShowBalloonTip(5000)',
      'Start-Sleep -Seconds 3',
      '$n.Dispose()',
    ].join('; ');
    const p = spawn('powershell', ['-NoProfile', '-Command', script],
      { detached: true, windowsHide: true, stdio: 'ignore' });
    p.on('error', () => {});
    p.unref();
  } catch {}
}

// ---------- InstaBox 控制面（复用 dshr.mjs 的逻辑） ----------
function ibxKey() {
  if (process.env.INSTABOX_API_KEY) return process.env.INSTABOX_API_KEY.trim();
  const p = path.join(homedir(), '.config', 'instabox', 'key');
  if (existsSync(p)) return readFileSync(p, 'utf8').trim();
  throw new Error('找不到 InstaBox API key（INSTABOX_API_KEY 或 ~/.config/instabox/key）');
}
async function ibx(pathname, { method = 'GET', body } = {}) {
  const headers = { Authorization: `Bearer ${ibxKey()}` };
  if (method !== 'GET') headers['Idempotency-Key'] = randomUUID();
  if (body) headers['Content-Type'] = 'application/json; charset=utf-8';
  const res = await fetch(IBX_BASE + pathname, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error(`InstaBox API ${method} ${pathname} -> ${res.status} ${String(text).slice(0, 200)}`);
  return data;
}
async function resolveMachineId() {
  if (process.env.INSTABOX_MACHINE_ID) return process.env.INSTABOX_MACHINE_ID;
  const list = await ibx('/machines');
  const arr = Array.isArray(list) ? list : (list.machines || list.items || list.data || []);
  const hit = arr.find((m) => m.name === MACHINE || m.id === MACHINE);
  if (!hit) throw new Error(`找不到 InstaBox 机器：${MACHINE}`);
  return hit.id;
}
async function ensureRunning() {
  const id = await resolveMachineId();
  let m = await ibx(`/machines/${id}`);
  if (m.state === 'running') return id;
  if (m.cooldownUntil && new Date(m.cooldownUntil).getTime() > Date.now()) {
    const at = new Date(m.cooldownUntil).toLocaleString('zh-CN', { hour12: false });
    throw new Error(`机器在冷却中，${at} 之后才能再启动`);
  }
  log('[wake]', m.state, '-> resume/start');
  if (m.state === 'suspended' || m.state === 'paused') {
    await ibx(`/machines/${id}/resume`, { method: 'POST' });
  } else {
    await ibx(`/machines/${id}/start`, { method: 'POST' });
  }
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    m = await ibx(`/machines/${id}`);
    if (m.state === 'running') return id;
    if (m.state === 'failed') throw new Error('机器启动失败（state=failed）');
  }
  throw new Error('等待机器启动超时（180 秒）');
}

let machineId = null;
let leaseId = null;
let leaseTimer = null;
const LEASE_TTL = 3600;
async function acquireLease(id) {
  leaseId = taskId;
  await ibx(`/machines/${id}/activity-leases/${leaseId}`, {
    method: 'PUT', body: { ttlSeconds: LEASE_TTL },
  });
  log('[lease] acquired');
  leaseTimer = setInterval(() => {
    if (!machineId || !leaseId) return;
    ibx(`/machines/${machineId}/activity-leases/${leaseId}`, {
      method: 'PUT', body: { ttlSeconds: LEASE_TTL },
    }).then(() => log('[lease] renewed')).catch((e) => log('[lease] renew failed:', safeErr(e)));
  }, 25 * 60 * 1000);
  if (leaseTimer.unref) leaseTimer.unref();
}
async function releaseLease() {
  if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
  if (!leaseId || !machineId) return;
  const id = leaseId;
  leaseId = null;
  try {
    await ibx(`/machines/${machineId}/activity-leases/${id}`, { method: 'DELETE' });
    log('[lease] released');
  } catch (e) { log('[lease] release failed:', safeErr(e)); }
}

// ---------- npx 入口（避免 shell 引号问题） ----------
function npxLaunch() {
  const cands = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js',
  ];
  for (const c of cands) if (existsSync(c)) return { cmd: process.execPath, args: [c] };
  return { cmd: 'cmd.exe', args: ['/c', 'npx'] };
}

// ---------- JSON-RPC 子进程公共逻辑 ----------
let child = null;
let lastChildCode = null;
let finalizing = false;
let closing = false;          // 主动关闭子进程（shutdown 超时/正常收尾），抑制 exit 误判 failed
let finalizeStarted = false;  // 终态收敛幂等，避免 exit 与主线程重复 finish
let sessionWait = null;       // 正在等待的 session/wait 请求，可由 turn/end 提前兑现
let stderrBuf = '';
let turnError = '';           // v3.4：turn/end reason.kind==='error' 时的底层报错（不再吞掉）
let pcLockRetried = false;    // pc_dsh 并发 credentials.yaml.lock 最多自动重试一次 runSdk()
let nextId = 1;
const pending = new Map();
const resultTexts = [];
const sessionId = `agent-hub-${taskId}`;

// SDK 的 turn/end / session.status(idle) 才是“本轮结束”的真实信号；
// ibx_dsh 经 npx+ssh 时 SDK 常常不回 session/wait 的 JSON-RPC 响应，
// 只靠等响应会挂满 30 分钟。这里用事件提前兑现，绝不阻塞。
function completeSessionWait(reason) {
  if (!sessionWait) return;
  const w = sessionWait;
  sessionWait = null;
  clearTimeout(w.timer);
  pending.delete(w.id);
  log('[wait] resolved by', reason);
  w.resolve({});
}

// 关闭整个子进程树（npx -> instabox ssh -> 远端 dsh），Windows 上 taskkill /T 最可靠。
function closeChildTree() {
  if (!child) return;
  try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch {}
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    try {
      const r = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' });
      log('[shutdown] taskkill exit=', r.status);
    } catch (e) { log('[shutdown] taskkill failed:', safeErr(e)); }
  }
}

function onEvent(msg) {
  const ev = msg.params?.event || {};
  const type = String(ev.type || '');

  // Token 用量：逐条累加；turn/end 只在该轮没有任何逐条 usage 时兜底。
  const evUsage = pickUsage(ev);
  const isTurnBoundary = type === 'turn/end' || type === 'step/end';
  if (evUsage) {
    if (!isTurnBoundary || !turnHasUsage) addUsage(evUsage);
    if (!isTurnBoundary) turnHasUsage = true;
  }
  if (type === 'turn/start') turnHasUsage = false;
  if (type === 'turn/end') { turnCount += 1; turnHasUsage = false; }
  // v3.4：turn/end 可能携带 reason.kind==='error'（如 cwd 不存在、鉴权失败）。
  // 以前只兑现 session/wait，错误文本被完全吞掉，最终只剩“SDK 已结束但未产生结果”。
  if (type === 'turn/end') {
    const te = extractTurnEndError(ev);
    if (te) {
      turnError = te;
      log('[turn/end] SDK 报错:', te.slice(0, 500));
    }
  }

  if (type === 'assistant/message') {
    const parts = ev.data?.message?.content || [];
    const text = parts.filter((p) => p && p.type === 'text').map((p) => p.text).join('');
    if (text.trim()) {
      resultTexts.push(text);
      // v3.3：捕获 `## [CHECKPOINT]` 阶段结论块（仅内存缓冲，运行期不写盘）。
      captureCheckpoint(text);
      setState({
        result_text: resultTexts[resultTexts.length - 1],
        current_step: '生成回复',
        recent_events: [...state.recent_events, { type, at: new Date().toISOString() }].slice(-20),
      });
    }
    return;
  }
  lastEventAt = Date.now();
  if (type.startsWith('tool/')) {
    const name = ev.data?.name || ev.data?.call?.name || '';
    const normName = String(name || '').trim().toLowerCase();
    if (normName) calledTools.add(normName);
    else sawUnnamedTool = true;
    const errText = ev.data?.error || (ev.data?.isError ? (ev.data?.output || ev.data?.message || 'tool_error') : '');
    if (errText) {
      const sig = `${normName}:${String(errText).slice(0, 80)}`;
      consecutiveErrCount = (sig === lastErrSig) ? consecutiveErrCount + 1 : 1;
      lastErrSig = sig;
    } else if (type === 'tool/end' || type === 'tool/result') {
      consecutiveErrCount = 0;
      lastErrSig = '';
    }
    const targetPaths = extractToolTargetPaths(ev);
    if (targetPaths.some((p) => SENSITIVE_PATH_RE.test(p))) {
      void requestAbort('硬门禁拦截：禁止访问敏感凭据目录');
      return;
    }
    if (state.mode === 'readonly' && WRITE_TOOL_NAMES.has(normName)) {
      void requestAbort('硬门禁拦截：readonly 模式禁止调用写工具 ' + normName);
      return;
    }
    if (Array.isArray(state.allowed_write_paths) && state.allowed_write_paths.length > 0
        && WRITE_TOOL_NAMES.has(normName) && targetPaths.length > 0) {
      const allowed = state.allowed_write_paths.map(normPathCmp).filter(Boolean);
      const allAllowed = targetPaths.every((tp) => {
        const nt = normPathCmp(tp);
        return allowed.some((ap) => nt === ap || nt.startsWith(ap + '/'));
      });
      if (!allAllowed) {
        void requestAbort('硬门禁拦截：越权写入非白名单路径');
        return;
      }
    }
    // v3.3 语义兜圈检测：tool/call 记参数哈希，tool/result 用 callId 关联补结果哈希。
    // SDK 实测结构：tool/call.data = { turn, step, callId, name, arguments(JSON 字符串) }
    //               tool/result.data = { turn, step, message:{ toolCallId, source.callId,
    //                                   content:[{type:'text',text}], isError } }
    // 关键：**只在 tool/result 落窗**。若 call 与 result 都落窗，一次调用会被算成两条，
    // 同一 (tool,args) 调两次就到 4 条，条件 a 会立刻误熔断。
    try {
      const callId = String(ev.data?.callId || ev.data?.call?.callId
        || ev.data?.message?.toolCallId || ev.data?.message?.source?.callId || '');
      if (type === 'tool/call' || type === 'tool/start') {
        const rawArgs = ev.data?.arguments ?? ev.data?.input ?? ev.data?.call?.arguments ?? ev.data?.call?.input;
        toolCallCount += 1;
        // 无 callId 的工具无法与 result 配对，只能就地落窗（退化为只比参数）。
        if (callId) {
          if (pendingCalls.size > 200) pendingCalls.clear();
          pendingCalls.set(callId, {
            tool: normName || '(unnamed)',
            argsHash: stableArgsHash(rawArgs),
            isWrite: toolIsWrite(normName),
          });
        } else {
          const r = noteToolCall({
            tool: normName || '(unnamed)',
            argsHash: stableArgsHash(rawArgs),
            resultHash: '',
            isWrite: toolIsWrite(normName),
          });
          if (r && !pendingNoopReason) pendingNoopReason = r;
        }
      } else if (type === 'tool/result' || type === 'tool/end') {
        const body = extractToolResultText(ev);
        const pendingEntry = callId ? pendingCalls.get(callId) : null;
        const entry = pendingEntry
          ? { ...pendingEntry, resultHash: sha16(body) }
          : {
            tool: normName || '(unnamed)',
            argsHash: stableArgsHash(ev.data?.arguments ?? ev.data?.input),
            resultHash: sha16(body),
            isWrite: toolIsWrite(normName),
          };
        if (callId) pendingCalls.delete(callId);
        const r = noteToolCall(entry);
        if (r && !pendingNoopReason) {
          pendingNoopReason = r;
          log('[noop] detected:', r);
        }
      }
    } catch (e) { log('[noop] track failed (ignored):', safeErr(e)); }
    setState({
      tool_count: (Number(state.tool_count) || 0) + 1,
      current_step: `工具：${type}${name ? ' ' + String(name).slice(0, 120) : ''}`,
      recent_events: [...state.recent_events, { type, name: String(name).slice(0, 200), at: new Date().toISOString() }].slice(-20),
    });
    return;
  }
  if (type) {
    setState({
      current_step: type,
      recent_events: [...state.recent_events, { type, at: new Date().toISOString() }].slice(-20),
    });
  }
  // 本轮助手输出结束：立即兑现 session/wait，不依赖 SDK 是否回包。
  if (type === 'turn/end') completeSessionWait('turn/end');
}

function request(method, params, timeoutMs) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      if (sessionWait && sessionWait.id === id) sessionWait = null;
      reject(new Error(`${method} 超时（${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);
    if (method === 'session/wait') sessionWait = { id, resolve, timer };
    pending.set(id, (m) => {
      clearTimeout(timer);
      if (sessionWait && sessionWait.id === id) sessionWait = null;
      if (m.error) reject(new Error(`${method} 失败：${m.error.message || JSON.stringify(m.error)}`));
      else resolve(m.result);
    });
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    } catch (e) { clearTimeout(timer); pending.delete(id); reject(e); }
  });
}

function startChild(spawnArgs) {
  child = spawn(spawnArgs.cmd, spawnArgs.args, spawnArgs.options);
  child.stderr.on('data', (d) => {
    const s = d.toString();
    stderrBuf = (stderrBuf + s).slice(-1500);
    log('[stderr]', s.trim().slice(0, 300));
  });
  child.on('error', (e) => { log('[child] error:', safeErr(e)); });
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const s = line.trim();
    if (!s) return;
    let msg;
    try { msg = JSON.parse(s); } catch { log('[non-json]', s.slice(0, 200)); return; }
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p(msg); }
      return;
    }
    if (msg.method === 'session.event') { onEvent(msg); return; }
    // session.status 是独立的通知方法（不裹在 session.event 里）。
    // 第二次（idle）到达时同样兑现 session/wait，双保险。
    if (msg.method === 'session.status') {
      const st = String(msg.params?.status || msg.params?.state || msg.params?.event?.status || '');
      log('[notif] session.status', st.slice(0, 40));
      if (/idle|completed|done|ended|finished|ready/i.test(st)) completeSessionWait('session.status ' + st);
      return;
    }
    log('[notif]', String(msg.method || '').slice(0, 120));
  });
  child.on('exit', (code) => {
    lastChildCode = code;
    sessionWait = null;
    // 子进程已退出：立刻拒绝仍在等待的请求，避免 session/wait 挂到 30 分钟超时。
    for (const [id, p] of pending) {
      pending.delete(id);
      p({ error: { message: `SDK 进程已退出（code=${code}）` } });
    }
    // closing=我们主动杀的进程树（shutdown 超时/收尾），退出码无业务意义。
    if (finished || finalizing || closing || code === null) return;
    if (code === 0) {
      // dsh SDK 在 turn/end 后可能不回复 session/wait，而是直接以 code=0 退出。
      // 这是正常完成路径：先落终态，再做 ibx 工作区同步（同步有硬超时，且失败不改终态）。
      void finalizeCompleted();
      return;
    }
    // pc_dsh 并发锁冲突：不在此落终态，交给主流程等待 2s 后重试一次 runSdk()。
    if (state.target === 'pc_dsh' && code === 1 && !state.result_text
        && /credentials\.yaml\.lock/i.test(stderrBuf) && !pcLockRetried) {
      log('[retry] credentials.yaml.lock 命中，主流程将重试一次');
      return;
    }
    void finish('failed', `SDK 进程退出（code=${code}）${stderrBuf ? '：' + stderrBuf.slice(-400) : ''}`);
  });
  return child;
}

async function runSdk() {
  const target = state.target;
  // v3.4：下发 initialize 前按目标节点双重兜底归一 cwd（防 Windows 路径进 Linux）。
  const rawCwd = state.cwd;
  const normCwd = normalizeCwdForTarget(rawCwd, target);
  if (normCwd !== String(rawCwd || '')) {
    log(`[init] cwd normalized: ${rawCwd || '(empty)'} -> ${normCwd}`);
    setState({ cwd: normCwd });
  }
  if (target === 'pc_dsh') {
    const cwd = normalizeCwdForTarget(state.cwd, target);
    log('[init] pc_dsh cwd=', cwd);
    startChild({
      cmd: 'cmd.exe',
      // v3.2：sdk 瘦身 overlay，禁用 cua-driver / zafiro-* 三个全局 MCP
      // （tools 从 ~31.4k 降到 ~8.9k，总空载 ~41k -> ~18.9k）。
      // 只对 pc_dsh 派发任务生效，不影响 desktop 主会话与全局 cordis.patch.yml。
      args: ['/c', 'dsh', '--profile', 'sdk', '--patch', SDK_LEAN_PATCH],
      options: {
        cwd,
        // 让子 dsh 会话里的 agent-hub MCP 知道自己属于哪个任务，提交嵌套任务时
        // 才能带上 parent_task_id，父任务中止后由 hub 级联收尾。
        env: { ...process.env, AGENT_HUB_TASK_ID: taskId, AGENT_HUB_TARGET: target, AGENT_HUB_NO_NEST: '1', AGENT_HUB_DEPTH: '1' },
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      },
    });
  } else {
    machineId = await ensureRunning();
    try { await acquireLease(machineId); }
    catch (e) { log('[lease] acquire failed (continue):', safeErr(e)); }
    const npx = npxLaunch();
    const apiKey = ibxKey();
    log('[init] ibx_dsh npx over ssh');
    startChild({
      cmd: npx.cmd,
      args: [...npx.args, '--yes', 'instabox@latest', 'ssh', MACHINE, '--',
        `env AGENT_HUB_TASK_ID=${taskId} AGENT_HUB_TARGET=${target} AGENT_HUB_NO_NEST=1 AGENT_HUB_DEPTH=1 HOME=/data/home DSH_HOME=/data/home/.dsh dsh --profile sdk`],
      options: {
        env: { ...process.env, INSTABOX_API_KEY: apiKey },
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      },
    });
  }

  await request('initialize', {
    cwd: normalizeCwdForTarget(state.cwd, target),
    provider: state.provider || 'opencode-go',
    model: state.model || 'deepseek-v4.1-flash',
    reasoningEffort: state.effort || 'high',
  }, 120000);
  setState({ current_step: '任务执行中' });
  await request('session/prompt', {
    sessionId,
    contentBlocks: [{ type: 'text', text: buildPromptText(state) }],
  }, 120000);
  // 正常路径由 turn/end / idle session.status 提前兑现；1800s 只是长任务兜底上限。
  try {
    await request('session/wait', { sessionId }, 1800000);
  } catch (e) {
    if (!state.result_text) throw e;
    log('[wait] session/wait 未响应，但已收到结果，按完成处理');
  }
  // shutdown 只给 3 秒；无论是否回包，随后立刻结束 stdin + 整棵进程树，不阻塞终态。
  try { await request('shutdown', {}, SHUTDOWN_TIMEOUT_MS); }
  catch (e) { log('[shutdown]', safeErr(e)); }
  closing = true;
  closeChildTree();
}

// ---------- 同步工作区（仅 ibx_dsh 成功后，且已落终态） ----------
// dshfiles.ps1 的 ssh 参数已含 BatchMode=yes（不会等待用户输入），且它没有
// -NonInteractive 这个参数（传了只会报“找不到参数”并 rc=2），所以只传 -Pull。
// 外层必须有硬超时：rclone copy 走 Invoke-Native 无 TimeoutSec，ssh 黑洞时永不返回。
function killTree(p) {
  if (!p || !p.pid) return;
  try {
    const r = spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore' });
    log('[pull] taskkill exit=', r.status);
  } catch (e) { log('[pull] taskkill failed:', safeErr(e)); }
}
// 2026-12-10（用户指令）：只拉回任务产物，不做全树 copy。
// 全树 `rclone copy` 会用 hub 上的旧版本覆盖本地较新的文件（曾把已改好的
// cua-tray v2 覆盖回 v1），并且绕开 bisync 锁与在飞的 bisync 并发写同一批文件。
// 这里按 state.cwd 判定任务落在哪个子树；判不出子树时退化为「任务运行时长 + 缓冲」的时间窗。
function resolvePullScope() {
  const roots = [
    { prefix: 'E:\\Deepseek Workspace', sep: '\\' },
    { prefix: 'E:/Deepseek Workspace', sep: '/' },
    { prefix: '/data/home/workspace', sep: '/' },
  ];
  const cwd = String(state.cwd || '');
  if (cwd) {
    for (const r of roots) {
      const head = r.prefix + r.sep;
      if (cwd.startsWith(head)) {
        const rel = cwd.slice(head.length).replace(/\\/g, '/').replace(/\/+$/, '');
        if (rel && !rel.split('/').includes('..')) {
          return { sub: rel, reason: 'cwd_subtree:' + rel };
        }
      }
    }
  }
  const started = usageStartedAt || Date.now();
  const mins = Math.max(2, Math.ceil((Date.now() - started) / 60000) + 2);
  return { sub: '', maxAgeMin: mins, reason: 'time_window:' + mins + 'm' };
}

function runPullSync(scope) {
  return new Promise((resolve) => {
    const sub = scope && scope.sub ? String(scope.sub) : '';
    const maxAgeMin = scope && Number(scope.maxAgeMin) > 0 ? Math.floor(Number(scope.maxAgeMin)) : 0;
    if (!sub && !maxAgeMin) {
      log('[pull] skipped: no scope');
      setState({ workspace_sync: { at: new Date().toISOString(), skipped: true, reason: 'no_scope' } });
      resolve({ exit_code: -3, skipped: true, output: '[pull skipped: no scope]' });
      return;
    }
    const psParts = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;",
      "& 'E:\\Deepseek Workspace\\vps-nodes\\dshfiles.ps1' -Pull -NoFilterRefresh",
    ];
    if (sub) psParts.push("-PullSub '" + sub.replace(/'/g, "''") + "'");
    if (maxAgeMin) psParts.push('-PullMaxAgeMin ' + String(maxAgeMin));
    const psCommand = psParts.join(' ');
    log('[pull] scope=' + JSON.stringify(scope || null));
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCommand];
    let current = null;
    let settled = false;
    let out = '';
    const settle = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      attemptTimer && clearTimeout(attemptTimer);
      log('[pull] exit=', r.exit_code, r.timed_out ? '(timeout)' : '');
      setState({ workspace_sync: { at: new Date().toISOString(), scope: scope || null, ...r } });
      resolve(r);
    };
    // 全局硬上限：覆盖“busy 重试”场景，总耗时绝不超过 45s。
    const timer = setTimeout(() => {
      log('[pull] timeout ' + (PULL_TIMEOUT_MS / 1000) + 's, killing');
      killTree(current);
      settle({ exit_code: -2, output: (out + '\n[dshfiles -Pull 超时，已终止进程树]').trim().slice(-2000), timed_out: true });
    }, PULL_TIMEOUT_MS);
    let attemptTimer = null;
    const attempt = (n) => {
      if (settled) return;
      let p;
      try {
        p = spawn('powershell', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) { settle({ exit_code: -1, output: safeErr(e) }); return; }
      current = p;
      p.stdout.on('data', (d) => { out = (out + d.toString()).slice(-4000); });
      p.stderr.on('data', (d) => { out = (out + d.toString()).slice(-4000); });
      p.on('error', (e) => settle({ exit_code: -1, output: safeErr(e) }));
      p.on('exit', (code) => {
        if (settled) return;
        const busy = code === 3 || /busy|lock|locked|占用|正忙/i.test(out);
        if (n === 0 && busy) {
          attemptTimer = setTimeout(() => attempt(1), 5000);
        } else {
          settle({ exit_code: code, output: out.trim().slice(-2000) });
        }
      });
    };
    attempt(0);
  });
}

// ---------- 上下文洞察（轻量移植 dsh-context：只提取，不依赖第三方包） ----------
let _priceBook;
function loadPriceBook() {
  if (_priceBook !== undefined) return _priceBook;
  try {
    const p = path.join(homedir(), '.dsh', 'storages', 'dsh-context', 'price-book.v1.json');
    _priceBook = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  } catch { _priceBook = null; }
  return _priceBook;
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
function decodeSessionText(buf) {
  return buf.length >= 4 && buf.subarray(0, 4).equals(ZSTD_MAGIC)
    ? zlib.zstdDecompressSync(buf).toString('utf8')
    : buf.toString('utf8');
}
function parseJsonlEvents(text) {
  const events = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { events.push(JSON.parse(s)); } catch {}
  }
  return events;
}
function estText(s) {
  if (typeof s !== 'string' || !s) return 0;
  return Math.ceil(s.length / 4) + 4;
}
function estBlock(b) {
  if (typeof b === 'string') return estText(b);
  if (!b || typeof b !== 'object') return 0;
  if (b.type === 'text' && typeof b.text === 'string') return estText(b.text);
  try { return Math.ceil(JSON.stringify(b).length / 4) + 4; } catch { return 0; }
}
function estContent(content) {
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const b of content) {
    const t = estBlock(b);
    if (t > 0) { if (total > 0) total += 2; total += t; }
  }
  return total;
}

function applyCost(ctx) {
  const pb = loadPriceBook();
  if (!pb || !ctx) return ctx;
  let rate = null;
  const src = pb.source?.[ctx.provider];
  if (src?.models?.[ctx.model]?.cost) rate = src.models[ctx.model].cost;
  if (!rate) {
    for (const s of Object.values(pb.source || {})) {
      if (s.models?.[ctx.model]?.cost) { rate = s.models[ctx.model].cost; break; }
    }
  }
  if (!rate) return ctx;
  let usd = 0;
  for (const r of ctx.requests || []) {
    const uncached = Math.max(0, (Number(r.prompt) || 0) - (Number(r.cacheRead) || 0));
    usd += (uncached / 1e6) * (Number(rate.input) || 0);
    usd += ((Number(r.cacheRead) || 0) / 1e6) * (Number(rate.cache_read) || 0);
    usd += ((Number(r.output) || 0) / 1e6) * (Number(rate.output) || 0);
  }
  if (usd > 0) ctx.cost_usd = Math.round(usd * 1e6) / 1e6;
  return ctx;
}

function parseSessionEvents(events, withCost) {
  const ctx = {
    model: '', provider: '', reasoningEffort: '', contextWindow: null, maxOutputTokens: null,
    current: {
      system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0,
      assistantReasoning: 0, assistantAnswerTokens: 0, assistantCallTokens: 0, tool: 0, total: 0,
    },
    counts: { turns: 0, steps: 0, injects: 0, compactions: 0, prunes: 0, skills: 0, modelSwitches: 0 },
    timing: { wallMs: 0, ttftMs: 0, genMs: 0, reasoningMs: 0, toolsMs: 0, speedTokens: 0, speedMs: 0, calls: 0, toolTally: {} },
    requests: [],
    cost_usd: null,
  };
  const userMsgIds = new Set();
  for (const ev of events) {
    if (ev?.type === 'user/message' && ev.data?.id) userMsgIds.add(ev.data.id);
  }
  const callMap = new Map();
  const stepStart = new Map();
  const nodes = { user: 0, inject: 0, skill: 0, assistant: 0, tool: 0 };
  let systemTokens = 0;
  let toolsTokens = 0;
  let firstTime = 0;
  let lastTime = 0;
  let lastModel = '';
  let lastProvider = '';
  const bumpTime = (t) => {
    if (typeof t !== 'number' || !Number.isFinite(t)) return;
    if (!firstTime || t < firstTime) firstTime = t;
    if (t > lastTime) lastTime = t;
  };

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    bumpTime(ev.time);
    const type = String(ev.type || '');
    const d = ev.data || {};
    if (type === 'session') { bumpTime(d.createdAt); continue; }
    if (type === 'turn/start') { ctx.counts.turns += 1; }
    else if (type === 'step/start') {
      ctx.counts.steps += 1;
      stepStart.set(d.turn + ':' + d.step, ev.time);
    } else if (type === 'system/message') {
      const tok = estContent(d.message?.content);
      if (tok) systemTokens = tok;
    } else if (type === 'user/message') {
      const tok = estContent(d.content || d.message?.content);
      const kind = d.source?.kind || d.message?.source?.kind || 'user';
      if (kind === 'user') nodes.user += tok;
      else { nodes.inject += tok; ctx.counts.injects += 1; }
    } else if (type === 'agent/inbox/spliced') {
      for (const m of d.inserted || []) {
        if (m?.id && userMsgIds.has(m.id)) continue;
        nodes.inject += estContent(m.content);
        ctx.counts.injects += 1;
      }
    } else if (type === 'developer/message') {
      const tok = estContent(d.message?.content);
      if (tok) nodes.inject += tok;
    } else if (type === 'request/header') {
      ctx.model = d.header?.config?.model || ctx.model;
      ctx.provider = d.header?.config?.provider || ctx.provider;
      ctx.reasoningEffort = d.header?.config?.reasoningEffort || ctx.reasoningEffort;
      ctx.maxOutputTokens = d.header?.adapterDefaults?.maxOutputTokens || d.header?.maxOutputTokens || ctx.maxOutputTokens;
      const tools = d.header?.tools;
      if (Array.isArray(tools)) {
        let t = 0;
        for (const tool of tools) t += estBlock(tool) + 1;
        if (t) toolsTokens = t;
      }
    } else if (type === 'request/context') {
      ctx.model = d.model || ctx.model;
      ctx.provider = d.provider || ctx.provider;
      if (typeof d.contextWindow === 'number') ctx.contextWindow = d.contextWindow;
    } else if (type === 'model/selection') {
      if (d.model && (d.model !== lastModel || d.provider !== lastProvider)) {
        if (lastModel) ctx.counts.modelSwitches += 1;
        lastModel = d.model; lastProvider = d.provider || '';
      }
      ctx.model = d.model || ctx.model;
      ctx.provider = d.provider || ctx.provider;
      ctx.reasoningEffort = d.reasoningEffort || ctx.reasoningEffort;
    } else if (type === 'assistant/message') {
      const src = d.message?.source || {};
      if (src.model) { ctx.model = src.model; ctx.provider = src.provider || ctx.provider; }
      let r = 0, a = 0, c = 0;
      for (const b of d.message?.content || []) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'reasoning') r += estText(b.text);
        else if (b.type === 'text') a += estText(b.text);
        else if (b.type === 'tool-call') {
          try { c += Math.ceil(String(b.arguments || '').length / 4) + 4; } catch {}
        }
      }
      nodes.assistant += r + a + c;
      ctx.current.assistantReasoning += r;
      ctx.current.assistantAnswerTokens += a;
      ctx.current.assistantCallTokens += c;
      const startAt = stepStart.get(d.turn + ':' + d.step) || 0;
      let firstTok = 0, lastTok = 0, reasonMs = 0;
      for (const s of d.stream || []) {
        const tm = typeof s.time === 'number' ? s.time : (typeof s.time0 === 'number' ? s.time0 : 0);
        if (tm) { if (!firstTok || tm < firstTok) firstTok = tm; if (tm > lastTok) lastTok = tm; }
        if (Array.isArray(s.dt)) {
          let acc = 0;
          for (const v of s.dt) acc += v;
          if (s.type === 'reasoning-chunks') reasonMs += acc;
          if (s.time0) lastTok = Math.max(lastTok, s.time0 + acc);
        }
      }
      if (firstTok && lastTok) {
        ctx.timing.calls += 1;
        if (startAt && firstTok >= startAt) ctx.timing.ttftMs += firstTok - startAt;
        ctx.timing.genMs += Math.max(0, lastTok - firstTok);
        ctx.timing.reasoningMs += reasonMs;
      }
      const u = d.usage;
      if (u && typeof u === 'object') {
        const input = Number(u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? 0) || 0;
        const output = Number(u.outputTokens ?? u.output_tokens ?? u.completionTokens ?? 0) || 0;
        const cacheRead = Number(u.cacheReadTokens ?? u.cache_read_tokens ?? u.cache_read_input_tokens ?? 0) || 0;
        const total = Number(u.totalTokens ?? u.total_tokens ?? 0) || (input + output + cacheRead);
        ctx.requests.push({ seq: ev.seq, turn: d.turn, prompt: input + cacheRead, total, output, cacheRead });
        ctx.timing.speedTokens += output;
      }
    } else if (type === 'tool/call') {
      callMap.set(d.callId || '', { name: d.name || '', start: ev.time || 0 });
    } else if (type === 'tool/result') {
      const id = d.message?.toolCallId || d.message?.source?.callId || '';
      const call = callMap.get(id);
      const name = call?.name || d.name || 'tool';
      const dur = call?.start && ev.time ? Math.max(0, ev.time - call.start) : 0;
      if (name) {
        const tally = ctx.timing.toolTally[name] || (ctx.timing.toolTally[name] = { count: 0, ms: 0 });
        tally.count += 1;
        tally.ms += dur;
        ctx.timing.toolsMs += dur;
      }
      const tok = estContent(d.message?.content || d.content);
      if (name === 'skill' && !d.error) { nodes.skill += tok; ctx.counts.skills += 1; }
      else nodes.tool += tok;
    } else if (/compact/i.test(type)) {
      ctx.counts.compactions += 1;
    } else if (/prune/i.test(type)) {
      ctx.counts.prunes += 1;
    }
  }

  ctx.current.system = systemTokens;
  ctx.current.tools = toolsTokens;
  ctx.current.user = nodes.user;
  ctx.current.inject = nodes.inject;
  ctx.current.skill = nodes.skill;
  ctx.current.assistant = nodes.assistant;
  ctx.current.tool = nodes.tool;
  ctx.current.total = systemTokens + toolsTokens + nodes.user + nodes.inject + nodes.skill + nodes.assistant + nodes.tool;
  ctx.timing.wallMs = firstTime && lastTime ? Math.max(0, lastTime - firstTime) : 0;
  ctx.timing.speedMs = ctx.timing.genMs;
  ctx.requests = (ctx.requests || []).slice(-100);
  return withCost ? applyCost(ctx) : ctx;
}

function buildRemoteContextScript(leaf) {
  return [
    "const fs=require('fs'),zlib=require('zlib'),path=require('path');",
    'const estText=' + estText.toString() + ';',
    'const estBlock=' + estBlock.toString() + ';',
    'const estContent=' + estContent.toString() + ';',
    'const parse=' + parseSessionEvents.toString() + ';',
    "const root='/data/home/.dsh/sessions';",
    'let file=null;',
    'for (const proj of fs.readdirSync(root)) {',
    '  const f=path.join(root,proj,' + JSON.stringify(leaf) + ",'session.v4.jsonl.zstd');",
    '  if (fs.existsSync(f)) { file=f; break; }',
    '}',
    "if (!file) { console.log('{}'); process.exit(0); }",
    'const buf=fs.readFileSync(file);',
    'const zs=buf.length>=4&&buf[0]===0x28&&buf[1]===0xb5&&buf[2]===0x2f&&buf[3]===0xfd;',
    "const text=(zs?zlib.zstdDecompressSync(buf):buf).toString('utf8');",
    'const events=[];',
    "for (const line of text.split('\\n')) { const s=line.trim(); if (!s) continue; try { events.push(JSON.parse(s)); } catch {} }",
    'console.log(JSON.stringify(parse(events,false)));',
  ].join('\n');
}

async function reportContextJson(ctx, where) {
  if (!ctx || !ctx.current || !ctx.current.total) { log('[context] empty, skipped:', where); return false; }
  state.context_json = ctx;
  saveState();
  if (!laToken()) return false;
  for (let i = 0; i < 3; i++) {
    try {
      await laApi(`/api/tasks/${taskId}`, { method: 'PATCH', body: { context_json: ctx } });
      log('[context] reported:', where, 'total=' + ctx.current.total, 'requests=' + ctx.requests.length);
      return true;
    } catch (e) {
      log('[context] patch failed (' + (i + 1) + '/3):', safeErr(e).slice(0, 160));
      if (i < 2) await new Promise((r) => setTimeout(r, 500));
    }
  }
  return false;
}

async function captureAndReportPcContext(dir, where) {
  try {
    const f = path.join(dir, 'session.v4.jsonl.zstd');
    if (!existsSync(f)) return false;
    const events = parseJsonlEvents(decodeSessionText(readFileSync(f)));
    const ctx = parseSessionEvents(events, true);
    return await reportContextJson(ctx, where);
  } catch (e) {
    log('[context] pc extract failed (ignored):', safeErr(e));
    return false;
  }
}

async function captureAndReportIbxContext(mid, leaf) {
  try {
    const script = buildRemoteContextScript(leaf);
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    const cmd = `node -e "eval(Buffer.from('${b64}','base64').toString())"`;
    const r = await ibx(`/machines/${mid}/exec`, { method: 'POST', body: { cmd } });
    if (r && r.exitCode && r.exitCode !== 0) {
      log('[context] ibx extract exit', r.exitCode, String(r.stderr || '').slice(0, 200));
      return false;
    }
    const out = String(r?.stdout || '').trim();
    const line = out.split('\n').filter(Boolean).pop();
    if (!line || line === '{}') { log('[context] ibx no session file:', leaf); return false; }
    const ctx = applyCost(JSON.parse(line));
    return await reportContextJson(ctx, 'ibx/' + leaf);
  } catch (e) {
    log('[context] ibx extract failed (ignored):', safeErr(e));
    return false;
  }
}

// ---------- DSH 会话自动清理（终态落盘 + 强制 PATCH 完成后执行） ----------
// 优先用任务快照里的 session_cleanup，其次回读 settings.json，最后用默认策略。
function sessionCleanupPolicy() {
  try {
    if (state.session_cleanup && typeof state.session_cleanup === 'object') return state.session_cleanup;
  } catch {}
  try {
    const p = path.join(
      process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'),
      'agent-hub', 'settings.json',
    );
    if (existsSync(p)) {
      const s = JSON.parse(readFileSync(p, 'utf8'));
      if (s && s.session_cleanup && typeof s.session_cleanup === 'object') return s.session_cleanup;
    }
  } catch (e) { log('[cleanup] settings read failed:', safeErr(e)); }
  return { enabled: true, statuses: ['completed', 'aborted'] };
}

async function cleanupDshSession(status) {
  const cfg = sessionCleanupPolicy();
  if (!cfg || cfg.enabled !== true) return;
  const statuses = Array.isArray(cfg.statuses) ? cfg.statuses : ['completed', 'aborted'];
  if (!statuses.includes(status)) return;
  // taskId 由本服务生成，仍做白名单校验，杜绝路径/命令拼接注入。
  if (!/^[A-Za-z0-9_-]+$/.test(taskId)) { log('[cleanup] invalid taskId, skipped'); return; }
  const leaf = `agent-hub-${taskId}`;
  log('[cleanup] start', status, leaf);
  try {
    if (state.target === 'pc_dsh') {
      const sessionsRoot = path.join(homedir(), '.dsh', 'sessions');
      let contextCaptured = false;
      try {
        for (const name of readdirSync(sessionsRoot)) {
          const exact = path.join(sessionsRoot, name, leaf);
          try {
            if (existsSync(exact) && statSync(exact).isDirectory()) {
              if (!contextCaptured) {
                await captureAndReportPcContext(exact, name + '/' + leaf);
                contextCaptured = true;
              }
              rmSync(exact, { recursive: true, force: true });
              log('[cleanup] removed pc session dir:', name + '/' + leaf);
            }
          } catch (e) { log('[cleanup] remove pc session failed:', safeErr(e)); }
        }
      } catch (e) { log('[cleanup] scan pc sessions failed:', safeErr(e)); }
      const cache = path.join(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions', `${leaf}.json`);
      try {
        if (existsSync(cache)) {
          rmSync(cache, { force: true });
          log('[cleanup] removed pc projcache file');
        }
      } catch (e) { log('[cleanup] remove pc projcache failed:', safeErr(e)); }
      // 顺带清理超过 24 小时（86400s）的旧 failed agent-hub-* 会话目录（严格前缀匹配，不动活跃或桌面会话）。
      try {
        const cutoff = Date.now() - 86400 * 1000;
        for (const name of readdirSync(sessionsRoot)) {
          const groupDir = path.join(sessionsRoot, name);
          let entries = [];
          try { entries = readdirSync(groupDir); } catch { continue; }
          for (const entry of entries) {
            if (!entry.startsWith('agent-hub-') || entry === leaf) continue;
            const targetDir = path.join(groupDir, entry);
            try {
              const st = statSync(targetDir);
              if (st.isDirectory() && st.mtimeMs < cutoff) {
                rmSync(targetDir, { recursive: true, force: true });
                log('[cleanup] expired >24h session dir:', name + '/' + entry);
              }
            } catch {}
          }
        }
      } catch (e) { log('[cleanup] expired scan failed:', safeErr(e)); }
      return;
    }
    // ibx_dsh：叶子名字必须完全相等，不使用宽泛通配；清理失败只记 log，不影响终态。
    let mid = machineId;
    if (!mid) {
      try { mid = await resolveMachineId(); }
      catch (e) { log('[cleanup] resolve machine failed:', safeErr(e)); return; }
    }
    try { await captureAndReportIbxContext(mid, leaf); }
    catch (e) { log('[context] ibx capture failed (ignored):', safeErr(e)); }
    const cmd = `for d in /data/home/.dsh/sessions/*/"${leaf}"; do if [ -d "$d" ]; then rm -rf -- "$d"; fi; done; rm -f -- /data/home/.dsh/storages/session_projcache/sessions/"${leaf}.json"`;
    try {
      await ibx(`/machines/${mid}/exec`, { method: 'POST', body: { cmd } });
      log('[cleanup] ibx exec done', leaf);
    } catch (e) { log('[cleanup] ibx exec failed:', safeErr(e)); }
  } catch (e) { log('[cleanup] unexpected error:', safeErr(e)); }
}

// ---------- 终态 ----------
// deferExit=true：先把 status 落盘/上报（任务此刻已是终态），再去做带超时的 dshfiles
// 同步。同步无论超时还是失败都只进 workspace_sync，绝不把已 completed 的任务卡回 running。
async function finish(status, msg, { deferExit = false } = {}) {
  if (finished) return;
  finished = true;
  if (patchTimer) { clearTimeout(patchTimer); patchTimer = null; }
  closeChildTree();
  await releaseLease();
  // v3.3：非正常终止（止损/用户中止/失败）但已有检查点或实质阶段产出时，
  // 降级为 `partial_completed`——把已完成的部分留下，而不是交一个空壳 aborted。
  // 启动即崩（一条工具都没跑、也没有任何助手文本）仍然保持原状态，避免掩盖真故障。
  let finalStatus = status;
  let checkpointPath = '';
  if (status !== 'completed' && hasSalvageableOutput()) {
    const salvage = bestSalvageText();
    checkpointPath = flushCheckpointToDisk(salvage);
    if (checkpointPath) finalStatus = 'partial_completed';
  }
  const answer = resultTexts.length ? resultTexts[resultTexts.length - 1] : '';
  const patch = {
    status: finalStatus,
    finished_at: new Date().toISOString(),
    current_step: finalStatus === 'completed' ? '已完成'
      : finalStatus === 'partial_completed' ? '部分完成（已留检查点）' : finalStatus,
  };
  if (hasUsage()) patch.usage_json = usageSnapshot();
  if (finalStatus === 'partial_completed' && checkpointPath) {
    try {
      patch.checkpoint_preview = truncateUtf8(readFileSync(checkpointPath, 'utf8'), 16384);
    } catch {}
  } else if (answer && answer.length > 400) {
    patch.checkpoint_preview = truncateUtf8(answer, 16384);
  }
  if (answer && status === 'completed') {
    archiveScratchDetail(answer);
    // v3.1(A3)：写任务交付前的轻量自检校验（只标注，不强杀任务）。
    // 真正的自检门禁在模板/提示词里（STATIC_PREFIX + write_tests/写任务约束），
    // 这里只做结果特征检查：缺少退出码/校验痕迹时在回包尾部追加告警，
    // 让主 Agent 一眼看出「这条写任务没有自检证据」。
    const gateWarn = writeSelfCheckWarning(status, answer);
    patch.result_text = gateWarn ? `${answer}\n\n${gateWarn}` : answer;
  }
  if (finalStatus === 'partial_completed') {
    // 4 栏短回包契约 + 已完成/未完成边界 + 检查点路径，让 Lead 能直接带检查点续跑。
    const reason = String(msg || '').replace(/\s+/g, ' ').slice(0, 300);
    const done = checkpointBuf.count() > 0
      ? `已捕获 ${checkpointBuf.count()} 个 [CHECKPOINT] 阶段结论`
      : '已有实质阶段产出但未输出 [CHECKPOINT] 块';
    const brief = [
      `- 结论：任务未跑完已止损并留存检查点（${reason || '看门狗止损'}）`,
      `- 变更或涉及文件：${state.cwd || '-'}（mode=${state.mode || '-'}，template=${state.template || '-'}，已用 ${Number(state.tool_count) || 0} 步）`,
      `- 阻塞项：${reason || '无'}`,
      `- 详单路径：${checkpointPath}`,
      '',
      `已完成边界：${done}（见检查点文件）。`,
      `未完成边界：被中止原因阻断的后续步骤，需带检查点续跑。`,
    ].join('\n');
    patch.result_text = brief;
    patch.error_text = String(msg || '看门狗止损').slice(0, 4000);
  } else if (msg && status !== 'completed') {
    patch.error_text = String(msg).slice(0, 4000);
  }
  setState(patch);
  if (finalStatus === 'completed') log('[done] completed');
  else log('[done]', finalStatus, String(msg || '').slice(0, 500));
  await doPatch({ force: true });
  // 终态已落盘并强制上报完成后再做精确会话清理；清理异常绝不影响终态。
  try { await cleanupDshSession(finalStatus); }
  catch (e) { log('[cleanup] failed (ignored):', safeErr(e)); }
  notify(finalStatus);
  try { if (existsSync(ABORT_PATH)) unlinkSync(ABORT_PATH); } catch {}
  // partial_completed 视作「正常退出但未跑完」：exit 0 会让上游误以为全成功，
  // 这里保留 130（中止）语义，但状态字段已精确区分。
  if (!deferExit) {
    process.exit(finalStatus === 'completed' ? 0 : finalStatus === 'aborted' ? 130
      : finalStatus === 'partial_completed' ? 130 : 1);
  }
}

// 终态收敛（exit=0 路径与主线程路径共用，幂等）。
async function finalizeCompleted() {
  if (finalizeStarted || finished) return;
  finalizeStarted = true;
  finalizing = true;
  const ok = !!state.result_text;
  const noResult = () => formatNoResultError(turnError, stderrBuf);
  if (!ok) log('[done] SDK 结束但无 result_text，底层错误：', noResult());
  if (state.target === 'ibx_dsh') {
    if (state.mode === 'readonly') {
      setState({
        workspace_sync: {
          at: new Date().toISOString(),
          skipped: true,
          reason: 'mode_readonly',
          tool_names: [...calledTools],
        },
      });
      await finish(ok ? 'completed' : 'failed', ok ? '' : noResult());
      return;
    }
    const toolCount = Number(state.tool_count) || 0;
    const allReadOnlyTools = !sawUnnamedTool && calledTools.size > 0
      && [...calledTools].every((n) => READ_ONLY_TOOL_NAMES.has(n));
    // 纯问答或已确认全部调用均为保守只读白名单工具：无需 dshfiles -Pull，直接落终态，不再干等 75s。
    if (toolCount === 0 || allReadOnlyTools) {
      const reason = toolCount === 0 ? 'no_tool_calls' : 'read_only_tools_only';
      setState({
        workspace_sync: {
          at: new Date().toISOString(),
          skipped: true,
          reason,
          tool_names: [...calledTools],
        },
      });
      await finish(ok ? 'completed' : 'failed', ok ? '' : noResult());
      return;
    }
    if (ok) {
      // 先落终态并上报，立刻兑现 agent_wait、释放租约；工作区同步改到后台回填。
      await finish('completed', '', { deferExit: true });
      const scope = resolvePullScope();
      log('[pull] resolved scope: ' + JSON.stringify(scope));
      try { await runPullSync(scope); } catch (e) { log('[pull] failed:', safeErr(e)); }
      await doPatch();
      process.exit(0);
      return;
    }
  }
  await finish(ok ? 'completed' : 'failed', ok ? '' : noResult());
}

process.on('SIGINT', () => { void requestAbort('SIGINT'); });
process.on('SIGTERM', () => { void requestAbort('SIGTERM'); });

(async () => {
  // 若 Hub 判定写路径锁排队中，先轮询等待锁释放并转为 running
  if (state.lock_waiting_for && laToken()) {
    const lockDeadline = Date.now() + 1800000;
    while (Date.now() < lockDeadline && !aborted) {
      try {
        const remote = await laApi(`/api/tasks/${taskId}`);
        if (remote && (remote.abort_requested === 1 || remote.abort_requested === true)) {
          await requestAbort('LA 排队中止');
          return;
        }
        if (!remote || remote.status !== 'queued') break;
      } catch {}
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  const caps = await detectLocalCapabilities();
  setState({ status: 'running', current_step: '启动中', error_text: undefined, ...(caps ? { capabilities: caps } : {}) });
  saveState();
  await doPatch();
  const resetChildState = () => {
    child = null; lastChildCode = null; closing = false;
    stderrBuf = ''; pending.clear(); resultTexts.length = 0;
    lastEventAt = Date.now(); consecutiveErrCount = 0; lastErrSig = '';
    turnError = '';
  };
  try {
    await runSdk();
    if (!finalizing) await finalizeCompleted();
  } catch (e) {
    const errCombined = `${stderrBuf}\n${safeErr(e)}`;
    // 1) pc_dsh credentials.yaml.lock 重试（最多 1 次）
    if (state.target === 'pc_dsh' && !pcLockRetried && lastChildCode === 1
        && !state.result_text && /credentials\.yaml\.lock/i.test(stderrBuf)) {
      pcLockRetried = true;
      log('[retry] credentials.yaml.lock，2s 后重试 runSdk');
      await new Promise((r) => setTimeout(r, 2000));
      resetChildState();
      try { await runSdk(); if (!finalizing) await finalizeCompleted(); return; }
      catch (e2) { if (!aborted && !finished && !finalizing) await finish('failed', safeErr(e2)); return; }
    }
    // 2) readonly 429/瞬断退避重试 1 次（仅限未产生结果且非看门狗中止）
    const isTransient = /429|rate.?limit|ECONNRESET|ETIMEDOUT|502|503/i.test(errCombined);
    if (!aborted && !state.result_text && isTransient) {
      if (state.mode === 'readonly' && !readonlyNetRetried) {
        readonlyNetRetried = true;
        setState({ attempt: (Number(state.attempt) || 1) + 1, current_step: '429/瞬断退避重试中' });
        await doPatch();
        await new Promise((r) => setTimeout(r, 5000));
        resetChildState();
        try { await runSdk(); if (!finalizing) await finalizeCompleted(); return; }
        catch (eRetry) { e = eRetry; }
      }
      // 3) fallback_chain 自动降级重试
      const chain = Array.isArray(state.fallback_chain) ? state.fallback_chain : [];
      if (fallbackIdx < chain.length) {
        const fb = chain[fallbackIdx++];
        if (fb && fb.model) {
          setState({
            provider: fb.provider || state.provider,
            model: fb.model,
            effort: fb.effort || state.effort,
            attempt: (Number(state.attempt) || 1) + 1,
            current_step: `fallback 降级为 ${fb.model}`,
          });
          await doPatch();
          resetChildState();
          try { await runSdk(); if (!finalizing) await finalizeCompleted(); return; }
          catch (eFb) { e = eFb; }
        }
      }
    }
    if (!aborted && !finished && !finalizing) await finish('failed', safeErr(e));
  }
})();
