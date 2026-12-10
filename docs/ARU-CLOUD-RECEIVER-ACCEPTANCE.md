# 独立云端邮箱部署与验收

基线 3a1c450，分支 codex/aru-cloud-receiver，2026-12-10（北京时间）。本文接续调查报告，明确区分代码测试、独立云端测试和生产切换。生产心潮收件地址尚未切换。

## 已实现

- discovery.js：持久 serverId、公开健康检查和最小 external-wake-bridge 清单，字段对照公开 Aru Host。没有声明未实现的配对、桌面、工作区或模型执行能力；真实 Aru 解码兼容性须手机验证。
- schema.js：v1 → v2 原子可重复升级，未知 schema 拒绝；已有凭据与密文保留，缺少源有效期的旧消息隔离，不猜测新 TTL。
- worker.js / aru-adapter.js：仅传输源 delivery.expiresAt，保留原驱力计算和 1 小时 self_signal TTL；新密文中标明生成/到期时间。邮箱拒收已过期新消息，到期停止通知与补取，保留墓碑；重复 ID 的密文、有效期不可变。已在途或已被手机下载的内容无法远程抹去，需同时依靠有效期文案及原 MCP 过期拒绝。
- operations.js / transfer.mjs：冻结全表快照，分批传输、SHA-256 校验、AES-256-GCM 本地加密、0600 文件与 0700 目录、拒绝覆盖。恢复默认关闭，要求通知暂停和未使用空库；支持中断续传、前缀校验、跨表原子提交与完整回滚，保留原 serverId/注册锁/审计/通知身份。恢复后不自动解除通知暂停。
- 每小时修复 Cron + 持久 Alarm：补建遗失 Alarm、恢复失败重试、过期与转移快照清理。隔离 staging 可用五分钟修复观察，生产模板仍是每小时。
- acceptance.js：仅 STAGING_ACCEPTANCE=true 时开放隔离验收页和专属 aru_cloud_receipt MCP 工具。独立 Bearer 不复用生产 OAuth/Service Token；生产 OAuth 与四个原工具均保持原认证机制。测试回执验证密文中随机凭证并要求手机 ACK，重复确认幂等，不写真实互动或驱力。

## 证据分类

1. 入箱 accepted：SQLite 已保存稳定事件 ID / 密文。
2. hintAccepted：官方匿名 relay 返回 2xx，**不是 Apple APNs 送达回执**。
3. phone ACK：手机按官方契约提交本地 SQLite 后确认；不能由发送者代替。
4. processed：Aru 真实窗口调用隔离 MCP 工具并提交正确随机凭证。
5. user-attestation：本人记录 Mac 关机、iOS 通知出现、消息窗口可见及手机前台/后台/强退/恢复模式；单独标记为用户观察，不冒充服务器自动证明。

不能从 1 推断 2–5，也不能从 2 推断 3 或模型运行。正式报告需要逐项列出实际证据时间。Apple APNs 内部接受状态若无官方 relay 明确凭证则记为不可见，不能写“系统推送成功”。

## 本地检查

从 cloudflare/ 执行 `npm run test:receiver`（含原 12 项及新增正式验收专项），`npm test`（现有 16 项 workerd）。仓库根目录 `npm test` 为原版 143 项。构建命令：`npx wrangler deploy --dry-run --config receiver-prototype/wrangler.example.jsonc`。dry-run 不算云端部署。

专项包括真实 workerd 到期 Alarm、无请求进展、v1 升级、身份恢复、冻结快照期间继续收件、多页恢复、错误密钥/篡改/覆盖拒绝、恢复前缀不一致和孤立事件导致完整回滚。真实手机和物理关机的结果在后续独立记录中登记，本地替身不作为实机证据。

## 私有备份操作

通过环境变量提供 MAILBOX_ORIGIN、MAILBOX_OPERATIONS_TOKEN、MAILBOX_BACKUP_KEY_FILE（32 原始字节、0600）。不要在命令行参数或聊天中填写 Token。命令仅引用文件名：

```sh
node receiver-prototype/transfer.mjs backup /private/path/mailbox.snapshot.enc
node receiver-prototype/transfer.mjs status
node receiver-prototype/transfer.mjs restore /private/path/mailbox.snapshot.enc --confirm-origin https://empty-mailbox.example.test
```

恢复目标必须为空且通知暂停；需要显式 RESTORE_ENABLED=true。备份密钥独立保存，不能只备份加密文件而遗失密钥；也不能将两者提交 Git。快照含限权 relay 凭据，应视为私有凭据数据。端点 fetch/submit 原文不在数据库，Cloudflare Secret 与内容加密密钥不在快照中。转移工作副本不是业务真相，恢复不会复活未完成的旧转移会话。

