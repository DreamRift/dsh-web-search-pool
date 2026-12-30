/**
 * 用量聚合：把各供应商的额度快照与本地请求计数收拢成设置页可直接渲染的结构。
 *
 * - Tavily：复用 `SearchPoolProvider.refreshUsage` / `_usageCache`（GET https://api.tavily.com/usage
 *   的解析、单飞与超时都在 provider/适配器里，不在这里重复实现）。
 * - Serper：GET https://google.serper.dev/account（X-API-KEY）。
 * - Firecrawl：GET https://api.firecrawl.dev/v1/team/credit-usage（Bearer）。
 * - 其余供应商没有公开额度接口：`status: 'unsupported'`、`queryable: false`，只保留本地请求计数。
 *
 * 所有远程查询都按 key 并行并有单请求超时；失败只影响该 key（partial/error），不抛出到路由层。
 * @module dsh-web-search-pool/usage
 */

import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials';
import { PROVIDER_TAVILY, DEFAULTS, USER_AGENT } from '../core/constants.js';

/** 供应商展示名（未知 id 回退为 id 本身）。 */
export const PROVIDER_LABELS = Object.freeze({
  tavily: 'Tavily',
  exa: 'Exa',
  brave: 'Brave Search',
  serper: 'Serper',
  searxng: 'SearXNG',
  firecrawl: 'Firecrawl',
});

const USAGE_TIMEOUT_MS = 10_000;
const UNSUPPORTED_MESSAGE = '该供应商不提供额度查询接口，仅统计本地请求';

/** 可直接远程查额的供应商（Tavily 走 provider.refreshUsage，不在此表）。 */
const ENDPOINTS = {
  serper: {
    url: 'https://google.serper.dev/account',
    headers: (apiKey) => ({ 'X-API-KEY': apiKey }),
    parse: parseSerperUsage,
  },
  firecrawl: {
    // v1 是任务约定的主端点；若上游已退役（404/410）则回退 v2（响应字段为 camelCase，解析已兼容）。
    urls: [
      'https://api.firecrawl.dev/v1/team/credit-usage',
      'https://api.firecrawl.dev/v2/team/credit-usage',
    ],
    headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
    parse: parseFirecrawlUsage,
  },
};

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function firstNumber(...values) {
  for (const value of values) {
    const number = finiteNumber(value);
    if (number != null) return number;
  }
  return null;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

/** 把 Unix 秒/毫秒或 ISO 时间字符串归一成毫秒时间戳；无法识别返回 null。 */
function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim() !== '') {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  return null;
}

function errorText(error) {
  return error && typeof error.message === 'string' && error.message !== '' ? error.message : String(error);
}

/** Serper GET /account → 额度快照。字段名按官方账号接口与常见别名防御式读取。 */
export function parseSerperUsage(body) {
  const data = body != null && typeof body === 'object' ? body : {};
  if (data.success === false && typeof data.error === 'string') throw new Error(data.error);
  const remaining = firstNumber(data.total_searches_left, data.plan_searches_left, data.credits, data.remaining_credits, data.remaining);
  const limit = firstNumber(data.searches_per_month, data.plan_limit, data.limit);
  let used = firstNumber(data.this_month_usage, data.used, data.monthly_usage);
  if (used == null && remaining != null && limit != null) used = Math.max(0, limit - remaining);
  if (used != null && remaining == null && limit != null) remaining = Math.max(0, limit - used);
  return {
    plan: firstString(data.plan_name, data.plan_id, data.plan),
    period: 'month',
    used,
    limit,
    remaining,
    resetAt: parseTimestamp(data.plan_renewal_date ?? data.renewal_date),
  };
}

/** Firecrawl GET /v1/team/credit-usage → 额度快照（兼容 snake_case 与 v2 的 camelCase）。 */
export function parseFirecrawlUsage(body) {
  const root = body != null && typeof body === 'object' ? body : {};
  if (root.success === false) throw new Error(firstString(root.error) ?? '额度接口返回失败');
  const data = root.data != null && typeof root.data === 'object' ? root.data : root;
  const remaining = firstNumber(data.remaining_credits, data.remainingCredits, data.remaining);
  const limit = firstNumber(data.plan_credits, data.planCredits, data.plan_limit);
  let used = firstNumber(data.used_credits, data.usedCredits, data.credits_used, data.used);
  if (used == null && remaining != null && limit != null) used = Math.max(0, limit - remaining);
  if (used != null && remaining == null && limit != null) remaining = Math.max(0, limit - used);
  return {
    plan: firstString(data.plan_name, data.planName, data.plan),
    period: 'billing-cycle',
    used,
    limit,
    remaining,
    resetAt: parseTimestamp(data.billing_period_end ?? data.billingPeriodEnd),
  };
}

