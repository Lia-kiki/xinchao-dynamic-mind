# Aru 动态桥接入

本实现继续使用心潮 v3.2.0 原版状态机，保留原有三个 MCP 工具。可选的 Aru 适配器增加 xinchao_bridge_receipt，仅向绑定的 Aru OAuth 客户端展示，用于确认实际收件，不记录互动或改变驱力。

## 依据与边界

使用官方 xinchao-runtime-bridge 0.5.0 e0d8e85 的协议校验、渲染与客户端。协议为 xinchao-runtime-wake/1，服务端与 SSE 为原有 bridge v1。Aru 加密信封遵循公开 Aru Host v2 sender 规范，以官方 0.39.3 a1d9f4e 的发送器做互通测试。公开源码及许可证在 cloudflare/vendor，未使用 Knock 源码。

手机新导出的独立 sender-bundle.v2 为私有凭据，仅保存在本机被忽略的文件与 Cloudflare Secret。没有复用 Knock 发送凭据，没有修改 Host、Knock、D1 或 DNS。实际收件 Host 公开清单报告 home-mac，当前兼容协议 stub-0.30、发布 0.39.2。Mac Host 离线时无法完成主动投递，Cloudflare 队列和原状态结算继续运行，待 Host 恢复后重试。不能将 Cloudflare 部署成功描述成收件端也已脱离 Mac。

## 确认与去重

1. 原版状态机按原有规则生成 self_signal，先进入原版 SQLite 桥队列。
2. Cloudflare Alarm 中的适配器按 deliveryId 生成稳定的 Aru eventId，用 AES-256-GCM 加密。密文和单次收件凭证摘要先写入 SQLite，之后才发起网络请求。
3. HTTP 202 仅在 schema、eventId、accepted 完全匹配时记为 mailbox_accepted。原队列仍是 pending。
4. 内容进入指定手机窗口后，由 Aru 使用绑定的 OAuth 客户端调用 xinchao_bridge_receipt，带上该加密投递中的单次凭证。
5. 同一事务内写入 received、原队列 delivered 及脱敏审计。重复回执幂等，错误客户端、错误凭证、过期投递均拒绝。

没有手机回执就保持未确认，不能只以进程启动、HTTP 200、202、APNs 提交或通知出现代替窗口接收。收件确认依赖 Aru 实际调用工具，客户端未调用时会保留等待状态，直至重试成功或原 TTL 过期。即使原邮箱已接收，也不会提前清队列。

重试复用原 eventId 和逐字节相同密文，避免 Aru 同事件不同密文的 409 冲突。网络失败退避 1 至 5 分钟，已入箱未确认每 5 分钟重试。每次最多处理 4 条到期项，未来项不能阻塞新到期项。目标 Trigger、地址或加密密钥改变时暂停旧记录，不会将旧消息偷偷转发到另一个目标。

## 手机配置

- 现有心潮 MCP 地址与网页登录方式保持不变。
- 新建独立“心潮动态桥”外部触发器，固定接收协作者或会话，导出新的发送凭证。
- 适配器上线后，在 MCP 服务中点“检查连接”，Aru 的工具目录应为原有三个加上 xinchao_bridge_receipt。
- 仅收件确认工具可按本人选择设为“永远允许”，其余三个工具的策略不必改变。若保持每次确认，回执要等本人允许后才会提交。
- 收到明确标注的连接测试后，允许实际收件回执。不要把其中的 receipt_token、发送凭证或授权口令贴到外部聊天。
- self_signal 只表示心潮自己的状态。它不是用户刚刚进行了互动，不能为此调用 xinchao_event，也不要求执行驱力提示中的行动。

## 配置

| 项目 | 配置位置 |
| --- | --- |
| BRIDGE_ENABLED | Wrangler vars，桥接口开关 |
| ARU_BRIDGE_ENABLED | Wrangler vars，云端适配器及收件工具开关 |
| BRIDGE_SELF_SIGNALS | Wrangler vars，服务端自动入队开关 |
| ARU_BRIDGE_ACCEPT_SELF_SIGNALS | Wrangler vars，接收端独立放行开关 |
| DRIVE_PROMPT_SUGGEST | 保持 false，只给事实 |
| BRIDGE_MACHINE_TOKEN | 独立新 Cloudflare Secret |
| ARU_SENDER_BUNDLE | 新触发器的完整私有 JSON，Cloudflare Secret |
| ARU_OAUTH_CLIENT_ID | 已授权手机客户端 ID，Cloudflare Secret |
| prompts 文档 | 经临时管理接口写入 SQLite，沿用上游示例和默认节奏 |

