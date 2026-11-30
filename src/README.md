# 状态机流程

任务的状态转换全部由 `machine.mjs` 判定，模型只能调用工具触发动作。本文按代码描述实际行为。

## 一、角色与文件

| 角色 | 说明 |
|---|---|
| 总管 | 建单、派发、验收、向发起人汇报；结果回到建单时的原会话 |
| 承办人 | 接单干活，直接回复结果 |
| 决策者 | 打回超限后给出决定；可选，未配置时直接交用户 |
| 用户 | 任务无法决策时做最终决定 |

| 文件 | 职责 |
|---|---|
| `machine.mjs` | 状态转换、打回计数、升级判定、派发轮次 |
| `index.mjs` | 注册工具、通知原会话、每 60 秒巡检 |
| `a2a-dispatch.mjs` | 通过 A2A 发送任务、查询任务 |
| `poller.mjs` | 后台轮询，收口结果 |
| `config.mjs` | 配置校验、读取 agent 显示名 |

## 二、状态总览

主干只有一条线：

```
created ──派发──▶ running ──交活──▶ reported ──验收通过──▶ done
```

在 `reported` 处验收不通过，走分支：

```
                   打回次数未超限
                 ┌────────────────┐
                 ▼                │
              rejected ──自动重派──┤
                                running（回到主干，重新等交活）

                   打回次数达到上限
                 ┌────────────────┐
                 ▼                │
             escalated ──决策者──▶ retry ──▶ running
                                └▶ cancel ──▶ cancelled
                                └▶ 无法决策 ──▶ need_user_decide
                                                   ├─ retry ──▶ running
                                                   ├─ accept ──▶ done
                                                   └─ cancel ──▶ cancelled
```

异常出口：

```
派发明确失败 ──▶ failed ──重新派发──▶ running
任何未结束状态 ──smtask_cancel──▶ cancelled
```

两个终态：`done`、`cancelled`。其余状态都可以被取消。

