# 状态机

任务的状态迁移全部由 `machine.mjs` 判定。模型只能触发事件，不能直接改状态。

## 1. 状态

| 状态 | 含义 | 类型 |
|---|---|---|
| `[*]` | 初始，尚无任务 | 起点 |
| `created` | 已建单，未派发 | |
| `running` | 已派发或执行中 | |
| `reported` | 已交活，待验收 | |
| `rejected` | 已打回，待重派 | 瞬时 |
| `escalated` | 打回超限，等待决策 | |
| `need_user_decide` | 等待用户决定 | |
| `failed` | 派发明确失败 | |
| `done` | 验收通过 | 终态 |
| `cancelled` | 已撤销 | 终态 |

## 2. 事件

| 事件 | 触发者 | 说明 |
|---|---|---|
| `create` | 调度员 agent | 建单 |
| `dispatch` | 系统 | 准备派发（首派、重试共用） |
| `redispatch` | 系统 | 打回后自动重派 |
| `dispatched_async` / `redispatched_async` | 系统 | 派出且已接单 |
| `report` | 执行者 agent | 交活 |
| `report_empty` | 执行者 agent | 交活内容为空 |
| `dispatch_failed_async` | 系统 | 派发后明确的远端终态，或轮询判失败 |
| `dispatch_uncertain` | 系统 | 无法确认是否已接单，**不迁移** |
| `accept` | 调度员 agent | 验收通过 |
| `reject` | 调度员 agent | 验收不通过 |
| `escalate` | 系统 | 打回次数达到上限 |
| `escalation_advice` | 系统 | 顾问 agent 返回了意见文本 |
| `escalation_failed` | 系统 | 顾问 agent 调用失败或返回格式不合法 |
| `escalation_agent_decision` | 顾问 agent | 给出重试、取消或转用户 |
| `user_decision` | 用户 | 给出重试、接受或取消，必须附用户原话 |
| `cancel` | 调度员 agent 或顾问 agent | 撤销任务 |
| `user_retry` | 系统 | 用户决定重试后自动重派 |
| `escalation_agent_retry` | 系统 | 顾问 agent 决定重试后自动重派 |
| `escalation_notified` | 系统 | 需用户决策的通知已发出 |
| `escalation_notify_failed` | 系统 | 需用户决策的通知发送失败，**不迁移** |
| `recovery_unresolved` | 系统 | 重启后找到无法恢复跟踪的任务，**不迁移** |

## 3. 状态图

```mermaid
stateDiagram-v2
    [*] --> created : create

    created --> running : dispatch [检查通过] / 先落库再发送任务
    created --> cancelled : cancel

    running --> reported : report [结果非空且轮次匹配] / 保存结果
    running --> failed : report_empty
    running --> failed : dispatch_failed_async [明确未接单或远端终态]
    running --> cancelled : cancel

    reported --> done : accept / 记录验收说明
    reported --> rejected : reject [次数 < maxRejects]
    reported --> escalated : reject [次数 >= maxRejects] / 询问顾问 agent
    reported --> cancelled : cancel

    rejected --> running : redispatch [检查通过] / 自动重派
    rejected --> cancelled : cancel

    escalated --> running : escalation_agent_decision(retry) / 重派
    escalated --> cancelled : escalation_agent_decision(cancel)
    escalated --> need_user_decide : escalation_agent_decision(need_user_decide) [或未配置顾问 agent 或决策失败] / 通知原会话
    escalated --> cancelled : cancel

    need_user_decide --> running : user_decision(retry) [附用户原话] / 重派
    need_user_decide --> done : user_decision(accept) [附用户原话]
    need_user_decide --> cancelled : user_decision(cancel) [附用户原话]
    need_user_decide --> cancelled : cancel

    failed --> running : dispatch [检查通过] / 重派
    failed --> cancelled : cancel

    running --> running : dispatch_uncertain / 标记派发状态，等待人工核查

    done --> [*]
    cancelled --> [*]
```

## 4. 迁移表

