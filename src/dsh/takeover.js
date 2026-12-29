/**
 * DeepSeek 官方搜索的运行时接管。
 *
 * 背景（2026-10-19，宿主 0.2.1-rc.2 源码核对 + 本机 profile 实测）：
 * - 官方搜索有两条链路，分别注册成两个 provider：
 *   - `deepseek-search-api`（`@deepseek-ai/dsh-web-deepseek-api`）：
 *     `POST https://api.deepseek.com/v1/tools/search`，body
 *     `{ query, count, need_content: false, ori_question? }`，凭据
 *     `DEEPSEEK_API_KEY`（Bearer）或 DeepSeek Account token。
 *   - `deepseek-official`（`@deepseek-ai/dsh-web-search-deepseek`）：
 *     `POST https://api.deepseek.com/anthropic/v1/messages`，Anthropic Messages
 *     body + 原生 `web_search_20250305` server tool，同样用 API key 或账号 token。
 * - `WebRuntime.search` 在**调用时**按 `web` 行的 `searchProvider`（volatile）
 *   或 `$DSH_WEB_SEARCH_PROVIDER` 选 provider；用户 profile 的
 *   `cordis.patch.yml` 在所有 bundle 层之后应用，官方 Web search 设置页也会写同一行。
 *   因此「在 apply 里改一次 web.searchProvider」必然会被覆盖——这正是 0.4.0
 *   看起来启用、实际仍走官方 API key 的根因。
 *
 * 0.5.0 的接管点改到 **`ctx.web.search` 服务方法本身**：
 * - 启动时在 web 服务实例上定义一个 own `search`，启用态直接委托给 key 池；
 * - 不依赖 provider id、不依赖官方 provider 的注册顺序、不改 web 行配置；
 * - 关闭时 wrapper 原地委托回原 `web.search`（官方 provider 原样可用）；
 *   插件卸载时才按 descriptor 把服务方法恢复；
 * - 池不可用/失败时默认**不回退官方**（`fallbackToOfficial: false`），
 *   抛中性的 `WEB_PROVIDER_UNAVAILABLE`，模型不会看到 Tavily / key 池字样；
 * - 结果只保留官方 seam 同形的 `{ content?, sources, truncated }`，去掉
 *   `query` / `provider` 等池内部字段，并对 `maxResults` 做与宿主相同的截断。
 *
 * 宿主若把 `web.search` 冻结/设为不可配置（未来实现变化），降级为按官方
 * provider id 替换 provider 对象的 `search` / `available`（`deepseek-search-api`
 * / `deepseek-official`）。若连 provider 注册表也不可检查，再降级为配置同步
 * （`onFallbackSync`，由入口注入 loader.update）。
 *
 * 0.7.1（DSH 0.3.0-rc.1）：`dsh-tool-web` 用 `web.searchReady` / `fetchReady`
 * 决定 Agent 是否看到工具，因此同一实例上的这两个方法也做可逆接管；fetch
 * 就绪判断只认 Tavily（Extract 未接 Exa）。
 *
 * @module dsh-web-search-pool/takeover
 */

import { WebError } from '@deepseek-ai/dsh-web';

/** 要接管的 DeepSeek 官方搜索 provider id（降级路径与官方委托使用，顺序即偏好）。 */
export const OFFICIAL_SEARCH_PROVIDER_IDS = Object.freeze([
  'deepseek-search-api',
  'deepseek-official',
]);

/**
 * 官方 fetch provider id（降级路径与官方委托使用，顺序即偏好）：
 * - `deepseek-fetch-api`：DeepSeek 云端 Fetch（`POST /v1/tools/fetch`，消耗平台额度）；
 * - `http`：宿主自带的本机直连匿名抓取（`dsh-web-fetch-http`，零额度）。
 */
export const OFFICIAL_FETCH_PROVIDER_IDS = Object.freeze([
  'deepseek-fetch-api',
  'http',
]);

/** 读取 volatile 字段的当前值（Ref 取 `.get()`，普通值原样返回）。 */
function refValue(field) {
  return field != null && typeof field.get === 'function' ? field.get() : field;
}

/** 读取 web 服务的 provider 注册表；不是 Map 时返回 null（走降级路径）。 */
export function searchRegistryOf(web) {
  const registry = web?.searchProviders;
  return registry instanceof Map ? registry : null;
}

/** 读取 web 服务的 fetch provider 注册表；不是 Map 时返回 null（走降级路径）。 */
export function fetchRegistryOf(web) {
  const registry = web?.fetchProviders;
  return registry instanceof Map ? registry : null;
}

/** 日志里的错误摘要：只进 logger，不进模型可见文本。 */
function describeError(error) {
  return String(error?.message ?? error);
}

/** 可原样透传给模型的官方错误码：只描述取消或模型可纠正的 URL，不含 provider 细节。 */
const PASS_THROUGH_CODES = new Set([
  'WEB_ABORTED',
  'WEB_INVALID_URL',
  'WEB_BLOCKED_URL',
  'WEB_REDIRECT_BLOCKED',
]);

/** 沿 cause 链查找（池会把限流、超时包进外层 WebError.cause）。 */
function hasCause(error, predicate) {
  for (let current = error, depth = 0; current != null && depth < 8; current = current.cause, depth += 1) {
    if (predicate(current)) return true;
  }
  return false;
}