完整的 21 条转换见[第八节](#八转换表)；每一步的细节见下面各节。

## 三、各状态含义

| 状态 | 含义 |
|---|---|
| `created` | 已建单，尚未派出 |
| `running` | 已派发或正在执行；是否接单看派发状态 |
| `reported` | 承办人已交活，等待总管验收 |
| `rejected` | 验收不通过，已打回；随即自动重派 |
| `escalated` | 打回超限，正在等决策者给意见 |
| `need_user_decide` | 需要用户决定下一步 |
| `failed` | 明确没有派出去，可重新派发 |
| `done` | 验收通过，任务完成 |
| `cancelled` | 已撤销，历史保留 |

## 四、主流程：一次正常的任务

```
用户在会话中下达任务
        │
        ▼
总管 smtask_create  ──▶  created
   填目标、承办人、验收标准
   同时记下「当前会话」，供结果回报
        │
        ▼
总管 smtask_dispatch ──▶ running（派发状态 sending）
        │
        │  A2A 发送，要求「接单即返回」
        ▼
   ┌────────────┐
   │ 承办人接单  │
   └────────────┘
        │
        ├── 明确未接单 ──────▶ failed ──▶ 通知总管「派活失败」
        │
        ├── 结果不确定 ──────▶ 仍是 running，派发状态标 uncertain
        │                     不自动重派，等人工核查
        │
        └── 已接单 ──▶ 派发状态 accepted，总管立即回执用户
                             │
                             │  后台开始轮询
                             ▼
                       承办人干活（可能很久）
                             │
                ┌────────────┼─────────────┐
                │ 交活       │ 失败         │ 超过 6 小时无结果
                ▼            ▼             ▼
            reported      failed      running + uncertain
                │
                │  结果落库后，向原会话投递「已交活」事件
                ▼
        总管被唤起 ──▶ smtask_status 读取完整结果
                             │
                  ┌──────────┴──────────┐
            验收通过                验收不通过
          smtask_accept         smtask_reject
                  │                     │
                  ▼                     ▼
                done              见下方「打回与升级」
```

**回执时机**：总管在确认接单后就可以回复用户，不必等承办人完成。

**回报时机**：承办人完成后，由插件通知总管所在的原会话；总管验收通过后才向用户汇报。

## 五、打回与升级

`maxRejects` 默认 2。计数在每次打回时加一，然后与上限比较。

```
reported ──smtask_reject──▶ 打回次数 +1
                                │
                ┌───────────────┴───────────────┐
             未超限                         达到上限
                │                               │
                ▼                               ▼
           rejected                       escalated
        记录原因，随即重派              询问决策者
                │
                ▼
           running
     带上打回原因重做，回到「等待交活」
```

达到上限后，由决策者给出决定：

```
escalated ──决策者──▶ retry ──▶ running（可换承办人）
                 ├─▶ cancel ──▶ cancelled
                 └─▶ 无法决策 ──▶ need_user_decide

未配置决策者、决策者调用失败或返回格式不合法，同样进入 need_user_decide。
```

要点：

- `rejected` 不会停留，同一次操作内就重派为 `running`。
- 重派会带上打回原因和上一次的交活内容。
- 决策者只能重试或取消；要改验收标准、或无法判断时，必须交用户。
- 决策者重试时可以换承办人，但不能改验收标准。
- 进入 `escalated` 或 `need_user_decide` 后，不能直接派发或验收，必须先提交决定。

## 六、用户决策

```
need_user_decide
        │
        │  总管把决策者意见和任务情况转达给用户，等用户回复
        ▼
总管 smtask_user_decision
   必须附上用户原话 userQuote，没有原话会被拒绝
        │
   ┌────┼─────────────┬──────────────┐
 retry  │          cancel│         accept│
   └────┴─────────────┴──────────────┘
        │              │              │
        ▼              ▼              ▼
    running       cancelled        done
  可换承办人；
  用户明确同意时可改验收标准
```

`userQuote` 只是审计依据，不等于身份认证。

## 七、取消与失败

**取消** `smtask_cancel`：除 `done`、`cancelled` 外的任何状态都可取消，进入 `cancelled`。

- 软取消只改本地状态并停止轮询，不保证中止远端承办人。
- 取消后到达的迟到结果会被丢弃，不会让任务复活。

**失败** `failed`：只在明确没有派出去时进入，例如派发前检查不通过、承办人明确拒绝。可以通过 `smtask_dispatch` 重新派发。

**结果不确定**：网络超时、响应异常等无法确认是否已接单的情况，任务保持 `running`，派发状态标为 `uncertain`，不会自动重派，等待人工核查。

## 八、转换表

行是当前状态，列是可以到达的状态。

| 当前状态 | 可到 | 触发动作 |
|---|---|---|
| `created` | `running` | 派发 |
| | `failed` | 明确派发失败 |
| | `cancelled` | 取消 |
| `running` | `reported` | 承办人交活 |
| | `failed` | 明确失败或交活为空 |
| | `cancelled` | 取消 |
| `reported` | `done` | 验收通过 |
| | `rejected` | 打回，随即自动重派 |
| | `escalated` | 打回达到上限 |
| | `cancelled` | 取消 |
| `rejected` | `running` | 自动重派 |
| | `failed` | 重派明确失败 |
| | `cancelled` | 取消 |
| `escalated` | `running` | 决策者决定重试 |
| | `need_user_decide` | 决策者无法决定或未配置 |
| | `cancelled` | 决策者决定取消，或用户撤销 |
| `need_user_decide` | `running` | 用户决定重试 |
| | `done` | 用户决定接受 |
| | `cancelled` | 用户决定取消，或撤销 |
| `failed` | `running` | 重新派发 |
| | `cancelled` | 取消 |
| `done` | 无 | 终态 |
| `cancelled` | 无 | 终态 |

## 九、后台保障

- **轮询间隔**：首次约 3 秒，前 2 分钟每 10 秒，2 到 10 分钟每 30 秒，之后每 2 分钟。
- **巡检**：每 60 秒检查一次，重新挂接漏掉跟踪的运行中任务，标记缺少通知记录的任务。
- **通知记录单独保存**：承办人交活、总管被唤起、渠道确认送达是三件不同的事，分别记录。
- **台账同步失败不影响任务**：状态机是权威，同步结果单独记录，失败不回滚任务状态。

## 十、相关文件

- 配置项与工具列表：根目录 `README.md`
- 配置结构定义：根目录 `openclaw.plugin.json`
- 各转换的回归测试：`test/machine.test.mjs`、`test/reliability.test.mjs`