| # | 起点 | 事件 | 条件 | 终点 | 动作 |
|---|---|---|---|---|---|
| 1 | `[*]` | `create` | | `created` | 保存目标、执行者 agent 、验收标准、原会话 |
| 2 | `created` | `dispatch` | 派发前检查通过 | `running` | 先落库再发送任务；派不出去见第 6、7 行 |
| 3 | `created` | `cancel` | | `cancelled` | 记录撤销原因 |
| 4 | `running` | `report` | 结果非空，且派发轮次匹配 | `reported` | 保存结果，通知原会话 |
| 5 | `running` | `report_empty` | 结果为空 | `failed` | 记录“执行者 agent 返回空结果” |
| 6 | `running` | `dispatch_failed_async` | 明确未接单，或 A2A 远端终态 | `failed` | 停止轮询，通知调度员 agent |
| 7 | `running` | `cancel` | | `cancelled` | 停止轮询 |
| 8 | `reported` | `accept` | | `done` | 记录验收说明 |
| 9 | `reported` | `reject` | 打回后次数 < `maxRejects` | `rejected` | 记录原因，准备自动重派 |
| 10 | `reported` | `reject` | 打回后次数 >= `maxRejects` | `escalated` | 记录原因，询问顾问 agent |
| 11 | `reported` | `cancel` | | `cancelled` | 记录撤销原因 |
| 12 | `rejected` | `dispatch` | 自动重派，检查通过 | `running` | 派发轮次加一，带上打回原因 |
| 13 | `rejected` | `cancel` | | `cancelled` | 记录撤销原因 |
| 14 | `escalated` | `escalation_agent_decision` | 决策为 `retry` | `running` | 派发轮次加一，重派 |
| 15 | `escalated` | `escalation_agent_decision` | 决策为 `cancel` | `cancelled` | 记录决策 |
| 16 | `escalated` | `escalation_agent_decision` | 决策为 `need_user_decide`，或未配置顾问 agent ，或决策失败 | `need_user_decide` | 保存顾问 agent 意见，通知原会话 |
| 17 | `escalated` | `cancel` | | `cancelled` | 记录撤销原因 |
| 18 | `need_user_decide` | `user_decision` | 决策为 `retry`，且附有用户原话 | `running` | 派发轮次加一，重派 |
| 19 | `need_user_decide` | `user_decision` | 决策为 `accept`，且附有用户原话 | `done` | 记录决策 |
| 20 | `need_user_decide` | `user_decision` | 决策为 `cancel`，且附有用户原话 | `cancelled` | 记录决策 |
| 21 | `need_user_decide` | `cancel` | | `cancelled` | 记录撤销原因 |
| 22 | `failed` | `dispatch` | 通过派发前检查 | `running` | 派发轮次加一 |
| 23 | `failed` | `cancel` | | `cancelled` | 记录撤销原因 |

说明：`dispatch` 无论成功失败，都先把状态落为 `running` 再发送（先落库再派发，防崩溃丢数据）；派不出去时从 `running` 标 `failed`，不直接从 `created`/`rejected` 跳 `failed`。

## 5. 不迁移的情况

| 情况 | 当前状态 | 处理 |
|---|---|---|
| `dispatch_uncertain` | `running` | 只把派发状态标为 `uncertain`，不迁移，不自动重派 |
| 派发轮次或任务标识不匹配的迟到回调 | 任意 | 丢弃，不迁移 |
| 已取消后到达的结果 | `cancelled` | 丢弃，不迁移 |
| 在 `escalated`、`need_user_decide` 直接派发或验收 | 同左 | 拒绝，必须先提交决策 |
| 用户决策缺少原话 `userQuote` | `need_user_decide` | 拒绝，不迁移 |
| `escalation_notify_failed` | `need_user_decide` | 通知发送失败，记录后待人工核查，不迁移 |
| 超过 6 小时无结果 | `running` | 派发状态标为 `uncertain`，继续轮询，不迁移 |

## 6. 守卫

| 守卫 | 位置 | 规则 |
|---|---|---|
| 状态前置检查 | 每个入口 | 当前状态不在允许范围时抛错，不迁移 |
| 轮次匹配 | `matches` | 回调携带的派发轮次、消息标识、任务标识必须与当前记录一致 |
| 打回上限 | `reject` | 打回次数加一后与 `maxRejects` 比较，默认 2 |
| 决策校验 | `validateDecision` | 动作必须是枚举值，理由不能为空，不能带未知字段 |
| 用户原话 | `resolveUserDecision` | 用户决策必须附 `userQuote` |
| 顾问 agent 权限 | `validateDecision` / `decide` | 顾问 agent 不能提供 `criteria`；其 `assignee` 只是建议，即使 `autoAct` 也降级为需用户决策 |

## 7. 同一任务内的串行化

同一个任务的读改写按顺序执行。以下操作在锁内完成，远端调用在锁外进行：

- 状态变更与落库
- 派发前的轮次记录
- 决策的写入
- 台账同步结果的写入

## 8. 对应代码

| 内容 | 位置 |
|---|---|
| 允许的迁移 | `machine.mjs` 的 `TRANSITIONS` |
| 迁移入口 | `create`、`dispatch`、`completeReport`、`failDispatch`、`accept`、`reject`、`decide`、`cancel` |
| 回调匹配 | `matches` |
| 决策校验 | `validateDecision` |
| 回归测试 | `../test/machine.test.mjs`、`../test/reliability.test.mjs` |