/** 限流信号：RateLimitError.retryAfterMs 或上游 429（可能在 cause 链里）。 */
function isRateLimited(error) {
  return hasCause(error, (cause) => cause?.retryAfterMs != null || cause?.status === 429);
}

/** 超时信号：TimeoutError、官方 fetch 超时码，或池包装的「timed out / timeout」文案。 */
function isTimeout(error) {
  return hasCause(error, (cause) => cause?.name === 'TimeoutError'
    || cause?.code === 'WEB_FETCH_TIMEOUT'
    || /timed out|\btimeout\b/i.test(String(cause?.message ?? '')));
}

/** 凭据缺失（官方码可能在外层 WebError 或其 cause 上）。 */
function isCredentialMissing(error) {
  return hasCause(error, (cause) => cause?.code === 'WEB_PROVIDER_CREDENTIAL_MISSING');
}

/**
 * 可逆的官方搜索接管器。
 *
 * 只操作 web 服务实例和 provider 对象的实例属性，不修改 host 包、不写 profile 配置；
 * 所有替换都记录原 descriptor，`dispose()` / `setEnabled(false)` 可完整恢复。
 */
export class SearchTakeover {
  /**
   * @param {object} provider 池 provider（需有 `id` / `search` / `available` /
   *   `setDelegate(resolve)`）。
   * @param {object} [options]
   * @param {boolean} [options.enabled] 初始启用状态。
   * @param {boolean} [options.fallbackToOfficial] 池不可用/失败时是否回退官方。
   * @param {(enabled: boolean) => void} [options.onFallbackSync] 注册表不可检查时的
   *   降级同步回调（入口用 `loader.update` 实现）。
   * @param {{ warn?: Function, info?: Function }} [options.logger] 诊断出口。
   */
  constructor(provider, options = {}) {
    this.provider = provider;
    this.enabled = options.enabled ?? true;
    /** 搜索独立开关（`searchEnabled`）；总开关关闭时一并关闭。 */
    this.searchEnabled = options.searchEnabled ?? true;
    this.fallbackToOfficial = options.fallbackToOfficial === true;
    /** fetch 接管独立开关（`fetchEnabled`）；总开关 `enabled` 关闭时 fetch 一并关闭。 */
    this.fetchEnabled = options.fetchEnabled ?? true;
    /** 池抓取不可用/失败时是否回退官方 fetch（默认 false，与搜索语义对齐）。 */
    this.fetchFallbackToOfficial = options.fetchFallbackToOfficial === true;
    this.onFallbackSync = typeof options.onFallbackSync === 'function' ? options.onFallbackSync : null;
    this.logger = options.logger ?? null;
    /** @type {object|null} 当前接管的 web 服务实例。 */
    this.web = null;
    /** @type {(() => void)|null} `registerSearchProvider` 返回的注销函数。 */
    this.registration = null;
    /** @type {{ descriptor: PropertyDescriptor|undefined, original: Function, patched: Function }|null} */
    this.servicePatch = null;
    /** @type {{ descriptor: PropertyDescriptor|undefined, original: Function, patched: Function }|null} */
    this.fetchServicePatch = null;
    /** @type {Map<object, { search: PropertyDescriptor|undefined, available: PropertyDescriptor|undefined }>} */
    this.patches = new Map();
    /** @type {Map<object, { fetch: PropertyDescriptor|undefined, available: PropertyDescriptor|undefined }>} */
    this.fetchPatches = new Map();
    /** @type {Map<string, { descriptor: PropertyDescriptor|undefined, original: Function, patched: Function }>} `searchReady` / `fetchReady` 服务方法补丁。 */
    this.readyPatches = new Map();
    /** 降级路径记录的官方 fetch provider id。 */
    this.fetchDelegateId = null;
    /** 被冻结/不可 patch 的对象，避免每次 sync 重试刷屏。 */
    this.unpatchable = new WeakSet();
    /** 降级路径的防重入标记。 */
    this._fallbackPending = false;
    /** 已 dispose：阻止延迟重试/服务事件把补丁重新装回去。 */
    this.disposed = false;
    /** 已接管的模式：service | registry | config | none。 */
    this.mode = 'none';
    /** 禁用态委托的官方 provider id。 */
    this.delegateId = null;

    // 池 provider 在禁用态通过该 resolver 找回官方实现；启用态返回 null。
    this.provider.setDelegate?.(() => this._delegate());
  }

  /** 当前是否走服务级接管（默认路径）。 */
  get serviceMode() {
    return this.mode === 'service';
  }

  /** 当前是否走 provider 级降级接管。 */
  get registryMode() {
    return this.mode === 'registry';
  }

  /**
   * 绑定（或重新绑定）web 服务实例：实例变化时先恢复旧实例上的替换，
   * 再注册池 provider 并安装接管。幂等，可在事件回调里反复调用。
   * @param {object|null|undefined} web `ctx.get('web')` 的当前实现。
   * @returns {boolean} 本次是否发生了替换/恢复。
   */
  attach(web) {
    if (this.disposed || web == null) return false;
    if (web !== this.web) {
      this.detach();
      this.web = web;
      this._install(web);
      // 先装 search/searchReady 补丁，再注册 provider：provider 注册会触发
      // web/providers-changed，tool-web 在这时重查 searchReady，必须已经走本插件。
      this._register(web);
      return true;
    }
    if (this.servicePatch == null && this.patches.size === 0) this._install(web);
    return this.sync();
  }

