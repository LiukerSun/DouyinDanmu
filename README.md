# DouyinDanmu

用于采集、保存和查看多个抖音直播间消息的本地监控工作台，提供 Windows 便携版和 Docker Compose 两种运行方式。

<p align="center">
  <a href="https://github.com/LiukerSun/DouyinDanmu/releases/latest">下载 Windows 便携版</a> ·
  <a href="#界面预览">界面预览</a> ·
  <a href="#windows-便携版">快速开始</a> ·
  <a href="#docker-compose">Docker 部署</a> ·
  <a href="#websocket-接入">WebSocket 接入</a>
</p>

[![DouyinDanmu 实时互动界面：直播间指标、弹幕、礼物与观众互动](assets/screenshots/live-messages.jpg)](assets/screenshots/live-messages.jpg)

<p align="center"><sub>实时查看弹幕、礼物与观众互动。截图来自当前 Web 工作台，房间、用户和消息均为虚构演示数据。</sub></p>

## 功能

- 管理多个直播间，支持搜索、排序、批量启停和独立采集状态。
- 展示弹幕、礼物、关注、分享、进场、点赞、粉丝团和已识别的直播通知。
- 查看主播资料、在线人数、在线观众贡献榜、累计互动指标、用户记录及历史消息。
- 按每次开播划分直播场次，统计每场收入钻石、峰值观看、弹幕与礼物数量。
- 软件内显示版本号、更新记录与 GitHub 新版本提示；Windows 便携版支持用户点击后下载、校验并重启更新，保留账号、配置和采集数据。
- 按直播间配置 Cookie，使用管理员账号登录工作台。
- 使用 C++ / Protobuf 解析消息，将事件、原始载荷和解析详情持久化到 SQLite。
- 采集数据先写本地缓冲，确认入库后回收；支持重试、去重和断线后的增量订阅。
- 每个直播间使用独立的逻辑 WebSocket channel 和恢复游标。
- 普通模式展示观众行为和房间状态；debug 模式提供协议详情与未知字段结构分析。

最新字段扩展、无 schema 候选解释及历史详情重解析方式见 [Protobuf 解析说明](backend/proto/README.md)。

进入单个直播间后，点击“本房间排行榜”查看弹幕榜和礼物榜，按今天、近 7 天或全部已采集记录筛选；榜单和用户明细均限定在该房间。切换到“直播场次”按每次开播查看场次列表（开播时间、状态、收入钻石、峰值观看），场次详情内含弹幕记录、礼物记录与贡献榜。参数、统计口径、场次划分和历史回填说明见 [观众统计接口](backend/pipeline/analytics-api.md)。

“在线观众榜”展示平台下发的当前贡献榜，默认前 10 位，可选择 20 / 50 / 100 位或自定义 1–100 位，按账号在当前浏览器保存偏好。榜单可滚动、收起，贡献缺失时显示“未提供”，匿名贡献显示“未公开”；数值及文字沿用平台提供的内容。设置人数是展示上限，实际人数取决于平台下发，配置 Cookie 也不能保证获得完整名单或贡献值。实现和验证说明见 [在线观众榜开发设计](docs/audience-ranking.md)。

## 界面预览

从多房间总览进入单个直播间，再到跨房间的历史记录查询。点击截图可查看原图。

<table>
  <tr>
    <th width="50%">多房间监控</th>
    <th width="50%">信息汇总与历史检索</th>
  </tr>
  <tr>
    <td><a href="assets/screenshots/overview.jpg"><img src="assets/screenshots/overview.jpg" alt="多房间监控总览：采集状态、在线人数、弹幕和礼物统计" width="100%" /></a></td>
    <td><a href="assets/screenshots/message-archive.jpg"><img src="assets/screenshots/message-archive.jpg" alt="信息汇总：跨房间查看历史消息，按直播间、消息类型、财富等级和粉丝等级筛选" width="100%" /></a></td>
  </tr>
  <tr>
    <td>集中查看各房间状态与互动指标，支持搜索、排序、重点关注和批量管理。</td>
    <td>汇总多个直播间的行为记录，支持关键词、消息类型、等级筛选及用户记录查询。</td>
  </tr>