/** 从供应商配置里收集有效的凭据引用（keys[].apiKeyEnv 与 custom[].credentialRef）。 */
function collectProviderRefs(bucket) {
  const refs = [];
  if (bucket == null || typeof bucket !== 'object') return refs;
  for (const key of Array.isArray(bucket.keys) ? bucket.keys : []) {
    if (key?.enabled === false) continue;
    const ref = key?.apiKeyEnv;
    if (isCredentialRefName(ref) && !refs.includes(ref)) refs.push(ref);
  }
  const single = bucket.credentialRef;
  if (typeof single === 'string' && isCredentialRefName(single) && !refs.includes(single)) refs.push(single);
  return refs;
}

/** 配置中出现的供应商 → { provider, label, refs }[]（按固定顺序，自定义来源在后）。 */
function configuredProviders(config) {
  const bucket = config?.providers ?? {};
  const list = [];
  const seen = new Set();
  for (const [provider, label] of Object.entries(PROVIDER_LABELS)) {
    const group = bucket[provider];
    const keys = Array.isArray(group?.keys) ? group.keys : [];
    const refs = collectProviderRefs(group);
    const hasEnabledKey = keys.some((key) => key?.enabled !== false);
    // SearXNG 必须有 baseURL 才可用：只配实例地址（无 keys）时运行期有匿名 entry；
    // 其余供应商看是否存在启用的 key。
    if (provider === 'searxng') {
      const baseURL = typeof group?.baseURL === 'string' ? group.baseURL.trim() : '';
      if (baseURL === '' || (!hasEnabledKey && keys.length > 0)) continue;
    } else if (!hasEnabledKey) {
      continue;
    }
    list.push({ provider, label, refs });
    seen.add(provider);
  }
  for (const item of Array.isArray(bucket.custom) ? bucket.custom : []) {
    const id = firstString(item?.id);
    if (id == null || item?.enabled === false) continue;
    const runtimeId = `custom:${id}`;
    if (seen.has(runtimeId)) continue;
    seen.add(runtimeId);
    list.push({
      provider: runtimeId,
      label: firstString(item?.label) ?? id,
      refs: typeof item?.credentialRef === 'string' && isCredentialRefName(item.credentialRef) ? [item.credentialRef] : [],
    });
  }
  return list;
}

/** 汇总若干 key 的额度快照：used/limit/remaining 求和，plan/resetAt 取首个/最早。 */
function sumUsage(items) {
  let used = null;
  let limit = null;
  let remaining = null;
  let plan = null;
  let resetAt = null;
  let period = null;
  for (const item of items) {
    if (finiteNumber(item.used) != null) used = (used ?? 0) + item.used;
    if (finiteNumber(item.limit) != null) limit = (limit ?? 0) + item.limit;
    if (finiteNumber(item.remaining) != null) remaining = (remaining ?? 0) + item.remaining;
    if (plan == null) plan = firstString(item.plan);
    if (period == null) period = firstString(item.period);
    const reset = finiteNumber(item.resetAt);
    if (reset != null && (resetAt == null || reset < resetAt)) resetAt = reset;
  }
  if (used != null && remaining == null && limit != null) remaining = Math.max(0, limit - used);
  return { plan, period, used, limit, remaining, resetAt };
}

/** 一次远程额度查询（单 key）。 */
async function fetchRemoteUsage(endpoint, apiKey, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), USAGE_TIMEOUT_MS);
  timer.unref?.();
  try {
    const urls = endpoint.urls ?? [endpoint.url];
    for (let index = 0; index < urls.length; index++) {
      if (controller.signal.aborted === true) throw new Error('额度查询超时');
      let response;
      try {
        response = await fetchImpl(urls[index], {
          method: 'GET',
          headers: { ...endpoint.headers(apiKey), accept: 'application/json', 'user-agent': USER_AGENT },
          signal: controller.signal,
        });
      } catch {
        if (controller.signal.aborted === true) throw new Error('额度查询超时');
        throw new Error('额度查询网络错误');
      }
      if (!response.ok) {
        const canFallback = index < urls.length - 1 && (response.status === 404 || response.status === 410);
        if (canFallback) continue;
        throw new Error(`额度接口返回 HTTP ${response.status}`);
      }
      let body;
      try {
        body = await response.json();
      } catch {
        if (controller.signal.aborted === true) throw new Error('额度查询超时');
        throw new Error('额度接口返回无法解析的数据');
      }
      const usage = endpoint.parse(body);
      if (usage == null) throw new Error('额度接口返回无法识别的数据');
      return usage;
    }
    throw new Error('额度接口不可用');
  } finally {
    clearTimeout(timer);
  }
}

