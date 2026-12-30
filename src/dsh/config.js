/**
 * DSH 封装层的配置 schema 与选项解析（DSH 0.1.7+ / 0.2.0+）。
 * 仿照 `@deepseek-ai/dsh-web-search-deepseek` 的 `Config` + `resolveOptions` 结构。
 * 凭据引用（`apiKeyEnv` / custom 的 `credentialRef`）走 `ctx.credentials`，每次操作 resolve，不缓存明文。
 *
 * 0.2.0 复核（2026-09-28，桌面版 0.2.0-rc.1 app.asar 实测）：`dsh-settings` 的
 * `volatileForm`/`SettingsForms` 投影、`credentialRef`（dsh-credentials）、
 * `launchEnvironmentOf`（dsh-launch-environment）导出面与 0.1.7 一致，schema 无需改动。
 *
 * 0.1.7 的设置模型（2026-09-25 调研，依据桌面版 0.1.7-rc.2 源码）：
 * - `@deepseek-ai/dsh-settings` 只剩 `SettingsForms` 服务（`installSettingsSection` /
 *   `installSection` 均已移除）；设置表单由 loader 行的 **Config schema 自动投影**，
 *   namespace = loader 行 id（本项目 `web-search-pool`）。
 * - 表单可编辑的字段必须显式 `.volatile()`；运行时报错时会话里这些字段是 **Ref**
 *   （`config.enabled.get()`），编辑通过 `settings.mutate` 写入 profile patch 并
 *   就地提交（不重挂插件，事件 `loader/volatile-update`）。
 * - **运行时状态（额度快照/诊断/刷新 tick）不允许再进 settings**：settings 写入会持久化
 *   进 profile 的 `cordis.patch.yml`，Host 周期发布的运行时会话数据绝不能落盘。
 *   Host 侧额度刷新保留为进程内行为，观测走 `ctx.logger`。
 *
 * 高级功能：Tavily 的 `answer`/`search_depth` 与 Exa 的 `useAutoprompt`/深度提取默认打开；
 * 日期/域名/主题等依赖 query 的参数默认 `auto`（AI 可选，按 query 语义决定），也可显式配值或 `off` 关闭。
 * 新供应商（brave/serper/searxng/firecrawl）与自定义来源的高级参数用空值表示“不传”。
 *
 * volatile 结构：schemastery 不允许 volatile 字段内再嵌 volatile 字段，因此 `providers`
 * 是普通对象，其下的 `keys` 数组、各高级参数字段、`custom` 数组分别 `.volatile()`。
 * `resolveOptions` 兼容处理“普通对象里属性仍是 Ref”的运行期快照。
 * @module dsh-web-search-pool/config
 */

import z from '@deepseek-ai/schemastery';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';
import { PROVIDER_TAVILY, PROVIDER_EXA, DEFAULTS, normalizeUsageCacheMs } from '../core/constants.js';

/** 自定义来源可用的四种适配器协议。 */
const CUSTOM_ADAPTER_TYPES = ['brave', 'serper', 'searxng', 'firecrawl'];
/** baseURL 只允许 http/https 且不得内嵌用户名/密码（空串表示未配置）。 */
const BASE_URL_PATTERN = /^$|^https?:\/\/[^\s/?#@]+(?:[/?#][^\s]*)?$/i;
/** 自定义 headers 中禁止覆盖的传输层头，防止请求走私/长度欺骗。 */
const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding', 'upgrade',
  'proxy-authorization', 'proxy-connection', 'te', 'trailer',
]);

/**
 * 单个 key 的描述。`id` 不再进 schema（由 `resolveOptions` 派生）；
 * 全部字段给默认值，避免 0.1.7 的设置写入校验把"只填了一半"的 key 拒绝。
 * `enabled` 是单 key 启用开关；禁用的 key 不进入运行期 entries。
 */
const keySpec = z.object({
  enabled: z.boolean().default(true),
  apiKeyEnv: z.string().role('credential-ref').default(''),
  rpm: z.number().step(1).min(1).default(DEFAULTS.rpmFallback),
  remark: z.string().default(''),
});

/** 自定义来源：每个来源只有一个凭据引用/限流值，provider id 派生为 `custom:<id>`。 */
const customSourceSpec = z.object({
  enabled: z.boolean().default(true),
  id: z.string().default(''),
  label: z.string().default(''),
  type: z.union(CUSTOM_ADAPTER_TYPES).default('searxng'),
  baseURL: z.string().default('').pattern(BASE_URL_PATTERN),
  credentialRef: z.string().role('credential-ref').default(''),
  rpm: z.number().step(1).min(1).default(DEFAULTS.rpmFallback),
  headers: z.dict(z.string()).default({}),
});

