# 观众统计接口

统计接口用于礼物榜、弹幕榜、用户详情及直播场次。走现有 `/api/` 登录网关，前端无需加载全部消息；桌面版与容器版使用同一组 C++ 接口。仅统计本系统保存的抖音记录，不代表平台全量数据或实际付款金额。

前端入口位于单个直播间内的“本房间排行榜”，提供弹幕榜、礼物榜及今天／近 7 天／全部已采集记录筛选。所有榜单请求明确携带当前 `room`，不展示跨房间排名；切换房间重置榜单状态。点“本房间记录”查询该用户在相同房间、时间范围和快照内的全部行为，返回后保留榜单位置。刷新榜单才获取新快照，翻页期间不自动重排。

## 路由

| GET 路径 | 用途 |
| --- | --- |
| `/api/analytics/chat-ranking` | 按发言条数降序排列的用户榜 |
| `/api/analytics/gift-ranking` | 按已知礼物价值或数量降序排列的用户榜 |
| `/api/analytics/users/{uid}/summary` | 一个用户在筛选范围内的统计摘要 |
| `/api/analytics/users/{uid}/rooms` | 一个用户在各直播间的统计，按最近出现时间倒序分页 |
| `/api/messages/search` | 既有消息查询，增加时间及统计快照筛选、礼物统计增量 |
| `/api/rooms/{live_id}/sessions` | 单个直播间的场次列表及每场统计，见“场次统计” |

### 通用统计参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `room` | 全部抖音直播间 | 直播间号（数字或字母数字）；已暂停或从列表移除的房间仍可查询 |
| `from_ms` | 无下界 | UTC Unix 毫秒时间戳，包含此时刻 |
| `to_ms` | 无上界 | UTC Unix 毫秒时间戳，不包含此时刻；必须大于 `from_ms` |
| `as_of_seq` | 请求时最新入库序号 | 非负十进制字符串；后续翻页及明细沿用响应中的值，排除快照之后入库的消息 |
| `limit` | 50 | 1–100，榜单和用户房间列表分页大小 |
| `offset` | 0 | 0–1000000，榜单和用户房间列表分页偏移 |
| `sort` | `value` | 礼物榜支持 `value`、`quantity`；其余接口排序固定 |

省略时间上下界查询全部已采集历史。“今天”“近 7 天”的边界由前端根据用户时区计算。接口不将一次采集连接解释为一场直播。非法数字、逆序时间范围及未知统计参数返回 HTTP 400。用户无记录返回零统计／空列表。

### 礼物榜响应示例

```json
{
  "items": [{
    "rank": 1,
    "user_id": "9007199254740993",
    "user_name": "示例用户",
    "user_level": 32,
    "chat_count": "3",
    "gift_quantity": "9",
    "known_gift_value": "70",
    "unknown_price_quantity": "2",
    "value_complete": false,
    "last_seen_at_ms": 1788885600000
  }],
  "total": "1",
  "next_offset": null,
  "sort": "value",
  "meta": {
    "as_of_seq": "12345",
    "room": null,
    "from_ms": null,
    "to_ms": null,
    "time_basis": "event_timestamp",
    "time_range": "[from_ms,to_ms)",
    "coverage": "collected_events_only",
    "value_unit": "diamond",
    "value_basis": "reported_gift_unit_price",
    "chat_types": ["chat", "emoji", "screen_chat"],
    "unattributed_event_count": "0"
  }
}
```

数量、金额及 `total` 使用十进制字符串，UID 和序号也使用字符串，防止 JavaScript 整数精度丢失。金额乘积及累加使用任意精度整数。`rank`、`next_offset`、等级和毫秒时间戳使用 JSON 数字。`rank` 是连续名次；弹幕并列按 UID 升序，礼物价值并列先按数量降序，再按 UID 升序。

弹幕榜使用相同响应结构，`sort` 为 `chat_count`。两个榜单都返回当前范围内该用户的弹幕及礼物指标。无有效 UID 的记录不参与用户排名，`unattributed_event_count` 披露相应类别中无法归属用户的记录数。

用户摘要额外包含 `event_count`、`first_seen_at_ms`、`last_seen_at_ms`、`room_count`；空历史的时间为 null。`event_count` 是可展示的投递记录数，包含礼物连送过程，不能当作逻辑送礼次数。昵称及财富等级是筛选范围内按事件时间最近的一次观测值，缺失等级为 null。用户房间列表的每项包含上述指标、`live_id`、该房间最近观测的昵称和 `fans_club`；粉丝团信息不会合并成一个全局等级。

