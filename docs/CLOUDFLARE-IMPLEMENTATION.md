# Cloudflare 免费云端版本实施与验收

本文保留开发阶段的实施与隔离验收记录，后续正式部署结果见 [生产验收报告](CLOUDFLARE-PRODUCTION-ACCEPTANCE.md)。

2026-12-09。工作分支 codex/cloudflare-free。功能基准为上游 v3.2.0 e6d4bd9，工作树从 Fork 的 1a6ae6b 建立，其新增内容为手册及环境变量注释。原版 engine、emotion、thought-pool、MCP 工具分派和 handoff-notes 算法文件均未修改。

代码和本地隔离测试已完成。生产部署、公网 HTTPS、手机 Aru 实机及 Mac 关机验收待处理。本次没有操作 Cloudflare 账户或生产资源，没有读取、迁移或修改本机真实状态。

## 代码与架构

公网 HTTPS 入口将所有请求转给同一个 SQLite Durable Object。固定对象名 personal-mind-v1 代表同一份个人状态，聊天窗口继续由原版 session_id 隔离。独立客户端可以共享长期状态。不要将多个个人账户映射到这个单对象。

| 文件 | 已实现的能力 |
| --- | --- |
| src/server.js | 抽出 createService，保留 Node 启动方式，共用全部 HTTP 路由及原版 runCycle |
| cloudflare/worker.js | HTTPS 入口、独立凭据校验、命令串行化、Alarm、Cron 修复 |
| cloudflare/storage.js | SQLite schema v1、分块 JSON 文档、逐条审计、状态与审计同步事务 |
| cloudflare/runtime.js | 原版各持久化接口的 SQLite 适配，恢复 OAuth、仪表盘及临时状态 |
| cloudflare/http.js | Fetch 与 Node 路由适配、动态桥 SSE |
| cloudflare/migration.js | 显式初始化、非覆盖导入、分批审计上传、管理导出和设置 |
| cloudflare/transfer.mjs | 文件打包、校验、备份、恢复及断点续传 |
| cloudflare/wrangler.jsonc | 独立 Worker、SQLite DO migration、每小时修复 Cron |

每个命令建立私有工作集，在异步逻辑完成后用 transactionSync 一起提交全部变更和审计。失败时整个事务回滚。先提交再返回业务响应。文档按 256 KiB 字节分块，保留原始 JSON 字段及未知扩展字段，不依赖临时文件。

Alarm 游标与结算结果在同一事务提交。每次最多重放 8 个到期周期，每个周期分别调用原版 runCycle，保留历史时间、跨日、凌晨冻结、睡眠、驱力轨迹和梦的规则。积压未清时业务请求返回 503，可稍后重试。Alarm 继续立即补跑剩余周期，异常 30 秒后重试。每小时 Cron 修复丢失的 Alarm。未初始化时不会自动生成或覆盖状态。

Alarm 属于至少一次调度，事务游标防止已成功周期再次执行。云端调度延迟和免费额度耗尽仍可能造成延迟，恢复后逐周期补算。已经初始化的实例拒绝直接变更结算间隔，需要显式迁移游标，避免静默改变语义。

## 全部存储清单

| 原始位置或状态 | SQLite 文档或表 |
| --- | --- |
| STATE_PATH，默认 state/state.json | state，含驱力轨迹、事件去重、窗口短态、handoffNotes、上下文投递标记等全部原始字段 |
| TRANSITION_JOURNAL_PATH，默认 state/transitions.jsonl | journal，独立递增记录 |
| OAUTH_STATE_PATH，默认 state/oauth.json | oauth |
| 内存授权码 | codes，仅 SHA-256 摘要和原版授权信息 |
| BRIDGE_STATE_PATH，默认 state/bridge-queue.json | bridge，队列、重试、TTL、确认 |
| DRIVE_PROMPTS_FILE，默认 state/drive-prompts.json | prompts |
| DRIVE_PROMPTS_STATE_PATH | promptsState |
| CALL_STATE_PATH | call |
| DRIVE_POOL_PATH，默认 drive-pool-lines.json | pool |
| 话术文件同目录 drive-pool.json、drive-mute.json、scripts-manifest.txt | 各自同名文档 |
| DREAM_PUSH_PROMPT_PATH | dreamPrompt，缺省使用构建时打包的原始模板 |
| OMBRE_HEARTBEAT_FILE | heartbeat |
| Dashboard 会话及失败计数 | sessions、failures |
| NowLines、身体偏移、记忆原文一次展示标记 | lines、offsets、shown |
| 调度与数据库版本 | schedule、schema_info |

