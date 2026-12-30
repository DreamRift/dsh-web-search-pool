/**
 * 核心调度库的共享常量。纯数据、不依赖 DSH，可独立单测。
 * @module search-pool/core/constants
 */

/** 供应商标识。 */
export const PROVIDER_TAVILY = 'tavily';
export const PROVIDER_EXA = 'exa';

/** 插件版本与对外 User-Agent（发版时随 package.json 同步；由测试守住一致）。 */
export const PLUGIN_VERSION = '0.10.2';
export const USER_AGENT = `dsh-web-search-pool/${PLUGIN_VERSION}`;

/** 调度策略。 */
export const STRATEGY_WEIGHTED_ROUND_ROBIN = 'weighted-round-robin';
export const STRATEGY_LEAST_USED = 'least-used';

/** 30 天（毫秒）：额度耗尽后的默认长冷却时长。 */
export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Tavily 官方 `GET /usage` 限流规则（2026-12-30 核验
 * https://docs.tavily.com/documentation/rate-limits）：
 * Development 与 Production 均为每把 Key 每 10 分钟最多 10 次请求。
 * 客户端硬预算设为每 10 分钟 8 次（留 2 次余量给未来窗口滑动误差/上游共享 IP 场景），
 * 默认定时刷新间隔 75 秒：等距 75 秒时任意 10 分钟窗口最多 8 次，绝不触发限流。
 */
export const USAGE_RATE_WINDOW_MS = 10 * 60 * 1000;
export const USAGE_MAX_REQUESTS_PER_WINDOW = 8;
export const USAGE_RATE_LIMIT_COOLDOWN_MS = 65_000;
/** 额度定时刷新允许的最小间隔（ms），防止误配高频轮询。 */
export const USAGE_MIN_INTERVAL_MS = 60_000;

/** 归一化额度自动刷新间隔（ms）：非正数/非有限值用默认值 75000，其余最小收敛到 60000。 */
export function normalizeUsageCacheMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.max(USAGE_MIN_INTERVAL_MS, n) : 75_000;
}

/**
 * 默认配置值——唯一权威来源。DSH 层的 config schema 与 `resolveOptions` 的回退值
 * 都从这里取，避免三处人肉同步。
 */
export const DEFAULTS = {
  strategy: STRATEGY_WEIGHTED_ROUND_ROBIN,
  providerPriority: [PROVIDER_TAVILY, PROVIDER_EXA],
  allowedFails: 3,
  cooldownMs: 30_000,
  retryAfterFallbackMs: 1_000,
  /**
   * 额度自动刷新间隔（毫秒）。0.10.2 起与搜索/抓取完全解耦，由独立定时器按此周期刷新；
   * 默认 75 秒（每 10 分钟 8 次 < 官方 10 次）。运行期归一化最小间隔 60000ms，
   * 且底层仍有每 Key 每 10 分钟最多 8 次的硬预算兜底。
   */
  usageCacheMs: 75_000,
  quotaReserveCredits: 2,
  quotaExhaustedCooldownMs: THIRTY_DAYS_MS,
  /** 单次搜索请求（每个 key 尝试）的默认超时（毫秒）；0 表示禁用。 */
  requestTimeoutMs: 20_000,
  /** 单个 key 的默认 rpm（限流值兜底，entry 未配 rpm 时使用）。 */
  rpmFallback: 60,
};

/**
 * 归一化搜索请求（与 DSH `WebSearchRequest` 同构，但核心库独立定义以避免依赖）。
 * @typedef {Object} SearchRequest
 * @property {string} query 搜索词。
 * @property {number} [maxResults] 返回结果上限。
 */

/**
 * 归一化搜索来源（与 DSH `WebSearchSource` 同构）。
 * @typedef {Object} SearchSource
 * @property {string} url 可引用的 URL。
 * @property {string} [title] 标题。
 * @property {string} [snippet] 摘要。
 * @property {string} [publishedAt] 发布/抓取时间（ISO-8601 字符串）。
 */

/**
 * 归一化搜索结果（与 DSH `WebSearchResult` 同构）。
 * @typedef {Object} SearchResult
 * @property {string} [content] provider 生成的答案/摘要文本。
 * @property {SearchSource[]} sources 可引用来源。
 * @property {boolean} truncated 是否被截断。
 */

/**
 * 归一化抓取请求（与 DSH `WebFetchRequest` 同构，但核心库独立定义以避免依赖）。
 * @typedef {Object} FetchRequest
 * @property {string} url 要抓取的 HTTP(S) URL。
 */

/**
 * 归一化抓取结果（与 DSH `WebFetchResult` 同构）。Tavily Extract 返回的
 * `raw_content` 已是清洗后的 markdown/text，统一映射为 `body.kind: 'text'`。
 * @typedef {Object} WebFetchResult
 * @property {string} url 最终 URL（重定向后）。
 * @property {number} statusCode HTTP 状态码。
 * @property {{kind: 'html'|'text', content: string}} body 解码后的正文。
 * @property {boolean} truncated 是否被截断。
 */

/**
 * 一个搜索 key 的静态描述。
 * @typedef {Object} KeySpec
 * @property {string} id 稳定唯一标识。
 * @property {string} provider 所属供应商（tavily | exa）。
 * @property {string} credentialRef 凭据引用（环境变量名，密钥明文不在此处）。
 * @property {number} rpm 每分钟请求上限（限流值）。
 */
