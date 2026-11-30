// selftest.mjs — 状态机完整流程测试（异步版）。
// 用假 store + 假 dispatchAsync + 假 poller，不调模型，验证每一步状态转换。
// 跑法：node selftest.mjs

import { createMachine, canTransition, TRANSITIONS, memoryStore } from "./machine.mjs";
import { internals as pollerInternals } from "./poller.mjs";

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === "string" ? extra : JSON.stringify(extra)}` : ""}`);
  }
};

/** 造一个假 A2A：dispatchAsync 立刻返回 taskId，由测试手动调 poller 回调模拟完成。 */
function fakeA2A({ reply = "结果", failSend = false } = {}) {
  let n = 0;
  const tracked = [];
  return {
    dispatchAsync: async (agentId) => {
      if (failSend) throw Object.assign(new Error("派发前配置检查失败"), { definite: true });
      n += 1;
      return { taskId: `a2a-${n}`, state: "TASK_STATE_WORKING", doneNow: false, text: "", contextId: null };
    },
    /** 同步版：给升级决策者用 */
    dispatchSync: async (agentId) => reply,
    track: (t) => tracked.push(t),
    tracked,
  };
}

console.log("=== 第一部分：状态转换表 ===");
check("created → running", canTransition("created", "running"));
check("running → reported", canTransition("running", "reported"));
check("reported → done", canTransition("reported", "done"));
check("reported → rejected", canTransition("reported", "rejected"));
check("reported → escalated", canTransition("reported", "escalated"));
check("rejected → running", canTransition("rejected", "running"));
check("escalated → running", canTransition("escalated", "running"));
check("failed → running", canTransition("failed", "running"));
check("done 是终态", TRANSITIONS.done.length === 0);
check("cancelled 是终态", TRANSITIONS.cancelled.length === 0);
check("done 不能回 running", !canTransition("done", "running"));
check("created 不能直接 done", !canTransition("created", "done"));
check("running 不能直接 rejected", !canTransition("running", "rejected"));

console.log("\n=== 第二部分：异步派活（发出去就返回）===");
{
  const store = memoryStore();
  const a2a = fakeA2A();
  const m = createMachine({
    store,
    escalationAgent: "strategist",
    dispatch: a2a.dispatchSync,
    dispatchAsync: a2a.dispatchAsync,
    track: a2a.track,
    maxRejects: 2,
  });

  const t = await m.create({ goal: "写个脚本", assignee: "builder", criteria: "能跑", owner: "main" });
  check("建单后 state=created", t.state === "created");

  const d = await m.dispatch(t.id);
  check("派活立刻返回 accepted", d.accepted === true, d);
  check("拿到 a2aTaskId", Boolean(d.taskId), d.taskId);
  check("没有当场结果（异步）", !d.text, d.text);
  check("状态变 running", d.row.state === "running", d.row.state);
  check("任务行存了 a2aTaskId", d.row.a2aTaskId === d.taskId, d.row.a2aTaskId);
  check("poller 开始跟踪", a2a.tracked.length === 1, a2a.tracked.length);
  check("poller 记录 taskRowId", a2a.tracked[0].taskRowId === t.id);
}

console.log("\n=== 第三部分：poller 收口 → reported ===");
{
  const store = memoryStore();
  const a2a = fakeA2A();
  const m = createMachine({
    store,
    escalationAgent: "strategist",
    dispatch: a2a.dispatchSync,
    dispatchAsync: a2a.dispatchAsync,
    track: a2a.track,
    maxRejects: 2,
  });

  const t = await m.create({ goal: "g", assignee: "lens", criteria: "c", owner: "main" });
  const d = await m.dispatch(t.id);

  // 模拟 poller 拿到结果
  const r = await m.completeReport(t.id, "专家干完了", d.taskId);
  check("收口后 state=reported", r.row.state === "reported", r.row.state);
  check("结果被记录", r.row.lastResult === "专家干完了");
  check("results 数组有记录", r.row.results.length === 1);
  check("记了 lastA2aTaskId", r.row.lastA2aTaskId === d.taskId);

  // 重复收口应该被忽略（不覆盖已验收的）
  const done = await m.accept(t.id);
  check("验收后 state=done", done.state === "done");
  const again = await m.completeReport(t.id, "又来一条", d.taskId);
  check("已完成的任务不接受重复交活", again.skipped === true, again.reason);
}

console.log("\n=== 第四部分：派不出去 → failed ===");
{
  const store = memoryStore();
  const a2a = fakeA2A({ failSend: true });
  const m = createMachine({
    store,
    escalationAgent: "strategist",
    dispatch: a2a.dispatchSync,
    dispatchAsync: a2a.dispatchAsync,
    maxRejects: 2,
  });
  const t = await m.create({ goal: "g", assignee: "builder", criteria: "c", owner: "main" });
  const d = await m.dispatch(t.id);
  check("派不出去 state=failed", d.row.state === "failed", d.row.state);
  check("错误被记录", Boolean(d.row.lastError), d.row.lastError);
  check("failed 可以重派", canTransition(d.row.state, "running"));
}

