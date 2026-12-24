#!/usr/bin/env node
/**
 * agent-hub-mcp.mjs — Agent Hub MCP 服务（JSON-RPC 2.0 over stdio，零第三方依赖）
 * 严格：stdout 只写 JSON-RPC 行，所有日志写 stderr。
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  readFileSync, writeFileSync, renameSync, appendFileSync,
  existsSync, mkdirSync, readdirSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
// v3.4：跨平台 cwd 归一 + turn/end 错误解析的纯逻辑（与 worker 共用同一实现）。
import { normalizeCwdForTarget } from './agent-hub-watchdog.mjs';

const TASK_DIR = path.join(
  process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'),
  'agent-hub', 'tasks',
);
const TOKEN_PATH = path.join(homedir(), '.config', 'fhaz-tasks', 'token');
const WORKER_PATH = path.join(homedir(), '.dsh', 'agent-hub-worker.mjs');
const TASKS_BASE = 'https://tasks.fhaz141.com';
const DASHBOARD = 'https://tasks.fhaz141.com/';
const SETTINGS_PATH = path.join(
  process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'),
  'agent-hub', 'settings.json',
);
// v3.3：partial_completed = 任务被止损/中止但已留存检查点，属于「终态但仍可续跑」。
// 必须进 TERMINAL，否则 agent_wait 会一直挂到超时、看板也永远把它算在 inflight 里。
const TERMINAL = new Set(['completed', 'partial_completed', 'failed', 'aborted']);
mkdirSync(TASK_DIR, { recursive: true });

function log(...a) { process.stderr.write(`[agent-hub] ${a.join(' ')}\n`); }
function safeErr(e) { return e && e.message ? e.message : String(e); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------- LA ----------
function laToken() {
  try {
    if (existsSync(TOKEN_PATH)) return readFileSync(TOKEN_PATH, 'utf8').trim() || null;
  } catch {}
  return null;
}
async function laApi(pathname, { method = 'GET', body, timeout = 8000 } = {}) {
  const token = laToken();
  if (!token) return null;
  const headers = { Authorization: `Bearer ${token}` };
  if (body) headers['Content-Type'] = 'application/json; charset=utf-8';
  const res = await fetch(TASKS_BASE + pathname, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error(`LA ${method} ${pathname} -> ${res.status} ${String(text).slice(0, 200)}`);
  return data;
}

// ---------- 本地任务文件 ----------
function taskPath(id) { return path.join(TASK_DIR, `${id}.json`); }
function abortPath(id) { return path.join(TASK_DIR, `${id}.abort`); }
function readTask(id) {
  const p = taskPath(id);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); }
  catch (e) { log('readTask failed:', safeErr(e)); return null; }
}
// v3.3：Hub 侧 allowed_write_paths 可能是 JSON 字符串（SQLite TEXT 列），本地是数组。
// 续跑继承时必须两种形态都能吃下，且兼容空值/损坏值（返回 undefined 而不是抛错）。
function parseWritePathsLoose(v) {
  if (Array.isArray(v)) {
    const out = v.map((x) => String(x || '').trim()).filter(Boolean);
    return out.length ? out : undefined;
  }
  if (typeof v === 'string' && v.trim()) {
    try {
      const j = JSON.parse(v);
      if (Array.isArray(j)) {
        const out = j.map((x) => String(x || '').trim()).filter(Boolean);
        return out.length ? out : undefined;
      }
    } catch { /* 非 JSON：按单个路径处理 */ }
    return [v.trim()];
  }
  return undefined;
}
function writeTask(id, obj) {
  const p = taskPath(id);
  const tmp = `${p}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  const retryCodes = new Set(['EPERM', 'EACCES', 'EBUSY']);
  const sab = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 5; i++) {
    try {
      renameSync(tmp, p);
      return;
    } catch (e) {
      if (!retryCodes.has(e?.code) || i === 4) {
        try { writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8'); return; } catch {}
        throw e;
      }
      Atomics.wait(sab, 0, 0, 30 * (i + 1));
    }
  }
}
function elapsedSec(t) {
  const from = Date.parse(t && (t.started_at || t.created_at)) || Date.now();
  const to = Date.parse(t && t.finished_at) || Date.now();
  return Math.max(0, Math.round((to - from) / 1000));
}

// ---------- 困难度预设 / opencode-go 硬锁定 / 会话清理配置 ----------
// 代码级硬兜底：远端与本地缓存全部不可用时按此执行；provider 永远只放行 opencode-go。
const HARD_ALLOWED_PROVIDERS = ['opencode-go'];
const HARD_DEFAULT_SETTINGS = {
  default_preset: 'standard',
  allowed_providers: ['opencode-go'],
  on_invalid_model: 'fallback_default',
  session_cleanup: { enabled: true, statuses: ['completed', 'aborted'] },
  presets: [
    // v3.3.1：与 Hub 线上 settings 对齐为 high（原 low 会被向上映射，且 SDK 不接受 medium）。
    { id: 'simple', provider: 'opencode-go', model: 'hy4-flash', effort: 'high', enabled: true },
    { id: 'standard', provider: 'opencode-go', model: 'deepseek-v4.1-flash', effort: 'high', enabled: true },
    { id: 'complex', provider: 'opencode-go', model: 'glm-5.3', effort: 'high', enabled: true },
  ],
};
const HARD_FALLBACK_PRESET = {
  id: 'standard', provider: 'opencode-go', model: 'deepseek-v4.1-flash', effort: 'high',
};

// 每次 agentSubmit 前调用：远端 API（3s 超时）→ 本地缓存 → 硬兜底。
async function loadSettings() {
  try {
    const data = await laApi('/api/settings', { timeout: 3000 });
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const merged = { ...HARD_DEFAULT_SETTINGS, ...data };
      mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
      writeFileSync(SETTINGS_PATH, JSON.stringify(merged, null, 2), 'utf8');
      log('[settings] remote loaded and cached');
      return merged;
    }
  } catch (e) { log('[settings] remote failed:', safeErr(e)); }
  try {
    if (existsSync(SETTINGS_PATH)) {
      const cached = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
      if (cached && typeof cached === 'object' && !Array.isArray(cached)) {
        log('[settings] loaded from local cache');
        return { ...HARD_DEFAULT_SETTINGS, ...cached };
      }
    }
  } catch (e) { log('[settings] cache read failed:', safeErr(e)); }
  log('[settings] using hard defaults');
  return HARD_DEFAULT_SETTINGS;
}

// 模型策略硬锁定：任何不合规的 provider/model 都强制回退 defaultPreset。
function resolveModelPolicy(args = {}, settings = HARD_DEFAULT_SETTINGS) {
  const activeProf = (settings.profiles && settings.active_profile && settings.profiles[settings.active_profile])
    ? settings.profiles[settings.active_profile] : null;
  const effSettings = activeProf ? { ...settings, ...activeProf } : settings;
  // 硬锁定：允许 active_profile 或 settings.allowed_providers 放行已配置 provider（默认 opencode-go）。
  const allowed = new Set(
    (Array.isArray(effSettings.allowed_providers) ? effSettings.allowed_providers : HARD_ALLOWED_PROVIDERS)
      .map((p) => String(p || '').trim()).filter(Boolean),
  );
  if (!allowed.size) allowed.add('opencode-go');

  const presets = (Array.isArray(effSettings.presets) && effSettings.presets.length)
    ? effSettings.presets : HARD_DEFAULT_SETTINGS.presets;
  const usable = (p) => !!p && p.enabled !== false && allowed.has(p.provider);
  const defaultPreset = presets.find((p) => p && p.id === effSettings.default_preset && usable(p))
    || HARD_FALLBACK_PRESET;

  let chosen = defaultPreset;
  if (args.preset) {
    const hit = presets.find((p) => p && p.id === args.preset && usable(p));
    if (hit) chosen = hit;
    else log('[policy] preset 无效或未启用，回退 defaultPreset:', String(args.preset).slice(0, 60));
  }
  const qw = settings.quota_waterline;
  if (qw && qw.auto_downgrade_at_85 && Number(qw.week_pct) >= 85 && chosen.id === 'complex' && !args.force_complex) {
    const std = presets.find((p) => p && p.id === 'standard' && usable(p));
    if (std) { chosen = std; log('[policy] week_pct >= 85%，自动将 complex 降档为 standard'); }
  }

  // 显式 provider/model：provider 必须在 allowed 中；否则（含空值/越界）一律回退 defaultPreset。
  if (args.provider || args.model) {
    const providerOk = !!args.provider && allowed.has(args.provider);
    const validModels = new Set(presets.filter(usable).map((p) => p.model));
    const modelOk = !args.model || validModels.has(args.model);
    if (providerOk && modelOk && args.provider === chosen.provider) {
      chosen = { ...chosen, model: args.model || chosen.model };
    } else {
      log('[policy] provider 不在 allowed / 为空 / model 非法，强制回退 defaultPreset');
      chosen = defaultPreset;
    }
  }

const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const MODEL_EFFORTS = {
  'claude-haiku-5-5': ['xhigh', 'max'],
  'gemini-4-argon': ['medium', 'high', 'xhigh', 'max'],
  'deepseek-v4-pro': ['high', 'max'],
  'deepseek-v4.1-flash': ['low', 'high', 'max'],
  'glm-5.3': ['low', 'high', 'max'],
  'glm-5.3-flash': ['low', 'high', 'max'],
  'hy3': ['low', 'high'],
  'hy4': ['medium', 'high', 'xhigh', 'max'],
  'hy4-preview': ['high'],
  'kimi-k3': ['max'],
  'kimi-k3.1-pro': ['medium', 'high', 'xhigh', 'max'],
  // v3.3.1：SDK 侧 hy4-flash 实测不接受 medium（initialize 直接报
  // `model "hy4-flash" does not support reasoning effort "medium"`），
  // 而 Hub 的 simple 预设 effort 是 low → 旧表里 low 向上映射到 medium 必挂。
  // 这里把 low/medium 一并去掉，low 会向上落到 high，不再产生非法 effort。
  'hy4-flash': ['high', 'xhigh', 'max'],
  'glm-5.4': ['medium', 'high', 'xhigh', 'max'],
  'step-5': ['medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
  'grok-4.7': ['low', 'medium', 'high', 'xhigh'],
};
function resolveEffortUpward(model, effort) {
  const allowed = MODEL_EFFORTS[String(model || '').trim()];
  const ef = String(effort || 'high').trim().toLowerCase();
  if (!allowed || allowed.includes(ef)) return ef || 'high';
  const idx = Math.max(0, EFFORT_ORDER.indexOf(ef));
  for (let i = idx; i < EFFORT_ORDER.length; i++) {
    if (allowed.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  }
  return allowed[allowed.length - 1] || 'high';
}

  return {
    preset: chosen.id,
    provider: chosen.provider,
    model: chosen.model,
    effort: resolveEffortUpward(chosen.model, chosen.effort || 'high'),
    fallback_chain: Array.isArray(chosen.fallback_chain) ? chosen.fallback_chain : [],
    session_cleanup: (settings.session_cleanup && typeof settings.session_cleanup === 'object')
      ? settings.session_cleanup : HARD_DEFAULT_SETTINGS.session_cleanup,
  };
}

// ---------- 工具定义 ----------
const tools = [
  {
    name: 'agent_submit',
    description: '提交一个后台任务：pc_dsh 在本机 PC 的 dsh --profile sdk 执行，ibx_dsh 在 InstaBox 远程机器执行。立即返回 task_id。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['pc_dsh', 'ibx_dsh', 'auto'], description: '执行目标（支持 auto；与 node 二选一）' },
        node: { type: 'string', enum: ['auto', 'pc_dsh', 'ibx_dsh'], description: '可选路由目标，支持 auto 智能路由' },
        template: { type: 'string', enum: ['audit_readonly', 'redteam_review', 'log_compress', 'write_tests', 'static_deliverable'], description: '可选任务模板：自动注入静态前缀、≤400字4栏短回包契约与自检门禁' },
        prompt: { type: 'string', description: '任务正文' },
        cwd: { type: 'string', description: '可选工作目录' },
        preset: { type: 'string', description: '必填。选错易浪费额度：simple=外派默认首选（只读检索/巡检/单文件小改/校验归档，审阅/核对≠complex）；standard=独立脚本/多文件替换/写后自验；complex=极少外派，仅深度外围调研或长文档交叉比对（也支持看板自定义档位 ID）。' },
        provider: { type: 'string', description: '通常留空，由 preset 自动映射；严禁填 deepseek-account' },
        model: { type: 'string', description: '通常留空，由 preset 自动映射；严禁填 deepseek-account' },
        effort: { type: 'string', description: '通常留空，由 preset 自动映射；严禁填 deepseek-account' },
        title: { type: 'string', description: '可选短标题' },
        caller: { type: 'string', description: '可选调用方标识' },
        mode: { type: 'string', enum: ['readonly', 'write'], description: '可选硬门禁模式：readonly=禁写工具且跳过 dshfiles -Pull；write=允许写入（可配 allowed_write_paths）' },
        allowed_write_paths: { type: 'array', items: { type: 'string' }, description: '可选写白名单路径前缀（仅 mode=write 时生效）' },
        force_complex: { type: 'boolean', description: '可选：周水位>=85%时强制不降档' },
        max_steps: {
          type: 'number',
          minimum: 1,
          maximum: 300,
          description: '可选防爆步数底线（1–300）。不传按 preset/mode 分档默认：simple=80 / standard=180 / complex=250（readonly 不低于 180）。这是兜底，不是主熔断——兜圈由语义看门狗判定。',
        },
        resume_from: {
          type: 'string',
          description: '可选：从某个 partial_completed/aborted 任务的检查点续跑。传原 task_id，本任务会继承其 cwd/mode/preset/template/allowed_write_paths 并把前序检查点路径注入 Prompt 顶部。',
        },
      },
      required: ['preset', 'prompt'],
    },
  },
  {
    name: 'agent_wait',
    description: '每秒轮询任务状态直到终态或超时（默认 120 秒，上限 300 秒）。超时不视为错误。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务 ID' },
        timeout_sec: { type: 'number', description: '等待上限秒数，默认 120，上限 300' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'agent_status',
    description: '查询任务的目标、状态、耗时、当前步骤、工具数和最近 10 条事件。',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', description: '任务 ID' } },
      required: ['task_id'],
    },
  },
  {
    name: 'agent_result',
    description: '读取任务的完整结果文本、错误文本与工作区同步结果。',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', description: '任务 ID' } },
      required: ['task_id'],
    },
  },
  {
    name: 'agent_list',
    description: '合并本地与 LA 近期任务，按 created_at 倒序列出，标注 target。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['pc_dsh', 'ibx_dsh'], description: '按目标过滤' },
        status: { type: 'string', description: '按状态过滤' },
        limit: { type: 'number', description: '返回条数，默认 20' },
      },
    },
  },
  {
    name: 'agent_abort',
    description: '请求中止任务：写本地 abort 标记并通知 LA，由 worker 杀掉进程树。',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', description: '任务 ID' } },
      required: ['task_id'],
    },
  },
];

const READONLY_TEMPLATES = new Set(['audit_readonly', 'redteam_review', 'log_compress']);
const WRITE_TEMPLATES = new Set(['write_tests', 'static_deliverable']);

function countInflightByTarget() {
  const counts = { pc_dsh: 0, ibx_dsh: 0 };
  try {
    for (const f of readdirSync(TASK_DIR)) {
      if (!f.endsWith('.json')) continue;
      const t = readTask(f.slice(0, -5));
      if (t && (t.status === 'running' || t.status === 'queued')) {
        if (t.target === 'pc_dsh') counts.pc_dsh++;
        else if (t.target === 'ibx_dsh') counts.ibx_dsh++;
      }
    }
  } catch {}
  return counts;
}

// v3.1(A4)：Windows 盘符路径的判定必须容忍空格（如 E:\Deepseek Workspace\...）。
// 旧写法 /[A-Z]:\\/i 只看 cwd，且 prompt 侧只认 C:\Users 与 E:\DSH-Workspace 两个
// 无空格前缀，导致 E:\Deepseek Workspace\ 这类带空格的本机路径被误路由到 ibx_dsh。
// 这里改为统一的前缀探测：盘符 + 冒号 + 反斜杠 + 任意（含空格）路径段。
const PC_PATH_RE = /(^|[\s"'`(（：:，,])([A-Za-z]:[\\/])/;
const PC_HOME_HINTS = ['\\Users\\', '\\DSH-Workspace\\', '\\Deepseek Workspace\\', '\\AppData\\', '\\Desktop\\', '\\Documents\\'];
function looksLikePcPath(s) {
  const v = String(s || '');
  if (!v) return false;
  if (PC_PATH_RE.test(v)) return true;
  return PC_HOME_HINTS.some((h) => v.toLowerCase().includes(h.toLowerCase()));
}
function resolveAutoTarget(a = {}) {
  const req = a.node || a.target || 'auto';
  if (req === 'pc_dsh' || req === 'ibx_dsh') return req;
  if (req !== 'auto') throw new Error('target/node 必须是 pc_dsh、ibx_dsh 或 auto');
  const prompt = String(a.prompt || '');
  const cwd = String(a.cwd || '');
  const needsPcLocal = looksLikePcPath(cwd) || looksLikePcPath(prompt);
  const needsCmd = a.template === 'write_tests' || /\b(pytest|npm test|node --test|py_compile|pwsh|bash)\b/i.test(prompt);
  if (needsCmd && !needsPcLocal && !/sandbox-test/i.test(cwd)) return 'ibx_dsh';
  // v3.3：纯只读盘点/校验类模板且无本机 Windows 独占依赖时，优先走 ibx_dsh。
  // 两个原因：① 避开 E:\Deepseek Workspace 上偶发的 Win32Error 5 / grantWrite ACL 拦截；
  // ② ibx 侧 sdk 空载更低（PC 侧 system+tools 约 18.7k，ibx 更省）。
  // 但只要 prompt/cwd 里出现本机路径（needsPcLocal），仍必须留在 pc_dsh。
  const pureAudit = a.template === 'audit_readonly'
    && !needsPcLocal
    && !needsCmd
    && !/\b(git status|git diff|pwsh|powershell)\b/i.test(prompt);
  if (pureAudit) return 'ibx_dsh';
  const inflight = countInflightByTarget();
  if (inflight.pc_dsh >= 4 && inflight.ibx_dsh < 4 && !needsPcLocal) return 'ibx_dsh';
  return 'pc_dsh';
}

