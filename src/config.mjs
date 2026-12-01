import { validatePmtoolOptions } from "./pmtool.mjs";

const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function readOptions(raw = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("SMTask 配置必须是对象");
  const maxRejects = raw.maxRejects ?? 2;
  const dispatchTimeoutMs = raw.dispatchTimeoutMs ?? 600000;
  if (!Number.isInteger(maxRejects) || maxRejects < 1 || maxRejects > 5) throw new Error("maxRejects 必须为 1–5 的整数");
  if (!Number.isInteger(dispatchTimeoutMs) || dispatchTimeoutMs < 10000 || dispatchTimeoutMs > 2147483647) throw new Error("dispatchTimeoutMs 超出允许范围");
  for (const key of ["defaultOwner", "escalationAgent"]) {
    if (raw[key] !== undefined && raw[key] !== null && !AGENT_ID.test(raw[key])) throw new Error(`${key} 必须是有效 agent ID`);
  }
  const escalationAutoAct = raw.escalation?.autoAct === true;
  if (escalationAutoAct && !raw.escalationAgent) {
    throw new Error("escalation.autoAct 只能在配置了 escalationAgent 时启用");
  }
  const peerMap = raw.a2a?.peerMap ?? {};
  if (!peerMap || typeof peerMap !== "object" || Array.isArray(peerMap)) throw new Error("a2a.peerMap 必须是对象");
  for (const [id, peer] of Object.entries(peerMap)) {
    if (!AGENT_ID.test(id) || typeof peer !== "string" || !peer.trim()) throw new Error("a2a.peerMap 包含无效映射");
  }
  const fallback = raw.fallback?.enabled === true ? { ...raw.fallback } : { enabled: false };
  if (fallback.enabled) {
    for (const key of ["channel", "accountId", "to"]) {
      if (typeof fallback[key] !== "string" || !fallback[key].trim()) throw new Error(`启用 fallback 时必须填写 ${key}`);
    }
  }
  return {
    enabled: raw.enabled !== false,
    maxRejects,
    dispatchTimeoutMs,
    defaultOwner: raw.defaultOwner ?? null,
    escalationAgent: raw.escalationAgent ?? null,
    escalationAutoAct,
    a2a: { peerMap: { ...peerMap } },
    fallback,
    pmtool: validatePmtoolOptions(raw.pmtool ?? { enabled: false }),
  };
}

export function agentLabel(config, agentId) {
  const agent = config?.agents?.entries?.[agentId];
  return agent?.identity?.name || agent?.name || agentId;
}
