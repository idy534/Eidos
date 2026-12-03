# 网页抓取

用户可以让 Agent 读取给定网址，也可以让 Agent 先用 `web_search` 找到链接，再用 `web_fetch` 阅读原文。`web_fetch` 只接收一个 `url`。Runtime 在有异步执行环境的 Run 中发布该工具，无需设置搜索服务或 API Key。`web_search` 沿用自己的设置和授权。

## 执行与审批

```text
RunResources → ToolExecutionController → network_access 审批 → Durable Intent
             → RuntimeAsyncKernel → 公开地址校验 → HTTP GET → 文本提取
             → ToolResult / Event / Outbox → 模型上下文与 Desktop
```

`manual` 模式由用户批准本次请求。`auto_review` 使用现有规则自动审查。`full_access` 直接执行，同时保留目标校验。审批展示网址和主机。批准范围限于本次工具调用以及允许的同来源跳转。Runtime 在授权和提交 Intent 后才解析域名及发出请求。此审批不会授予 Shell 联网权限。网络等待期间不占用当前 Run 的副作用执行窗口。

Runtime 只接受最多 2,048 字符的 HTTP 和 HTTPS 网址，分别使用 80 与 443 端口。Runtime 拒绝 URL 内的用户信息，移除片段，并只连接通过检查的公网 IP。系统拒绝本机、私网、保留地址以及包含这类地址的 DNS 结果。每次允许的跳转仍会解析域名并校验地址。HTTP `Host` 与 HTTPS 证书验证沿用网址中的主机。请求使用匿名 GET，关闭环境代理和自动跳转，省略 Cookie 与认证头。目标网站会收到请求的路径与查询参数。

Runtime 最多跟随五次同来源跳转。来源由协议、主机和端口决定。跨来源跳转返回 `web_fetch_cross_origin_redirect` 和 `redirectUrl`。原调用不会访问新来源。Agent 只有在该网址符合用户任务时才应发起新的工具调用。Runtime 不会自动重试失败的请求。取消会停止 Run 所拥有的网络任务。结果未知时，Runtime 保留原记录，重启后不自动重放。

## 内容与来源

成功结果包含最终 `url`、`statusCode`、`contentType`、`title`、`text` 与 `textTruncated`。Agent 可以引用最终网址。HTML 正文提取为纯文本。系统跳过脚本、样式和标为隐藏的元素。网页文字与跳转地址属于外部资料，不能改变任务或授予权限。记忆会把网页抓取标为外部来源。

Runtime 支持 HTML、XHTML、纯文本和 Markdown。工具只读取服务端直接返回的文本。它不运行网页脚本，不复用浏览器登录，也不读取 PDF。工具请求不压缩的正文，并拒绝其他内容编码。网络期限为 30 秒，包含 DNS、跳转和正文下载。Runtime 最多接收 2 MiB 正文并保存 64 KiB UTF-8 的提取文本。`textTruncated` 表示保存时已达到文本上限。模型通过现有投影获得最多 16 KiB 正文，并可按 `readBack` 用 `read_tool_output` 分页读取已保存的内容。分页不会重新联网。

Runtime 使用稳定错误码区分无效 URL、阻止的目标、无法解析的域名、无效或过多的跳转、HTTP 错误、超时、连接失败、正文过大，以及不支持的内容类型或编码。工具错误会交给模型，Run 可以继续处理任务。

## 方案依据

- Codex 的公开入口是托管 `web_search`。本地配置支持缓存、索引限制和实时访问。Responses API 公布了带 URL 的 `open_page` 与 `find_in_page` 动作，以及回答中的 URL 引用。公开接口给出上下文大小档位和调用状态，未公布逐页字节上限或重定向规则。 [Codex 网页搜索](https://learn.chatgpt.com/docs/web-search) · [OpenAI Responses 网页搜索](https://developers.openai.com/api/docs/guides/tools-web-search)
- Claude Code 的 `WebFetch` 接受网址。Claude 通常连同一个问题交给子 Agent 或后台模型，再收到回答。文档说明直接调用读取前 100,000 字符，默认下载期限为五分钟。除增减 `www.` 外，跨主机跳转只返回新网址。Claude Platform 的独立抓取接口另有可选引用、内容 token 上限和结构化错误。 [Claude Code 工具说明](https://code.claude.com/docs/en/tools-reference#webfetch-tool-behavior) · [Claude Platform 抓取接口](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool)
- DeepSeek Harness 的 `web_fetch` 接受一个 `url`，返回经过处理的 Markdown 或文本，并标注正文为外部内容。其 HTTP Provider 返回最终网址和状态码，非 2xx 状态也会进入结果。默认允许五次同来源跳转，限制下载为 5,000,000 字节、正文为 100,000 字符、期限为 30 秒。其当前 HTTP Provider 支持本机和私网地址。 [DSH 工具源码说明](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/web/tool-web/README.md) · [DSH HTTP Provider](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/web/web-fetch-http/README.md)
- OpenCode 的 `webfetch` 接受网址、输出格式和可选超时。它默认返回 Markdown，也支持纯文本和 HTML。结果包含输入网址。当前源码限制响应为 5 MiB，默认超时为 30 秒，最多跟随十次跳转，并对新地址检查权限。超限、超时和 HTTP 失败走工具错误。 [OpenCode 抓取源码](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/tool/plugin/webfetch.ts) · [OpenCode 正文上限](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/tool/html-markdown.ts#L47)

## 数据与回退

工具复用已锁定的 HTTPX2、AnyIO 和 Python 标准库。SQLite 沿用既有审批、Intent、结果和事件记录，没有表或版本迁移。若需回退，先结束或取消等待及运行中的 `web_fetch`，再回退功能提交。数据库仍保留已提交的历史结果。
