/**
 * Firecrawl 搜索适配器。统一接口 `search({ query, apiKey, maxResults, signal, ...高级参数 }) => SearchResult`。
 * 依赖核心库错误类型与共享 HTTP 工具（宿主 fetch 可注入以便单测）。
 *
 * POST `https://api.firecrawl.dev/v1/search`，`Authorization: Bearer <key>`；
 * body `{ query, limit, ... }`。高级参数 `lang` / `country` / `tbs`（由 timeRange 映射）/
 * `scrapeOptions.formats=['markdown']`（scrapeMarkdown=true 时）。
 * 字段映射：data[].url/title/description/markdown/metadata.publishedTime → WebSearchSource。
 * 429 → RateLimitError（解析 Retry-After）；非 2xx / 业务失败 / 网络错误 → ProviderHttpError。
 * @module search-pool/adapters/firecrawl
 */

import { RateLimitError, ProviderHttpError } from '../core/errors.js';
import { parseRetryAfter, rethrowIfAborted, discardBody } from '../core/http-utils.js';
import { USER_AGENT } from '../core/constants.js';

const FIRECRAWL_ENDPOINT = 'https://api.firecrawl.dev/v1/search';
const FIRECRAWL_ENDPOINT_PATH = '/v1/search';
const TBS = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' };

export class FirecrawlAdapter {
  /**
   * @param {{ endpoint?: string, baseURL?: string, headers?: Record<string,string>, fetchImpl?: Function, retryAfterFallbackMs?: number }} [options]
   */
  constructor(options = {}) {
    this.endpoint = options.endpoint ?? resolveEndpoint(options.baseURL, FIRECRAWL_ENDPOINT, FIRECRAWL_ENDPOINT_PATH);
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
   * @param {string} [input.lang]
   * @param {string} [input.country]
   * @param {string} [input.timeRange] day | week | month | year（映射 tbs）
   * @param {boolean} [input.scrapeMarkdown] 让上游同时抓取 markdown 正文
   * @returns {Promise<import('../core/constants.js').SearchResult>}
   */
  async search(input) {
    const { query, apiKey, maxResults, signal } = input;
    if (apiKey == null || String(apiKey).length === 0) {
      throw new ProviderHttpError('Firecrawl requires an API key', 0);
    }
    const body = {
      query,
      ...(maxResults != null ? { limit: maxResults } : {}),
      ...(nonEmpty(input.lang) ? { lang: String(input.lang) } : {}),
      ...(nonEmpty(input.country) ? { country: String(input.country) } : {}),
      ...(TBS[input.timeRange] != null ? { tbs: TBS[input.timeRange] } : {}),
      ...(input.scrapeMarkdown === true ? { scrapeOptions: { formats: ['markdown'] } } : {}),
    };

    let response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          ...this.headers,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': USER_AGENT,
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      rethrowIfAborted(error, signal);
      throw new ProviderHttpError(`Firecrawl request failed: ${String(error)}`, 0, { cause: error });
    }

    if (response.status === 429) {
      await discardBody(response);
      throw new RateLimitError('Firecrawl rate limited (HTTP 429)', parseRetryAfter(response, this.retryAfterFallbackMs));
    }
    if (!response.ok) {
      await discardBody(response);
      throw new ProviderHttpError(`Firecrawl API error (HTTP ${response.status})`, response.status);
    }

    let data;
    try {
      data = await response.json();
    } catch (error) {
      rethrowIfAborted(error, signal);
      throw new ProviderHttpError(`Firecrawl returned an unprocessable body: ${String(error)}`, response.status, { cause: error });
    }
    if (data?.success === false) {
      const reason = errorText(data.error ?? data.message) || 'unknown error';
      throw new ProviderHttpError(`Firecrawl search failed: ${reason}`, 0);
    }
    return this._map(data);
  }

  _map(data) {
    const payload = data?.data;
    const results = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.web) ? payload.web
        : Array.isArray(data?.web) ? data.web : [];
    const sources = [];
    for (const r of results) {
      if (r == null) continue;
      const metadata = r.metadata ?? {};
      const url = text(r.url) || text(metadata.sourceURL) || text(metadata.url);
      if (url.length === 0) continue;
      const source = { url };
      const title = text(r.title) || text(metadata.title);
      if (title.length > 0) source.title = title;
      const snippet = text(r.description) || text(metadata.description);
      if (snippet.length > 0) source.snippet = snippet;
      const summary = text(r.summary) || text(r.markdown) || text(r.content);
      if (summary.length > 0) source.summary = summary;
      const publishedAt = text(r.publishedAt) || text(r.publishedTime)
        || text(metadata.publishedTime) || text(metadata.published_time) || text(metadata.date);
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

function errorText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value?.message === 'string') return value.message.trim();
  return String(value);
}

function text(value) {
  return value == null ? '' : String(value);
}

function nonEmpty(value) {
  return value != null && String(value).trim().length > 0;
}
