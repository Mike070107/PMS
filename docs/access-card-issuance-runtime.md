# 门禁卡发卡运行链路（2026-12-03）

> 记录本轮落地的节点留痕、离线自动重试和接口契约；现场验收与收费单联动见文末“未完成”。

## 1. 完整发卡顺序

1. **独立加密初始化助手**：空白卡 → 初始化卡。只写 1–15 扇区，0 扇区不动。
2. **PMS 发卡**：发卡工站识别实卡 → 校验必须是初始化卡 → `.80` 分配 ICNO 并查重 →
   写 only大铁门内容（跳过 0 扇区）→ 逐块回读 → `card_completed`。
3. **捷顺库登记**：`.80` 助手在 `SERIALIZABLE` 事务里写 `HR.Person` + `MC.CardInfo`，
   房号/序号和 IC 卡号（ICNO）一并落库，写后回读。
4. **二期门禁库**：仅 `phase2`，按楼栋路由 `mjsystem` / `iccard`，写 MDB 后回读。
5. **楼栋授权下发**：`.88` 网关逐栋调用控制器，只有收到真实回执才记 `controller_uploaded`。

一期只做 1–3，不写门禁库、不下发控制器。

## 2. 节点留痕（`access_card_issue_events`）

每次状态变化追加一行，不覆盖历史：

| step | 含义 |
|---|---|
| `created` | 建立发卡任务（张数、期数、门禁系统） |
| `card_write` | 识别、写卡、回读结果（成功/失败/重复卡） |
| `legacy_sync` | 捷顺库登记 |
| `access_db` | 门禁管理系统数据库写入 |
| `access_grant` | 楼栋授权下发/控制器回执 |
| `access_retry` | 操作员手动重试 |
| `access_retry_auto` | 门禁主板离线后的每小时自动重试 |

字段：`batchId`、`itemId`、`step`、`status`（succeeded/failed/waiting/started）、
`message`、`detail`、`createdAt`。`GET /access-card-issuance/batches/:id` 返回 `events`，
发卡页按时间线展示；只追加，重试不会抹掉上一次的失败证据。

## 3. 离线自动重试

- 触发条件：`accessStatus` 为 `needs_operator`/`waiting_retry`、卡片已完成，
  且 `controllerResults` 中至少一条 `deviceOffline === true`（门禁库已写、设备离线）。
- 动作：把该项置回 `pending` 交给 `.88` 网关重新领取，追加 `access_retry_auto` 节点记录。
- 节奏：服务端 `@Interval(3_600_000)`，即每 1 小时一次；已成功的楼栋不会重下，
  重复卡、标准写卡未知结果等人工项不自动重试。
- 页面：`GET /access-card-issuance/batches/pending` 返回待处理项（含 `offlineBuildings`、
  `nextRetryAt`、`lastAutoRetryAt`），邻居端「待处理」直接展示并引导回发卡页。

## 4. 办理记录与发卡批次

- 门禁卡收费完成时不再生成 `AC<时间戳>` 占位卡号，改为直接建立真实发卡批次，并把
  `snapshot.cardIssue = { batchId, quantity, error }` 写进收费单；收费成功后去发卡页放卡即可。
- 发卡路由未配置等建批次失败不阻断收费：`error` 写进办理记录，发卡页补办后重新建立。
- 写卡成功后由服务端登记真实 `access_cards`（cardNo=实卡 UID），商铺绑定和“在用门禁卡”查询
  使用真实卡号，不再依赖收费占位号。
- `GET /business/transaction-ledger` 对 `access_card` 行批量读取 `access_card_issue_events`，
  在 `detail.cardIssue.events` 返回每个节点的时间、状态和说明；邻居端「办理记录」详情
  直接渲染这条时间线。