OAuth token、Dashboard 会话和授权码使用原版摘要。配置密钥放 Cloudflare Secrets。临时状态仍按原版 TTL 过期，持久化不会延长其有效期。Node 版升级前已有的内存短态不能从旧文件恢复，文件中不存在的内容不会被捏造。

原版 shell 脚本无法在 Workers 上执行。相关脚本产出的设置通过受独立管理凭据保护的 POST /_ops/settings 上传，只允许提示文件、行动池、静音、脚本清单、梦模板和心跳，不允许覆盖主状态。

## 测试证据

使用合成数据，测试数据库位于系统临时目录，结束后删除。证据在 cloudflare/evidence，测试代码在 cloudflare/checks。

- npm test，原版 143 项测试全部通过。
- npm --prefix cloudflare test，真实 workerd SQLite、OAuth、HTTP MCP、持久化和故障测试，包含 125 秒无请求 Alarm 验证。
- npm --prefix cloudflare run build，Wrangler dry-run 通过，gzip 约 78.4 KiB。
- git diff --check 通过。

| 验收项 | 实测内容及范围 |
| --- | --- |
| 状态计算及连续结算 | 99 个 15 分钟历史周期，超过 24 小时，跨凌晨及午夜，和原版逐周期计算结果 deepEqual；只归一化梦的随机 UUID |
| 重建恢复 | dispose 整个 Miniflare，再从同一磁盘 SQLite 创建新运行时，比较状态及 OAuth |
| 事件幂等 | 12 个并发独立 HTTP MCP 请求，同事件恰好应用一次，重启后重复仍去重 |
| 窗口隔离及便签 | 两个 MCP transport session，tone 互不串用；交接便签保存、去重、可读及过期 |
| OAuth | 动态注册、S256、独立口令、授权码跨重启兑换、单次消费、刷新轮换及旧刷新令牌拒绝 |
| MCP | initialize、initialized、tools/list、三个 tools/call、DELETE、无权限拒绝 |
| 动态桥 | Dashboard 入队、重复入队、SSE ID、取消息、失败及成功 ACK、重启后 ACK 保留；驱力提示与冷却持久化 |
| 文件迁移 | 13 类文档、300 KB 多字节数据、213 条审计、上传中断续传、拒绝覆盖、备份恢复到另一个实例 |
| 数据库异常 | 状态及游标写入后强制审计 NOT NULL 错误，确认全部回滚，重启复核 |
| 无人交互 | 125 秒无任何请求，两个真实一分钟 Alarm 自动结算及重新预约，时间与审计一致 |
| 修复与保密 | 删除 Alarm 后走与 Cron 相同 repair 路径恢复；独立管理权限；公开投影不包含合成密钥和私有消息 |

本地测试不能证明 Cloudflare 边缘 CPU 限制、全球网络调度、手机兼容性或几天持续运行。没有连接真实模型、Bark 或 Ombre。相关 HTTP 客户端仍复用原版，默认 SHADOW_MODE=true，外部功能需要独立端到端验收。第三方投递在发送后、提交前进程崩溃时存在重试风险，第三方不能支持幂等键时无法保证外部效果恰好一次。

SSE 连接直接读取持久队列，以原版 pollSeconds 周期发布 ID。已有连接的新消息可延迟一个轮询周期，初次连接立即查询，消息原文仍需单独鉴权获取。手机主动唤醒尚未实现，必须先确认 Aru 的 Runtime Adapter 能力。首期不启用常驻动态桥。

## 下一阶段配置及操作

下列为部署计划，本次没有执行发布命令。

1. 确认目标账户仍为 Free、剩余额度及独立 workers.dev 名称。使用本分支 cloudflare 目录运行 npm ci，检查 wrangler.jsonc。现有域名、Worker、D1 和路由保持原配置。
2. 在独立 Worker 配置精确的 HTTPS OAUTH_PUBLIC_BASE_URL，例如独立 workers.dev origin，不带路径。必要时配置独立 DASHBOARD_PUBLIC_BASE_URL。
3. 通过 Wrangler secret put 分别设置 SERVICE_TOKEN、OAUTH_APPROVAL_TOKEN、临时 OPERATIONS_TOKEN，每项独立随机至少 32 字符，建议 openssl rand -hex 32。可选功能另设 DASHBOARD_ACCESS_TOKEN、BRIDGE_MACHINE_TOKEN 或 MCP_PATH_TOKEN。不得复用。不要把真实值写进 wrangler.jsonc。
4. 经部署批准后，在 cloudflare 目录执行 wrangler deploy。没有配置 routes 或 custom_domain，不接触其他生产应用。保留固定 class 名、namespace 和迁移历史，后续升级追加 migration，不能重建 namespace。
5. 显式选择全新初始化或导入。transfer CLI 通过环境变量 MIND_ORIGIN 和 OPERATIONS_TOKEN 访问管理 API。CLI 不读取 .env，定制源路径通过对应环境变量提供。
6. 保留源数据副本，停止源实例写入后打包才可获得跨文件一致快照。本阶段没有停止本机服务。先在隔离命名空间演练，再规划切换，避免两个实例分别写入造成分叉。
7. 初始化或恢复后确认 /health、MCP、状态、审计及 schedule。移除 OPERATIONS_TOKEN 以关闭管理接口，之后需要备份时临时恢复独立凭据，完成立即移除。

