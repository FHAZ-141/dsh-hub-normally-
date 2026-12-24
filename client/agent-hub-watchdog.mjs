/**
 * agent-hub-watchdog.mjs — v3.3 编排链路看门狗与检查点的纯逻辑（零 I/O，可单测）
 *
 * 拆出来的原因：这些判定是「语义兜圈」与「检查点留痕」的核心，必须能被
 * node --test 直接覆盖，而不是只能靠跑真实任务去碰运气。
 * 本模块刻意不做任何文件读写与网络请求，落盘与上报留在 worker 里做。
 */
import { createHash } from 'node:crypto';

// 滑窗大小与重复阈值：窗口越大越宽松，阈值越大越不容易熔断。
export const NOOP_WINDOW = 10;
export const NOOP_REPEAT = 3;
// 防爆步数上限的安全封顶（agent_submit 的 max_steps 不能越过它）。
export const MAX_STEPS_CAP = 300;
export const STEP_LIMIT_DEFAULT = { readonly: 180, simple: 80, standard: 180, complex: 250 };

export function sha16(s) {
  try { return createHash('sha1').update(String(s), 'utf8').digest('hex').slice(0, 16); }
  catch { return ''; }
}

// 键排序后再序列化：同一语义不同书写顺序（如 {a,b} 与 {b,a}）必须得到同一哈希，
// 否则参数稳定但键序不同的两次调用会被当成「不同调用」，兜圈就检测不出来。
export function stableArgsHash(rawArgs) {
  try {
    let obj = rawArgs;
    if (typeof rawArgs === 'string') {
      const t = rawArgs.trim();
      if (!t) return sha16('');
      try { obj = JSON.parse(t); } catch { return sha16(t); }
    }
    if (obj === null || typeof obj !== 'object') return sha16(String(obj));
    const norm = (v) => {
      if (Array.isArray(v)) return v.map(norm);
      if (v && typeof v === 'object') {
        const o = {};
        for (const k of Object.keys(v).sort()) o[k] = norm(v[k]);
        return o;
      }
      return v;
    };
    return sha16(JSON.stringify(norm(obj)));
  } catch { return sha16(String(rawArgs || '')); }
}

// 从 tool/result 事件里取文本；SDK 实测结构见下方注释。
export function extractToolResultText(ev) {
  const d = ev && ev.data;
  const content = d && d.message && d.message.content;
  if (Array.isArray(content)) {
    let out = '';
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (typeof b.text === 'string') out += b.text;
      else if (typeof b.content === 'string') out += b.content;
    }
    if (out) return out;
  }
  if (typeof d?.output === 'string') return d.output;
  if (typeof d?.content === 'string') return d.content;
  if (d?.isError) return `ERROR:${String(d?.error || d?.message || 'tool_error')}`;
  return '';
}

/**
 * 兜圈滑窗。
 * 判定（二选一命中即熔断）：
 *   a) 无写操作插入时，同一 (tool, argsHash) 在窗内出现 >= repeat 次；
 *   b) 同一 (tool, argsHash, resultHash) 在窗内出现 >= repeat 次（参数与输出完全一致）。
 * 只要出现写/编辑类工具，就把只读重复历史清掉——这样
 * `edit -> npm test -> edit -> npm test` 永远不会累计成兜圈。
 */
export function createNoopWindow({ windowSize = NOOP_WINDOW, repeat = NOOP_REPEAT } = {}) {
  const buf = [];
  return {
    note(entry) {
      const e = {
        tool: String(entry.tool || '(unnamed)'),
        argsHash: String(entry.argsHash || ''),
        resultHash: String(entry.resultHash || ''),
        isWrite: !!entry.isWrite,
      };
      buf.push(e);
      while (buf.length > windowSize) buf.shift();
      if (e.isWrite) {
        const keep = buf.filter((x) => x.isWrite);
        buf.length = 0;
        buf.push(...keep);
        return null;
      }
      // 先判更具体的条件 b：(tool, args, result) 三者全同 —— 这是「完全没进展」的最强证据。
      // 顺序不能反：b 是 a 的严格子集，先判 a 会让 b 永远不可达，报错原因也就失真了。
      if (e.resultHash) {
        const sameAll = buf.filter((x) => !x.isWrite && x.tool === e.tool
          && x.argsHash === e.argsHash && x.resultHash === e.resultHash).length;
        if (sameAll >= repeat) {
          return `ABORT_LOOP_NOOP: 同一工具+参数+输出完全重复 ${sameAll} 次（tool=${e.tool}）`;
        }
      }
      const sameArgs = buf.filter((x) => !x.isWrite && x.tool === e.tool && x.argsHash === e.argsHash).length;
      if (sameArgs >= repeat) {
        return `ABORT_LOOP_NOOP: 同一工具+参数重复 ${sameArgs} 次且期间无任何写操作（tool=${e.tool}）`;
      }
      return null;
    },
    size() { return buf.length; },
    snapshot() { return buf.map((x) => ({ ...x })); },
  };
}

/**
 * 步数上限（防爆底线，不是主熔断）。
 * 优先级：显式 max_steps（封顶 MAX_STEPS_CAP）> 按 mode/preset 分档默认。
 * readonly 模式永远不低于 STEP_LIMIT_DEFAULT.readonly，避免只读盘点被过小的档位误杀。
 */
