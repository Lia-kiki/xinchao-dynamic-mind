# Aru 云邮箱生产切换执行单

2026-12-10，北京时间。状态：隔离实机验收已通过；2026-12-10 用户已明确授权正式部署与切换。生产邮箱初次部署完成，心潮发送目标尚未切换。工作分支 codex/aru-cloud-receiver；原生产基线 4f142da。

## 验收与能力边界

原版 143 项、已有 Cloudflare 16 项已通过（upstream-current.txt / regression-current.txt）。本轮最终接收端 28 项通过（production-readiness.txt），包含无请求 Alarm、恢复回滚、注册竞态、原发送端到邮箱到 OAuth 回执的双 workerd 对照，以及两项直接使用正式入口的测试。生产模板 dry-run 通过（production-build.txt），不代表生产发布。

真实手机与关机证据见 macoff-actual-20261210.json、phone-user-confirmation.json。Mac 关机时入箱、手机 ACK、Aru 工具回执均早于本次启动；断网/强退后恢复收件成功。本人确认打开 Aru 后自动收件并调用工具，过期正文没有出现。首次前台试验曾需人工续接，历史不改写。

通知可见性有本人勾选记录；匿名 relay 的 2xx 不等于 APNs 服务商送达证明。不承诺 iOS 强退时模型持续运行或立即处理。云端保留有效密文供手机恢复补取；到期停止补取，不延长原 self_signal 的有效期。独立云邮箱仅承载配对与收件，不是桌面工具执行 Host。

## 推荐目标与必要权限

- 新建独立生产邮箱 Worker，建议名 xinchao-aru-mailbox（执行前确认未占用），独立 SQLite Mailbox namespace，workers.dev HTTPS；不使用生产自定义域名、D1 或其他项目绑定。
- 使用 worker.js 正式入口，ISOLATED_PROTOTYPE 不设置，STAGING_ACCEPTANCE=false，REQUIRE_PAIRING=true，REQUIRE_EXPIRY=true，RESTORE_ENABLED=false。MAILBOX_ENABLED=true；初始 DELIVERY_PAUSED=true。
- MAILBOX_PUBLIC_ORIGIN 为新 Worker 实际 origin，RELAY_BASE_URL 固定 https://wake.aelion.cn。正式修复 Cron 每小时 23 分；消息重试与过期由 Alarm 按原期限驱动，不能把重试改成每小时一次。
- 不设置 MAILBOX_INSTANCE。测试 Worker 的 phone-live 只在测试模式使用；直接关闭其测试开关会改用另一数据槽，不能这样“升格”。不把测试快照恢复成真实生产数据。
- 新邮箱临时独立 MAILBOX_OPERATIONS_TOKEN 仅用于配对及备份，操作后删除；不带 ACCEPTANCE_TOKEN / PROCESS_RECEIPT_TOKEN。不复用服务 Token、OAuth 密钥或测试 MCP Token。
- 授权范围：新邮箱 Worker/namespace/Secret/Cron，以及心潮自身 xinchao-mind-free 的必要发送适配发布与 ARU_SENDER_BUNDLE 替换。现有 ARU_OAUTH_CLIENT_ID、OAuth、状态机、SHADOW_MODE 和外部写入开关保持原值。不要申请账号全局删除权限。
- Aru 需要本人用新签发的完整 aru://pair 链接配对，选择新节点建立正式触发器，导出新凭据到本机私有文件。不能直接粘贴 HTTPS 到配对链接框。不得把现有测试触发器凭据当成生产凭据。

## 获准后顺序与停止条件