/** 本地请求计数（进程内）按供应商聚合。 */
export class UsageService {
  /**
   * @param {object} deps
   * @param {() => object} deps.getOptions 当前 resolveOptions 结果（含 resolveKey）。
   * @param {() => object} deps.getConfig 当前生效配置快照（普通值，不含 Ref）。
   * @param {object} [deps.provider] SearchPoolProvider（复用 refreshUsage / _usageCache）。
   * @param {object} [deps.ctx] 插件上下文（凭据回退用）。
   * @param {object} [deps.logger]
   * @param {() => number} [deps.now]
   * @param {Function} [deps.fetchImpl]
   */
  constructor({ getOptions = () => ({}), getConfig = () => ({}), provider, ctx, logger, now = Date.now, fetchImpl = (...args) => fetch(...args) } = {}) {
    this.getOptions = getOptions;
    this.getConfig = getConfig;
    this.provider = provider;
    this.ctx = ctx;
    this.logger = logger;
    this.now = now;
    this.fetchImpl = fetchImpl;
    /** @type {Map<string, { total: number, ok: number, failed: number, lastAt: number | null }>} */
    this._local = new Map();
    /** @type {Map<string, { fetchedAt: number, byRef: Map<string, object>, errors: { ref: string, message: string }[] }>} */
    this._remote = new Map();
    /** @type {Map<string, Promise<object>>} 每个供应商一次在途刷新（单飞）。 */
    this._inflight = new Map();
    /** Tavily 刷新失败后的短退避截止时间，避免每次 GET 都等待一次超时。 */
    this._tavilyRetryAt = null;
    this._disposed = false;
  }

  /** 记录一次供应商请求（provider 的 options.recordRequest 汇入此处）；用量查询本身不计入。 */
  recordRequest(record) {
    if (this._disposed || record == null || typeof record !== 'object') return;
    const code = typeof record.code === 'string' ? record.code : '';
    if (code.startsWith('USAGE_')) return;
    const provider = firstString(record.provider) ?? 'unknown';
    let stat = this._local.get(provider);
    if (stat == null) {
      stat = { total: 0, ok: 0, failed: 0, lastAt: null };
      this._local.set(provider, stat);
    }
    stat.total += 1;
    if (record.ok === true) stat.ok += 1;
    else stat.failed += 1;
    stat.lastAt = this.now();
  }

  _localStat(provider) {
    const stat = this._local.get(provider);
    return stat == null
      ? { total: 0, ok: 0, failed: 0, lastAt: null }
      : { ...stat };
  }