// ---------- 工具实现 ----------
async function agentSubmit(a = {}) {
  if (process.env.AGENT_HUB_NO_NEST === '1' || Number(process.env.AGENT_HUB_DEPTH || 0) >= 1) {
    throw new Error('NEST_DENIED: 当前处于已被 agent-hub 外派的子任务环境中，禁止再次调用 agent_submit 套娃派发；请直接完成当前任务并收尾返回。');
  }
  const target = resolveAutoTarget(a);
  if (!a.prompt || !String(a.prompt).trim()) throw new Error('prompt 不能为空');
  if (!existsSync(WORKER_PATH)) throw new Error(`找不到 worker 脚本：${WORKER_PATH}`);
  const taskId = `${target === 'pc_dsh' ? 'pc-dsh' : 'ibx-dsh'}-${randomBytes(3).toString('hex')}`;
  const now = new Date().toISOString();
  const prompt = String(a.prompt);
  const template = (a.template && (READONLY_TEMPLATES.has(a.template) || WRITE_TEMPLATES.has(a.template)))
    ? a.template : undefined;
  const mode = (a.mode === 'readonly' || a.mode === 'write')
    ? a.mode : (template ? (READONLY_TEMPLATES.has(template) ? 'readonly' : 'write') : undefined);
  const allowedWritePaths = Array.isArray(a.allowed_write_paths)
    ? a.allowed_write_paths.map((x) => String(x || '').trim()).filter(Boolean)
    : undefined;
  const SENSITIVE_RE = /(?:DSH-敏感文件-20261101|\/data\/home\/\.dsh\/secrets|[\\/]\.ssh(?:[\\/]|$)|[\\/]\.gnupg(?:[\\/]|$))/i;
  if (a.cwd && SENSITIVE_RE.test(String(a.cwd))) {
    throw new Error('POLICY_DENIED: 禁止将 cwd 指向敏感凭据目录');
  }
  if (allowedWritePaths && allowedWritePaths.some((p) => SENSITIVE_RE.test(p))) {
    throw new Error('POLICY_DENIED: allowed_write_paths 禁止包含敏感凭据目录');
  }
  if (mode === 'readonly' && allowedWritePaths && allowedWritePaths.length) {
    throw new Error('POLICY_DENIED: mode=readonly 时不得传 allowed_write_paths');
  }
  // v3.3 Resume：从 partial_completed/aborted 任务的检查点续跑。
  // 继承原任务的 parent_task_id / cwd / mode / preset / template / allowed_write_paths，
  // 并在 Prompt 顶部注入前序检查点路径 + 读写区分指令。
  let resumeParentId = null;
  let resumeBlock = '';
  let origTask = null;
  if (a.resume_from) {
    const orig = readTask(String(a.resume_from));
    if (!orig) throw new Error(`RESUME_DENIED: 找不到原任务 ${a.resume_from}`);
    const origStatus = String(orig.status || '').toLowerCase();
    if (!['partial_completed', 'aborted', 'failed'].includes(origStatus)) {
      throw new Error(`RESUME_DENIED: 原任务 ${a.resume_from} 状态为 ${origStatus}，只有 partial_completed/aborted/failed 才可续跑`);
    }
    origTask = orig;
    resumeParentId = String(a.resume_from);
    const ckName = `${resumeParentId}.md`;
    const ckPathPc = `E:\\Deepseek Workspace\\scratch\\${ckName}`;
    const ckPathIbx = `/data/home/workspace/scratch/${ckName}`;
    const ckPath = target === 'pc_dsh' ? ckPathPc : ckPathIbx;
    // v3.4：先确认检查点在同步树里真实存在（PC 侧归档目录是双端共用的落盘点），
    // 不存在就不要注入一个必然读不到的路径，改为明确要求按原始任务从头执行。
    let ckExists = false;
    try { ckExists = existsSync(ckPathPc); } catch {}
    const resumeMode = (orig.mode === 'readonly' || orig.mode === 'write') ? orig.mode : (mode || 'readonly');
    const lines = ckExists
      ? [
        '[续跑上下文]',
        `本任务是 ${resumeParentId} 的续跑（原状态：${origStatus}）。`,
        `前序检查点路径：${ckPath}`,
        '第一步必须先读取该检查点文件，确认哪些部分已经完成。',
      ]
      : [
        '[续跑上下文]',
        `本任务是 ${resumeParentId} 的续跑（原状态：${origStatus}）。`,
        '前序检查点文件不存在，请按原始任务目标从头执行。',
      ];
    if (resumeMode === 'readonly') {
      lines.push('铁律：严禁重复扫描检查点里已确认完成的项；只处理剩余项，最后把前序结论与本次新增结论合并成一份完整报告。');
    } else {
      lines.push('铁律：动手前先执行 `git status` 与 `git diff` 核对磁盘上的实际修改状态（不要相信记忆里的进度），再续做未完成部分，交付前执行自检门禁。');
    }
    lines.push('', '[原始任务正文]', String(orig.prompt || ''));
    resumeBlock = lines.join('\n');
  }
  const settings = await loadSettings();
  const policy = resolveModelPolicy(a, settings);
  log('[policy] resolved', policy.preset, policy.provider, policy.model, policy.effort);
  // max_steps：显式入参优先，其次 Hub 的 watchdog 覆盖，最后不传（worker 按分档默认）。
  // Hub 侧从 v3.3 起把生效参数放在 settings.watchdog 里下发；同时兼容旧的顶层 settings.max_steps。
  const explicitSteps = Number(a.max_steps);
  const wd = (settings && settings.watchdog && typeof settings.watchdog === 'object') ? settings.watchdog : {};
  const settingsSteps = Number(wd.max_steps) > 0 ? Number(wd.max_steps) : Number(settings && settings.max_steps);
  const maxSteps = Number.isFinite(explicitSteps) && explicitSteps > 0
    ? Math.max(1, Math.min(300, Math.floor(explicitSteps)))
    : (Number.isFinite(settingsSteps) && settingsSteps > 0
      ? Math.max(1, Math.min(300, Math.floor(settingsSteps))) : undefined);
  const finalPrompt = resumeBlock ? `${resumeBlock}` : prompt;
  // Resume 时继承原任务的模板/模式/写白名单（显式入参优先，保证向后兼容）。
  const inheritedTemplate = template || (origTask && origTask.template ? origTask.template : undefined);
  const inheritedMode = mode || (origTask && (origTask.mode === 'readonly' || origTask.mode === 'write')
    ? origTask.mode : undefined);
  const inheritedWritePaths = (allowedWritePaths && allowedWritePaths.length)
    ? allowedWritePaths
    : parseWritePathsLoose(origTask && origTask.allowed_write_paths);
  // v3.4：最终 target 确定之后再按节点域归一 cwd——
  // 新建派单（含显式传错盘符路径）与 Resume（继承父任务 cwd）统一走同一个纯函数。
  const inheritedCwd = normalizeCwdForTarget(
    a.cwd || (origTask && origTask.cwd ? String(origTask.cwd) : '')
      || (target === 'pc_dsh' ? 'E:\\Deepseek Workspace' : '/data/home/workspace'),
    target,
  );
  // 继承后的二次门禁：readonly 绝不允许带写白名单（原任务可能是 write，续跑显式改了模式）。
  if (inheritedMode === 'readonly' && inheritedWritePaths && inheritedWritePaths.length) {
    throw new Error('POLICY_DENIED: mode=readonly 时不得有 allowed_write_paths（含从原任务继承的）');
  }
  const spec = {
    task_id: taskId,
    target,
    // 由 worker 注入：本会话若是某个任务的子会话，就记下父任务，父任务终止时可级联收尾。
    parent_task_id: resumeParentId || process.env.AGENT_HUB_TASK_ID || null,
    caller: a.caller || process.env.AGENT_HUB_CALLER || 'cli',
    title: a.title || (resumeParentId ? `[续跑:${resumeParentId}] ` : '') + prompt.split(/\r?\n/)[0].slice(0, 70),
    prompt: finalPrompt,
    prompt_preview: finalPrompt.slice(0, 160),
    cwd: inheritedCwd,
    ...(inheritedTemplate ? { template: inheritedTemplate } : {}),
    ...(inheritedMode ? { mode: inheritedMode } : {}),
    ...(inheritedWritePaths && inheritedWritePaths.length ? { allowed_write_paths: inheritedWritePaths } : {}),
    ...(maxSteps ? { max_steps: maxSteps } : {}),
    preset: policy.preset,
    provider: policy.provider,
    model: policy.model,
    effort: policy.effort,
    fallback_chain: policy.fallback_chain,
    attempt: 1,
    session_cleanup: policy.session_cleanup,
    created_at: now,
    updated_at: now,
    status: 'queued',
    current_step: '已排队，等待 worker 启动',
    tool_count: 0,
    recent_events: [],
  };
  writeTask(taskId, spec);
  log('submitted', taskId, target);
  try {
    const laRes = await laApi('/api/tasks', { method: 'POST', body: spec });
    if (laRes && laRes.status === 'queued' && laRes.lock_waiting_for) {
      spec.lock_waiting_for = laRes.lock_waiting_for;
      spec.current_step = `等待写路径锁释放（${laRes.lock_waiting_for}）`;
      writeTask(taskId, spec);
    }
  } catch (e) { log('LA register failed (ignore):', safeErr(e)); }
  try {
    const p = spawn(process.execPath, [WORKER_PATH, taskId], {
      detached: true, windowsHide: true, stdio: 'ignore',
    });
    p.on('error', (e) => log('worker spawn error:', safeErr(e)));
    p.unref();
  } catch (e) { log('worker spawn failed:', safeErr(e)); }
  return { task_id: taskId, target, status: 'running', dashboard_url: DASHBOARD };
}

