<p align="center"><img src="assets/smtask.svg" width="140" alt="SMTask logo"></p>

# SMTask

OpenClaw 的异步任务管理插件。开发版，尚未完成真实渠道验收。

## 解决什么问题

- **派出去有回执**：执行者 agent 接单后立即返回，调度员 agent 不用等，可以继续响应其他消息。
- **做完有人验收**：后台跟踪结果，完成后通知原会话，由调度员 agent 验收并汇报。
- **不合格有后续**：自动打回重做，累计达到上限交顾问 agent ；未配置或无法决策时交用户决定。
- **任务可追踪**：保存状态、结果和流转记录；派发结果不确定时明确标记，不盲目重派。

可选同步到 OpenProject，或配置重启后的通知兜底；两项默认关闭。

## 怎么使用

### 1. 安装

需要 Node.js 24+、OpenClaw 2026.11.12 接口，以及同一网关内已配置的 A2A 通道。

```bash
openclaw plugins install clawhub:@qliangw/smtask
```

ClawHub 上默认是社区频道，安装后需要自行启用（见下文）。想从源码安装、跟踪开发版：

```bash
git clone --branch develop https://github.com/Qliangw/SMTask.git
npm --prefix ./SMTask test
openclaw plugins install ./SMTask --link --no-enable
```

从 ClawHub 装的包，OpenClaw 可能标记来源不可验证（`provenance-invalid`）并在启动时告警——这是因为它不在 OpenClaw 的官方插件目录里；功能不受影响。

### 2. 配置

在 OpenClaw 的 `plugins.entries.smtask.config` 中配置：

```json
{
  "maxRejects": 2,
  "escalationAgent": "planner",
  "escalation": { "autoAct": true },
  "a2a": {
    "peerMap": {
      "worker": "worker-peer",
      "planner": "planner-peer"
    }
  }
}
```

将 `worker`、`planner` 换成你的执行者 agent 和顾问 agent 的 ID。`peerMap` 指向现有 A2A peer；peer 与 agent 同名时可省略映射。

每个 peer 必须配好凭据，并通过 A2A direct binding 唯一绑定对应 agent 。插件不会自动创建 agent 、凭据或路由。网关必须配置有效的 `gateway.port`。

- `maxRejects`：累计打回上限，默认 2，范围 1–5。
- `escalationAgent`：可省略；达到上限后直接交用户决定。
- `escalation.autoAct`：默认 `false`，顾问 agent 只给建议，重派/取消由用户确认；设为 `true` 恢复全自动（顾问 agent 的 retry/cancel 直接执行）。需先配置 `escalationAgent`。全自动模式下顾问 agent 会看到执行者 agent 交活内容（不可信证据），请自行权衡注入风险。
- `pmtool.baseUrl`：默认必须使用 HTTPS——同步请求会携带 Authorization 凭据和任务正文。若 OpenProject 只提供 HTTP（内网常见），需显式设置 `pmtool.allowInsecureHttp: true`；该模式下凭据与任务内容不加密，台账初始化时会写一条告警。未开启时 HTTP 地址会被直接拒绝。
- 完整配置字段见 [openclaw.plugin.json](openclaw.plugin.json)。

配置好后启用：

```bash
openclaw plugins enable smtask
```

### 3. 让 agent 使用任务工具

将下面的约定加入相应 agent 的规则：

- **调度员 agent**：先用 `smtask_create` 填写目标、执行者 agent 和验收标准，再用 `smtask_dispatch` 派发；确认接单后立即回执。收到交活通知时查询结果，验收后在原会话汇报。
- **执行者 agent**：直接回复结果、证据和产物，不另发消息回报。
- **顾问 agent**：返回 JSON，`action` 为 `retry`、`cancel` 或 `need_user_decide`，并填写 `reason`，不能修改验收标准。`assignee` 只能作为建议：即使开启 `autoAct` 也不会直接换人，换人一律交用户批准。

| 工具 | 用途 |
|---|---|
| `smtask_create` | 建单：填写 `goal`、`assignee`、`criteria` |
| `smtask_dispatch` | 按任务 `id` 异步派发 |
| `smtask_status` | 按 `id` 查进度和结果，不填则列出任务 |
| `smtask_accept` | 验收通过 |
| `smtask_reject` | 填写不合格原因，自动重派或升级 |
| `smtask_user_decision` | 提交用户决定，必须附用户原话 `userQuote` |
| `smtask_cancel` | 软取消，保留历史 |

**使用前须知**：先在测试渠道验收。任务只能由创建它的原 agent 和原会话查询或操作；用户身份及同一会话内的权限由 OpenClaw 宿主管理，`userQuote` 仅供审计，不验证用户身份。插件不阻止 agent 绕用其他派活工具；取消不保证停止远端执行，重启不保证执行者 agent 续跑，状态不确定时应人工核查。SMTask 与旧任务系统独立，不迁移旧记录。

MIT License，见 [LICENSE](LICENSE)。
