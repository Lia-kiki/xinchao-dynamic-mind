# 心潮 Aru 独立云邮箱生产验收

2026-12-10（北京时间）；生产切换已获本人明确授权。正式邮箱 https://xinchao-aru-mailbox.qianran-lu.workers.dev ，原心潮 https://xinchao-mind-free.qianran-lu.workers.dev ，手机原 MCP 地址仍为心潮 /mcp，原 OAuth 与四个工具保留。

## 已实际完成

- 独立 Worker + 独立 SQLite namespace，schema v3；不使用 Mac Host、Knock、然然 OS 或其存储与路由。正式节点显示“心潮正式云邮箱（无需 Mac）”。
- 真实手机配对并登记正式触发器；Cloudflare 中的端点与本人私有 sender 文件 submitURL / submitToken 摘要一致。端点 ID 从 URL 获取，不等同于手机本地 triggerId。
- 首次登记采用操作员确认的端点与 capability 摘要，一次性绑定；登记后注册锁已消费，删除临时 ENROLLMENT_APPROVAL Secret，移除短时邀请配置。已有端点仍仅允许 fetchToken 更新。
- 心潮切换前完整加密备份、正式邮箱登记前/登记后/实际测试后完整加密备份均在本机私有目录，已验证解密和摘要。所有秘密、个人状态、快照均未加入 Git。
- 切换前无未到期旧目标待办；切换后再次检查没有跨部署竞态生成的旧目标封装。ARU_SENDER_BUNDLE 更新为正式云邮箱，原 ARU_OAUTH_CLIENT_ID 保持并确认存在，SHADOW_MODE=true，原状态机和全部 src 未改动。
- 唯一正式连接测试经既有管理员 bridge/enqueue 以 user_note 入队，不调用 xinchao_event，不制造互动。

## 真实端到端证据

2026-12-10 20:04:20 入箱，20:04:24 relay 接受，20:04:27 手机 ACK，20:04:39 原 OAuth 绑定的 xinchao_bridge_receipt 到达；心潮 bridge=delivered、aruOutbox=received。本人确认 iOS 通知出现、打开 Aru 后自动处理。收件审计以原代码保存的 deliveryFingerprint 匹配，恰好一条。连接测试前后处在同一结算周期，状态摘要相同，证明传输确认没有改变驱力。

证据：production-end-to-end.json、production-cutover-observation.json、registered-cutover-preflight.json。邮箱 SQL 的 processed 是隔离测试专用标记，生产正式处理结果在心潮 OAuth 回执/aruOutbox 中，不能把 processed=0 解释成手机没处理。

relay 2xx 不等于 APNs 服务商回执；这里的可见 iOS 通知来自本人观察，手机持久化 ACK 与模型工具处理分别由服务端记录。没有宣称强退期间模型持续运行。

## 调度与后续观察

原 15 分钟 Alarm 结算保持。20:07 读取 ticks=99，20:11:52 读取 ticks=100、下次时间相应增加一个周期；没有手动推进结算。正式切换后的自然 self_signal 暂未观察到，当前原规则预览亦不满足触发条件。不能用连接测试替代自然驱力验收，不能改驱力或冷却来促发。

隔离环境 Mac 真正关机、断网补取、强退恢复、过期正文不出现已验证。正式环境的 Mac 真关机复验仍待进行，不能把隔离证据写成生产已完成。为复验准备的管理员延迟传输复用原 BridgeQueue deliverAfter / TTL 语义，仅允许未来 30 分钟内 UTC 时间；不改变状态机或业务互动，未安排复验前不会产生消息。

## 资源与安全

当日 UTC 00:00 至 12:11:26 adaptive 聚合：心潮 63 次请求、54 次子请求、0 执行错误；正式邮箱 101 次请求、101 次子请求、0 执行错误。查询口径含部署排障流量，不是精确账单。SQL 读写、DO duration、实际存储账单尚未取得，不虚构其数值。

预计新增 Cloudflare 费用 US$0，使用当日已确认的 Workers Free，无升级或购买接口调用。既有其他服务修改时间未变；结束后关闭两个临时管理 Secret，验证原凭据访问管理接口均 404。注册邀请及审批已移除，恢复入口关闭，正式 STAGING_ACCEPTANCE=false。

## 回滚与手机配置

回滚执行单见 ARU-CLOUD-RECEIVER-CUTOVER.md。保留原 Mac Host、原 sender 文件与实际 Cloudflare 部署版本，不删除其他项目或复用其存储。回滚前暂停新投递、备份并查证在途项，不转移旧密文或把未知状态手工改成 delivered；不回灌旧心智快照覆盖切换后的真实互动。

手机保留正式节点和“心潮动态桥（云端）”触发器；接收会话使用本次真实验收目标。心潮 MCP 继续用原 OAuth 与 xinchao_bridge_receipt；隔离 aru_cloud_receipt 不参与生产。原 Host 与测试节点在正式关机、自然提示验收前暂不清理。


## 最终回归与当前发布

最终回归：原版 143、Cloudflare 17、接收端 29 项均通过；见 production-final-*-tests.txt。17 项包含管理员延迟传输的原定到时、重启、重复入队及状态不变对照；心潮生产构建 dry-run 通过。该管理员字段只复用原有 BridgeQueue 的 deliverAfter，关机测试待本人准备后才安排。全部 src 文件相对 4f142da 无变更。

本人已确认工作保存，准备正式 Mac 真关机复验；安排时间、关机基线和投递记录将另存本机私有文件。正式切换已完成、后台通知与真实回执已通过，不能把尚未完成的生产关机复验或自然 self_signal 写成已通过。
