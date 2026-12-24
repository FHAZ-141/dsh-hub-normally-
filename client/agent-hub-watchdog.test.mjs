import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createNoopWindow, createCheckpointBuffer, resolveStepLimit,
  stableArgsHash, STEP_LIMIT_DEFAULT, MAX_STEPS_CAP, extractToolResultText,
} from './agent-hub-watchdog.mjs';
import { readFileSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// ============================================================
// 场景 1：edit -> npm test -> edit -> npm test 循环不被误杀
// 这是最常见的开发循环。旧实现按「累计 60 步」一刀切，正常循环会被杀；
// 新实现按「有没有写操作」判断，写操作出现即清空只读重复史。
// ============================================================
test('场景1: edit -> test -> edit -> test 循环不被 ABORT_LOOP_NOOP 误杀', () => {
  const w = createNoopWindow();
  const hits = [];
  for (let round = 0; round < 5; round++) {
    // 每次都改同一个文件的同一处 -> 参数完全一样，是同一 (tool,args)
    const editHit = w.note({
      tool: 'edit', argsHash: stableArgsHash({ path: 'a.mjs', old: 'x', new: 'y' }),
      resultHash: 'r-edit', isWrite: true,
    });
    if (editHit) hits.push(editHit);
    // 跑同一套测试 -> 参数也一样
    const testHit = w.note({
      tool: 'bash', argsHash: stableArgsHash({ command: 'npm test' }),
      resultHash: `r-test-${round}`, isWrite: false,
    });
    if (testHit) hits.push(testHit);
  }
  assert.deepEqual(hits, [], '正常开发循环不应触发任何熔断');
});

test('场景1b: 连续只读调用之间只要有写操作，就永远不熔断', () => {
  const w = createNoopWindow();
  const sameRead = { tool: 'grep', argsHash: 'A', resultHash: 'R', isWrite: false };
  // 只读 2 次（未达阈值 3）
  assert.equal(w.note(sameRead), null);
  assert.equal(w.note(sameRead), null);
  // 插入一次写
  assert.equal(w.note({ tool: 'write', argsHash: 'W', resultHash: 'WR', isWrite: true }), null);
  // 再只读 2 次：写操作已把之前的计数清掉，所以这里仍不到 3
  assert.equal(w.note(sameRead), null);
  assert.equal(w.note(sameRead), null);
});

// ============================================================
// 场景 2：无写操作插入的连续 3 次同参数只读调用被精准拦截
// ============================================================
test('场景2: 无写插入的 3 次同参数只读调用触发 ABORT_LOOP_NOOP（条件 a）', () => {
  const w = createNoopWindow();
  const same = { tool: 'grep', argsHash: 'SAMEARGS', resultHash: '', isWrite: false };
  assert.equal(w.note({ ...same, resultHash: 'r1' }), null, '第 1 次不熔断');
  assert.equal(w.note({ ...same, resultHash: 'r2' }), null, '第 2 次不熔断');
  const hit = w.note({ ...same, resultHash: 'r3' });
  assert.ok(hit, '第 3 次必须熔断');
  assert.match(hit, /ABORT_LOOP_NOOP/);
  assert.match(hit, /重复 3 次/);
});

test('场景2b: 参数与输出完全一致的重复触发条件 b', () => {
  const w = createNoopWindow();
  const same = { tool: 'read', argsHash: 'A', resultHash: 'SAME_RESULT', isWrite: false };
  assert.equal(w.note(same), null);
  assert.equal(w.note(same), null);
  const hit = w.note(same);
  assert.ok(hit);
  assert.match(hit, /参数\+输出完全重复/);
});

test('场景2c: 参数不同即视为不同调用，不熔断', () => {
  const w = createNoopWindow();
  assert.equal(w.note({ tool: 'read', argsHash: 'A1', resultHash: '', isWrite: false }), null);
  assert.equal(w.note({ tool: 'read', argsHash: 'A2', resultHash: '', isWrite: false }), null);
  assert.equal(w.note({ tool: 'read', argsHash: 'A3', resultHash: '', isWrite: false }), null);
});

test('场景2d: 滑窗越界后旧记录不再计入（窗口只保留最近 10 条）', () => {
  const w = createNoopWindow();
  const same = { tool: 'grep', argsHash: 'X', resultHash: '', isWrite: false };
  // 两次同参数，然后塞 8 条不同的把它挤出窗口
  assert.equal(w.note(same), null);
  assert.equal(w.note(same), null);
  for (let i = 0; i < 8; i++) {
    assert.equal(w.note({ tool: 'grep', argsHash: `other-${i}`, resultHash: '', isWrite: false }), null);
  }
  assert.equal(w.size(), 10);
  // 前两条已被挤出，再来一条同参数只是窗口内第 1 条
  assert.equal(w.note(same), null, '被挤出窗口的旧记录不应参与计数');
});

test('场景2e: 键序不同的等价参数得到同一哈希（否则条件 a 会漏判）', () => {
  const a = stableArgsHash('{"path":"p","line":3}');
  const b = stableArgsHash('{"line":3,"path":"p"}');
  assert.equal(a, b);
});

// ============================================================
// 场景 3：超步/中止时存在内存检查点，正确落盘并置 partial_completed
// ============================================================
test('场景3: 检查点缓冲能捕获 [CHECKPOINT] 并从该处截取到末尾', () => {
  const cb = createCheckpointBuffer();
  const text = [
    '先做了一堆分析……',
    '## [CHECKPOINT] 阶段一：已完成 A 模块',
    '结论：A 已确认无问题。',
    '待复核：B 模块。',
  ].join('\n');
  assert.equal(cb.capture(text), true);
  assert.equal(cb.count(), 1);
  const best = cb.best();
  assert.ok(best.startsWith('## [CHECKPOINT] 阶段一'), '检查点必须从标记处开始');
  assert.ok(best.includes('待复核：B 模块'), '必须包含标记之后的全部内容');
  assert.equal(cb.hasSalvageable(), true);
});

test('场景3b: 无 CHECKPOINT 但助手文本足够长时，仍能 salvage', () => {
  const cb = createCheckpointBuffer();
  cb.capture('x'.repeat(250));
  assert.equal(cb.count(), 0);
  assert.equal(cb.hasSalvageable(), true);
});

test('场景3c: 启动即崩（无任何实质产出）不得被判定为可 salvage', () => {
  const cb = createCheckpointBuffer();
  cb.capture('');
  cb.capture('ok');
  assert.equal(cb.hasSalvageable(), false, '启动即崩应保持真故障状态，不能伪装 partial_completed');
});

test('场景3d: 落盘内容包含 partial_completed 标记与检查点路径', () => {
  // 复刻 worker 的 flush 逻辑，验证落盘格式（不触碰真实任务目录）
  const dir = mkdtempSync(path.join(tmpdir(), 'ah-ck-'));
  const taskId = 'pc-dsh-test01';
  const cb = createCheckpointBuffer();
  cb.capture('## [CHECKPOINT] 阶段一\n已完成 A。');
  const body = cb.best();
  const head = [
    `<!-- agent-hub checkpoint: task=${taskId} status=partial_completed captured=x -->`,
    `# 检查点：${taskId}`,
    `- 捕获检查点次数：${cb.count()}`,
    '',
    '## 阶段产出（检查点原文）',
    '',
    body,
  ].join('\n');
  const p = path.join(dir, `${taskId}.md`);
  writeFileSync(p, head, 'utf8');
  assert.equal(existsSync(p), true);
  const back = readFileSync(p, 'utf8');
  assert.match(back, /status=partial_completed/);
  assert.ok(back.includes(taskId));
  assert.ok(back.includes('## [CHECKPOINT] 阶段一'));
});

// ============================================================
// 额外：步数防爆底线（分档 + readonly 抬升 + max_steps 封顶）
// ============================================================
test('步数默认值：simple=80 / standard=180 / complex=250', () => {
  assert.equal(resolveStepLimit({ preset: 'simple' }), 80);
  assert.equal(resolveStepLimit({ preset: 'standard' }), 180);
  assert.equal(resolveStepLimit({ preset: 'complex' }), 250);
  assert.equal(resolveStepLimit({ preset: 'unknown' }), 180, '未知档位回落 standard');
});

test('readonly 模式步数不低于 180（含 simple 档）', () => {
  assert.equal(resolveStepLimit({ preset: 'simple', mode: 'readonly' }), STEP_LIMIT_DEFAULT.readonly);
  assert.equal(resolveStepLimit({ preset: 'complex', mode: 'readonly' }), 250, 'complex 高于底线时取 complex');
});

test('max_steps 覆盖分档默认并被安全封顶 300', () => {
  assert.equal(resolveStepLimit({ preset: 'simple', max_steps: 50 }), 50);
  assert.equal(resolveStepLimit({ preset: 'simple', max_steps: 999 }), MAX_STEPS_CAP);
  assert.equal(resolveStepLimit({ preset: 'simple', mode: 'readonly', max_steps: 999 }), MAX_STEPS_CAP);
  assert.equal(resolveStepLimit({ preset: 'simple', max_steps: 0 }), 80, '非法 max_steps 回落默认');
  assert.equal(resolveStepLimit({ preset: 'simple', max_steps: 'abc' }), 80);
});

// ============================================================
// 额外：真实 SDK 事件结构解析（用实测样本，防止字段名漂移）
// ============================================================
test('tool/result 真实事件结构能正确取出文本', () => {
  const ev = {
    type: 'tool/result',
    data: {
      turn: 1, step: 1,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'c1' },
        toolCallId: 'c1',
        content: [{ type: 'text', text: 'hello world' }],
        isError: false,
      },
    },
  };
  assert.equal(extractToolResultText(ev), 'hello world');
});

test('tool/result 报错事件也能取到可哈希的信号', () => {
  const ev = { data: { message: { content: [], isError: true }, isError: true } };
  assert.ok(extractToolResultText(ev).length > 0);
});

test('tool/call 的 arguments 是 JSON 字符串，必须能稳定哈希', () => {
  const raw = '{"image":"C:\\\\a.png","prompt":"描述"}';
  const h1 = stableArgsHash(raw);
  const h2 = stableArgsHash(JSON.parse(raw));
  assert.equal(h1, h2, '字符串与对象两种形态必须得到同一哈希');
});
