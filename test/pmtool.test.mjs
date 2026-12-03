import assert from "node:assert/strict";
import { createSync, validatePmtoolOptions, titleOf, resultDescription } from "../src/pmtool.mjs";

const statusMap = Object.fromEntries(["created", "running", "reported", "rejected", "escalated", "need_user_decide", "done", "failed", "cancelled"].map((state, i) => [state, 101 + i]));
const options = { enabled: true, baseUrl: "https://projects.example.test/team/", projectId: 17, typeId: 3, statusMap, mcpServer: "workboard" };
const secret = "Bearer fake-secret-never-log";
const logs = [];
const api = { runtime: { config: { current: () => ({ mcp: { servers: { workboard: { headers: { Authorization: secret } } } } }) } }, logger: { warn: (text) => logs.push(text) } };
const row = { id: "sm-one", goal: "Review release. Keep evidence", assignee: "worker", criteria: "evidence", createdAt: "2026-01-01T00:00:00.000Z", pmtoolId: 27 };
let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}
const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
function fake(queue) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init, body: init.body ? JSON.parse(init.body) : undefined });
      assert.ok(queue.length, "unexpected fetch");
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

await test("disabled is the default and causes no network", async () => {
  const sync = createSync({ fetchImpl: () => assert.fail("disabled network") });
  assert.equal(sync.enabled, false);
  assert.equal(await sync.createWorkPackage(row), null);
  assert.equal(await sync.getLockVersion(27), null);
  assert.equal(await sync.updateStatus(row, 27, "running"), false);
  assert.equal(await sync.comment(row, 27, "hi"), false);
  assert.equal(await sync.writeResult(row, 27), false);
  assert.deepEqual(await sync.syncTransition(row, "running"), { ok: false, reason: "disabled" });
  assert.equal(sync.link(27), null);
});

await test("explicit complete configuration is validated and copied", async () => {
  const config = validatePmtoolOptions(options);
  assert.equal(config.baseUrl, "https://projects.example.test/team");
  assert.equal(config.projectId, 17);
  assert.notEqual(config.statusMap, statusMap);
  for (const patch of [
    { baseUrl: "file:///tmp/x" }, { baseUrl: "https://user:pass@example.test" },
    { baseUrl: "https://example.test?secret=x" }, { baseUrl: "https://example.test#x" },
    { baseUrl: "invalid" }, { projectId: 0 }, { projectId: "17" }, { typeId: -1 },
    { statusMap: { created: 1 } }, { statusMap: { ...statusMap, done: "12" } },
    { mcpServer: undefined }, { authEnv: "TOKEN" }, { mcpServer: undefined, authEnv: "A-B" },
  ]) assert.throws(() => validatePmtoolOptions({ ...options, ...patch }));
  assert.deepEqual(validatePmtoolOptions({ enabled: false, baseUrl: "not needed" }), { enabled: false });
});

await test("cleartext HTTP is refused for any non-loopback host", async () => {
  // 请求会带上 Authorization 头和任务正文，明文 HTTP 只允许回环地址；
  // 域名一律不算回环——它解析到哪由 DNS 决定，配置阶段无法证明。
  for (const baseUrl of [
    "http://projects.example.test", "http://127.0.0.1.evil.test", "http://localhost.evil.test",
    "http://192.0.2.10:8080", "http://[2001:db8::1]",
  ]) {
    for (const allowInsecureLoopback of [undefined, true]) {
      assert.throws(() => validatePmtoolOptions({ ...options, baseUrl, allowInsecureLoopback }), /HTTPS/, baseUrl);
    }
  }
  // 回环地址要显式开启才放行；不开启时仍然拒绝
  for (const baseUrl of ["http://127.0.0.1:8080", "http://localhost:3000", "http://[::1]:8080", "http://127.1/"]) {
    assert.throws(() => validatePmtoolOptions({ ...options, baseUrl }), /allowInsecureLoopback/, baseUrl);
    const config = validatePmtoolOptions({ ...options, baseUrl, allowInsecureLoopback: true });
    assert.equal(config.insecureLoopback, true);
  }
  // HTTPS 一直是默认路径，不带上明文标记
  assert.equal(validatePmtoolOptions({ ...options, baseUrl: "https://projects.example.test" }).insecureLoopback, undefined);
  // 拒绝发生在读取凭据和发起请求之前
  const f = fake([]);
  const warnLogs = [];
  const strictApi = { ...api, logger: { warn: (text) => warnLogs.push(text) } };
  assert.throws(() => createSync({ api: strictApi, options: { ...options, baseUrl: "http://projects.example.test" }, fetchImpl: f.fetchImpl }), /HTTPS/);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(warnLogs, []);
});

