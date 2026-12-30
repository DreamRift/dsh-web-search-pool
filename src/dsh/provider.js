/**
 * DSH 搜索 provider 封装：一个 `WebSearchProvider`（id `search-pool`），内部实现
 * key 池 + 限流 + 调度 + Tavily/Exa 适配 + 429 换 key + 供应商 failover。
 * 仿照 `@deepseek-ai/dsh-web-search-deepseek` 的 provider 结构。
 * @module dsh-web-search-pool/provider
 */

import { WebError } from '@deepseek-ai/dsh-web';
import { KeyPool } from '../core/key-pool.js';
import { TokenBucketLimiter } from '../core/rate-limiter.js';
import { Scheduler } from '../core/scheduler.js';
import { RateLimitError, ProviderHttpError, isAbortError } from '../core/errors.js';
import {
  PROVIDER_TAVILY,
  PROVIDER_EXA,
  DEFAULTS,
  USAGE_RATE_WINDOW_MS,
  USAGE_MAX_REQUESTS_PER_WINDOW,
  USAGE_RATE_LIMIT_COOLDOWN_MS,
  normalizeUsageCacheMs,
} from '../core/constants.js';
import {
  isSameOriginUrl,
  sanitizeFetchResult,
  sanitizeSearchResult,
  validateExternalFetchUrl,
} from '../core/external-content.js';
import { withTimeout } from '../core/http-utils.js';
import { parseQueryIntent } from '../core/query-intent.js';
import { resolveTavilyParams, resolveExaParams } from '../core/resolve-params.js';
import { TavilyAdapter } from '../adapters/tavily.js';
import { ExaAdapter } from '../adapters/exa.js';
import { BraveAdapter } from '../adapters/brave.js';
import { SerperAdapter } from '../adapters/serper.js';
import { SearXNGAdapter } from '../adapters/searxng.js';
import { FirecrawlAdapter } from '../adapters/firecrawl.js';

/** 稳定 provider id：seam 通过 `searchProvider: search-pool` 选中它。 */
export const SEARCH_POOL_PROVIDER_ID = 'search-pool';

/**
 * Exa 官方托管 MCP 匿名免费层是共享配额：无论配置多少个匿名 Exa key，
 * 全局强制最多 1 次/秒。此限制不可被配置覆盖。
 */
const ANONYMOUS_EXA_MAX_PER_SECOND = 1;
const ANONYMOUS_EXA_LIMITER_KEY = 'exa-anonymous';
const ANONYMOUS_EXA_COOLDOWN_MS = 1_000;

/** Tavily 额度刷新单次总超时（毫秒），避免 Host 静默挂起导致设置页无反馈。 */
const USAGE_REFRESH_TIMEOUT_MS = 15_000;

/**
 * 从选项构建一次 key 池（KeyPool + 限流器 + 调度器 + 适配器）。
 * 状态（冷却/令牌）进程内持久，配置变化时由 provider 缓存重建。
 */
const EXTRA_ADAPTER_CLASSES = {
  brave: BraveAdapter,
  serper: SerperAdapter,
  searxng: SearXNGAdapter,
  firecrawl: FirecrawlAdapter,
};

/**
 * 按 adapterConfigs 构建适配器表。未提供 adapterConfigs 时退回旧双供应商形态，
 * 保持单元测试与旧调用方兼容。
 * @param {object} options 请求级选项快照。
 * @param {Function|null} fetchImpl 测试注入的 fetch。
 */
function buildAdapters(options, fetchImpl) {
  const configs = options.adapterConfigs ?? {
    [PROVIDER_TAVILY]: { kind: PROVIDER_TAVILY },
    [PROVIDER_EXA]: { kind: PROVIDER_EXA },
  };
  const adapters = {};
  for (const [provider, cfg] of Object.entries(configs)) {
    const kind = cfg?.kind ?? provider;
    if (kind === PROVIDER_TAVILY) {
      adapters[provider] = new TavilyAdapter({
        retryAfterFallbackMs: options.retryAfterFallbackMs,
        ...(fetchImpl != null ? { fetchImpl } : {}),
      });
      continue;
    }
    if (kind === PROVIDER_EXA) {
      adapters[provider] = new ExaAdapter({
        retryAfterFallbackMs: options.retryAfterFallbackMs,
        ...(fetchImpl != null ? { fetchImpl } : {}),
      });
      continue;
    }
    const Adapter = EXTRA_ADAPTER_CLASSES[kind];
    if (Adapter == null) continue;
    adapters[provider] = new Adapter({
      ...(cfg.baseURL != null ? { baseURL: cfg.baseURL } : {}),
      ...(cfg.headers != null ? { headers: cfg.headers } : {}),
      retryAfterFallbackMs: options.retryAfterFallbackMs,
      ...(fetchImpl != null ? { fetchImpl } : {}),
    });
  }
  return adapters;
}

/** 把 entries 中出现但未列入 providerPriority 的供应商追加到末尾，保证新供应商与自定义来源参与调度。 */
function expandProviderPriority(priority, entries) {
  const out = [];
  for (const id of priority ?? DEFAULTS.providerPriority) {
    if (typeof id === 'string' && id.length > 0 && !out.includes(id)) out.push(id);
  }
  for (const entry of entries ?? []) {
    if (!out.includes(entry.provider)) out.push(entry.provider);
  }
  return out;
}