async function agentWait(a = {}) {
  if (!a.task_id) throw new Error('task_id 不能为空');
  let sec = Number(a.timeout_sec);
  if (!Number.isFinite(sec)) sec = 120;
  sec = Math.max(1, Math.min(300, Math.floor(sec)));
  const deadline = Date.now() + sec * 1000;
  let t = readTask(a.task_id);
  if (!t) throw new Error(`找不到任务：${a.task_id}`);
  while (!TERMINAL.has(t.status) && Date.now() < deadline) {
    await sleep(1000);
    t = readTask(a.task_id) || t;
  }
  const base = {
    task_id: a.task_id,
    target: t.target,
    status: t.status,
    current_step: t.current_step,
    tool_count: Number(t.tool_count) || 0,
    elapsed_sec: elapsedSec(t),
    timed_out: !TERMINAL.has(t.status),
  };
  if (base.timed_out) return base;
  return {
    ...base,
    result_text: t.result_text || '',
    error_text: t.error_text || '',
    workspace_sync: t.workspace_sync || null,
  };
}

async function agentStatus(a = {}) {
  const t = readTask(a.task_id);
  if (!t) throw new Error(`找不到任务：${a.task_id}`);
  return {
    task_id: t.task_id,
    target: t.target,
    status: t.status,
    elapsed_sec: elapsedSec(t),
    current_step: t.current_step,
    tool_count: Number(t.tool_count) || 0,
    recent_events: (Array.isArray(t.recent_events) ? t.recent_events : []).slice(-10),
  };
}

