# 首次正式部署尝试记录（历史）

本文记录 2026-12-09 首次部署时的权限阻塞，之后已完成重新授权、GitHub 推送、独立部署和公网接口验收。最新情况见 [生产验收报告](CLOUDFLARE-PRODUCTION-ACCEPTANCE.md)。下文保留当时的执行结果。

本地开发分支 codex/cloudflare-free 保留 f4cc950 及修复提交 4ab217e。修复 MCP Origin 验证和 OAuth 撤销。原版 143 项、workerd 9 项以及生产 dry-run 全部通过，证据在 cloudflare/evidence。扫描全部本地可达 Git 历史和工作树，常见私钥、GitHub Token、API Key 模式无命中，该扫描不能证明未知格式秘密绝对不存在。新增测试密钥均运行时随机生成。

GitHub 推送命令已执行，服务器返回 Permission to Lia-kiki/xinchao-dynamic-mind.git denied to Lia-kiki，HTTP 403。目标分支查询通过连接器未找到分支。尚未验证任何远端新提交，不能提供已成功推送的提交链接。需要为本机 Git 使用的 GitHub 凭据开放该仓库 Contents 写入权限，或重新登录具有该权限的凭据。不会重写 main，也不会重建历史来绕过推送权限。

Cloudflare 控制台确认 Workers Free 当前套餐，子域 qianran-lu.workers.dev。核验时账户显示当天 731/100000 请求，为账户整体数据，不代表心潮。现有 Worker 为 knock、black-shadow-b590、ranran-nocturne-relay、ranran-os-remote-mcp；D1 有 knock 和 ranran-os-independent-test。未修改这些资源、DNS 或路由。

尝试使用独立名称 xinchao-mind-free、现有 SQLite DO migration、15 分钟间隔、SHADOW_MODE=true，以及独立随机 Secret 文件执行正式部署。Cloudflare 在读取目标 Worker deployments API 时拒绝 No access to the specified resource，命令退出失败，尚未进行上传或初始化。DO、Alarm、资源指标、公网 HTTPS、OAuth 和 MCP 均未获得云端验收证据。

生成的独立随机凭据只保存在本机 cloudflare/.dev.vars.production.json，文件权限 0600，受 .gitignore 排除，没有提交 Git。本次未将真实个人状态导入任何云端实例。

尝试启动官方 Cloudflare 重新授权流程，被自动审批拒绝，理由为本次用户仅授权使用现有权限部署，新增 workers_scripts、workers_tail 等权限属于权限范围扩大，需要用户明确同意。未通过其他途径绕过拒绝。需要用户批准补齐脚本部署和日志读取权限，再在官方授权页面完成确认。该授权本身不升级套餐，也不购买资源。

下一步在授权恢复后先重试完整分支推送并比较远端 SHA，再重试独立部署，明确选择新状态初始化。公网以 OAuth 完成 MCP 初始化、三工具、重复事件、双窗口、便签及服务更新恢复验证。真实互动必须来自本次用户与助手的实际部署协作，不能伪装手机互动。以管理 status 和 journal 观察无业务请求期间至少两个 15 分钟 Alarm，随后关闭临时管理权限，再交付实际 MCP 地址及固定提交版手册。

当前手机端连接、手机调用工具、Mac 关机后的实测均待处理。请勿将预期地址 xinchao-mind-free.qianran-lu.workers.dev/mcp 视作已上线服务。费用按已核实 Free 配额内预计每月 0 美元，目前没有产生心潮线上用量。尚无心潮 Worker/DO/SQLite/Alarm 的实际资源数据。
