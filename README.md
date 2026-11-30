# SMTask

OpenClaw 单网关内的异步任务状态机。模型负责提出动作和验收内容，代码负责允许的状态转换、打回次数、异步跟踪与结果事件投递。

**状态：独立开发版，等待人工验收。未安装、未启用、未发布；没有真实渠道端到端验收。** 包保留 `private: true` 防止误发布。

## 与原插件的边界

- 插件 ID、存储 namespace：`smtask`；任务 ID：`sm-<UUID>`。
- 工具全部使用 `smtask_*`，不注册 `task_*`，不导入或迁移旧任务。
- 所有实现文件在本目录，运行时不引用旧插件目录；没有第三方 npm 依赖。
- 原有拦截插件不会自动识别新工具名。SMTask 不阻止模型使用其他派活工具，也不包含 shell 策略。若需强制禁止绕过，应独立评估配套策略，不能认为装此插件即获得此能力。
- agent ID 与显示名从 OpenClaw 配置读取，不要求固定人物或固定六个专家。

## 目录结构

```text
SMTask/
├── src/                    # 插件源码
│   ├── index.mjs           # OpenClaw 工具注册、通知与巡检
│   ├── machine.mjs         # 状态转换与派发轮次
│   ├── a2a-dispatch.mjs    # A2A 传输
│   ├── poller.mjs          # 后台轮询
│   ├── config.mjs          # 配置校验与显示名
│   └── pmtool.mjs          # 可选 OpenProject 同步
├── test/                   # 离线回归测试，统一 *.test.mjs 命名
├── openclaw.plugin.json    # 插件声明与配置 Schema
├── package.json            # 插件入口与测试命令
├── README.md
└── LICENSE
```

## 工具与流程

| 工具 | 作用 |
|---|---|
| `smtask_create` | 目标、承办 agent ID、验收标准必填；只建单不派发 |
| `smtask_dispatch` | 经 A2A 接单后返回，不等专家完成；不确定时禁止盲重派 |
| `smtask_accept` | 仅接受 reported 状态的任务 |
| `smtask_reject` | 累计打回，未超限自动异步重派，达到上限自动升级 |
| `smtask_user_decision` | 等用户决策时提交 retry/accept/cancel，必须包含用户原话 |
| `smtask_cancel` | 软取消本地任务，保留历史；不保证停止远端专家或撤销已发生的外部操作 |
| `smtask_status` | 查看状态、结果、流转记录、通知和台账同步情况 |

正常路径：created → running → reported → done。打回未超限：reported → rejected → running；达到上限进入 escalated，决策者返回 retry/cancel/need_user_decide。未配置决策者或咨询失败、格式不合法时，明确进入 need_user_decide 并通知发起会话。用户可决定重试、接受或取消；决策者不能放宽验收标准，只有用户可在 retry 时明确修改。

异步派发使用 A2A SendMessage 的 `returnImmediately: true`。接单编号和派发轮次落库后开始 GetTask 轮询，首次约 3 秒，之后前 2 分钟 10 秒一次、2–10 分钟 30 秒一次、之后 120 秒一次。超过 6 小时标记 uncertain，继续只读查询，不自动重派。

交活先写入本插件状态库，再用 OpenClaw `enqueueSessionEvent` 和建单时捕获的回调目标通知**原会话**，由总管读取结果、验收和汇报。通知接纳、执行结束、渠道确认送达不是同一件事，通知记录单独保存。

每 60 秒巡检重新挂接遗漏的运行任务、标记缺失通知。巡检和轮询都在网关进程内，不是系统 cron，网关停止时也停止。

## 运行前提

- Node.js 24+。
- 面向 OpenClaw 2026.11.12 的接口编写，当前仅完成离线假运行时测试，尚未证明真实网关兼容。不能推断所有未来版本均兼容。
- 所需接口：registerTool、openKeyedStoreV2、captureSessionGeneration、captureSessionEventTarget、enqueueSessionEvent、runInBackgroundContext、onDispose。
- 本版仅支持同一网关进程的 A2A 通道，HTTP 地址为 `127.0.0.1:<gateway.port>/a2a/v1`。端口必须显式存在且有效，不使用某台机器的默认端口；尚不支持独立远端 A2A 或仅 TLS 的网关入口。
- 目标 agent 必须存在、A2A 已启用、peer 有凭据，并且该 direct peer **唯一绑定**目标 agent。缺少、错绑或重复绑定都拒绝派发。

## 配置

配置属于 OpenClaw 的 `plugins.entries.smtask.config`。以下仅为示例，不能直接照搬 agent ID 或服务端 ID。

最小配置可用 `{}`：默认Owner取当前会话，未配置升级 agent 时交用户决定，外部台账和兜底外发默认关闭。

```json
{
  "enabled": true,
  "maxRejects": 2,
  "dispatchTimeoutMs": 600000,
  "escalationAgent": "planner",
  "a2a": {
    "peerMap": { "worker": "worker-peer", "planner": "planner-peer" }
  },
  "fallback": { "enabled": false },
  "pmtool": { "enabled": false }
}
```

- `defaultOwner` 可选；未设置使用建单的会话 agent。回报目的地始终由可信会话上下文决定，不由 owner 参数改写。
- `escalationAgent` 可选；也必须满足 A2A peer 与 binding 条件。
- `maxRejects`：1–5，默认 2；累计达到阈值触发升级。
- `dispatchTimeoutMs`：默认 600000 毫秒，是派发HTTP等待上限及同步咨询等待上限，**不是专家最长工作时间**。
- `a2a.peerMap` 可选；未映射时 peer ID 默认与 agent ID 同名。映射只选择现有 peer，不新建凭据或路由。
- 插件配置变更需要按 OpenClaw 官方方式重新加载，本插件不会修改用户配置。