async function agentResult(a = {}) {
  const t = readTask(a.task_id);
  if (!t) throw new Error(`找不到任务：${a.task_id}`);
  return {
    task_id: t.task_id,
    target: t.target,
    status: t.status,
    result_text: t.result_text || '',
    error_text: t.error_text || '',
    workspace_sync: t.workspace_sync || null,
  };
}

async function agentList(a = {}) {
  let limit = Number(a.limit);
  if (!Number.isFinite(limit)) limit = 20;
  limit = Math.max(1, Math.min(200, Math.floor(limit)));
  let local = [];
  for (const name of readdirSync(TASK_DIR)) {
    if (!name.endsWith('.json')) continue;
    try {
      const t = JSON.parse(readFileSync(path.join(TASK_DIR, name), 'utf8'));
      local.push({ task_id: t.task_id || name.slice(0, -5), target: t.target || null,
        status: t.status || null, title: t.title || '', created_at: t.created_at || null,
        current_step: t.current_step || '', tool_count: Number(t.tool_count) || 0, source: 'local' });
    } catch {}
  }
  let remote = [];
  try {
    const r = await laApi(`/api/tasks?limit=${limit}`);
    const arr = Array.isArray(r) ? r : (r && (r.tasks || r.items || r.data)) || [];
    remote = arr.map((t) => ({
      task_id: t.task_id || t.id, target: t.target || null, status: t.status || null,
      title: t.title || '', created_at: t.created_at || t.createdAt || null,
      current_step: t.current_step || '', tool_count: Number(t.tool_count) || 0, source: 'la',
    }));
  } catch (e) { log('LA list failed (local only):', safeErr(e)); }
  const byId = new Map();
  for (const t of [...remote, ...local]) {
    const prev = byId.get(t.task_id);
    if (prev) t.source = 'local+la';
    byId.set(t.task_id, t);
  }
  let list = [...byId.values()];
  if (a.target) list = list.filter((t) => t.target === a.target);
  if (a.status) list = list.filter((t) => t.status === a.status);
  list.sort((x, y) => (Date.parse(y.created_at) || 0) - (Date.parse(x.created_at) || 0));
  return { tasks: list.slice(0, limit), total: list.length };
}