## 部署清单

- 控制台确认 Workers Free，本轮已实际读取“免费 / 当前套餐 / US$0”。不升级、不买资源。
- 单独 Worker、单独 SQLite namespace，无其他项目的路由、D1、服务绑定。首次使用 workers.dev。检查名字未占用及账号 Cron 空位。
- 配置 MAILBOX_PUBLIC_ORIGIN、固定官方 RELAY_BASE_URL、REQUIRE_EXPIRY=true、MAILBOX_ENABLED=true、RESTORE_ENABLED=false。生产 STAGING_ACCEPTANCE=false。
- 短时注册使用私有高熵邀请 origin，最多 15 分钟，仅一次；成功后删除邀请配置，注册锁保留。地址仅在本机私有文件交付，不作为公开日志或仓库配置。
- 管理 token、隔离验收 token、隔离 MCP token 各自独立，强随机，保存在 Cloudflare Secrets。生产不需要隔离验收 Secret；管理操作结束后删除管理 Secret。
- 模板是默认禁用的 wrangler.example.jsonc，不能原样当正式部署。fixture.js 永不作为公开入口。
- 隔离 staging 的实例切换只用于合成源/空库恢复/新手机测试槽；正式环境忽略 MAILBOX_INSTANCE，使用固定单例。手机注册后的 live 槽不再切换。
- 发布前后扫描 Secret、私有备份、发件凭据与 Git；核对生产 Worker 修改时间未变。

## 迁移步骤（正式切换仍需授权）

1. 在独立 staging 中先以暂停通知的合成数据完成云端备份与空库恢复，不向官方 relay 发测试垃圾请求。然后使用全新空的手机测试槽，关闭恢复、解除暂停。
2. 手机先用有效的完整 aru://pair 链接配对独立节点，再新建独立测试触发器并选择该节点，指定独立测试窗口，导出全新测试 sender bundle 到本机私有文件。不要改原心潮/Knock 触发器。
3. 手机添加隔离 MCP 服务，HTTP + 请求头 Bearer，刷新出唯一 aru_cloud_receipt 工具。此工具只确认测试，不替代生产 OAuth。
4. 先验证前台；再分别验证后台、强退、断网恢复、过期不投递。每种情形一条明确标注且唯一 ID 的测试，沿用原 ID 重试，不制造真实互动。
5. 关机前把验收页和独立验收口令准备到手机。由本人真正关 Mac；关机后用 iPhone 蜂窝网络打开验收页，发送已准备密文或等待云端预定 Alarm。记录时间、通知及 Aru 窗口结果；云端保存 ACK 和模型回执。Mac 重新开机后读取证据，不能把停止 Host 进程或断开 Tunnel 写成物理关机。
6. 验证服务更新后状态不丢，实际修复 Cron 在无本机参与期间执行。只有关键分层验收均通过，才请求正式生产切换授权。
7. 获准后先完整备份生产心潮和目标邮箱，等待旧目标 pending 全部送达或按原 TTL 结束。发布仅传输有效期的兼容发送器后再更新独立 sender bundle；不批改旧 outbox fingerprint，不转投旧密文，不改状态机或 OAuth 客户端。
8. 一条真实切换测试通过后，观察自然 self_signal；关闭临时管理和邀请。记录代码 SHA、Worker 版本和实际资源指标。

## 回滚

保留已验收 4f142da、原私有 sender bundle 和原 Host。切换前失败直接停止 staging，不改生产。切换后若故障，先暂停新目标通知并冻结未确认项，备份后按投递身份核对，避免双端重放；再恢复原 sender 配置。新旧密文与目标 fingerprint 不互换。未知状态保持未确认，不为了清队列伪造 receipt。

数据库故障时保留坏库，使用另一个空库和已校验私有快照恢复，恢复期间通知暂停。核对 origin/serverId/目标归属/TTL/授权后再恢复通知。不覆盖现有非空库，不删除未交付消息。

## 初始验收边界（历史阶段，最新结果见文末）

本次代码与隔离测试不等于 Aru 手机已接入新邮箱。真实 Cloudflare 部署、手机注册、iOS 通知、物理关机及实际模型回执均需后续真实证据；在这些项目确认前不申请正式切换。

## 实机入口纠正与配对补充

用户截图确认：手机的“填写地址”实际进入“配对新节点”，要求完整 aru://pair 链接；不能仅粘贴 HTTPS 根地址。前述直接地址流程尚未通过实机，已停止发送。导出的错建测试凭据仍指向 Mac Host，云端计数 0，没有把它当成云端注册成功。