  /**
   * 按当前 `enabled` 状态同步接管：
   * - 服务级接管已安装时无需按 provider 逐个处理；
   * - provider 级降级时启用→替换、禁用→恢复。幂等。
   * @returns {boolean} 是否发生变化。
   */
  sync() {
    if (this.disposed || this.web == null) return false;
    if (this.servicePatch != null) {
      this.mode = 'service';
      return false;
    }
    const registry = searchRegistryOf(this.web);
    if (registry == null) {
      this._scheduleFallback();
      return false;
    }
    this.mode = 'registry';
    const fetchRegistry = fetchRegistryOf(this.web);
    const changedSearch = this._syncRegistry(registry);
    const changedFetch = fetchRegistry != null && this.fetchServicePatch == null
      ? this._syncFetchRegistry(fetchRegistry)
      : false;
    return changedSearch || changedFetch;
  }

  /**
   * 切换启用状态。服务级接管的 wrapper 每次调用都读该字段，无需重装。
   * @param {boolean} enabled
   */
  setEnabled(enabled) {
    if (this.disposed) return;
    const next = enabled !== false;
    if (this.enabled === next) {
      this.sync();
      return;
    }
    this.enabled = next;
    this.sync();
  }

  /**
   * 切换搜索独立开关。服务级 wrapper 每次调用都读该字段；provider 级降级
   * 路径需按状态恢复/替换官方 provider。
   * @param {boolean} value
   */
  setSearchEnabled(value) {
    if (this.disposed) return;
    const next = value !== false;
    if (this.searchEnabled === next) return;
    this.searchEnabled = next;
    if (this.mode === 'registry') {
      const registry = searchRegistryOf(this.web);
      if (registry != null && this.servicePatch == null) this._syncRegistry(registry);
    }
  }

  /**
   * 切换「池不可用时回退官方」。wrapper 每次调用都读该字段。
   * @param {boolean} value
   */
  setFallbackToOfficial(value) {
    if (this.disposed) return;
    this.fallbackToOfficial = value === true;
  }

  /**
   * 切换 fetch 接管。服务级 patch 的 wrapper 每次调用都读该字段，无需重装；
   * provider 级降级路径需要按状态恢复/替换官方 fetch provider。
   * @param {boolean} value
   */
  setFetchEnabled(value) {
    if (this.disposed) return;
    const next = value !== false;
    if (this.fetchEnabled === next) return;
    this.fetchEnabled = next;
    if (this.mode === 'registry') {
      const fetchRegistry = fetchRegistryOf(this.web);
      if (fetchRegistry != null && this.fetchServicePatch == null) this._syncFetchRegistry(fetchRegistry);
    }
  }

  /**
   * 切换「池抓取不可用时回退官方 fetch」。wrapper 每次调用都读该字段。
   * @param {boolean} value
   */
  setFetchFallbackToOfficial(value) {
    if (this.disposed) return;
    this.fetchFallbackToOfficial = value === true;
  }

  /** 恢复全部替换并注销池 provider（插件卸载时调用）。 */
  dispose() {
    this.disposed = true;
    this.detach();
  }

  /** 恢复全部替换、注销池 provider，但保留 `enabled` 状态（重挂到新实例前调用）。 */
  detach() {
    this._restoreService();
    this._restoreFetchService();
    this._restoreAll();
    this._restoreFetchAll();
    this._unregister();
    this.web = null;
    this.mode = 'none';
    this.delegateId = null;
    this.fetchDelegateId = null;
  }

  // ── 安装 ──────────────────────────────────────────────────────────────────

  /** 优先服务级接管（search 与 fetch 各自独立 patch）；不可行时退回 provider 级；再不行退回配置同步。 */
  _install(web) {
    const searchPatched = this._patchService(web);
    // fetch 与 search 独立：search 不可 patch 时，fetch 仍可走服务级接管。
    const fetchPatched = this._patchFetchService(web);
    if (searchPatched) {
      this.mode = 'service';
      return;
    }
    const registry = searchRegistryOf(web);
    if (registry != null) {
      this.mode = 'registry';
      this._patchReadyService(web, 'searchReady', 'search');
      this._syncRegistry(registry);
      const fetchRegistry = fetchRegistryOf(web);
      if (fetchRegistry != null && fetchPatched === false) {
        this._patchReadyService(web, 'fetchReady', 'fetch');
        this._syncFetchRegistry(fetchRegistry);
      }
      return;
    }
    this.mode = 'config';
    this._scheduleFallback();
  }

  /**
   * 在 web 服务实例上定义 own `search`。这是唯一需要拦截的入口：
   * `web_search` 工具只调用 `ctx.web.search`，provider 选择发生在它内部。
   * @returns {boolean} 是否安装成功。
   */
  _patchService(web) {
    if (this.servicePatch != null) return true;
    const original = web.search;
    if (typeof original !== 'function') return false;
    const descriptor = Object.getOwnPropertyDescriptor(web, 'search');
    const self = this;
    const patched = function search(request, signal) {
      return self._search(request, signal, {
        disabled: () => original.call(web, request, signal),
        official: () => self._officialSearch(request, signal),
      });
    };
    try {
      Object.defineProperty(web, 'search', {
        configurable: true,
        writable: true,
        value: patched,
      });
    } catch (error) {
      this._warn('web.search is not patchable; falling back to provider takeover: ' + describeError(error));
      return false;
    }
    this.servicePatch = { descriptor, original, patched };
    this._patchReadyService(web, 'searchReady', 'search');
    this._info('takeover installed at web.search (provider-id agnostic)');
    return true;
  }