async function agentAbort(a = {}) {
  if (!a.task_id) throw new Error('task_id 不能为空');
  try { writeFileSync(abortPath(a.task_id), ''); }
  catch (e) { log('abort file failed:', safeErr(e)); }
  let laNotified = false;
  try { await laApi(`/api/tasks/${a.task_id}/abort`, { method: 'POST', body: {} }); laNotified = true; }
  catch (e) { log('LA abort failed:', safeErr(e)); }
  return { task_id: a.task_id, abort_requested: true, la_notified: laNotified };
}

const handlers = {
  agent_submit: agentSubmit,
  agent_wait: agentWait,
  agent_status: agentStatus,
  agent_result: agentResult,
  agent_list: agentList,
  agent_abort: agentAbort,
};

// ---------- JSON-RPC 2.0 over stdio ----------
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function result(id, r) { send({ jsonrpc: '2.0', id, result: r }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); }
  catch { log('invalid JSON line'); return; }
  const id = msg.id;
  const notifyMode = id === undefined;
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'ping') { if (!notifyMode) result(id, {}); return; }
  if (msg.method === 'initialize') {
    if (!notifyMode) result(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-hub', version: '1.0.0' },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    if (!notifyMode) result(id, { tools });
    return;
  }
  if (msg.method === 'tools/call') {
    if (notifyMode) return;
    const name = msg.params?.name;
    const fn = handlers[name];
    if (!fn) { fail(id, -32602, `未知工具：${name}`); return; }
    Promise.resolve()
      .then(() => fn(msg.params?.arguments || {}))
      .then((r) => result(id, { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] }))
      .catch((e) => {
        result(id, { content: [{ type: 'text', text: safeErr(e) }], isError: true });
      });
    return;
  }
  if (!notifyMode) fail(id, -32601, `不支持的方法：${msg.method}`);
});
process.on('SIGINT', () => process.exit(0));
log('agent-hub MCP ready');
