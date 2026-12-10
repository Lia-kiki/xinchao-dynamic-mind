# Aru 动态桥云端收件调查与隔离原型

日期：2026-12-10，北京时间。基线：心潮已验收提交 `4f142da`，功能基准 v3.2.0 `e6d4bd9`。独立分支 `codex/aru-cloud-receiver`。本轮只读检查生产，没有部署、改 Secret、写事件、改路由、购买或升级套餐。

> 后续实现与实机验收进度见 [部署与验收记录](ARU-CLOUD-RECEIVER-ACCEPTANCE.md)。本文“未实现”条目是调查提交 3a1c450 的历史状态。

## 结论与建议

**可行：将加密收件邮箱独立部署到 Cloudflare Workers + SQLite Durable Object，解除消息中转对 Mac 的依赖。** 用户已实际查看手机版，确认外部触发器可直接填写 HTTPS URL。官方收件协议不要求模型或桌面 Console。现有心潮发送器不必改动状态机，已在两个独立 workerd 实例之间验证发送、持久化、取回和 OAuth 收件确认。

**不能承诺：iPhone 被强退、无网或系统不给后台执行机会时，Aru 仍即时解密并推理。** 云端邮箱、通知提示、手机 SQLite 收件和模型调用是不同阶段。云端持续保存与重试可实现；手机即时运行没有服务端可强制保证的接口。Aru iOS 源码不在公开 Host 仓库中，本轮没有实际接入云端邮箱或证明后台唤醒。

推荐先实施小型云端邮箱，保留现有手机协作者和 MCP。若进一步要求手机完全不运行时也完成模型回合，应另行增加 Linux 云端执行节点，明确身份、模型凭据、预算和作用域；那是执行权迁移，不能把邮箱移云描述成已经实现它。

## 检查依据与当前架构