## 统计口径

- 弹幕只计 `chat`、`emoji` 和 `screen_chat`（醒目留言）。点赞、进场、礼物、通知及暂未确认的特殊聊天类型不计入；相同内容但不同消息 ID 的真实发言各计一次。
- 礼物按房间、送礼人、礼物、平台 groupId 与接收者确认连送身份，不依赖礼物属性中的 `combo` 开关。缺少接收者时仅匹配唯一兼容组，存在歧义则独立保留；不同 groupId 不会因时间接近而合并。统计表按每组累计数量的历史最大值计算增量，再按时间筛选。累计 `1 → 2 → 5 → 5` 对应 `1、1、3、0`；乱序回退及结束帧不会额外增加数量。
- 时间使用记录的 `timestamp`，缺失时退回接收时间或入库时间。跨边界累计增量归到观测到该增量的消息时间；监控缺口中每件礼物的真实发生时刻无法恢复。
- 价值为本次数量增量乘以消息中的 `GiftStruct.diamondCount`，单位 `diamond`。它是协议报告的礼物单位价值，不直接推算人民币、付款金额或主播收入。
- 未携带价格为未知，明确携带 0 才是已知零价值。未知价格数量进入 `unknown_price_quantity`，`known_gift_value` 只累加有价格的部分。价格缺失不会通过当天价格表或另一个礼物组推断；后续消息补出价格也不会反向改写已冻结的统计事实。
- 同一连送过程中不同消息报告的价格各自保留。仅已确认组可以合并；无法确认的组仍保留独立记录，不能承诺未确认组也已完全去重。
- 重复事件和重复帧不增加统计；历史重放已有事件不重复累计。暂停、移除监控房间、重启进程不会清空统计。

每次投递保留实际报告的数量、价格、时间和用户资料。连送展示使用独立的 `event_presentations` 覆盖字段与 `message_views`，可以保持最大数量、终态和已知展示价格；这些展示值不进入统计事实。WebSocket 继续发送合并展示更新，`view=events` 查询每次投递的事实。

隔离重放成功恢复 `parse_error` 占位时，会在同一事务中替换失败内容与详情、恢复业务统计，并分配新的投递序号；客户端从旧失败游标之后仍能收到恢复消息。事件身份与帧收据保持不变，重复重放不会再次计数或移动游标。

## 与历史明细联动

从榜单拿到 UID 和 `meta.as_of_seq`，使用相同的 `room/from_ms/to_ms` 查询，例如：

```text
GET /api/messages/search?user_id=9007199254740993&type=gift&view=events&from_ms=1788796800000&to_ms=1788883200000&as_of_seq=12345
```

每条礼物记录增加：

```json
{"gift_statistics":{"quantity_delta":"3","unit_price":10,"value_delta":"30"}}
```

逐页累加 `quantity_delta` 和非 null 的 `value_delta` 可以核对榜单。数量增量为 0 的结束帧仍保留在历史里。未知价格的 `unit_price`、`value_delta` 为 null。沿用原有 `before` 游标分页。

历史明细使用这些字段显示“本次新增”的数量和价值，并单独保留“上报数量”。例如上报累计从 9 增至 10，显示本次新增 ×1、上报数量 ×10；重复或回退帧显示“本次未新增”，不重复计入榜单。实时消息和合并视图继续展示整组累计数量。

带 `as_of_seq` 的明细必须使用 `view=events`，否则返回 400；合并展示表只保留连送的最新状态，无法还原任意旧快照。查询弹幕榜明细时，既有 `type=chat` 还会包含特殊聊天类型，客户端须按统计返回的 `meta.chat_types` 筛选，或分别使用 `method=WebcastChatMessage` 和对应表情方法查询。

## 场次统计

抖音每次开播分配新的房间 ID，房间 ID 变化是权威的场次边界；下播控制消息与房间元数据轮询补充结束时刻，事件活动推断开始时刻。采集器的 `session_id` 描述采集任务，不代表场次。仅来源为抖音的房间产生场次；演示房间与隔离重放不创建或修改场次。

`GET /api/rooms/{live_id}/sessions` 返回该房间场次列表，按开始时间倒序分页。参数只有 `limit`（默认 20，1–100）和 `offset`（默认 0，0–1000000）；其他查询参数返回 HTTP 400。响应示例：

