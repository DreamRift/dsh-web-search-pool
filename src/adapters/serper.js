/**
 * Serper 搜索适配器。统一接口 `search({ query, apiKey, maxResults, signal, ...高级参数 }) => SearchResult`。
 * 依赖核心库错误类型与共享 HTTP 工具（宿主 fetch 可注入以便单测）。
 *
 * POST `https://google.serper.dev/search`，`X-API-KEY` 鉴权；body `{ q, num, ... }`。
 * 高级参数 `gl` / `hl` / `location` / `tbs`（由 timeRange 映射）。
 * 字段映射：organic[].link/url/title/snippet/date → WebSearchSource。
 * 429 → RateLimitError（解析 Retry-After）；非 2xx / 网络错误 → ProviderHttpError。
 * @module search-pool/adapters/serper
 */

import { RateLimitError, ProviderHttpError } from '../core/errors.js';
import { parseRetryAfter, rethrowIfAborted, discardBody } from '../core/http-utils.js';
import { USER_AGENT } from '../core/constants.js';

const SERPER_ENDPOINT = 'https://google.serper.dev/search';
const SERPER_ENDPOINT_PATH = '/search';
const TBS = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' };

export class SerperAdapter {
  /**
   * @param {{ endpoint?: string, baseURL?: string, headers?: Record<string,string>, fetchImpl?: Function, retryAfterFallbackMs?: number }} [options]
   */
  constructor(options = {}) {
    this.endpoint = options.endpoint ?? resolveEndpoint(options.baseURL, SERPER_ENDPOINT, SERPER_ENDPOINT_PATH);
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
   * @param {string} [input.gl] 国家码，如 cn
   * @param {string} [input.hl] 语言码，如 zh-cn
   * @param {string} [input.location] 地理位置
   * @param {string} [input.timeRange] day | week | month | year（映射 tbs）
   * @returns {Promise<import('../core/constants.js').SearchResult>}
   */
  async search(input) {
    const { query, apiKey, maxResults, signal } = input;
    if (apiKey == null || String(apiKey).length === 0) {
      throw new ProviderHttpError('Serper requires an API key', 0);
    }
    const body = {
      q: query,
      ...(maxResults != null ? { num: maxResults } : {}),
      ...(nonEmpty(input.gl) ? { gl: String(input.gl) } : {}),
      ...(nonEmpty(input.hl) ? { hl: String(input.hl) } : {}),
      ...(nonEmpty(input.location) ? { location: String(input.location) } : {}),
      ...(TBS[input.timeRange] != null ? { tbs: TBS[input.timeRange] } : {}),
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
          'x-api-key': apiKey,
        },
        body: JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      rethrowIfAborted(error, signal);
      throw new ProviderHttpError(`Serper request failed: ${String(error)}`, 0, { cause: error });
    }

    if (response.status === 429) {
      await discardBody(response);
      throw new RateLimitError('Serper rate limited (HTTP 429)', parseRetryAfter(response, this.retryAfterFallbackMs));
    }
    if (!response.ok) {
      await discardBody(response);
      throw new ProviderHttpError(`Serper API error (HTTP ${response.status})`, response.status);
    }

    let data;
    try {
      data = await response.json();
    } catch (error) {
      rethrowIfAborted(error, signal);
      throw new ProviderHttpError(`Serper returned an unprocessable body: ${String(error)}`, response.status, { cause: error });
    }
    return this._map(data);
  }

  _map(data) {
    const results = Array.isArray(data?.organic) ? data.organic : [];
    const sources = [];
    for (const r of results) {
      if (r == null) continue;
      const url = text(r.link) || text(r.url);
      if (url.length === 0) continue;
      const source = { url };
      const title = text(r.title);
      if (title.length > 0) source.title = title;
      const snippet = text(r.snippet);
      if (snippet.length > 0) source.snippet = snippet;
      const highlighted = Array.isArray(r.snippetHighlighted)
        ? r.snippetHighlighted.map(text).filter((part) => part.length > 0).join(' ')
        : text(r.snippetHighlighted);
      const summary = highlighted || text(r.content);
      if (summary.length > 0) source.summary = summary;
      const publishedAt = text(r.date);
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
