# dsh-web-search-pool

GitHub：<https://github.com/DreamRift/dsh-web-search-pool>

为 DeepSeek Harness（DSH）提供多供应商、多 key 的网页搜索与抓取：支持 Tavily、Exa、Brave、Serper、SearXNG、Firecrawl 及自定义来源。插件在运行时接管
`ctx.web.search` / `ctx.web.fetch`，模型仍然使用 `web_search` / `web_fetch`，但请求走
自己的 key 池：按 RPM 调度、失败切换、429 冷却与 Tavily 月度额度门禁，不消耗 DeepSeek
官方搜索 / Fetch API 额度。

## 功能

- 多供应商多 key 池：Tavily、Exa、Brave、Serper、SearXNG、Firecrawl 与 `providers.custom[]` 自定义来源；按供应商优先级加权轮询或最少使用调度，未列入优先级的供应商 / 自定义来源自动追加到末尾
- 单次搜索内每个 key 只尝试一次，5xx / 超时 / 429 自动换 key、换供应商
- 搜索与抓取独立开关：`enabled` 为总开关，`searchEnabled` 关闭时 `web_search` 委托回官方/宿主原实现（不影响抓取），`fetchEnabled` 控制 `web_fetch` 接管
- 搜索高级参数：Tavily 支持 `answer`、`advanced` 深度、主题、时间范围与域名过滤；Exa 支持 `useAutoprompt`、`highlights` / `summary` 深度提取、域名与起始日期过滤；`auto` 可按查询语义落定，`off` 关闭同维度派生参数；Brave / Serper / SearXNG / Firecrawl 以空值表示不传；各供应商高级参数可在设置页「高级功能」按供应商编辑、保存即热生效
- `web_fetch` 走 Tavily Extract，默认 `basic` 深度控制成本
- Exa 匿名免费层（不填 key 即用，全局 1 次/秒）；SearXNG 配置实例地址后可无 key 匿名访问
- 设置页：0.10.1 起位于 **插件 → 搜索 Key 池 → 设置** 标签页正文顶部（包级 `plugins.bundle.config`，不再折叠进组件行），同时保留左下角 **设置 → 搜索 Key 池** 分区（`settings.section`）共用同一界面；分为概览、供应商与 Key、高级功能、用量、备份与恢复五区；总开关与搜索/抓取开关点击即保存，供应商与高级参数共用供应商选择器，Key 默认折叠为摘要行，供应商优先级可视化排序；密钥输入 write-only，不显示明文、不提供复制按钮
- 用量展示与独立定时刷新：「用量」分区按供应商显示重置周期内已用 / 总额 / 剩余与进度条；额度刷新与搜索/抓取完全解耦，由独立定时器按周期自动刷新（默认 75 秒/次，叠加每把 Key 每 10 分钟最多 8 次的安全预算与 429 Retry-After 冷却退避，低于 Tavily 官方 10 次/10 分钟限流），也可手动刷新；部分失败时保留上次成功额度并标明小计口径
- 备份与恢复：导出配置与密钥（默认明文，可选密码加密 scrypt + AES-256-GCM）；导入先返回差异预览，确认后先写凭据再写配置，失败回滚
- 密钥只通过 DSH credentials 以环境变量引用保存，不写入设置、日志或仓库（用户主动导出的备份除外，见「安全」）
- 外部内容进入模型前统一清洗：拒绝 URL 内嵌凭据与跨源最终地址，清除不可见字符与隐藏 HTML
- 可逆接管：关闭插件或卸载后恢复宿主原有搜索 / 抓取实现

## 兼容性

适配 DSH `0.1.7+ / 0.2.0+ / 0.3.0+ / 0.4.0+`，当前实测基线为桌面版 `0.4.0-rc.1`。
兼容范围以 `package.json` 的 `engines.dsh` 与 peer 声明为准；新宿主版本需要重新核对
实际契约，不按版本号大小推定兼容。

## 安装

插件已发布到 npm：<https://www.npmjs.com/package/dsh-web-search-pool>。

- 桌面版：**设置 → 插件 → 安装**，输入 `dsh-web-search-pool@0.10.2`（省略 `@版本` 即最新版）。
- CLI profile：`dsh plugin --profile <profile> add dsh-web-search-pool@0.10.2`。

安装后在 **插件 → 搜索 Key 池 → 设置**（或左下角 **设置 → 搜索 Key 池**）的「供应商与 Key」
添加凭据引用（如 `TAVILY_API_KEY_1`）并在 DSH 凭据中写入密钥即可。

## 工作方式

```text
web_search / web_fetch
  └─ ctx.web.search / ctx.web.fetch（运行时可逆 wrapper）
       ├─ 对应开关开启 → SearchPoolProvider（多供应商多 key 调度 + 适配器）
       └─ 总开关或对应开关关闭 → 宿主原 provider
```

插件同时接管 DSH 0.3.0 起的 `ctx.web.searchReady` / `fetchReady`，确保池可用时工具对 Agent
可见；`fetchReady` 只认 Tavily entry（Extract 仅接 Tavily）。0.8.0 起兼容 DSH 0.4 的
`remote:credentials` 关联服务键，同时保留旧线的 `remote.credentials` 回退。
0.9.0 起 search/fetch 的池结果在返回前经过外部内容守卫。0.10.0 起池为空/不可用时（未启用
官方回退）就绪门直接返回 false，错误按凭据缺失、限流、超时、其他不可用细分并保持中性文案。

## 安全

- API key 仅以 DSH credentials 引用（环境变量名）保存，不进入 `cordis.patch.yml`、日志或 Git；凭据服务是权威来源，仅在没有该服务时读启动环境。
- 备份导出是唯一会输出密钥明文的路径：未加密备份等同凭据本身，须妥善保管；加密备份使用用户提供的密码（不保存），忘记密码无法恢复。
- 用量 / 备份走本机同源 JSON API（只接受 loopback Host、校验同源 Origin、`no-store`、请求体上限与按来源限流；无 `webServer` 时静默降级）。
- `fallbackToOfficial` / `fetchFallbackToOfficial` 默认关闭：启用插件即完全替代对应能力，失败时返回中性的「暂不可用」错误，不向模型暴露供应商实现细节。
- 0.9.0 起 search/fetch 返回前清除不可见字符与隐藏 HTML，并拒绝 URL 内嵌凭据、超长 URL 和跨源最终地址；`dsh-tool-web` 的外部内容不可信边界声明仍由宿主追加。
- 发布前会扫描历史快照，确认没有个人路径、邮箱或真实 key 被提交。

## 开发

本仓库保留运行时代码与资源（`src/`、`locale/`、`cordis.patch.yml`、`package.json`、`LICENSE`、`README.md`）；测试、详细机制文档与发布脚本随 npm 包发布。

## 发布

每次发布同时更新 npm 包（`npm publish --access public`）与 GitHub 仓库 `main`。
GitHub 仓库只保留运行必需文件，详细文档、测试与发布脚本随 npm 包发布。

[MIT License](LICENSE)
