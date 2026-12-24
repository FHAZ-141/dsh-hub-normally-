import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeCwdForTarget, extractTurnEndError, formatNoResultError,
} from './agent-hub-watchdog.mjs';

// ---------- normalizeCwdForTarget：PC <-> IBX 双向映射 ----------
test('cwd 映射：PC 路径下发 ibx 时转成 /data/home/workspace（保留子路径）', () => {
  assert.equal(normalizeCwdForTarget('E:\\Deepseek Workspace', 'ibx_dsh'), '/data/home/workspace');
  assert.equal(normalizeCwdForTarget('E:\\Deepseek Workspace\\sub\\dir', 'ibx_dsh'), '/data/home/workspace/sub/dir');
  assert.equal(normalizeCwdForTarget('e:/deepseek workspace/scratch', 'ibx_dsh'), '/data/home/workspace/scratch');
});

test('cwd 映射：ibx 上收到其他 Windows 盘符或反斜杠路径一律回退默认值', () => {
  assert.equal(normalizeCwdForTarget('C:\\Users\\x', 'ibx_dsh'), '/data/home/workspace');
  assert.equal(normalizeCwdForTarget('foo\\bar', 'ibx_dsh'), '/data/home/workspace');
  assert.equal(normalizeCwdForTarget('D:\\', 'ibx_dsh'), '/data/home/workspace');
  assert.equal(normalizeCwdForTarget('', 'ibx_dsh'), '/data/home/workspace');
});

test('cwd 映射：ibx 的合法 POSIX 路径保持不变', () => {
  assert.equal(normalizeCwdForTarget('/data/home/workspace', 'ibx_dsh'), '/data/home/workspace');
  assert.equal(normalizeCwdForTarget('/data/home/workspace/proj', 'ibx_dsh'), '/data/home/workspace/proj');
  assert.equal(normalizeCwdForTarget('/tmp/x', 'ibx_dsh'), '/tmp/x');
});

test('cwd 映射：/data/home/workspace 下发 pc 时转成 Windows 路径（保留子路径）', () => {
  assert.equal(normalizeCwdForTarget('/data/home/workspace', 'pc_dsh'), 'E:\\Deepseek Workspace');
  assert.equal(normalizeCwdForTarget('/data/home/workspace/sub/dir', 'pc_dsh'), 'E:\\Deepseek Workspace\\sub\\dir');
  assert.equal(normalizeCwdForTarget('/data/home/workspace/sub\\dir', 'pc_dsh'), 'E:\\Deepseek Workspace\\sub\\dir');
});

test('cwd 映射：pc 上收到其他 POSIX 路径一律回退 E:\\Deepseek Workspace', () => {
  assert.equal(normalizeCwdForTarget('/tmp/x', 'pc_dsh'), 'E:\\Deepseek Workspace');
  assert.equal(normalizeCwdForTarget('/home/u', 'pc_dsh'), 'E:\\Deepseek Workspace');
  assert.equal(normalizeCwdForTarget('', 'pc_dsh'), 'E:\\Deepseek Workspace');
});

test('cwd 映射：pc 的合法 Windows 路径保持不变，未知 target 原样返回', () => {
  assert.equal(normalizeCwdForTarget('E:\\Deepseek Workspace', 'pc_dsh'), 'E:\\Deepseek Workspace');
  assert.equal(normalizeCwdForTarget('E:\\Deepseek Workspace\\a', 'pc_dsh'), 'E:\\Deepseek Workspace\\a');
  assert.equal(normalizeCwdForTarget('E:\\Deepseek Workspace\\a', 'auto'), 'E:\\Deepseek Workspace\\a');
  assert.equal(normalizeCwdForTarget('whatever', ''), 'whatever');
});

// ---------- turn/end 错误透传 ----------
test('turn/end：reason.kind=error 且错误对象在 reason.error 时能提取 message+code', () => {
  const te = extractTurnEndError({
    type: 'turn/end',
    data: { reason: { kind: 'error', error: {
      message: 'working-directory: directory does not exist: "/data/home/E:\\\\Deepseek Workspace"',
      code: 'UNKNOWN',
    } } },
  });
  assert.match(te, /working-directory: directory does not exist/);
  assert.match(te, new RegExp('code=UNKNOWN'));
});

test('turn/end：错误对象在 reason.failure 或为字符串时同样可提取', () => {
  assert.equal(extractTurnEndError({ data: { reason: { kind: 'error', failure: { message: 'boom', code: 'INVALID_REQUEST' } } } }),
    'boom (code=INVALID_REQUEST)');
  assert.equal(extractTurnEndError({ data: { reason: { kind: 'error', error: 'plain err' } } }), 'plain err');
});

test('turn/end：正常结束（completed）或非 turn 事件返回空串，不误报', () => {
  assert.equal(extractTurnEndError({ type: 'turn/end', data: { reason: { kind: 'completed' } } }), '');
  assert.equal(extractTurnEndError({ type: 'turn/end', data: { reason: { kind: 'canceled' } } }), '');
  assert.equal(extractTurnEndError({ type: 'turn/end', data: {} }), '');
  assert.equal(extractTurnEndError(null), '');
});

test('无 result_text 时 error_text：优先 turnError，其次 stderr 末尾 400 字，最后回退原句', () => {
  assert.equal(formatNoResultError('wd missing (code=X)', 'some stderr'),
    'SDK 已结束但未产生结果：wd missing (code=X)');
  assert.equal(formatNoResultError('', 'x'.repeat(1000)),
    'SDK 已结束但未产生结果：' + 'x'.repeat(400));
  assert.equal(formatNoResultError('', ''), 'SDK 已结束但未产生结果');
  assert.equal(formatNoResultError('', '   '), 'SDK 已结束但未产生结果');
});