function buildPool(options) {
  const keyPool = new KeyPool(options.entries, {
    allowedFails: options.allowedFails,
    cooldownMs: options.cooldownMs,
  });
  const rateLimiter = new TokenBucketLimiter({
    capacityFor: (id) => keyPool.entryById(id)?.rpm ?? DEFAULTS.rpmFallback,
  });
  const scheduler = new Scheduler({
    keyPool,
    rateLimiter,
    providerPriority: expandProviderPriority(options.providerPriority, options.entries),
    strategy: options.strategy,
  });
  const adapters = buildAdapters(options, options.fetchImpl ?? null);
  const anonymousExaLimiter = new TokenBucketLimiter({
    capacity: ANONYMOUS_EXA_MAX_PER_SECOND,
    refillPerSec: ANONYMOUS_EXA_MAX_PER_SECOND,
  });
  return { keyPool, scheduler, adapters, anonymousExaLimiter };
}

/** headers 对象的浅比较（值都是字符串）。 */
function sameHeaders(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every((key) => a[key] === b[key]);
}

/** entries 数组元素逐字段比较（KeySpec 的全部静态字段；运行时状态不参与）。 */
function sameEntry(x, y) {
  return x === y || (
    x.id === y.id
    && x.provider === y.provider
    && x.credentialRef === y.credentialRef
    && x.rpm === y.rpm
    && x.anonymous === y.anonymous
    && x.adapter === y.adapter
    && x.label === y.label
    && x.baseURL === y.baseURL
    && sameHeaders(x.headers, y.headers)
    && (x.remark ?? undefined) === (y.remark ?? undefined)
  );
}

/**
 * 判断两份 options 是否描述同一个 key 池（决定 pool 缓存是否复用）。
 * 浅比较：五元组 + entries 逐项，O(n) 且无 JSON 序列化开销。
 */
function samePoolOptions(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (a.strategy !== b.strategy
    || a.allowedFails !== b.allowedFails
    || a.cooldownMs !== b.cooldownMs
    || a.retryAfterFallbackMs !== b.retryAfterFallbackMs) return false;
  const pa = a.providerPriority ?? [];
  const pb = b.providerPriority ?? [];
  if (pa.length !== pb.length || pa.some((v, i) => v !== pb[i])) return false;
  const ea = a.entries ?? [];
  const eb = b.entries ?? [];
  if (ea.length !== eb.length) return false;
  if (!ea.every((entry, i) => sameEntry(entry, eb[i]))) return false;
  const ca = a.adapterConfigs ?? {};
  const cb = b.adapterConfigs ?? {};
  const ka = Object.keys(ca);
  if (ka.length !== Object.keys(cb).length) return false;
  return ka.every((key) => {
    const x = ca[key];
    const y = cb[key];
    return x != null && y != null
      && x.kind === y.kind
      && x.baseURL === y.baseURL
      && sameHeaders(x.headers, y.headers);
  });
}

/**
 * 搜索池 provider。
 * `resolveOptions` 是 thunk：每次 search 取一次最新 section，避免一次搜索混用两个 section。
 */
export class SearchPoolProvider {
  /**
   * @param {() => object} resolveOptions 每次搜索取最新配置快照。
   * @param {{ logUsage?: (snapshot: object|null, diagnostic: string) => void }} [options]
   *   额度快照的观测出口（0.1.7 起 settings 不再承载运行时状态，快照只进日志）。
   */
  constructor(resolveOptions, options = {}) {
    this.resolveOptions = resolveOptions;
    this.logUsage = options.logUsage;
    /** 测试注入：传给 Tavily 适配器的 fetchImpl（缺省 null = 适配器用全局 fetch）。 */
    this._fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
    this.id = SEARCH_POOL_PROVIDER_ID;
    /** 禁用态的官方委托（由 takeover 注入）；返回 null 表示没有可用的官方实现。 */
    this._resolveDelegate = typeof options.delegate === 'function' ? options.delegate : null;
    this._poolCache = null;
    /** 上一次建池时的 options 引用（配合 samePoolOptions 决定复用）。 */
    this._poolOptions = null;
    this._usageCache = null;
    this._usageRefreshPromise = null;
    this._quotaExhaustedRefs = new Set();
    this._disposed = false;
    /** 每个凭据 ref 在 10 分钟滚动窗口内的查额请求时间戳（含失败与手动刷新）。 */
    this._usageRequestHistory = new Map();
    /** 某 ref 触发 429 后的冷却截止时间（ms 时间戳）；冷却期内不再发请求。 */
    this._usageCooldownUntil = new Map();
    /** 最近一次额度刷新状态，供用量页解释 partial/限流原因而不抹掉旧数据。 */
    this._usageLastReport = null;
    /** 独立定时刷新句柄（递归 setTimeout，间隔 = usageCacheMs，受预算/冷却约束）。 */
    this._usageTimerSession = null;
  }

  /**
   * 设置禁用态委托解析器（takeover 在构造后注入；也可在测试中直接调用）。
   * @param {(() => { search: Function, available: Function } | null) | null} resolve
   */
  setDelegate(resolve) {
    this._resolveDelegate = typeof resolve === 'function' ? resolve : null;
  }

  /** 本地可用性检查：启用时看 key 池；禁用时看官方委托（都不发网络）。 */
  available() {
    if (this._disposed) return false;
    const options = this.resolveOptions();
    if (options.enabled === false || options.searchEnabled === false) {
      const delegate = this._resolveDelegate?.();
      return delegate != null && delegate.available() === true;
    }
    return options.searchAvailable ?? options.available;
  }

  /** `WebSearchProvider.ready`：与 available 同义的本地检查，供 DSH 0.3.0 的工具就绪门使用。 */
  ready() {
    return this.available();
  }

