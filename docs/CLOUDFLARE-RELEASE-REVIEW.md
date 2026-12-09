# 上线前审查与测试

2026-12-09。保留 f4cc950，继续在 codex/cloudflare-free 开发。

发现并修复 MCP Origin 未校验问题。所有 MCP 请求携带 Origin 时，只接受 OAUTH_PUBLIC_BASE_URL 或显式 MCP_ALLOWED_ORIGINS 列表；手机原生客户端不携带 Origin 时仍正常鉴权。

发现 OAuth 无撤销接口。SQLite 适配增加 POST /oauth/revoke，支持表单或 JSON，要求 token 与 client_id 归属一致，未知 token 和客户端不符统一成功响应，避免泄漏令牌存在性。撤销单个 access 或 refresh token，不自动撤销同客户端其他令牌。该接口复用现有事务持久化，测试覆盖跨重启撤销效果。

已复核原版全部文件存储、附属内存状态、数据库 schema 和拒绝未知版本逻辑、显式非覆盖初始化、审计分批导出、断点续传、SQLite 故障回滚、Alarm 游标、OAuth/MCP 路由、桥队列与 ACK。保持原版状态计算模块不变。

最终本地测试通过原版 143 项及 workerd 9 项，包含 99 跨日周期对照、12 请求并发幂等、双窗口隔离、handoff 过期、数据库重建、OAuth S256/刷新/撤销、桥 SSE/ACK、125 秒无人请求的连续两个 Alarm。Wrangler dry-run 通过。详细输出在 cloudflare/evidence。

已通过 Cloudflare 控制台确认 Workers 当前为免费套餐、子域 qianran-lu.workers.dev，现有四个 Worker 不包含 xinchao-mind-free。API 现有令牌可读 Worker/D1/Zone，套餐、子域及 DO 清单 API 返回 403。域名 Free Website 与 Workers Free 分别核验，不能混为同一套餐证明。

生产和手机端验收必须记录实际结果，本地测试不等同于上线成功。
