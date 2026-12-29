/**
 * 外部内容进入模型前的纯函数守卫。
 *
 * 对照 DSH 0.4.0-rc.1 的 web_fetch 入口与 HTML 清洗语义：
 * - URL 只允许 http(s)、长度不超过 2048，且不得内嵌用户名/密码；
 * - 删除常见隐藏 HTML 块（script/style 等、hidden、aria-hidden=true、
 *   display:none、visibility:hidden）与注释；
 * - 删除 C0/C1 控制符、零宽字符和双向控制字符；行内字段折叠空白。
 *
 * 这些是纵深防御，不能替代 DSH `dsh-tool-web` 仍在追加的不可信边界声明，
 * 也不能替代宿主沙箱、审批或模型层的指令层级训练。
 * @module search-pool/core/external-content
 */

/** 单个抓取 URL 的最大长度，对齐 DSH web-fetch-http 的入口限制。 */
export const MAX_EXTERNAL_URL_LENGTH = 2048;

/** 不可见字符：C0/C1 控制符（保留 \t、\n、\r）、零宽字符、Bidi 控制符。 */
const INVISIBLE_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/gu;

/** 整个元素都应删除的标签（不只看标签本身是否有 hidden 属性）。 */
const DROPPED_ELEMENTS = new Set([
  'script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed',
]);

