// poller.mjs — 后台轮询 A2A 任务状态。
//
// 异步派活之后，任务在执行者 agent 那边跑（可能半小时甚至更久）。
// 这个轮询器定期 GetTask，完成/失败时回调，由插件写回任务行并通知 owner。
//
// 设计要点：
//   - 轮询间隔随任务年龄退避（前 2 分钟每 10 秒，之后每 30 秒，10 分钟后每 2 分钟）
//   - 跟踪超过 6 小时只标「结果未知」，仍只读轮询，不能宣称执行失败
//   - 内存态可用 restore(rows) 或 machine.recoverRunning() 从持久任务行恢复

const BASE_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 120_000;
const MAX_TRACK_MS = 6 * 60 * 60 * 1000;

/** 根据已跟踪时长算下次轮询间隔。 */
function intervalFor(elapsedMs) {
  if (elapsedMs < 2 * 60_000) return BASE_INTERVAL_MS;
  if (elapsedMs < 10 * 60_000) return 30_000;
  return MAX_INTERVAL_MS;
}

export function createPoller({ a2a, onComplete, onFail, onUncertain = null, logger }) {
  const info = (m) => {
    try {
      logger?.info?.(`[smtask/poller] ${m}`);
    } catch {}
  };
  const warn = (m) => {
    try {
      logger?.warn?.(`[smtask/poller] ${m}`);
    } catch {}
  };

  /** taskId -> { agentId, taskRowId, startedAt, timer, polls, errors } */
  const tracked = new Map();
  let stopped = false;

  const untrack = (taskId) => {
    const t = tracked.get(taskId);
    if (!t) return;
    if (t.timer) clearTimeout(t.timer);
    tracked.delete(taskId);
  };

  const schedule = (taskId) => {
    const t = tracked.get(taskId);
    if (!t || stopped) return;
    const elapsed = Date.now() - t.startedAt;
    const delay = intervalFor(elapsed);
    t.timer = setTimeout(() => tick(taskId), delay);
    // 不阻止进程退出
    if (typeof t.timer?.unref === "function") t.timer.unref();
  };

  const tick = async (taskId) => {
    const t = tracked.get(taskId);
    if (!t || stopped) return;

    const elapsed = Date.now() - t.startedAt;
    if (elapsed > MAX_TRACK_MS && !t.timeoutNotified) {
      warn(`任务 ${taskId} 跟踪超时（${Math.round(elapsed / 60000)} 分钟），结果未知，继续只读轮询`);
      try {
        if (onUncertain) await onUncertain({
          taskId, taskRowId: t.taskRowId, agentId: t.agentId,
          generation: t.generation, messageId: t.messageId,
          reason: `A2A 任务超过 ${Math.round(MAX_TRACK_MS / 3600000)} 小时未确认完成；执行是否仍在继续未知`,
        });
        t.timeoutNotified = true;
      } catch (e) {
        warn(`超时未知状态写入失败，将重试: ${String(e)}`);
        if (!stopped && tracked.get(taskId) === t) schedule(taskId);
        return;
      }
      if (stopped || tracked.get(taskId) !== t) return;
    }

    t.polls += 1;
    let r;
    try {
      r = await a2a.pollTask(t.agentId, taskId);
    } catch (e) {
      r = { state: "POLL_THROW", reason: String(e), transient: true };
    }

    if (!r || typeof r !== "object") r = { state: "POLL_BAD_RESULT", transient: true, reason: "轮询返回空状态" };

    // 轮询期间任务可能已取消或插件已停止，不能再触发回调。
    if (stopped || tracked.get(taskId) !== t) return;

    if (r.failed || r.state === "TASK_STATE_COMPLETED") {
      try {
        if (r.failed) {
          await onFail({ taskId, taskRowId: t.taskRowId, agentId: t.agentId, reason: r.reason, generation: t.generation, messageId: t.messageId });
        } else {
          await onComplete({ taskId, taskRowId: t.taskRowId, agentId: t.agentId, text: r.text, generation: t.generation, messageId: t.messageId });
        }
        // 只有回调成功持久化结果后才能停止跟踪。
        if (tracked.get(taskId) === t) untrack(taskId);
      } catch (e) {
        warn(`任务 ${taskId} 收口失败，将重试: ${String(e)}`);
        if (!stopped && tracked.get(taskId) === t) schedule(taskId);
      }
      return;
    }

    // 瞬时错误：记数，但继续轮询（别因为一次网络抖动判死）
    if (r.transient) {
      t.errors += 1;
      if (t.errors % 10 === 0) warn(`任务 ${taskId} 连续轮询异常 ${t.errors} 次：${r.reason ?? ""}`);
    } else {
      t.errors = 0;
    }

    schedule(taskId);
  };

  const track = ({ taskId, taskRowId, agentId, startedAt, generation, messageId }) => {
    if (!taskId || !taskRowId || !agentId || stopped) return false;
    const existing = tracked.get(taskId);
    if (existing) {
      if (existing.taskRowId !== taskRowId || existing.agentId !== agentId ||
          existing.generation !== generation || existing.messageId !== messageId) {
        throw new Error(`A2A taskId ${taskId} 已由另一任务或轮次跟踪`);
      }
      return true;
    }
    const parsed = typeof startedAt === "number" ? startedAt : Date.parse(startedAt);
    const t = {
      taskRowId, agentId, generation, messageId,
      startedAt: Number.isFinite(parsed) ? Math.min(parsed, Date.now()) : Date.now(),
      polls: 0, errors: 0, timer: null, timeoutNotified: false,
    };
    tracked.set(taskId, t);
    info(`开始跟踪 ${taskId}（任务 ${taskRowId} → ${agentId}）`);
    t.timer = setTimeout(() => tick(taskId), 3000);
    if (typeof t.timer?.unref === "function") t.timer.unref();
    return true;
  };

  return {
    /** 开始跟踪一个已派出的 A2A 任务；startedAt 可传原始派出时间。 */
    track,

    /** 从持久行恢复，不发送 SendMessage；无 taskId 的任务交由上层核对。 */
    restore(rows) {
      const result = { tracked: [], unresolved: [], errors: [] };
      for (const row of rows ?? []) {
        if (row.state !== "running") continue;
        if (!row.a2aTaskId) { result.unresolved.push(row.id); continue; }
        try {
          if (!track({ taskId: row.a2aTaskId, taskRowId: row.id, agentId: row.assignee,
            startedAt: row.dispatchedAt, generation: row.dispatchGeneration, messageId: row.a2aMessageId })) {
            throw new Error("poller 已停止或缺少任务标识");
          }
          result.tracked.push(row.id);
        } catch (e) { result.errors.push({ id: row.id, error: String(e) }); }
      }
      return result;
    },

    /** 停止跟踪（任务被取消等）。 */
    untrack,

    /** 当前跟踪数。 */
    size: () => tracked.size,

    /** 列出正在跟踪的任务。 */
    list: () => [...tracked.entries()].map(([taskId, t]) => ({ taskId, ...t, timer: undefined })),

    /** 停机：清所有定时器。 */
    stop() {
      stopped = true;
      for (const [, t] of tracked) if (t.timer) clearTimeout(t.timer);
      tracked.clear();
    },
  };
}

export const internals = { intervalFor, BASE_INTERVAL_MS, MAX_INTERVAL_MS, MAX_TRACK_MS };
