# Shopify UI 回归签名

官方依据：https://help.shopify.com/en/manual/promoting-marketing/seo/crawling-your-store

在 Shopify Online Store → Preferences → Crawler access 为 `jujubit.ai` 创建签名。
将三个完整字段分别存入仓库 Actions Secrets：

| Secret | Shopify 字段 |
| --- | --- |
| SHOPIFY_UI_SIGNATURE | Signature |
| SHOPIFY_UI_SIGNATURE_INPUT | Signature-Input |
| SHOPIFY_UI_SIGNATURE_AGENT | Signature-Agent（保留双引号） |

签名只注入两个回归工作流的测试步骤，不提供给依赖安装或产物构建步骤。
三个值全空保持未签名模式；部分缺失、格式异常或过期时在浏览器业务导航前报错。
这只改变访问身份，不修改 V3 开关、用例、生成授权、通知开关或业务断言。
`sdk_anonymous_id=test` 的原有注入保留；签名也不证明服务端数据隔离。

## 域名与重定向

- 仅精确匹配 `https://jujubit.ai`，不包含 `www`、开发店、Preview 或第三方支付域名。
- Chromium CDP Fetch 在每个请求上独立设置签名；签名覆盖不继承到下一跳，目标仍是签名域名才重新添加。
- 不使用全局 extraHTTPHeaders，也不使用会跨域继承请求头的 route.continue(headers)。
- 不重放生成/加购，不缓冲生成 SSE。已有 DELETE 归属保护仍生效，Node route.fetch 的合法 DELETE 单独加签且禁止重定向。
- 每个新建测试页面都在返回调用方前完成安装。弹窗仅能确保安装完成后的请求被加签，不保证弹窗首个导航；当前回归入口不依赖弹窗授权。
- 禁止 Service Worker，以免请求绕开页面级签名。仅支持现有 Chromium 项目。

## 凭据和证据

启用签名时关闭 Playwright Trace，保留截图、视频和不含请求头的业务诊断。
Trace 可能保存原始请求头，不能仅依赖 GitHub 日志遮罩。不要手动开启 Trace/HAR、打印请求头或把凭据写进测试代码。
运行注解只说明已配置，不证明 Shopify 已接受。页面显示验证或业务失败仍正常失败，不点击验证码。
有效期最长三个月；到期后创建新签名并更新 Secrets，不可原地续期。截图中公开过的签名建议撤销重建。

## 验证

`npx playwright test --config verification/web-bot-auth/playwright.config.ts`

只使用本机回环 HTTP 模拟服务和假签名，不访问真实店铺。macOS 已安装 Chrome 时可加 `QA_VERIFICATION_CHANNEL=chrome`。
覆盖域名边界、跨域302/307、同域重定向、SSE无缓冲、POST不重发及DELETE拦截。
本地模拟通过不代表 Shopify 实际放行；推送后仍需单独授权的线上 smoke/daily 验证。