  /**
   * 在 web 服务实例上定义 own `fetch`（0.6.0 起与 search 同模式）：
   * 启用且 `fetchEnabled` 时走 key 池抓取；否则原样转发 `WebRuntime.fetch`
   * （由它按 `fetchProvider` 配置选官方 provider）。池 provider 不注册进
   * `fetchProviders`，转发原方法不存在递归风险。
   * @returns {boolean} 是否安装成功。
   */
  _patchFetchService(web) {
    if (this.fetchServicePatch != null) return true;
    const original = web.fetch;
    if (typeof original !== 'function') return false;
    const descriptor = Object.getOwnPropertyDescriptor(web, 'fetch');
    const self = this;
    const patched = function fetch(request, signal) {
      if (self.enabled !== true || self.fetchEnabled !== true) return original.call(web, request, signal);
      return self._fetchPath(request, signal, {
        official: () => self._officialFetch(request, signal),
      });
    };
    try {
      Object.defineProperty(web, 'fetch', {
        configurable: true,
        writable: true,
        value: patched,
      });
    } catch (error) {
      this._warn('web.fetch is not patchable; fetch stays on the host provider: ' + describeError(error));
      return false;
    }
    this.fetchServicePatch = { descriptor, original, patched };
    this._patchReadyService(web, 'fetchReady', 'fetch');
    this._info('fetch takeover installed at web.fetch');
    return true;
  }

  /** 恢复 web 服务原来的 `fetch`（原型方法或原有 own descriptor）。 */
  _restoreFetchService() {
    if (this.fetchServicePatch == null) return;
    const { descriptor } = this.fetchServicePatch;
    const web = this.web;
    this.fetchServicePatch = null;
    this._restoreReady('fetchReady');
    if (web == null) return;
    try {
      if (descriptor === undefined) delete web.fetch;
      else Object.defineProperty(web, 'fetch', descriptor);
    } catch (error) {
      this._warn('failed to restore web.fetch: ' + describeError(error));
    }
  }

  /** 恢复 web 服务原来的 `search`（原型方法或原有 own descriptor）。 */
  _restoreService() {
    if (this.servicePatch == null) return;
    const { descriptor } = this.servicePatch;
    const web = this.web;
    this.servicePatch = null;
    this._restoreReady('searchReady');
    if (web == null) return;
    try {
      if (descriptor === undefined) delete web.search;
      else Object.defineProperty(web, 'search', descriptor);
    } catch (error) {
      this._warn('failed to restore web.search: ' + describeError(error));
    }
  }

  /**
   * 接管 `web.searchReady` / `web.fetchReady`（DSH 0.3.0 起 tool-web 用它们
   * 决定 Agent 是否看到 web_search / web_fetch）。没有该方法的旧宿主直接跳过。
   * 补丁只做本地可用性判断，不发网络。
   * @param {object} web web 服务实例。
   * @param {'searchReady'|'fetchReady'} method 方法名。
   * @param {'search'|'fetch'} capability 能力。
   */
  _patchReadyService(web, method, capability) {
    if (this.readyPatches.has(method)) return;
    const original = web[method];
    if (typeof original !== 'function') return;
    const descriptor = Object.getOwnPropertyDescriptor(web, method);
    const self = this;
    const patched = function ready(llmProvider) {
      return self._readyPath(capability, () => original.call(web, llmProvider));
    };
    try {
      Object.defineProperty(web, method, {
        configurable: true,
        writable: true,
        value: patched,
      });
    } catch (error) {
      this._warn('web.' + method + ' is not patchable; tool readiness stays on the host provider: ' + describeError(error));
      return;
    }
    this.readyPatches.set(method, { descriptor, original, patched });
    this._info('takeover installed at web.' + method);
  }

  /** 恢复一个 readiness 方法（原型方法或原有 own descriptor）。 */
  _restoreReady(method) {
    const saved = this.readyPatches.get(method);
    if (saved == null) return;
    this.readyPatches.delete(method);
    const web = this.web;
    if (web == null) return;
    try {
      if (saved.descriptor === undefined) delete web[method];
      else Object.defineProperty(web, method, saved.descriptor);
    } catch (error) {
      this._warn('failed to restore web.' + method + ': ' + describeError(error));
    }
  }

  /**
   * 就绪门：启用且池可用时返回 true；池为空/未配置 key 时返回 false，不再委托
   * 宿主误报就绪。仅关闭接管（总开关/抓取开关）或启用回退时委托宿主原判断
   * （保持宿主对官方 provider 的凭据/选择语义）。
   * @param {'search'|'fetch'} capability 能力。
   * @param {() => boolean|Promise<boolean>} original 宿主原方法。
   * @returns {boolean|Promise<boolean>}
   */
  _readyPath(capability, original) {
    if (this.enabled !== true) return original();
    const fetch = capability === 'fetch';
    if (!fetch && this.searchEnabled !== true) return original();
    if (fetch && this.fetchEnabled !== true) return original();
    if (fetch ? this._fetchPoolAvailable() : this._poolAvailable()) return true;
    return (fetch ? this.fetchFallbackToOfficial : this.fallbackToOfficial) ? original() : false;
  }