/** Tavily 高级功能配置（逐字段 volatile，设置卡片可编辑）。 */
const tavilySpec = z.object({
  keys: z.array(keySpec).default([]).volatile(),
  searchDepth: z.union(['basic', 'advanced']).default('advanced').volatile(),
  includeAnswer: z.boolean().default(true).volatile(),
  includeRawContent: z.boolean().default(false).volatile(),
  topic: z.union(['general', 'news', 'finance', 'auto']).default('auto').volatile(),
  timeRange: z.union(['day', 'week', 'month', 'year', 'auto', 'off']).default('auto').volatile(),
  includeDomains: z.union([z.array(z.string()), z.const('auto'), z.const('off')]).default('auto').volatile(),
  excludeDomains: z.array(z.string()).default([]).volatile(),
  /**
   * Extract 抓取深度。默认 'basic'，与搜索默认 advanced 不同：advanced 抓取按
   * 2 credits/URL 计费、basic 按 1 credit/5 URL 计费，成本差约 10 倍，抓取是
   * 高频操作；basic 已返回清洗后的 markdown，JS/反爬站点抓不到正文时再改 advanced。
   */
  fetchDepth: z.union(['basic', 'advanced']).default('basic').volatile(),
  /** Extract 输出格式：markdown 对模型可读且噪音更小，text 保留原文段落。 */
  fetchFormat: z.union(['markdown', 'text']).default('markdown').volatile(),
});

/** Exa 高级功能配置（同上）。 */
const exaSpec = z.object({
  keys: z.array(keySpec).default([]).volatile(),
  type: z.union(['auto', 'neural', 'keyword']).default('auto').volatile(),
  useAutoprompt: z.boolean().default(true).volatile(),
  highlights: z.boolean().default(true).volatile(),
  summary: z.boolean().default(true).volatile(),
  includeDomains: z.union([z.array(z.string()), z.const('auto'), z.const('off')]).default('auto').volatile(),
  excludeDomains: z.array(z.string()).default([]).volatile(),
  startPublishedDate: z.string().default('auto').volatile(), // 'auto' | 'off' | 'YYYY-MM-DD'
});

/** Brave Search 高级参数（空值表示不传，沿用 Brave 默认行为）。 */
const braveSpec = z.object({
  keys: z.array(keySpec).default([]).volatile(),
  country: z.string().default('').volatile(),
  searchLang: z.string().default('').volatile(),
  timeRange: z.union(['', 'day', 'week', 'month', 'year']).default('').volatile(),
  safesearch: z.union(['', 'off', 'moderate', 'strict']).default('').volatile(),
  extraSnippets: z.boolean().default(false).volatile(),
});

/** Serper 高级参数（gl/hl/location/tbs）。 */
const serperSpec = z.object({
  keys: z.array(keySpec).default([]).volatile(),
  gl: z.string().default('').volatile(),
  hl: z.string().default('').volatile(),
  location: z.string().default('').volatile(),
  timeRange: z.union(['', 'day', 'week', 'month', 'year']).default('').volatile(),
});

/** SearXNG 高级参数；baseURL 指向自建实例，key 留空时匿名访问。 */
const searxngSpec = z.object({
  keys: z.array(keySpec).default([]).volatile(),
  baseURL: z.string().default('').pattern(BASE_URL_PATTERN).volatile(),
  categories: z.string().default('').volatile(),
  engines: z.string().default('').volatile(),
  language: z.string().default('').volatile(),
  safesearch: z.union(['', 'off', 'moderate', 'strict']).default('').volatile(),
  timeRange: z.union(['', 'day', 'week', 'month', 'year']).default('').volatile(),
});

/** Firecrawl 高级参数（lang/country/tbs；scrapeMarkdown 时请求抓取 markdown 正文）。 */
const firecrawlSpec = z.object({
  keys: z.array(keySpec).default([]).volatile(),
  lang: z.string().default('').volatile(),
  country: z.string().default('').volatile(),
  timeRange: z.union(['', 'day', 'week', 'month', 'year']).default('').volatile(),
  scrapeMarkdown: z.boolean().default(false).volatile(),
});

