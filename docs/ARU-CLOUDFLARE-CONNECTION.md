# iPhone Aru 连接心潮

本次用户提供的实际手机截图确认，Aru 的“新服务”支持 HTTP、SSE，以及请求头、URL 参数、网页登录和无需登录。使用 HTTP 和网页登录接入当前服务。OAuth / MCP 的公网接口已验收，手机最终结果以实际操作为准。

| 设置 | 填写值 |
| --- | --- |
| 名称 | 心潮 |
| 服务标识 | xinchao，或留空自动生成 |
| 服务 URL | https://xinchao-mind-free.qianran-lu.workers.dev/mcp |
| 传输 | HTTP |
| 登录方式 | 网页登录 |
| 工具调用确认 | 初次验收保留每次确认 |
| 响应超时 | 先保留默认 |

保存服务后，如果系统浏览器打开心潮授权页，核对 HTTPS 域名，使用独立心潮授权口令。口令已在本机私有 cloudflare/.dev.vars.phone.txt 中提供，已打开到文本编辑器供本人复制。不要将此文件上传到聊天、GitHub 或发给其他客户端。

授权应返回 Aru。刷新工具目录，预期得到 xinchao_context、xinchao_event、xinchao_handoff_note。如果网页登录没有打开授权页，或回跳失败，保留错误文字以便定位。不要改为无需登录，也不要把 SERVICE_TOKEN 填给手机。

固定版本手册为 [小机手册](https://github.com/Lia-kiki/xinchao-dynamic-mind/blob/4d8e319848035f55b7f91be0c49937bf4dff2df8/docs/小机手册.md)。让 Aru 阅读后，理解驱力只是动态上下文，不构成必须执行的指令。工具不得为改变数值而编造互动。

手机验收可先让 Aru 调用 xinchao_context 读取状态，再根据本次实际部署协作调用 xinchao_event。每个真实事件保持稳定独立的 event_id，重试使用同一值。让 Aru 调用 xinchao_handoff_note 保存一条真实短期交接信息，然后读取 context 检查。不同聊天窗口分别使用独立稳定 session_id。

MCP 工具调用由 Aru 发起。服务器动态桥队列支持未来 Runtime Adapter，当前手机主动唤醒没有完成验证。Mac 关机后的实机检查需要本人从手机继续调用并核对时间，不能以接口模拟结果代替。

授权口令对应服务端 OAUTH_APPROVAL_TOKEN，是批准 OAuth 登录的静态口令，只填在心潮授权网页的“输入心潮授权口令”密码框。它不是 access token、GitHub PAT 或 SERVICE_TOKEN，不转换成 Bearer 请求头。授权码及 access/refresh token 由客户端与服务端通过 S256 PKCE 流程处理。上游授权网页的 Claude 字样为固定文案，核对实际请求方和域名。

2026-12-09 实机结果已更新。用户确认 iPhone Aru 连接与工具验收成功，截图确认三个工具读取保存且 3/3 启用，服务器确认指定手机事件、交接便签和会话已持久化。最初对话未拿到工具时，先在服务设置点击“检查连接”加载保存工具目录，再回聊天新发验收请求。口令与认证方式保持不变。Mac 实际关机后的复测及动态桥主动投递另行验收。