  // ── 搜索路径 ──────────────────────────────────────────────────────────────

  /**
   * 统一搜索路径：启用→池；禁用→原实现；池不可用/失败→按 `fallbackToOfficial`
   * 决定回退官方还是抛中性错误。
   * @param {{ query: string, maxResults?: number }} request
   * @param {AbortSignal} [signal]
   * @param {{ disabled: () => Promise<object>, official: () => Promise<object> }} fallback
   */
  async _search(request, signal, fallback) {
    if (this.enabled !== true || this.searchEnabled !== true) return fallback.disabled();
    if (!this._poolAvailable()) {
      if (this.fallbackToOfficial) return fallback.official();
      throw this._unavailableError();
    }
    try {
      const result = await this.provider.search(request, signal);
      return this._normalize(result, request?.maxResults);
    } catch (error) {
      if (this._isAbort(error, signal)) throw this._abortError(error);
      if (this.fallbackToOfficial) {
        try {
          return await fallback.official();
        } catch (officialError) {
          if (this._isAbort(officialError, signal)) throw this._abortError(officialError);
          this._warn('official fallback failed: ' + describeError(officialError));
          throw this._neutralError(officialError);
        }
      }
      this._warn('pool search failed; official fallback disabled: ' + describeError(error));
      throw this._neutralError(error);
    }
  }

  // ── 抓取路径 ──────────────────────────────────────────────────────────────

  /**
   * 统一抓取路径：池可用→池；池不可用/失败→按 `fetchFallbackToOfficial`
   * 决定回退官方 fetch 还是抛中性错误。`fetchEnabled`/总开关的判定在
   * 服务级 wrapper 内（未接管时直接走原实现）。
   * @param {{ url: string }} request
   * @param {AbortSignal} [signal]
   * @param {{ official: () => Promise<object> }} fallback
   */
  async _fetchPath(request, signal, fallback) {
    if (!this._fetchPoolAvailable()) {
      if (this.fetchFallbackToOfficial) return fallback.official();
      throw this._unavailableFetchError();
    }
    try {
      const result = await this.provider.fetch(request, signal);
      return this._normalizeFetch(result);
    } catch (error) {
      if (this._isAbort(error, signal)) throw this._abortFetchError(error);
      if (this.fetchFallbackToOfficial) {
        try {
          return await fallback.official();
        } catch (officialError) {
          if (this._isAbort(officialError, signal)) throw this._abortFetchError(officialError);
          this._warn('official fetch fallback failed: ' + describeError(officialError));
          throw this._neutralFetchError(officialError);
        }
      }
      this._warn('pool fetch failed; official fallback disabled: ' + describeError(error));
      throw this._neutralFetchError(error);
    }
  }

  /**
   * 直接调用官方 fetch provider（回退路径）。按当前 `fetchProvider` 选择、再按已知
   * 官方 id 兜底，最后接受任意非池 provider；跳过已被降级 patch 的对象，避免递归。
   */
  async _officialFetch(request, signal) {
    const registry = fetchRegistryOf(this.web);
    if (registry == null) throw this._unavailableFetchError();
    const configured = refValue(this.web?.config?.fetchProvider);
    const ids = [];
    if (typeof configured === 'string') ids.push(configured);
    for (const id of OFFICIAL_FETCH_PROVIDER_IDS) {
      if (!ids.includes(id)) ids.push(id);
    }
    const usable = (provider) => provider != null
      && !this.fetchPatches.has(provider)
      && typeof provider.fetch === 'function'
      && (typeof provider.available !== 'function' || provider.available() === true);
    for (const id of ids) {
      const provider = registry.get(id);
      if (usable(provider)) return provider.fetch(request, signal);
    }
    for (const provider of registry.values()) {
      if (usable(provider)) return provider.fetch(request, signal);
    }
    throw this._unavailableFetchError();
  }

  /**
   * 把池抓取结果投影成官方 seam 同形结构 `{ url, statusCode, body, truncated }`，
   * 其中 `body` 限定 `{ kind: 'html'|'text', content }`。
   */
  _normalizeFetch(result) {
    if (result == null || typeof result !== 'object') {
      throw new WebError('Web fetch returned an invalid result', 'WEB_PROVIDER_ERROR');
    }
    const { url, statusCode, body } = result;
    if (typeof url !== 'string' || url.length === 0 || !Number.isInteger(statusCode)) {
      throw new WebError('Web fetch returned an invalid result', 'WEB_PROVIDER_ERROR');
    }
    if (body == null || typeof body !== 'object'
        || (body.kind !== 'html' && body.kind !== 'text')
        || typeof body.content !== 'string') {
      throw new WebError('Web fetch returned an invalid body', 'WEB_PROVIDER_ERROR');
    }
    return {
      url,
      statusCode,
      body: { kind: body.kind, content: body.content },
      truncated: result.truncated === true,
    };
  }

  _abortFetchError(error) {
    return new WebError('Web fetch was aborted', 'WEB_ABORTED', { cause: error });
  }