  /**
   * fetch 的本地可用性检查。fetch 只接了 Tavily Extract：
   * 池里至少有一个 Tavily entry 才算可用（Exa-only 池对 fetch 不可用）。
   */
  fetchAvailable() {
    if (this._disposed) return false;
    const options = this.resolveOptions();
    if (options.enabled === false) {
      const delegate = this._resolveDelegate?.();
      return delegate != null && delegate.available() === true;
    }
    return options.available === true
      && (options.entries ?? []).some((entry) => entry.provider === PROVIDER_TAVILY);
  }

  /** 配置快照变化时重建 pool，否则复用（保留冷却/令牌状态）。 */
  _getPool(options) {
    if (this._poolCache != null && samePoolOptions(this._poolOptions, options)) return this._poolCache;
    // fetchImpl 是构造期注入（测试用），不属于池快照比较面；合并后传入建池。
    this._poolCache = buildPool(this._fetchImpl != null ? { ...options, fetchImpl: this._fetchImpl } : options);
    this._poolOptions = options;
    return this._poolCache;
  }

  /**
   * 刷新全部（按 credentialRef 去重后的）Tavily key 额度快照（单飞）。
   * 只由独立定时器或手动「刷新全部」触发，搜索/抓取路径绝不调用。
   */
  refreshUsage(options) {
    if (this._usageRefreshPromise != null) return this._usageRefreshPromise;
    const run = this._performUsageRefresh(options)
      .catch((error) => {
        options.recordRequest?.({ provider: PROVIDER_TAVILY, keyId: '*', ok: false, code: 'USAGE_REFRESH_FAILED', message: String(error?.message ?? error) });
        return this._usageCache;
      })
      .finally(() => {
        if (this._usageRefreshPromise === run) this._usageRefreshPromise = null;
      });
    this._usageRefreshPromise = run;
    return run;
  }

  /** 该 ref 当前是否处于 429 冷却期。 */
  isUsageCoolingDown(ref, now = Date.now()) {
    const until = this._usageCooldownUntil.get(ref);
    if (until == null || now >= until) {
      if (until != null) this._usageCooldownUntil.delete(ref);
      return false;
    }
    return true;
  }

  /** 窗口内剩余预算是否充足（不记账）。 */
  canRequestUsage(ref, now = Date.now()) {
    if (this.isUsageCoolingDown(ref, now)) return false;
    const history = (this._usageRequestHistory.get(ref) ?? []).filter((ts) => now - ts < USAGE_RATE_WINDOW_MS);
    return history.length < USAGE_MAX_REQUESTS_PER_WINDOW;
  }

  /** 最早腾出预算窗口名额的时间戳；窗口未满返回 0。 */
  _usageBudgetResumeAt(ref, now = Date.now()) {
    const history = (this._usageRequestHistory.get(ref) ?? [])
      .filter((ts) => now - ts < USAGE_RATE_WINDOW_MS)
      .sort((a, b) => a - b);
    if (history.length < USAGE_MAX_REQUESTS_PER_WINDOW) return 0;
    return history[0] + USAGE_RATE_WINDOW_MS;
  }

  /** 某个 ref 下次可以真正发起请求的时间戳（立即可发则 <= now）。 */
  _nextUsageEligibleAt(ref, now = Date.now()) {
    const cooldownUntil = this._usageCooldownUntil.get(ref) ?? 0;
    const cooldownReadyAt = cooldownUntil > now ? cooldownUntil : 0;
    const budgetReadyAt = this._usageBudgetResumeAt(ref, now);
    return Math.max(cooldownReadyAt, budgetReadyAt);
  }

  _recordUsageRequest(ref, now = Date.now()) {
    const history = (this._usageRequestHistory.get(ref) ?? []).filter((ts) => now - ts < USAGE_RATE_WINDOW_MS);
    history.push(now);
    this._usageRequestHistory.set(ref, history);
  }

  /** 按 ref 去重收集当前配置中的 Tavily 凭据条目（同一凭据配多条 entry 也只查一次）。 */
  _tavilyUsageTargets(options) {
    const seen = new Set();
    const targets = [];
    for (const entry of options.entries ?? []) {
      if (entry.provider !== PROVIDER_TAVILY || entry.credentialRef == null) continue;
      const ref = String(entry.credentialRef);
      if (seen.has(ref)) continue;
      seen.add(ref);
      targets.push({ entry, ref });
    }
    return targets;
  }

  /** 当前全部目标中「最早」可发起新请求的时刻（供定时器排期与 UI 倒计时同源使用）。 */
  _earliestUsageResumeAt(targets, now = Date.now()) {
    let earliest = Infinity;
    for (const { ref } of targets) {
      const ready = this._nextUsageEligibleAt(ref, now);
      if (ready < earliest) earliest = ready;
    }
    return earliest === Infinity ? 0 : earliest;
  }