/**
 * 插件的配置 schema（= 0.1.7 自动设置表单的字段来源）。
 *
 * `providers` 本身不是 volatile（schemastery 禁止嵌套 volatile），其直接子字段
 * （各 provider 的 keys 数组、高级参数、custom 数组）逐字段 volatile。
 * 其余标量字段逐字段 volatile。默认值统一取自 core 的 `DEFAULTS`。
 */
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  /** 搜索独立开关；与 enabled（总开关）、fetchEnabled（抓取）并存。 */
  searchEnabled: z.boolean().default(true).volatile(),
  /**
   * 池不可用或池内全部 key 失败时是否回退 DeepSeek 官方搜索。
   * 默认 false：启用即「完全替代」——官方搜索不会被调用，模型只看到中性的
   * 「搜索暂时不可用」，不会察觉背后是 key 池。
   */
  fallbackToOfficial: z.boolean().default(false).volatile(),
  /**
   * 是否由本插件接管 `ctx.web.fetch`（`web_fetch` 工具）。
   * 默认 true：与搜索一起接管；关闭后 web.fetch 原样走宿主 fetch provider
   * （按 `web.fetchProvider` 配置选择）。抓取只走 Tavily key（Extract），
   * 池里没有 Tavily key 时抓取不可用。
   */
  fetchEnabled: z.boolean().default(true).volatile(),
  /**
   * 池抓取不可用或失败时是否回退官方 fetch provider。默认 false，
   * 语义与 `fallbackToOfficial` 对齐（启用即完全替代，不泄露供应商差异）。
   */
  fetchFallbackToOfficial: z.boolean().default(false).volatile(),
  providers: z.object({
    tavily: tavilySpec,
    exa: exaSpec,
    brave: braveSpec,
    serper: serperSpec,
    searxng: searxngSpec,
    firecrawl: firecrawlSpec,
    custom: z.array(customSourceSpec).default([]).volatile(),
  }),
  strategy: z.union(['weighted-round-robin', 'least-used']).default(DEFAULTS.strategy).volatile(),
  providerPriority: z.array(z.string()).default(DEFAULTS.providerPriority).volatile(),
  allowedFails: z.number().step(1).min(1).default(DEFAULTS.allowedFails).volatile(),
  cooldownMs: z.number().min(0).default(DEFAULTS.cooldownMs).volatile(),
  retryAfterFallbackMs: z.number().min(0).default(DEFAULTS.retryAfterFallbackMs).volatile(),
  /**
   * 额度定时刷新间隔（毫秒）。0.10.2 起与搜索/抓取解耦，由独立定时器按此间隔刷新；
   * 默认 75 秒（对应每 10 分钟 8 次，低于 Tavily 官方 10 次/10 分钟限流）。
   * 运行期经 normalizeUsageCacheMs 统一归一化（最小 60000ms），并叠加每 Key 每 10 分钟 8 次硬预算。
   */
  usageCacheMs: z.number().min(0).default(DEFAULTS.usageCacheMs).volatile(),
  /** 判定"不够下一次使用"的保留额度（Tavily advanced search 为 2 credits）。 */
  quotaReserveCredits: z.number().min(0).default(DEFAULTS.quotaReserveCredits).volatile(),
  /** 额度耗尽后的长冷却时长（毫秒），额度恢复并刷新后自动解除。 */
  quotaExhaustedCooldownMs: z.number().min(0).default(DEFAULTS.quotaExhaustedCooldownMs).volatile(),
  /** 单次搜索请求（每个 key 尝试）的超时（毫秒）；0 表示禁用，超时按 key 失败处理并自动换 key。 */
  requestTimeoutMs: z.number().min(0).default(DEFAULTS.requestTimeoutMs).volatile(),
});

/** 校验 apiKeyEnv / credentialRef 是否为合法的环境变量名（CredentialRef），防止误填 API key 明文。 */
function isValidCredentialRef(value) {
  return typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

/** 读取 volatile Ref 或普通值。 */
function unwrapRef(value) {
  return value != null && typeof value.get === 'function' ? value.get() : value;
}

/** 把一层对象里的直接字段全部解包（兼容普通对象内属性仍为 Ref 的运行期快照）。 */
function unwrapFields(value) {
  const raw = unwrapRef(value);
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, field] of Object.entries(raw)) out[key] = unwrapRef(field);
  return out;
}

function toArray(value) {
  const raw = unwrapRef(value);
  return Array.isArray(raw) ? raw : [];
}