1. 重新确认 Free 套餐、名字空闲和 Cron 空位。读取并保存现有 Worker/路由/namespace 清单；不修改其他服务。未获授权前不创建目标。
2. 临时启用心潮专用管理权限，完整加密备份心潮状态、bridge、aruOutbox、OAuth 及所有文档和审计；记录正在运行的 Cloudflare 版本 ID 与原 sender bundle。验证快照摘要、私有文件权限和独立备份密钥；随后按步骤关闭权限。Git SHA 不能替代 Cloudflare 版本 ID。
3. 新建正式邮箱、单独 namespace，通知暂停。签发十分钟一次性配对，随后开放至多十五分钟的一次性注册。用户配对并创建正式触发器，核对 serverId、submitURL、端点归属、注册锁和 sender bundle。过期或未完成则停止，不放宽注册限制。
4. 删除注册邀请配置，关闭恢复入口。完整加密备份新邮箱（含配对、设备、端点、事件、审计、注册锁）；Cloudflare Secrets 与客户端内容加密密钥另行私有保管。恢复目标必须为空、暂停通知、明确 origin，恢复不会自动重新投递。
5. **切换前清空的是待办条件，不是数据表。** 等待原心潮 bridge pending 按原回执完成或自然过期。冻结切换时刻，检查旧 fingerprint 的未到期待投递项；存在则停止换凭据，不能删除、重签密文或手工改 delivered。不能把旧目标密文转到新端点。
6. 只发布已审查的 expiresAt 发送兼容改动，不改变驱力、互动、OAuth；设置新正式 sender bundle，核对现有 OAuth 客户端绑定仍正确。解除新邮箱通知暂停。保持原 MCP 地址和四个工具，正式提示使用 xinchao_bridge_receipt，不使用隔离 aru_cloud_receipt。
7. 发送一次明确标注的传输切换测试，不调用 xinchao_event 伪造互动；核对心潮 pending → 新邮箱 accepted → 手机 ACK → 绑定 OAuth 的真实 xinchao_bridge_receipt → delivered。重复回执只能幂等，驱力不变。若只到 relay 2xx 不得宣称成功。
8. 观察自然 self_signal（不调数值促发），验证有效期与窗口归属，再进行正式环境一次 Mac 关机复验。隔离测试通过不能代替正式触发器端到端验收。
9. 删除临时管理 Secret、邀请和恢复开关；健康检查、未授权读取拒绝、原 MCP OAuth 正常、其他 Worker 修改时间不变。记录部署版本、恢复点及指标。测试环境保留用于追溯，不自动删除。

## 回滚

切换前任一步失败：保持原 sender，不影响原 Host。切换后失败：暂停新通知，先备份心潮和新邮箱；保留所有未确认项与原 fingerprint，核实新目标是否已收到及是否已回执，防止双端重放。恢复旧 sender 与记录的兼容部署版本；不要回灌旧状态快照覆盖切换后的真实互动。未到期新目标项不得自动重封转发给旧目标，可等待原期限或按逐项查证流程处理。无法判定的仍保持未确认，不伪造回执。

数据库灾难恢复使用另一个空 namespace，通知暂停，逐项核对 serverId/端点/凭据/源有效期，完整校验后才放行。新 URL 恢复需要客户端重新配对或显式更新地址，不能承诺只恢复数据库即可让原手机无感连接。生产凭据轮换与设备撤销需分别处理：device credential、fetch/submit、relay、OAuth 各有作用域。

## 免费额度与观察

预计新增 Cloudflare 月费 US$0，不启用付费超量。按单人每日 20 条提示、每条至多 5 次通知尝试的示例，新增请求通常为数百级/日；正式修复 Cron 为 24 次/日，心潮原有 15 分钟结算约 96 次/日不因邮箱改变。此为容量估算，不是账单实测；手机主动补取频率、失败重试、索引写入和全表快照另计。

官方 Free：DO 请求（含 Alarm）100,000/日，时长 13,000 GB-s/日，SQLite 读取 5,000,000 行/日、写入 100,000 行/日、总存储 5 GB；setAlarm 与删除也计写入。额度是账号共享，不能把全部当成心潮独享。达到 Free 上限时相关操作失败，不会自动购买超量；保留待办并恢复后重试，源消息过期仍按原规则停止。

来源（2026-12-10 核对）：https://developers.cloudflare.com/durable-objects/platform/pricing/ ，https://developers.cloudflare.com/workers/platform/limits/ 。正式执行前仍需重新读取账号套餐和实际资源，APNs/匿名 relay 的长期可用性属于外部依赖，无自有付费推送或 SLA 保证。