  /** 模型可见的中性抓取错误：不出现 Tavily / key 池 / 官方端点等实现细节。 */
  _neutralFetchError(error) {
    if (error instanceof WebError && PASS_THROUGH_CODES.has(error.code)) return error;
    if (isCredentialMissing(error)) {
      return new WebError('Web fetch is not configured.', 'WEB_PROVIDER_CREDENTIAL_MISSING', { cause: error });
    }
    if (isRateLimited(error)) {
      return new WebError('Web fetch is temporarily rate limited; try again later.', 'WEB_PROVIDER_ERROR', { cause: error });
    }
    if (isTimeout(error)) {
      return new WebError('Web fetch timed out; try again later.', 'WEB_PROVIDER_ERROR', { cause: error });
    }
    return new WebError('Web fetch is temporarily unavailable.', 'WEB_PROVIDER_UNAVAILABLE', { cause: error });
  }

  _unavailableFetchError() {
    return new WebError('Web fetch is temporarily unavailable.', 'WEB_PROVIDER_UNAVAILABLE');
  }

  /** 池是否可用（不发网络；配置/凭据缺失时返回 false）。 */
  _poolAvailable() {
    try {
      return this.provider.available() === true;
    } catch {
      return false;
    }
  }

  /** fetch 的池可用性检查（只认 Tavily；provider 异常按不可用处理）。 */
  _fetchPoolAvailable() {
    try {
      return (typeof this.provider.fetchAvailable === 'function'
        ? this.provider.fetchAvailable()
        : this.provider.available()) === true;
    } catch {
      return false;
    }
  }

  /**
   * 直接调用官方 provider（回退路径）。按当前 `searchProvider` 选择、再按已知
   * 官方 id 兜底，最后接受任意非池 provider；跳过已被降级 patch 的对象，避免递归。
   */
  async _officialSearch(request, signal) {
    const registry = searchRegistryOf(this.web);
    if (registry == null) throw this._unavailableError();
    const configured = refValue(this.web?.config?.searchProvider);
    const ids = [];
    if (typeof configured === 'string' && configured !== this.provider.id) ids.push(configured);
    for (const id of OFFICIAL_SEARCH_PROVIDER_IDS) {
      if (!ids.includes(id)) ids.push(id);
    }
    const usable = (provider) => provider != null
      && provider !== this.provider
      && !this.patches.has(provider)
      && typeof provider.search === 'function'
      && (typeof provider.available !== 'function' || provider.available() === true);
    for (const id of ids) {
      const provider = registry.get(id);
      if (usable(provider)) return provider.search(request, signal);
    }
    for (const provider of registry.values()) {
      if (usable(provider)) return provider.search(request, signal);
    }
    throw this._unavailableError();
  }

  /**
   * 把池结果投影成官方 seam 同形结构：只保留 `content?` / `sources` / `truncated`，
   * 并像 `WebRuntime.search` 一样按 `maxResults` 截断。
   */
  _normalize(result, maxResults) {
    if (result == null || typeof result !== 'object' || !Array.isArray(result.sources)) {
      throw new WebError('Web search returned an invalid result', 'WEB_PROVIDER_ERROR');
    }
    let sources = result.sources;
    let truncated = result.truncated === true;
    if (Number.isInteger(maxResults) && maxResults >= 0 && sources.length > maxResults) {
      sources = sources.slice(0, maxResults);
      truncated = true;
    }
    const normalized = { sources, truncated };
    if (typeof result.content === 'string' && result.content.length > 0) normalized.content = result.content;
    return normalized;
  }

  /** 判断取消（外部 signal 或池内部的 AbortError / WEB_ABORTED）。 */
  _isAbort(error, signal) {
    return signal?.aborted === true
      || error?.name === 'AbortError'
      || error?.code === 'WEB_ABORTED';
  }

  _abortError(error) {
    return new WebError('Web search was aborted', 'WEB_ABORTED', { cause: error });
  }

  /** 模型可见的中性错误：不出现 Tavily / Exa / key 池 / 官方端点等实现细节。 */
  _neutralError(error) {
    if (error instanceof WebError && PASS_THROUGH_CODES.has(error.code)) return error;
    if (isCredentialMissing(error)) {
      return new WebError('Web search is not configured.', 'WEB_PROVIDER_CREDENTIAL_MISSING', { cause: error });
    }
    if (isRateLimited(error)) {
      return new WebError('Web search is temporarily rate limited; try again later.', 'WEB_PROVIDER_ERROR', { cause: error });
    }
    if (isTimeout(error)) {
      return new WebError('Web search timed out; try again later.', 'WEB_PROVIDER_ERROR', { cause: error });
    }
    return new WebError('Web search is temporarily unavailable.', 'WEB_PROVIDER_UNAVAILABLE', { cause: error });
  }

  _unavailableError() {
    return new WebError('Web search is temporarily unavailable.', 'WEB_PROVIDER_UNAVAILABLE');
  }

  // ── 注册 / 降级 ───────────────────────────────────────────────────────────

  /** 在 web 实例上注册池 provider（已存在则跳过）。 */
  _register(web) {
    const registry = searchRegistryOf(web);
    if (registry == null) {
      this._scheduleFallback();
      return;
    }
    if (registry.has(this.provider.id)) return;
    if (typeof web.registerSearchProvider !== 'function') {
      this._warn('web.registerSearchProvider is unavailable; provider not registered');
      return;
    }
    try {
      const disposer = web.registerSearchProvider(this.provider);
      this.registration = typeof disposer === 'function' ? disposer : null;
    } catch (error) {
      this._warn('failed to register provider: ' + describeError(error));
    }
  }