function scalarText(value) {
  const raw = unwrapRef(value);
  if (raw == null) return '';
  return typeof raw === 'string' ? raw.trim() : String(raw).trim();
}

/**
 * 校验并归一化 baseURL：仅 http/https、禁止内嵌凭据，去掉查询/片段/末尾斜杠。
 * @returns {string|undefined} 未配置（required=false 时返回 ''）或非法时返回 undefined。
 */
function parseBaseURL(value, required = false) {
  const raw = scalarText(value);
  if (raw.length === 0) return required ? undefined : '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

/** 规范化自定义 headers：仅保留合法头名与字符串值，去掉 CR/LF 与传输层头。 */
function normalizeHeaders(value) {
  const raw = unwrapRef(value);
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [name, field] of Object.entries(raw)) {
    const key = name.trim();
    const headerValue = unwrapRef(field);
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key)) continue;
    if (FORBIDDEN_HEADERS.has(key.toLowerCase())) continue;
    if (typeof headerValue !== 'string' || /[\r\n]/.test(headerValue)) continue;
    out[key] = headerValue;
  }
  return out;
}

/**
 * 把某个内置供应商的启用 key 追加进 entries。
 * 空 apiKeyEnv 仅在 allowAnonymous=true 时生成匿名 entry；禁用的 key 直接跳过。
 * @returns {number} 追加的数量。
 */
function appendKeyEntries(entries, provider, group, allowAnonymous) {
  const keys = toArray(group.keys);
  let added = 0;
  for (let index = 0; index < keys.length; index++) {
    const key = unwrapFields(keys[index]);
    if (key.enabled === false) continue;
    const ref = scalarText(key.apiKeyEnv);
    if (ref.length > 0 && !isValidCredentialRef(ref)) continue;
    if (ref.length === 0 && !allowAnonymous) continue;
    const remark = scalarText(key.remark);
    entries.push({
      id: ref.length > 0 ? `${provider}:${ref}` : `${provider}:anonymous:${index}`,
      provider,
      enabled: true,
      ...(ref.length > 0 ? { credentialRef: credentialRef(ref) } : { anonymous: true }),
      rpm: Number.isFinite(key.rpm) && key.rpm >= 1 ? key.rpm : DEFAULTS.rpmFallback,
      ...(remark.length > 0 ? { remark } : {}),
    });
    added += 1;
  }
  return added;
}

/**
 * 把一个 settings 快照投影成 provider 服务下一次搜索所需的选项。
 * 每次 search 调用一次，所以一次搜索不会混用两个 section 的快照。
 * @param {object} ctx 插件上下文（提供 credentials / launchEnvironment）。
 * @param {object} config 当前权威 section（已由 schema 默认值兜底，纯值快照或含 Ref 的运行时快照）。
 */