console.log("\n=== 第五部分：异步任务失败 ===");
{
  const store = memoryStore();
  const a2a = fakeA2A();
  const m = createMachine({
    store,
    escalationAgent: "strategist",
    dispatch: a2a.dispatchSync,
    dispatchAsync: a2a.dispatchAsync,
    track: a2a.track,
    maxRejects: 2,
  });
  const t = await m.create({ goal: "g", assignee: "builder", criteria: "c", owner: "main" });
  const d = await m.dispatch(t.id);
  const row = await m.failDispatch(t.id, "A2A 远端明确返回 TASK_STATE_FAILED", d.taskId);
  check("poller 判失败 → failed", row.state === "failed", row.state);
  check("失败原因记录", row.lastError.includes("TASK_STATE_FAILED"), row.lastError);

  // 已完成的任务不会被 failDispatch 覆盖
  const t2 = await m.create({ goal: "g2", assignee: "builder", criteria: "c", owner: "main" });
  const d2 = await m.dispatch(t2.id);
  await m.completeReport(t2.id, "好了", d2.taskId);
  await m.accept(t2.id);
  const r2 = await m.failDispatch(t2.id, "迟到的失败");
  check("已完成的不会被迟到的失败覆盖", r2.state === "done", r2.state);
}

console.log("\n=== 第六部分：打回 → 自动重派（异步）→ 升级 ===");
{
  const store = memoryStore();
  const a2a = fakeA2A({ reply: JSON.stringify({ action: "need_user_decide", reason: "需要用户确定标准" }) });
  const m = createMachine({
    store,
    escalationAgent: "strategist",
    dispatch: a2a.dispatchSync,
    dispatchAsync: a2a.dispatchAsync,
    track: a2a.track,
    maxRejects: 2,
  });

  const t = await m.create({ goal: "g", assignee: "builder", criteria: "c", owner: "main" });
  const d1 = await m.dispatch(t.id);
  await m.completeReport(t.id, "第一版", d1.taskId);

  // 第一次打回 → 异步重派
  const r1 = await m.reject(t.id, "缺错误处理");
  check("第1次打回不升级", r1.escalated === false);
  check("第1次打回后 attempts=1", r1.row.attempts === 1);
  check("第1次打回后 state=running（异步重派中）", r1.row.state === "running", r1.row.state);
  check("重派也走了异步", r1.accepted === true, r1);

  // poller 收口第二版
  await m.completeReport(t.id, "第二版", r1.taskId);

  // 第二次打回 → 升级
  const r2 = await m.reject(t.id, "还是不对");
  check("第2次打回触发升级", r2.escalated === true, r2.escalated);
  check("决策者需用户决策 → need_user_decide", r2.row.state === "need_user_decide", r2.row.state);
  check("history 保留 escalated 中间态", r2.row.history.some(h => h.action === "escalate" && h.toState === "escalated"));
  check("决策者意见已存", Boolean(r2.row.escalationAdvice), r2.row.escalationAdvice);
  check("两次原因都记下", r2.row.reasons.length === 2);
}

console.log("\n=== 第七部分：撤销 ===");
{
  const store = memoryStore();
  const a2a = fakeA2A();
  let untracked = null;
  const m = createMachine({
    store,
    escalationAgent: "strategist",
    dispatch: a2a.dispatchSync,
    dispatchAsync: a2a.dispatchAsync,
    track: a2a.track,
    untrack: (tid) => {
      untracked = tid;
    },
    maxRejects: 2,
  });

  const t = await m.create({ goal: "g", assignee: "builder", criteria: "c", owner: "main" });
  const d = await m.dispatch(t.id);
  const c = await m.cancel(t.id, "不要了");
  check("撤销后 state=cancelled", c.state === "cancelled", c.state);
  check("撤销停掉了轮询", untracked === d.taskId, untracked);
  check("撤销后不收交活", (await m.completeReport(t.id, "迟到结果", d.taskId)).skipped === true);

  let threw = false;
  try {
    await m.dispatch(t.id);
  } catch {
    threw = true;
  }
  check("已撤销的不能再派活", threw);
}

console.log("\n=== 第八部分：轮询间隔退避 ===");
{
  const { intervalFor } = pollerInternals;
  check("刚派出 10 秒一查", intervalFor(0) === 10_000, intervalFor(0));
  check("1 分钟内 10 秒一查", intervalFor(60_000) === 10_000);
  check("2 分钟后 30 秒一查", intervalFor(3 * 60_000) === 30_000, intervalFor(3 * 60_000));
  check("10 分钟后 2 分钟一查", intervalFor(20 * 60_000) === 120_000, intervalFor(20 * 60_000));
  check("半小时仍 2 分钟一查", intervalFor(30 * 60_000) === 120_000);
}

console.log("\n=== 第九部分：审计 ===");
{
  const store = memoryStore();
  const a2a = fakeA2A();
  const seen = [];
  const m = createMachine({
    store,
    escalationAgent: "strategist",
    dispatch: a2a.dispatchSync,
    dispatchAsync: a2a.dispatchAsync,
    track: a2a.track,
    audit: (e) => seen.push(e),
    maxRejects: 2,
  });
  const t = await m.create({ goal: "g", assignee: "lens", criteria: "c", owner: "main" });
  const d = await m.dispatch(t.id);
  await m.completeReport(t.id, "结果", d.taskId);
  await m.accept(t.id);

  const actions = t.history?.map((h) => h.action) ?? [];
  const cur = (await m.load(t.id)).history.map((h) => h.action);
  check("记了 create", cur.includes("create"), cur.join(","));
  check("记了异步派出", cur.includes("dispatched_async"), cur.join(","));
  check("记了 report", cur.includes("report"), cur.join(","));
  check("记了 accept", cur.includes("accept"), cur.join(","));
  check("audit 回调收到全部", seen.length === cur.length, `${seen.length} vs ${cur.length}`);
  check("每条审计字段完整", cur.length > 0 && (await m.load(t.id)).history.every((h) => h.at && h.action && h.toState));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