命令均从仓库根目录执行，源目录必须是私有副本。快照包含个人状态及授权摘要，应存放在加密私有目录。CLI 文件权限 0600、拒绝覆盖，SHA-256 用于损坏检测，不提供加密或签名。

~~~sh
node cloudflare/transfer.mjs pack /private/source-copy /private/backups/mind.snapshot.json
node cloudflare/transfer.mjs status
node cloudflare/transfer.mjs fresh
node cloudflare/transfer.mjs restore /private/backups/mind.snapshot.json
node cloudflare/transfer.mjs backup /private/backups/cloud.snapshot.json
~~~

fresh 和 restore 二选一。管理接口拒绝覆盖已激活数据库，恢复应使用新的隔离 namespace 验证。审计按 200 条上传，重试检查已上传前缀一致性。导入元数据一次最多 16 MiB，超过需扩展分块导入后再迁移，不能截断数据。备份导出中的 state 与 schedule 在同一串行命令获取，审计读取固定数量前缀。历史备份可能恢复旧授权及待投递记录，正式切换前轮换授权并核对 ACK。

## Aru 与未来客户端

生产上线后在 Aru 实际支持的远程 MCP 设置中填写 HTTPS origin/mcp，走 OAuth 自动发现、S256 和独立授权口令。客户端实际菜单和协议兼容性待实机检查，不假设已有支持。若只支持路径凭据，另设 MCP_PATH_TOKEN 使用 /mcp/独立值，此地址须作为秘密保存。不要把 SERVICE_TOKEN 配给手机。

Aru 应阅读 docs/小机手册.md，工具遵循原版参数。每个聊天窗口使用稳定独立 session_id，每次真实事件使用可重试的 event_id，调用 xinchao_context、xinchao_event、xinchao_handoff_note。驱力为上下文信息，不能当成执行命令，也不能编造互动。模拟工具调用不算手机实机通过。

核心 /v1 HTTP API 保留，使用独立 SERVICE_TOKEN。OAuth 客户端仅访问 MCP，桥使用独立 BRIDGE_MACHINE_TOKEN，管理使用 OPERATIONS_TOKEN。未来 OS 可注册另一个 OAuth 客户端共享状态并使用独立窗口身份，本次未接入任何 OS。

## 费用和剩余验收

按每天 100 次业务请求、96 次 15 分钟结算和 24 次 Cron 估算约 220 次 DO 调用。读写数量取决于文档块数和业务变更，小型个人状态预计远低于免费日额度，需用真实云端指标校准。预计套餐内增量每月 0 美元，不包含模型、外部通知及域名费用。免费超限会失败，不会由本代码升级套餐。

截至核验日，官方列 SQLite DO 每日 10 万请求、13,000 GB-s、500 万行读、10 万行写、账户 5 GB 存储。Worker Free 每日 10 万请求、每次 10 ms CPU，入口尽量只做转发。每次 setAlarm 也计写入。一个 DO 全天保持 SSE 活跃按 0.128 GB 约 11,059 GB-s，接近免费时长额度，持续桥连接和账户其他服务必须一起计入。

来源为 [DO 定价](https://developers.cloudflare.com/durable-objects/platform/pricing/) 和 [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)，2026-12-09 核验。

生产阶段先以合成数据部署独立 Worker，验证公网 HTTPS、OAuth 回调、真实 CPU/SQL 用量及错误日志，至少连续 72 小时观察 288 个周期的游标和审计。再在手机完成三个工具、重复提交、双窗口、重启恢复，并在 Mac 关机后从手机检查 Alarm 推进。核对无敏感日志后才安排真实数据切换。任何免费额度不足或性能错误先分析调用和存储指标，不自动开通付费资源。