export function resolveStepLimit(state = {}, defaults = STEP_LIMIT_DEFAULT) {
  const explicit = Number(state.max_steps);
  if (Number.isFinite(explicit) && explicit > 0) {
    return Math.max(1, Math.min(MAX_STEPS_CAP, Math.floor(explicit)));
  }
  const mode = String(state.mode || '');
  const preset = String(state.preset || '');
  const base = defaults[preset] || defaults.standard;
  if (mode === 'readonly') return Math.max(defaults.readonly, base);
  return base;
}

/**
 * 检查点缓冲：只累积，不落盘。
 * 运行期写同步树会引发 dshfiles bisync 抖动，所以检查点先留在内存，
 * 只在止损/中止/收尾时一次性 flush。
 */
export const CHECKPOINT_MARK = /^##\s*\[CHECKPOINT\]/m;

export function createCheckpointBuffer({ mark = CHECKPOINT_MARK, minBody = 40, minFallback = 200 } = {}) {
  let latest = '';
  let count = 0;
  let lastAssistant = '';
  const allTexts = [];
  return {
    capture(text) {
      const s = String(text || '');
      if (!s.trim()) return false;
      lastAssistant = s;
      allTexts.push(s);
      if (allTexts.length > 50) allTexts.shift();
      const m = s.match(mark);
      if (m) {
        latest = s.slice(m.index).trim();
        count += 1;
        return true;
      }
      return false;
    },
    hasSalvageable() {
      if (latest && latest.length >= minBody) return true;
      const t = String(lastAssistant || '').trim();
      if (t.length >= minFallback) return true;
      return allTexts.some((v) => String(v || '').trim().length >= minFallback);
    },
    best() {
      if (latest) return latest;
      const t = String(lastAssistant || '').trim();
      if (t) return t;
      for (let i = allTexts.length - 1; i >= 0; i--) {
        const v = String(allTexts[i] || '').trim();
        if (v) return v;
      }
      return '';
    },
    count() { return count; },
  };
}

// ==================== v3.4 跨平台 cwd 归一 ====================
// 背景：Resume/看板重试把父任务的 cwd 原样继承给另一节点，导致 Windows 路径
// `E:\Deepseek Workspace` 被下发到 Linux，后者按相对路径解析成
// `/data/home/E:\Deepseek Workspace` 并抛 WORKING_DIRECTORY_UNAVAILABLE。
// 规则（三端 mcp/worker/tasks-hub.py 保持同一语义）：
//   target=ibx_dsh：E:\Deepseek Workspace（不区分大小写，含子目录，斜杠转 /）
//                    -> /data/home/workspace（保留子路径）；其他 Windows 盘符或
//                    含 \ / 非 / 开头的路径统一回退 /data/home/workspace。
//   target=pc_dsh ：/data/home/workspace（含子目录，斜杠转 \）
//                    -> E:\Deepseek Workspace（保留子路径）；其他 / 开头 POSIX
//                    路径统一回退 E:\Deepseek Workspace。
export function normalizeCwdForTarget(cwd, target) {
  const raw = String(cwd == null ? '' : cwd).trim();
  const t = String(target || '').trim().toLowerCase();
  if (t === 'ibx_dsh') {
    const def = '/data/home/workspace';
    if (!raw) return def;
    const s = raw.replace(/\\/g, '/');
    const low = s.toLowerCase();
    const prefix = 'e:/deepseek workspace';
    if (low === prefix || low.startsWith(prefix + '/')) {
      const rest = s.slice(prefix.length).replace(/^\/+/, '').replace(/\/+$/, '');
      return rest ? `${def}/${rest}` : def;
    }
    if (/^[a-zA-Z]:\//.test(s) || !s.startsWith('/')) return def;
    return raw;
  }
  if (t === 'pc_dsh') {
    const def = 'E:\\Deepseek Workspace';
    if (!raw) return def;
    const s = raw.replace(/\\/g, '/');
    const low = s.toLowerCase();
    const prefix = '/data/home/workspace';
    if (low === prefix || low.startsWith(prefix + '/')) {
      const rest = s.slice(prefix.length).replace(/^\/+/, '').replace(/\/+$/, '');
      return rest ? `${def}\\${rest.replace(/\//g, '\\')}` : def;
    }
    if (s.startsWith('/')) return def;
    return raw;
  }
  return raw;
}

// 从 turn/end 事件里提取错误原因（SDK 实测：reason.kind === 'error' 时携带
// reason.error / reason.failure 的 message 与 code）。非错误返回 ''。
export function extractTurnEndError(ev) {
  const reason = ev && ev.data && ev.data.reason;
  if (!reason || String(reason.kind || '') !== 'error') return '';
  const e = reason.error || reason.failure || {};
  let msg = '';
  if (typeof e === 'string') msg = e;
  else if (e && typeof e === 'object') msg = String(e.message || e.error || e.detail || '');
  if (!msg.trim()) msg = 'unknown error';
  const code = (e && typeof e === 'object') ? String(e.code || e.status || '') : '';
  return code ? `${msg} (code=${code})` : msg;
}

// 无 result_text 时的 error_text：优先带 turnError，其次附 stderr 末尾 400 字，
// 两者都没有才回退通用文案，避免底层错误被吞掉。
export function formatNoResultError(turnError, stderrBuf) {
  const te = String(turnError || '').trim();
  if (te) return `SDK 已结束但未产生结果：${te}`;
  const tail = String(stderrBuf || '').trim().slice(-400);
  if (tail) return `SDK 已结束但未产生结果：${tail}`;
  return 'SDK 已结束但未产生结果';
}
