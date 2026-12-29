/**
 * Brave Search 适配器。统一接口 `search({ query, apiKey, maxResults, signal, ...高级参数 }) => SearchResult`。
 * 依赖核心库错误类型与共享 HTTP 工具（宿主 fetch 可注入以便单测）。
 *
 * GET `https://api.search.brave.com/res/v1/web/search`，`X-Subscription-Token` 鉴权；
 * 查询参数 `q` / `count`，高级参数 `country` / `search_lang` / `freshness` /
 * `safesearch` / `extra_snippets`。
 * 字段映射：web.results[].url/title/description/extra_snippets/page_age → WebSearchSource。
 * 429 → RateLimitError（解析 Retry-After）；非 2xx / 网络错误 → ProviderHttpError。
 * @module search-pool/adapters/brave
 */

import { RateLimitError, ProviderHttpError } from '../core/errors.js';
import { parseRetryAfter, rethrowIfAborted, discardBody } from '../core/http-utils.js';
import { USER_AGENT } from '../core/constants.js';

const BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
const BRAVE_ENDPOINT_PATH = '/res/v1/web/search';
const FRESHNESS = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };

export class BraveAdapter {
  /**
   * @param {{ endpoint?: string, baseURL?: string, headers?: Record<string,string>, fetchImpl?: Function, retryAfterFallbackMs?: number }} [options]
   *   `endpoint` 是完整搜索端点；`baseURL` 是实例根地址，自动补 `/res/v1/web/search`。
   */
  constructor(options = {}) {
    this.endpoint = options.endpoint ?? resolveEndpoint(options.baseURL, BRAVE_ENDPOINT, BRAVE_ENDPOINT_PATH);
    this.headers = options.headers ?? {};
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.retryAfterFallbackMs = options.retryAfterFallbackMs ?? 1_000;
  }

  /**
   * @param {object} input
   * @param {string} input.query
   * @param {string} input.apiKey
   * @param {number} [input.maxResults]
   * @param {AbortSignal} [input.signal]
   * @param {string} [input.country] ISO 3166-1 国家码
   * @param {string} [input.searchLang] search_lang，如 zh-hans
   * @param {string} [input.timeRange] day | week | month | year（映射 freshness）
   * @param {string} [input.safesearch] off | moderate | strict
   * @param {boolean} [input.extraSnippets]
   * @returns {Promise<import('../core/constants.js').SearchResult>}
   */
  async search(input) {
    const { query, apiKey, maxResults, signal } = input;
    if (apiKey == null || String(apiKey).length === 0) {
      throw new ProviderHttpError('Brave requires an API key', 0);
    }
    const url = new URL(this.endpoint);
    url.searchParams.set('q', query);
    if (maxResults != null) url.searchParams.set('count', String(maxResults));
    if (nonEmpty(input.country)) url.searchParams.set('country', String(input.country));
    if (nonEmpty(input.searchLang)) url.searchParams.set('search_lang', String(input.searchLang));
    const freshness = FRESHNESS[input.timeRange];
    if (freshness != null) url.searchParams.set('freshness', freshness);
    if (nonEmpty(input.safesearch)) url.searchParams.set('safesearch', String(input.safesearch));
    if (input.extraSnippets === true) url.searchParams.set('extra_snippets', 'true');

    let response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        redirect: 'error',
        headers: {
          ...this.headers,
          accept: 'application/json',
          'user-agent': USER_AGENT,
          'x-subscription-token': apiKey,
        },
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      rethrowIfAborted(error, signal);
      throw new ProviderHttpError(`Brave request failed: ${String(error)}`, 0, { cause: error });
    }

    if (response.status === 429) {
      await discardBody(response);
      throw new RateLimitError('Brave rate limited (HTTP 429)', parseRetryAfter(response, this.retryAfterFallbackMs));
    }
    if (!response.ok) {
      await discardBody(response);
      throw new ProviderHttpError(`Brave API error (HTTP ${response.status})`, response.status);
    }

    let data;
    try {
      data = await response.json();
    } catch (error) {
      rethrowIfAborted(error, signal);
      throw new ProviderHttpError(`Brave returned an unprocessable body: ${String(error)}`, response.status, { cause: error });
    }
    return this._map(data);
  }

  _map(data) {
    const results = Array.isArray(data?.web?.results) ? data.web.results : [];
    const sources = [];
    for (const r of results) {
      if (r == null) continue;
      const url = text(r.url);
      if (url.length === 0) continue;
      const source = { url };
      const title = text(r.title);
      if (title.length > 0) source.title = title;
      const description = text(r.description);
      if (description.length > 0) source.snippet = description;
      const extra = Array.isArray(r.extra_snippets)
        ? r.extra_snippets.map(text).filter((snippet) => snippet.length > 0)
        : [];
      const summary = extra.length > 0 ? extra.join(' ') : text(r.summary);
      if (summary.length > 0) source.summary = summary;
      const publishedAt = text(r.page_age) || text(r.age);
      if (publishedAt.length > 0) source.publishedAt = publishedAt;
      sources.push(source);
    }
    return { sources, truncated: false };
  }
}

function resolveEndpoint(baseURL, defaultEndpoint, suffix) {
  if (!nonEmpty(baseURL)) return defaultEndpoint;
  const base = String(baseURL).trim().replace(/\/+$/, '');
  return base.endsWith(suffix) ? base : base + suffix;
}

function text(value) {
  return value == null ? '' : String(value);
}

function nonEmpty(value) {
  return value != null && String(value).trim().length > 0;
}