</table>

## Windows 便携版

[下载 v2.7.3 Windows 便携包](https://github.com/LiukerSun/DouyinDanmu/releases/download/v2.7.3/DouyinDanmu-win-x64-portable.zip) · [SHA256 校验文件](https://github.com/LiukerSun/DouyinDanmu/releases/download/v2.7.3/DouyinDanmu-win-x64-portable.zip.sha256) · [Release 页面](https://github.com/LiukerSun/DouyinDanmu/releases/tag/v2.7.3)

系统要求：**Windows 10（1903 或更新版本）/ Windows 11，x64**。运行环境已包含在发布包中，无需安装 Docker、Node.js、数据库或编译器。

1. 将 ZIP 完整解压到有写入权限的目录。
2. 双击 `start.cmd`，浏览器会打开 [本地工作台](http://localhost:3000)。如果默认端口 `3000` 不可用，启动器会自动选择可用端口，并在窗口中显示实际地址。
3. 首次访问创建管理员账号，然后添加直播间号或直播链接。

登录后会自动检查 GitHub 的最新正式 Release，也可以在版本号旁手动检查。发现新版后可前往 GitHub；支持一键更新的便携版还可选择“下载并重启更新”。下载和校验在后台完成，切换版本时短暂停止采集，重新启动后需重新登录。

一键更新将完整程序包存放在 `.versions/`，启动器通过 `.updates/active-version` 选择运行版本；原安装目录的整个 `data/` 与 `logs/` 保持原位，包括数据库及 WAL、账号、Cookie、直播间配置和待投递日志。校验失败不会切换版本。请继续通过原目录的 `start.cmd` / `DouyinDanmu.exe` 启动，不要单独运行 `.versions` 内的启动器；旧程序目录会保留，不能在新版已迁移数据库后直接切回旧版。

Docker 部署提供版本提醒和 GitHub 入口，更新仍由部署者重新构建/启动容器并保留数据卷。没有安装此更新功能的旧便携版，需要先手动升级一次；后续不兼容启动器协议的发布也会要求手动更新。

“暂停”保留房间卡片，方便随时启动；“删除”在确认后停止采集并移出监控列表，支持单个或批量操作。删除保留历史记录和房间配置，重新添加相同房间号可继续使用。

v2.1.3 修复礼物连送重复计数与明细显示：同组累计 1～10 只计 10 个，明细分别显示本次新增和原始上报数量。已有错误历史请按 [历史连送分组修复](backend/pipeline/analytics-api.md#历史连送分组修复) 停机预览、备份并修复。

请从解压后的目录运行，保留包内的 `app`、`bin`、`runtime` 和 `web` 目录。首次启动无需下载运行依赖，采集直播需要联网。

| 命令 | 用途 |
| --- | --- |
| `start.cmd` | 普通模式启动并打开网页 |
| `start-debug.cmd` | 开启协议诊断 |
| `stop.cmd` | 停止程序，保留数据 |
| `start.cmd --port 3001` | 指定网页端口 |
| `start.cmd --no-browser` | 启动服务，不自动打开浏览器 |

Windows 便携版 v2.7.3 起会显示任务栏运行窗口。最小化后，服务继续运行，双击系统托盘图标可恢复窗口，右键可打开工作台或退出。关闭运行窗口会停止服务。同一解压目录只能运行一个实例，服务仅监听本机地址。

## Docker Compose

需要 Docker Engine / Docker Desktop 和 Docker Compose。Windows 的 Docker Desktop 应使用 Linux containers。在仓库根目录运行：

```bash
docker compose up -d --build
```

启动后访问 [本地工作台](http://localhost:3000)，创建管理员账号并添加直播间。

```bash
# 查看服务状态
docker compose ps

# 停止服务，保留数据
docker compose stop

# 恢复服务
docker compose up -d
```

开启协议诊断：

```bash
docker compose -f compose.yaml -f compose.debug.yaml up -d --build
```

恢复普通模式：

```bash
docker compose -f compose.yaml up -d
```

Windows 也可使用 `./start.ps1 -DebugMode` 或 `./start.ps1`。切换模式后刷新页面。

Compose 包含网页入口、登录服务、采集器、C++ 后端、RabbitMQ 和 Redis，默认向本机开放网页端口 `3000` 和 RabbitMQ 管理端口 `15673`。便携版使用本地投递与 SQLite 统计，不需要这些外部服务。

## Cookie 管理

1. 打开侧栏「Cookie 管理」，点击「添加 Cookie」。填写账号名称，粘贴自己已登录的抖音 Cookie 请求头值，点击「保存并检测」。
2. 在「添加直播间」中选择采集账号。批量添加时，所有新增或恢复的房间使用所选账号，已监控房间保持不变。默认沿用原配置，新房间默认使用游客身份。
3. 在房间采集配置中选择其他账号，点击「应用账号并重连」。解除绑定后恢复房间原有的独立 Cookie，未配置时使用游客身份。独立 Cookie 也可点击「检测当前登录」。
4. 在「Cookie 管理」表格中可按账号名、主播或房间号搜索，按登录状态与绑定状态筛选，点击列名排序。每页可显示 10、20、50 或 100 个账号。每行可重新检测、改名或替换 Cookie。替换后关联的监控房间自动重连。删除账号前，请点击「绑定房间」列中的数量并解除所有绑定。移出监控列表会保留绑定。

保存新凭据和手动检测时，采集服务向抖音个人资料接口请求当前登录状态。结果只代表检测时刻。登录失效时请重新登录并替换 Cookie。超时、访问受限或响应不明确时显示「无法确认」，不会自动切换账号。登录有效也不保证平台下发所有直播消息。

账号库保存在采集服务的 `data/config/rooms/cookie-library.json`，Docker 对应 `collector-data` 数据卷。Cookie 以明文保存在本机，管理接口不回显内容。请限制数据目录与备份的访问权限。

## 数据与备份

便携版的数据保存在解压目录下：

| 路径 | 内容 |
| --- | --- |
| `data/pipeline.db` | 房间、消息、统计和解析详情 |
| `data/auth/` | 管理员账号资料 |
| `data/config/rooms/` | 每个直播间的 Cookie 配置 |
| `data/spool/` | 待确认入库的采集缓冲 |
| `data/spool/quarantine/` | 中断写入后无法完整恢复的文件；独立保留，不占活动采集缓冲配额 |
| `data/.runtime/` | 运行锁及本机控制信息 |
| `logs/` | 运行日志 |

备份或升级前先停止程序，再复制**整个 `data/` 目录**。升级时，将备份的数据目录放入新版解压目录后启动。不要只复制正在使用的 SQLite 文件，运行期间可能同时存在 WAL/SHM 文件。

Docker 使用 `backend-data`、`collector-data`、`auth-data` 和 `rabbit-data` 命名卷。备份前停止 Compose 服务，并备份这些卷；实际卷名带有 Compose 项目前缀。`docker compose down -v` 会删除命名卷中的数据，不应作为普通停机命令。

Cookie、账号资料、数据库和日志可能包含私人信息，请保存在受控目录中，不要提交到源码仓库或加入分发包。Docker 与便携版的数据不会自动迁移。

缓冲写满时，房间会通过独立心跳显示“缓冲已满”；投递恢复后自动继续采集。无法恢复的临时文件保留在上述隔离目录，数量与体积显示在“服务运行状态”，维护时可随整个数据目录备份检查。旧版本礼物统计若受展示价格或时间影响，可使用默认只读、执行前备份的 [`--repair-gift-facts` 维护命令](backend/pipeline/analytics-api.md#数据维护与性能)。

## WebSocket 接入

入口为 `ws://localhost:3000/ws`，需要有效的工作台登录会话。通过 HTTPS 部署时使用 `wss://`。同源浏览器会自动携带会话 Cookie。

**每个直播间按 `live_id` 建立独立逻辑 channel。** 一条 WebSocket 最多订阅 32 个直播间，每间房分别维护游标；退订一个房间不影响其他订阅。

以下示例在已登录工作台的同源页面运行，将 `liveId` 替换为已添加的直播间号：

```javascript
const liveId = '123456789';
const response = await fetch(`/api/rooms/${liveId}/snapshot`);
if (!response.ok) throw new Error('读取房间快照失败');
const snapshot = await response.json();
let cursor = snapshot.through_seq;
// 使用 snapshot.events 和 snapshot.state_events 初始化界面。
const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
const socket = new WebSocket(`${scheme}//${location.host}/ws`);

socket.addEventListener('open', () => {
  socket.send(JSON.stringify({
    action: 'subscribe', live_id: liveId, after_seq: cursor,
  }));
});
socket.addEventListener('message', ({ data }) => {
  const batch = JSON.parse(data);
  if (batch.type !== 'event_batch' || batch.live_id !== liveId) return;
  console.log(batch.events, batch.state_events);
  cursor = batch.through_seq;
});
// 退订：socket.send(JSON.stringify({ action: 'unsubscribe', live_id: liveId }));
```

服务端通过 `subscribed` 确认订阅，通过 `event_batch` 返回增量。`events` 用于行为展示，`state_events` 用于更新房间指标。每次处理完批次后都应保存 `through_seq`，即使该批没有展示消息；重连后用保存的游标再次订阅。UID 和游标使用字符串，避免 64 位整数精度丢失。

## 多房间采集

采集器为每个直播间维持独立 WebSocket，采集帧先异步写入本地 spool，再按房间保序、跨房间并发投递。便携版把同一批帧合并发往后端；Docker 版继续走 RabbitMQ。程序没有房间数量硬上限，默认参数面向单机数十路房间：

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `MAX_SPOOL_BYTES` | `536870912` | 全部房间共享的待投递缓冲上限，默认 512 MiB |
| `MAX_ROOM_SPOOL_BYTES` | `33554432` | 单个房间的缓冲上限，默认 32 MiB；超限只让该房间等待投递 |
| `MAX_PENDING_BYTES` | `8388608` | 单房间尚未落盘的内存队列上限；达到后暂停该房间的上游读取 |
| `SPOOL_COMMIT_MS` | `50` | 一个采集段最长等待时间；多个房间的帧合并为一段落盘并只做一次 `fsync` |
| `SPOOL_SEGMENT_BYTES` | `8388608` | 单个采集段的最大负载字节数，默认 8 MiB |
| `DELIVERY_CONCURRENCY` | `8` | 跨房间并发投递数 |
| `LOCAL_BATCH_FRAMES` | `64` | 便携版单次 HTTP 提交的最大帧数 |
| `UPSTREAM_IDLE_MS` | `600000` | 连接可用但长时间无业务消息时重连，默认 10 分钟；`0` 关闭 |
| `ROOM_START_CONCURRENCY` | `4` | 新增房间时的并发启动数 |
| `ROOM_START_STAGGER_MS` | `250` | 每批房间启动的错峰间隔 |

同一出口 IP 和同一抖音账号同时监听大量房间仍会触发平台风控。风控可能让连接只剩心跳，采集器会在 `UPSTREAM_IDLE_MS` 后主动重连；要减少触发概率，应为每个房间配置独立 Cookie，并把房间分散到不同网络出口。

## 从源码构建

Docker 方式使用前述 `docker compose up -d --build`，构建入口位于 [`docker/`](docker)。

构建 Windows 便携包需要 Windows x64、PowerShell、MinGW-w64 UCRT（`gcc`、`g++`、`windres`）、CMake 3.20+ 和 Ninja，并将工具加入 PATH。在仓库根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File portable/build-windows.ps1
```

[`portable/build-windows.ps1`](portable/build-windows.ps1) 下载并校验固定版本 Node.js，编译后端、启动器与前端，生成 ZIP 和校验文件。构建需要联网，输出位于 `release/`。可通过 `-OutputDirectory` 指定尚不存在的输出目录，通过 `-Jobs` 指定编译并行数。

应用版本只维护源码根目录 `VERSION`，后端、Windows 文件属性、便携包与更新检查都读取它。`node portable/version.cjs check` 验证当前版本；使用 `patch`、`minor`、`major` 或明确版本号（如 `node portable/version.cjs 2.6.0`）递增版本并创建更新记录条目，发布前补全 `CHANGELOG.md`。

### GitHub Actions 自动发布

推送到 `master` 或手动运行 [Windows x64 portable](https://github.com/LiukerSun/DouyinDanmu/actions/workflows/windows-x64.yml) 会构建并测试便携包，产物保留 14 天。只有推送形如 `v2.8.1` 的正式版本标签才会自动发布。请先提交并推送版本号、更新记录和待发布的代码，再在该提交上执行：

```bash
tag="v$(node portable/version.cjs check)" && git tag "$tag" && git push origin "refs/tags/$tag"
```

标签必须与 `VERSION` 一致，且版本高于当前 Latest。Windows 测试和验收通过后，发布任务校验 ZIP 的 SHA256 和包内版本，从包内 `CHANGELOG.md` 提取该版本的更新说明。缺少说明或仍有占位文字时停止发布。成功后自动创建正式 GitHub Release，上传 `DouyinDanmu-win-x64-portable.zip` 和同名 `.sha256` 文件，并标记为 Latest。

程序跳过草稿、预发布和旧版本；一键更新要求 GitHub 提供的 SHA256、包内逐文件 manifest、`VERSION` 与 `update.json` 均通过校验。只有 Git 标签而没有 Release/安装包时，不会提供一键更新。

## 使用限制

- 仅能保存采集连接实际收到的消息；平台未下发、网络中断或协议变化可能造成数据缺失。
- 平台只向已登录会话推送礼物消息：未配置 Cookie 的房间可能完全收不到礼物记录，在房间内配置已登录账号的 Cookie 后恢复。
- 平台风控会导致连接只剩心跳、误判直播间未开播或礼物中途消失；同一账号的 Cookie 同时监听过多房间会加剧风控。遇到时应减少并发房间、停用数天或更换网络出口。
- 部分消息仅能解析字段结构，未知字段的业务含义不一定已确认。协议状态保存在后端，普通行为列表不会展示所有消息类型。
- 程序采用单机存储和单管理员工作空间，未提供多租户权限或多机高可用。
- 历史数据持续增长但自动压缩：消息正文、解析详情等 JSON 内容以 gzip 透明压缩入库（不删除任何数据），升级后旧数据由后台任务分批转换，期间不影响采集；转换完成后的下次启动会自动整理数据库文件回收磁盘（大库可能耗时较长，整理前请预留至少当前数据库大小两倍的可用磁盘空间，备份另需空间），也可在“服务运行状态”中点“立即整理数据库”。可用环境变量 `COMPRESSION=off` 关闭压缩、`VACUUM_ON_STARTUP=off` 关闭启动整理。注意：升级前须停机备份；压缩后的数据库不能被旧版本程序读取，降级须恢复升级前的备份。
- 默认配置面向本机使用；对外部署需配置 HTTPS、允许来源和独立的服务凭据。

## 第三方许可

运行时及构建依赖包含 Node.js、Protobuf、Boost、SQLite、zlib、React、HeroUI 等组件，其许可文件随便携包保存在 `licenses/`。中文字体许可见 [`OFL-NotoSansSC.txt`](frontend/public/licenses/OFL-NotoSansSC.txt)，原生工具链许可见 [`portable/licenses/`](portable/licenses)。使用和分发时应保留对应许可文件。

## 致谢

本项目受到以下项目的启发：

- [saermart/DouyinLiveWebFetcher](https://github.com/saermart/DouyinLiveWebFetcher) — 原始 Python 版本，JavaScript 签名算法来源于该项目。