独立节点已补齐官方 pairing-envelope / pairing-grant 兼容流程、诊断与持久设备授权：十分钟单次令牌，只存摘要，消费与设备凭据摘要在同一事务持久化；支持撤销、过期和重放拒绝。清单只宣告已实现的配对/诊断/外部收件能力。设备凭据只用于本节点授权，不代替邮箱 fetch/submit、备份管理或 MCP 专属凭据。

SQLite 升为 v3，原子添加 pairing/devices；v1/v2 原状态保留。加密备份容器仍使用版本 2 记录格式，header.schema 标记真实版本，恢复兼容 v2/v3 并包含新授权表。设备撤销与邮箱端点撤销属于两套独立能力，不能误认为撤销设备凭据会自动撤销已经签发的邮箱 fetch/submit。

正确手机顺序：粘贴本机私有文件里的完整 aru://pair 链接 → 确认配对到“心潮独立云端邮箱（仅收件）” → 回外部触发器选择此新节点 → 新建测试触发器并导出 JSON → 校验目标确为云端 → 再接入隔离 MCP 与发送测试。真实手机配对及收件验证仍待进行，生产设置保持不变。

## 实际前台链路

独立新节点已由真实手机完成配对和触发器注册，导出 submitURL / token 摘要均与新云邮箱匹配。首次测试 probe-foreground-20261210-001 经过公网 submit bearer 入箱、匿名 relay 2xx、真实手机 ACK 及有效 aru_cloud_receipt。模型最初只打开目录与读取参数契约，用户发“继续实际调用”后才完成收件工具；因此记录为手动续接，不宣称自动模型处理。通知横幅与物理关机尚未验证。

关机验收页改为下拉选择测试、分层时间展示和可选标签页口令记忆。断网计划仅能安排预先批准的测试密文；短效过期夹具仅缩短未投递测试有效期，不延长任何真实投递。强退前后观察均追加保留，不能以最后一次观察覆盖之前的未收件事实。25 项本机专项测试通过，新增页面与计划不等于实机关机验收通过。


## 2026-12-10 实机关机后的只读核验

分支验收检查点 ed2f5c6，26 项接收端专项测试通过。真实云端元数据见 cloudflare/receiver-prototype/evidence/macoff-actual-20261210.json。采集仅使用隔离验收权限，未恢复管理接口、未修改生产收件地址。

- Mac 关机测试：16:31:02 入箱，16:55:23 手机 ACK，16:55:48 有效 Aru 工具回执（北京时间）。本人关机观察已记录；重新开机后采集器确认启动时间变化，以上入箱与两层回执均早于本次启动时间。证据支持脱离 Mac 的收件和工具处理；方法为本人观察＋重启时间＋云端时间，不是硬件关机证明。
- 断网补取：16:40:28 入箱，16:55:23 手机 ACK，16:56:08 有效工具回执。
- 强退恢复：16:48:47 入箱，16:55:24 手机 ACK，16:56:39 有效工具回执。用户截图表述为重开后收到；不据此宣称强退期间后台模型执行。
- 短效夹具：16:40:31 入箱，16:40:49 到期；没有手机 ACK 或工具回执。匿名中继曾接受提示，这不等于手机取到过期正文；是否在实际聊天窗口未出现，仍待本人确认。
- 云端修复计数 43，状态读取时最近一次修复存在，关机期间定时计划实际入箱。读取接口不触发修复，计数不等同于独立 Alarm 执行次数。
- 部分本人观察在工具回执前保存，不能把其中的“窗口未看到”覆盖为后来的成功。所有原观察保留。通知勾选属于本人观察，中继 2xx 不是 APNs 送达凭证；端到端时间差不能解释成后台即时唤醒。

待核实：过期正文确实未出现、三次处理是否需要人工续接、后台可见通知具体条件。生产迁移尚未获准，也未执行；原心潮、Mac Host、Knock 和然然 OS 配置保持本轮边界。


## 本人补充确认与生产前准备（2026-12-10）

本人明确确认：短效过期消息没有出现在窗口；打开 Aru 后自动补取并调用收件工具，不需要催促。与先前前台首次试验的手动续接分开保留，不能改写历史。对应 phone-user-confirmation.json。证据支持恢复后的自动处理，不支持“强退期间持续运行模型”。

生产入口另增 production.mjs：直接构建 worker.js，不包含 fixture，关闭 STAGING_ACCEPTANCE；验证测试/管理入口关闭、跨站拒绝、无配对拒绝注册，以及真实配对注册后移除管理权限、重启持久化和重复投递墓碑。详见 production-readiness.txt。

生产执行清单与回滚以 ARU-CLOUD-RECEIVER-CUTOVER.md 为准。尚未创建生产邮箱、切换心潮发送凭据或改变 OAuth；生产执行必须另获授权。
