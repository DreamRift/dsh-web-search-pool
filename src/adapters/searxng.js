/**
 * SearXNG 适配器。统一接口 `search({ query, apiKey, maxResults, signal, ...高级参数 }) => SearchResult`。
 * 依赖核心库错误类型与共享 HTTP 工具（宿主 fetch 可注入以便单测）。
 *
 * 面向自建实例：`GET <baseURL>/search?format=json&q=...`。
 * 配了密钥时发送 `Authorization: Bearer <key>`；密钥为空时匿名请求，不发 Authorization。
 * 实例地址只允许 http/https 且不得内嵌用户名/密码（构造时校验，非法在 search 时抛错）。
 * 高级参数 `categories` / `engines` / `language` / `safesearch`（off/moderate/strict → 0/1/2）/
 * `time_range`（由 timeRange 映射）。
 * 字段映射：results[].url/title/content/publishedDate → WebSearchSource。
 * 429 → RateLimitError（解析 Retry-After）；非 2xx / 网络错误 → ProviderHttpError。
 * @module search-pool/adapters/searxng
 */

import { RateLimitError, ProviderHttpError } from '../core/errors.js';
import { parseRetryAfter, rethrowIfAborted, discardBody } from '../core/http-utils.js';
import { USER_AGENT } from '../core/constants.js';

const SAFESEARCH = { off: '0', moderate: '1', strict: '2' };

export class SearXNGAdapter {
  /**
   * @param {{ baseURL?: string, endpoint?: string, headers?: Record<string,string>, fetchImpl?: Function, retryAfterFallbackMs?: number }} [options]
   *   `baseURL` / `endpoint` 都是实例根地址（不带 `/search` 时自动补）。
   */
  constructor(options = {}) {
    this.baseURL = String(options.baseURL ?? options.endpoint ?? '').trim();
    this.headers = options.headers ?? {};
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.retryAfterFallbackMs = options.retryAfterFallbackMs ?? 1_000;
  }

  /** SearXNG 支持无 key 的匿名访问。 */
  get supportsAnonymous() {
    return true;
  }

  /**
   * @param {object} input
   * @param {string} input.query
   * @param {string} [input.apiKey]
   * @param {number} [input.maxResults] 仅用于契约兼容（SearXNG 无统一 count 参数）
   * @param {AbortSignal} [input.signal]
   * @param {string} [input.categories]
   * @param {string} [input.engines]
   * @param {string} [input.language]
   * @param {string} [input.safesearch] off | moderate | strict
   * @param {string} [input.timeRange] day | week | month | year
   * @returns {Promise<import('../core/constants.js').SearchResult>}
   */
  async search(input) {
    const { query, apiKey, signal } = input;
    const url = this._endpointUrl();
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'json');
    if (nonEmpty(input.categories)) url.searchParams.set('categories', String(input.categories));
    if (nonEmpty(input.engines)) url.searchParams.set('engines', String(input.engines));
    if (nonEmpty(input.language)) url.searchParams.set('language', String(input.language));
    if (nonEmpty(input.safesearch)) url.searchParams.set('safesearch', SAFESEARCH[input.safesearch] ?? String(input.safesearch));
    if (nonEmpty(input.timeRange)) url.searchParams.set('time_range', String(input.timeRange));

    const headers = {
      ...this.headers,
      accept: 'application/json',
      'user-agent': USER_AGENT,
      ...(nonEmpty(apiKey) ? { authorization: `Bearer ${apiKey}` } : {}),
    };

    let response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        redirect: 'error',
        headers,
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      rethrowIfAborted(error, signal);
      throw new ProviderHttpError(`SearXNG request failed: ${String(error)}`, 0, { cause: error });
    }

    if (response.status === 429) {
      await discardBody(response);
      throw new RateLimitError('SearXNG rate limited (HTTP 429)', parseRetryAfter(response, this.retryAfterFallbackMs));
    }
    if (!response.ok) {
      await discardBody(response);
      throw new ProviderHttpError(`SearXNG API error (HTTP ${response.status})`, response.status);
    }

    let data;
    try {
      data = await response.json();
    } catch (error) {
      rethrowIfAborted(error, signal);
      throw new ProviderHttpError(`SearXNG returned an unprocessable body: ${String(error)}`, response.status, { cause: error });
    }
    return this._map(data);
  }

  _endpointUrl() {
    if (this.baseURL.length === 0) {
      throw new ProviderHttpError('SearXNG baseURL is not configured', 0);
    }
    let parsed;
    try {
      parsed = new URL(this.baseURL);
    } catch {
      throw new ProviderHttpError('SearXNG baseURL is invalid', 0);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ProviderHttpError('SearXNG baseURL must use http or https', 0);
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw new ProviderHttpError('SearXNG baseURL must not embed credentials', 0);
    }
    const path = parsed.pathname.replace(/\/+$/, '');
    parsed.pathname = path.endsWith('/search') ? path : `${path}/search`;
    parsed.search = '';
    parsed.hash = '';
    return parsed;
  }

  _map(data) {
    const results = Array.isArray(data?.results) ? data.results : [];
    const sources = [];
    for (const r of results) {
      if (r == null) continue;
      const url = text(r.url);
      if (url.length === 0) continue;
      const source = { url };
      const title = text(r.title);
      if (title.length > 0) source.title = title;
      const snippet = text(r.content);
      if (snippet.length > 0) source.snippet = snippet;
      const summary = text(r.summary);
      if (summary.length > 0) source.summary = summary;
      const publishedAt = text(r.publishedDate) || text(r.published_date);
      if (publishedAt.length > 0) source.publishedAt = publishedAt;
      sources.push(source);
    }
    return { sources, truncated: false };
  }
}

function text(value) {
  return value == null ? '' : String(value);
}

function nonEmpty(value) {
  return value != null && String(value).trim().length > 0;
}