```json
{
  "items": [{
    "id": 3,
    "room_id": "938471234567",
    "started_at_ms": 1788885600000,
    "ended_at_ms": 1788892800000,
    "status": "ended",
    "start_source": "metadata_live",
    "end_source": "control_message",
    "stats": {
      "chat_count": "120",
      "gift_events": "9",
      "gift_quantity": "15",
      "known_gift_value": "70",
      "unknown_price_quantity": "2",
      "value_complete": false,
      "like_count": "3400",
      "enter_count": "800",
      "peak_online": 156
    }
  }],
  "total": "3",
  "next_offset": null,
  "meta": {
    "as_of_seq": "12345",
    "room": "111",
    "time_basis": "event_timestamp",
    "time_range": "[started_at_ms,ended_at_ms)",
    "coverage": "collected_events_only",
    "value_unit": "diamond",
    "value_basis": "reported_gift_unit_price",
    "session_basis": "observed_broadcast_boundaries",
    "chat_types": ["chat", "emoji", "screen_chat"]
  }
}
```

- 场次边界：房间 ID 变化关闭上一场并开启新一场（`room_id_change`）；下播控制消息（`control_message`，历史记录退回文本标签识别）和元数据离线轮询（`metadata_offline`）关闭当前场；任何事件活动（`activity`）或元数据在播轮询（`metadata_live`）开启新场。结束时刻不早于开始时刻。
- 下播后的尾部消息（在线人数更新、迟到投递等）在 30 分钟冷却期内并入已结束的场次，统计窗口顺延覆盖这些记录，不再误记为一场短暂直播；超过冷却期的同房间活动仍会开启新场，兜底房间 ID 缺失的异常情况。
- 元数据轮询离线后短时间内重新报在播、且官方开播时间未变时，判定为轮询抖动并重开原场次；官方开播时间晚于上次结束才视为真正的新一场。早于或等于上次结束的开播时间属于过期证据，不作为新场次的开始时刻。
- 开始时刻优先采用官方开播时间（与观测时刻相差 12 小时内才采信），否则为首次观测到该场的事件时间；历史回填以该房间 ID 首条已采集记录为准。
- `stats` 在与排行榜相同的统计事实表上按 `[started_at_ms, ended_at_ms)` 窗口聚合，口径、任意精度金额和快照（`meta.as_of_seq`）与排行榜一致。`gift_events` 是礼物投递记录数（含连送过程），`gift_quantity` 是统计增量合计；`peak_online` 是该场观测到的最高在线人数。
- 进行中的场次 `ended_at_ms` 为 null、`status` 为 `live`，统计窗口无上界，随采集继续增长；已结束场次为 `ended`。
- 采集缺口内发生的下播与复播无法观测，会并入同一场；接口不承诺还原监控缺口中的真实场次数量。

首次启动新版本时，`analytics_v2_session_metrics` 迁移为统计事实表补充点赞列并回填历史点赞，`live_sessions_v1` 迁移按入库顺序回放消息日志重建历史场次；房间当前未在采集时，其最后一场按最后一条记录时间关闭。`analytics_v3_screen_chat` 迁移把历史醒目留言重新归类为弹幕。`live_sessions_v2` 迁移合并首个场次版本误记的同房间相邻幻影场次，统计随窗口自动重新聚合。各迁移均在单个事务内完成，失败回滚，重复启动不重复执行。

## 数据维护与性能

### 房间监控生命周期

| 方法和路径 | 行为 |
| --- | --- |
| `POST /api/rooms`，请求体 `{"live_id":"111"}` | 添加或恢复采集；显式重新添加已移除的房间，返回 HTTP 202 |
| `DELETE /api/rooms/{live_id}` | 保持原有暂停语义：停止采集，房间仍在监控列表中 |
| `POST /api/rooms/{live_id}/remove` | 从监控列表移除并停止采集，返回 HTTP 200 和 `{"live_id":"111","status":"removed"}` |

移除接口不需要请求体，支持数字或字母数字直播间号及 `demo`，经过与其他 `/api/` 接口相同的登录网关。重复移除已移除的房间成功且不重复递增目标版本；从未添加的 ID 返回 HTTP 404，不创建房间。`GET /api/rooms` 和 `/internal/targets` 不再返回已移除的房间，采集器在下一次目标同步时关闭对应连接；正常同步间隔为 2 秒。

移除只影响监控列表与采集意图，保留历史消息、原始消息详情、统计、房间元数据和已保存的房间 Cookie 配置。历史查询和统计仍包含这些已保存记录。`room_removals` 保存持久化移除标记，不删除作为历史查询关联维度的 `rooms` 行。移除与禁用、版本递增在同一事务完成，重启后仍保持移除状态。