await test("loopback cleartext is announced once so the risk is visible", async () => {
  const warnLogs = [];
  const loopbackApi = { ...api, logger: { warn: (text) => warnLogs.push(text) } };
  const f = fake([response(201, { id: 27 })]);
  const sync = createSync({ api: loopbackApi, options: { ...options, baseUrl: "http://127.0.0.1:8080/", allowInsecureLoopback: true }, fetchImpl: f.fetchImpl });
  assert.equal(warnLogs.length, 1);
  assert.match(warnLogs[0], /明文 HTTP/);
  assert.equal(await sync.createWorkPackage(row), 27);
  assert.equal(f.calls[0].url, "http://127.0.0.1:8080/api/v3/projects/17/work_packages");
  assert.equal(warnLogs.length, 1, "每次请求不再重复告警");
});

await test("validated options can be re-validated by the sync factory", async () => {
  // 配置先经 readOptions 校验，再原样传给 createSync；这条链路不能因为
  // 规范化时丢掉了 allowInsecureLoopback 而在第二步被拒绝。
  const normalized = validatePmtoolOptions({ ...options, baseUrl: "http://127.0.0.1:8080", allowInsecureLoopback: true });
  assert.equal(normalized.allowInsecureLoopback, true);
  const config = validatePmtoolOptions(normalized);
  assert.equal(config.baseUrl, "http://127.0.0.1:8080");
  const https = validatePmtoolOptions(validatePmtoolOptions(options));
  assert.equal(https.allowInsecureLoopback, undefined);
});

await test("create uses custom project type status URL and auth exactly once", async () => {
  const f = fake([response(201, { id: 27 })]);
  const sync = createSync({ api, options, fetchImpl: f.fetchImpl });
  assert.equal(await sync.createWorkPackage(row), 27);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, "https://projects.example.test/team/api/v3/projects/17/work_packages");
  assert.equal(f.calls[0].headers.authorization, secret);
  assert.equal(f.calls[0].body._links.type.href, "/api/v3/types/3");
  assert.equal(f.calls[0].body._links.status.href, "/api/v3/statuses/101");
  assert.equal(f.calls[0].redirect, "error");
  assert.equal(sync.link(27), "https://projects.example.test/team/work_packages/27");
  assert.equal(sync.lastError(), null);
});

await test("missing credentials fail before network without fallback server", async () => {
  const noAuth = { runtime: { config: { current: () => ({ mcp: { servers: { pmtool: { headers: { Authorization: secret } } } } }) } } };
  const sync = createSync({ api: noAuth, options, fetchImpl: () => assert.fail("network") });
  assert.equal(await sync.createWorkPackage(row), null);
  assert.match(sync.lastError(), /凭据不可用/);
});

await test("environment credentials are read at request time", async () => {
  const key = "SMTASK_PMTOOL_TEST_AUTH";
  const old = process.env[key];
  try {
    const f = fake([response(201, { id: 27 }), response(201, { id: 28 })]);
    const sync = createSync({ options: { ...options, mcpServer: undefined, authEnv: key }, fetchImpl: f.fetchImpl });
    process.env[key] = "Basic fake-one";
    assert.equal(await sync.createWorkPackage(row), 27);
    process.env[key] = "Basic fake-two";
    assert.equal(await sync.createWorkPackage(row), 28);
    assert.equal(f.calls[0].headers.authorization, "Basic fake-one");
    assert.equal(f.calls[1].headers.authorization, "Basic fake-two");
  } finally {
    if (old === undefined) delete process.env[key]; else process.env[key] = old;
  }
});

await test("creation missing ID or transport failure stays explicit and never retries", async () => {
  for (const r of [response(201, {}), new Error(`transport ${secret}`), { ok: true, status: 201, json: async () => { throw new Error(secret); } }]) {
    const f = fake([r]);
    const sync = createSync({ api, options, fetchImpl: f.fetchImpl });
    assert.equal(await sync.createWorkPackage(row), null);
    assert.equal(f.calls.length, 1);
    assert.ok(sync.lastError());
    assert.ok(!sync.lastError().includes(secret));
  }
});

