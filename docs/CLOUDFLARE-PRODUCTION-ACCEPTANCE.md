# 心潮 Cloudflare 正式部署验收

2026-12-09。此报告继续记录本地验收之后的实际发布结果，手机端结果单独核验。

| 项目 | 实际结果 |
| --- | --- |
| 功能版本 | 上游 v3.2.0 e6d4bd9，保留原版计算规则 |
| 本地实施与修复 | f4cc950、4ab217e，开发分支 codex/cloudflare-free |
| 已确认远端 SHA | c3f15c9（含 f4cc950、4ab217e、4d8e319），实际推送成功；最终文档提交在同一分支 |
| Worker | xinchao-mind-free，独立 workers.dev 服务 |
| 服务地址 | https://xinchao-mind-free.qianran-lu.workers.dev |
| MCP | https://xinchao-mind-free.qianran-lu.workers.dev/mcp |
| 独立 DO | xinchao-mind-free_Mind，SQLite，namespace 899beaa299a844d6a520cfedf8adb877 |
| 已验证服务更新版本 | 诊断版本 064b6473-9d63-4f78-8bbe-1fc9d827b50e；关闭管理密钥后的当前版本 053da179-2b86-4950-9457-fdb16a208ba9（100%） |
| 模式与结算 | SHADOW_MODE=true，15 分钟；未开启真实模型、Bark 或 Ombre 写入 |
| 套餐 | Workers Free，未升级或购买资源 |

Git 本机通过 osxkeychain 使用目标仓库专用 PAT，useHttpPath 只针对目标仓库。新凭据由本人在本机终端 getpass 隐藏输入，身份 API 确认 Lia-kiki，随后实际推送成功。原有其他仓库凭据保留，Token 不在脚本源码、shell 历史、日志或 Git 中。GitHub 初期网络出现超时和 HTTP/2 错误，HTTP/1.1 重试成功。

Cloudflare 已经用户确认补齐脚本部署和日志读取权限，通过官方 OAuth 授权成功。保持原有 D1 和 Queues 权限，未增加账单、购买、路由管理等额外权限。Workers API 确认独立命名空间 use_sqlite=true。

本次明确初始化一份全新云端状态，没有导入、停止或修改 Mac 本机原有心潮数据。云端和本机各自独立。初始管理 API 拒绝覆盖已初始化数据库。

## 实际公网接口验证

使用真实 workers.dev 地址和独立生产凭据完成，未将 dry-run 算作发布。

- HTTPS /health 正常返回 3.2.0，HTTP API 与 MCP 无凭据返回 401。
- OAuth 动态注册、S256 授权、独立口令、单次授权码、刷新令牌轮换与旧令牌拒绝通过。
- MCP initialize、工具目录及三个工具均实际通过。
- xinchao_event 记录本次真实用户与助手协作部署的 task_progress 事件，第二次相同 event_id 返回 duplicate。此事件没有被标成手机或 Aru 互动。
- xinchao_handoff_note 保存真实部署交接事项并经 context 读回，重复保存被去重。
- 两个不同 MCP session 的 tone 短态互相隔离，交接信息按原版共享规则可读。
- 不可信 Origin 返回 403，错误 JSON 返回 400。
- 同一 Worker 再次正式发布后，状态、OAuth token、MCP 窗口和事件去重记录保持有效。
- 管理导出经精确匹配检查，不含配置 Secret、原始 OAuth access 或 refresh token。

本地完整验收仍为原版 143 项及 workerd 9 项全部通过，包含 99 周期跨日对照、并发幂等、便签过期、SQLite 故障回滚、数据恢复、动态桥 SSE/ACK。证据见 cloudflare/evidence。首次核心服务验收时尚未启用动态桥；当晚已另行完成 Aru 适配器和实际收件确认验收，详见 [动态桥接入报告](ARU-DYNAMIC-BRIDGE.md)。这不等于完成手机后台唤醒或 Mac 关机投递验收。

## 资源和日志

截至约 12:00 UTC 的实际 GraphQL 快照，独立 Worker 有 87 次 fetch 调用，执行错误 0，CPU 合计 93,495 微秒。独立 DO 有 86 次成功 HTTP 调用、3 次成功 Alarm，以及 3 条 clientDisconnected 取消记录，取消记录被平台计为 3 个错误。SQLite 读 809 行、写 65 行，存储 28,672 字节（28 KiB），CPU 超限、内存超限及 fatalInternalErrors 均为 0。这些是延迟、可能采样的短时平台数据，不是最终账单。原始查询结果已保存为脱敏证据。