重新添加相同 ID 会在同一事务中清除移除标记并递增原有目标版本，继续使用历史记录和统计。延迟到达的暂停请求不能清除移除标记；旧版本状态、心跳和元数据不能改变移除后或重新添加后的连接状态。已写入缓冲的消息仍可靠落入历史，不会让房间重新出现在监控列表中。移除不提供清空历史数据功能。

### 历史连送分组修复

v2.1.2 及更早版本可能将 `combo=false` 的同组累计礼物拆成独立送礼，导致 `1 → 2 → … → 10` 被计为 55 个。升级后新消息使用正确身份，已有错误历史需要离线修复，不能仅靠更新程序消除。

先停止程序。在 Windows 便携版目录打开 PowerShell：

```powershell
$env:DATABASE_PATH = (Resolve-Path '.\data\pipeline.db').Path
.\bin\douyin-pipeline.exe --repair-gift-groups
# 查看预览报告，应用修复：
.\bin\douyin-pipeline.exe --repair-gift-groups --apply
```

Docker 部署请先停止采集和后端写入，使用同一数据库离线运行 `douyin-pipeline --repair-gift-groups`；`DATABASE_PATH` 指向实际数据库。默认只读预览，加 `--apply` 后才写入。应用前在数据库旁创建 `数据库名.before-gift-groups-…/` 完整备份，路径见报告的 `backup`。

仅合并原始载荷与身份证据完整的组，同步历史统计增量、合并展示与房间计数；原始投递数量、单价、时间、事件 ID/序号、用户资料和消息详情保留。全组没有接收者时保留最早的展示身份；存在多个接收者且部分记录缺失接收者时整组跳过。重复执行幂等，应用失败整笔回滚。

查看 `changed_groups`、`gift_quantity_delta`、`skipped_groups` 和 `skip_reasons`。`failed=0` 不代表被跳过的历史也已修好。`stored_count_mismatch` 表示旧数量事实与载荷不一致，应先用下述 `--repair-gift-facts` 检查；其他缺证据、身份冲突或统计不一致的组保持原状。

### 历史数量、价格与时间事实修复

若旧版本已将展示价格或时间写入礼物历史，升级只防止新记录继续受影响，不自动改写旧数据。停止程序后，设置 `DATABASE_PATH` 指向数据库，运行 `douyin-pipeline --repair-gift-facts` 只读预览；确认报告后加 `--apply` 执行。写入前会在数据库旁创建 `数据库名.before-gift-facts-…/` 备份目录，报告的 `backup` 为完整备份路径。

此命令只修复具有完整原始载荷、身份与统计依据的整个礼物组，恢复单价（区分缺价和零价）、实际消息时间与原始累计数量，并同步该组统计增量。已有用户/粉丝团资料、合并展示、事件 ID/序号、收据及房间计数保留。证据缺失或冲突的组保持原状，在 `skipped_groups`、`skipped_events`、`skip_reasons` 中列出；请检查这些字段，不能把 `failed=0` 当作所有历史都已修复。应用失败整笔回滚，重复执行幂等。

`analytics_events` 是独立的统计事实表，`analytics_gift_groups` 保存连送计数高水位。新消息与统计事实在同一事务内提交；时间、房间、UID 均有查询索引。

首次启动新后端会在一个事务中按入库顺序回填历史，成功后记录 `analytics_v1` 迁移标记。历史价格优先读取已有事件字段，其次读取保存详情中的 `decoded.gift.diamondCount`；没有依据时保持未知。不会改写原始消息、详情、房间计数或消费游标。迁移失败整笔回滚，重复启动不重复回填。

当前实现按条件聚合事实表，没有缓存完整排行榜或额外的日汇总表；查询期间使用现有 Store 锁。数据量很大时，首次回填及全历史排行会变慢，应根据实际规模再引入独立读取连接和统计缓存。协议重解析若改变事件类型或用户身份，需要后续版本显式升级统计投影；普通通知文案修复不影响金额和弹幕口径。

排行榜先完成用户汇总和分页，再按用户／时间索引查询当页资料。不要将覆盖整个时间范围的用户资料窗口与汇总结果直接关联：带时间筛选时 SQLite 可能反复执行汇总，阻塞同一 Store 的其他请求。Windows CTest 的 `analytics_responsiveness` 使用 6,000 条记录、2,000 位用户检查真实 HTTP 排行榜与并发健康请求，包含时间范围和翻页场景。