观察项：Worker/DO 请求、CPU 错误、DO duration、SQL 读写/存储、Alarm 失败、repair 增量、重试延迟、待办年龄及过期比率。repairCount 不是计费请求总数；没有权限读取账单指标时必须标为未取得，不用业务计数冒充。不得为采集指标打开正文或凭据日志。


## 最后一次只读检查

2026-12-10：既有五个生产 Worker 修改时间与部署隔离环境前一致；独立邮箱 health 200、无管理 Secret 时管理入口 404、未授权验收读取 401、授权只读进度 200。Python 网络路径曾返回 403，已使用可用的 Node 代理路径确认，未更改服务限制。Wrangler 既有登录会话正常刷新，没有新增授权。

独立邮箱当日 UTC 00:00 至 09:42:23 的 Workers adaptive 聚合查询返回请求 290、subrequests 290、errors 0，见 resource-observation.json；属于抽样分析数据，不是精确账单。SQL 读写、DO duration 与存储账单值尚未采集，不能用该请求数推算成实测值。正式上线后需分别观察；本轮不为指标升级套餐。


## 正式执行进展

用户已授权本清单范围。心潮原部署版本与全量私有配置已留存；加密备份覆盖 state/oauth/bridge/aruOutbox 等全部现有文档及 123 条审计，解密摘要验证通过，采集时未到期待投递数为 0。临时心潮管理 Secret 已删除。独立 xinchao-aru-mailbox 初次部署版本 81d49bd1-48fb-4a4e-a370-3f8be3f92ff2，通知暂停，无测试验收入口；尚未作为心潮目标。

正式注册保护补充：REQUIRE_PAIRING=true 时，首次注册不仅要求有已配对设备，还必须携带该设备有效的 Bearer credential；未认证/随机 credential 即使在注册开放窗口也不能抢占注册。已有端点更新仍验证独立 fetchToken。直接正式入口的未授权抢占断言及全部 28 项接收端测试通过，原状态机与 OAuth 不变。手机实际兼容性须在正式配对时确认；遇不兼容先定位，不退回匿名开放注册。

当前套餐重查：API subscriptions 403、浏览器会话过期；同账号当日 Free UI 证据仍保留，无套餐升级请求。账户配置可读，已有 Cron 为 3，新增正式邮箱后为 4；部署 SQLite，无额外付费绑定。


正式邮箱注册保护部署版本 77655417-b91b-4c98-ba9a-4533e57ad496（代码 90046a3）；签发邀请后已删除管理 Secret，随后的活动版本见 production-versions-before-switch.json。邮箱 health 200、schema 3，隔离页面与隔离 MCP 均 404。只新增一个 Worker 和一个 SQLite namespace，既有其他 Worker 修改时间不变；心潮 health 200，原 sender 尚未更换。

首次正式手机邀请尚无完成凭据，短期链接已到期；在本人准备好后重新签发，不延长已过期令牌，不放宽设备认证。当前正式邮箱通知暂停、心潮和邮箱管理入口均关闭。下一步为真实手机配对和注册兼容性验证，成功后完整备份邮箱，再重新核对切换瞬间的旧目标待办并切换。自然 self_signal 与正式后台收件尚待切换后验收，不使用隔离实测替代。


首次正式登记实机发现：配对设备为 1、触发器端点为 0，排障时注册窗口尚未过期。上游新端点登记契约不要求设备 Bearer，已有端点更新才验证 fetchToken；此前仅用合成设备 Bearer 验证的新保护不能代表手机兼容。正式 sender 已由本人私有文件确认，submitURL 的端点 ID 与本地 triggerId 不同，审批以 URL 的真实端点为准。

新增 ENROLLMENT_APPROVAL 私有 Secret：只保存本人确认的端点 ID 和 submitToken SHA-256，不保存内容加密密钥。首次登记仍要求存在有效配对、原十五分钟窗口、未消费注册锁，并严格匹配该能力；其他端点或错误能力均拒绝。没有审批 Secret 时仍按原设备 Bearer 保护；审批存在但无效时拒绝，不能回退绕过。已有端点更新继续只允许 fetchToken。成功后删除审批 Secret 和邀请配置。新邮箱注册前完整加密备份已保存并验证，包含已配对设备与审计；心潮生产目标未切换。
