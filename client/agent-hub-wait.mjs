#!/usr/bin/env node
/**
 * agent-hub-wait-poc.mjs — agent-hub 任务等待器（PoC，零第三方依赖，Node 24 ESM）
 *
 * 用法:
 *   node agent-hub-wait-poc.mjs <task_id> [task_id2 ...] [--timeout <sec>]
 *
 * 行为:
 *   1. 每 1000ms 只读轮询 %LOCALAPPDATA%\agent-hub\tasks\<task_id>.json
 *      （文件不存在 / 权限不足 / JSON 半写解析失败 → 静默跳过，下一秒再试）
 *   2. 所有 task_id 的 status 都进入终态（completed / failed / aborted）
 *      → stdout 输出一行 JSON，退出码 0
 *   3. 到达 --timeout（默认 1800 秒）仍未全部终态
 *      → 输出当前快照 JSON，退出码 124
 *
 * 输出（单行 JSON，不掺任何别的输出）:
 *   {
 *     "ok": true|false,
 *     "timed_out": false|true,
 *     "waited_sec": number,
 *     "tasks": [
 *       {
 *         "task_id": string,
 *         "target": string|null,
 *         "status": string|null,
 *         "elapsed_sec": number|null,
 *         "result_text": string|null,
 *         "error_text": string|null,
 *         "workspace_sync": object|null
 *       }
 *     ]
 *   }
 *
 * 只读：本脚本从不写入 agent-hub 任务目录。
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

const POLL_MS = 1000;
const DEFAULT_TIMEOUT_SEC = 1800;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'aborted']);
const EXIT_OK = 0;
const EXIT_USAGE = 2;
const EXIT_TIMEOUT = 124;

function usageText() {
  return [
    'Usage: node agent-hub-wait-poc.mjs <task_id> [task_id2 ...] [--timeout <sec>]',
    '',
    '  --timeout <sec>   seconds to wait before giving up (default 1800)',
    '',
    'Exit codes: 0 = all terminal, 124 = timeout, 2 = bad arguments.',
  ].join('\n');
}

function fail(lines, code = EXIT_USAGE) {
  process.stderr.write(`${lines}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const taskIds = [];
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  let sawTimeout = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${usageText()}\n`);
      process.exit(EXIT_OK);
    }
    if (arg === '--timeout' || arg === '-t') {
      const raw = argv[i + 1];
      if (raw === undefined) fail(`Missing value for ${arg}.\n${usageText()}`);
      if (!/^\d+(?:\.\d+)?$/.test(raw)) fail(`Invalid --timeout value: ${raw}\n${usageText()}`);
      timeoutSec = Number(raw);
      if (!(timeoutSec > 0)) fail(`--timeout must be > 0 (got ${raw}).\n${usageText()}`);
      sawTimeout = true;
      i += 1;
      continue;
    }
    if (arg.startsWith('--timeout=')) {
      const raw = arg.slice('--timeout='.length);
      if (!/^\d+(?:\.\d+)?$/.test(raw)) fail(`Invalid --timeout value: ${raw}\n${usageText()}`);
      timeoutSec = Number(raw);
      if (!(timeoutSec > 0)) fail(`--timeout must be > 0 (got ${raw}).\n${usageText()}`);
      sawTimeout = true;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      fail(`Unknown option: ${arg}\n${usageText()}`);
    }
    // 允许一次性粘贴多个 id（空格分隔已经天然拆开；这里只做去重）
    if (!taskIds.includes(arg)) taskIds.push(arg);
  }

  if (taskIds.length === 0) fail(`No task_id given.\n${usageText()}`);
  if (!sawTimeout) timeoutSec = DEFAULT_TIMEOUT_SEC;
  return { taskIds, timeoutSec };
}

function resolveTasksDir() {
  const localAppData =
    (typeof process.env.LOCALAPPDATA === 'string' && process.env.LOCALAPPDATA.trim()) ||
    path.join(homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'agent-hub', 'tasks');
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** 只读一次任务 JSON；任何异常都返回 null（静默跳过）。 */
async function readTaskJson(tasksDir, taskId) {
  const file = path.join(tasksDir, `${taskId}.json`);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return null; // ENOENT / EACCES / EBUSY ... 都当“还没写出来”
  }
  let parsed;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch {
    return null; // 半写状态
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

function asStringOrNull(value) {
  return typeof value === 'string' ? value : null;
}

function asObjectOrNull(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function secondsBetween(startIso, endIso) {
  const start = Date.parse(typeof startIso === 'string' ? startIso : '');
  const end = Date.parse(typeof endIso === 'string' ? endIso : '');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return round1((end - start) / 1000);
}

/**
 * 任务耗时：终态用 finished_at，运行中用“现在”；
 * 起点优先 started_at，其次 created_at；都缺则退回本次等待开始时间。
 */
function taskElapsedSec(task, nowMs, waitStartMs) {
  const startIso = asStringOrNull(task.started_at) ?? asStringOrNull(task.created_at);
  const endIso = TERMINAL_STATUSES.has(task.status) ? asStringOrNull(task.finished_at) : null;
  const start = Date.parse(startIso ?? '');
  if (!Number.isFinite(start)) {
    return round1((nowMs - waitStartMs) / 1000);
  }
  const end = endIso !== null ? Date.parse(endIso) : nowMs;
  if (!Number.isFinite(end) || end < start) return null;
  return round1((end - start) / 1000);
}

function buildTaskRecord(taskId, task, nowMs, waitStartMs) {
  const status = asStringOrNull(task?.status);
  return {
    task_id: taskId,
    target: asStringOrNull(task?.target),
    status,
    elapsed_sec: task ? taskElapsedSec(task, nowMs, waitStartMs) : null,
    result_text: asStringOrNull(task?.result_text),
    error_text: asStringOrNull(task?.error_text),
    workspace_sync: asObjectOrNull(task?.workspace_sync),
  };
}

function delay(ms) {
  // 故意不 unref：等待期间这个 timer 是唯一持有事件循环的句柄，
  // unref 会让进程在 await 中途直接退出。
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function main() {
  const { taskIds, timeoutSec } = parseArgs(process.argv.slice(2));
  const tasksDir = resolveTasksDir();
  const waitStartMs = Date.now();
  const deadlineMs = waitStartMs + Math.round(timeoutSec * 1000);
  /** @type {Map<string, any>} 每个 id 最近一次成功解析的快照 */
  const latest = new Map();

  const allTerminal = () =>
    taskIds.every((id) => {
      const task = latest.get(id);
      return Boolean(task) && TERMINAL_STATUSES.has(task.status);
    });

  const pollOnce = async () => {
    for (const id of taskIds) {
      if (latest.has(id) && TERMINAL_STATUSES.has(latest.get(id).status)) continue;
      const parsed = await readTaskJson(tasksDir, id);
      if (parsed !== null) latest.set(id, parsed);
    }
  };

  let timedOut = false;
  for (;;) {
    await pollOnce();
    if (allTerminal()) break;

    const now = Date.now();
    if (now >= deadlineMs) {
      timedOut = true;
      break;
    }
    // 正好睡到下一个轮询点；快到期时只睡到 deadline，保证不超时漂移太多
    await delay(Math.max(0, Math.min(POLL_MS, deadlineMs - now)));
  }

  const nowMs = Date.now();
  const report = {
    ok: !timedOut,
    timed_out: timedOut,
    waited_sec: round1((nowMs - waitStartMs) / 1000),
    tasks: taskIds.map((id) => buildTaskRecord(id, latest.get(id) ?? null, nowMs, waitStartMs)),
  };

  emit(report);
  process.exit(timedOut ? EXIT_TIMEOUT : EXIT_OK);
}

main().catch((err) => {
  // 兜底：不让 PoC 静默挂掉，但也只写 stderr，stdout 只留结果 JSON
  process.stderr.write(`agent-hub-wait-poc: ${err && err.stack ? err.stack : String(err)}\n`);
  process.exit(1);
});