/** HTML 空元素：没有闭合标签，不能压进元素栈。 */
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/** 读取标签上的一个属性值（支持双引号、单引号和无引号形式）。 */
function attrValue(tag, name) {
  const re = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`,
    'i',
  );
  const match = re.exec(tag);
  if (match == null) return undefined;
  return match[1] ?? match[2] ?? match[3] ?? '';
}

/** 该开始标签是否为应删除的隐藏内容（对齐 dsh-tool-web 的 removeNonVisibleContent）。 */
function isHiddenTag(tag, name) {
  if (DROPPED_ELEMENTS.has(name)) return true;
  if (/\shidden(?=[\s=/>])/i.test(tag)) return true;
  if ((attrValue(tag, 'aria-hidden') ?? '').trim().toLowerCase() === 'true') return true;
  const style = attrValue(tag, 'style') ?? '';
  if (/(?:^|;)\s*display\s*:\s*none\s*(?:!important\s*)?(?:;|$)/i.test(style)) return true;
  if (/(?:^|;)\s*visibility\s*:\s*(?:hidden|collapse)\s*(?:!important\s*)?(?:;|$)/i.test(style)) return true;
  if (name === 'input' && (attrValue(tag, 'type') ?? '').trim().toLowerCase() === 'hidden') return true;
  return false;
}

/** 找到开始于 `<` 的标签结尾（忽略引号里的 `>`）；找不到返回 -1。 */
function findTagEnd(text, start) {
  let quote = null;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>') return i + 1;
  }
  return -1;
}

/**
 * 删除隐藏 HTML 块与注释，保留正常正文和普通标签。
 * 使用简单的元素栈处理嵌套的隐藏容器；未闭合的隐藏块按 fail-closed 丢弃到文末。
 * @param {string} text
 * @returns {string}
 */
export function stripHiddenHtmlBlocks(text) {
  if (typeof text !== 'string' || text.length === 0 || text.indexOf('<') === -1) return text;
  let out = '';
  let cursor = 0;
  let i = 0;
  let hiddenDepth = 0;
  /** @type {{name: string, hidden: boolean}[]} */
  const stack = [];

  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt === -1) break;

    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end === -1) {
        if (hiddenDepth === 0) out += text.slice(cursor, lt);
        cursor = text.length;
        break;
      }
      if (hiddenDepth === 0) out += text.slice(cursor, lt);
      i = end + 3;
      cursor = i;
      continue;
    }

    const end = findTagEnd(text, lt);
    if (end === -1) break;
    const raw = text.slice(lt, end);
    const match = /^<\s*(\/?)\s*([a-zA-Z][\w:-]*)/.exec(raw);
    if (match == null) {
      i = lt + 1;
      continue;
    }

    const visibleBefore = hiddenDepth === 0;
    if (visibleBefore) out += text.slice(cursor, lt);
    const closing = match[1] === '/';
    const name = match[2].toLowerCase();

    if (closing) {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].name !== name) continue;
        const removed = stack.splice(k);
        for (const entry of removed) if (entry.hidden) hiddenDepth -= 1;
        break;
      }
      if (visibleBefore) out += raw;
    } else {
      const selfClosing = /\/\s*>$/.test(raw) || VOID_ELEMENTS.has(name);
      const hidden = isHiddenTag(raw, name);
      if (!selfClosing) stack.push({ name, hidden });
      if (hidden && !selfClosing) hiddenDepth += 1;
      if (visibleBefore && !hidden) out += raw;
    }

    i = end;
    cursor = end;
  }

  if (hiddenDepth === 0) out += text.slice(cursor);
  return out;
}

/**
 * 规范一段来自外部网页的文本：去不可见字符、统一换行、删隐藏 HTML 块。
 * 保留正常换行（用于正文/markdown），不改变普通中英文内容。
 * @param {string} text
 * @returns {string}
 */
export function sanitizeExternalText(text) {
  if (typeof text !== 'string' || text.length === 0) return text;
  const withoutInvisible = text.replace(INVISIBLE_CHARS_RE, '').replace(/\r\n?/g, '\n');
  return stripHiddenHtmlBlocks(withoutInvisible);
}

/**
 * 行内字段（title/snippet/publishedAt 等）的规范：去不可见字符并折叠所有空白，
 * 避免换行伪造搜索结果条目或“系统指令”段落。
 * @param {string} text
 * @returns {string}
 */
export function sanitizeExternalInlineText(text) {
  if (typeof text !== 'string') return text;
  return sanitizeExternalText(text).replace(/\s+/gu, ' ').trim();
}

/**
 * 校验抓取 URL 的入口约束（与 DSH web-fetch-http/policy.ts 的 validateFetchUrl 对齐）。
 * 不返回异常，方便无 DSH 依赖的核心层单测和服务层转成 WebError。
 * @param {unknown} input
 * @returns {{ok: true, url: URL} | {ok: false, code: 'WEB_INVALID_URL' | 'WEB_BLOCKED_URL', message: string}}
 */
export function validateExternalFetchUrl(input) {
  if (typeof input !== 'string' || input.trim().length === 0) {
    return { ok: false, code: 'WEB_INVALID_URL', message: 'Web fetch requires a URL' };
  }
  if (input.length > MAX_EXTERNAL_URL_LENGTH) {
    return {
      ok: false,
      code: 'WEB_INVALID_URL',
      message: `URL exceeds the maximum length of ${MAX_EXTERNAL_URL_LENGTH}`,
    };
  }
  let url;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, code: 'WEB_INVALID_URL', message: 'Web fetch received an invalid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, code: 'WEB_INVALID_URL', message: 'Web fetch supports only http and https URLs' };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return { ok: false, code: 'WEB_BLOCKED_URL', message: 'credentials in URLs are not allowed' };
  }
  return { ok: true, url };
}

/** 两个 URL 是否同源（用于拒绝抓取结果的跨源最终地址）。 */
export function isSameOriginUrl(a, b) {
  try {
    const left = a instanceof URL ? a : new URL(a);
    const right = b instanceof URL ? b : new URL(b);
    return left.protocol === right.protocol && left.hostname === right.hostname && left.port === right.port;
  } catch {
    return false;
  }
}

/**
 * 清洗搜索结果的字符串字段；丢弃非 http(s) 或带内嵌凭据的来源 URL。
 * 不改输入对象，返回新对象/新数组（原对象可被缓存复用）。
 * @param {object} result
 * @returns {object}
 */
export function sanitizeSearchResult(result) {
  if (result == null || typeof result !== 'object') return result;
  const out = { ...result };
  if (typeof out.content === 'string') out.content = sanitizeExternalText(out.content);
  if (!Array.isArray(out.sources)) return out;

  const sources = [];
  for (const source of out.sources) {
    if (source == null || typeof source !== 'object' || typeof source.url !== 'string') continue;
    const rawUrl = sanitizeExternalInlineText(source.url);
    if (!validateExternalFetchUrl(rawUrl).ok) continue;
    const clean = { ...source, url: rawUrl };
    for (const field of ['title', 'snippet', 'summary', 'publishedAt']) {
      if (typeof clean[field] === 'string') clean[field] = sanitizeExternalInlineText(clean[field]);
    }
    sources.push(clean);
  }
  out.sources = sources;
  return out;
}

/**
 * 清洗抓取结果：保留 seam 结构，清洗 url 与 body.content，不修改原对象。
 * @param {object} result
 * @returns {object}
 */
export function sanitizeFetchResult(result) {
  if (result == null || typeof result !== 'object') return result;
  const out = { ...result };
  if (typeof out.url === 'string') out.url = sanitizeExternalInlineText(out.url);
  if (out.body != null && typeof out.body === 'object' && typeof out.body.content === 'string') {
    out.body = { ...out.body, content: sanitizeExternalText(out.body.content) };
  }
  return out;
}