A2A 路由示例片段（真实 token 由操作者配置，勿提交仓库）：

```json
{
  "bindings": [
    { "agentId": "worker", "match": { "channel": "a2a", "peer": { "kind": "direct", "id": "worker-peer" } } }
  ]
}
```

### 可选兜底

只有安装者明确授权固定目的地后才启用：

```json
{
  "fallback": {
    "enabled": true,
    "channel": "your-channel",
    "accountId": "your-account",
    "to": "your-explicit-recipient"
  }
}
```

该渠道必须有兼容的 outbound.sendText 适配器。用于重启后已有交活、原会话回调目标丢失、且明确尚未进入投递的情况；只发“请人工核查”提示，不替代总管最终汇报。发送前持久占位，无回执或异常标 uncertain，不自动重发，避免重复消息。没有配置时保持待人工处理记录和告警，不猜测其他目的地。

### 可选 OpenProject 台账

默认关闭。启用时必须填完整地址、项目、工作包类型、全部九态映射，以及**恰好一个**凭据来源。下例ID仅为演示，不是通用标准：

```json
{
  "pmtool": {
    "enabled": true,
    "baseUrl": "https://projects.example.invalid",
    "projectId": 17,
    "typeId": 3,
    "authEnv": "SMTASK_OPENPROJECT_AUTH",
    "statusMap": {
      "created": 21, "running": 22, "reported": 22,
      "rejected": 22, "escalated": 23, "need_user_decide": 23,
      "done": 24, "failed": 23, "cancelled": 25
    }
  }
}
```

`authEnv` 的环境变量值须是完整 Authorization 头（如 Basic 编码值），不是未经处理的 API key。也可改用 `mcpServer: "your-configured-server"`，动态读取该服务配置的 `headers.Authorization`；两种方式不能同时填。即使凭据从 MCP 配置读取，实际同步仍直接使用 OpenProject REST API，不调用 MCP 工具。

任务状态机为权威：外部同步失败不回滚任务，`syncStatus/syncError/syncAt` 显示失败。创建请求结果不明不盲目再创建；未获工作包ID时保留失败信息。接口不自动重试写入，避免重复工作包/评论。更改工作包先读 lockVersion；工作流422或冲突409明确记录失败。

## agent 使用约定

总管接到任务后调用建单及派发；只有确认接单后才回执。收到完成事件再查完整结果，按开单标准接受或打回，合格后在原会话汇报。承办人直接回复结果，不另发消息、不另建台账；升级决策者必须返回 JSON：

```json
{ "action": "retry", "reason": "明确说明下一步", "assignee": "worker" }
```

决策者可返回 retry/cancel/need_user_decide，不得提供 criteria。用户决定必须转述真实回复并填写 userQuote；这只是审计约束，**不构成用户身份认证**，不能用插件替代宿主权限控制。任务工具本身没有按owner隔离读写，安装者必须通过宿主工具授权限制暴露范围，不应用于互不信任租户。

## 离线验收

本目录执行以下各自独立命令即可，不安装插件、不访问生产服务：

```bash
npm --prefix /path/to/smtask test
```

亦可分别运行：

```bash
npm --prefix /path/to/smtask run test:core
npm --prefix /path/to/smtask run test:reliability
npm --prefix /path/to/smtask run test:poller
npm --prefix /path/to/smtask run test:openproject
npm --prefix /path/to/smtask run test:integration
```

测试覆盖不同agent命名与映射、缺省升级、异步接单/收口、轮次与取消竞态、用户原话、通知原会话、独立工具与存储、默认不外发、同步失败/409/422。测试配置使用假凭据、假fetch和内存store，不读取本机凭据。

人工验收建议顺序：先看manifest及默认配置，再跑离线测试；之后如决定试用，单独测试网关及测试渠道验证派发/回执/结果回原会话、打回两次、无决策者、重启丢回调和通知失败。不要在真实用户会话直接做破坏性演练。

本版本尚未执行任何安装、启用、重载或配置变更，本文不提供自动迁移。接入前另行确认；不要同时把一项用户任务交给两个任务系统。

## 已知边界

- 升级决策咨询仍为同步A2A调用，可能占用该次打回工具调用；不是所有模型交互都异步。
- 每个数据库/外部服务不是全局事务；状态库成功不等于台账或消息成功。
- 会话回调授权是进程内句柄，重启/热重载后不伪造恢复；A2A专家执行本身也不保证跨网关重启续跑。无taskId的任务标uncertain，不自动补派。
- 通知投递不提供端到端exactly-once；不确定时保留记录等待核查。总管回复完毕不代表内容正确。
- 软取消不等于远端中断；迟到结果不覆盖已取消状态。
- 状态库最多5000条，历史事件每任务最多50条；尚无独立归档/清理机制，容量需要运维关注。
- 脚本、模型输出和任务记录可能包含敏感信息；应限制状态库与备份访问，不能把运行数据当作源代码发布。

## 许可证

MIT，见 LICENSE。`private: true` 仅防npm误发布，不影响按许可证审查或分发源码。实际公开发布前仍需人工审查内容和兼容性。