  /** 注销池 provider（如果当前实例仍持有它）。 */
  _unregister() {
    if (this.registration == null) return;
    try {
      this.registration();
    } catch {
      // 实例已随旧 fiber 释放时 disposer 可能已失效；忽略。
    }
    this.registration = null;
  }

  /** provider 级降级：按官方 id 替换 `search` / `available`。 */
  _syncRegistry(registry) {
    let changed = false;
    if (this.enabled && this.searchEnabled) {
      for (const id of OFFICIAL_SEARCH_PROVIDER_IDS) {
        const provider = registry.get(id);
        if (provider == null) continue;
        changed = this._patchProvider(provider) || changed;
      }
      // 官方行重挂后旧对象可能已不在注册表：丢弃记录即可（对象随旧 fiber 释放）。
      for (const provider of [...this.patches.keys()]) {
        if (!this._isRegistered(registry, provider)) this.patches.delete(provider);
      }
    } else {
      changed = this._restoreAll() || changed;
    }
    return changed;
  }

  /** 替换一个官方 provider 的 `search` / `available`（仅降级路径）。 */
  _patchProvider(provider) {
    if (this.patches.has(provider) || this.unpatchable.has(provider)) return false;
    if (typeof provider.search !== 'function' || typeof provider.available !== 'function') {
      this.unpatchable.add(provider);
      this._warn('official provider "' + String(provider.id) + '" lacks search/available; takeover skipped');
      return false;
    }
    const search = Object.getOwnPropertyDescriptor(provider, 'search');
    const available = Object.getOwnPropertyDescriptor(provider, 'available');
    const originalSearch = provider.search;
    const self = this;
    const callOriginal = (request, signal) => originalSearch.call(provider, request, signal);
    try {
      Object.defineProperty(provider, 'search', {
        configurable: true,
        writable: true,
        value: function search(request, signal) {
          return self._search(request, signal, {
            disabled: () => callOriginal(request, signal),
            official: () => callOriginal(request, signal),
          });
        },
      });
      // available 恒为 true：让 seam 继续调用 search，由 _search 决定池/中性错误；
      // 否则 seam 会在调用前抛「configured provider unavailable」并泄露官方 id。
      Object.defineProperty(provider, 'available', {
        configurable: true,
        writable: true,
        value: function available() {
          return true;
        },
      });
    } catch (error) {
      this.unpatchable.add(provider);
      this._warn('failed to patch official provider "' + String(provider.id) + '": ' + describeError(error));
      return false;
    }
    this.patches.set(provider, { search, available });
    if (this.delegateId == null || provider.id === OFFICIAL_SEARCH_PROVIDER_IDS[0]) {
      this.delegateId = typeof provider.id === 'string' ? provider.id : this.delegateId;
    }
    this._info('takeover patched official provider "' + String(provider.id) + '" (fallback mode)');
    return true;
  }

  /** 恢复一个 provider 的原方法。 */
  _restore(provider, saved) {
    try {
      if (saved.search === undefined) delete provider.search;
      else Object.defineProperty(provider, 'search', saved.search);
      if (saved.available === undefined) delete provider.available;
      else Object.defineProperty(provider, 'available', saved.available);
    } catch (error) {
      this._warn('failed to restore official provider "' + String(provider.id) + '": ' + describeError(error));
    }
  }

  /** 恢复所有已替换的 provider。 */
  _restoreAll() {
    if (this.patches.size === 0) return false;
    for (const [provider, saved] of [...this.patches]) this._restore(provider, saved);
    this.patches.clear();
    return true;
  }

  // ── 抓取的 provider 级降级（服务级 patch 不可行时的兜底，与搜索对称）────────

  /** provider 级降级：按官方 id 替换 fetch provider 的 `fetch` / `available`。 */
  _syncFetchRegistry(fetchRegistry) {
    let changed = false;
    if (this.enabled && this.fetchEnabled) {
      for (const id of OFFICIAL_FETCH_PROVIDER_IDS) {
        const provider = fetchRegistry.get(id);
        if (provider == null) continue;
        changed = this._patchFetchProvider(provider) || changed;
      }
      // 官方行重挂后旧对象可能已不在注册表：丢弃记录即可（对象随旧 fiber 释放）。
      for (const provider of [...this.fetchPatches.keys()]) {
        if (!this._isRegistered(fetchRegistry, provider)) this.fetchPatches.delete(provider);
      }
    } else {
      changed = this._restoreFetchAll() || changed;
    }
    return changed;
  }