export function resolveOptions(ctx, config) {
  const root = unwrapFields(config);
  const providers = unwrapFields(root.providers);
  const tavily = unwrapFields(providers.tavily);
  const exa = unwrapFields(providers.exa);
  const brave = unwrapFields(providers.brave);
  const serper = unwrapFields(providers.serper);
  const searxng = unwrapFields(providers.searxng);
  const firecrawl = unwrapFields(providers.firecrawl);

  const enabled = root.enabled ?? true;
  const searchEnabled = root.searchEnabled ?? true;

  /** 新供应商/自定义来源的参数（空值表示不传；Tavily/Exa 仍是原始 auto/off 配置）。 */
  const braveParams = {
    country: scalarText(brave.country),
    searchLang: scalarText(brave.searchLang),
    timeRange: scalarText(brave.timeRange),
    safesearch: scalarText(brave.safesearch),
    extraSnippets: brave.extraSnippets === true,
  };
  const serperParams = {
    gl: scalarText(serper.gl),
    hl: scalarText(serper.hl),
    location: scalarText(serper.location),
    timeRange: scalarText(serper.timeRange),
  };
  const searxngBaseURL = parseBaseURL(searxng.baseURL, true);
  const searxngParams = {
    baseURL: searxngBaseURL ?? '',
    categories: scalarText(searxng.categories),
    engines: scalarText(searxng.engines),
    language: scalarText(searxng.language),
    safesearch: scalarText(searxng.safesearch),
    timeRange: scalarText(searxng.timeRange),
  };
  const firecrawlParams = {
    lang: scalarText(firecrawl.lang),
    country: scalarText(firecrawl.country),
    timeRange: scalarText(firecrawl.timeRange),
    scrapeMarkdown: firecrawl.scrapeMarkdown === true,
  };

  /** 内置供应商的高级参数原始配置（tavily/exa 保留 'auto'/'off' 标记，由 provider 结合 query 意图解析）。 */
  const tavilyParams = {
    searchDepth: tavily.searchDepth ?? 'advanced',
    includeAnswer: tavily.includeAnswer ?? true,
    includeRawContent: tavily.includeRawContent ?? false,
    topic: tavily.topic ?? 'auto',
    timeRange: tavily.timeRange ?? 'auto',
    includeDomains: tavily.includeDomains ?? 'auto',
    excludeDomains: tavily.excludeDomains ?? [],
    fetchDepth: tavily.fetchDepth ?? 'basic',
    fetchFormat: tavily.fetchFormat ?? 'markdown',
  };
  const exaParams = {
    type: exa.type ?? 'auto',
    useAutoprompt: exa.useAutoprompt ?? true,
    highlights: exa.highlights ?? true,
    summary: exa.summary ?? true,
    includeDomains: exa.includeDomains ?? 'auto',
    excludeDomains: exa.excludeDomains ?? [],
    startPublishedDate: exa.startPublishedDate ?? 'auto',
  };

  /** @type {import('../core/constants.js').KeySpec[]} */
  const entries = [];
  appendKeyEntries(entries, PROVIDER_TAVILY, tavily, false);
  appendKeyEntries(entries, PROVIDER_EXA, exa, true);
  appendKeyEntries(entries, 'brave', brave, false);
  appendKeyEntries(entries, 'serper', serper, false);
  // SearXNG 没有 baseURL 不可用；keys 为空（或全是禁用项时不自动补）时，
  // 只要 baseURL 有效就生成一个匿名 entry，覆盖“只配实例地址”的用法。
  if (searxngBaseURL !== undefined) {
    const declaredKeys = toArray(searxng.keys);
    appendKeyEntries(entries, 'searxng', searxng, true);
    if (declaredKeys.length === 0) {
      entries.push({
        id: 'searxng:anonymous:0',
        provider: 'searxng',
        enabled: true,
        anonymous: true,
        rpm: DEFAULTS.rpmFallback,
      });
    }
  }
  appendKeyEntries(entries, 'firecrawl', firecrawl, false);

  /** 启用的自定义来源（校验通过者）及其运行期 entry。 */
  const customProviders = [];
  const seenCustomIds = new Set();
  const customInput = toArray(providers.custom);
  for (let index = 0; index < customInput.length; index++) {
    const item = unwrapFields(customInput[index]);
    if (item.enabled === false) continue;
    const id = scalarText(item.id);
    if (id.length === 0 || seenCustomIds.has(id)) continue;
    const type = scalarText(item.type) || 'searxng';
    if (!CUSTOM_ADAPTER_TYPES.includes(type)) continue;
    const rawBaseURL = scalarText(item.baseURL);
    const baseURL = rawBaseURL.length > 0 ? parseBaseURL(rawBaseURL, true) : '';
    if (baseURL === undefined) continue;
    if (type === 'searxng' && baseURL.length === 0) continue;
    const ref = scalarText(item.credentialRef);
    if (ref.length > 0 && !isValidCredentialRef(ref)) continue;
    const anonymous = ref.length === 0;
    // 只有 SearXNG 可匿名；Brave/Serper/Firecrawl 没有凭据时无法调用。
    if (anonymous && type !== 'searxng') continue;
    const label = scalarText(item.label) || id;
    const rpm = Number.isFinite(item.rpm) && item.rpm >= 1 ? item.rpm : DEFAULTS.rpmFallback;
    const headers = normalizeHeaders(item.headers);
    const hasHeaders = Object.keys(headers).length > 0;
    const provider = `custom:${id}`;
    seenCustomIds.add(id);
    entries.push({
      id: provider,
      provider,
      enabled: true,
      adapter: type,
      label,
      ...(baseURL.length > 0 ? { baseURL } : {}),
      ...(hasHeaders ? { headers } : {}),
      rpm,
      ...(anonymous ? { anonymous: true } : { credentialRef: credentialRef(ref) }),
    });
    customProviders.push({
      id,
      provider,
      label,
      type,
      ...(baseURL.length > 0 ? { baseURL } : {}),
      ...(hasHeaders ? { headers } : {}),
      rpm,
      anonymous,
    });
  }

  /**
   * buildAdapters 工厂所需配置：providerId → 适配器种类、baseURL/headers（若需覆盖）、
   * 以及该 provider 的高级参数（Tavily/Exa 为原始 auto/off 配置，仍由 provider 解析；
   * 新供应商参数不含 auto/off）。custom 以 `custom:<id>` 为 key，params 复用同类型配置。
   */
  const paramsByKind = {
    tavily: tavilyParams,
    exa: exaParams,
    brave: braveParams,
    serper: serperParams,
    searxng: searxngParams,
    firecrawl: firecrawlParams,
  };
  const adapterConfigs = {
    tavily: { kind: 'tavily', params: tavilyParams },
    exa: { kind: 'exa', params: exaParams },
    brave: { kind: 'brave', params: braveParams },
    serper: { kind: 'serper', params: serperParams },
    searxng: {
      kind: 'searxng',
      ...(searxngBaseURL !== undefined && searxngBaseURL.length > 0 ? { baseURL: searxngBaseURL } : {}),
      params: searxngParams,
    },
    firecrawl: { kind: 'firecrawl', params: firecrawlParams },
  };
  for (const custom of customProviders) {
    adapterConfigs[custom.provider] = {
      kind: custom.type,
      ...(custom.baseURL != null ? { baseURL: custom.baseURL } : {}),
      ...(custom.headers != null ? { headers: custom.headers } : {}),
      params: paramsByKind[custom.type],
    };
  }

  const available = entries.length > 0 && enabled;
  return {
    enabled,
    fallbackToOfficial: root.fallbackToOfficial === true,
    fetchEnabled: root.fetchEnabled ?? true,
    fetchFallbackToOfficial: root.fetchFallbackToOfficial === true,
    /** 搜索独立开关（与 enabled 总开关、fetchEnabled 并存）。 */
    searchEnabled,
    /** 池内存在条目且总开关打开（抓取/通用可用性）；搜索路径请使用 searchAvailable。 */
    available,
    /** 搜索路径可用性：总开关、搜索开关均打开且有条目。 */
    searchAvailable: available && searchEnabled,
    entries,
    strategy: root.strategy ?? DEFAULTS.strategy,
    providerPriority: root.providerPriority ?? DEFAULTS.providerPriority,
    allowedFails: root.allowedFails ?? DEFAULTS.allowedFails,
    cooldownMs: root.cooldownMs ?? DEFAULTS.cooldownMs,
    retryAfterFallbackMs: root.retryAfterFallbackMs ?? DEFAULTS.retryAfterFallbackMs,
    usageCacheMs: normalizeUsageCacheMs(root.usageCacheMs),
    quotaReserveCredits: root.quotaReserveCredits ?? DEFAULTS.quotaReserveCredits,
    quotaExhaustedCooldownMs: root.quotaExhaustedCooldownMs ?? DEFAULTS.quotaExhaustedCooldownMs,
    requestTimeoutMs: root.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
    /** 内置供应商高级功能原始配置（保留 'auto'/'off' 标记，provider 结合 query 意图解析）。 */
    tavilyParams,
    /** Exa 高级功能原始配置（同上）。 */
    exaParams,
    /** 新供应商高级参数（空值表示不传）。 */
    braveParams,
    serperParams,
    searxngParams,
    firecrawlParams,
    /** 供 buildAdapters 使用的 providerId → 适配器配置（含 custom）。 */
    adapterConfigs,
    /** 启用的自定义来源规范化列表。 */
    customProviders,
    /** 解析某个 entry 的密钥；返回 undefined 表示缺失。 */
    resolveKey: async (entry, signal) => {
      if (signal?.aborted === true) throw new DOMException('search-pool search aborted', 'AbortError');
      if (entry.anonymous === true) return undefined;
      const ref = entry.credentialRef;
      const credentials = ctx.get('credentials');
      if (credentials !== undefined) {
        // 已挂载的凭据服务是权威来源（其内部已覆盖环境回退层）；仅在没有服务时读启动环境。
        const resolved = await credentials.resolve(ref);
        if (resolved?.value != null && resolved.value.length > 0) return resolved.value;
        return undefined;
      }
      const ambient = launchEnvironmentOf(ctx).get(ref);
      if (ambient !== undefined && ambient.value.length > 0) return ambient.value;
      return undefined;
    },
    /** 可观测性：记录每次 key 尝试（不含密钥明文），不写核心不认识的自定义会话事件。 */
    recordRequest: (record) => {
      ctx.logger?.info?.(`search-pool attempt ${JSON.stringify(record)}`);
    },
  };
}