初次实时 wrangler tail 因本机 Node 没有采用现有系统代理，遇到 ECONNRESET。只在本次工具进程中显式使用已核实的 127.0.0.1:7890 代理后，真实日志成功连接，未修改系统网络设置。HTTP 事件为 ok，无异常。增加了 alarm_started / alarm_completed 的安全诊断，只记录重试计数、周期计数和下一次时间，不输出凭据或状态正文。

11:56:48.592 UTC 的真实 Alarm 日志包含一条 ok 和同一 scheduledTime 的一条 canceled。ok 记录有开始及完成日志，retryCount=0、isRetry=false、ticks=3，下一次为 12:11:48.592 UTC；取消记录没有应用日志或异常。数据库只推进一次。此前两次状态游标与审计也分别推进一次。目前可确认应用结算、持久化和重新预约成功，没有发现重复结算或重试风暴；平台产生额外取消记录的底层原因尚无官方确认，不能称为平台零错误。证据见 cloudflare/evidence/production-lifecycle.json。

实时日志精确匹配扫描未发现配置密钥，授权头未以配置密钥原文出现。生产配置未开启持久化请求日志。公网响应及 Git 精确扫描未发现生产密钥或新 PAT 泄露。

预计个人低频使用在免费额度内增量为每月 0 美元，不包含外部模型和通知费用。没有付费资源。不能用初次验收的短时指标保证未来不会超免费额度。免费超限将失败，不会由本代码自动升级套餐。

## 手机与持续运行

实际手机截图已确认 Aru 支持 HTTP 和网页登录。操作步骤见 [手机连接说明](ARU-CLOUDFLARE-CONNECTION.md)。独立授权口令在本机受忽略、权限 0600 的 cloudflare/.dev.vars.phone.txt 中提供，不能提交或发到聊天。

用户已确认手机连接成功，服务端同时确认 Aru 名称的客户端具有有效 access 与 refresh token 记录各 1 条。用户截图进一步确认手机工具目录三个工具已读取、保存且 3/3 启用。Aru 对话回复称已读固定版本手册并复述使用边界，但此前该轮没有可调用工具，不能把这段回复当作工具执行。

用户随后确认手机端核验成功。服务端最终只读核对确认指定事件 aru-phone-connected-20261209 的摘要、便签 aru-phone-handoff-20261209 及会话 aru-phone-acceptance 均已持久化。便签过期时间为 2026-12-09T14:13:56.787Z，符合 2 小时设置。手机 context 调用及便签读回由用户实机确认，事件和便签写入另有服务端数据验证。证据见 cloudflare/evidence/production-phone.json。至此手机授权、三个工具目录和三个工具实际调用分项通过。

服务更新恢复已实测通过。Mac 实际关机后的手机访问仍需本人操作验证，本次没有让 Mac 关机。

实际 15 分钟 Alarm 已在 11:26:48.592、11:41:48.592、11:56:48.592 UTC 连续触发，即北京时间 19:26、19:41、19:56。前两个周期仅由不触发补算的管理 status 观察，逐条 journal 的 settle 时间与计划值一致，见 cloudflare/evidence/production-alarm.txt。第三次有实时日志证据。

已使用项目 transfer CLI 实际完成两份云端一致性备份，存于本机私有 cloudflare/.backups 目录，文件权限 0600，最后一份包含 3 类实际存在文档、11 条审计和三周期调度游标，SHA-256 校验通过。不存在的数据文档按原版默认值恢复；schema 与 schedule 包含在备份协议中。备份包含授权摘要，恢复后应按迁移手册核对和轮换授权，不能直接假设历史授权仍应有效。

发布验收客户端 access token 已实际撤销并复核返回 401，不影响 Aru 客户端。临时 OPERATIONS_TOKEN 已从线上和默认发布 Secret 文件中移除，旧管理凭据访问 /_ops/status 返回 404。SERVICE_TOKEN 与 OAUTH_APPROVAL_TOKEN 保留不变，未重新生成密钥。管理凭据仅有本机私有恢复副本 .dev.vars.operations.json，后续备份需显式临时恢复再关闭，普通发布不会意外重开管理 API。关闭后复核健康及三周期状态仍有效。

对照独立部署前后，knock、black-shadow-b590、ranran-nocturne-relay、ranran-os-remote-mcp 最后修改时间均未改变。没有修改其他生产 Worker、D1、域名或路由。

## 当晚动态桥更新

已接入独立 Aru 触发器，使用加密出箱、Alarm 重试和绑定 OAuth 客户端的第四个 MCP 收件确认工具。唯一标注的连接测试实际发送一次并获手机回执，随后启用原规则 self_signal。临时管理权限再次关闭，旧凭据返回 404。详见 [动态桥接入与边界](ARU-DYNAMIC-BRIDGE.md) 和 cloudflare/evidence/production-aru-bridge.json；此前表格与资源快照为首次核心验收的历史记录。