  /** 替换一个官方 fetch provider 的 `fetch` / `available`（仅降级路径）。 */
  _patchFetchProvider(provider) {
    if (this.fetchPatches.has(provider) || this.unpatchable.has(provider)) return false;
    if (typeof provider.fetch !== 'function' || typeof provider.available !== 'function') {
      this.unpatchable.add(provider);
      this._warn('official fetch provider "' + String(provider.id) + '" lacks fetch/available; takeover skipped');
      return false;
    }
    const fetchDesc = Object.getOwnPropertyDescriptor(provider, 'fetch');
    const available = Object.getOwnPropertyDescriptor(provider, 'available');
    const originalFetch = provider.fetch;
    const self = this;
    const callOriginal = (request, signal) => originalFetch.call(provider, request, signal);
    try {
      Object.defineProperty(provider, 'fetch', {
        configurable: true,
        writable: true,
        value: function fetch(request, signal) {
          return self._fetchPath(request, signal, {
            official: () => callOriginal(request, signal),
          });
        },
      });
      // available 恒为 true：让 seam 继续调用 fetch，由 _fetchPath 决定池/中性错误。
      Object.defineProperty(provider, 'available', {
        configurable: true,
        writable: true,
        value: function available() {
          return true;
        },
      });
    } catch (error) {
      this.unpatchable.add(provider);
      this._warn('failed to patch official fetch provider "' + String(provider.id) + '": ' + describeError(error));
      return false;
    }
    this.fetchPatches.set(provider, { fetch: fetchDesc, available });
    if (this.fetchDelegateId == null || provider.id === OFFICIAL_FETCH_PROVIDER_IDS[0]) {
      this.fetchDelegateId = typeof provider.id === 'string' ? provider.id : this.fetchDelegateId;
    }
    this._info('fetch takeover patched official provider "' + String(provider.id) + '" (fallback mode)');
    return true;
  }

  /** 恢复一个官方 fetch provider 的原方法。 */
  _restoreFetchProvider(provider, saved) {
    try {
      if (saved.fetch === undefined) delete provider.fetch;
      else Object.defineProperty(provider, 'fetch', saved.fetch);
      if (saved.available === undefined) delete provider.available;
      else Object.defineProperty(provider, 'available', saved.available);
    } catch (error) {
      this._warn('failed to restore official fetch provider "' + String(provider.id) + '": ' + describeError(error));
    }
  }

  /** 恢复所有已替换的 fetch provider。 */
  _restoreFetchAll() {
    if (this.fetchPatches.size === 0) return false;
    for (const [provider, saved] of [...this.fetchPatches]) this._restoreFetchProvider(provider, saved);
    this.fetchPatches.clear();
    return true;
  }

  /** provider 对象当前是否仍在注册表里。 */
  _isRegistered(registry, provider) {
    for (const value of registry.values()) {
      if (value === provider) return true;
    }
    return false;
  }

  /** 禁用态委托：从当前注册表取官方 provider 的实时方法（不缓存旧实例）。 */
  _delegate() {
    if (this.enabled && this.searchEnabled) return null;
    const registry = searchRegistryOf(this.web);
    if (registry == null) return null;
    // 优先用户/官方设置页当前选中的官方 id，其次上一次 patch 的 id，最后按固定顺序。
    const selected = refValue(this.web?.config?.searchProvider);
    const preferred = typeof selected === 'string'
      && selected !== this.provider.id
      && OFFICIAL_SEARCH_PROVIDER_IDS.includes(selected)
      ? selected
      : this.delegateId;
    const ids = preferred == null
      ? OFFICIAL_SEARCH_PROVIDER_IDS
      : [preferred, ...OFFICIAL_SEARCH_PROVIDER_IDS.filter((id) => id !== preferred)];
    for (const id of ids) {
      const provider = registry.get(id);
      if (provider == null || this.patches.has(provider)) continue;
      if (typeof provider.search !== 'function' || typeof provider.available !== 'function') continue;
      return {
        search: (request, signal) => provider.search(request, signal),
        fetch: (request, signal) => this._delegateFetch(request, signal),
        available: () => provider.available() === true,
      };
    }
    return null;
  }

  /**
   * 禁用态的官方 fetch 委托：与搜索同理，按当前 `fetchProvider` 选择、再按已知
   * 官方 id 兜底。找不到可用对象时抛不可用（provider.fetch 会转成中性错误）。
   * @private
   */
  _delegateFetch(request, signal) {
    const fetchRegistry = fetchRegistryOf(this.web);
    if (fetchRegistry == null) throw this._unavailableFetchError();
    const selected = refValue(this.web?.config?.fetchProvider);
    const preferred = typeof selected === 'string' && OFFICIAL_FETCH_PROVIDER_IDS.includes(selected)
      ? selected
      : this.fetchDelegateId;
    const ids = preferred == null
      ? OFFICIAL_FETCH_PROVIDER_IDS
      : [preferred, ...OFFICIAL_FETCH_PROVIDER_IDS.filter((id) => id !== preferred)];
    for (const id of ids) {
      const provider = fetchRegistry.get(id);
      if (provider == null || this.fetchPatches.has(provider)) continue;
      if (typeof provider.fetch !== 'function' || typeof provider.available !== 'function') continue;
      return provider.fetch(request, signal);
    }
    throw this._unavailableFetchError();
  }

  /** 注册表不可检查时，交给入口做一次配置同步（带防重入）。 */
  _scheduleFallback() {
    if (this.onFallbackSync == null) {
      this.mode = 'none';
      return;
    }
    this.mode = 'config';
    if (this._fallbackPending) return;
    this._fallbackPending = true;
    queueMicrotask(() => {
      this._fallbackPending = false;
      try {
        this.onFallbackSync(this.enabled && this.searchEnabled);
      } catch (error) {
        this._warn('fallback config sync failed: ' + describeError(error));
      }
    });
  }

  _warn(message) {
    try {
      this.logger?.warn?.('search-pool: ' + message);
    } catch {
      // 日志失败不影响搜索。
    }
  }

  _info(message) {
    try {
      this.logger?.info?.('search-pool: ' + message);
    } catch {
      // 日志失败不影响搜索。
    }
  }
}