  /**
   * 额度刷新实现（15s 总超时）：
   * - 先查凭据再记预算：未发出 HTTP（凭据缺失/resolveKey 异常）不消耗预算，也不删旧快照；
   * - 真正调用 adapter.getUsage 前才 _recordUsageRequest；
   * - 429 按 Retry-After（至少 65s）冷却；失败/保护性跳过的 key 若已有历史成功值则保留数值；
   * - 保护性跳过（预算/冷却）且已有快照的 key 不视为故障（不写入 hardFailedRefs）。
   */
  async _performUsageRefresh(options) {
    const targets = this._tavilyUsageTargets(options);
    const prevCache = this._usageCache;
    const prevByRef = prevCache?.byRef instanceof Map ? prevCache.byRef : new Map();
    const byRef = new Map(prevByRef);
    const failedRefs = new Set();
    const hardFailedRefs = new Set();
    const errors = [];
    const skipNotes = [];
    let rateLimited = false;

    if (targets.length === 0) {
      this._usageCache = { fetchedAt: Date.now(), lastAttemptAt: Date.now(), byRef: new Map(), failedRefs: new Set(), hardFailedRefs: new Set() };
      this._usageLastReport = { rateLimited: false, retryAt: null, message: null };
      this._recoverQuota(options, this._getPool(options));
      this._logUsage({ updatedAt: Date.now(), totalUsed: 0, totalLimit: 0, keys: [] }, '没有可查询的 Tavily key');
      return { updatedAt: Date.now(), totalUsed: 0, totalLimit: 0, keys: [] };
    }

    const now = Date.now();
    const runnable = [];
    for (const { entry, ref } of targets) {
      if (this.isUsageCoolingDown(ref, now)) {
        skipNotes.push(`${ref}: 429 冷却中`);
        continue;
      }
      if (!this.canRequestUsage(ref, now)) {
        skipNotes.push(`${ref}: 已达 10 分钟安全预算上限`);
        continue;
      }
      let apiKey;
      try {
        apiKey = await options.resolveKey(entry, undefined);
      } catch (error) {
        apiKey = null;
        errors.push(`${ref}: 凭据解析异常 (${String(error?.message ?? error)})`);
      }
      if (apiKey == null || apiKey === '') {
        if (!errors.some((m) => m.startsWith(ref + ':'))) errors.push(`${ref}: 未配置凭据`);
        failedRefs.add(ref);
        hardFailedRefs.add(ref);
        continue;
      }
      runnable.push({ entry, ref, apiKey });
    }

    // 只对真正准备发起 HTTP 的 key 扣预算（同步记账，无 TOCTOU 间隙）。
    for (const { ref } of runnable) this._recordUsageRequest(ref, now);

    const adapter = new TavilyAdapter({
      retryAfterFallbackMs: options.retryAfterFallbackMs,
      ...(this._fetchImpl != null ? { fetchImpl: this._fetchImpl } : {}),
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), USAGE_REFRESH_TIMEOUT_MS);
    try {
      await Promise.all(runnable.map(async ({ entry, ref, apiKey }) => {
        try {
          const usage = await adapter.getUsage(apiKey, controller.signal);
          byRef.set(ref, { ...usage, ref });
        } catch (error) {
          failedRefs.add(ref);
          hardFailedRefs.add(ref);
          if (controller.signal.aborted === true) {
            errors.push(`${ref}: 刷新超时`);
            return;
          }
          if (error?.code === 'RATE_LIMIT' || error?.status === 429 || error instanceof RateLimitError) {
            rateLimited = true;
            const cooldownMs = Math.max(USAGE_RATE_LIMIT_COOLDOWN_MS, Number(error?.retryAfterMs) || 0);
            const retryAt = Date.now() + cooldownMs;
            const prevCooldown = this._usageCooldownUntil.get(ref) ?? 0;
            if (retryAt > prevCooldown) this._usageCooldownUntil.set(ref, retryAt);
            errors.push(`${ref}: 额度接口限流(HTTP 429)，${Math.ceil(cooldownMs / 1000)}秒后重试`);
            options.recordRequest?.({
              provider: entry.provider,
              keyId: entry.id,
              ok: false,
              code: 'USAGE_RATE_LIMITED',
              message: String(error?.message ?? error),
            });
            return;
          }
          errors.push(`${ref}: ${String(error?.message ?? error)}`);
          options.recordRequest?.({
            provider: entry.provider,
            keyId: entry.id,
            ok: false,
            code: 'USAGE_QUERY_FAILED',
            message: String(error?.message ?? error),
          });
        }
      }));
    } finally {
      clearTimeout(timeout);
    }

    // 清理已从配置中移除的凭据；保留仍在配置中但本轮失败/跳过的 key 的旧数据。
    const activeRefs = new Set(targets.map((t) => t.ref));
    for (const ref of [...byRef.keys()]) {
      if (!activeRefs.has(ref)) byRef.delete(ref);
    }
    let totalUsed = 0;
    let totalLimit = 0;
    let hasLimit = false;
    for (const item of byRef.values()) {
      if (item.limit != null) {
        hasLimit = true;
        totalUsed += item.used ?? 0;
        totalLimit += item.limit;
      }
    }

    const lastNow = Date.now();
    const retryAt = this._earliestUsageResumeAt(targets, lastNow);
    this._usageLastReport = {
      rateLimited,
      retryAt: retryAt > lastNow ? retryAt : null,
      message: errors.length > 0
        ? errors.join('；')
        : (skipNotes.length > 0 ? '安全限频保护中（当前显示已有额度快照）：' + skipNotes.join('；') : null),
    };

    const snapshot = {
      updatedAt: lastNow,
      totalUsed,
      totalLimit: hasLimit ? totalLimit : 0,
      keys: [...byRef.values()].map((usage) => ({
        ref: usage.ref,
        used: usage.used,
        limit: usage.limit ?? 0,
        remaining: usage.remaining ?? -1,
        plan: usage.plan,
      })),
    };
    const anySucceededThisRound = runnable.some(({ ref }) => byRef.has(ref) && !failedRefs.has(ref));
    this._usageCache = {
      fetchedAt: anySucceededThisRound ? lastNow : (prevCache?.fetchedAt ?? lastNow),
      lastAttemptAt: lastNow,
      byRef,
      failedRefs: new Set(failedRefs),
      hardFailedRefs,
    };
    this._recoverQuota(options, this._getPool(options));
    const diagnostic = errors.length > 0
      ? 'Tavily 额度刷新部分失败: ' + errors.join('; ')
      : (skipNotes.length > 0 ? 'Tavily 额度刷新安全跳过: ' + skipNotes.join('; ') : '');
    this._logUsage(snapshot, diagnostic);
    return snapshot;
  }