- 只读核验安装的 Host：macOS LaunchAgent，`RunAtLoad=true`，异常退出重启策略；私有数据目录中的 `state.json` 含 `wakeBridgeEndpoints`、`wakeBridgeEvents`。仅投影集合数量和字段存在性，未复制其他触发器、私人消息或凭据。
- 实际公网清单仍报告 `home-mac`、Host 协议 `stub-0.30`、发布 `0.39.2`。外部触发器能力使用 registration.v2、官方匿名 relay 和 host-ciphertext-only 保留模式。
- 已审查公开 [Aru Host a1d9f4e](https://github.com/Aevella/aru-host/tree/a1d9f4e1d4a3e9a1ae56a0d4a5d0bb483a189f8d)。本轮 `ls-remote` 确认 HEAD 仍是这个提交。读取 README、HOST-LIFECYCLE、architecture、operator-reference、server 路由、wake-bridge、wake-send 及测试。安装版 0.39.2 与公开 0.39.3 不混作同一版本。
- Cloudflare 只读 inventory 仍为原有 5 个 Worker；现有心潮 SQLite namespace 保留，Worker 修改时间仍为 2026-12-09 15:52:07 UTC。公开心潮 `/health` 实际返回 200、3.2.0、shadow。
- 现有 Cloudflare OAuth 过期时先遭 401，使用已有 refresh 授权恢复只读访问，没有重新申请权限。订阅 API `/subscriptions` 返回 403，故本轮**未独立复核当前账单套餐**；昨日实际验收为 Free，本轮没有执行套餐变更。生产前必须再次核对 Free，不能把文档估算当成账单确认。
- 未发现有证据可直接复用的常开 Linux 服务器；这表示本轮资料未证明存在，不表示替用户断言没有任何服务器。

现有链路：心潮 DO/Alarm → Aru Host HTTPS 加密邮箱 → 官方匿名 wake relay → APNs 提示 → iPhone 取回/解密/本地提交 → 本地协作者 → 心潮 MCP receipt。

Host 域名的 HTTPS/Tunnel 只转发回 Mac，域名在 Cloudflare 并不使后面的收件存储自动变成云服务。

## 协议与权限逐项核验

依据：[Host wake-bridge 源码](https://github.com/Aevella/aru-host/blob/a1d9f4e1d4a3e9a1ae56a0d4a5d0bb483a189f8d/src/notifications/wake-bridge.mjs)、[架构边界](https://github.com/Aevella/aru-host/blob/a1d9f4e1d4a3e9a1ae56a0d4a5d0bb483a189f8d/docs/architecture.md)。

| 操作/数据 | 实际语义 |
| --- | --- |
| PUT `/aru/v1/wake-bridge/endpoints/current` | registration.v2；原版允许匿名首次创建，已有端点更新要求原 fetch bearer |
| POST `/aru/v1/wake-bridge/endpoints/{id}/events` | 仅 submit bearer；接受 sealed-event.v1，eventId 相同但密文不同返回 409；202 只说明邮箱保存 |
| GET 同路径 | 仅 fetch bearer；分页 32 条、稳定游标，返回未 ACK 密文 |
| POST `.../{eventId}/ack` | 仅 fetch bearer；表示手机侧提交后的邮箱确认，不等于模型运行 |
| DELETE 事件/当前端点 | 仅 fetch bearer；发送者无删除或收件权限 |
| fetch/submit 凭据 | Host 保存 SHA-256 摘要，权限分离；与心潮 SERVICE_TOKEN 和 OAuth 无关 |
| 内容密钥 | sender/phone 持有 AES-256-GCM 密钥，邮箱只持密文和 key fingerprint |
| relay 路由 | Host 持匿名 routeId、限权 wakeToken；HMAC(endpointId:eventId) 产生稳定 requestId |
| relay 请求 | 只有 schema + requestId，不含心潮正文、密文、协作者或会话目标 |
| 手机目标 | 手机解密后自行映射到协作者/窗口；发送凭据不能选择系统角色或任意会话 |
| 心潮 receipt | 第四个 MCP 工具必须由绑定的 Aru OAuth 客户端及投递中的收件凭证调用；与邮箱 ACK 独立 |

不可将 relay 2xx、APNs 接受或通知横幅用作 Aru 已运行的证据。官方 relay 的源码、运营 SLA、配额与收费承诺不在本次可审查资料内；本轮没有向它发送请求。

## 哪些组件可以移云

| 组件 | 是否依赖 Mac/桌面 | 推荐去向 |
| --- | --- | --- |
| 心潮状态机、OAuth、MCP、原桥出箱 | 已独立，无需再迁移 | 保留生产 Worker/DO，不改核心代码 |
| 密文邮箱、索引、fetch/submit 鉴权、ACK | 不依赖桌面、模型或 Node 子进程 | 独立 Worker + 独立 SQLite DO |
| relay HTTP 通知与失败重试 | 不依赖桌面 | 邮箱 Alarm；固定受信 relay，不接受任意转发地址 |
| 官方 relay/APNs provider key | 属于官方推送边界 | 继续沿用手机登记的匿名路由；不能自行给第三方 App 签发推送权限 |
| 手机密钥、目标映射、本地对话 SQLite | 当前属于 iPhone | 保留手机，不能从 sender bundle 推导或移交执行权 |
| Mac Console | 只是管理界面，关闭不等于关闭 Host Core | 云端邮箱无需它 |
| 完整 Host Core、模型驱动、主动执行副本 | 可在无桌面的 Linux/VPS 运行 | 有额外执行要求时再选，不直接塞进 Workers |
| Codex/Claude CLI、Podman、工作区任务 | 需要真实进程/文件系统及相关授权 | 需要 Linux 主机；本次不启用 |

官方支持 [Linux VPS 无桌面安装](https://github.com/Aevella/aru-host/blob/a1d9f4e1d4a3e9a1ae56a0d4a5d0bb483a189f8d/README.md)。完整 Host 使用 `node:http`、同步磁盘存储、`child_process`、凭据存储和可选容器。Workers 的 [fs 是临时内存文件系统](https://developers.cloudflare.com/workers/runtime-apis/nodejs/fs/)，[child_process 只是非功能性兼容 stub](https://developers.cloudflare.com/workers/configuration/compatibility-flags/)，因此不能不改持久层与执行边界就直接运行完整 Host。邮箱的边界足够小，可独立迁移。

完整 Host 放在 VPS 也不会自动让外部触发器在服务端解密：该路径仍由手机拥有内容密钥。若未来采用 Host-owned 协作者或授权的手机执行副本，应另行验证事件入口、只读授权范围、模型凭据和结果交付；不能伪装为原手机协作者已执行，也不能复用手机 OAuth 凭据冒领 receipt。

## 推荐技术架构

```mermaid
flowchart LR
  M[现有心潮 Worker / DO] -->|稳定 eventId 与 AES 密文| I[独立云端邮箱 Worker]
  I --> D[独立 SQLite DO：端点 / 密文 / ACK / 通知进度]
  D -->|Alarm 与稳定 HMAC 请求| R[官方匿名 wake relay]
  R --> A[APNs 提示：不保证运行]
  A -.后台机会或用户打开.-> P[iPhone Aru]
  P -->|fetch bearer：分页补取| I
  P -->|提交本地 SQLite 后 ACK| I
  P -->|实际进入窗口后 OAuth receipt| M
```

复用的是 Cloudflare 账号、Free 配额、开发工具和现有发送器/测试；**不共用生产心潮数据库、Knock D1 或 Host 域名路由**。推荐另建一个小 Worker 和 SQLite namespace，避免邮箱流量与心潮结算共享锁或故障域。不需要 R2、Queues、Containers、常驻 SSE 或保活进程。

原型代码在 `cloudflare/receiver-prototype/`，生产 Worker 没有 import 它。内部 SQL 表：`schema_info`（版本与一次性注册锁）、`endpoints`（令牌摘要、指纹及 relay 配置）、`events`（密文、创建/ACK 时间、通知次数、下次重试、relay 接受时间及脱敏错误码）。原始 fetch/submit token 不进入表；relay 限权令牌必须持久保留才能离线重试，备份应按私有凭据保护。

操作串行化、写入事务先于网络副作用，失败重试保持相同 requestId。网络/429/5xx 按 1、2、4、8、16、32、60 分钟退避；401/403/404/410 和重定向暂停通知，保存消息供手机补取，只有已认证注册更新才能修复路由。2xx 记作 hintAccepted，不写手机 ACK 或心潮 receipt。Alarm 与状态结算完全分开。下一阶段应增加独立修复 Cron，覆盖调度提交之间的进程中断。

原型每端点最多 1000 条、32 MiB，不足时返回 507，不丢弃未读消息来接受新消息。ACK/删除保留去重墓碑 30 天，过期墓碑可回收。任意跨系统外部副作用不宣称永久 exactly-once；以持久身份、有限去重窗口和独立确认实现恢复。

### 首次注册安全方案

不能照搬原版无限匿名创建。原型默认未知端点 403；可选一次性注册要求 operator 配置精确 origin、开始和截止时间，时间窗最多 15 分钟。一个 SQLite 事务消费唯一名额，成功后持久关闭；重启、端点删除、路由更新均不重开。

下一阶段生成含至少 128 bit 随机部分的独立 workers.dev 名称，将这个短时邀请 origin 私下给手机直接填写，首次注册后移除邀请配置。无需手机额外填写自定义 header，注册后的所有操作使用原 fetch/submit 权限。随机 origin 在首次注册前视同邀请凭据，不能发布到仓库、报告或公开日志；它不替代后续 bearer 鉴权。原型测试使用 `.example.test` 合成域名，不提供真实邀请。

真实手机可能在注册前读取 manifest 或校验地址，尚未实测。原型**没有伪造完整 Host manifest、配对、备份或工作区能力**。下一阶段先抓取脱敏请求路径，若确有 discovery 要求，只实现经核验的最小外部触发器能力声明，再做实机验证；若客户端强制完整配对，则需要受支持的 Host 部署或上游支持，不能靠伪造清单绕过。

## 离线与恢复语义

| 情况 | 应保证 | 不能宣称 |
| --- | --- | --- |
| Mac 关闭 | 新邮箱上线后云端入箱、索引与通知重试不受 Mac 影响 | 本轮 Mac 物理关机实测已完成 |
| 手机暂时退出聊天 | 可保存密文，发送匿名提示；回前台后可分页补取 | 模型后台必然启动 |
| 强退/系统终止 App | 消息仍存云端，等待真实客户端恢复 | 通过 HTTP 强制重新启动 iOS App |
| 手机断网 | 消息保留，补取/ACK 重试，稳定 eventId 去重 | 无网时手机已收到 |
| 提交响应丢失 | 相同 eventId/密文可重试，409 阻止同 ID 不同正文 | 重新加密重试不会冲突 |
| relay 中断 | 通知进度与重试持久化，不回滚已保存消息 | 已成功唤醒 |
| DO 重建/服务更新 | 从 SQLite 恢复队列、注册锁与重试身份 | 单凭 Worker 内存可恢复 |
| 手机入库但模型未调用工具 | 邮箱可以 ACK，心潮仍未收到 receipt | 两种确认可互相代替 |

[Apple 官方说明](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app.md)：后台通知不保证送达、可能被节流，强退/被杀可能丢弃待处理通知。Aru 当前外部触发器收到的是官方 relay 的通用提示，其 iOS 解密、后台网络与模型运行机制未公开，不能把 Apple 通用后台能力当作 Aru 已实现并通过验收的功能。

### 必须保留的过期边界

`src/server.js` 的 self_signal 明确 `ttlHours: 1`，不能为离线交付延长；普通桥默认 168 小时，也不能一律改为 1 小时。原发送器的 sealed-event 外壳不带 `expiresAt`，邮箱不知道心潮准确过期时间。旧 MCP receipt 到期会拒绝确认，但不阻止一个长期滞留的旧密文被手机取回。

上线前必须补齐**传输元数据**：发送适配器携带原 delivery.expiresAt，邮箱到期停推并留下过期墓碑、从待处理列表排除；加密文本注明原生成/到期时间，防止将旧提示当作此刻状态。这不改变计算规则或 TTL。需要新增兼容测试与手机实测后才能部署；本轮未改已验收发送器，**当前原型没有实现此扩展，不能作为最终生产版发布**。离线恢复测试证明消息保存，不证明任意久之后提示仍有效。

## 实际验证结果

本轮所有原型运行于本机 Miniflare/workerd + 磁盘 SQLite，外网 relay 和手机为合成替身；不是 Cloudflare 正式部署或真实 APNs 测试。

| 测试 | 实际结果与证据 |
| --- | --- |
| 原版 npm test | 143/143，通过；`receiver-prototype/evidence/upstream.txt` |
| 已验收云适配器回归 | 16/16，通过；含状态/99 周期/OAuth/MCP/窗口隔离/幂等；`evidence/regression.txt` |
| 本轮邮箱原型 | 12/12，通过；`evidence/workerd.txt` |
| Wrangler dry-run | 独立禁用配置构建通过；`evidence/build.txt`；不是部署 |
| 生产只读健康 | HTTPS 200，3.2.0，shadow；没有写互动或调整驱力 |
| 生产修改核对 | Worker inventory 的修改时间未因本轮变化；没有新增 Worker/namespace |

12 项原型测试覆盖：官方 AES sender 互通；官方 Host 源码作为 protocol oracle；并发同事件去重；磁盘 reopen；ACK 后模糊重投不复活；relay 响应丢失后稳定 HMAC；重定向拒绝、撤销暂停与认证修复；fetch/submit/端点隔离；坏 JSON/超限/游标；分页与事务回滚；容量拒绝不驱逐；无 HTTP 轮询时真实 Alarm；完整快照恢复新库与拒绝覆盖；一次性注册竞争、时间窗、重启与删除；两个独立服务通过原心潮 OAuth receipt 最终确认，原状态保持不变。

首次测试因沙箱不允许回环监听而 EPERM，获本机隔离测试权限后重新完整执行通过，没有删测试或放宽断言。公开 Host 的两个参考模块为 Apache-2.0 原样副本，保留许可证与 NOTICE；没有使用或发布 Knock 代码。

## 费用与资源

按 2026-12-10 核对的官方文档：[Workers 价格](https://developers.cloudflare.com/workers/platform/pricing/)、[DO 价格](https://developers.cloudflare.com/durable-objects/platform/pricing/)、[DO 限制](https://developers.cloudflare.com/durable-objects/platform/limits/)。

| Free 资源 | 当前公开额度 |
| --- | --- |
| Worker 请求 | 100,000/日，HTTP CPU 10 ms/次 |
| SQLite DO 请求 | 100,000/日，包含 Alarm |
| DO duration | 13,000 GB-s/日 |
| SQL | 读 5,000,000 行/日、写 100,000 行/日；setAlarm 也计一次写 |
| SQL 存储 | 账号合计 5 GB，Free 仅支持 SQLite DO |

额度与同账号其他项目共享，不是为心潮新增一份。免费超限失败，不由本代码自动升级收费。不要使用长驻 SSE 或高频空轮询占用 duration。

估算场景：每日 20 条、每条约 2 KiB，手机正常补取与回执，按每条 10 次传输/确认操作留余量，新增请求约 200/日；20×30×2 KiB 约 1.2 MiB 正文，加索引/墓碑/配置后预留数 MiB。心潮既有 96 周期/日与每小时修复另计，发送端等待 receipt 的重试也另计。无收件时新邮箱不需要固定周期轮询。极端离线下通知每小时退避、原发送器最多每 5 分钟重试，必须按实际 TTL 和积压数量测资源，不能据正常场景保证永不超限。原型未测生产 CPU/SQLite 账单。

**推荐邮箱：在 Free 共享额度内预计新增 0 美元/月，本轮实际新增云资源与服务费用为 0。** 官方 relay 的持续服务、配额与收费条款未获得可核实承诺；沿用当前路由不等于有 SLA。外部模型费用不包含在邮箱估算。

备选完整 Linux Host：若以后确认已有常开主机，可复用它；目前没有已验证可直接使用的云主机。若另购，只作价格参照，[AWS Lightsail 当前 Linux 公网 IPv4 套餐](https://aws.amazon.com/lightsail/pricing/) 列 1 GB 7 美元/月、2 GB 12 美元/月；这是公开基础实例价格，不是已测试容量推荐或总价，地区、税、快照、流量和模型费用另核。未开户、未购买。Cloudflare Containers 不是本次 Free 邮箱所需资源，不建议为邮箱迁移先升级 Paid。

## 下一阶段实施与验收门槛

1. **在当前独立分支补齐上线条件**：准确 expiry 元数据兼容、过期墓碑、最小 discovery 契约、独立修复 Cron、备份/恢复 CLI 与 schema 升级对照；对注册邀请、配额和日志做独立安全复核。不要用测试专用 `fixture.js` 作为正式入口。
2. **经下一轮部署授权后建立独立云端 staging**：复核账号 Free、专用 Worker 与 namespace、新随机邀请 origin、短时注册窗口；不绑定旧 Host/Knock 域名和存储，真实 Secret 只放 Cloudflare 与私有文件。新测试触发器由手机创建，选明确测试窗口；本轮没有代替用户创建它。
3. **实机分层验收**：手机直接 HTTPS 注册、官方 relay 路由登记、发送一条明确连接测试，分别记录入箱、relay 接受、手机入库 ACK、窗口出现、原 OAuth receipt。若手机要求未实现的 Host 能力，保留失败证据，不能伪造完整 Host。
4. **故障矩阵**：Mac 真正关机且断开 Tunnel 后仍能云端入箱/取回；手机前台、后台、强退、断网后重开分开记录。后台若只保存不推理，应明确归类为“可恢复收件”，不得标记“即时自动运行”。模拟服务更新、DO 重建、503、丢响应、401、游标丢 ACK、重复 receipt、过期提示。每项都检查无重复心潮互动、会话不串窗。
5. **最后才切换生产发送目标**：保存完整私有快照，先等旧目标 pending 全部 delivered 或依原 TTL 结束。保持同一 MCP/OAuth 客户端时不重建授权。仅更新独立 Aru sender bundle，旧出箱的目标 fingerprint 本来会使它暂停，不能批量改 fingerprint 偷转旧密文。先一条测试，确认后再观察自然 self_signal。
6. **回滚**：保留旧 Mac Host 和原 sender bundle，但切回之前也要处理新目标未确认项；两目标密文和 eventId 不互相替换，不导入整个 Host state，不改原队列。保留新邮箱私有备份，关闭邀请和临时管理权限，不删未交付消息。

本轮可交付的是经过实测的协议/存储原型与迁移设计。云端邮箱正式部署、iPhone 接入该新邮箱、Mac 关机验收、强退后的实际行为、自然驱力提示，以及可选云端模型执行均为待处理，未冒充完成。
