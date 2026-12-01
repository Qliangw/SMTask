// A2A transport for agents hosted by the same Gateway.

const DEFAULT_TIMEOUT_MS = 600_000;

function errText(e) {
  return String(e && e.message ? e.message : e).slice(0, 400);
}

export class A2aDispatchError extends Error {
  constructor(message, { definite = false, messageId = null } = {}) {
    super(message);
    this.name = "A2aDispatchError";
    this.definite = definite; // 仅明确未发送/未接单时为 true。
    this.uncertain = !definite;
    this.messageId = messageId;
  }
}

export function createA2aDispatch({ api, options = {}, getOptions = () => options, fetchImpl = (...args) => globalThis.fetch(...args) }) {
  const info = (m) => {
    try {
      api?.logger?.info?.(`[smtask/a2a] ${m}`);
    } catch {}
  };
  const warn = (m) => {
    try {
      api?.logger?.warn?.(`[smtask/a2a] ${m}`);
    } catch {}
  };

  /** 从配置读 A2A 端点与 peer token。 */
  const readConfig = () => {
    const cfg = api.runtime.config.current();
    const a2a = cfg?.channels?.a2a;
    if (!a2a || a2a.enabled !== true) {
      throw new Error("A2A 未启用：请在 channels.a2a 里启用");
    }
    const port = cfg?.gateway?.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("gateway.port 必须是有效端口");
    const url = `http://127.0.0.1:${port}/a2a/v1`;
    const peers = a2a.peers ?? {};
    const peerMap = getOptions()?.peerMap ?? {};
    return { url, peers, cfg, peerMap };
  };

  const tokenFor = ({ peers, cfg, peerMap }, agentId) => {
    if (!cfg?.agents?.entries?.[agentId]) throw new Error(`未知 agent: ${agentId}`);
    const peerId = peerMap[agentId] ?? agentId;
    if (typeof peerId !== "string" || !peerId.trim()) throw new Error("A2A peer 映射必须是非空字符串");
    const bindings = (cfg.bindings ?? []).filter((binding) =>
      binding.match?.channel === "a2a" && binding.match?.peer?.kind === "direct" && binding.match.peer.id === peerId);
    if (bindings.length !== 1 || bindings[0].agentId !== agentId) {
      throw new Error(`A2A peer「${peerId}」必须唯一绑定到 agent 「${agentId}」`);
    }
    const t = peers?.[peerId]?.token;
    if (typeof t !== "string" || !t.trim()) throw new Error(`A2A peer「${peerId}」未配置 token`);
    return t;
  };

  let seq = 0;
  const nextId = (prefix) => `${prefix}-${Date.now()}-${++seq}`;

  /**
   * 派活给指定 agent ，等结果。
   * 成功返回文本；失败抛错（带 task state 与原因）。
   */
  /** 从 task 里抽文本。 */
  const extractText = (task) => {
    return (task?.artifacts ?? [])
      .flatMap((a) => a.parts ?? [])
      .map((p) => p?.text)
      .filter(Boolean)
      .join("\n")
      .trim();
  };

  /**
   * 异步派活：发出去立刻返回 taskId，不等结果。
   * 用 returnImmediately:true，任务以 TASK_STATE_WORKING 返回。
   * 后续由 pollTask 轮询。
   */
  const dispatchAsync = async (agentId, prompt, { messageId, timeoutMs = 60_000 } = {}) => {
    const mid = messageId || nextId("sm-msg");
    let url, token;
    try {
      const config = readConfig();
      url = config.url;
      token = tokenFor(config, agentId);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
        throw new Error("timeoutMs 必须是有效正毫秒数");
      }
      prompt = String(prompt);
    } catch (e) {
      throw new A2aDispatchError(`A2A 派发前检查失败（${agentId}）：${errText(e)}`, { definite: true, messageId: mid });
    }
    const uncertain = (message) => new A2aDispatchError(message, { messageId: mid });

    const body = {
      jsonrpc: "2.0",
      id: nextId("sm-req"),
      method: "SendMessage",
      params: {
        message: {
          messageId: mid,
          role: "ROLE_USER",
          parts: [{ text: String(prompt) }],
        },
        // 关键：立刻返回，agent 后台继续干活
        configuration: { returnImmediately: true },
      },
    };

    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        // 只要不是卡在长任务上，等接单很快；给 60 秒余量
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw uncertain(`A2A 派发结果未知（${agentId}）：${errText(e)}`);
    }

    if (!res.ok) {
      const t = await res.text().catch(() => "");
      // 即便 HTTP 错误也可能由接单后的代理/服务器产生，不承诺可安全重发。
      throw uncertain(`A2A HTTP ${res.status}（${agentId}）：${t.slice(0, 200)}`);
    }

    let j;
    try {
      j = await res.json();
    } catch (e) {
      throw uncertain(`A2A 响应不是 JSON（${agentId}）：${errText(e)}`);
    }

    if (j?.error) {
      throw uncertain(`A2A 错误（${agentId}）：${j.error.message ?? JSON.stringify(j.error).slice(0, 200)}`);
    }

    const task = j?.result?.task ?? j?.result;
    const taskId = task?.id;
    if (typeof taskId !== "string" || !taskId.trim()) throw uncertain(`A2A 未返回 taskId（${agentId}）`);

    const state = task?.status?.state;

    // 有可能任务极快就完成了（比如简单问答），此时直接带回结果
    const doneNow = state === "TASK_STATE_COMPLETED";
    const immediateText = doneNow ? extractText(task) : "";

    info(`已派 ${agentId}，taskId=${taskId}，state=${state}`);
    return {
      taskId,
      state,
      doneNow,
      text: immediateText,
      contextId: task?.contextId ?? null,
      messageId: mid,
      reason: task?.status?.reason ?? task?.status?.message ?? "",
    };
  };

  /**
   * 查一次任务状态（不阻塞）。
   * 返回 { state, text, failed, reason }
   */
  const pollTask = async (agentId, taskId) => {
    const config = readConfig();
    const { url } = config;
    const token = tokenFor(config, agentId);

    const body = {
      jsonrpc: "2.0",
      id: nextId("sm-poll"),
      method: "GetTask",
      params: { id: taskId },
    };

    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      return { state: "POLL_ERROR", reason: errText(e), text: "", failed: false, transient: true };
    }

    if (!res.ok) {
      return { state: "POLL_HTTP_ERROR", reason: `HTTP ${res.status}`, text: "", failed: false, transient: true };
    }

    let j;
    try {
      j = await res.json();
    } catch {
      return { state: "POLL_BAD_JSON", reason: "响应不是 JSON", text: "", failed: false, transient: true };
    }

    if (j?.error) {
      return {
        state: "POLL_RPC_ERROR",
        reason: j.error.message ?? "JSON-RPC 错误",
        text: "",
        failed: false,
        transient: true,
      };
    }

    const task = j?.result?.task ?? j?.result;
    if (task?.id && task.id !== taskId) {
      return { state: "POLL_ID_MISMATCH", reason: "返回任务标识不匹配", text: "", failed: false, transient: true };
    }
    const state = task?.status?.state ?? "UNKNOWN";

    if (state === "TASK_STATE_COMPLETED") {
      const text = extractText(task);
      return { state, text, failed: false, reason: "" };
    }
    if (["TASK_STATE_FAILED", "TASK_STATE_REJECTED", "TASK_STATE_CANCELED", "TASK_STATE_CANCELLED"].includes(state)) {
      const reason = task?.status?.message ?? task?.status?.reason ?? "";
      return { state, text: "", failed: true, reason: String(reason) };
    }
    // WORKING / SUBMITTED 等
    return { state, text: "", failed: false, reason: "" };
  };

  /** 同步版（保留，用于必须当场要结果的场景，如升级顾问 agent ）。 */
  const dispatch = async (agentId, prompt, timeoutMs = DEFAULT_TIMEOUT_MS) => {
    const config = readConfig();
    const { url } = config;
    const token = tokenFor(config, agentId);
    const messageId = nextId("sm-msg");

    const body = {
      jsonrpc: "2.0",
      id: nextId("sm-req"),
      method: "SendMessage",
      params: {
        message: {
          messageId,
          role: "ROLE_USER",
          parts: [{ text: String(prompt) }],
        },
      },
    };

    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new Error(`A2A 请求失败（${agentId}）：${errText(e)}`);
    }

    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new Error(`A2A HTTP ${res.status}（${agentId}）：${t.slice(0, 200)}`);
    }

    let j;
    try {
      j = await res.json();
    } catch (e) {
      throw new Error(`A2A 响应不是 JSON（${agentId}）：${errText(e)}`);
    }

    if (j?.error) {
      throw new Error(`A2A 错误（${agentId}）：${j.error.message ?? JSON.stringify(j.error).slice(0, 200)}`);
    }

    const task = j?.result?.task;
    if (!task) throw new Error(`A2A 无 task 返回（${agentId}）`);

    const state = task?.status?.state;
    if (state !== "TASK_STATE_COMPLETED") {
      const reason = task?.status?.message ?? task?.status?.reason ?? "";
      throw new Error(`A2A 任务未完成（${agentId}）：state=${state} ${reason}`.trim());
    }

    const text = extractText(task);

    if (!text) throw new Error(`A2A 任务完成但无文本产出（${agentId}）`);

    info(`派活成功 ${agentId}（${text.length} 字）`);
    return text;
  };

  /** 检查某 agent 是否配了 peer。 */
  const canDispatch = (agentId) => {
    try {
      tokenFor(readConfig(), agentId);
      return true;
    } catch {
      return false;
    }
  };

  /** 列出所有可派活的 agent 。 */
  const availableAgents = () => {
    try {
      const { cfg } = readConfig();
      const known = Object.keys(cfg?.agents?.entries ?? {});
      return known.filter(canDispatch);
    } catch {
      return [];
    }
  };

  return { dispatch, dispatchAsync, pollTask, canDispatch, availableAgents };
}
