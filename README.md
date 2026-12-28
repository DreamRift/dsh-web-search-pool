# dsh-web-search-pool

GitHub：<https://github.com/DreamRift/dsh-web-search-pool>

为 DeepSeek Harness（DSH）提供 Tavily / Exa 多 key 网页搜索与抓取。插件在运行时接管
`ctx.web.search` / `ctx.web.fetch`，模型仍然使用 `web_search` / `web_fetch`，但请求走
自己的 key 池：按 RPM 调度、失败切换、429 冷却与 Tavily 月度额度门禁，不消耗 DeepSeek
官方搜索 / Fetch API 额度。

## 功能

- Tavily / Exa 多 key 池，支持按供应商优先级加权轮询或最少使用调度
- 单次搜索内每个 key 只尝试一次，5xx / 超时 / 429 自动换 key、换供应商
- 搜索高级参数：`answer`、`advanced` 深度、主题、时间范围、域名过滤；`auto` 可按查询语义落定
- `web_fetch` 走 Tavily Extract，默认 `basic` 深度控制成本
- Exa 匿名免费层（不填 key 即用，全局 1 次/秒）
- 密钥只通过 DSH credentials 以环境变量引用保存，不写入设置、日志或仓库
- 可逆接管：关闭插件或卸载后恢复宿主原有搜索 / 抓取实现

## 兼容性

适配 DSH `0.1.7+ / 0.2.0+ / 0.3.0+ / 0.4.0+`，当前实测基线为桌面版 `0.4.0-rc.1`。
兼容范围以 `package.json` 的 `engines.dsh` 与 peer 声明为准；新宿主版本需要重新核对
实际契约，不按版本号大小推定兼容。

## 安装

插件已发布到 npm：<https://www.npmjs.com/package/dsh-web-search-pool>。

- 桌面版：**设置 → 插件 → 安装**，输入 `dsh-web-search-pool@0.8.0`（省略 `@版本` 即最新版）。
- CLI profile：`dsh plugin --profile <profile> add dsh-web-search-pool@0.8.0`。

安装后在插件页打开 `dsh-web-search-pool` → `web-search-pool` 行 →「配置」，添加
Tavily / Exa 的凭据引用（如 `TAVILY_API_KEY_1`）并在 DSH 凭据中写入密钥即可。

## 工作方式

```text
web_search / web_fetch
  └─ ctx.web.search / ctx.web.fetch（运行时可逆 wrapper）
       ├─ enabled → SearchPoolProvider（多 key 调度 + Tavily / Exa 适配）
       └─ disabled → 宿主原 provider
```

插件同时接管 DSH 0.3.0 起的 `ctx.web.searchReady` / `fetchReady`，确保池可用时工具对 Agent
可见；`fetchReady` 只认 Tavily（Extract 未接 Exa）。0.8.0 起兼容 DSH 0.4 的
`remote:credentials` 关联服务键，同时保留旧线的 `remote.credentials` 回退。

## 安全

- API key 仅以 DSH credentials 引用（环境变量名）保存，不进入 `cordis.patch.yml`、日志或 Git。
- `fallbackToOfficial` / `fetchFallbackToOfficial` 默认关闭：启用插件即完全替代对应能力，
  失败时返回中性的「暂不可用」错误，不向模型暴露供应商实现细节。
- 发布前会扫描历史快照，确认没有个人路径、邮箱或真实 key 被提交。

## 开发

本仓库保留运行时代码与资源；测试、详细机制文档和发布脚本随 npm 包发布。

## 发布

每次发布同时更新 npm 包（`npm publish --access public`）与 GitHub 仓库 `main`。
GitHub 仓库只保留运行必需文件（`src/`、`locale/`、`cordis.patch.yml`、`package.json`、
`LICENSE`、`README.md`），详细文档、测试与发布脚本随 npm 包发布。

[MIT License](LICENSE)