await test("status update uses lockVersion and supplied state mapping", async () => {
  const f = fake([response(200, { lockVersion: 6 }), response(200, {})]);
  const sync = createSync({ api, options, fetchImpl: f.fetchImpl });
  assert.equal(await sync.updateStatus(row, 27, "done"), true);
  assert.equal(f.calls[1].body.lockVersion, 6);
  assert.equal(f.calls[1].body._links.status.href, "/api/v3/statuses/107");
});

await test("invalid lockVersion refuses mutation instead of inventing zero", async () => {
  for (const body of [{}, { lockVersion: -1 }, { lockVersion: "6" }]) {
    const f = fake([response(200, body)]);
    const sync = createSync({ api, options, fetchImpl: f.fetchImpl });
    assert.equal(await sync.updateStatus(row, 27, "done"), false);
    assert.equal(f.calls.length, 1);
    assert.match(sync.lastError(), /lockVersion/);
  }
});

await test("422 and 409 remain observable failures even when comment succeeds", async () => {
  for (const status of [422, 409]) {
    const f = fake([response(200, { lockVersion: 0 }), response(status, { error: secret }), response(201, {})]);
    const sync = createSync({ api, options, fetchImpl: f.fetchImpl });
    const result = await sync.syncTransition(row, "running", "dispatched");
    assert.equal(result.status, false);
    assert.equal(result.comment, true);
    assert.equal(result.ok, false);
    assert.match(result.reason, new RegExp(`HTTP ${status}`));
    assert.equal(sync.lastError(), result.reason);
    assert.ok(!result.reason.includes(secret));
    assert.equal(f.calls.length, 3);
  }
});

await test("reported sync requires status comment and result write all succeeding", async () => {
  const reported = { ...row, lastResult: "conclusion", attempts: 1, lastReason: "need proof" };
  const f = fake([response(200, { lockVersion: 3 }), response(200, {}), response(201, {}), response(200, { lockVersion: 4 }), response(200, {})]);
  const sync = createSync({ api, options, fetchImpl: f.fetchImpl });
  assert.deepEqual(await sync.syncTransition(reported, "reported"), { ok: true, status: true, comment: true, result: true });
  assert.equal(f.calls[4].body.lockVersion, 4);
  assert.match(f.calls[4].body.description.raw, /conclusion/);
  const f2 = fake([response(200, { lockVersion: 3 }), response(200, {}), response(201, {}), response(200, { lockVersion: 4 }), response(409, {})]);
  const s2 = createSync({ api, options, fetchImpl: f2.fetchImpl });
  const failed = await s2.syncTransition(reported, "reported");
  assert.equal(failed.ok, false);
  assert.equal(failed.result, false);
  assert.match(failed.reason, /409/);
});

await test("large result comments retain every code point across chunks", async () => {
  const text = "😀证据".repeat(2500);
  const f = fake(Array.from({ length: 3 }, () => response(201, {})));
  const sync = createSync({ api, options, fetchImpl: f.fetchImpl });
  assert.equal(await sync.comment(row, 27, text), true);
  const restored = f.calls.map((call) => call.body.comment.raw.replace(/^【\d+\/\d+】\n/, "")).join("");
  assert.equal(restored, text);
  assert.ok(Array.from(f.calls[0].body.comment.raw).length < 3550);
});

await test("missing package and malformed IDs never trigger writes", async () => {
  const sync = createSync({ api, options, fetchImpl: () => assert.fail("network") });
  assert.equal((await sync.syncTransition({ ...row, pmtoolId: undefined }, "running")).ok, false);
  assert.ok(sync.lastError());
  assert.equal(await sync.comment(row, "../x", "hello"), false);
  assert.equal(sync.link("../x"), null);
});

await test("titles are role independent and result summaries are bounded", async () => {
  assert.equal(titleOf("Ask Planner to check. Next?"), "Ask Planner to check. Next");
  assert.equal(titleOf("请某位执行者 agent 审查。随后报告"), "请某位执行者 agent 审查");
  assert.equal(titleOf(""), "（无标题）");
  assert.equal(Array.from(titleOf("a".repeat(80))).length, 60);
  assert.ok(resultDescription({ ...row, lastResult: "x".repeat(5000) }).length < 1500);
});

await test("diagnostics never echo credentials or remote response bodies", async () => {
  const f = fake([response(500, { error: secret })]);
  const sync = createSync({ api, options, fetchImpl: f.fetchImpl });
  await sync.createWorkPackage(row);
  assert.ok(logs.length);
  assert.ok(logs.every((line) => !line.includes(secret)));
  assert.ok(!sync.lastError().includes(secret));
});

console.log(`OpenProject integration: ${passed} offline scenarios passed; no external calls.`);