分阶段启用。先保留双端 self_signal 开关为 false，只做一条用户主动发起且明确标注的连接测试。回执通过后才打开双端开关，不伪造驱力、不强制修改数值。

不运行本机常驻桥进程，不保持全天 SSE，不启用真实模型、缓存保活 Hook、Bark 或 Ombre 外部写入。15 分钟状态游标与传输重试时间分开，传输 Alarm 不增加状态结算次数。

新增持久文档 aruOutbox 包含密文、摘要和状态，纳入原备份/恢复协议。发送配置密钥仍在 Secret 中，不进入备份。恢复历史快照前核对接收目标，避免旧投递重新生效。禁用适配器时用配置开关保留数据，不删除数据库。

若 Aru 重新授权产生新的 OAuth client_id，应经明确管理授权核对并更新绑定，不按客户端名称自动扩大权限。临时管理权限只用于备份、配置与明确的测试，完成后关闭。

## 隔离验收

原版 143 项测试通过；workerd 16 项通过，包含全部原有 9 项及新增 7 项 Aru 专项。官方桥 14 项测试通过。专项覆盖官方 v2 密文互通、真实 Alarm 投递、邮箱入箱后继续待确认、绑定客户端与凭证验证、重复回执、无状态机副作用、跨重启原密文重试、过期、目标变更、队列公平性、双端开关与元数据备份恢复。生产 dry-run 通过。

## 2026-12-09 实际上线验收

适配器实现提交 60d5dcc，分支 codex/cloudflare-free。阶段一正式版本 30a2fc82-0202-4b4e-aa21-b19564c2c156，双端 self_signal 均关闭；用户实机刷新确认 4 个工具，仅收件工具设置自动允许。官方 BridgeClient 通过真实 HTTPS 完成 health 和 SSE 协议握手，匿名桥与 MCP 访问均为 401。

23:50:36 北京时间入队唯一的用户授权连接测试 aru-runtime-bridge-test-20261209，不作为心潮互动事件。Alarm 在 23:50:37 投递获邮箱确认，23:50:55.846 收到绑定手机 OAuth 客户端的有效收件凭证；出箱 received、原队列 delivered，网络发送一次。两阶段确认均有服务端持久证据，不能将此结果描述为手机后台或关机唤醒测试。

回执通过后正式更新版本 3840dc6b-41f8-4652-bad6-0bf71ded17bf，BRIDGE_SELF_SIGNALS 与 ARU_BRIDGE_ACCEPT_SELF_SIGNALS 均为 true，DRIVE_PROMPT_SUGGEST=false。服务更新后测试回执与已送达状态完整保留。未强制改动状态、驱力或规则，尚未观察到自然生成 self_signal 的实机投递。

完整事后备份含 aruOutbox、bridge、codes、oauth、prompts、state 与 38 条审计，SHA-256 校验通过。备份位于受忽略的本机私有目录。临时 OPERATIONS_TOKEN 已从线上以及两个默认部署 Secret 文件移除，私有恢复副本保留；旧凭据访问管理接口为 404，健康和机器鉴权桥接口继续正常。

脱敏证据见 cloudflare/evidence/production-aru-bridge.json。没有修改 Host、Knock、其他 Worker、DNS、D1 或 OS，没有开通付费资源。个人低频免费额度内预计增量 0 美元/月；正常结算约 96 次 Alarm/日，另有每小时修复 Cron。每条已入箱但未确认的消息最多每 5 分钟重试至原 TTL；持续故障时会增加 Alarm、出站请求和 SQLite 写入，不能用正常场景估算保证永不超额。

仍需后续实测：自然驱力提示、接收端离线恢复、手机后台机会和 Mac 真正关机期间访问。当前 Host 的 home-mac 依赖仍存在；若需 Mac 关机后仍可主动递交，需要另行规划独立常在线 Aru 收件 Host，本次没有迁移它。

上线后读取的延迟指标快照（当天 10:30 UTC 起）显示独立 Worker 126 次成功 fetch、4 次成功 Cron、1 次客户端断开，Worker errors 为 0；DO 19 次成功 Alarm，另有 4 条 alarm clientDisconnected 和 1 条 HTTP clientDisconnected。SQLite 读 1,641 行、写 178 行、48 KiB，CPU/内存超限和 fatalInternalErrors 为 0。包含调试 SSE 主动取消，不能宣称平台零错误；不是整月账单或纯新增桥用量。证据见 production-aru-resources.json。
