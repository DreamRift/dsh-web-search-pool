/**
 * dsh-web-search-pool 的浏览器端 client half（DSH 0.1.7+ / 0.2.0+ / 0.4.0+）。
 *
 * 0.10.1 设置页外迁与改版：
 * - 主入口改为包级配置槽位 `plugins.bundle.config`（key = `dsh-web-search-pool`）：
 *   直接渲染在插件管理页「搜索 Key 池 → 设置」标签页正文顶部（「包含的组件」之前），
 *   不再折叠进 `plugins.row.config` 行内卡片。宿主未声明该槽位（旧线 0.1.7–0.3.0）时
 *   回退注册 `plugins.row.config`（key = `dsh-web-search-pool#web-search-pool`）。
 * - 左下角「设置」弹窗的 `settings.section`（id: web-search-pool，order: 100）与
 *   `settings.section.icon` 继续保留，与包页设置共用同一组件和配置数据面。
 * - 视觉对齐 DSH 0.4.0 官方设置页：分段选择器、分组卡片
 *   （`--dsw-alias-settings-card-fill` / `--dsw-alias-settings-card-stroke`）、
 *   行内开关 + 说明、灰底面板（`--dsw-alias-bg-module-platform`）、官方 Switch / Tag /
 *   Button 几何与颜色 token。
 * - 操作逻辑：总开关 / 搜索 / 抓取开关即点即存；供应商与 Key、高级参数共用供应商选择器，
 *   Key 默认折叠摘要、点开编辑；供应商优先级支持上下移动排序；底部统一保存/放弃栏，
 *   外部配置变更在无本地未保存改动时自动同步。
 * - 配置仍走 `ctx.configForms`（get / whileServed / mutate），凭据仍走
 *   scoped inject 的 Typert Remote `ctx.remote.credentials`（describe/set）。
 *   密钥输入永远 write-only（`type: "password"`），不显示明文、不提供复制按钮。
 * - 用量与备份走同源 JSON API：
 *     GET  /api/web-search-pool/usage
 *     POST /api/web-search-pool/usage/refresh         （x-web-search-pool: 1）
 *     GET  /api/web-search-pool/backup                （可选 x-web-search-pool-password）
 *     POST /api/web-search-pool/backup/restore        （{ payload, password?, apply? }）
 *
 * 跨版本稳定性：
 * - 静态 `exports.inject` 只保留跨版本稳定的 slots / remote / configForms；
 *   locale 服务用 `ctx.get("locale")` 可选获取，缺省用内置字典；`settings.section`
 *   无论宿主是否有对应槽位都尝试注册（旧宿主缺失时静默跳过）。
 * - `remote:credentials`（0.4）与 `remote.credentials`（旧线）在 apply 内按宿主
 *   实际提供的键 scoped inject，属性访问仍是 `rctx.remote.credentials`。
 * - 无 JSX、无构建步骤：只使用 `React.createElement`。
 *
 * 样式约束：类名前缀统一 `sp-`，颜色只用 `--dsw-alias-*` 主题 token
 * （内联 SVG 用 `currentColor`），不写颜色字面量。
 */

