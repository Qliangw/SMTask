import assert from 'node:assert/strict';
import { createPoller } from '../src/poller.mjs';

// 控制定时器，确定性验证完成回调失败重试和取消竞态。
const oldSet = globalThis.setTimeout, oldClear = globalThis.clearTimeout;
let queue = [];
globalThis.setTimeout = (fn) => { const t = { fn, unref() {} }; queue.push(t); return t; };
globalThis.clearTimeout = (t) => { queue = queue.filter(x => x !== t); };
const runTimer = async () => { const t = queue.shift(); assert.ok(t); await t.fn(); };
try {
  let calls = 0;
  const p = createPoller({ a2a: { pollTask: async () => ({ state: 'TASK_STATE_COMPLETED', text: 'ok' }) }, onComplete: async () => { if (++calls === 1) throw Error('store unavailable'); }, onFail: async () => {} });
  p.track({ taskId: 'a', taskRowId: 't', agentId: 'lens' });
  await runTimer();
  assert.equal(p.size(), 1, '回调失败时必须保留跟踪');
  await runTimer();
  assert.equal(calls, 2);
  assert.equal(p.size(), 0, '回调成功后停止跟踪');
  p.stop();

  let release;
  const pending = new Promise(r => { release = r; });
  let notified = 0;
  const q = createPoller({ a2a: { pollTask: () => pending }, onComplete: async () => { notified++; }, onFail: async () => {} });
  q.track({ taskId: 'b', taskRowId: 't', agentId: 'lens' });
  const tick = queue.shift().fn();
  q.untrack('b');
  release({ state: 'TASK_STATE_COMPLETED', text: 'late' });
  await tick;
  assert.equal(notified, 0, '取消后迟到结果不能触发回调');
  q.stop();
  console.log('轮询器回归测试通过');
} finally { globalThis.setTimeout = oldSet; globalThis.clearTimeout = oldClear; }