  /** 解析某个凭据引用的明文（复用统一的 resolveKey，凭据权威语义只有一处）；只用于远程查额，不外泄。 */
  async _resolveKey(options, provider, ref) {
    if (options == null || typeof options.resolveKey !== 'function') return null;
    const entry = { id: `${provider}:${ref}`, provider, credentialRef: credentialRef(ref) };
    try {
      const value = await options.resolveKey(entry);
      return typeof value === 'string' && value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  /** 查询单个供应商下全部 key（并行、单 key 超时）；结果写入 this._remote。 */
  async _refreshRemote(provider, refs, options) {
    const endpoint = ENDPOINTS[provider];
    const byRef = new Map();
    const errors = [];
    await Promise.all(refs.map(async (ref) => {
      const apiKey = await this._resolveKey(options, provider, ref);
      if (apiKey == null) {
        errors.push({ ref, message: '未配置凭据' });
        return;
      }
      try {
        byRef.set(ref, await fetchRemoteUsage(endpoint, apiKey, this.fetchImpl));
      } catch (error) {
        errors.push({ ref, message: errorText(error) });
      }
    }));
    const result = { fetchedAt: this.now(), byRef, errors };
    if (!this._disposed) this._remote.set(provider, result);
    return result;
  }

  /** 按缓存 TTL 决定是否刷新某供应商（单飞；force 用于 POST /usage/refresh）。 */
  _ensureRemote(provider, refs, options, force) {
    const cached = this._remote.get(provider);
    const ttl = finiteNumber(options?.usageCacheMs) ?? DEFAULTS.usageCacheMs;
    const complete = cached != null
      && refs.every((ref) => cached.byRef.has(ref) || cached.errors.some((item) => item.ref === ref));
    if (!force && complete && cached != null && this.now() - cached.fetchedAt < ttl) return Promise.resolve(cached);
    const running = this._inflight.get(provider);
    if (running != null) return running;
    const task = this._refreshRemote(provider, refs, options).finally(() => {
      if (this._inflight.get(provider) === task) this._inflight.delete(provider);
    });
    this._inflight.set(provider, task);
    return task;
  }

  /**
   * Tavily 额度读取/刷新：
   * - 非 force（浏览设置页 GET /usage）：已有额度缓存时只读缓存，不发起远程请求
   *   （远程刷新由 provider 的独立定时器负责）；仅在启动后尚无首次结果且未在退避期时补一次。
   * - force（手动「刷新全部」POST /usage/refresh）：触发 provider.refreshUsage，
   *   但底层仍受每 Key 每 10 分钟 8 次硬预算与 429 冷却约束，超限只保留旧值不会把缓存打穿。
   */
  async _ensureTavily(options, force) {
    const provider = this.provider;
    if (provider == null || typeof provider.refreshUsage !== 'function') return;
    const cache = provider._usageCache;
    // 非强制读取：已有成功返回过的 key 快照时只读缓存；首次全失败（byRef 为空）允许在 30s 退避后补拉一次。
    if (!force) {
      const hasAnyValue = (cache?.byRef?.size ?? 0) > 0;
      if (hasAnyValue) return;
      if (this._tavilyRetryAt != null && this.now() < this._tavilyRetryAt) return;
    }
    try {
      await provider.refreshUsage(options);
      const after = provider._usageCache?.byRef?.size ?? 0;
      // 未拿到任何有效缓存时短暂退避，避免页面刷新连打；拿到数据则由独立定时器维护。
      this._tavilyRetryAt = after > 0 ? null : this.now() + 30_000;
    } catch (error) {
      this._tavilyRetryAt = this.now() + 30_000;
      this.logger?.warn?.('search-pool usage: Tavily refresh failed: ' + errorText(error));
    }
  }

  /** 把连接配置与缓存快照合成输出项（不可查询/失败时退回本地计数）。 */
  _buildProvider(entry) {
    const base = {
      provider: entry.provider,
      label: entry.label,
      plan: null,
      period: null,
      used: null,
      limit: null,
      remaining: null,
      resetAt: null,
      source: 'local',
      updatedAt: null,
      queryable: false,
      status: 'unsupported',
      message: UNSUPPORTED_MESSAGE,
      localRequests: this._localStat(entry.provider),
    };

    if (entry.provider === PROVIDER_TAVILY) {
      if (entry.refs.length === 0 || this.provider == null || typeof this.provider.refreshUsage !== 'function') return base;
      const cache = this.provider._usageCache;
      const byRef = cache?.byRef instanceof Map ? cache.byRef : new Map();
      const hardFailed = cache?.hardFailedRefs instanceof Set ? cache.hardFailedRefs : new Set();
      const report = this.provider._usageLastReport ?? null;
      const items = [];
      const missing = [];
      const staleHard = [];
      for (const ref of entry.refs) {
        const usage = byRef.get(ref);
        if (usage == null) missing.push(ref);
        else {
          items.push({ ...usage, period: 'month' });
          if (hardFailed.has(ref)) staleHard.push(ref);
        }
      }
      const merged = this._apiEntry(base, items, missing, cache?.fetchedAt ?? null);
      if (missing.length > 0) {
        merged.message = (report?.message != null ? report.message + '；' : '') + `仅已返回 ${items.length}/${entry.refs.length} 把密钥的额度数据`;
      }
      // 只有真正发起了请求或解析凭据但失败时才标 partial；纯预算/冷却保护跳过不报故障（不亮黄标）。
      if (staleHard.length > 0) {
        merged.status = 'partial';
        const retryText = report?.retryAt != null ? `；预计 ${Math.max(0, Math.ceil((report.retryAt - this.now()) / 1000))} 秒后可再次刷新` : '';
        const detail = report?.message != null && report.message !== '' ? report.message + ' — ' : '';
        const headline = report?.rateLimited
          ? '额度接口限流(HTTP 429)保护中，当前显示上次成功的额度'
          : `部分密钥(${staleHard.length} 把)本轮未更新，当前显示上次成功的额度`;
        merged.message = detail + headline + retryText;
      } else if (missing.length === 0 && report?.message != null) {
        merged.message = report.message;
      }
      return merged;
    }

    if (ENDPOINTS[entry.provider] == null || entry.refs.length === 0) return base;
    const remote = this._remote.get(entry.provider);
    const items = [];
    const errors = [];
    for (const ref of entry.refs) {
      const usage = remote?.byRef.get(ref);
      if (usage != null) items.push(usage);
      else errors.push(ref);
    }
    return this._apiEntry(base, items, errors, remote?.fetchedAt ?? null);
  }

  _apiEntry(base, items, failedRefs, updatedAt) {
    const sum = sumUsage(items);
    const failedCount = failedRefs.length;
    let status = 'error';
    if (items.length > 0) status = failedCount === 0 ? 'ok' : 'partial';
    const message = status === 'ok'
      ? null
      : failedCount > 0
        ? `${failedCount} 个密钥额度查询失败或未配置凭据`
        : '暂未获取到额度数据';
    return {
      ...base,
      plan: sum.plan,
      period: sum.period,
      used: sum.used,
      limit: sum.limit,
      remaining: sum.remaining,
      resetAt: sum.resetAt,
      source: items.length > 0 ? 'api' : 'local',
      updatedAt: finiteNumber(updatedAt),
      queryable: true,
      status,
      message,
    };
  }

  /**
   * 当前用量快照。GET 用 refresh=false（按 TTL 决定是否刷新），POST refresh 用 refresh=true 强制刷新。
   * @param {{ refresh?: boolean }} [options]
   * @returns {Promise<object|null>} 服务已释放时返回 null。
   */
  async snapshot({ refresh = false } = {}) {
    if (this._disposed) return null;
    const options = this.getOptions();
    const config = this.getConfig();
    const providers = configuredProviders(config);
    const tasks = [];
    if (providers.some((entry) => entry.provider === PROVIDER_TAVILY && entry.refs.length > 0)) {
      tasks.push(this._ensureTavily(options, refresh));
    }
    for (const entry of providers) {
      if (entry.provider !== PROVIDER_TAVILY && ENDPOINTS[entry.provider] != null && entry.refs.length > 0) {
        tasks.push(this._ensureRemote(entry.provider, entry.refs, options, refresh));
      }
    }
    await Promise.all(tasks);
    if (this._disposed) return null;

    const listed = providers.slice();
    const seen = new Set(listed.map((entry) => entry.provider));
    for (const [provider, stat] of this._local) {
      if (stat.total > 0 && !seen.has(provider)) {
        listed.push({ provider, label: PROVIDER_LABELS[provider] ?? provider, refs: [] });
      }
    }

    const out = listed.map((entry) => this._buildProvider(entry));
    const totals = {
      used: 0,
      limit: 0,
      remaining: 0,
      partial: false,
      localRequests: { total: 0, ok: 0, failed: 0 },
    };
    let anyUsed = false;
    let anyLimit = false;
    let anyRemaining = false;
    for (const entry of out) {
      if (entry.source === 'api') {
        if (entry.status !== 'ok') totals.partial = true;
        if (entry.used != null) { totals.used += entry.used; anyUsed = true; }
        if (entry.limit != null) { totals.limit += entry.limit; anyLimit = true; }
        if (entry.remaining != null) { totals.remaining += entry.remaining; anyRemaining = true; }
      }
      totals.localRequests.total += entry.localRequests.total;
      totals.localRequests.ok += entry.localRequests.ok;
      totals.localRequests.failed += entry.localRequests.failed;
    }
    totals.used = anyUsed ? totals.used : null;
    totals.limit = anyLimit ? totals.limit : null;
    totals.remaining = anyRemaining ? totals.remaining : null;
    return { updatedAt: this.now(), providers: out, totals };
  }

  /** 释放缓存与计数（插件卸载时调用）。 */
  dispose() {
    this._disposed = true;
    this._local.clear();
    this._remote.clear();
    this._inflight.clear();
    this._tavilyRetryAt = null;
  }
}