  /**
   * 启动独立的额度定时刷新循环（0.10.2 起与搜索/抓取完全解耦）。
   * 每次调用生成独立会话对象（session）；重启或 dispose 时旧会话被标记 cancelled，
   * 即便旧 tick 正处于 await 中，返回后也会立即退出而不会再排期（杜绝双定时器链与孤儿定时器）。
   */
  startUsageTimer(getOptions, deps = {}) {
    this.stopUsageTimer();
    if (this._disposed) return;
    const session = { cancelled: false, timer: null, clearTimer: deps.clearTimer ?? ((t) => clearTimeout(t)) };
    this._usageTimerSession = session;
    const setTimer = deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });

    const schedule = (delay) => {
      if (session.cancelled || this._disposed) return;
      session.timer = setTimer(runTick, delay);
    };
    const runTick = () => {
      if (session.cancelled || this._disposed) return Promise.resolve();
      return (async () => {
        try {
          await this.refreshUsage(getOptions());
        } catch (error) {
          getOptions()?.recordRequest?.({
            provider: PROVIDER_TAVILY,
            keyId: '*',
            ok: false,
            code: 'USAGE_TIMER_FAILED',
            message: String(error?.message ?? error),
          });
        }
        if (session.cancelled || this._disposed) return;
        const opts = getOptions();
        const interval = normalizeUsageCacheMs(opts?.usageCacheMs);
        const now = Date.now();
        const targets = this._tavilyUsageTargets(opts ?? {});
        const earliest = this._earliestUsageResumeAt(targets, now);
        const delay = earliest > now ? Math.min(interval, Math.max(1_000, earliest - now)) : interval;
        schedule(delay);
      })();
    };
    if (deps.immediate === false) schedule(normalizeUsageCacheMs(getOptions()?.usageCacheMs));
    else void runTick();
  }

  stopUsageTimer() {
    const session = this._usageTimerSession;
    if (session) {
      session.cancelled = true;
      if (session.timer != null) session.clearTimer(session.timer);
      session.timer = null;
      this._usageTimerSession = null;
    }
  }

  /**
   * 额度恢复后，在调度器选中 entry 前解除长冷却，否则 acquire 会一直跳过该 key。
   */
  _recoverQuota(options, pool) {
    if (this._quotaExhaustedRefs.size === 0 || this._usageCache == null) return;
    for (const ref of [...this._quotaExhaustedRefs]) {
      const usage = this._usageCache.byRef.get(ref);
      if (usage == null || usage.remaining == null || usage.remaining < options.quotaReserveCredits) continue;
      const entry = pool.keyPool.entryByRef(ref);
      if (entry != null) pool.scheduler.clearCooldown(entry);
      this._quotaExhaustedRefs.delete(ref);
    }
  }

  _logUsage(snapshot, diagnostic = '') {
    if (this.logUsage == null || snapshot == null) return;
    try {
      this.logUsage(snapshot, diagnostic);
    } catch (error) {
      this.resolveOptions()?.recordRequest?.({ provider: PROVIDER_TAVILY, keyId: '*', ok: false, code: 'USAGE_LOG_FAILED', message: String(error?.message ?? error) });
    }
  }

  /** 插件卸载时释放缓存状态；此后搜索直接判定不可用（配合 index.js 的 dispose）。 */
  dispose() {
    this._disposed = true;
    this.stopUsageTimer();
    this._poolCache = null;
    this._poolOptions = null;
    this._usageCache = null;
    this._usageRequestHistory.clear();
    this._usageCooldownUntil.clear();
  }

  /**
   * Tavily 额度门禁（search 与 fetch 共用）：剩余额度不够下一次使用时进入长冷却；
   * 额度刷新恢复后自动解除。返回 null 表示放行；否则返回已记录的 RateLimitError，
   * 调用方按 key 失败处理并换下一个。
   */
  _quotaGate(entry, apiKey, options, pool) {
    if (entry.provider !== PROVIDER_TAVILY || apiKey == null || entry.credentialRef == null) return null;
    const usage = this._usageCache?.byRef.get(entry.credentialRef);
    if (usage != null && usage.remaining != null && usage.remaining < options.quotaReserveCredits) {
      pool.scheduler.recordRateLimit(entry, options.quotaExhaustedCooldownMs);
      this._quotaExhaustedRefs.add(entry.credentialRef);
      options.recordRequest?.({
        provider: entry.provider,
        keyId: entry.id,
        ok: false,
        code: 'QUOTA_EXHAUSTED',
        remaining: usage.remaining,
      });
      return new RateLimitError('Web quota exhausted', options.quotaExhaustedCooldownMs);
    }
    if (this._quotaExhaustedRefs.has(entry.credentialRef)
        && usage != null && usage.remaining != null && usage.remaining >= options.quotaReserveCredits) {
      pool.scheduler.clearCooldown(entry);
      this._quotaExhaustedRefs.delete(entry.credentialRef);
    }
    return null;
  }

  /**
   * 抓取一个 URL（`ctx.web.fetch` 的池实现）。禁用态委托官方 fetch provider；
   * 启用态走 key 池调度，与搜索共用限流、熔断与额度门禁。
   *
   * fetch 只有 Tavily 适配（Exa 的 /contents 未接）：调度时跳过非 Tavily entry，
   * 池里没有可用 Tavily key 时返回不可用错误（不回退官方，语义与搜索一致）。
   * @param {{ url: string }} request
   * @param {AbortSignal} [signal]
   * @returns {Promise<import('../core/constants.js').WebFetchResult>}
   */
  async fetch(request, signal) {
    if (this._disposed) {
      throw new WebError('Web fetch is unavailable: the fetch provider has been disposed', 'WEB_PROVIDER_UNAVAILABLE');
    }
    // 禁用态：委托官方 fetch provider（保持插件关闭时 web.fetch 走原实现）。
    if (this.resolveOptions().enabled === false) {
      const delegate = this._resolveDelegate?.();
      if (delegate == null || typeof delegate.fetch !== 'function') {
        throw new WebError('Web fetch is unavailable: no fetch provider is configured', 'WEB_PROVIDER_UNAVAILABLE');
      }
      return delegate.fetch(request, signal);
    }
    try {
      return await this._fetch(request, signal);
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) {
        throw new WebError('Web fetch was aborted', 'WEB_ABORTED', { cause: error });
      }
      if (error instanceof WebError) throw error;
      throw new WebError(`Web fetch failed: ${String(error?.message ?? error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
    }
  }

  /** fetch 的池调度实现（结构对齐 `_search`，但没有 query 意图与 Exa 路径）。 */
  async _fetch(request, signal) {
    const options = this.resolveOptions();
    if (!options.available) {
      throw new WebError('Web fetch is not configured: add at least one Tavily search key', 'WEB_PROVIDER_CREDENTIAL_MISSING');
    }
    const url = request?.url;
    if (typeof url !== 'string' || url.trim().length === 0) {
      throw new WebError('Web fetch requires a URL', 'WEB_INVALID_URL');
    }
    const urlCheck = validateExternalFetchUrl(url);
    if (!urlCheck.ok) {
      throw new WebError(urlCheck.message, urlCheck.code);
    }
    const parsed = urlCheck.url;

    const pool = this._getPool(options);
    const maxAttempts = pool.keyPool.totalKeys;
    const tried = new Set();
    const timeoutMs = options.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs;
    let lastError = null;

    // 0.10.2 起额度刷新完全独立化：抓取只读已有额度快照做门禁，绝不触发 /usage 请求。
    if (pool.adapters[PROVIDER_TAVILY] != null) {
      this._recoverQuota(options, pool);
    }

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      throwIfAborted(signal);
      const entry = pool.scheduler.acquire(tried);
      if (entry == null) break;
      tried.add(entry.id);

      // fetch 只有 Tavily 适配；Exa entry 直接跳过（不算「已试」，避免无谓消耗尝试数）。
      if (entry.provider !== PROVIDER_TAVILY) continue;

      let apiKey;
      try {
        apiKey = await options.resolveKey(entry, signal);
      } catch (error) {
        if (signal?.aborted === true || isAbortError(error)) throw error;
        pool.scheduler.recordError(entry);
        options.recordRequest?.({ provider: entry.provider, keyId: entry.id, ok: false, code: 'KEY_RESOLVE_FAILED', message: String(error?.message ?? error) });
        if (lastError == null || lastError.code === 'WEB_PROVIDER_CREDENTIAL_MISSING') lastError = error;
        continue;
      }
      if (apiKey == null) {
        pool.scheduler.recordError(entry);
        options.recordRequest?.({ provider: entry.provider, keyId: entry.id, ok: false, code: 'CREDENTIAL_MISSING' });
        if (lastError == null || lastError.code === 'WEB_PROVIDER_CREDENTIAL_MISSING') {
          lastError = new WebError('Web fetch is not configured: a Tavily key is missing', 'WEB_PROVIDER_CREDENTIAL_MISSING');
        }
        continue;
      }

      const quotaError = this._quotaGate(entry, apiKey, options, pool);
      if (quotaError != null) {
        if (lastError == null || lastError.code === 'WEB_PROVIDER_CREDENTIAL_MISSING') lastError = quotaError;
        continue;
      }

      let guard = null;
      try {
        guard = withTimeout(signal, timeoutMs);
        const extracted = await pool.adapters[PROVIDER_TAVILY].extract({
          url,
          apiKey,
          signal: guard.signal,
          extractDepth: options.tavilyParams?.fetchDepth,
          format: options.tavilyParams?.fetchFormat,
        });
        const result = sanitizeFetchResult(extracted);
        if (!isSameOriginUrl(parsed, result.url)) {
          let finalOrigin = 'an invalid URL';
          try { finalOrigin = new URL(result.url).origin; } catch { /* keep neutral placeholder */ }
          throw new WebError(
            `cross-origin redirect to ${finalOrigin} is not followed automatically; retry against that URL directly`,
            'WEB_REDIRECT_BLOCKED',
          );
        }
        pool.scheduler.recordSuccess(entry);
        options.recordRequest?.({ provider: entry.provider, keyId: entry.id, ok: true, code: 'OK' });
        return result;
      } catch (error) {
        const timedOut = guard != null && guard.timedOut() && signal?.aborted !== true;
        if (!timedOut && (signal?.aborted === true || isAbortError(error))) throw error;
        if (error instanceof WebError) throw error;
        if (timedOut) {
          pool.scheduler.recordError(entry);
          options.recordRequest?.({
            provider: entry.provider,
            keyId: entry.id,
            ok: false,
            code: 'TIMEOUT',
            message: `request timed out after ${timeoutMs}ms`,
          });
          if (lastError == null || lastError.code === 'WEB_PROVIDER_CREDENTIAL_MISSING') {
            lastError = new ProviderHttpError(`Web fetch request timed out after ${timeoutMs}ms`, 0, { cause: error });
          }
          continue;
        }
        if (error instanceof RateLimitError) {
          pool.scheduler.recordRateLimit(entry, error.retryAfterMs);
          options.recordRequest?.({
            provider: entry.provider,
            keyId: entry.id,
            ok: false,
            code: 'RATE_LIMIT',
            retryAfterMs: error.retryAfterMs,
          });
        } else {
          pool.scheduler.recordError(entry);
          options.recordRequest?.({
            provider: entry.provider,
            keyId: entry.id,
            ok: false,
            code: 'ERROR',
            message: String(error?.message ?? error),
          });
        }
        if (lastError == null || lastError.code === 'WEB_PROVIDER_CREDENTIAL_MISSING') lastError = error;
      } finally {
        guard?.cleanup();
      }
    }

    if (lastError != null) {
      if (lastError instanceof RateLimitError) {
        throw new WebError(
          `Web fetch failed: rate limited (retry after ${lastError.retryAfterMs}ms)`,
          'WEB_PROVIDER_ERROR',
          { cause: lastError },
        );
      }
      if (lastError instanceof WebError) throw lastError;
      throw new WebError('Web fetch failed: the fetch provider returned an error', 'WEB_PROVIDER_ERROR', { cause: lastError });
    }
    throw new WebError('Web fetch is temporarily unavailable: no usable Tavily key (cooling down or rate limited)', 'WEB_PROVIDER_UNAVAILABLE');
  }

  async search(request, signal) {
    if (this._disposed) {
      throw new WebError('Web search is unavailable: the search provider has been disposed', 'WEB_PROVIDER_UNAVAILABLE');
    }
    // 禁用态：总开关或搜索开关关闭时委托官方 provider（保持 searchProvider: search-pool 的 profile 仍可用）。
    const options = this.resolveOptions();
    if (options.enabled === false || options.searchEnabled === false) {
      const delegate = this._resolveDelegate?.();
      if (delegate == null) {
        throw new WebError('Web search is unavailable: no search provider is configured', 'WEB_PROVIDER_UNAVAILABLE');
      }
      return delegate.search(request, signal);
    }
    try {
      return sanitizeSearchResult(await this._search(request, signal));
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) {
        throw new WebError('Web search was aborted', 'WEB_ABORTED', { cause: error });
      }
      if (error instanceof WebError) throw error;
      throw new WebError(`Web search failed: ${String(error?.message ?? error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
    }
  }

  async _search(request, signal) {
    const options = this.resolveOptions();
    if (options.searchAvailable === false) {
      throw new WebError('Web search is disabled', 'WEB_PROVIDER_UNAVAILABLE');
    }
    if (!options.available) {
      throw new WebError('Web search is not configured: add at least one search key', 'WEB_PROVIDER_CREDENTIAL_MISSING');
    }
    const pool = this._getPool(options);
    // 单次搜索内每个 entry 至多尝试一次：试过就进 tried，后续 acquire 跳过。
    // maxAttempts 只是上界（acquire 返回 null 会更早结束），避免同一 key 被重复重试
    // 把重试次数用光，导致健康 key / 下一个供应商根本没被尝试。
    const maxAttempts = pool.keyPool.totalKeys;
    const tried = new Set();
    const timeoutMs = options.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs;

    // 0.10.2 起额度刷新完全独立化：搜索只读定时器/手动维护的额度快照做门禁，
    // 绝不因搜索或缓存过期触发 /usage 请求；完全无缓存时闸门先放行，靠上游错误兜底。
    if (pool.adapters[PROVIDER_TAVILY] != null) {
      this._recoverQuota(options, pool);
    }

    // 解析 query 意图 + 供应商高级参数（auto 模式结合 query 语义落定）。
    const intent = parseQueryIntent(request.query);
    const paramsByProvider = {};
    const adapterConfigs = options.adapterConfigs ?? {
      [PROVIDER_TAVILY]: { kind: PROVIDER_TAVILY, params: options.tavilyParams },
      [PROVIDER_EXA]: { kind: PROVIDER_EXA, params: options.exaParams },
    };
    for (const [provider, cfg] of Object.entries(adapterConfigs)) {
      if (cfg?.kind === PROVIDER_TAVILY) {
        paramsByProvider[provider] = resolveTavilyParams(cfg.params ?? options.tavilyParams ?? {}, intent);
      } else if (cfg?.kind === PROVIDER_EXA) {
        paramsByProvider[provider] = resolveExaParams(cfg.params ?? options.exaParams ?? {}, intent);
      } else {
        paramsByProvider[provider] = cfg?.params ?? {};
      }
    }

    let lastError = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      throwIfAborted(signal);
      const entry = pool.scheduler.acquire(tried);
      if (entry == null) break;
      // 先登记再走凭据/闸门：这些分支失败的 entry 也算「本次搜索已试」，不再重复选中。
      tried.add(entry.id);

      let apiKey;
      try {
        apiKey = await options.resolveKey(entry, signal);
      } catch (error) {
        // 凭据解析本身抛错（如启动环境服务故障）：按 key 失败处理并换下一个，不让整个搜索中断。
        if (signal?.aborted === true || isAbortError(error)) throw error;
        pool.scheduler.recordError(entry);
        options.recordRequest?.({ provider: entry.provider, keyId: entry.id, ok: false, code: 'KEY_RESOLVE_FAILED', message: String(error?.message ?? error) });
        if (lastError == null || lastError.code === 'WEB_PROVIDER_CREDENTIAL_MISSING') {
          lastError = error;
        }
        continue;
      }
      const adapter = pool.adapters[entry.provider];
      if (apiKey == null && !(adapter != null && adapter.supportsAnonymous === true)) {
        // 凭据缺失：记一次失败（触发熔断冷却，避免反复空试）。
        pool.scheduler.recordError(entry);
        options.recordRequest?.({ provider: entry.provider, keyId: entry.id, ok: false, code: 'CREDENTIAL_MISSING' });
        if (lastError == null || lastError.code === 'WEB_PROVIDER_CREDENTIAL_MISSING') {
          lastError = new WebError('Web search is not configured: a search key is missing', 'WEB_PROVIDER_CREDENTIAL_MISSING');
        }
        continue;
      }

      // Exa 匿名免费层是共享配额：所有匿名 Exa 搜索共用一个 1 次/秒的硬限流桶。
      if (entry.provider === PROVIDER_EXA && apiKey == null
          && !pool.anonymousExaLimiter.tryAcquire(ANONYMOUS_EXA_LIMITER_KEY, Date.now())) {
        pool.scheduler.recordRateLimit(entry, ANONYMOUS_EXA_COOLDOWN_MS);
        options.recordRequest?.({ provider: entry.provider, keyId: entry.id, ok: false, code: 'RATE_LIMIT', retryAfterMs: ANONYMOUS_EXA_COOLDOWN_MS });
        if (lastError == null || lastError.code === 'WEB_PROVIDER_CREDENTIAL_MISSING') {
          lastError = new RateLimitError('Exa anonymous free layer allows 1 request per second', ANONYMOUS_EXA_COOLDOWN_MS);
        }
        continue;
      }

      // Tavily 额度检查：剩余额度不够下一次使用时进入长冷却；额度刷新恢复后自动解除。
      const quotaError = this._quotaGate(entry, apiKey, options, pool);
      if (quotaError != null) {
        if (lastError == null || lastError.code === 'WEB_PROVIDER_CREDENTIAL_MISSING') lastError = quotaError;
        continue;
      }

      let guard = null;
      try {
        // per-attempt 超时：外部 signal 与内部定时器组合；超时按 key 失败处理并换 key，
        // 外部取消原样重抛（终止整个搜索）。
        guard = withTimeout(signal, timeoutMs);
        const result = await adapter.search({
          query: request.query,
          apiKey,
          maxResults: request.maxResults,
          signal: guard.signal,
          ...(paramsByProvider[entry.provider] ?? {}),
        });
        pool.scheduler.recordSuccess(entry);
        options.recordRequest?.({ provider: entry.provider, keyId: entry.id, ok: true, code: 'OK' });
        return result;
      } catch (error) {
        const timedOut = guard != null && guard.timedOut() && signal?.aborted !== true;
        if (!timedOut && (signal?.aborted === true || isAbortError(error))) throw error;
        if (timedOut) {
          pool.scheduler.recordError(entry);
          options.recordRequest?.({
            provider: entry.provider,
            keyId: entry.id,
            ok: false,
            code: 'TIMEOUT',
            message: `request timed out after ${timeoutMs}ms`,
          });
          if (lastError == null || lastError.code === 'WEB_PROVIDER_CREDENTIAL_MISSING') {
            lastError = new ProviderHttpError(`Web search request timed out after ${timeoutMs}ms`, 0, { cause: error });
          }
          continue;
        }
        if (error instanceof RateLimitError) {
          pool.scheduler.recordRateLimit(entry, error.retryAfterMs);
          options.recordRequest?.({
            provider: entry.provider,
            keyId: entry.id,
            ok: false,
            code: 'RATE_LIMIT',
            retryAfterMs: error.retryAfterMs,
          });
        } else {
          pool.scheduler.recordError(entry);
          options.recordRequest?.({
            provider: entry.provider,
            keyId: entry.id,
            ok: false,
            code: 'ERROR',
            message: String(error?.message ?? error),
          });
        }
        if (lastError == null || lastError.code === 'WEB_PROVIDER_CREDENTIAL_MISSING') lastError = error;
      } finally {
        guard?.cleanup();
      }
    }

    if (lastError != null) {
      // 外层只认 WebError 的 code 集合；模型可见文本保持中性，供应商/端点细节只留在 cause 与日志。
      if (lastError instanceof RateLimitError) {
        throw new WebError(
          `Web search failed: rate limited (retry after ${lastError.retryAfterMs}ms)`,
          'WEB_PROVIDER_ERROR',
          { cause: lastError },
        );
      }
      if (lastError instanceof WebError) throw lastError;
      throw new WebError('Web search failed: the search provider returned an error', 'WEB_PROVIDER_ERROR', { cause: lastError });
    }
    throw new WebError('Web search is temporarily unavailable: no usable search key (cooling down or rate limited)', 'WEB_PROVIDER_UNAVAILABLE');
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted === true) throw new DOMException('Web search aborted', 'AbortError');
}