window.__ModuleLoader__.load({
  id: "dsh-web-search-pool",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    var react = require("react");
    var h = react.createElement;

    /** settings namespace = 插件的 loader 行 id（0.1.7 设置表单的 key）。 */
    var SETTINGS_NS = "web-search-pool";
    /** `plugins.bundle.config` keyed slot 的 key = 包名（渲染在包页「设置」标签页顶部）。 */
    var BUNDLE_CONFIG_KEY = "dsh-web-search-pool";
    /** `plugins.row.config` keyed slot 的 key：`<bundle 包名>#<行 id>`（旧宿主回退）。 */
    var ROW_CONFIG_KEY = BUNDLE_CONFIG_KEY + "#" + SETTINGS_NS;
    /** `settings.section` 的 id（与 namespace 一致）。 */
    var SECTION_ID = "web-search-pool";
    /** 官方分区最大 order = 25（remote-connection），设置页排在官方之后。 */
    var SECTION_ORDER = 100;
    var LOCALE_NS = "web.searchPool";
    var API_BASE = "/api/web-search-pool";
    var WRITE_HEADER = "x-web-search-pool";
    /** 备份密码相关字段名（宿主的头/查询/请求体字段约定）。 */
    var PASSWORD_FIELD = "password";
    var BACKUP_PASSWORD_HEADER = "x-web-search-pool-" + PASSWORD_FIELD;
    var CSS_TAG = "dsh-web-search-pool/client-card.css";

    var NUMERIC_DEFAULTS = {
      allowedFails: 3,
      cooldownMs: 30000,
      retryAfterFallbackMs: 1000,
      usageCacheMs: 75000,
      quotaReserveCredits: 2,
      quotaExhaustedCooldownMs: 2592000000,
      requestTimeoutMs: 20000
    };

    var PROVIDER_ORDER = ["tavily", "exa", "brave", "serper", "searxng", "firecrawl"];
    var CUSTOM_TYPES = ["brave", "serper", "searxng", "firecrawl"];

    var PROVIDER_META = {
      tavily: { label: "providerTavily", desc: "providerTavilyDesc", anonymous: false },
      exa: { label: "providerExa", desc: "providerExaDesc", anonymous: true },
      brave: { label: "providerBrave", desc: "providerBraveDesc", anonymous: false },
      serper: { label: "providerSerper", desc: "providerSerperDesc", anonymous: false },
      searxng: { label: "providerSearxng", desc: "providerSearxngDesc", anonymous: true },
      firecrawl: { label: "providerFirecrawl", desc: "providerFirecrawlDesc", anonymous: false }
    };

    var CUSTOM_TYPE_LABELS = { brave: "Brave", serper: "Serper", searxng: "SearXNG", firecrawl: "Firecrawl" };

    var TABS = [
      { id: "overview", key: "tabOverview" },
      { id: "providers", key: "tabProviders" },
      { id: "advanced", key: "tabAdvanced" },
      { id: "usage", key: "tabUsage" },
      { id: "backup", key: "tabBackup" }
    ];

    /** 供应商选择器条目（含自定义来源聚合项）。 */
    var PROVIDER_PICKER_ITEMS = PROVIDER_ORDER.concat(["custom"]);

    /**
     * 各供应商高级参数。kind：
     * - select / switch / text：直接对应 schema 字段；
     * - triDomains：三态（auto / off / 指定域名数组）；
     * - domainsList：字符串数组（逗号/换行分隔）；
     * - dateTri：三态（auto / off / YYYY-MM-DD）。
     */
    var ADVANCED_FIELDS = {
      tavily: [
        { key: "searchDepth", kind: "select", def: "advanced", label: "advSearchDepth", options: ["basic", "advanced"], optionLabels: { basic: "advDepthBasic", advanced: "advDepthAdvanced" } },
        { key: "includeAnswer", kind: "switch", def: true, label: "advIncludeAnswer", hint: "advIncludeAnswerHint" },
        { key: "includeRawContent", kind: "switch", def: false, label: "advIncludeRawContent", hint: "advIncludeRawContentHint" },
        { key: "topic", kind: "select", def: "auto", label: "advTopic", options: ["auto", "general", "news", "finance"], optionLabels: { auto: "modeAuto", general: "advTopicGeneral", news: "advTopicNews", finance: "advTopicFinance" } },
        { key: "timeRange", kind: "select", def: "auto", label: "advTimeRange", options: ["auto", "off", "day", "week", "month", "year"], optionLabels: { auto: "modeAuto", off: "modeOff", day: "advDay", week: "advWeek", month: "advMonth", year: "advYear" } },
        { key: "includeDomains", kind: "triDomains", def: "auto", label: "advIncludeDomains", hint: "advIncludeDomainsHint" },
        { key: "excludeDomains", kind: "domainsList", def: [], label: "advExcludeDomains", hint: "advExcludeDomainsHint" },
        { key: "fetchDepth", kind: "select", def: "basic", label: "advFetchDepth", options: ["basic", "advanced"], optionLabels: { basic: "advDepthBasic", advanced: "advDepthAdvanced" } },
        { key: "fetchFormat", kind: "select", def: "markdown", label: "advFetchFormat", options: ["markdown", "text"], optionLabels: { markdown: "advFormatMarkdown", text: "advFormatText" } }
      ],
      exa: [
        { key: "type", kind: "select", def: "auto", label: "advType", options: ["auto", "neural", "keyword"], optionLabels: { auto: "modeAuto", neural: "advTypeNeural", keyword: "advTypeKeyword" } },
        { key: "useAutoprompt", kind: "switch", def: true, label: "advUseAutoprompt" },
        { key: "highlights", kind: "switch", def: true, label: "advHighlights" },
        { key: "summary", kind: "switch", def: true, label: "advSummary" },
        { key: "includeDomains", kind: "triDomains", def: "auto", label: "advIncludeDomains", hint: "advIncludeDomainsHint" },
        { key: "excludeDomains", kind: "domainsList", def: [], label: "advExcludeDomains", hint: "advExcludeDomainsHint" },
        { key: "startPublishedDate", kind: "dateTri", def: "auto", label: "advStartPublishedDate", hint: "advStartPublishedDateHint" }
      ],
      brave: [
        { key: "country", kind: "text", def: "", label: "advCountry", hint: "optionalEmpty" },
        { key: "searchLang", kind: "text", def: "", label: "advSearchLang", hint: "optionalEmpty" },
        { key: "timeRange", kind: "select", def: "", label: "advTimeRange", options: ["", "day", "week", "month", "year"], optionLabels: { "": "providerParamsDefault", day: "advDay", week: "advWeek", month: "advMonth", year: "advYear" } },
        { key: "safesearch", kind: "select", def: "", label: "advSafesearch", options: ["", "off", "moderate", "strict"], optionLabels: { "": "advSafesearchDefault", off: "advSafesearchOff", moderate: "advSafesearchModerate", strict: "advSafesearchStrict" } },
        { key: "extraSnippets", kind: "switch", def: false, label: "advExtraSnippets" }
      ],
      serper: [
        { key: "gl", kind: "text", def: "", label: "advGl", hint: "optionalEmpty" },
        { key: "hl", kind: "text", def: "", label: "advHl", hint: "optionalEmpty" },
        { key: "location", kind: "text", def: "", label: "advLocation", hint: "optionalEmpty" },
        { key: "timeRange", kind: "select", def: "", label: "advTimeRange", options: ["", "day", "week", "month", "year"], optionLabels: { "": "providerParamsDefault", day: "advDay", week: "advWeek", month: "advMonth", year: "advYear" } }
      ],
      searxng: [
        { key: "categories", kind: "text", def: "", label: "advCategories", hint: "optionalEmpty" },
        { key: "engines", kind: "text", def: "", label: "advEngines", hint: "optionalEmpty" },
        { key: "language", kind: "text", def: "", label: "advLanguage", hint: "optionalEmpty" },
        { key: "safesearch", kind: "select", def: "", label: "advSafesearch", options: ["", "off", "moderate", "strict"], optionLabels: { "": "advSafesearchDefault", off: "advSafesearchOff", moderate: "advSafesearchModerate", strict: "advSafesearchStrict" } },
        { key: "timeRange", kind: "select", def: "", label: "advTimeRange", options: ["", "day", "week", "month", "year"], optionLabels: { "": "providerParamsDefault", day: "advDay", week: "advWeek", month: "advMonth", year: "advYear" } }
      ],
      firecrawl: [
        { key: "lang", kind: "text", def: "", label: "advLang", hint: "optionalEmpty" },
        { key: "country", kind: "text", def: "", label: "advCountry", hint: "optionalEmpty" },
        { key: "timeRange", kind: "select", def: "", label: "advTimeRange", options: ["", "day", "week", "month", "year"], optionLabels: { "": "providerParamsDefault", day: "advDay", week: "advWeek", month: "advMonth", year: "advYear" } },
        { key: "scrapeMarkdown", kind: "switch", def: false, label: "advScrapeMarkdown" }
      ]
    };

    var DICT = {
      zh: {
        nav: "搜索 Key 池",
        title: "搜索 Key 池",
        subtitle: "多供应商搜索与抓取的 Key 池设置。修改保存后立即生效，无需重启。",
        tabOverview: "概览",
        tabProviders: "供应商与 Key",
        tabAdvanced: "高级功能",
        tabUsage: "用量",
        tabBackup: "备份与恢复",
        loading: "加载中…",
        save: "保存并生效",
        saving: "保存中…",
        discard: "撤销更改",
        saved: "已保存并生效",
        noChanges: "没有需要保存的更改",
        saveFailed: "保存设置失败",
        saveConflict: "保存失败：配置可能已被其他窗口修改，请重新加载后再试",
        secretSetFailed: "写入密钥失败",
        unsavedHint: "有未保存的更改，保存后立即生效",
        savedHint: "当前没有未保存的更改",
        statusUnavailable: "设置 namespace 不可用：确认 profile 已挂载 dsh-web-search-pool 并重启 DSH。",
        retry: "重试",
        rowTitle: "搜索 Key 池",
        rowDesc: "多供应商（Tavily、Exa、Brave、Serper、SearXNG、Firecrawl）自动接管官方搜索与抓取",
        rowSummaryDesc: "多供应商（Tavily、Exa、Brave、Serper、SearXNG、Firecrawl）自动接管官方搜索与抓取",
        rowKeyCount: "，已配置 {n} 个 key",
        overviewStatusTitle: "运行状态",
        overviewStatusDesc: "基于当前已保存配置与最近一次额度快照。",
        overallDisabled: "已停用",
        overallNoKeys: "未配置 Key",
        overallChecking: "检测中…",
        overallUnknown: "状态未知",
        overallDegraded: "部分异常",
        overallEnabled: "运行中",
        configuredProviders: "已配置供应商",
        configuredKeys: "已启用 Key",
        totalRequests: "本地请求总数",
        lastUsageAt: "额度更新于",
        overviewSwitchesTitle: "搜索与抓取",
        overviewSwitchesDesc: "总开关关闭后，搜索与抓取都不再由本插件接管。",
        masterSwitch: "启用搜索 Key 池",
        masterSwitchHint: "开启后自动接管官方 web_search 与 web_fetch；关闭后使用宿主官方实现。",
        searchSwitch: "启用搜索（web_search）",
        searchSwitchHint: "仅控制搜索接管；抓取由下方独立开关控制。",
        fetchSwitch: "启用抓取（web_fetch）",
        fetchSwitchHint: "抓取走 Tavily Extract 或 Firecrawl 等抓取适配器。",
        fallbackTitle: "回退策略",
        fallbackDesc: "池不可用或全部供应商失败时，是否回退到官方实现。默认关闭（完全替代）。",
        searchFallback: "搜索失败回退官方",
        searchFallbackHint: "关闭时返回中性的「搜索暂时不可用」，不泄露供应商差异。",
        fetchFallback: "抓取失败回退官方",
        fetchFallbackHint: "关闭时抓取失败返回中性错误。",
        strategyLabel: "调度策略",
        strategyWeighted: "加权轮询（按 rpm 权重）",
        strategyLeastUsed: "最少使用（剩余配额最多优先）",
        strategyHint: "key 池在多个 key 之间的选择方式。",
        priorityLabel: "供应商优先级",
        priorityHint: "逗号分隔（如 tavily, exa）；靠前优先，失败后向后 failover。",
        overviewQuotaTitle: "供应商额度摘要",
        overviewQuotaDesc: "按月/计费周期统计；不可查询的供应商保留本地请求计数。",
        viewUsage: "查看用量详情",
        quotaNotConfigured: "未配置该供应商",
        quotaUnknown: "暂无数据",
        quotaUsedOf: "已用 {used} / {limit}",
        quotaRemaining: "剩余 {remaining}",
        quotaUnsupported: "不可查询（仅本地计数）",
        localRequests: "本地请求 {total} 次（成功 {ok} / 失败 {failed}）",
        schedulerDetails: "高级调度参数",
        schedulerHint: "熔断、冷却与额度控制；一般情况下保持默认即可。",
        schedulerHint2: "连续失败达到次数后冷却；429 的 Retry-After 会覆盖冷却时长。",
        allowedFails: "连续失败次数",
        cooldownMs: "冷却时长（毫秒）",
        retryAfterFallbackMs: "失败后等待（毫秒）",
        requestTimeoutMs: "单次请求超时（毫秒）",
        usageCacheMs: "额度自动刷新间隔（毫秒）",
        usageCacheMsHint: "建议保持默认 75000ms（75 秒）或更高：Tavily 官方限流为每把 Key 每 10 分钟 10 次，默认间隔对应每 10 分钟 8 次，留有安全余量。",
        quotaReserveCredits: "保留下次额度（credits）",
        quotaExhaustedHours: "额度耗尽长冷却（小时）",
        providersTitle: "供应商与 Key",
        providersDesc: "按供应商分组管理 Key。密钥只在保存时写入凭据库，页面不显示明文，密钥输入只写。",
        keyCount: "{n} 个 key",
        noKeys: "还没有 Key。",
        addKey: "添加 {provider} key",
        unnamedKey: "未命名 Key",
        keyRemark: "备注",
        keyRemarkPlaceholder: "例如：主账号 / 备用",
        keyRef: "凭据引用名",
        keyRefPlaceholder: "环境变量名，如 TAVILY_API_KEY_1",
        keyRefPlaceholderExa: "环境变量名；留空使用 Exa 匿名免费层",
        keyRefHint: "只填引用名（如 TAVILY_API_KEY_1），不要在此粘贴 API key 明文。",
        keyRpm: "限速（次/分钟）",
        keyRpmAnonymousHint: "匿名层共享强制限流，填 Key 后可按 rpm 调度。",
        keySecret: "密钥（只写）",
        keySecretConfigured: "已配置，留空保持当前密钥",
        keySecretUnconfigured: "未配置，输入新密钥后保存",
        keySecretAnonymousExa: "留空使用 Exa 匿名免费层",
        keySecretAnonymous: "留空使用匿名访问",
        keySecretPlaceholder: "未配置，输入后保存",
        keySecretHint: "密钥走凭据 Remote 写入，仅提交时发送，不在页面回显。",
        keyEnabled: "启用该 Key",
        keyEnabledOn: "启用",
        keyEnabledOff: "停用",
        keyRefInvalidHint: "引用名需符合环境变量名格式（字母、数字、下划线，不以数字开头）。",
        statusConfigured: "已配置",
        statusUnconfigured: "未配置",
        statusNoRef: "未填引用",
        statusAnonymous: "匿名",
        delete: "删除",
        confirmDelete: "确认删除",
        providerTavily: "Tavily",
        providerExa: "Exa",
        providerBrave: "Brave",
        providerSerper: "Serper",
        providerSearxng: "SearXNG",
        providerFirecrawl: "Firecrawl",
        providerCustom: "自定义",
        providerTavilyDesc: "Tavily Search / Extract，支持 answer、深度搜索与抓取。",
        providerExaDesc: "Exa 语义搜索；未配置 Key 时可用匿名免费层（共享限流）。",
        providerBraveDesc: "Brave Web Search API。",
        providerSerperDesc: "Serper Google 搜索 API。",
        providerSearxngDesc: "自建 SearXNG 实例；填写实例地址，Key 可留空匿名访问。",
        providerFirecrawlDesc: "Firecrawl 搜索与抓取。",
        searxngBaseURL: "SearXNG 实例地址",
        searxngBaseURLPlaceholder: "https://searxng.example.com",
        searxngBaseURLHint: "仅允许 http/https，不得内嵌凭据；留空则不可用。",
        searxngEmptyHint: "还没有 Key；填写实例地址后可用匿名访问，或点击下方添加 Key。",
        customTitle: "自定义来源",
        customDesc: "自定义兼容 Brave/Serper/SearXNG/Firecrawl 的来源；凭据只保存引用名，不保存明文。",
        customEmpty: "还没有自定义来源。",
        customAdd: "添加自定义来源",
        customLabel: "显示名称",
        customLabelPlaceholder: "例如：内网搜索",
        customId: "唯一标识",
        customIdHint: "字母、数字、下划线或短横线；不能与其它自定义来源重复。",
        customIdPlaceholder: "例如：intranet-search",
        customType: "适配器类型",
        customBaseURL: "实例/接口地址（可选）",
        customBaseURLHint: "留空使用所选类型的官方端点；自建 SearXNG 时必填。",
        customBaseURLPlaceholder: "https://example.com",
        customCredentialRef: "凭据引用名（可选）",
        customRpm: "限速（次/分钟）",
        customHeaders: "附加请求头（可选）",
        customHeadersHint: "每行一个 Name: value；不要在此填写密钥明文，推荐使用凭据引用。",
        customHeadersPlaceholder: "X-Custom-Header: value",
        advancedTitle: "高级功能",
        advancedDesc: "按供应商动态配置搜索/抓取参数。自动 = 按查询语义决定；关闭 = 不传该参数；指定 = 使用填写的值。保存后立即生效。",
        advancedSaveHint: "保存后立即作用于后续搜索，无需重启。",
        modeAuto: "自动",
        modeOff: "关闭",
        modeSpecified: "指定",
        providerParamsDefault: "默认（不传）",
        optionalEmpty: "留空表示不传该参数",
        listPlaceholder: "多个值用逗号或换行分隔",
        placeholderOptional: "可选",
        advSearchDepth: "搜索深度",
        advDepthBasic: "基础（basic）",
        advDepthAdvanced: "高级（advanced）",
        advIncludeAnswer: "包含回答（includeAnswer）",
        advIncludeAnswerHint: "由供应商直接生成答案并随结果返回。",
        advIncludeRawContent: "包含原始内容（includeRawContent）",
        advIncludeRawContentHint: "返回页面原始内容，体积和费用更高。",
        advTopic: "主题（topic）",
        advTopicGeneral: "通用",
        advTopicNews: "新闻",
        advTopicFinance: "财经",
        advTimeRange: "时间范围（timeRange）",
        advDay: "最近一天",
        advWeek: "最近一周",
        advMonth: "最近一月",
        advYear: "最近一年",
        advIncludeDomains: "包含域名（includeDomains）",
        advIncludeDomainsHint: "多个域名用逗号或换行分隔。",
        advExcludeDomains: "排除域名（excludeDomains）",
        advExcludeDomainsHint: "多个域名用逗号或换行分隔。",
        advFetchDepth: "抓取深度（fetchDepth）",
        advFetchFormat: "抓取格式（fetchFormat）",
        advFormatMarkdown: "Markdown",
        advFormatText: "纯文本（text）",
        advType: "搜索类型（type）",
        advTypeNeural: "语义（neural）",
        advTypeKeyword: "关键词（keyword）",
        advUseAutoprompt: "自动补全查询（useAutoprompt）",
        advHighlights: "返回高亮片段（highlights）",
        advSummary: "返回摘要（summary）",
        advStartPublishedDate: "起始发布日期（startPublishedDate）",
        advStartPublishedDateHint: "指定日期格式 YYYY-MM-DD。",
        advCountry: "国家/地区（country）",
        advSearchLang: "搜索语言（searchLang）",
        advSafesearch: "安全搜索（safesearch）",
        advSafesearchDefault: "默认（不传）",
        advSafesearchOff: "关闭",
        advSafesearchModerate: "适中",
        advSafesearchStrict: "严格",
        advExtraSnippets: "额外摘要片段（extraSnippets）",
        advGl: "国家代码（gl）",
        advHl: "语言代码（hl）",
        advLocation: "地点（location）",
        advCategories: "分类（categories）",
        advEngines: "搜索引擎（engines）",
        advLanguage: "语言（language）",
        advLang: "语言（lang）",
        advScrapeMarkdown: "额外抓取 Markdown（scrapeMarkdown）",
        usageTitle: "用量",
        usageDesc: "每个供应商在重置周期内的额度快照；额度由独立定时器刷新（默认 75 秒/次，每 10 分钟不超 8 次），与搜索/抓取次数无关。",
        usageRefreshAll: "刷新全部",
        usageRefreshing: "刷新中…",
        usageLoading: "正在查询供应商额度（首次可能需要约 15 秒）…",
        usageEmpty: "暂无用量数据（尚未配置任何供应商或还没有请求）。",
        usageUpdatedAt: "统计更新于 {time}",
        usageNotAvailable: "—",
        usageUsed: "已用",
        usageLimit: "总额",
        usageRemaining: "剩余",
        usageProgress: "使用进度",
        usagePlan: "套餐：{plan}",
        usagePeriod: "周期：{period}",
        usagePeriodMonth: "每月",
        usagePeriodBillingCycle: "计费周期",
        usageResetsAt: "重置时间：{time}",
        usageLocal: "本地请求：{total}（成功 {ok} / 失败 {failed}）",
        usageSource: "来源：{source}",
        usageSourceApi: "供应商 API",
        usageSourceLocal: "本地统计",
        usageSourceNone: "无",
        usageTotals: "合计",
        usagePartialHint: "注：部分密钥额度尚未返回或本轮未更新，上方合计仅为已返回密钥的小计，不代表全池完整额度。",
        usageRefresh: "刷新",
        usageUnavailable: "用量接口不可用：确认插件已安装并在桌面/Web profile 运行。",
        usageRefreshFailed: "刷新额度失败",
        usageQueryFailed: "查询额度失败",
        usageStatusOk: "正常",
        usageStatusPartial: "部分可用",
        usageStatusError: "查询异常",
        usageStatusUnsupported: "不可查询",
        usageStatusUnknown: "未知",
        usageUnsupportedHint: "该供应商暂无公开额度接口，以下为本地请求计数。",
        backupTitle: "备份与恢复",
        backupDesc: "导出完整配置与凭据用于迁移或备份，或从备份文件做差异预览后恢复。",
        backupExportTitle: "导出备份",
        backupExportDesc: "备份包含配置与凭据。未设置密码时凭据为明文，请妥善保管文件。",
        backupPassword: "加密密码（可选）",
        backupPasswordPlaceholder: "留空导出明文备份",
        backupPasswordHint: "设置后备份使用密码加密（scrypt + AES-256-GCM）；密码不会保存，请自行记牢。",
        backupExport: "导出备份",
        backupExporting: "正在导出…",
        backupExportDone: "备份已下载",
        backupExportFailed: "导出备份失败",
        backupExportHint: "文件包含敏感凭据，请勿随意外发或提交到仓库。",
        backupDownloadUnsupported: "当前环境不支持文件下载",
        backupInvalidJson: "服务返回的备份不是合法 JSON",
        backupImportTitle: "导入与恢复",
        backupImportDesc: "粘贴或选择备份 JSON。先预览差异，确认后再应用；恢复会先写入凭据再覆盖配置。",
        backupPayload: "备份 JSON",
        backupPayloadPlaceholder: "粘贴备份 JSON，或选择文件",
        backupPickFile: "选择备份文件",
        backupImportPasswordPlaceholder: "加密备份的密码（未加密可留空）",
        backupImportPasswordHint: "仅加密备份需要密码；明文备份留空即可。",
        backupPreview: "预览差异",
        backupPreviewing: "正在比对差异…",
        backupPreviewHint: "预览只读，不会写入配置或凭据。",
        backupPayloadEmpty: "请先提供备份 JSON",
        backupPayloadInvalid: "备份不是合法的 JSON 文件",
        backupPayloadTooLarge: "备份文件过大",
        backupFileReadFailed: "读取文件失败",
        backupPreviewStale: "内容或密码已变化，请重新预览差异",
        backupApply: "确认恢复",
        backupApplying: "正在恢复…",
        backupApplied: "恢复完成，配置与凭据已更新",
        backupNoChanges: "备份与当前配置一致，无需恢复",
        backupDiffAdded: "新增",
        backupDiffModified: "修改",
        backupDiffRemoved: "移除",
        backupWarnings: "警告",
        backupSecretHidden: "凭据变更（内容隐藏）",
        backupEncrypted: "加密备份",
        backupPlain: "明文备份",
        backupPreviewTitle: "差异预览",
        backupPreviewDesc: "仅预览，尚未写入。确认后将先写入凭据再覆盖配置。",
        backupApplyHint: "应用后会覆盖当前配置；备份外的现有凭据不会被删除。",
        backupFormat: "格式版本 {v} · 插件 {pv}",
        backupErrorPrefix: "恢复失败：",
        backupDiffCount: "差异 {n} 项",
        backupDiffModifyArrow: " → ",
        backupExportErrorPrefix: "导出备份失败：",
        backupRestorePreviewFailed: "恢复失败：",
        retryAfter: "（{s} 秒后重试）",
        errNetwork: "网络请求失败",
        errHttp: "请求失败（HTTP {status}）",
        errForbidden: "请求被拒绝（跨站或来源校验未通过）",
        errTooLarge: "请求内容过大",
        errRateLimited: "请求过于频繁，请稍后再试",
        errBadJson: "请求 JSON 无效",
        errInvalidBackup: "备份格式无效",
        errUnsupportedVersion: "不支持的备份版本",
        errDecryptFailed: "解密失败：密码错误或备份未加密",
        errCredentialsUnavailable: "凭据服务不可用",
        errConfigUnavailable: "配置服务不可用",
        errInternal: "服务端内部错误",
        errRefName: "凭据引用名无效：{value}。应填环境变量名（如 TAVILY_API_KEY_1），不是密钥明文",
        errSecretNoRef: "已输入密钥但凭据引用名为空：{name}；请先填写引用名再保存",
        errInvalidBaseURL: "实例地址无效：{value}。仅支持 http/https 且不得内嵌凭据",
        errCustomId: "自定义来源标识无效：{value}。需以字母或数字开头，仅含字母、数字、下划线或短横线",
        errCustomIdDup: "自定义来源标识重复：{value}",
        errCustomBaseRequired: "自定义 SearXNG 来源必须填写实例地址：{name}",
        errSearxngBaseRequired: "SearXNG 已配置 Key，但还没有填写实例地址",
        errHeaders: "自定义来源 {name} 的请求头格式无效：{line}",
        errDate: "{provider} 的起始发布日期无效：{value}（应为 YYYY-MM-DD）",
        errProviderType: "自定义来源类型无效：{value}",
        switchSaved: "开关已保存并立即生效",
        readOnlyHint: "当前配置为只读（Host 未开放写入）",
        priorityReset: "恢复默认",
        priorityPrimaryTag: "优先",
        priorityMoveUp: "上移",
        priorityMoveDown: "下移",
        priorityUp: "上移 {name}",
        priorityDown: "下移 {name}",
        priorityHintNew: "从上往下依次尝试：前两家为优先候选，失败后向下一家切换；未列出的自定义来源自动排在末尾。",
        overviewSummaryLine: "{providers} 个已配置供应商 · {keys} 个已启用 Key · 本地请求 {local} 次",
        instantHint: "总开关、搜索与抓取开关点击后立即保存生效，不受下方未保存改动影响。",
        subSwitchMasterOffHint: "总开关当前关闭中；重新开启总开关后此设置生效",
        statusConfiguredShort: "密钥已就绪",
        cancel: "取消",
        noKeysHint: "尚未添加 Key。点击右上角「添加 Key」创建凭据引用。",
        addKeyShort: "添加 Key",
        customNewUntitled: "未命名来源",
        customEnabled: "启用该自定义来源",
        providersKeyHint: "提示：新增或修改 Key 后请点击底部「保存并生效」；密钥仅在你输入新值时更新。",
        usageLoadHint: "额度快照保存在内存中；手动刷新会查询上游接口，但受每 10 分钟 8 次安全预算保护，超限时保留上次额度。",
        usageByProvider: "各供应商用量"
      },
      en: {
        nav: "Search Key Pool",
        title: "Search Key Pool",
        subtitle: "Settings for the multi-provider search and fetch key pool. Saved changes apply immediately, no restart needed.",
        tabOverview: "Overview",
        tabProviders: "Providers & Keys",
        tabAdvanced: "Advanced",
        tabUsage: "Usage",
        tabBackup: "Backup & Restore",
        loading: "Loading…",
        save: "Save & apply",
        saving: "Saving…",
        discard: "Discard changes",
        saved: "Saved and applied",
        noChanges: "Nothing to save",
        saveFailed: "Failed to save settings",
        saveConflict: "Save failed: the configuration may have been changed in another window. Reload and try again.",
        secretSetFailed: "Failed to write the secret",
        unsavedHint: "You have unsaved changes; saving applies them immediately",
        savedHint: "No unsaved changes",
        statusUnavailable: "The settings namespace is unavailable. Check that dsh-web-search-pool is mounted in the profile and restart DSH.",
        retry: "Retry",
        rowTitle: "Search Key Pool",
        rowDesc: "Multi-provider (Tavily, Exa, Brave, Serper, SearXNG, Firecrawl) key pool that takes over the official search and fetch",
        rowSummaryDesc: "Multi-provider (Tavily, Exa, Brave, Serper, SearXNG, Firecrawl) key pool that takes over the official search and fetch",
        rowKeyCount: ", {n} keys configured",
        overviewStatusTitle: "Runtime status",
        overviewStatusDesc: "Based on the saved configuration and the latest quota snapshot.",
        overallDisabled: "Disabled",
        overallNoKeys: "No keys configured",
        overallChecking: "Checking…",
        overallUnknown: "Status unknown",
        overallDegraded: "Partially degraded",
        overallEnabled: "Running",
        configuredProviders: "Configured providers",
        configuredKeys: "Enabled keys",
        totalRequests: "Local requests",
        lastUsageAt: "Quota updated",
        overviewSwitchesTitle: "Search & fetch",
        overviewSwitchesDesc: "When the master switch is off, neither search nor fetch is taken over by this plugin.",
        masterSwitch: "Enable the search key pool",
        masterSwitchHint: "Takes over the official web_search and web_fetch. When off, the host's official implementation is used.",
        searchSwitch: "Enable search (web_search)",
        searchSwitchHint: "Controls search takeover only; fetch has its own switch below.",
        fetchSwitch: "Enable fetch (web_fetch)",
        fetchSwitchHint: "Fetch uses Tavily Extract, Firecrawl, or other fetch adapters.",
        fallbackTitle: "Fallback policy",
        fallbackDesc: "Whether to fall back to the official implementation when the pool is unavailable or every provider fails. Off by default (full replacement).",
        searchFallback: "Fall back to official search on failure",
        searchFallbackHint: "When off, returns a neutral 'search temporarily unavailable' without exposing provider differences.",
        fetchFallback: "Fall back to official fetch on failure",
        fetchFallbackHint: "When off, fetch failures return a neutral error.",
        strategyLabel: "Scheduling strategy",
        strategyWeighted: "Weighted round-robin (by rpm weight)",
        strategyLeastUsed: "Least used (most remaining quota first)",
        strategyHint: "How the key pool picks among multiple keys.",
        priorityLabel: "Provider priority",
        priorityHint: "Comma-separated (e.g. tavily, exa). Earlier providers are tried first; failures fail over to later ones.",
        overviewQuotaTitle: "Provider quota summary",
        overviewQuotaDesc: "Monthly/billing-cycle usage; non-queryable providers keep local request counts.",
        viewUsage: "View usage details",
        quotaNotConfigured: "Not configured",
        quotaUnknown: "No data yet",
        quotaUsedOf: "Used {used} / {limit}",
        quotaRemaining: "Remaining {remaining}",
        quotaUnsupported: "Not queryable (local counts only)",
        localRequests: "{total} local requests ({ok} ok / {failed} failed)",
        schedulerDetails: "Advanced scheduling",
        schedulerHint: "Circuit breaking, cooldown, and quota controls; defaults are usually fine.",
        schedulerHint2: "A key cools down after the configured number of consecutive failures; a 429 Retry-After overrides the cooldown.",
        allowedFails: "Consecutive failures",
        cooldownMs: "Cooldown (ms)",
        retryAfterFallbackMs: "Wait after failure (ms)",
        requestTimeoutMs: "Request timeout (ms)",
        usageCacheMs: "Quota auto-refresh interval (ms)",
        usageCacheMsHint: "Keep default 75000ms (75s) or higher: Tavily limits /usage to 10 calls per 10 min per key; 75s equals 8 calls per 10 min.",
        quotaReserveCredits: "Reserved quota (credits)",
        quotaExhaustedHours: "Exhausted long cooldown (hours)",
        providersTitle: "Providers & keys",
        providersDesc: "Manage keys grouped by provider. Secrets are written to the credential store only when you save; plaintext is never shown and there is no copy button.",
        keyCount: "{n} keys",
        noKeys: "No keys yet.",
        addKey: "Add a {provider} key",
        unnamedKey: "Unnamed key",
        keyRemark: "Remark",
        keyRemarkPlaceholder: "e.g. primary account / backup",
        keyRef: "Credential reference",
        keyRefPlaceholder: "Environment variable name, e.g. TAVILY_API_KEY_1",
        keyRefPlaceholderExa: "Environment name; leave empty for Exa anonymous tier",
        keyRefHint: "Enter only the reference name (e.g. TAVILY_API_KEY_1), never paste the API key here.",
        keyRpm: "Rate limit (requests/min)",
        keyRpmAnonymousHint: "The anonymous tier shares a forced rate limit; add a key to schedule by rpm.",
        keySecret: "Secret (write-only)",
        keySecretConfigured: "Configured; leave empty to keep the current secret",
        keySecretUnconfigured: "Not configured; enter a new secret and save",
        keySecretAnonymousExa: "Leave empty to use Exa's anonymous free tier",
        keySecretAnonymous: "Leave empty to use anonymous access",
        keySecretPlaceholder: "Not configured; enter then save",
        keySecretHint: "Secrets are written through the credentials Remote only on submit and are never echoed back.",
        keyEnabled: "Enable this key",
        keyEnabledOn: "Enabled",
        keyEnabledOff: "Disabled",
        keyRefInvalidHint: "The reference must be an environment-style name (letters, digits, underscores; cannot start with a digit).",
        statusConfigured: "Configured",
        statusUnconfigured: "Not configured",
        statusNoRef: "No reference",
        statusAnonymous: "Anonymous",
        delete: "Delete",
        confirmDelete: "Confirm delete",
        providerTavily: "Tavily",
        providerExa: "Exa",
        providerBrave: "Brave",
        providerSerper: "Serper",
        providerSearxng: "SearXNG",
        providerFirecrawl: "Firecrawl",
        providerCustom: "Custom",
        providerTavilyDesc: "Tavily Search / Extract with answers, deeper search, and fetch.",
        providerExaDesc: "Exa semantic search; an anonymous free tier is available without a key (shared rate limit).",
        providerBraveDesc: "Brave Web Search API.",
        providerSerperDesc: "Serper Google Search API.",
        providerSearxngDesc: "Self-hosted SearXNG instance; set the instance URL and keys may stay empty for anonymous access.",
        providerFirecrawlDesc: "Firecrawl search and fetch.",
        searxngBaseURL: "SearXNG instance URL",
        searxngBaseURLPlaceholder: "https://searxng.example.com",
        searxngBaseURLHint: "Only http/https is allowed, and no credentials may be embedded. Leave empty to disable it.",
        searxngEmptyHint: "No keys yet. Fill in the instance URL to use anonymous access, or add a key below.",
        customTitle: "Custom sources",
        customDesc: "Custom sources compatible with Brave/Serper/SearXNG/Firecrawl. Only reference names are stored, never secrets.",
        customEmpty: "No custom sources yet.",
        customAdd: "Add a custom source",
        customLabel: "Display name",
        customLabelPlaceholder: "e.g. intranet search",
        customId: "Identifier",
        customIdHint: "Letters, digits, underscores, or hyphens; must be unique among custom sources.",
        customIdPlaceholder: "e.g. intranet-search",
        customType: "Adapter type",
        customBaseURL: "Instance/endpoint URL (optional)",
        customBaseURLHint: "Leave empty for the type's official endpoint; required for a self-hosted SearXNG.",
        customBaseURLPlaceholder: "https://example.com",
        customCredentialRef: "Credential reference (optional)",
        customRpm: "Rate limit (requests/min)",
        customHeaders: "Extra headers (optional)",
        customHeadersHint: "One 'Name: value' per line. Never put secret values here; use a credential reference instead.",
        customHeadersPlaceholder: "X-Custom-Header: value",
        advancedTitle: "Advanced",
        advancedDesc: "Per-provider search/fetch parameters. Auto = decided from the query; Off = omit the parameter; Specified = use the value you enter. Saved changes apply immediately.",
        advancedSaveHint: "Saving applies to subsequent searches immediately, without a restart.",
        modeAuto: "Auto",
        modeOff: "Off",
        modeSpecified: "Specified",
        providerParamsDefault: "Default (omit)",
        optionalEmpty: "Leave empty to omit this parameter",
        listPlaceholder: "Separate multiple values with commas or newlines",
        placeholderOptional: "Optional",
        advSearchDepth: "Search depth",
        advDepthBasic: "Basic",
        advDepthAdvanced: "Advanced",
        advIncludeAnswer: "Include answer (includeAnswer)",
        advIncludeAnswerHint: "Have the provider generate an answer alongside the results.",
        advIncludeRawContent: "Include raw content (includeRawContent)",
        advIncludeRawContentHint: "Returns raw page content; larger and more expensive.",
        advTopic: "Topic (topic)",
        advTopicGeneral: "General",
        advTopicNews: "News",
        advTopicFinance: "Finance",
        advTimeRange: "Time range (timeRange)",
        advDay: "Last day",
        advWeek: "Last week",
        advMonth: "Last month",
        advYear: "Last year",
        advIncludeDomains: "Include domains (includeDomains)",
        advIncludeDomainsHint: "Separate multiple domains with commas or newlines.",
        advExcludeDomains: "Exclude domains (excludeDomains)",
        advExcludeDomainsHint: "Separate multiple domains with commas or newlines.",
        advFetchDepth: "Fetch depth (fetchDepth)",
        advFetchFormat: "Fetch format (fetchFormat)",
        advFormatMarkdown: "Markdown",
        advFormatText: "Plain text (text)",
        advType: "Search type (type)",
        advTypeNeural: "Neural",
        advTypeKeyword: "Keyword",
        advUseAutoprompt: "Autoprompt (useAutoprompt)",
        advHighlights: "Return highlights (highlights)",
        advSummary: "Return summary (summary)",
        advStartPublishedDate: "Published since (startPublishedDate)",
        advStartPublishedDateHint: "Specify a date as YYYY-MM-DD.",
        advCountry: "Country/region (country)",
        advSearchLang: "Search language (searchLang)",
        advSafesearch: "Safe search (safesearch)",
        advSafesearchDefault: "Default (omit)",
        advSafesearchOff: "Off",
        advSafesearchModerate: "Moderate",
        advSafesearchStrict: "Strict",
        advExtraSnippets: "Extra snippets (extraSnippets)",
        advGl: "Country code (gl)",
        advHl: "Language code (hl)",
        advLocation: "Location (location)",
        advCategories: "Categories (categories)",
        advEngines: "Engines (engines)",
        advLanguage: "Language (language)",
        advLang: "Language (lang)",
        advScrapeMarkdown: "Scrape Markdown (scrapeMarkdown)",
        usageTitle: "Usage",
        usageDesc: "Quota snapshots per provider; quota refreshes on an independent timer (75s default, max 8 per 10 min), decoupled from search/fetch calls.",
        usageRefreshAll: "Refresh all",
        usageRefreshing: "Refreshing…",
        usageLoading: "Querying provider quotas (the first read may take about 15 seconds)…",
        usageEmpty: "No usage data yet (no provider configured or no requests made).",
        usageUpdatedAt: "Stats updated at {time}",
        usageNotAvailable: "—",
        usageUsed: "Used",
        usageLimit: "Limit",
        usageRemaining: "Remaining",
        usageProgress: "Progress",
        usagePlan: "Plan: {plan}",
        usagePeriod: "Period: {period}",
        usagePeriodMonth: "Monthly",
        usagePeriodBillingCycle: "Billing cycle",
        usageResetsAt: "Resets at: {time}",
        usageLocal: "Local requests: {total} ({ok} ok / {failed} failed)",
        usageSource: "Source: {source}",
        usageSourceApi: "Provider API",
        usageSourceLocal: "Local counters",
        usageSourceNone: "None",
        usageTotals: "Total",
        usagePartialHint: "Note: quota for some keys is missing or not refreshed this round; totals above are partial sums of returned keys only.",
        usageRefresh: "Refresh",
        usageUnavailable: "The usage API is unavailable. Check that the plugin is installed and running in the desktop/web profile.",
        usageRefreshFailed: "Failed to refresh quotas",
        usageQueryFailed: "Failed to query quotas",
        usageStatusOk: "OK",
        usageStatusPartial: "Partial",
        usageStatusError: "Query error",
        usageStatusUnsupported: "Not queryable",
        usageStatusUnknown: "Unknown",
        usageUnsupportedHint: "This provider exposes no public quota API; local request counts are shown.",
        backupTitle: "Backup & Restore",
        backupDesc: "Export the full configuration and credentials for migration or backup, or restore from a backup after previewing the diff.",
        backupExportTitle: "Export backup",
        backupExportDesc: "The backup contains configuration and credentials. Without a password, credentials are plaintext; keep the file safe.",
        backupPassword: "Encryption password (optional)",
        backupPasswordPlaceholder: "Leave empty to export a plaintext backup",
        backupPasswordHint: "When set, the backup is encrypted with scrypt + AES-256-GCM. The password is not stored; remember it.",
        backupExport: "Export backup",
        backupExporting: "Exporting…",
        backupExportDone: "Backup downloaded",
        backupExportFailed: "Failed to export the backup",
        backupExportHint: "The file contains sensitive credentials; do not share or commit it.",
        backupDownloadUnsupported: "File download is not supported in this environment",
        backupInvalidJson: "The server's backup response is not valid JSON",
        backupImportTitle: "Import & restore",
        backupImportDesc: "Paste or choose a backup JSON. Preview the diff first, then confirm; restore writes credentials before replacing the configuration.",
        backupPayload: "Backup JSON",
        backupPayloadPlaceholder: "Paste backup JSON or choose a file",
        backupPickFile: "Choose backup file",
        backupImportPasswordPlaceholder: "Password for an encrypted backup (leave empty if plaintext)",
        backupImportPasswordHint: "Only encrypted backups need a password; leave empty for plaintext backups.",
        backupPreview: "Preview diff",
        backupPreviewing: "Comparing…",
        backupPreviewHint: "Preview is read-only and writes neither configuration nor credentials.",
        backupPayloadEmpty: "Provide a backup JSON first",
        backupPayloadInvalid: "The backup is not valid JSON",
        backupPayloadTooLarge: "The backup file is too large",
        backupFileReadFailed: "Failed to read the file",
        backupPreviewStale: "Content or password changed; preview the diff again",
        backupApply: "Confirm restore",
        backupApplying: "Restoring…",
        backupApplied: "Restore complete; configuration and credentials updated",
        backupNoChanges: "The backup matches the current configuration; nothing to restore",
        backupDiffAdded: "Added",
        backupDiffModified: "Modified",
        backupDiffRemoved: "Removed",
        backupWarnings: "Warnings",
        backupSecretHidden: "Credential change (contents hidden)",
        backupEncrypted: "Encrypted",
        backupPlain: "Plaintext",
        backupPreviewTitle: "Diff preview",
        backupPreviewDesc: "Preview only; nothing has been written. Confirming writes credentials first, then replaces the configuration.",
        backupApplyHint: "Applying overwrites the current configuration; existing credentials outside the backup are not deleted.",
        backupFormat: "Format v{v} · plugin {pv}",
        backupErrorPrefix: "Restore failed: ",
        backupDiffCount: "{n} differences",
        backupDiffModifyArrow: " -> ",
        backupExportErrorPrefix: "Failed to export the backup: ",
        backupRestorePreviewFailed: "Restore failed: ",
        retryAfter: " (retry after {s}s)",
        errNetwork: "Network request failed",
        errHttp: "Request failed (HTTP {status})",
        errForbidden: "Request rejected (cross-site or origin check failed)",
        errTooLarge: "Request payload too large",
        errRateLimited: "Too many requests; try again later",
        errBadJson: "Invalid request JSON",
        errInvalidBackup: "Invalid backup format",
        errUnsupportedVersion: "Unsupported backup version",
        errDecryptFailed: "Decryption failed: wrong password or backup was not encrypted",
        errCredentialsUnavailable: "The credential service is unavailable",
        errConfigUnavailable: "The configuration service is unavailable",
        errInternal: "Internal server error",
        errRefName: "Invalid credential reference: {value}. Use an environment variable name like TAVILY_API_KEY_1, not the secret itself",
        errSecretNoRef: "A secret was entered but the credential reference is empty: {name}; fill in the reference before saving",
        errInvalidBaseURL: "Invalid instance URL: {value}. Only http/https is allowed and credentials must not be embedded",
        errCustomId: "Invalid custom source identifier: {value}. Start with a letter or digit and use only letters, digits, underscores, or hyphens",
        errCustomIdDup: "Duplicate custom source identifier: {value}",
        errCustomBaseRequired: "A custom SearXNG source needs an instance URL: {name}",
        errSearxngBaseRequired: "SearXNG has keys configured but no instance URL yet",
        errHeaders: "Invalid headers for custom source {name}: {line}",
        errDate: "Invalid published-since date for {provider}: {value} (expected YYYY-MM-DD)",
        errProviderType: "Invalid custom source type: {value}",
        switchSaved: "Switch saved and applied immediately",
        readOnlyHint: "Configuration is read-only (Host writes disabled)",
        priorityReset: "Reset to default",
        priorityPrimaryTag: "Preferred",
        priorityMoveUp: "Move up",
        priorityMoveDown: "Move down",
        priorityUp: "Move {name} up",
        priorityDown: "Move {name} down",
        priorityHintNew: "Tried top to bottom: the first two are preferred candidates; failures fall through to the next. Custom sources are appended automatically.",
        overviewSummaryLine: "{providers} configured providers · {keys} enabled keys · {local} local requests",
        instantHint: "Master, search and fetch switches apply immediately on click and do not depend on unsaved changes below.",
        subSwitchMasterOffHint: "Master switch is currently off; turn it back on for this setting to take effect.",
        statusConfiguredShort: "Secret ready",
        cancel: "Cancel",
        noKeysHint: "No keys yet. Click \"Add Key\" at the top right to create a credential reference.",
        addKeyShort: "Add Key",
        customNewUntitled: "Unnamed source",
        customEnabled: "Enable this custom source",
        providersKeyHint: "Click \"Save & apply\" at the bottom after adding or editing keys. Secrets only update when you type a new value.",
        usageLoadHint: "Snapshots are kept in memory; manual refresh queries upstream APIs subject to an 8-per-10-min safety budget and keeps last known quota on limits.",
        usageByProvider: "Usage by provider",
      }
    };

    function translateFrom(dict, key, params) {
      var template = dict && Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;
      if (params == null) return template;
      return String(template).replace(/\{(\w+)\}/g, function (match, name) {
        return params[name] != null ? String(params[name]) : match;
      });
    }

    /* ------------------------------------------------------------------ *
     * 纯函数：数据整形、校验与 ops 构建（apply.internals 暴露给测试）
     * ------------------------------------------------------------------ */

    var uidCounter = 0;
    function nextUid(prefix) {
      uidCounter += 1;
      return String(prefix) + "-" + Date.now().toString(36) + "-" + uidCounter.toString(36);
    }

    function toNumber(text, fallback) {
      var value = Number(String(text == null ? "" : text).trim());
      return Number.isFinite(value) ? value : fallback;
    }

    function isValidEnvName(name) {
      return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
    }

    function isValidBaseURL(value) {
      var text = String(value == null ? "" : value).trim();
      if (text === "") return true;
      if (!/^https?:\/\//i.test(text)) return false;
      if (/\s/.test(text)) return false;
      if (typeof URL === "undefined") return !/^https?:\/\/[^/?#]*@/i.test(text);
      try {
        var parsed = new URL(text);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        if (parsed.username || parsed.password) return false;
        return true;
      } catch (e) {
        return false;
      }
    }

    function isValidDateString(value) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      var date = new Date(value + "T00:00:00.000Z");
      if (isNaN(date.getTime())) return false;
      return date.toISOString().slice(0, 10) === value;
    }

    function parseList(text) {
      var parts = String(text == null ? "" : text).split(/[\s,，;；]+/);
      var out = [];
      parts.forEach(function (part) {
        var item = part.trim();
        if (item.length > 0 && out.indexOf(item) === -1) out.push(item);
      });
      return out;
    }

    function sortHeaders(headers) {
      var out = {};
      Object.keys(headers || {}).sort().forEach(function (name) {
        out[name] = String(headers[name]);
      });
      return out;
    }

    function parseHeaders(text) {
      var raw = String(text == null ? "" : text);
      var lines = raw.split(/\r?\n/);
      var headers = {};
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (line === "" || line.charAt(0) === "#") continue;
        var idx = line.indexOf(":");
        if (idx <= 0) return { ok: false, badLine: line, headers: {} };
        var name = line.slice(0, idx).trim();
        var value = line.slice(idx + 1).trim();
        if (!/^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(name)) return { ok: false, badLine: line, headers: {} };
        headers[name] = value;
      }
      return { ok: true, badLine: "", headers: sortHeaders(headers) };
    }

    function formatHeaders(headers) {
      var obj = headers && typeof headers === "object" ? headers : {};
      return Object.keys(obj).sort().map(function (name) {
        return name + ": " + String(obj[name]);
      }).join("\n");
    }

    function advancedDraftValue(def, raw) {
      if (def.kind === "switch") return raw === true;
      if (def.kind === "select") {
        var value = raw == null ? def.def : raw;
        if (typeof value !== "string" || def.options.indexOf(value) === -1) value = def.def;
        return value;
      }
      if (def.kind === "text") return raw == null ? "" : String(raw);
      if (def.kind === "domainsList") {
        return Array.isArray(raw) ? raw.filter(function (s) { return typeof s === "string"; }).join(", ") : "";
      }
      if (def.kind === "triDomains") {
        if (raw === "auto" || raw === "off") return { mode: raw, text: "" };
        if (Array.isArray(raw)) return { mode: "specified", text: raw.filter(function (s) { return typeof s === "string"; }).join(", ") };
        return { mode: "auto", text: "" };
      }
      if (def.kind === "dateTri") {
        var dateValue = typeof raw === "string" ? raw.trim() : "";
        if (dateValue === "" || dateValue === "auto") return { mode: "auto", date: "" };
        if (dateValue === "off") return { mode: "off", date: "" };
        return { mode: "specified", date: dateValue };
      }
      return raw;
    }

    function desiredAdvancedValue(def, value) {
      if (def.kind === "switch") return value === true;
      if (def.kind === "select") {
        return typeof value === "string" && def.options.indexOf(value) !== -1 ? value : def.def;
      }
      if (def.kind === "text") return String(value == null ? "" : value).trim();
      if (def.kind === "domainsList") return parseList(value);
      if (def.kind === "triDomains") {
        var mode = value && value.mode;
        if (mode === "off") return "off";
        if (mode === "specified") return parseList(value.text);
        return "auto";
      }
      if (def.kind === "dateTri") {
        var dmode = value && value.mode;
        if (dmode === "off") return "off";
        if (dmode === "specified") {
          var date = String(value.date == null ? "" : value.date).trim();
          return date === "" ? "auto" : date;
        }
        return "auto";
      }
      return value;
    }

    function normalizedAdvancedValue(def, raw) {
      if (def.kind === "switch") return raw === true;
      if (def.kind === "select") {
        return typeof raw === "string" && def.options.indexOf(raw) !== -1 ? raw : def.def;
      }
      if (def.kind === "text") return raw == null ? "" : String(raw).trim();
      if (def.kind === "domainsList") {
        return Array.isArray(raw) ? raw.filter(function (s) { return typeof s === "string"; }).map(function (s) { return s.trim(); }).filter(Boolean) : [];
      }
      if (def.kind === "triDomains") {
        if (raw === "auto" || raw === "off") return raw;
        if (Array.isArray(raw)) return raw.filter(function (s) { return typeof s === "string"; }).map(function (s) { return s.trim(); }).filter(Boolean);
        return "auto";
      }
      if (def.kind === "dateTri") {
        return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : "auto";
      }
      return raw;
    }

    function normalizeKey(k) {
      var source = k || {};
      var out = {
        enabled: source.enabled !== false,
        apiKeyEnv: String(source.apiKeyEnv == null ? "" : source.apiKeyEnv).trim(),
        rpm: toNumber(source.rpm, 60)
      };
      var remark = source.remark == null ? "" : String(source.remark);
      if (remark.length > 0) out.remark = remark;
      return out;
    }

    function keyEntries(list) {
      return (Array.isArray(list) ? list : []).map(normalizeKey);
    }

    function sameKeys(a, b) {
      return JSON.stringify(keyEntries(a)) === JSON.stringify(keyEntries(b));
    }

    function customOut(c, draftShape) {
      var src = c || {};
      var headers;
      if (draftShape) {
        var parsed = parseHeaders(src.headersText);
        headers = parsed.ok ? parsed.headers : {};
      } else {
        headers = src.headers && typeof src.headers === "object" ? sortHeaders(src.headers) : {};
      }
      return {
        enabled: src.enabled !== false,
        id: String(src.id == null ? "" : src.id).trim(),
        label: String(src.label == null ? "" : src.label).trim(),
        type: CUSTOM_TYPES.indexOf(src.type) !== -1 ? src.type : "searxng",
        baseURL: String(src.baseURL == null ? "" : src.baseURL).trim(),
        credentialRef: String(src.credentialRef == null ? "" : src.credentialRef).trim(),
        rpm: toNumber(src.rpm, 60),
        headers: headers
      };
    }

    function cloneValue(value) {
      if (value === undefined) return undefined;
      return JSON.parse(JSON.stringify(value));
    }

    function setPath(obj, path, value) {
      var cursor = obj;
      for (var i = 0; i < path.length - 1; i++) {
        var key = path[i];
        if (cursor[key] == null || typeof cursor[key] !== "object") cursor[key] = {};
        cursor = cursor[key];
      }
      cursor[path[path.length - 1]] = value;
    }

    function applyOps(config, ops) {
      var next = config && typeof config === "object" ? cloneValue(config) : {};
      (ops || []).forEach(function (op) {
        if (op && op.op === "set" && Array.isArray(op.path) && op.path.length > 0) {
          setPath(next, op.path, cloneValue(op.value));
        }
      });
      return next;
    }

    function editableCopy(config) {
      var c = config || {};
      var providers = c.providers && typeof c.providers === "object" ? c.providers : {};
      var result = {
        enabled: c.enabled !== false,
        searchEnabled: c.searchEnabled !== false,
        fetchEnabled: c.fetchEnabled !== false,
        fallbackToOfficial: c.fallbackToOfficial === true,
        fetchFallbackToOfficial: c.fetchFallbackToOfficial === true,
        strategy: c.strategy === "least-used" ? "least-used" : "weighted-round-robin",
        providerPriority: Array.isArray(c.providerPriority) && c.providerPriority.length > 0 ? c.providerPriority.slice() : ["tavily", "exa"],
        allowedFails: String(c.allowedFails != null ? c.allowedFails : NUMERIC_DEFAULTS.allowedFails),
        cooldownMs: String(c.cooldownMs != null ? c.cooldownMs : NUMERIC_DEFAULTS.cooldownMs),
        retryAfterFallbackMs: String(c.retryAfterFallbackMs != null ? c.retryAfterFallbackMs : NUMERIC_DEFAULTS.retryAfterFallbackMs),
        usageCacheMs: String(c.usageCacheMs != null ? c.usageCacheMs : NUMERIC_DEFAULTS.usageCacheMs),
        quotaReserveCredits: String(c.quotaReserveCredits != null ? c.quotaReserveCredits : NUMERIC_DEFAULTS.quotaReserveCredits),
        quotaExhaustedHours: String((c.quotaExhaustedCooldownMs != null ? Number(c.quotaExhaustedCooldownMs) : NUMERIC_DEFAULTS.quotaExhaustedCooldownMs) / 3600000),
        requestTimeoutMs: String(c.requestTimeoutMs != null ? c.requestTimeoutMs : NUMERIC_DEFAULTS.requestTimeoutMs),
        providers: {}
      };
      PROVIDER_ORDER.forEach(function (id) {
        var src = providers[id] && typeof providers[id] === "object" ? providers[id] : {};
        var keys = Array.isArray(src.keys) ? src.keys : [];
        var pState = {
          keys: keys.map(function (k) {
            return {
              _uid: nextUid(id),
              enabled: !(k && k.enabled === false),
              apiKeyEnv: String(k && k.apiKeyEnv != null ? k.apiKeyEnv : ""),
              rpm: String(k && k.rpm != null ? k.rpm : 60),
              remark: String(k && k.remark != null ? k.remark : "")
            };
          }),
          advanced: {}
        };
        if (id === "searxng") pState.baseURL = typeof src.baseURL === "string" ? src.baseURL : "";
        (ADVANCED_FIELDS[id] || []).forEach(function (def) {
          pState.advanced[def.key] = advancedDraftValue(def, src[def.key]);
        });
        result.providers[id] = pState;
      });
      var custom = Array.isArray(providers.custom) ? providers.custom : [];
      result.providers.custom = custom.map(function (c) {
        var src = c && typeof c === "object" ? c : {};
        return {
          _uid: nextUid("custom"),
          enabled: src.enabled !== false,
          id: String(src.id == null ? "" : src.id),
          label: String(src.label == null ? "" : src.label),
          type: CUSTOM_TYPES.indexOf(src.type) !== -1 ? src.type : "searxng",
          baseURL: String(src.baseURL == null ? "" : src.baseURL),
          credentialRef: String(src.credentialRef == null ? "" : src.credentialRef),
          rpm: String(src.rpm != null ? src.rpm : 60),
          headersText: formatHeaders(src.headers && typeof src.headers === "object" ? src.headers : {})
        };
      });
      return result;
    }

    function buildOps(draft, config) {
      var ops = [];
      function set(path, value) { ops.push({ op: "set", path: path, value: value }); }
      var current = config || {};
      if (draft.enabled !== (current.enabled !== false)) set(["enabled"], draft.enabled === true);
      if (draft.searchEnabled !== (current.searchEnabled !== false)) set(["searchEnabled"], draft.searchEnabled === true);
      if (draft.fetchEnabled !== (current.fetchEnabled !== false)) set(["fetchEnabled"], draft.fetchEnabled === true);
      if (draft.fallbackToOfficial !== (current.fallbackToOfficial === true)) set(["fallbackToOfficial"], draft.fallbackToOfficial === true);
      if (draft.fetchFallbackToOfficial !== (current.fetchFallbackToOfficial === true)) set(["fetchFallbackToOfficial"], draft.fetchFallbackToOfficial === true);
      var currentStrategy = current.strategy === "least-used" ? "least-used" : "weighted-round-robin";
      if (draft.strategy !== currentStrategy) set(["strategy"], draft.strategy);
      var currentPriority = Array.isArray(current.providerPriority) && current.providerPriority.length > 0 ? current.providerPriority : ["tavily", "exa"];
      if (draft.providerPriority.join(",") !== currentPriority.join(",")) set(["providerPriority"], draft.providerPriority.slice());
      ["allowedFails", "cooldownMs", "retryAfterFallbackMs", "usageCacheMs", "quotaReserveCredits", "requestTimeoutMs"].forEach(function (field) {
        var next = toNumber(draft[field], NUMERIC_DEFAULTS[field]);
        var prev = current[field] != null ? current[field] : NUMERIC_DEFAULTS[field];
        if (next !== prev) set([field], next);
      });
      var nextExhausted = Math.round(toNumber(draft.quotaExhaustedHours, NUMERIC_DEFAULTS.quotaExhaustedCooldownMs / 3600000) * 3600000);
      var prevExhausted = current.quotaExhaustedCooldownMs != null ? current.quotaExhaustedCooldownMs : NUMERIC_DEFAULTS.quotaExhaustedCooldownMs;
      if (nextExhausted !== prevExhausted) set(["quotaExhaustedCooldownMs"], nextExhausted);

      var currentProviders = current.providers && typeof current.providers === "object" ? current.providers : {};
      PROVIDER_ORDER.forEach(function (id) {
        var curP = currentProviders[id] && typeof currentProviders[id] === "object" ? currentProviders[id] : {};
        var draftP = draft.providers && draft.providers[id] ? draft.providers[id] : { keys: [], advanced: {} };
        if (!sameKeys(draftP.keys, curP.keys)) set(["providers", id, "keys"], keyEntries(draftP.keys));
        if (id === "searxng") {
          var nextBase = String(draftP.baseURL == null ? "" : draftP.baseURL).trim();
          var prevBase = typeof curP.baseURL === "string" ? curP.baseURL.trim() : "";
          if (nextBase !== prevBase) set(["providers", "searxng", "baseURL"], nextBase);
        }
        (ADVANCED_FIELDS[id] || []).forEach(function (def) {
          var next = desiredAdvancedValue(def, draftP.advanced ? draftP.advanced[def.key] : undefined);
          var prevNorm = normalizedAdvancedValue(def, curP[def.key]);
          if (JSON.stringify(next) !== JSON.stringify(prevNorm)) set(["providers", id, def.key], next);
        });
      });
      var currentCustom = Array.isArray(currentProviders.custom) ? currentProviders.custom : [];
      var nextCustom = (draft.providers && Array.isArray(draft.providers.custom) ? draft.providers.custom : []).map(function (c) { return customOut(c, true); });
      var prevCustom = currentCustom.map(function (c) { return customOut(c, false); });
      if (JSON.stringify(nextCustom) !== JSON.stringify(prevCustom)) set(["providers", "custom"], nextCustom);
      return ops;
    }

    function collectRefs(config) {
      var refs = [];
      var providers = config && config.providers && typeof config.providers === "object" ? config.providers : {};
      PROVIDER_ORDER.forEach(function (id) {
        var keys = providers[id] && Array.isArray(providers[id].keys) ? providers[id].keys : [];
        keys.forEach(function (k) {
          var ref = k && k.apiKeyEnv != null ? String(k.apiKeyEnv).trim() : "";
          if (ref.length > 0 && refs.indexOf(ref) === -1) refs.push(ref);
        });
      });
      var custom = Array.isArray(providers.custom) ? providers.custom : [];
      custom.forEach(function (c) {
        var ref = c && c.credentialRef != null ? String(c.credentialRef).trim() : "";
        if (ref.length > 0 && refs.indexOf(ref) === -1) refs.push(ref);
      });
      return refs;
    }

    function validateDraft(draft, t) {
      var providers = draft && draft.providers ? draft.providers : {};
      for (var pi = 0; pi < PROVIDER_ORDER.length; pi++) {
        var id = PROVIDER_ORDER[pi];
        var pState = providers[id] || {};
        if (id === "searxng") {
          var base = String(pState.baseURL == null ? "" : pState.baseURL).trim();
          if (base !== "" && !isValidBaseURL(base)) return t("errInvalidBaseURL", { value: base });
          var sk = Array.isArray(pState.keys) ? pState.keys : [];
          if (base === "" && sk.length > 0) return t("errSearxngBaseRequired");
        }
        var keys = Array.isArray(pState.keys) ? pState.keys : [];
        for (var ki = 0; ki < keys.length; ki++) {
          var ref = String(keys[ki] && keys[ki].apiKeyEnv != null ? keys[ki].apiKeyEnv : "").trim();
          if (ref !== "" && !isValidEnvName(ref)) return t("errRefName", { value: ref });
        }
        var defs = ADVANCED_FIELDS[id] || [];
        for (var di = 0; di < defs.length; di++) {
          var def = defs[di];
          if (def.kind !== "dateTri") continue;
          var advValue = pState.advanced ? pState.advanced[def.key] : null;
          if (advValue && advValue.mode === "specified") {
            var date = String(advValue.date == null ? "" : advValue.date).trim();
            if (!isValidDateString(date)) return t("errDate", { provider: t(PROVIDER_META[id].label), value: date });
          }
        }
      }
      var custom = Array.isArray(providers.custom) ? providers.custom : [];
      var seen = {};
      for (var ci = 0; ci < custom.length; ci++) {
        var c = custom[ci] || {};
        var cid = String(c.id == null ? "" : c.id).trim();
        var label = String(c.label == null ? "" : c.label).trim() || cid || ("#" + String(ci + 1));
        if (cid === "" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(cid)) return t("errCustomId", { value: cid === "" ? ("#" + String(ci + 1)) : cid });
        if (seen[cid]) return t("errCustomIdDup", { value: cid });
        seen[cid] = true;
        if (CUSTOM_TYPES.indexOf(c.type) === -1) return t("errProviderType", { value: String(c.type == null ? "" : c.type) });
        var cbase = String(c.baseURL == null ? "" : c.baseURL).trim();
        if (cbase !== "" && !isValidBaseURL(cbase)) return t("errInvalidBaseURL", { value: cbase });
        if (c.type === "searxng" && cbase === "") return t("errCustomBaseRequired", { name: label });
        var credRef = String(c.credentialRef == null ? "" : c.credentialRef).trim();
        if (credRef !== "" && !isValidEnvName(credRef)) return t("errRefName", { value: credRef });
        var parsed = parseHeaders(c.headersText);
        if (!parsed.ok) return t("errHeaders", { name: label, line: parsed.badLine });
      }
      return null;
    }

    function remoteFailureMessage(result) {
      var error = result && result.error;
      if (error == null) return "远程调用失败";
      return String(error.message || error.code || JSON.stringify(error));
    }

    function makeCredentialsApi(rctx) {
      var remote = rctx.remote;
      if (remote == null || remote.credentials == null) return null;
      var credentials = remote.credentials;
      return {
        describe: function (refs) {
          return Promise.resolve(credentials.describe(refs)).then(function (result) {
            if (!result || result.ok !== true) throw new Error(remoteFailureMessage(result));
            return result.value || {};
          });
        },
        set: function (ref, value) {
          return Promise.resolve(credentials.set(ref, value)).then(function (result) {
            if (!result || result.ok !== true) throw new Error(remoteFailureMessage(result));
          });
        }
      };
    }

    function formatNumber(value) {
      if (typeof value !== "number" || !Number.isFinite(value)) return null;
      var negative = value < 0;
      var text = String(Math.abs(Math.round(value)));
      var out = "";
      for (var i = 0; i < text.length; i++) {
        if (i > 0 && (text.length - i) % 3 === 0) out += ",";
        out += text.charAt(i);
      }
      return negative ? "-" + out : out;
    }

    function numberText(value, fallback) {
      var formatted = formatNumber(value);
      return formatted == null ? fallback : formatted;
    }

    function formatTime(value, fallback) {
      if (value == null || value === "") return fallback;
      var date = typeof value === "number" ? new Date(value) : (typeof value === "string" ? new Date(value) : null);
      if (date == null || isNaN(date.getTime())) return fallback;
      try {
        return date.toLocaleString();
      } catch (e) {
        return fallback;
      }
    }

    function progressInfo(used, limit) {
      if (typeof used !== "number" || typeof limit !== "number" || !Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) {
        return null;
      }
      var raw = Math.round((used / limit) * 1000) / 10;
      var clamped = Math.max(0, Math.min(100, raw));
      return { width: String(clamped) + "%", value: clamped, raw: raw };
    }

    function providerLabel(id, t) {
      if (id === "custom") return t("providerCustom");
      var meta = PROVIDER_META[id];
      return meta ? t(meta.label) : String(id);
    }

    function periodLabel(period, t) {
      if (period === "month") return t("usagePeriodMonth");
      if (period === "billing-cycle") return t("usagePeriodBillingCycle");
      return String(period);
    }

    function usageStatusKey(status) {
      if (status === "ok") return "usageStatusOk";
      if (status === "partial") return "usageStatusPartial";
      if (status === "error") return "usageStatusError";
      if (status === "unsupported") return "usageStatusUnsupported";
      return "usageStatusUnknown";
    }

    function usageStatusTone(status) {
      if (status === "ok") return "ok";
      if (status === "partial") return "warn";
      if (status === "error") return "error";
      return "muted";
    }

    function findUsageItem(data, providerId) {
      var items = data && Array.isArray(data.providers) ? data.providers : [];
      for (var i = 0; i < items.length; i++) {
        var p = items[i] && items[i].provider;
        if (typeof p === "string" && (p === providerId || p.toLowerCase() === String(providerId).toLowerCase())) return items[i];
      }
      return null;
    }

    function errorTextFor(result, t) {
      var data = result && result.data && typeof result.data === "object" ? result.data : {};
      var code = typeof data.error === "string" ? data.error : "";
      var key = {
        forbidden: "errForbidden",
        "payload-too-large": "errTooLarge",
        "too-many-requests": "errRateLimited",
        "bad-json": "errBadJson",
        "bad-request": "errBadJson",
        "invalid-backup": "errInvalidBackup",
        "unsupported-version": "errUnsupportedVersion",
        "decrypt-failed": "errDecryptFailed",
        "credentials-unavailable": "errCredentialsUnavailable",
        "config-unavailable": "errConfigUnavailable",
        internal: "errInternal"
      }[code];
      var message;
      if (typeof data.message === "string" && data.message !== "") message = data.message;
      else if (key) message = t(key);
      else if (code !== "") message = code;
      else if (result && result.status === 0) message = t("errNetwork");
      else message = t("errHttp", { status: String(result && result.status != null ? result.status : 0) });
      if (key && typeof data.message === "string" && data.message !== "" && message !== t(key)) message = t(key) + "：" + data.message;
      if (data.retryAfterMs != null && Number.isFinite(Number(data.retryAfterMs))) {
        message += t("retryAfter", { s: String(Math.max(1, Math.ceil(Number(data.retryAfterMs) / 1000))) });
      }
      return message;
    }

    function apiRequest(method, path, body) {
      var init = { method: method, headers: { accept: "application/json" } };
      if (method !== "GET") {
        init.headers[WRITE_HEADER] = "1";
        if (body !== undefined) {
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body);
        }
      }
      return fetch(API_BASE + path, init).then(function (response) {
        return response.text().then(function (text) {
          var data = null;
          if (text !== "") {
            try { data = JSON.parse(text); } catch (e) { data = null; }
          }
          return { ok: response.ok, status: response.status, data: data, text: text };
        });
      }).catch(function (error) {
        return { ok: false, status: 0, data: null, text: "", error: error };
      });
    }

    function downloadText(filename, text) {
      if (typeof document === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return false;
      try {
        var blob = new Blob([text], { type: "application/json" });
        var url = URL.createObjectURL(blob);
        var anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        anchor.click();
        setTimeout(function () { URL.revokeObjectURL(url); }, 0);
        return true;
      } catch (e) {
        return false;
      }
    }

    function filenameFromDisposition(header) {
      if (typeof header !== "string" || header === "") return null;
      var match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(header);
      if (!match || !match[1]) return null;
      var name = match[1].trim();
      try { name = decodeURIComponent(name); } catch (e) { /* keep raw */ }
      name = name.replace(/[\\/:*?"<>|]/g, "_");
      return name === "" ? null : name;
    }

    function timestampForFilename() {
      var d = new Date();
      function pad(n) { return n < 10 ? "0" + n : String(n); }
      return String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate()) + "-" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
    }

    function restoreFingerprint(text, password) {
      return String(text) + "\u0000" + String(password == null ? "" : password);
    }

    /* ------------------------------------------------------------------ *
     * 纯 UI 辅助：优先级排序等（供 internals 单测）
     * ------------------------------------------------------------------ */

    /** 有效优先级顺序：已列入 providerPriority 的已知供应商在前，其余按 PROVIDER_ORDER 追加。 */
    function orderedPriorityList(priority) {
      var out = [];
      if (Array.isArray(priority)) {
        priority.forEach(function (id) {
          if (PROVIDER_ORDER.indexOf(id) !== -1 && out.indexOf(id) === -1) out.push(id);
        });
      }
      PROVIDER_ORDER.forEach(function (id) {
        if (out.indexOf(id) === -1) out.push(id);
      });
      return out;
    }

    /** 把列表中 index 处的项移动 delta 位；越界时原样返回副本。 */
    function moveInList(list, index, delta) {
      var next = Array.isArray(list) ? list.slice() : [];
      var target = index + delta;
      if (index < 0 || index >= next.length || target < 0 || target >= next.length) return next;
      var item = next[index];
      next[index] = next[target];
      next[target] = item;
      return next;
    }

    /* ------------------------------------------------------------------ *
     * 样式：sp- 前缀 + 宿主主题 token（对齐 DSH 0.4.0 SettingsForm / GeneralSection）
     * ------------------------------------------------------------------ */

    var CSS = [
      ".sp-root{display:flex;flex-direction:column;gap:20px;width:100%;min-width:0;padding:0;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;container:sp-root / inline-size}",
      ".sp-rootPadding{padding:8px 0}",
      ".sp-head{display:flex;flex-direction:column;gap:4px;min-width:0}",
      ".sp-title{margin:0 0 4px;font-size:18px;font-weight:500;line-height:28px;color:var(--dsw-alias-label-primary)}",
      ".sp-sub{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}",
      ".sp-section{display:flex;flex-direction:column;gap:20px;min-width:0}",
      ".sp-feedback{display:flex;flex-direction:column;gap:6px;min-width:0}",
      /* SegmentedTabs 官方形态：灰底轨道 + 白底滑块 */
      ".sp-segTabs{position:relative;display:grid;padding:4px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-module-platform);gap:0;min-width:0;max-width:100%}",
      ".sp-segIndicator{position:absolute;top:4px;bottom:4px;left:4px;box-sizing:border-box;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);transition:transform 180ms ease;pointer-events:none}",
      ".sp-segTab{position:relative;z-index:1;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;height:34px;padding:0 12px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:14px;line-height:20px;white-space:nowrap;cursor:pointer;transition:color 180ms ease}",
      ".sp-segTab:hover{color:var(--dsw-alias-label-primary)}",
      ".sp-segTab[aria-selected='true']{color:var(--dsw-alias-label-primary);font-weight:500}",
      ".sp-segTab:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}",
      "@media (prefers-reduced-motion:reduce){.sp-segIndicator{transition:none}}",
      /* 分组卡片：GeneralSection 官方卡片 + 分隔线 */
      ".sp-group{display:flex;flex-direction:column;gap:10px;min-width:0}",
      ".sp-groupHead{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0}",
      ".sp-groupTitle{margin:0;font-size:13px;font-weight:500;line-height:22px;color:var(--dsw-alias-label-primary)}",
      ".sp-groupDesc{margin:2px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      ".sp-card{min-width:0;padding:0 16px;border:0.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}",
      ".sp-panel{display:flex;flex-direction:column;padding:0 16px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);min-width:0}",
      ".sp-panel + .sp-panel{margin-top:12px}",
      /* 设置行：开关/选择器行（DesktopChannelRow 风格） */
      ".sp-rowLine{display:flex;align-items:center;gap:16px;padding:14px 0;min-width:0;border-bottom:0.5px solid var(--dsw-alias-border-l2)}",
      ".sp-rowLine:last-child{border-bottom:0}",
      ".sp-rowText{display:flex;flex-direction:column;gap:4px;flex:1;min-width:0}",
      ".sp-rowTitle{font-size:14px;font-weight:400;line-height:22px;color:var(--dsw-alias-label-primary)}",
      ".sp-rowHint{font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}",
      ".sp-rowControl{flex:none;display:flex;align-items:center;gap:8px}",
      /* 字段行：SettingsValueField 风格（标签 + 输入 + 提示，行间 0.5px 分隔） */
      ".sp-field{display:flex;flex-direction:column;gap:6px;padding:12px 0;min-width:0;border-bottom:0.5px solid var(--dsw-alias-border-l2)}",
      ".sp-field:last-child{border-bottom:0}",
      ".sp-fieldHead{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}",
      ".sp-label{flex:1;min-width:0;font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary)}",
      ".sp-hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}",
      ".sp-grid{display:grid;gap:0 16px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));min-width:0}",
      /* 输入控件：官方 34px、0.5px border-l4、bg-layer-3 */
      ".sp-input,.sp-select,.sp-textarea{box-sizing:border-box;width:100%;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.5;padding:0 12px;min-width:0}",
      ".sp-input,.sp-select{height:34px}",
      ".sp-selectRow{width:210px;max-width:100%}",
      ".sp-textarea{min-height:96px;padding:8px 12px;resize:vertical}",
      ".sp-textareaSmall{min-height:72px}",
      ".sp-input:focus-visible,.sp-select:focus-visible,.sp-textarea:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary)}",
      ".sp-input[aria-invalid='true']{border-color:var(--dsw-alias-state-error-primary)}",
      ".sp-input:disabled,.sp-select:disabled,.sp-textarea:disabled{color:var(--dsw-alias-label-tertiary);opacity:.7;cursor:default}",
      /* Switch：与官方 Switch.module.css 完全一致 */
      ".sp-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3);cursor:pointer}",
      ".sp-switch[aria-checked='true']{background:var(--dsw-alias-brand-primary)}",
      ".sp-switch:disabled{cursor:default;opacity:.5}",
      ".sp-switch:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}",
      ".sp-switchThumb{display:block;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-switch-thumb);transition:transform 120ms ease}",
      ".sp-switch[aria-checked='true'] .sp-switchThumb{transform:translateX(16px);background:var(--dsw-alias-label-primary-foreground)}",
      /* Button：官方 outline / primary 几何 */
      ".sp-btn{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:32px;padding:0 12px;border:0;border-radius:var(--dsw-radius-md);font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);background:transparent;box-shadow:inset 0 0 0 0.5px var(--dsw-alias-border-l3);cursor:pointer;white-space:nowrap}",
      ".sp-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
      ".sp-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}",
      ".sp-btn:disabled{opacity:.4;cursor:not-allowed}",
      ".sp-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}",
      ".sp-btnPrimary{border:0;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);box-shadow:none}",
      ".sp-btnPrimary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}",
      ".sp-btnDanger{color:var(--dsw-alias-state-error-primary)}",
      ".sp-btnSm{height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm)}",
      ".sp-btnGhost{box-shadow:none;color:var(--dsw-alias-label-secondary)}",
      ".sp-btnIcon{width:28px;height:28px;padding:0}",
      /* Tag：官方胶囊 11px/17px */
      ".sp-badge{display:inline-flex;align-items:center;flex:none;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:500;line-height:17px;white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}",
      ".sp-badge-outline{border:0.5px solid var(--dsw-alias-border-l4);background:transparent;color:var(--dsw-alias-label-tertiary)}",
      ".sp-badge-ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);color:var(--dsw-alias-state-success-primary)}",
      ".sp-badge-warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);color:var(--dsw-alias-state-warn-primary)}",
      ".sp-badge-error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary)}",
      ".sp-badge-info{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent);color:var(--dsw-alias-state-business-primary)}",
      /* 顶部状态摘要行（轻量、不重复页面 Hero） */
      ".sp-statusBar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;padding:0 2px;min-width:0}",
      ".sp-statusLeft{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
      ".sp-statusSummary{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      /* 供应商选择器（chip 横向排列，显示各供应商 Key 数） */
      ".sp-providerBar{display:flex;flex-wrap:wrap;gap:6px;min-width:0}",
      ".sp-providerChip{appearance:none;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}",
      ".sp-providerChip:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}",
      ".sp-providerChip[aria-pressed='true']{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary);font-weight:500}",
      ".sp-providerChip:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}",
      ".sp-chipCount{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}",
      /* Key 折叠行：默认一行摘要，展开编辑 */
      ".sp-keyList{display:flex;flex-direction:column;min-width:0}",
      ".sp-keyItem{border-bottom:0.5px solid var(--dsw-alias-border-l2);min-width:0}",
      ".sp-keyItem:last-child{border-bottom:0}",
      ".sp-keySummary{display:flex;align-items:center;gap:10px;width:100%;padding:11px 0;border:0;background:none;font:inherit;color:inherit;text-align:left;cursor:pointer;min-width:0}",
      ".sp-keySummary:hover .sp-keyName{color:var(--dsw-alias-label-primary)}",
      ".sp-keySummary:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px;border-radius:var(--dsw-radius-sm)}",
      ".sp-keyRank{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}",
      ".sp-keyMain{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}",
      ".sp-keyName{font-size:13px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".sp-keySub{font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,Consolas,monospace}",
      ".sp-keyMeta{display:flex;align-items:center;gap:8px;flex:none}",
      ".sp-keyBody{display:flex;flex-direction:column;padding:0 0 12px 30px;min-width:0}",
      ".sp-keyDisabled .sp-keyName{color:var(--dsw-alias-label-tertiary)}",
      /* 优先级排序列表 */
      ".sp-priorityList{display:flex;flex-direction:column;padding:4px 0}",
      ".sp-priorityRow{display:flex;align-items:center;gap:10px;padding:6px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2);min-width:0}",
      ".sp-priorityRow:last-child{border-bottom:0}",
      ".sp-priorityIndex{width:20px;font-size:12px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;flex:none}",
      ".sp-priorityName{flex:1;min-width:0;font-size:13px;color:var(--dsw-alias-label-primary)}",
      ".sp-priorityActions{display:flex;align-items:center;gap:4px;flex:none}",
      /* 高级调度折叠块、三态控件 */
      ".sp-details{border-top:0.5px solid var(--dsw-alias-border-l2)}",
      ".sp-details:first-child{border-top:0}",
      ".sp-detailsSummary{cursor:pointer;padding:12px 0;font-size:13px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary);list-style:none;display:flex;align-items:center;justify-content:space-between;gap:8px}",
      ".sp-detailsSummary::-webkit-details-marker{display:none}",
      ".sp-detailsSummary:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}",
      ".sp-detailsBody{padding:0 0 8px}",
      ".sp-tri{display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0}",
      ".sp-triMode{width:auto;min-width:108px;flex:none}",
      ".sp-triInput{flex:1;min-width:140px}",
      /* 反馈与保存栏（SettingsForm footer 风格） */
      ".sp-notice{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;min-width:0}",
      ".sp-noticeOk{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,transparent);color:var(--dsw-alias-state-success-primary)}",
      ".sp-noticeError{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);color:var(--dsw-alias-state-error-primary)}",
      ".sp-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding-top:2px;min-width:0;flex-wrap:wrap}",
      ".sp-footerMsg{flex:1;min-width:160px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      ".sp-footerMsgDirty{color:var(--dsw-alias-label-secondary)}",
      /* 用量与备份 */
      ".sp-statGrid{display:grid;gap:8px 16px;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));padding:10px 0 2px;min-width:0}",
      ".sp-stat{display:flex;flex-direction:column;gap:2px;min-width:0}",
      ".sp-statLabel{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}",
      ".sp-statValue{font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}",
      ".sp-quotaList{display:flex;flex-direction:column}",
      ".sp-quotaRow{display:flex;flex-direction:column;gap:6px;padding:10px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2);min-width:0}",
      ".sp-quotaRow:last-child{border-bottom:0}",
      ".sp-quotaTop{display:flex;align-items:center;gap:8px;min-width:0}",
      ".sp-quotaName{flex:1;min-width:0;font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}",
      ".sp-quotaText{font-size:12px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}",
      ".sp-progress{height:4px;border-radius:999px;background:var(--dsw-alias-bg-module-platform);overflow:hidden;min-width:0}",
      ".sp-progressBar{height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary);transition:width .2s}",
      ".sp-progressBarWarn{background:var(--dsw-alias-state-warn-primary)}",
      ".sp-progressBarError{background:var(--dsw-alias-state-error-primary)}",
      ".sp-usageCard{display:flex;flex-direction:column;padding:12px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2);min-width:0}",
      ".sp-usageCard:last-child{border-bottom:0}",
      ".sp-usageHead{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}",
      ".sp-empty{padding:14px 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);text-align:center}",
      ".sp-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
      ".sp-diffList{margin:4px 0 0;padding-left:18px;font-size:12px;line-height:1.6;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}",
      ".sp-fileHidden{display:none}",
      /* 旧宿主 plugins.row.config 回退卡片 */
      ".sp-rowCard{border:0.5px solid var(--dsw-alias-settings-card-stroke);background:var(--dsw-alias-settings-card-fill);border-radius:var(--dsw-radius-xl);list-style:none;min-width:0}",
      ".sp-rowHeader{appearance:none;width:100%;font:inherit;color:inherit;text-align:left;cursor:pointer;background:none;border:0;border-radius:var(--dsw-radius-xl);align-items:center;gap:12px;padding:14px 16px;display:flex;box-sizing:border-box}",
      ".sp-rowHeadText{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}",
      ".sp-rowDesc{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      ".sp-rowBody{border-top:0.5px solid var(--dsw-alias-border-l2);padding:16px;min-width:0}",
      ".sp-chevron{color:var(--dsw-alias-label-tertiary);flex:none;transition:transform .16s}",
      ".sp-chevronOpen{transform:rotate(180deg)}",
      "@media (max-width:767px){.sp-segTab{font-size:12px;padding:0 6px;height:30px}.sp-keyBody{padding-left:0}.sp-keyMeta{gap:4px}.sp-selectRow{width:150px}}"
    ].join("");

    function installStyles() {
      if (typeof document === "undefined" || !document.head) return function () {};
      var selector = "style[data-plugin-css=" + JSON.stringify(CSS_TAG) + "]";
      var existing = document.querySelector(selector);
      if (existing) return function () {};
      var tag = document.createElement("style");
      tag.dataset.plugin = "dsh-web-search-pool";
      tag.dataset.pluginCss = CSS_TAG;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return function () {
        if (tag.parentNode) tag.parentNode.removeChild(tag);
      };
    }

    /* ------------------------------------------------------------------ *
     * 基础渲染件
     * ------------------------------------------------------------------ */

    /** tone: muted | outline | ok | warn | error | info */
    function Badge(props) {
      var tone = props.tone || "muted";
      var cls = tone === "muted" ? "sp-badge" : ("sp-badge sp-badge-" + tone);
      return h("span", { className: cls }, props.children);
    }

    function statItem(label, value, strong, key) {
      return h("div", { className: "sp-stat", key: key },
        h("span", { className: "sp-statLabel" }, label),
        h("span", { className: "sp-statValue", style: strong ? { fontWeight: "500" } : undefined }, value));
    }

    function switchButton(checked, onChange, label, disabled) {
      return h("button", {
        type: "button",
        role: "switch",
        "aria-checked": checked ? "true" : "false",
        "aria-label": label,
        className: "sp-switch",
        disabled: disabled === true,
        onClick: function () { onChange(!checked); }
      }, h("span", { className: "sp-switchThumb" }));
    }

    /** 官方风格的设置行（左标题+说明，右控件），用于卡片内。 */
    function settingRow(label, control, hint, key) {
      return h("div", { className: "sp-rowLine", key: key },
        h("div", { className: "sp-rowText" },
          h("span", { className: "sp-rowTitle" }, label),
          hint != null ? h("span", { className: "sp-rowHint" }, hint) : null),
        h("div", { className: "sp-rowControl" }, control));
    }

    function switchRow(label, checked, onChange, hint, disabled) {
      return settingRow(label, switchButton(checked, onChange, label, disabled), hint);
    }

    function groupCard(titleKey, descText, children, actionNode, key) {
      return h("section", { className: "sp-group", key: key || titleKey },
        titleKey != null ? h("div", { className: "sp-groupHead" },
          h("div", { style: { minWidth: 0, flex: 1 } },
            h("h3", { className: "sp-groupTitle" }, titleKey),
            descText ? h("p", { className: "sp-groupDesc" }, descText) : null),
          actionNode || null) : null,
        h("div", { className: "sp-card" }, children));
    }

    function field(labelText, control, hint, key) {
      return h("div", { className: "sp-field", key: key },
        h("div", { className: "sp-fieldHead" }, h("label", { className: "sp-label" }, labelText)),
        control,
        hint != null ? h("span", { className: "sp-hint" }, hint) : null);
    }

    function textInput(value, placeholder, onChange, ariaLabel, extra) {
      var props = {
        className: "sp-input",
        value: value == null ? "" : value,
        placeholder: placeholder || "",
        "aria-label": ariaLabel || placeholder || "",
        onChange: function (e) { onChange(e.target.value); }
      };
      if (extra) {
        Object.keys(extra).forEach(function (k) { props[k] = extra[k]; });
      }
      return h("input", props);
    }

    function selectControl(options, value, onChange, ariaLabel, className) {
      return h("select", {
        className: "sp-select" + (className ? " " + className : ""),
        value: value == null ? "" : value,
        "aria-label": ariaLabel || "",
        onChange: function (e) { onChange(e.target.value); }
      }, options.map(function (opt) {
        return h("option", { key: opt.value, value: opt.value }, opt.label);
      }));
    }

    function Chevron(props) {
      return h("svg", {
        width: 14,
        height: 14,
        viewBox: "0 0 14 14",
        fill: "none",
        xmlns: "http://www.w3.org/2000/svg",
        className: props && props.className,
        "aria-hidden": true
      }, h("path", { d: "M2.5 5L7 9.5L11.5 5", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" }));
    }

    /** 排序上移/下移小箭头。 */
    function ArrowIcon(direction) {
      var path = direction === "up" ? "M3.5 8.5L7 5L10.5 8.5" : "M3.5 5.5L7 9L10.5 5.5";
      return h("svg", { width: 14, height: 14, viewBox: "0 0 14 14", fill: "none", "aria-hidden": true },
        h("path", { d: path, stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" }));
    }

    /** 官方 SegmentedTabs 同构的分段选择器（带滑动滑块与左右方向键导航）。 */
    function SegmentedTabs(props) {
      var items = props.items;
      var activeIndex = Math.max(0, items.findIndex(function (it) { return it.id === props.value; }));
      return h("div", {
        className: "sp-segTabs",
        role: "tablist",
        "aria-label": props.label || "",
        style: { gridTemplateColumns: "repeat(" + items.length + ", minmax(0, 1fr))" }
      },
        h("span", {
          className: "sp-segIndicator",
          "aria-hidden": true,
          style: {
            width: "calc((100% - 8px) / " + items.length + ")",
            transform: "translateX(" + (activeIndex * 100) + "%)"
          }
        }),
        items.map(function (item, index) {
          return h("button", {
            key: item.id,
            type: "button",
            role: "tab",
            "aria-selected": item.id === props.value ? "true" : "false",
            tabIndex: item.id === props.value ? 0 : -1,
            className: "sp-segTab",
            onClick: function () { props.onChange(item.id); },
            onKeyDown: function (e) {
              var next = -1;
              if (e.key === "ArrowLeft") next = (index + items.length - 1) % items.length;
              else if (e.key === "ArrowRight") next = (index + 1) % items.length;
              else if (e.key === "Home") next = 0;
              else if (e.key === "End") next = items.length - 1;
              if (next !== -1) {
                e.preventDefault();
                props.onChange(items[next].id);
              }
            }
          }, item.label);
        }));
    }

    /** 设置弹窗导航图标：放大镜 + 加号（Key 池），跟随文字 currentColor。 */
    function SearchPoolIcon(props) {
      var size = props && Number.isFinite(props.size) ? Math.max(12, Math.min(32, props.size)) : 18;
      return h("svg", {
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        xmlns: "http://www.w3.org/2000/svg",
        "aria-hidden": true,
        focusable: false,
        style: { display: "block" }
      },
        h("circle", { cx: 10.5, cy: 10.5, r: 6.5, stroke: "currentColor", strokeWidth: 1.8 }),
        h("path", { d: "M15.5 15.5L21 21", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" }),
        h("path", { d: "M10.5 7.5v6M7.5 10.5h6", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" }));
    }

    /** 单例：scope（configForms 的 form）与 credentials API 由 apply 注入。 */
    var Card = {
      scope: null,
      ctx: null,
      api: null,
      remoteCtx: null,
      onRemoteReady: null
    };

    function currentApi() {
      if (Card.api != null) return Card.api;
      if (Card.remoteCtx != null) {
        Card.api = makeCredentialsApi(Card.remoteCtx);
        if (Card.api != null) return Card.api;
      }
      return null;
    }

    /* ------------------------------------------------------------------ *
     * 主设置界面（五个分区；包页「设置」标签页与设置弹窗共用）
     * ------------------------------------------------------------------ */

    function SearchPoolContent(props) {
      var scope = Card.scope;
      var t = props && typeof props.t === "function" ? props.t : function (key, params) { return translateFrom(DICT.en, key, params); };
      var snapshotState = react.useState(function () { return scope == null ? null : scope.getSnapshot(); });
      var snapshot = snapshotState[0];
      var setSnapshot = snapshotState[1];
      var draftState = react.useState(null);
      var draft = draftState[0];
      var setDraft = draftState[1];
      var secretDraftsState = react.useState({});
      var secretDrafts = secretDraftsState[0];
      var setSecretDrafts = secretDraftsState[1];
      var credState = react.useState({});
      var credentialViews = credState[0];
      var setCredentialViews = credState[1];
      var saveErrorState = react.useState(null);
      var saveError = saveErrorState[0];
      var setSaveError = saveErrorState[1];
      var saveNoticeState = react.useState(null);
      var saveNotice = saveNoticeState[0];
      var setSaveNotice = saveNoticeState[1];
      var savingState = react.useState(false);
      var saving = savingState[0];
      var setSaving = savingState[1];
      var instantFieldState = react.useState(null);
      var instantField = instantFieldState[0];
      var setInstantField = instantFieldState[1];
      var tabState = react.useState("overview");
      var tab = tabState[0];
      var setTab = tabState[1];
      var usageState = react.useState({ status: "loading", data: null, error: null, httpStatus: 0 });
      var usage = usageState[0];
      var setUsage = usageState[1];
      var usageBusyState = react.useState(false);
      var usageBusy = usageBusyState[0];
      var setUsageBusy = usageBusyState[1];
      var confirmState = react.useState(null);
      var confirmDeleteUid = confirmState[0];
      var setConfirmDeleteUid = confirmState[1];
      var providerPickState = react.useState("tavily");
      var providerPick = providerPickState[0];
      var setProviderPick = providerPickState[1];
      var advProviderState = react.useState("tavily");
      var advProvider = advProviderState[0];
      var setAdvProvider = advProviderState[1];
      var expandedKeysState = react.useState({});
      var expandedKeys = expandedKeysState[0];
      var setExpandedKeys = expandedKeysState[1];
      var schedOpenState = react.useState(false);
      var schedOpen = schedOpenState[0];
      var setSchedOpen = schedOpenState[1];
      var exportState = react.useState({ busy: false, error: null, notice: null });
      var exportInfo = exportState[0];
      var setExportInfo = exportState[1];
      var exportPwState = react.useState("");
      var exportPassword = exportPwState[0];
      var setExportPassword = exportPwState[1];
      var importTextState = react.useState("");
      var importText = importTextState[0];
      var setImportText = importTextState[1];
      var importPwState = react.useState("");
      var importPassword = importPwState[0];
      var setImportPassword = importPwState[1];
      var restoreState = react.useState({ busy: false, error: null, preview: null, fingerprint: null, notice: null });
      var restore = restoreState[0];
      var setRestore = restoreState[1];
      var fileInputRef = react.useRef(null);
      var credSeq = react.useRef(0);
      var usageSeq = react.useRef(0);
      var pendingReloadRef = react.useRef(false);
      var lastConfigRef = react.useRef(null);
      var mountedRef = react.useRef(true);

      var status = snapshot ? snapshot.status : "loading";
      var config = status === "ready" && snapshot && snapshot.value ? snapshot.value : null;

      react.useEffect(function () {
        mountedRef.current = true;
        if (scope == null) return function () { mountedRef.current = false; };
        setSnapshot(scope.getSnapshot());
        var unsub = scope.subscribe(function () { setSnapshot(scope.getSnapshot()); });
        return function () { mountedRef.current = false; unsub(); };
      }, []);

      function describeCredentials(refs, merge) {
        var api = currentApi();
        if (api == null) return;
        var wanted = (refs || []).filter(function (ref) { return typeof ref === "string" && ref.length > 0; });
        if (wanted.length === 0) {
          if (!merge) setCredentialViews({});
          return;
        }
        var seq = ++credSeq.current;
        api.describe(wanted).then(function (views) {
          if (seq !== credSeq.current || !mountedRef.current) return;
          setCredentialViews(function (prev) {
            var next = merge ? Object.assign({}, prev) : {};
            wanted.forEach(function (ref) {
              var view = views && views[ref];
              next[ref] = { configured: !!(view && view.configured), writable: !(view && view.writable === false) };
            });
            return next;
          });
        }).catch(function (e) {
          if (seq !== credSeq.current) return;
          console.warn("search-pool: describe credentials failed", e);
        });
      }

      // 外部配置更新同步：本地无未保存改动时自动跟随最新配置；有改动时保留草稿。
      react.useEffect(function () {
        if (config == null) return;
        var prevConfig = lastConfigRef.current;
        lastConfigRef.current = config;
        var force = pendingReloadRef.current === true;
        if (force) pendingReloadRef.current = false;
        describeCredentials(collectRefs(config), false);
        setDraft(function (prevDraft) {
          if (prevDraft == null || force || prevConfig == null) return editableCopy(config);
          var userEdited = buildOps(prevDraft, prevConfig).length > 0 || Object.keys(secretDrafts).some(function (uid) {
            return String(secretDrafts[uid] == null ? "" : secretDrafts[uid]).trim().length > 0;
          });
          if (!userEdited) return editableCopy(config);
          return prevDraft;
        });
      }, [config]);

      react.useEffect(function () {
        var handler = function () {
          var snap = scope && typeof scope.getSnapshot === "function" ? scope.getSnapshot() : null;
          var value = snap && snap.status === "ready" && snap.value ? snap.value : null;
          var refs = collectRefs(value);
          if (refs.length > 0) describeCredentials(refs, false);
        };
        Card.onRemoteReady = handler;
        if (currentApi() != null) handler();
        return function () {
          if (Card.onRemoteReady === handler) Card.onRemoteReady = null;
        };
      }, []);

      react.useEffect(function () {
        var hostCtx = Card.ctx;
        if (hostCtx == null) return;
        var remote = hostCtx.remote;
        if (remote == null || typeof remote.$on !== "function") return;
        if (typeof hostCtx.effect !== "function") return;
        return hostCtx.effect(function () {
          return hostCtx.remote.$on("credentials/reference-updated", function (ref) {
            describeCredentials([ref], true);
          });
        }, "dsh-web-search-pool: credential invalidations");
      }, []);

      function loadUsage() {
        var seq = ++usageSeq.current;
        setUsage(function (prev) {
          return Object.assign({}, prev, { status: prev && prev.data ? prev.status : "loading", error: null });
        });
        apiRequest("GET", "/usage").then(function (res) {
          if (seq !== usageSeq.current || !mountedRef.current) return;
          if (!res.ok) {
            setUsage({ status: "error", data: null, error: errorTextFor(res, t), httpStatus: res.status });
            return;
          }
          setUsage({ status: "ready", data: res.data || {}, error: null, httpStatus: res.status });
        });
      }

      function refreshUsage() {
        if (usageBusy) return;
        setUsageBusy(true);
        apiRequest("POST", "/usage/refresh", {}).then(function (res) {
          if (!mountedRef.current) return;
          setUsageBusy(false);
          if (res.ok && res.data) {
            setUsage({ status: "ready", data: res.data || {}, error: null, httpStatus: res.status });
            return;
          }
          setUsage(function (prev) {
            return Object.assign({}, prev, { error: errorTextFor(res, t), httpStatus: res.status });
          });
        });
      }

      react.useEffect(function () {
        loadUsage();
      }, []);

      var titleBlock = props.showHeader === true
        ? h("div", { className: "sp-head", key: "head" },
            h("h2", { className: "sp-title" }, t("title")),
            h("p", { className: "sp-sub" }, t("subtitle")))
        : null;

      if (status === "unavailable") {
        return h("div", { className: "sp-root" },
          titleBlock,
          h("div", { className: "sp-notice sp-noticeError", role: "alert" }, t("statusUnavailable")));
      }

      if (config == null || draft == null) {
        return h("div", { className: "sp-root" },
          titleBlock,
          h("p", { className: "sp-hint", role: "status" }, t("loading")));
      }

      function hasSecretDrafts() {
        return Object.keys(secretDrafts).some(function (uid) {
          return String(secretDrafts[uid] == null ? "" : secretDrafts[uid]).trim().length > 0;
        });
      }

      function isDirty() {
        return buildOps(draft, config).length > 0 || hasSecretDrafts();
      }

      var writable = snapshot.writable !== false;

      function patchDraft(patch) {
        setDraft(function (d) {
          return d == null ? d : Object.assign({}, d, patch);
        });
        setSaveNotice(null);
        setSaveError(null);
      }

      /** 主开关即点即存：单独一次 mutate，不携带其它未保存草稿。 */
      function toggleInstant(fieldName, value) {
        if (instantField != null || saving || !writable || config == null) return;
        var prevSnap = scope.getSnapshot();
        setInstantField(fieldName);
        setSaveError(null);
        setSaveNotice(null);
        setDraft(function (d) { return d == null ? d : Object.assign({}, d, { [fieldName]: value }); });
        Promise.resolve(scope.mutate([{ op: "set", path: [fieldName], value: value }], prevSnap.revision)).then(function (ok) {
          if (!mountedRef.current) return;
          setInstantField(null);
          if (ok === true) {
            setSaveNotice(t("switchSaved"));
          } else {
            setSaveError(t("saveConflict"));
            setDraft(editableCopy(scope.getSnapshot().value || config));
          }
        }).catch(function (error) {
          if (!mountedRef.current) return;
          setInstantField(null);
          setSaveError(t("saveFailed") + "：" + String(error && error.message || error));
          var cur = scope.getSnapshot();
          if (cur && cur.status === "ready" && cur.value) setDraft(editableCopy(cur.value));
        });
      }

      function patchProvider(providerId, patch) {
        setDraft(function (d) {
          if (d == null) return d;
          var current = d.providers[providerId] || { keys: [], advanced: {} };
          var next = Object.assign({}, current, patch);
          var providers = Object.assign({}, d.providers);
          providers[providerId] = next;
          return Object.assign({}, d, { providers: providers });
        });
        setSaveNotice(null);
        setSaveError(null);
      }

      function patchProviderKeys(providerId, keys) {
        patchProvider(providerId, { keys: keys });
      }

      function updateKey(providerId, index, patch) {
        var current = draft.providers[providerId] || { keys: [] };
        var list = Array.isArray(current.keys) ? current.keys : [];
        patchProviderKeys(providerId, list.map(function (k, i) {
          return i === index ? Object.assign({}, k, patch) : k;
        }));
      }

      function toggleKeyExpanded(uid) {
        setExpandedKeys(function (prev) {
          var next = Object.assign({}, prev);
          next[uid] = !next[uid];
          return next;
        });
      }

      function addKey(providerId) {
        var current = draft.providers[providerId] || { keys: [] };
        var list = Array.isArray(current.keys) ? current.keys : [];
        var item = { _uid: nextUid(providerId), enabled: true, apiKeyEnv: "", rpm: "60", remark: "" };
        patchProviderKeys(providerId, list.concat([item]));
        setExpandedKeys(function (prev) {
          var next = Object.assign({}, prev);
          next[item._uid] = true;
          return next;
        });
      }

      function removeKey(providerId, index) {
        var current = draft.providers[providerId] || { keys: [] };
        var list = Array.isArray(current.keys) ? current.keys : [];
        var removed = list[index];
        patchProviderKeys(providerId, list.filter(function (_, i) { return i !== index; }));
        if (removed && removed._uid) {
          setSecretDrafts(function (prev) {
            if (!prev || !(removed._uid in prev)) return prev;
            var next = Object.assign({}, prev);
            delete next[removed._uid];
            return next;
          });
        }
        setConfirmDeleteUid(null);
      }

      function patchCustom(index, patch) {
        setDraft(function (d) {
          if (d == null) return d;
          var custom = Array.isArray(d.providers.custom) ? d.providers.custom : [];
          var nextList = custom.map(function (c, i) { return i === index ? Object.assign({}, c, patch) : c; });
          var providers = Object.assign({}, d.providers, { custom: nextList });
          return Object.assign({}, d, { providers: providers });
        });
        setSaveNotice(null);
        setSaveError(null);
      }

      function addCustom() {
        var item = { _uid: nextUid("custom"), enabled: true, id: "", label: "", type: "searxng", baseURL: "", credentialRef: "", rpm: "60", headersText: "" };
        setDraft(function (d) {
          if (d == null) return d;
          var custom = Array.isArray(d.providers.custom) ? d.providers.custom.slice() : [];
          custom.push(item);
          var providers = Object.assign({}, d.providers, { custom: custom });
          return Object.assign({}, d, { providers: providers });
        });
        setExpandedKeys(function (prev) {
          var next = Object.assign({}, prev);
          next[item._uid] = true;
          return next;
        });
        setSaveNotice(null);
        setSaveError(null);
      }

      function removeCustom(index) {
        var removed = (draft.providers.custom || [])[index];
        setDraft(function (d) {
          if (d == null) return d;
          var custom = Array.isArray(d.providers.custom) ? d.providers.custom : [];
          var nextList = custom.filter(function (_, i) { return i !== index; });
          var providers = Object.assign({}, d.providers, { custom: nextList });
          return Object.assign({}, d, { providers: providers });
        });
        if (removed && removed._uid) {
          setSecretDrafts(function (prev) {
            if (!prev || !(removed._uid in prev)) return prev;
            var next = Object.assign({}, prev);
            delete next[removed._uid];
            return next;
          });
        }
        setConfirmDeleteUid(null);
        setSaveNotice(null);
      }

      function setAdvanced(providerId, key, value) {
        var current = draft.providers[providerId] || { advanced: {} };
        var advanced = Object.assign({}, current.advanced);
        advanced[key] = value;
        patchProvider(providerId, { advanced: advanced });
      }

      function updateSecretDraft(uid, value) {
        setSecretDrafts(function (prev) {
          var next = Object.assign({}, prev);
          if (value == null || value === "") delete next[uid];
          else next[uid] = value;
          return next;
        });
        setSaveNotice(null);
        setSaveError(null);
      }

      function secretTargets() {
        var map = {};
        PROVIDER_ORDER.forEach(function (id) {
          var keys = (draft.providers[id] && draft.providers[id].keys) || [];
          keys.forEach(function (k) {
            map[k._uid] = {
              kind: "key",
              ref: String(k.apiKeyEnv == null ? "" : k.apiKeyEnv).trim(),
              name: k.remark || String(k.apiKeyEnv || "") || t("unnamedKey")
            };
          });
        });
        (draft.providers.custom || []).forEach(function (c) {
          map[c._uid] = {
            kind: "custom",
            ref: String(c.credentialRef == null ? "" : c.credentialRef).trim(),
            name: c.label || c.id || t("unnamedKey")
          };
        });
        return map;
      }

      function save() {
        if (draft == null || saving || !writable) return;
        var validationError = validateDraft(draft, t);
        if (validationError != null) {
          setSaveError(validationError);
          setSaveNotice(null);
          return;
        }
        var ops = buildOps(draft, config);
        var api = currentApi();
        var targets = secretTargets();
        var secretWrites = [];
        var missingRefs = [];
        Object.keys(secretDrafts).forEach(function (uid) {
          var value = secretDrafts[uid];
          if (value == null || String(value).trim() === "") return;
          var target = targets[uid];
          if (target == null || target.ref === "") {
            missingRefs.push(target && target.name ? target.name : uid);
            return;
          }
          secretWrites.push({ ref: target.ref, value: String(value).trim() });
        });
        if (missingRefs.length > 0) {
          setSaveError(t("errSecretNoRef", { name: missingRefs.join("、") }));
          setSaveNotice(null);
          return;
        }
        if (secretWrites.length > 0 && api == null) {
          setSaveError(t("errCredentialsUnavailable"));
          setSaveNotice(null);
          return;
        }
        if (ops.length === 0 && secretWrites.length === 0) {
          setSaveNotice(t("noChanges"));
          setSaveError(null);
          return;
        }
        if (snapshot == null || snapshot.status !== "ready") {
          setSaveError(t("statusUnavailable"));
          return;
        }
        var stage = "secrets";
        setSaveError(null);
        setSaveNotice(null);
        setSaving(true);
        var revision = snapshot.revision;
        Promise.resolve().then(function () {
          if (secretWrites.length === 0) return null;
          return Promise.all(secretWrites.map(function (write) {
            return api.set(write.ref, write.value);
          }));
        }).then(function () {
          stage = "config";
          if (ops.length === 0) return true;
          return Promise.resolve(scope.mutate(ops, revision)).then(function (ok) {
            if (ok !== true) {
              var conflict = new Error(t("saveConflict"));
              conflict.conflict = true;
              throw conflict;
            }
            return true;
          });
        }).then(function () {
          if (!mountedRef.current) return;
          var nextConfig = applyOps(config, ops);
          setSaving(false);
          setSecretDrafts({});
          setSaveError(null);
          setSaveNotice(t("saved"));
          setDraft(editableCopy(nextConfig));
          describeCredentials(collectRefs(nextConfig), false);
        }).catch(function (error) {
          if (!mountedRef.current) return;
          setSaving(false);
          if (error && error.conflict) setSaveError(error.message);
          else if (stage === "secrets") setSaveError(t("secretSetFailed") + "：" + String(error && error.message || error));
          else setSaveError(t("saveFailed") + "：" + String(error && error.message || error));
        });
      }

      function discard() {
        setDraft(editableCopy(config));
        setSecretDrafts({});
        setSaveError(null);
        setSaveNotice(null);
        setConfirmDeleteUid(null);
        describeCredentials(collectRefs(config), false);
      }

      function doExport() {
        if (exportInfo.busy) return;
        setExportInfo({ busy: true, error: null, notice: null });
        var password = exportPassword;
        var headers = { accept: "application/json" };
        if (password !== "") headers[BACKUP_PASSWORD_HEADER] = password;
        fetch(API_BASE + "/backup", { method: "GET", headers: headers }).then(function (response) {
          return response.text().then(function (text) {
            if (!response.ok) {
              var data = null;
              try { data = JSON.parse(text); } catch (e) { data = null; }
              throw new Error(errorTextFor({ ok: false, status: response.status, data: data }, t));
            }
            try { JSON.parse(text); } catch (e) { throw new Error(t("backupInvalidJson")); }
            var name = filenameFromDisposition(response.headers && typeof response.headers.get === "function" ? response.headers.get("content-disposition") : null);
            if (!name) {
              var suffix = password !== "" ? "-encrypted" : "";
              name = "dsh-web-search-pool-backup-" + timestampForFilename() + suffix + ".json";
            }
            if (!downloadText(name, text)) throw new Error(t("backupDownloadUnsupported"));
            setExportInfo({ busy: false, error: null, notice: t("backupExportDone") });
            setExportPassword("");
          });
        }).catch(function (error) {
          if (!mountedRef.current) return;
          setExportInfo({ busy: false, error: t("backupExportErrorPrefix") + String(error && error.message || error), notice: null });
        });
      }

      function onImportTextChange(value) {
        setImportText(value);
        setRestore(function (prev) {
          return Object.assign({}, prev, { preview: null, fingerprint: null, error: null, notice: null });
        });
      }

      function onImportPasswordChange(value) {
        setImportPassword(value);
        setRestore(function (prev) {
          return Object.assign({}, prev, { preview: null, fingerprint: null, error: null, notice: null });
        });
      }

      function onPickFile(event) {
        var input = event && event.target ? event.target : null;
        var file = input && input.files && input.files[0] ? input.files[0] : null;
        if (file == null) return;
        if (file.size > 5 * 1024 * 1024) {
          setRestore(function (prev) { return Object.assign({}, prev, { error: t("backupPayloadTooLarge"), preview: null, fingerprint: null }); });
          return;
        }
        var resetInput = function () { try { if (input) input.value = ""; } catch (e) { /* ignore */ } };
        if (typeof file.text === "function") {
          file.text().then(function (text) {
            onImportTextChange(text);
            resetInput();
          }).catch(function () {
            setRestore(function (prev) { return Object.assign({}, prev, { error: t("backupFileReadFailed"), preview: null, fingerprint: null }); });
            resetInput();
          });
        } else if (typeof FileReader !== "undefined") {
          var reader = new FileReader();
          reader.onload = function () {
            onImportTextChange(typeof reader.result === "string" ? reader.result : "");
            resetInput();
          };
          reader.onerror = function () {
            setRestore(function (prev) { return Object.assign({}, prev, { error: t("backupFileReadFailed"), preview: null, fingerprint: null }); });
            resetInput();
          };
          reader.readAsText(file);
        } else {
          setRestore(function (prev) { return Object.assign({}, prev, { error: t("backupFileReadFailed"), preview: null, fingerprint: null }); });
        }
      }

      function previewRestore() {
        if (restore.busy) return;
        if (importText == null || String(importText).trim() === "") {
          setRestore(function (prev) { return Object.assign({}, prev, { error: t("backupPayloadEmpty"), preview: null, fingerprint: null }); });
          return;
        }
        var payload;
        try { payload = JSON.parse(importText); } catch (e) {
          setRestore(function (prev) { return Object.assign({}, prev, { error: t("backupPayloadInvalid"), preview: null, fingerprint: null }); });
          return;
        }
        var fingerprint = restoreFingerprint(importText, importPassword);
        var body = { payload: payload, apply: false };
        if (importPassword !== "") body[PASSWORD_FIELD] = importPassword;
        setRestore(function (prev) { return Object.assign({}, prev, { busy: true, error: null, notice: null }); });
        apiRequest("POST", "/backup/restore", body).then(function (res) {
          if (!mountedRef.current) return;
          if (!res.ok) {
            setRestore(function (prev) {
              return Object.assign({}, prev, { busy: false, error: t("backupRestorePreviewFailed") + errorTextFor(res, t), preview: null, fingerprint: null });
            });
            return;
          }
          setRestore({ busy: false, error: null, notice: null, preview: res.data || {}, fingerprint: fingerprint });
        });
      }

      function applyRestore() {
        if (restore.busy) return;
        var preview = restore.preview;
        if (!preview || preview.changed !== true || preview.applied === true) return;
        var fingerprint = restoreFingerprint(importText, importPassword);
        if (fingerprint !== restore.fingerprint) {
          setRestore(function (prev) { return Object.assign({}, prev, { error: t("backupPreviewStale") }); });
          return;
        }
        var payload;
        try { payload = JSON.parse(importText); } catch (e) {
          setRestore(function (prev) { return Object.assign({}, prev, { error: t("backupPayloadInvalid") }); });
          return;
        }
        var body = { payload: payload, apply: true };
        if (importPassword !== "") body[PASSWORD_FIELD] = importPassword;
        setRestore(function (prev) { return Object.assign({}, prev, { busy: true, error: null, notice: null }); });
        apiRequest("POST", "/backup/restore", body).then(function (res) {
          if (!mountedRef.current) return;
          if (!res.ok) {
            setRestore(function (prev) {
              return Object.assign({}, prev, { busy: false, error: t("backupErrorPrefix") + errorTextFor(res, t) });
            });
            return;
          }
          setRestore({ busy: false, error: null, notice: t("backupApplied"), preview: res.data || {}, fingerprint: fingerprint });
          pendingReloadRef.current = true;
          setSecretDrafts({});
          setSaveError(null);
          setSaveNotice(null);
          setConfirmDeleteUid(null);
          setImportText("");
          setImportPassword("");
          var snap = scope && typeof scope.getSnapshot === "function" ? scope.getSnapshot() : null;
          var value = snap && snap.status === "ready" && snap.value ? snap.value : null;
          setDraft(value ? editableCopy(value) : null);
          loadUsage();
        });
      }

      /* ---------------- 通用状态与小组件 ---------------- */

      function configuredStats(cfg) {
        var providers = cfg && cfg.providers && typeof cfg.providers === "object" ? cfg.providers : {};
        var providerCount = 0;
        var enabledKeys = 0;
        PROVIDER_ORDER.forEach(function (id) {
          var src = providers[id] && typeof providers[id] === "object" ? providers[id] : {};
          var keys = Array.isArray(src.keys) ? src.keys : [];
          var on = 0;
          keys.forEach(function (k) { if (!k || k.enabled !== false) on += 1; });
          enabledKeys += on;
          var base = id === "searxng" ? String(src.baseURL == null ? "" : src.baseURL).trim() : "";
          if (on > 0 || (id === "searxng" && base !== "" && isValidBaseURL(base))) providerCount += 1;
        });
        var custom = Array.isArray(providers.custom) ? providers.custom : [];
        var customOn = 0;
        custom.forEach(function (c) {
          if (c && c.enabled !== false && String(c.id == null ? "" : c.id).trim() !== "") customOn += 1;
        });
        enabledKeys += customOn;
        if (customOn > 0) providerCount += 1;
        return { providerCount: providerCount, enabledKeys: enabledKeys };
      }

      function overallStatus() {
        if (config && config.enabled === false) return { tone: "muted", label: t("overallDisabled") };
        var stats = configuredStats(config);
        if (stats.providerCount === 0 && stats.enabledKeys === 0) return { tone: "warn", label: t("overallNoKeys") };
        if (usage.status === "loading" || usage.status === "idle") return { tone: "info", label: t("overallChecking") };
        if (usage.status === "error") return { tone: "warn", label: t("overallUnknown") };
        var items = usage.data && Array.isArray(usage.data.providers) ? usage.data.providers : [];
        var degraded = items.some(function (item) { return item && (item.status === "error" || item.status === "partial"); });
        if (degraded) return { tone: "warn", label: t("overallDegraded") };
        return { tone: "ok", label: t("overallEnabled") };
      }

      function renderFeedback() {
        if (saveError == null && saveNotice == null) return null;
        return h("div", { className: "sp-feedback" },
          saveError != null ? h("div", { className: "sp-notice sp-noticeError", role: "alert", key: "err" }, h("span", null, saveError)) : null,
          saveNotice != null && !isDirty() ? h("div", { className: "sp-notice sp-noticeOk", role: "status", key: "ok" }, h("span", null, saveNotice)) : null);
      }

      function renderSaveBar(showCleanHint) {
        var dirty = isDirty();
        if (!dirty && showCleanHint !== true && saveError == null && saveNotice == null) return null;
        return h("div", { className: "sp-footer", key: "savebar" },
          h("span", { className: "sp-footerMsg" + (dirty ? " sp-footerMsgDirty" : "") },
            dirty ? t("unsavedHint") : (writable ? t("savedHint") : t("readOnlyHint"))),
          dirty ? h("button", { type: "button", className: "sp-btn", disabled: saving, onClick: discard }, t("discard")) : null,
          dirty ? h("button", { type: "button", className: "sp-btn sp-btnPrimary", disabled: saving || !writable, onClick: save }, saving ? t("saving") : t("save")) : null);
      }

      function localRequestsText(local) {
        if (!local || typeof local !== "object") return null;
        return t("localRequests", {
          total: numberText(local.total, "0"),
          ok: numberText(local.ok, "0"),
          failed: numberText(local.failed, "0")
        });
      }


      function customUsageItems() {
        var items = usage.data && Array.isArray(usage.data.providers) ? usage.data.providers : [];
        return items.filter(function (item) {
          return item && typeof item.provider === "string" && PROVIDER_ORDER.indexOf(item.provider) === -1 && item.provider !== "custom";
        });
      }

      function quotaRow(providerId, label) {
        var item = findUsageItem(usage && usage.data, providerId);
        if (providerId === "custom" && item == null) {
          var customItems = customUsageItems();
          if (customItems.length > 0) {
            var localTotal = { total: 0, ok: 0, failed: 0 };
            var anyQueryable = false;
            var anyError = false;
            customItems.forEach(function (entry) {
              if (!entry) return;
              if (entry.queryable === true) anyQueryable = true;
              if (entry.status === "error" || entry.status === "partial") anyError = true;
              if (entry.localRequests && typeof entry.localRequests === "object") {
                localTotal.total += Number(entry.localRequests.total) || 0;
                localTotal.ok += Number(entry.localRequests.ok) || 0;
                localTotal.failed += Number(entry.localRequests.failed) || 0;
              }
            });
            item = { provider: "custom", queryable: anyQueryable, status: anyError ? "partial" : (anyQueryable ? "ok" : "unsupported"), localRequests: localTotal };
          }
        }
        var configured = false;
        if (providerId === "custom") {
          configured = Array.isArray(config.providers && config.providers.custom) && config.providers.custom.some(function (c) { return c && c.enabled !== false; });
        } else {
          var src = config.providers && config.providers[providerId] ? config.providers[providerId] : {};
          var keys = Array.isArray(src.keys) ? src.keys : [];
          configured = keys.some(function (k) { return k && k.enabled !== false; }) || (providerId === "searxng" && String(src.baseURL == null ? "" : src.baseURL).trim() !== "");
        }
        var badgeTone = "muted";
        var badgeLabel = t("usageStatusUnknown");
        var text = t("quotaUnknown");
        var pct = null;
        if (!configured) {
          badgeLabel = t("statusUnconfigured");
          text = t("quotaNotConfigured");
        } else if (item == null) {
          badgeLabel = t("quotaUnknown");
        } else if (item.queryable === true && typeof item.used === "number" && typeof item.limit === "number") {
          badgeTone = usageStatusTone(item.status);
          badgeLabel = t(usageStatusKey(item.status));
          pct = progressInfo(item.used, item.limit);
          text = t("quotaUsedOf", { used: numberText(item.used, "—"), limit: numberText(item.limit, "—") });
          if (typeof item.remaining === "number") text += " · " + t("quotaRemaining", { remaining: numberText(item.remaining, "—") });
        } else {
          badgeTone = usageStatusTone(item.status);
          badgeLabel = t(usageStatusKey(item.status));
          if (item.localRequests && typeof item.localRequests.total === "number") text = t("localRequests", {
            total: numberText(item.localRequests.total, "0"), ok: numberText(item.localRequests.ok, "0"), failed: numberText(item.localRequests.failed, "0")
          });
          else if (item.status === "unsupported" || item.queryable === false) text = t("quotaUnsupported");
        }
        var barClass = "sp-progressBar" + (pct && pct.raw >= 100 ? " sp-progressBarError" : (pct && pct.raw >= 80 ? " sp-progressBarWarn" : ""));
        return h("div", { className: "sp-quotaRow", key: providerId },
          h("div", { className: "sp-quotaTop" },
            h("span", { className: "sp-quotaName" }, label),
            h("span", { className: "sp-quotaText" }, text),
            h(Badge, { tone: badgeTone }, badgeLabel)),
          pct ? h("div", { className: "sp-progress" }, h("div", { className: barClass, style: { width: pct.width } })) : null);
      }

      function renderPriorityControl() {
        var order = orderedPriorityList(draft.providerPriority);
        return h("div", { className: "sp-field" },
          h("div", { className: "sp-fieldHead" },
            h("span", { className: "sp-label" }, t("priorityLabel")),
            h("button", { type: "button", className: "sp-btn sp-btnGhost sp-btnSm", disabled: saving, onClick: function () { patchDraft({ providerPriority: ["tavily", "exa"] }); } }, t("priorityReset"))),
          h("div", { className: "sp-panel", style: { padding: "4px 12px", marginTop: "4px" } },
            h("div", { className: "sp-priorityList" }, order.map(function (id, idx) {
              return h("div", { className: "sp-priorityRow", key: id },
                h("span", { className: "sp-priorityIndex" }, String(idx + 1)),
                h("span", { className: "sp-priorityName" }, providerLabel(id, t)),
                idx < 2 ? h(Badge, { tone: "outline" }, t("priorityPrimaryTag")) : null,
                h("div", { className: "sp-priorityActions" },
                  h("button", {
                    type: "button",
                    className: "sp-btn sp-btnIcon sp-btnSm",
                    disabled: saving || idx === 0,
                    "aria-label": t("priorityUp", { name: providerLabel(id, t) }),
                    title: t("priorityMoveUp"),
                    onClick: function () { patchDraft({ providerPriority: moveInList(order, idx, -1) }); }
                  }, ArrowIcon("up")),
                  h("button", {
                    type: "button",
                    className: "sp-btn sp-btnIcon sp-btnSm",
                    disabled: saving || idx === order.length - 1,
                    "aria-label": t("priorityDown", { name: providerLabel(id, t) }),
                    title: t("priorityMoveDown"),
                    onClick: function () { patchDraft({ providerPriority: moveInList(order, idx, 1) }); }
                  }, ArrowIcon("down"))));
            }))),
          h("p", { className: "sp-hint" }, t("priorityHintNew")));
      }

      /* ---------------- 概览 ---------------- */

      function renderOverview() {
        var overall = overallStatus();
        var stats = configuredStats(config);
        var customItems = customUsageItems();
        var masterOff = draft.enabled === false;
        var overviewChildren = [
          h("div", { className: "sp-statusBar", key: "statusBar" },
            h("div", { className: "sp-statusLeft" },
              h(Badge, { tone: overall.tone }, overall.label),
              h("span", { className: "sp-statusSummary" }, t("overviewSummaryLine", {
                providers: String(stats.providerCount),
                keys: String(stats.enabledKeys),
                local: numberText(usage.data && usage.data.totals && usage.data.totals.localRequests ? usage.data.totals.localRequests.total : 0, "0")
              })))),
          groupCard(t("overviewSwitchesTitle"), t("instantHint"), [
            switchRow(t("masterSwitch"), draft.enabled, function (v) { toggleInstant("enabled", v); }, t("masterSwitchHint"), instantField != null || saving || !writable, "master"),
            switchRow(t("searchSwitch"), draft.searchEnabled, function (v) { toggleInstant("searchEnabled", v); }, masterOff ? t("subSwitchMasterOffHint") : t("searchSwitchHint"), instantField != null || saving || !writable, "search"),
            switchRow(t("fetchSwitch"), draft.fetchEnabled, function (v) { toggleInstant("fetchEnabled", v); }, masterOff ? t("subSwitchMasterOffHint") : t("fetchSwitchHint"), instantField != null || saving || !writable, "fetch")
          ], null, "switches"),
          groupCard(t("fallbackTitle"), t("fallbackDesc"), [
            switchRow(t("searchFallback"), draft.fallbackToOfficial, function (v) { patchDraft({ fallbackToOfficial: v }); }, t("searchFallbackHint"), false, "sfb"),
            switchRow(t("fetchFallback"), draft.fetchFallbackToOfficial, function (v) { patchDraft({ fetchFallbackToOfficial: v }); }, t("fetchFallbackHint"), false, "ffb"),
            settingRow(t("strategyLabel"), selectControl([
              { value: "weighted-round-robin", label: t("strategyWeighted") },
              { value: "least-used", label: t("strategyLeastUsed") }
            ], draft.strategy, function (v) { patchDraft({ strategy: v }); }, t("strategyLabel"), "sp-selectRow"), t("strategyHint"), "strategy"),
            renderPriorityControl(),
            h("details", { className: "sp-details", key: "scheduler", open: schedOpen, onToggle: function (e) { setSchedOpen(!!(e && e.currentTarget && e.currentTarget.open)); } },
              h("summary", { className: "sp-detailsSummary" },
                h("span", null, t("schedulerDetails")),
                h(Chevron, { className: "sp-chevron" + (schedOpen ? " sp-chevronOpen" : "") })),
              h("div", { className: "sp-detailsBody" },
                h("p", { className: "sp-hint", style: { paddingBottom: "4px" } }, t("schedulerHint")),
                h("div", { className: "sp-grid" },
                  field(t("allowedFails"), textInput(draft.allowedFails, "3", function (v) { patchDraft({ allowedFails: v }); }, t("allowedFails"), { inputMode: "numeric" }), null),
                  field(t("cooldownMs"), textInput(draft.cooldownMs, "30000", function (v) { patchDraft({ cooldownMs: v }); }, t("cooldownMs"), { inputMode: "numeric" }), null),
                  field(t("retryAfterFallbackMs"), textInput(draft.retryAfterFallbackMs, "1000", function (v) { patchDraft({ retryAfterFallbackMs: v }); }, t("retryAfterFallbackMs"), { inputMode: "numeric" }), null),
                  field(t("requestTimeoutMs"), textInput(draft.requestTimeoutMs, "20000", function (v) { patchDraft({ requestTimeoutMs: v }); }, t("requestTimeoutMs"), { inputMode: "numeric" }), null),
                  field(t("usageCacheMs"), textInput(draft.usageCacheMs, "75000", function (v) { patchDraft({ usageCacheMs: v }); }, t("usageCacheMs"), { inputMode: "numeric" }), t("usageCacheMsHint")),
                  field(t("quotaReserveCredits"), textInput(draft.quotaReserveCredits, "2", function (v) { patchDraft({ quotaReserveCredits: v }); }, t("quotaReserveCredits"), { inputMode: "numeric" }), null),
                  field(t("quotaExhaustedHours"), textInput(draft.quotaExhaustedHours, "720", function (v) { patchDraft({ quotaExhaustedHours: v }); }, t("quotaExhaustedHours"), { inputMode: "numeric" }), null)),
                h("p", { className: "sp-hint" }, t("schedulerHint2"))))
          ], null, "fallback"),
          groupCard(t("overviewQuotaTitle"), null, [
            h("div", { className: "sp-quotaList", key: "qlist" },
              PROVIDER_ORDER.map(function (id) { return quotaRow(id, providerLabel(id, t)); }).concat(
                customItems.length > 0 || (config.providers && Array.isArray(config.providers.custom) && config.providers.custom.length > 0)
                  ? [quotaRow("custom", t("providerCustom"))] : []))
          ], h("button", { type: "button", className: "sp-btn sp-btnGhost sp-btnSm", onClick: function () { setTab("usage"); loadUsage(); } }, t("viewUsage")), "quota"),
          renderSaveBar(false)
        ];
        return h("div", { className: "sp-section", key: "overview" }, overviewChildren);
      }

      /* ---------------- 供应商与 Key ---------------- */

      function statusForRef(ref, anonymousTextKey) {
        var trimmed = String(ref == null ? "" : ref).trim();
        if (trimmed === "") {
          return { configured: false, writable: true, label: anonymousTextKey ? t("statusAnonymous") : t("statusNoRef"), tone: "outline", placeholder: anonymousTextKey ? t(anonymousTextKey) : t("keySecretPlaceholder") };
        }
        var view = credentialViews[trimmed];
        var configured = !!(view && view.configured);
        var writableView = !(view && view.writable === false);
        return {
          configured: configured,
          writable: writableView,
          label: configured ? t("statusConfigured") : t("statusUnconfigured"),
          tone: configured ? "ok" : "warn",
          placeholder: configured ? t("keySecretConfigured") : t("keySecretUnconfigured")
        };
      }

      function keyItem(provider, k, i) {
        var ref = String(k.apiKeyEnv == null ? "" : k.apiKeyEnv);
        var anonymous = provider.id === "exa" || provider.id === "searxng";
        var statusInfo = statusForRef(ref, anonymous ? (provider.id === "exa" ? "keySecretAnonymousExa" : "keySecretAnonymous") : null);
        var secretUid = k._uid || (provider.id + ":" + String(i));
        var secretValue = secretDrafts[secretUid] != null ? secretDrafts[secretUid] : "";
        var view = credentialViews[String(ref).trim()];
        var secretDisabled = !!(view && view.writable === false);
        var open = expandedKeys[secretUid] === true;
        var displayName = (k.remark && k.remark.length > 0) ? k.remark : (ref.trim().length > 0 ? ref : (anonymous ? t("statusAnonymous") : t("unnamedKey")));
        var subParts = [];
        if (ref.trim() !== "" && displayName !== ref.trim()) subParts.push(ref);
        subParts.push("RPM " + String(k.rpm || "60"));
        if (!open) subParts.push(statusInfo.configured ? t("statusConfiguredShort") : statusInfo.label);

        return h("div", { className: "sp-keyItem" + (k.enabled === false ? " sp-keyDisabled" : ""), key: secretUid },
          h("div", { style: { display: "flex", alignItems: "center", gap: "8px" } },
            h("button", { type: "button", className: "sp-keySummary", style: { flex: 1, width: "auto" }, "aria-expanded": open ? "true" : "false", onClick: function () { toggleKeyExpanded(secretUid); } },
              h("span", { className: "sp-keyRank" }, String(i + 1)),
              h("span", { className: "sp-keyMain" },
                h("span", { className: "sp-keyName" }, displayName),
                h("span", { className: "sp-keySub" }, subParts.join(" · "))),
              h("span", { className: "sp-keyMeta" },
                h(Badge, { tone: statusInfo.tone }, statusInfo.label),
                h(Chevron, { className: "sp-chevron" + (open ? " sp-chevronOpen" : "") }))),
            switchButton(k.enabled !== false, function (v) { updateKey(provider.id, i, { enabled: v }); }, t("keyEnabled"))),
          open ? h("div", { className: "sp-keyBody" },
            h("div", { className: "sp-panel", style: { padding: "0 14px" } },
              h("div", { className: "sp-grid" },
                field(t("keyRemark"), textInput(k.remark, t("keyRemarkPlaceholder"), function (v) { updateKey(provider.id, i, { remark: v }); }, t("keyRemark")), null),
                field(t("keyRpm"), textInput(k.rpm, "60", function (v) { updateKey(provider.id, i, { rpm: v }); }, t("keyRpm"), { inputMode: "numeric" }), (!anonymous || ref.trim() !== "") ? null : t("keyRpmAnonymousHint"))),
              field(t("keyRef"), textInput(k.apiKeyEnv, anonymous ? t("keyRefPlaceholderExa") : t("keyRefPlaceholder"), function (v) {
                updateKey(provider.id, i, { apiKeyEnv: v });
              }, t("keyRef"), { onBlur: function () { describeCredentials(collectRefs(draft), false); } }), t("keyRefHint")),
              field(t("keySecret"), h("input", {
                type: "password",
                className: "sp-input",
                value: secretValue,
                placeholder: statusInfo.placeholder,
                autoComplete: "new-password",
                disabled: secretDisabled,
                "aria-label": t("keySecret"),
                onChange: function (e) { updateSecretDraft(secretUid, e.target.value); }
              }), t("keySecretHint")),
              renderKeyFooter(secretUid, function () { removeKey(provider.id, i); }))) : null);
      }

      function renderKeyFooter(uid, onRemove) {
        var confirming = confirmDeleteUid === uid;
        return h("div", { className: "sp-field", style: { borderBottom: 0, flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: "8px", paddingBottom: "8px" } },
          confirming ? h("button", { type: "button", className: "sp-btn sp-btnSm", onClick: function () { setConfirmDeleteUid(null); } }, t("cancel")) : null,
          h("button", {
            type: "button",
            className: "sp-btn sp-btnSm" + (confirming ? " sp-btnDanger" : ""),
            onClick: function () {
              if (confirming) onRemove();
              else setConfirmDeleteUid(uid);
            }
          }, confirming ? t("confirmDelete") : t("delete")));
      }

      function renderProviderDetail(id) {
        if (id === "custom") return renderCustomDetail();
        var meta = PROVIDER_META[id];
        var pState = draft.providers[id] || { keys: [], advanced: {} };
        var keys = Array.isArray(pState.keys) ? pState.keys : [];
        var children = [
          h("p", { className: "sp-rowHint", style: { padding: "10px 0 0", margin: 0 }, key: "desc" }, t(meta.desc))
        ];
        if (id === "searxng") {
          children.push(field(t("searxngBaseURL"), textInput(pState.baseURL || "", t("searxngBaseURLPlaceholder"), function (v) {
            patchProvider("searxng", { baseURL: v });
          }, t("searxngBaseURL")), t("searxngBaseURLHint"), "baseURL"));
        }
        children.push(keys.length === 0
          ? h("div", { className: "sp-empty", key: "empty" }, id === "searxng" ? t("searxngEmptyHint") : t("noKeysHint"))
          : h("div", { className: "sp-keyList", key: "keys" }, keys.map(function (k, i) { return keyItem({ id: id }, k, i); })));
        return groupCard(providerLabel(id, t) + " · " + t("keyCount", { n: String(keys.length) }), null, children,
          h("button", { type: "button", className: "sp-btn sp-btnSm", onClick: function () { addKey(id); } }, "+ " + t("addKeyShort", { provider: t(meta.label) })), "provider-" + id);
      }

      function customItem(c, i) {
        var credRef = String(c.credentialRef == null ? "" : c.credentialRef);
        var anonymous = c.type === "searxng";
        var statusInfo = statusForRef(credRef, anonymous ? "keySecretAnonymous" : null);
        var secretUid = c._uid || ("custom:" + String(i));
        var secretValue = secretDrafts[secretUid] != null ? secretDrafts[secretUid] : "";
        var view = credentialViews[credRef.trim()];
        var secretDisabled = !!(view && view.writable === false);
        var open = expandedKeys[secretUid] === true;
        var displayName = (c.label && c.label.length > 0) ? c.label : (c.id && c.id.length > 0 ? c.id : t("customNewUntitled"));
        return h("div", { className: "sp-keyItem" + (c.enabled === false ? " sp-keyDisabled" : ""), key: secretUid },
          h("div", { style: { display: "flex", alignItems: "center", gap: "8px" } },
            h("button", { type: "button", className: "sp-keySummary", style: { flex: 1, width: "auto" }, "aria-expanded": open ? "true" : "false", onClick: function () { toggleKeyExpanded(secretUid); } },
              h("span", { className: "sp-keyRank" }, String(i + 1)),
              h("span", { className: "sp-keyMain" },
                h("span", { className: "sp-keyName" }, displayName),
                h("span", { className: "sp-keySub" }, (CUSTOM_TYPE_LABELS[c.type] || c.type) + (c.baseURL ? " · " + c.baseURL : ""))),
              h("span", { className: "sp-keyMeta" },
                h(Badge, { tone: statusInfo.tone }, statusInfo.label),
                h(Chevron, { className: "sp-chevron" + (open ? " sp-chevronOpen" : "") }))),
            switchButton(c.enabled !== false, function (v) { patchCustom(i, { enabled: v }); }, t("customEnabled"))),
          open ? h("div", { className: "sp-keyBody" },
            h("div", { className: "sp-panel", style: { padding: "0 14px" } },
              h("div", { className: "sp-grid" },
                field(t("customLabel"), textInput(c.label, t("customLabelPlaceholder"), function (v) { patchCustom(i, { label: v }); }, t("customLabel")), null),
                field(t("customId"), textInput(c.id, t("customIdPlaceholder"), function (v) { patchCustom(i, { id: v }); }, t("customId")), t("customIdHint")),
                field(t("customType"), selectControl(CUSTOM_TYPES.map(function (type) {
                  return { value: type, label: CUSTOM_TYPE_LABELS[type] || type };
                }), c.type, function (v) { patchCustom(i, { type: v }); }, t("customType")), null),
                field(t("customRpm"), textInput(c.rpm, "60", function (v) { patchCustom(i, { rpm: v }); }, t("customRpm"), { inputMode: "numeric" }), null)),
              field(t("customBaseURL"), textInput(c.baseURL, t("customBaseURLPlaceholder"), function (v) { patchCustom(i, { baseURL: v }); }, t("customBaseURL")), t("customBaseURLHint")),
              h("div", { className: "sp-grid" },
                field(t("customCredentialRef"), textInput(c.credentialRef, t("keyRefPlaceholder"), function (v) { patchCustom(i, { credentialRef: v }); }, t("customCredentialRef"), {
                  onBlur: function () { describeCredentials(collectRefs(draft), false); }
                }), t("keyRefHint")),
                field(t("keySecret"), h("input", {
                  type: "password",
                  className: "sp-input",
                  value: secretValue,
                  placeholder: statusInfo.placeholder,
                  autoComplete: "new-password",
                  disabled: secretDisabled,
                  "aria-label": t("keySecret"),
                  onChange: function (e) { updateSecretDraft(secretUid, e.target.value); }
                }), t("keySecretHint"))),
              field(t("customHeaders"), h("textarea", {
                className: "sp-textarea sp-textareaSmall",
                rows: 3,
                value: c.headersText || "",
                placeholder: t("customHeadersPlaceholder"),
                "aria-label": t("customHeaders"),
                onChange: function (e) { patchCustom(i, { headersText: e.target.value }); }
              }), t("customHeadersHint")),
              renderKeyFooter(secretUid, function () { removeCustom(i); }))) : null);
      }

      function renderCustomDetail() {
        var custom = Array.isArray(draft.providers.custom) ? draft.providers.custom : [];
        return groupCard(t("customTitle") + " · " + t("keyCount", { n: String(custom.length) }), t("customDesc"), [
          custom.length === 0 ? h("div", { className: "sp-empty", key: "empty" }, t("customEmpty")) : null,
          custom.length > 0 ? h("div", { className: "sp-keyList", key: "list" }, custom.map(function (c, i) { return customItem(c, i); })) : null,
          h("div", { className: "sp-field", style: { borderBottom: 0, flexDirection: "row", justifyContent: "flex-start" }, key: "add" },
            h("button", { type: "button", className: "sp-btn", onClick: addCustom }, "+ " + t("customAdd")))
        ], null, "custom");
      }

      function renderProviderPicker(value, onPick, includeCustom) {
        var items = includeCustom ? PROVIDER_PICKER_ITEMS : PROVIDER_ORDER;
        return h("div", { className: "sp-providerBar", role: "group", "aria-label": t("providersTitle") }, items.map(function (id) {
          var count = 0;
          if (id === "custom") {
            var list = (draft.providers && Array.isArray(draft.providers.custom)) ? draft.providers.custom : [];
            count = list.filter(function (c) { return c && c.enabled !== false; }).length;
          } else {
            var p = (draft.providers && draft.providers[id]) || {};
            count = Array.isArray(p.keys) ? p.keys.filter(function (k) { return k && k.enabled !== false; }).length : 0;
          }
          return h("button", {
            key: id,
            type: "button",
            className: "sp-providerChip",
            "aria-pressed": value === id ? "true" : "false",
            onClick: function () { onPick(id); }
          },
            h("span", null, providerLabel(id, t)),
            count > 0 ? h("span", { className: "sp-chipCount" }, String(count)) : null);
        }));
      }

      function renderProviders() {
        var active = PROVIDER_PICKER_ITEMS.indexOf(providerPick) !== -1 ? providerPick : "tavily";
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 16 } },
          renderProviderPicker(active, setProviderPick, true),
          renderProviderDetail(active),
          h("p", { className: "sp-hint" }, t("providersKeyHint")),
          renderSaveBar(false));
      }

      /* ---------------- 高级功能 ---------------- */

      function triStateControl(value, textKey, inputType, placeholder, ariaLabel, onChange) {
        var currentMode = value && value.mode ? value.mode : "auto";
        return h("div", { className: "sp-tri" },
          selectControl([
            { value: "auto", label: t("modeAuto") },
            { value: "off", label: t("modeOff") },
            { value: "specified", label: t("modeSpecified") }
          ], currentMode, function (mode) {
            var next = Object.assign({}, value || {});
            next.mode = mode;
            if (textKey) next[textKey] = next[textKey] == null ? "" : next[textKey];
            onChange(next);
          }, ariaLabel, "sp-triMode"),
          currentMode === "specified" ? h("input", {
            className: "sp-input sp-triInput",
            type: inputType || "text",
            value: value && value[textKey] != null ? value[textKey] : "",
            placeholder: placeholder || "",
            "aria-label": ariaLabel,
            onChange: function (e) {
              var next = Object.assign({}, value || {});
              next.mode = "specified";
              next[textKey] = e.target.value;
              onChange(next);
            }
          }) : null);
      }

      function renderAdvancedField(providerId, def, value) {
        var label = t(def.label);
        var hint = def.hint ? t(def.hint) : null;
        if (def.kind === "switch") {
          return settingRow(label, switchButton(value === true, function (v) { setAdvanced(providerId, def.key, v); }, label), hint, def.key);
        }
        if (def.kind === "select") {
          var options = def.options.map(function (opt) {
            return { value: opt, label: opt === "" ? t("providerParamsDefault") : t((def.optionLabels && def.optionLabels[opt]) || opt) };
          });
          return settingRow(label, selectControl(options, value, function (v) { setAdvanced(providerId, def.key, v); }, label, "sp-selectRow"), hint, def.key);
        }
        if (def.kind === "text" || def.kind === "domainsList") {
          return field(label, textInput(value, def.kind === "text" ? t("placeholderOptional") : t("listPlaceholder"), function (v) { setAdvanced(providerId, def.key, v); }, label), hint, def.key);
        }
        if (def.kind === "triDomains") {
          return field(label, triStateControl(value, "text", "text", t("listPlaceholder"), label, function (v) { setAdvanced(providerId, def.key, v); }), hint, def.key);
        }
        if (def.kind === "dateTri") {
          return field(label, triStateControl(value, "date", "date", "", label, function (v) { setAdvanced(providerId, def.key, v); }), hint, def.key);
        }
        return null;
      }

      function renderAdvanced() {
        var ids = PROVIDER_ORDER.filter(function (id) { return (ADVANCED_FIELDS[id] || []).length > 0; });
        var active = ids.indexOf(advProvider) === -1 ? ids[0] : advProvider;
        var pState = draft.providers[active] || { advanced: {} };
        var defs = ADVANCED_FIELDS[active] || [];
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 16 } },
          renderProviderPicker(active, setAdvProvider, false),
          h("p", { className: "sp-hint" }, t("advancedDesc")),
          groupCard(providerLabel(active, t), t(metaDescKey(active)), defs.map(function (def) {
            return renderAdvancedField(active, def, pState.advanced ? pState.advanced[def.key] : undefined);
          }), null, "adv-" + active),
          h("p", { className: "sp-hint" }, t("advancedSaveHint")),
          renderSaveBar(false));
      }

      function metaDescKey(id) {
        var meta = PROVIDER_META[id];
        return meta ? meta.desc : "providerTavilyDesc";
      }

      /* ---------------- 用量 ---------------- */

      function renderUsageItem(item, index) {
        var pct = progressInfo(item.used, item.limit);
        var tone = usageStatusTone(item.status);
        var unsupported = item.queryable === false || item.status === "unsupported";
        var label = item.label || providerLabel(item.provider, t);
        var lineParts = [];
        if (item.plan) lineParts.push(t("usagePlan", { plan: String(item.plan) }));
        if (item.period) lineParts.push(t("usagePeriod", { period: periodLabel(item.period, t) }));
        if (item.resetAt) lineParts.push(t("usageResetsAt", { time: formatTime(item.resetAt, t("usageNotAvailable")) }));
        var sourceKey = item.source === "api" ? "usageSourceApi" : (item.source === "local" ? "usageSourceLocal" : "usageSourceNone");
        var updated = item.updatedAt ? formatTime(item.updatedAt, t("usageNotAvailable")) : "";
        var barClass = "sp-progressBar" + (pct && pct.raw >= 100 ? " sp-progressBarError" : (pct && pct.raw >= 80 ? " sp-progressBarWarn" : ""));
        return h("div", { className: "sp-usageCard", key: String(item.provider || index) },
          h("div", { className: "sp-usageHead" },
            h("div", { style: { minWidth: 0, flex: 1 } },
              h("div", { style: { fontSize: "13px", fontWeight: 500, lineHeight: "20px" } }, label),
              lineParts.length > 0 ? h("p", { className: "sp-hint" }, lineParts.join(" · ")) : null),
            h(Badge, { tone: tone }, t(usageStatusKey(item.status)))),
          item.queryable === true || pct ? h("div", { className: "sp-statGrid" },
            statItem(t("usageUsed"), numberText(item.used, t("usageNotAvailable")), false, "used"),
            statItem(t("usageLimit"), numberText(item.limit, t("usageNotAvailable")), false, "limit"),
            statItem(t("usageRemaining"), numberText(item.remaining, t("usageNotAvailable")), false, "remaining"),
            statItem(t("usageProgress"), pct ? (String(Math.round(pct.value)) + "%") : t("usageNotAvailable"), false, "progress")) : null,
          pct ? h("div", { className: "sp-progress" }, h("div", { className: barClass, style: { width: pct.width } })) : null,
          h("p", { className: "sp-hint", style: { marginTop: "6px" } },
            (unsupported ? t("usageUnsupportedHint") + " " : (item.message ? String(item.message) + " " : "")) +
            (item.localRequests ? localRequestsText(item.localRequests) + " · " : "") +
            t("usageSource", { source: t(sourceKey) }) + (updated !== "" ? " · " + t("usageUpdatedAt", { time: updated }) : "")));
      }

      function renderUsage() {
        var data = usage.data || {};
        var items = Array.isArray(data.providers) ? data.providers : [];
        var totals = data.totals || null;
        var local = totals && totals.localRequests ? totals.localRequests : null;
        var headChildren = [];
        headChildren.push(groupCard(t("usageTitle"), t("usageDesc"), [
          h("div", { className: "sp-rowLine", key: "bar" },
            h("div", { className: "sp-rowText" },
              h("span", { className: "sp-rowTitle" }, data.updatedAt ? t("usageUpdatedAt", { time: formatTime(data.updatedAt, t("usageNotAvailable")) }) : t("usageNotAvailable")),
              h("span", { className: "sp-rowHint" }, t("usageLoadHint"))),
            h("div", { className: "sp-rowControl" },
              h("button", { type: "button", className: "sp-btn", disabled: usageBusy || usage.status === "loading", onClick: refreshUsage }, usageBusy ? t("usageRefreshing") : t("usageRefreshAll")))),
          usage.status === "loading" && !usage.data ? h("p", { className: "sp-hint", role: "status", style: { padding: "8px 0" }, key: "loading" }, t("usageLoading")) : null,
          usage.error != null ? h("div", { className: "sp-field" },
            h("div", { className: "sp-notice sp-noticeError", role: "alert" }, h("span", null, usage.httpStatus === 404 ? t("usageUnavailable") : String(usage.error))),
            h("div", { style: { marginTop: "8px" } }, h("button", { type: "button", className: "sp-btn sp-btnSm", onClick: loadUsage }, t("retry")))) : null,
          totals ? h("div", { className: "sp-statGrid" },
            statItem(t("usageUsed"), numberText(totals.used, t("usageNotAvailable")), true, "used"),
            statItem(t("usageLimit"), numberText(totals.limit, t("usageNotAvailable")), true, "limit"),
            statItem(t("usageRemaining"), numberText(totals.remaining, t("usageNotAvailable")), true, "remaining"),
            statItem(t("totalRequests"), local ? numberText(local.total, "0") : t("usageNotAvailable"), true, "local")) : null,
          totals && totals.partial === true ? h("p", { className: "sp-hint", style: { marginTop: "8px" }, key: "partialHint" }, t("usagePartialHint")) : null
        ], null, "usage-top"));
        if (usage.data) {
          headChildren.push(items.length === 0
            ? h("div", { className: "sp-notice", key: "empty" }, h("span", null, t("usageEmpty")))
            : groupCard(t("usageByProvider"), null, items.map(function (item, i) { return renderUsageItem(item || {}, i); }), null, "usage-list"));
        }
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 20 } }, headChildren);
      }

      /* ---------------- 备份与恢复 ---------------- */

      function diffEntryText(entry) {
        var path = String(entry && entry.path != null ? entry.path : "?");
        var secret = !!(entry && entry.secret === true) || path.indexOf("credentials.") === 0;
        if (secret) return path + " — " + t("backupSecretHidden");
        function redactPreview(value) {
          if (Array.isArray(value)) return value.map(redactPreview);
          if (value != null && typeof value === "object") {
            var out = {};
            Object.keys(value).forEach(function (key) {
              if (key.toLowerCase() === "headers" && value[key] != null && typeof value[key] === "object") out[key] = "[hidden]";
              else out[key] = redactPreview(value[key]);
            });
            return out;
          }
          return value;
        }
        function previewValue(value) {
          var text;
          var safe = redactPreview(value);
          if (typeof safe === "string") text = safe;
          else {
            try { text = JSON.stringify(safe); } catch (e) { text = String(safe); }
          }
          if (text == null) text = "—";
          return text.length > 200 ? text.slice(0, 200) + "…" : text;
        }
        if (entry && entry.before !== undefined) {
          return path + ": " + previewValue(entry.before) + t("backupDiffModifyArrow") + (entry.after !== undefined ? previewValue(entry.after) : "—");
        }
        if (entry && entry.after !== undefined) return path + t("backupDiffModifyArrow") + previewValue(entry.after);
        if (entry && entry.value !== undefined) return path + " = " + previewValue(entry.value);
        return path;
      }

      function renderDiffGroup(titleKey, entries, tone) {
        var list = Array.isArray(entries) ? entries : [];
        if (list.length === 0) return null;
        return h("div", { key: titleKey, className: "sp-field" },
          h("div", { className: "sp-row" },
            h("span", { className: "sp-label", style: { flex: "none" } }, t(titleKey)),
            h(Badge, { tone: tone }, String(list.length))),
          h("ul", { className: "sp-diffList" }, list.map(function (entry, i) {
            return h("li", { key: i }, diffEntryText(entry));
          })));
      }

      function renderRestorePreview() {
        var preview = restore.preview;
        if (!preview) return null;
        var diff = preview.diff && typeof preview.diff === "object" ? preview.diff : {};
        var added = Array.isArray(diff.added) ? diff.added : [];
        var modified = Array.isArray(diff.modified) ? diff.modified : [];
        var removed = Array.isArray(diff.removed) ? diff.removed : [];
        var warnings = Array.isArray(preview.warnings) ? preview.warnings : [];
        var count = added.length + modified.length + removed.length;
        var meta = typeof preview.pluginVersion === "string" || typeof preview.formatVersion === "number"
          ? t("backupFormat", { v: String(preview.formatVersion != null ? preview.formatVersion : "—"), pv: String(preview.pluginVersion || "—") }) : "";
        var children = [
          h("div", { className: "sp-field", key: "head" },
            h("div", { className: "sp-fieldHead" },
              h("span", { className: "sp-label" }, t("backupPreviewTitle")),
              h("span", { className: "sp-row", style: { flex: "none" } },
                h(Badge, { tone: "muted" }, preview.encrypted === true ? t("backupEncrypted") : t("backupPlain")),
                h(Badge, { tone: count === 0 ? "muted" : "warn" }, t("backupDiffCount", { n: String(count) })))),
            h("p", { className: "sp-hint" }, preview.applied === true ? t("backupApplied") : t("backupPreviewDesc")),
            meta !== "" ? h("p", { className: "sp-hint" }, meta) : null)
        ];
        if (preview.changed === false || count === 0) {
          children.push(h("div", { className: "sp-field", key: "nochange" }, h("div", { className: "sp-notice sp-noticeOk" }, h("span", null, t("backupNoChanges")))));
        }
        children.push(renderDiffGroup("backupDiffAdded", added, "ok"));
        children.push(renderDiffGroup("backupDiffModified", modified, "warn"));
        children.push(renderDiffGroup("backupDiffRemoved", removed, "error"));
        if (warnings.length > 0) {
          children.push(h("div", { className: "sp-field", key: "warnings" },
            h("span", { className: "sp-label" }, t("backupWarnings")),
            h("ul", { className: "sp-diffList" }, warnings.map(function (warn, i) {
              return h("li", { key: i }, typeof warn === "string" ? warn : String(warn && (warn.message || warn.code) || JSON.stringify(warn)));
            }))));
        }
        if (preview.changed === true && preview.applied !== true) {
          children.push(h("div", { className: "sp-field", key: "apply" },
            h("div", { className: "sp-row" },
              h("button", { type: "button", className: "sp-btn sp-btnPrimary", disabled: restore.busy, onClick: applyRestore }, restore.busy ? t("backupApplying") : t("backupApply")),
              h("span", { className: "sp-hint" }, t("backupApplyHint")))));
        }
        return h("div", { className: "sp-panel", style: { marginTop: "8px" } }, children);
      }

      function renderBackup() {
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 20 } },
          h("p", { className: "sp-hint" }, t("backupDesc")),
          groupCard(t("backupExportTitle"), t("backupExportDesc"), [
            field(t("backupPassword"), h("input", {
              type: "password",
              className: "sp-input",
              value: exportPassword,
              placeholder: t("backupPasswordPlaceholder"),
              autoComplete: "new-password",
              "aria-label": t("backupPassword"),
              onChange: function (e) { setExportPassword(e.target.value); }
            }), t("backupPasswordHint")),
            h("div", { className: "sp-field" },
              h("div", { className: "sp-row" },
                h("button", { type: "button", className: "sp-btn sp-btnPrimary", disabled: exportInfo.busy, onClick: doExport }, exportInfo.busy ? t("backupExporting") : t("backupExport")),
                h("span", { className: "sp-hint" }, t("backupExportHint"))),
              exportInfo.error != null ? h("div", { className: "sp-notice sp-noticeError", role: "alert", style: { marginTop: "8px" } }, h("span", null, exportInfo.error)) : null,
              exportInfo.notice != null ? h("div", { className: "sp-notice sp-noticeOk", role: "status", style: { marginTop: "8px" } }, h("span", null, exportInfo.notice)) : null)
          ], null, "export"),
          groupCard(t("backupImportTitle"), t("backupImportDesc"), [
            field(t("backupPayload"), h("textarea", {
              className: "sp-textarea",
              rows: 6,
              value: importText,
              placeholder: t("backupPayloadPlaceholder"),
              "aria-label": t("backupPayload"),
              onChange: function (e) { onImportTextChange(e.target.value); }
            }), null),
            h("div", { className: "sp-field" },
              h("input", {
                ref: fileInputRef,
                type: "file",
                accept: ".json,application/json",
                className: "sp-fileHidden",
                tabIndex: -1,
                "aria-hidden": "true",
                onChange: onPickFile
              }),
              h("div", { className: "sp-row" },
                h("button", { type: "button", className: "sp-btn", onClick: function () {
                  if (fileInputRef.current && typeof fileInputRef.current.click === "function") fileInputRef.current.click();
                } }, t("backupPickFile")),
                h("button", { type: "button", className: "sp-btn sp-btnPrimary", disabled: restore.busy, onClick: previewRestore }, restore.busy && !restore.preview ? t("backupPreviewing") : t("backupPreview")),
                h("span", { className: "sp-hint" }, t("backupPreviewHint")))),
            field(t("backupPassword"), h("input", {
              type: "password",
              className: "sp-input",
              value: importPassword,
              placeholder: t("backupImportPasswordPlaceholder"),
              autoComplete: "new-password",
              "aria-label": t("backupImportPasswordPlaceholder"),
              onChange: function (e) { onImportPasswordChange(e.target.value); }
            }), t("backupImportPasswordHint")),
            restore.error != null ? h("div", { className: "sp-field" }, h("div", { className: "sp-notice sp-noticeError", role: "alert" }, h("span", null, restore.error))) : null,
            restore.notice != null ? h("div", { className: "sp-field" }, h("div", { className: "sp-notice sp-noticeOk", role: "status" }, h("span", null, restore.notice))) : null,
            renderRestorePreview()
          ], null, "import"));
      }

      var tabContent;
      if (tab === "providers") tabContent = renderProviders();
      else if (tab === "advanced") tabContent = renderAdvanced();
      else if (tab === "usage") tabContent = renderUsage();
      else if (tab === "backup") tabContent = renderBackup();
      else tabContent = renderOverview();

      var tabItems = TABS.map(function (item) { return { id: item.id, label: t(item.key) }; });

      return h("div", { className: "sp-root" + (props.showHeader === true ? " sp-rootPadding" : "") },
        titleBlock,
        h(SegmentedTabs, { items: tabItems, value: tab, onChange: setTab, label: t("title") }),
        renderFeedback(),
        h("div", { role: "tabpanel", style: { minWidth: 0 } }, tabContent));
    }

    /** 左下角「设置」弹窗 `settings.section` 页面组件（带标题）。 */
    function SearchPoolSection(props) {
      var locale = resolveLocale(Card.ctx);
      var t = locale && typeof locale.bind === "function" ? locale.bind(LOCALE_NS) : function (key, params) { return translateFrom(DICT.en, key, params); };
      return h(SearchPoolContent, { t: t, showHeader: true });
    }

    /** 包页「设置」标签页 `plugins.bundle.config` 组件：直接展开完整设置，无二次折叠、不重复 Hero 标题。 */
    function SearchPoolBundleConfig(props) {
      var locale = resolveLocale(Card.ctx);
      var t = locale && typeof locale.bind === "function" ? locale.bind(LOCALE_NS) : function (key, params) { return translateFrom(DICT.en, key, params); };
      if (props && props.view === "summary") return t("rowSummaryDesc");
      return h(SearchPoolContent, { t: t, showHeader: false });
    }

    /** 旧宿主（无 plugins.bundle.config）回退：plugins.row.config 行内折叠卡片。 */
    function SearchPoolRowCard(props) {
      var scope = Card.scope;
      var locale = resolveLocale(Card.ctx);
      var t = locale && typeof locale.bind === "function" ? locale.bind(LOCALE_NS) : function (key, params) { return translateFrom(DICT.en, key, params); };
      var snapshotState = react.useState(function () { return scope == null ? null : scope.getSnapshot(); });
      var snapshot = snapshotState[0];
      var setSnapshot = snapshotState[1];
      var openState = react.useState(false);
      var open = openState[0];
      var setOpen = openState[1];

      react.useEffect(function () {
        if (scope == null) return;
        setSnapshot(scope.getSnapshot());
        return scope.subscribe(function () { setSnapshot(scope.getSnapshot()); });
      }, []);

      var status = snapshot ? snapshot.status : "loading";
      var config = status === "ready" && snapshot && snapshot.value ? snapshot.value : null;

      if (props && props.view === "summary") {
        var count = config == null ? 0 : collectRefs(config).length;
        return h("span", { className: "sp-rowDesc" }, t("rowSummaryDesc") + (count > 0 ? t("rowKeyCount", { n: String(count) }) : ""));
      }

      return h("li", { className: "sp-rowCard" },
        h("button", { type: "button", className: "sp-rowHeader", "aria-expanded": open ? "true" : "false", onClick: function () { setOpen(!open); } },
          h("span", { className: "sp-rowHeadText" },
            h("span", { style: { fontSize: "14px", fontWeight: 500 } }, t("rowTitle")),
            h("span", { className: "sp-rowDesc" }, config != null ? t("rowKeyCount", { n: String(collectRefs(config).length) }) : t("rowDesc"))),
          h(Chevron, { className: "sp-chevron" + (open ? " sp-chevronOpen" : "") })),
        open ? h("div", { className: "sp-rowBody" }, config == null
          ? h("p", { className: "sp-hint" }, status === "unavailable" ? t("statusUnavailable") : t("loading"))
          : h(SearchPoolContent, { t: t, showHeader: false })) : null);
    }

    /** 解析 locale 服务：先 ctx.get("locale")（无需静态 inject），再退回 ctx.locale。 */
    function resolveLocale(ctx) {
      if (ctx == null) return null;
      var locale = null;
      try {
        if (typeof ctx.get === "function") locale = ctx.get("locale");
      } catch (e) {
        locale = null;
      }
      if (locale == null) {
        try {
          if (ctx.locale != null) locale = ctx.locale;
        } catch (e2) {
          locale = null;
        }
      }
      return locale && typeof locale.bind === "function" ? locale : null;
    }

    /** 注册中英文案：优先走 ctx.locale.register，旧宿主/精简 stub 走解析出的 locale 服务。 */
    function registerLocaleCopy(ctx, fallbackLocale) {
      try {
        if (ctx != null && ctx.locale != null && typeof ctx.locale.register === "function") {
          return ctx.locale.register(LOCALE_NS, { zh: DICT.zh, en: DICT.en });
        }
      } catch (e) {
        // ctx.locale 未注入时退回 ctx.get("locale") 解析出的服务。
      }
      if (fallbackLocale != null && typeof fallbackLocale.register === "function") {
        return fallbackLocale.register(LOCALE_NS, { zh: DICT.zh, en: DICT.en });
      }
      return function () {};
    }

    function apply(ctx) {
      Card.ctx = ctx;
      Card.scope = ctx.configForms.get(SETTINGS_NS);

      var locale = resolveLocale(ctx);
      var t = locale && typeof locale.bind === "function"
        ? locale.bind(LOCALE_NS)
        : function (key, params) { return translateFrom(DICT.en, key, params); };

      if (locale != null && typeof locale.register === "function") {
        ctx.effect(function () {
          return registerLocaleCopy(ctx, locale);
        }, "dsh-web-search-pool: copy dictionaries");
      }

      ctx.effect(function () {
        return installStyles();
      }, "dsh-web-search-pool: styles");

      // 关联服务键在 0.4 改为 `remote:credentials`；旧 Cordis 只认 `remote.credentials`。
      var credentialKey = "remote.credentials";
      try {
        if (typeof ctx.get === "function" && ctx.get("remote:credentials") != null) {
          credentialKey = "remote:credentials";
        }
      } catch (e) {
        credentialKey = "remote.credentials";
      }
      ctx.inject(["remote", credentialKey], function (rctx) {
        Card.remoteCtx = rctx;
        Card.api = makeCredentialsApi(rctx);
        if (typeof Card.onRemoteReady === "function") {
          try { Card.onRemoteReady(); } catch (e) { /* ignore */ }
        }
      });

      // 0.4 包页：注册包级配置，直接显示在「搜索 Key 池 → 设置」标签页正文顶部。
      // 检测槽位是否由宿主声明（ctx.slots.spec(name)）；旧宿主没有该槽位时回退行级卡片，
      // 避免行配置与包级配置同时出现两套入口。
      var hasBundleConfigSlot = hasSlotSpec(ctx, "plugins.bundle.config");
      ctx.effect(function () {
        return ctx.configForms.whileServed([SETTINGS_NS], function () {
          if (hasBundleConfigSlot) {
            return ctx.slots.inject("plugins.bundle.config", function () {
              return ctx.slots.register({
                name: "plugins.bundle.config",
                key: BUNDLE_CONFIG_KEY
              }, SearchPoolBundleConfig);
            });
          }
          return ctx.slots.inject("plugins.row.config", function () {
            return ctx.slots.register({
              name: "plugins.row.config",
              key: ROW_CONFIG_KEY
            }, SearchPoolRowCard);
          });
        });
      }, "dsh-web-search-pool: package settings");

      // 左下角「设置」弹窗：settings.section 与导航图标（与包页设置共用同一界面）。
      try {
        ctx.effect(function () {
          return ctx.slots.inject("settings.section", function () {
            return ctx.slots.register({
              name: "settings.section",
              id: SECTION_ID,
              order: SECTION_ORDER,
              label: function () { return t("nav"); }
            }, SearchPoolSection);
          });
        }, "dsh-web-search-pool: settings section");
      } catch (e) {
        // 旧宿主没有该槽位：静默跳过。
      }
      try {
        ctx.effect(function () {
          return ctx.slots.inject("settings.section.icon", function () {
            return ctx.slots.register({
              name: "settings.section.icon",
              id: SECTION_ID
            }, SearchPoolIcon);
          });
        }, "dsh-web-search-pool: settings icon");
      } catch (e2) {
        // 旧宿主没有图标槽：保留默认图标。
      }
    }

    /** 判断宿主是否声明了指定槽位；无 spec 方法或抛错时返回 false。 */
    function hasSlotSpec(ctx, name) {
      if (ctx == null || ctx.slots == null || typeof ctx.slots.spec !== "function") return false;
      try { return ctx.slots.spec(name) != null; } catch (e) { return false; }
    }

    exports.apply = apply;
    // 只声明跨版本稳定的服务；remote:credentials 在 apply 内按宿主键名 scoped inject。
    exports.inject = ["slots", "remote", "configForms"];

    // Node 测试接缝；宿主只使用 inject/apply。
    apply.internals = {
      DICT: DICT,
      PROVIDER_ORDER: PROVIDER_ORDER,
      ADVANCED_FIELDS: ADVANCED_FIELDS,
      NUMERIC_DEFAULTS: NUMERIC_DEFAULTS,
      editableCopy: editableCopy,
      buildOps: buildOps,
      applyOps: applyOps,
      validateDraft: validateDraft,
      collectRefs: collectRefs,
      parseHeaders: parseHeaders,
      formatHeaders: formatHeaders,
      keyEntries: keyEntries,
      parseList: parseList,
      isValidBaseURL: isValidBaseURL,
      isValidDateString: isValidDateString,
      formatNumber: formatNumber,
      progressInfo: progressInfo,
      errorTextFor: errorTextFor,
      restoreFingerprint: restoreFingerprint,
      SearchPoolIcon: SearchPoolIcon,
      makeCredentialsApi: makeCredentialsApi,
      orderedPriorityList: orderedPriorityList,
      moveInList: moveInList,
      hasSlotSpec: hasSlotSpec,
      BUNDLE_CONFIG_KEY: BUNDLE_CONFIG_KEY,
      ROW_CONFIG_KEY: ROW_CONFIG_KEY
    };

    return module.exports;
  }
});
