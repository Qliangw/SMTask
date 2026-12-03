const STATES = ["created", "running", "reported", "rejected", "escalated", "need_user_decide", "done", "failed", "cancelled"];

export const STATE_NOTE = {
  created: "建单",
  running: "已派出",
  reported: "执行者 agent 交活，待验收",
  rejected: "验收不通过，已打回重派",
  escalated: "打回超限，转顾问 agent 处理",
  need_user_decide: "等用户决策",
  done: "验收通过",
  failed: "派活失败",
  cancelled: "任务撤销",
};

const positiveId = (value) => Number.isSafeInteger(value) && value > 0;
const validWorkPackageId = (value) => positiveId(value) || (typeof value === "string" && /^[1-9]\d*$/.test(value) && positiveId(Number(value)));

/**
 * 判断 URL 主机名是否是回环地址。
 * 只认字面量：域名一律不算（localhost 以外的名字可能解析到任意地址，由 DNS 决定，
 * 配置校验阶段无法证明安全）。URL 解析器已把 127.1、2130706433 等写法规范成点分十进制。
 */
function isLoopbackHost(hostname) {
  const host = String(hostname ?? "").toLowerCase().replace(/\.$/, "");
  if (host === "localhost") return true;
  if (host.startsWith("[") && host.endsWith("]")) {
    const v6 = host.slice(1, -1);
    if (v6 === "::1") return true;
    // IPv4 映射地址（::ffff:127.x.x.x）规范化后是 ::ffff:7fxx:xxxx，仍需按回环判定。
    const mapped = v6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (!mapped) return false;
    const hi = parseInt(mapped[1], 16);
    return hi >> 8 === 127;
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return Boolean(v4) && Number(v4[1]) === 127;
}

export function validatePmtoolOptions(options = {}) {
  if (options.enabled !== true) return { enabled: false };
  let url;
  try { url = new URL(options.baseUrl); } catch { throw new Error("OpenProject baseUrl 必须是完整 HTTP(S) 地址"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("OpenProject baseUrl 不允许凭据、查询参数或片段");
  }
  // 请求会带上 Authorization 头和任务正文，明文 HTTP 只在回环地址上才可以接受：
  // 回环流量不出主机，其余地址一律要求 TLS。回环例外还必须显式开启，避免随手写成 http://。
  if (url.protocol === "http:") {
    if (!isLoopbackHost(url.hostname)) {
      throw new Error("OpenProject baseUrl 必须使用 HTTPS；明文 HTTP 只允许回环地址（localhost / 127.0.0.1 / ::1）");
    }
    if (options.allowInsecureLoopback !== true) {
      throw new Error("OpenProject baseUrl 使用明文 HTTP 需显式设置 allowInsecureLoopback 为 true；凭据与任务内容不会被加密");
    }
  }
  if (!positiveId(options.projectId) || !positiveId(options.typeId)) {
    throw new Error("OpenProject projectId/typeId 必须是正整数");
  }
  if (!options.statusMap || STATES.some((state) => !positiveId(options.statusMap[state]))) {
    throw new Error("OpenProject statusMap 必须为全部九种任务状态配置正整数 ID");
  }
  const authEnv = typeof options.authEnv === "string" ? options.authEnv.trim() : "";
  const mcpServer = typeof options.mcpServer === "string" ? options.mcpServer.trim() : "";
  if (Boolean(authEnv) === Boolean(mcpServer) || (authEnv && !/^[A-Za-z_]\w*$/.test(authEnv))) {
    throw new Error("OpenProject 必须且只能配置一个凭据来源：authEnv 或 mcpServer");
  }
  return {
    enabled: true,
    baseUrl: url.toString().replace(/\/+$/, ""),
    projectId: options.projectId,
    typeId: options.typeId,
    statusMap: Object.fromEntries(STATES.map((state) => [state, options.statusMap[state]])),
    // 保留下发结果可被再次校验（配置先经 readOptions 再到 createSync），
    // 因此把显式选项连同判定结果一起带回。
    ...(url.protocol === "http:" ? { allowInsecureLoopback: true, insecureLoopback: true } : {}),
    ...(authEnv ? { authEnv } : { mcpServer }),
  };
}

export function titleOf(goal) {
  let text = String(goal ?? "").replace(/\s+/g, " ").trim();
  const sentence = text.match(/^(.+?)[。！？!?；;]/u);
  if (sentence) text = sentence[1];
  const points = Array.from(text);
  return (points.length > 60 ? `${points.slice(0, 59).join("")}…` : text) || "（无标题）";
}

export function resultDescription(row) {
  const result = String(row.lastResult ?? "").trim();
  const points = Array.from(result);
  const summary = points.length > 1200 ? `${points.slice(0, 1200).join("")}\n\n…（完整结果见任务记录，共 ${points.length} 字）` : result;
  return [`任务 ID：${row.id}`, `承办：${row.assignee}`, `验收标准：${row.criteria}`, "", "## 结论", summary].join("\n");
}

class SyncError extends Error {}

export function createSync({ api, options = {}, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  const config = validatePmtoolOptions(options);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error("OpenProject timeoutMs 无效");
  let lastFailure = null;
  if (config.insecureLoopback) {
    try { api?.logger?.warn?.("[smtask/openproject] 台账地址为明文 HTTP（回环），凭据与任务内容不做传输加密"); } catch {}
  }
  const fail = (error) => {
    const reason = error instanceof SyncError ? error.message : "OpenProject 操作失败，未输出远端错误内容";
    lastFailure = reason;
    try { api?.logger?.warn?.(`[smtask/openproject] ${reason}`); } catch {}
    return false;
  };
  const authFrom = () => {
    let value;
    try {
      value = config.authEnv
        ? process.env[config.authEnv]
        : api?.runtime?.config?.current()?.mcp?.servers?.[config.mcpServer]?.headers?.Authorization;
    } catch { throw new SyncError("无法读取 OpenProject 凭据来源"); }
    if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value)) throw new SyncError("OpenProject 凭据不可用");
    return value;
  };
  const call = async (method, path, body) => {
    const authorization = authFrom();
    let response;
    try {
      response = await fetchImpl(`${config.baseUrl}/api/v3${path}`, {
        method,
        headers: { authorization, "content-type": "application/json", accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch {
      throw new SyncError(`OpenProject ${method} 请求未确认成功；不得自动重发写操作`);
    }
    if (!response.ok) throw new SyncError(`OpenProject HTTP ${response.status}（${method}）`);
    if (response.status === 204) return null;
    try { return await response.json(); } catch { throw new SyncError("OpenProject 响应不是有效 JSON，结果需人工核验"); }
  };
  const checkId = (id) => {
    if (!validWorkPackageId(id)) throw new SyncError("OpenProject 工作包 ID 无效");
  };

  return {
    get enabled() { return config.enabled; },
    lastError() { return lastFailure; },

    async getLockVersion(wpId) {
      if (!config.enabled) return null;
      lastFailure = null;
      try {
        checkId(wpId);
        const wp = await call("GET", `/work_packages/${wpId}`);
        if (!Number.isSafeInteger(wp?.lockVersion) || wp.lockVersion < 0) throw new SyncError("OpenProject 响应缺少有效 lockVersion");
        return wp.lockVersion;
      } catch (error) { fail(error); return null; }
    },

    async createWorkPackage(row) {
      if (!config.enabled) return null;
      lastFailure = null;
      try {
        const wp = await call("POST", `/projects/${config.projectId}/work_packages`, {
          subject: titleOf(row.goal),
          _links: {
            type: { href: `/api/v3/types/${config.typeId}` },
            status: { href: `/api/v3/statuses/${config.statusMap.created}` },
          },
          description: { raw: [`任务 ID：${row.id}`, `承办：${row.assignee}`, `验收标准：${row.criteria}`, `建单时间：${row.createdAt}`, "", "此工作包由 SMTask 单向同步，任务状态机为权威来源。"].join("\n") },
        });
        if (!validWorkPackageId(wp?.id)) throw new SyncError("OpenProject 建单响应缺少有效 ID；是否已创建未知，禁止盲目补建");
        return wp.id;
      } catch (error) { fail(error); return null; }
    },

    async writeResult(row, wpId) {
      if (!config.enabled) return false;
      lastFailure = null;
      try {
        checkId(wpId);
        if (!row.lastResult) throw new SyncError("任务无交活正文，无法同步结论");
        const lockVersion = await this.getLockVersion(wpId);
        if (lockVersion === null) return false;
        await call("PATCH", `/work_packages/${wpId}`, { lockVersion, description: { raw: resultDescription(row) } });
        return true;
      } catch (error) { return fail(error); }
    },

    async updateStatus(row, wpId, newState) {
      if (!config.enabled) return false;
      lastFailure = null;
      try {
        checkId(wpId);
        const statusId = config.statusMap[newState];
        if (!positiveId(statusId)) throw new SyncError("OpenProject 任务状态没有有效映射");
        const lockVersion = await this.getLockVersion(wpId);
        if (lockVersion === null) return false;
        await call("PATCH", `/work_packages/${wpId}`, { lockVersion, _links: { status: { href: `/api/v3/statuses/${statusId}` } } });
        return true;
      } catch (error) { return fail(error); }
    },

    async comment(row, wpId, text) {
      if (!config.enabled) return false;
      lastFailure = null;
      try {
        checkId(wpId);
        const points = Array.from(String(text));
        const chunks = [];
        for (let i = 0; i < Math.max(points.length, 1); i += 3500) chunks.push(points.slice(i, i + 3500).join(""));
        for (const [index, chunk] of chunks.entries()) {
          await call("POST", `/work_packages/${wpId}/activities`, { comment: { raw: chunks.length > 1 ? `【${index + 1}/${chunks.length}】\n${chunk}` : chunk } });
        }
        return true;
      } catch (error) { return fail(error); }
    },

    async syncTransition(row, newState, detail = "") {
      if (!config.enabled) return { ok: false, reason: "disabled" };
      if (!validWorkPackageId(row.pmtoolId)) {
        fail(new SyncError("任务没有有效工作包 ID，需人工核验，不自动补建"));
        return { ok: false, reason: lastFailure };
      }
      const reasons = [];
      const results = { ok: false, status: false, comment: false };
      results.status = await this.updateStatus(row, row.pmtoolId, newState);
      if (!results.status) reasons.push(lastFailure ?? "状态同步失败");
      const lines = [`【${STATE_NOTE[newState] ?? newState}】`];
      if (detail) lines.push(detail);
      if (newState === "reported" && row.lastResult) lines.push("交活结果：", row.lastResult);
      if (row.attempts > 0) lines.push(`打回次数：${row.attempts}`);
      if (row.lastReason) lines.push(`最近打回原因：${row.lastReason}`);
      results.comment = await this.comment(row, row.pmtoolId, lines.join("\n"));
      if (!results.comment) reasons.push(lastFailure ?? "评论同步失败");
      if (newState === "reported" && row.lastResult) {
        results.result = await this.writeResult(row, row.pmtoolId);
        if (!results.result) reasons.push(lastFailure ?? "结论同步失败");
      }
      results.ok = results.status && results.comment && results.result !== false;
      lastFailure = reasons.length ? reasons.join("；") : null;
      if (lastFailure) results.reason = lastFailure;
      return results;
    },

    link(wpId) {
      return config.enabled && validWorkPackageId(wpId) ? `${config.baseUrl}/work_packages/${wpId}` : null;
    },
  };
}
