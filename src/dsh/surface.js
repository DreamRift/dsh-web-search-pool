/**
 * Host JSON API：用量查询与备份/恢复。
 *
 * 仅在宿主提供 `webServer` 时由 index.js 通过 `ctx.inject(['webServer'], ...)` 注册，
 * 无头 profile 自然不挂载（index.js 静默降级），不影响核心搜索。
 *
 * 安全边界对齐宿主机其他管理面：
 * - 只接受 loopback Host（127.0.0.1 / localhost / [::1]）防 DNS rebinding；
 * - Origin 存在时必须同源；POST 无 Origin（脚本）时必须带 `x-web-search-pool: 1`；
 * - 每来源地址限流；请求体有字节上限；响应一律 no-store，且不含任何 CORS 头；
 * - 密钥明文只出现在用户主动导出的备份下载里（可再加密），不进日志与错误体。
 *
 * 备份格式（formatVersion 1）：
 * 明文：{ format, formatVersion, pluginVersion, exportedAt, encrypted: false, config, credentials }
 * 加密：{ format, formatVersion, pluginVersion, exportedAt, encrypted: true, crypto, ciphertext }
 *   crypto = { kdf: 'scrypt', N, r, p, salt, cipher: 'aes-256-gcm', iv, tag }（salt/iv/tag base64）
 *   ciphertext 为 `{ config, credentials }` JSON 的 AES-256-GCM 密文（base64），AAD 绑定格式与版本。
 *
 * 恢复顺序：校验格式/版本 → 解密 → 校验配置（schemastery）→ 差异预览 → 先写凭据再写配置；
 * 任一步失败回滚已写内容，原配置保留。
 * @module dsh-web-search-pool/surface
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials';
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';
import { Config } from './config.js';

/** 备份格式标识与当前版本。 */
export const BACKUP_FORMAT = 'dsh-web-search-pool-backup';
export const BACKUP_FORMAT_VERSION = 1;

/** 路由路径（固定、exact 匹配）。 */
export const API_PATHS = Object.freeze({
  usage: '/api/web-search-pool/usage',
  usageRefresh: '/api/web-search-pool/usage/refresh',
  backup: '/api/web-search-pool/backup',
  restore: '/api/web-search-pool/backup/restore',
});

const CUSTOM_HEADER = 'x-web-search-pool';
const PASSWORD_HEADER = 'x-web-search-pool-password';
const JSON_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
});
const BODY_LIMIT_BYTES = 512 * 1024;
const PASSWORD_MAX_LENGTH = 256;
const WINDOW_MS = 60_000;
const RATE_LIMITS = Object.freeze({ usage: 120, refresh: 20, backup: 20, restore: 10 });

const SCRYPT = Object.freeze({ N: 32768, r: 8, p: 1, keylen: 32 });
const AAD = Buffer.from(`${BACKUP_FORMAT}:${BACKUP_FORMAT_VERSION}`, 'utf8');

/** 插件版本（备份里记录，便于跨版本识别）。 */
function readPluginVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const PLUGIN_VERSION = readPluginVersion();

/** 恢复流程的可预期错误（带 HTTP 状态与稳定错误码）。 */
export class BackupError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
    this.status = status;
  }
}

function errorText(error) {
  return error && typeof error.message === 'string' && error.message !== '' ? error.message : String(error);
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/* ------------------------------------------------------------------ *
 * 请求安全闸：Host / Origin / 方法 / CSRF / 限流
 * ------------------------------------------------------------------ */

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost']);
const LOOPBACK_V6 = '::1';

function stripBrackets(value) {
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

/**
 * 解析 Host 头：只接受 127.0.0.1 / localhost / [::1]，可带端口。
 * @returns {{ hostname: string, port: number | null } | null}
 */
export function parseLoopbackHost(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '' || /[\s/\\@?#]/.test(text)) return null;
  if (text.startsWith('[')) {
    const match = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(text);
    if (!match || match[1].toLowerCase() !== LOOPBACK_V6) return null;
    const port = match[2] === undefined ? null : Number(match[2]);
    if (port !== null && (port < 1 || port > 65535)) return null;
    return { hostname: `[${LOOPBACK_V6}]`, port };
  }
  const colon = text.indexOf(':');
  let name = text;
  let portText = null;
  if (colon !== -1) {
    if (text.indexOf(':', colon + 1) !== -1) return null;
    name = text.slice(0, colon);
    portText = text.slice(colon + 1);
    if (!/^\d{1,5}$/.test(portText)) return null;
  }
  const hostname = name.toLowerCase();
  if (!LOOPBACK_NAMES.has(hostname)) return null;
  const port = portText === null ? null : Number(portText);
  if (port !== null && (port < 1 || port > 65535)) return null;
  return { hostname, port };
}

/** Origin 必须与 Host 同协议族/主机/端口；`null` 与非法 Origin 一律拒绝。 */
export function isSameOrigin(origin, hostInfo) {
  if (typeof origin !== 'string' || !hostInfo) return false;
  const text = origin.trim();
  if (text === '' || text.toLowerCase() === 'null') return false;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return false;
  if (stripBrackets(parsed.hostname).toLowerCase() !== stripBrackets(hostInfo.hostname).toLowerCase()) return false;
  if (hostInfo.port === null) return parsed.port === '';
  const expected = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);
  return expected === hostInfo.port;
}

function headerValue(req, name) {
  const value = req && req.headers ? req.headers[name] : undefined;
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : null;
  return typeof value === 'string' ? value : null;
}

function clientKey(req) {
  const address = req && req.socket && typeof req.socket.remoteAddress === 'string' ? req.socket.remoteAddress : '';
  const normalized = address.startsWith('::ffff:') ? address.slice(7) : address;
  return normalized === '' ? 'unknown' : normalized;
}

/** 每来源地址固定窗口限流（时间可注入，便于测试）。 */
export function createRateLimiter({ limit, windowMs = WINDOW_MS, now = Date.now }) {
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 1;
  const window = Number.isFinite(windowMs) && windowMs > 0 ? Math.trunc(windowMs) : WINDOW_MS;
  const clock = typeof now === 'function' ? now : Date.now;
  /** @type {Map<string, { start: number, count: number }>} */
  const buckets = new Map();
  function take(key) {
    const name = typeof key === 'string' && key !== '' ? key : 'unknown';
    const current = Number(clock());
    const bucket = buckets.get(name);
    if (bucket == null || current < bucket.start || current - bucket.start >= window) {
      buckets.set(name, { start: Number.isFinite(current) ? current : 0, count: 1 });
      return { ok: true, retryAfterMs: 0 };
    }
    if (bucket.count >= cap) return { ok: false, retryAfterMs: Math.max(0, window - (current - bucket.start)) };
    bucket.count += 1;
    return { ok: true, retryAfterMs: 0 };
  }
  return { take, clear: () => buckets.clear() };
}

/**
 * 每个请求先过的安全闸；返回 null 表示放行。
 * 顺序：Host → Origin → 方法 → CSRF（POST）→ 限流。
 */
function checkRequest(req, methods, limiter) {
  const host = parseLoopbackHost(headerValue(req, 'host'));
  if (host == null) return { status: 403, body: { error: 'forbidden' } };
  const origin = headerValue(req, 'origin');
  if (origin !== null && origin !== '' && !isSameOrigin(origin, host)) return { status: 403, body: { error: 'forbidden' } };
  const method = typeof req.method === 'string' ? req.method.toUpperCase() : '';
  if (!methods.includes(method)) {
    return {
      status: 405,
      body: { error: 'method-not-allowed', allow: methods.slice() },
      headers: { allow: methods.join(', ') },
    };
  }
  if (method !== 'GET') {
    // 浏览器同源 fetch 必带 Origin；无 Origin 的脚本调用需显式自定义头（跨站表单发不出来）。
    if ((origin === null || origin === '') && headerValue(req, CUSTOM_HEADER) !== '1') {
      return { status: 403, body: { error: 'forbidden' } };
    }
  }
  const verdict = limiter.take(clientKey(req));
  if (!verdict.ok) {
    return {
      status: 429,
      body: { error: 'too-many-requests', retryAfterMs: verdict.retryAfterMs },
      headers: { 'retry-after': String(Math.max(1, Math.ceil(verdict.retryAfterMs / 1000))) },
    };
  }
  return null;
}

function sendJson(res, status, payload, extraHeaders) {
  if (!res || res.writableEnded) return;
  let text;
  let code = status;
  try {
    text = JSON.stringify(payload);
  } catch {
    code = 500;
    text = '{"error":"internal"}';
  }
  const headers = extraHeaders ? { ...JSON_HEADERS, ...extraHeaders } : JSON_HEADERS;
  try {
    if (!res.headersSent) res.writeHead(code, headers);
    res.end(text);
  } catch {
    try { res.destroy(); } catch { /* 连接已断开 */ }
  }
}

/** 读请求体并按累计字节限流；超限后的块不进内存（排空剩余字节后回 413）。 */
function readBody(req, limit) {
  const declared = Number(headerValue(req, 'content-length'));
  if (Number.isFinite(declared) && declared > limit) return Promise.resolve({ ok: false, code: 'too-large' });
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (result.ok !== true) chunks.length = 0;
      resolve(result);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buffer.length;
      if (size > limit) { finish({ ok: false, code: 'too-large' }); return; }
      chunks.push(buffer);
    });
    req.on('end', () => finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', () => finish({ ok: false, code: 'read-error' }));
    req.on('aborted', () => finish({ ok: false, code: 'read-error' }));
  });
}

/**
 * 读 JSON 对象请求体；失败时已写好响应并返回 null。`allowEmpty` 时空体视作 `{}`。
 * @returns {Promise<{ value: Record<string, unknown> } | null>}
 */
async function readJsonObject(req, res, { allowEmpty = false } = {}) {
  const raw = await readBody(req, BODY_LIMIT_BYTES);
  if (raw.ok !== true) {
    if (raw.code === 'too-large') {
      try { req.resume(); } catch { /* 已结束 */ }
      sendJson(res, 413, { error: 'payload-too-large', message: `请求体超过 ${BODY_LIMIT_BYTES} 字节上限` });
      return null;
    }
    sendJson(res, 400, { error: 'bad-request', message: '读取请求体失败' });
    return null;
  }
  const text = raw.text.trim();
  if (text === '') {
    if (allowEmpty) return { value: {} };
    sendJson(res, 400, { error: 'bad-json', message: '请求体不能为空' });
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    sendJson(res, 400, { error: 'bad-json', message: '请求体不是合法的 JSON' });
    return null;
  }
  if (!isPlainObject(parsed)) {
    sendJson(res, 400, { error: 'bad-json', message: '请求体必须是 JSON 对象' });
    return null;
  }
  return { value: parsed };
}

/* ------------------------------------------------------------------ *
 * 备份：凭据收集、加解密、差异与恢复
 * ------------------------------------------------------------------ */

/** 从配置里递归收集凭据引用名（apiKeyEnv / credentialRef；headers 不扫描）。 */
export function collectCredentialRefs(config) {
  const refs = new Set();
  const walk = (value, depth) => {
    if (depth > 10 || value == null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if ((key === 'apiKeyEnv' || key === 'credentialRef') && typeof child === 'string' && isCredentialRefName(child)) refs.add(child);
      else if (key !== 'headers') walk(child, depth + 1);
    }
  };
  walk(config, 0);
  return [...refs];
}

/** 解析凭据引用明文（已挂载的凭据服务是权威来源，仅在没有服务时读启动环境）；仅用于导出备份。 */
async function resolveSecret(ctx, ref) {
  const credentials = ctx?.get?.('credentials');
  if (credentials != null && typeof credentials.resolve === 'function') {
    try {
      const resolved = await credentials.resolve(credentialRef(ref));
      return typeof resolved?.value === 'string' && resolved.value.length > 0 ? resolved.value : undefined;
    } catch {
      return undefined;
    }
  }
  try {
    const ambient = launchEnvironmentOf(ctx).get(credentialRef(ref));
    if (typeof ambient?.value === 'string' && ambient.value.length > 0) return ambient.value;
  } catch {
    // 没有启动环境服务：视为未配置。
  }
  return undefined;
}

function decodeBase64(value, expectedLength, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) throw new Error(`bad ${label}`);
  const buffer = Buffer.from(value, 'base64');
  if (buffer.length !== expectedLength) throw new Error(`bad ${label}`);
  return buffer;
}

function validateScryptParams(params) {
  const { N, r, p } = params ?? {};
  if (!Number.isInteger(N) || N < 16384 || N > 65536 || (N & (N - 1)) !== 0) throw new Error('bad scrypt N');
  if (!Number.isInteger(r) || r < 1 || r > 8) throw new Error('bad scrypt r');
  if (!Number.isInteger(p) || p < 1 || p > 4) throw new Error('bad scrypt p');
  return { N, r, p };
}

/** 用 scrypt 派生 32 字节密钥并 AES-256-GCM 加密（格式与版本作 AAD）。 */
export function encryptBackup(data, password) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 256 * SCRYPT.N * SCRYPT.r,
  });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(data), 'utf8')), cipher.final()]);
  return {
    crypto: {
      kdf: 'scrypt',
      N: SCRYPT.N,
      r: SCRYPT.r,
      p: SCRYPT.p,
      salt: salt.toString('base64'),
      cipher: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
    },
    ciphertext: ciphertext.toString('base64'),
  };
}

/** 解密备份；任何格式/密钥/认证失败统一抛 BackupError('decrypt-failed')。 */
export function decryptBackup(payload, password) {
  try {
    const crypto = payload?.crypto;
    if (!isPlainObject(crypto) || crypto.kdf !== 'scrypt' || crypto.cipher !== 'aes-256-gcm') throw new Error('bad crypto');
    const { N, r, p } = validateScryptParams(crypto);
    const salt = decodeBase64(crypto.salt, 16, 'salt');
    const iv = decodeBase64(crypto.iv, 12, 'iv');
    const tag = decodeBase64(crypto.tag, 16, 'tag');
    if (typeof payload.ciphertext !== 'string' || payload.ciphertext.length === 0 || payload.ciphertext.length > 1_600_000) {
      throw new Error('bad ciphertext');
    }
    const ciphertext = Buffer.from(payload.ciphertext, 'base64');
    const key = scryptSync(password, salt, 32, { N, r, p, maxmem: 256 * N * r });
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const data = JSON.parse(plain);
    if (!isPlainObject(data)) throw new Error('bad payload');
    return data;
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError('decrypt-failed', '密码不正确或备份已损坏');
  }
}

/** 导出备份对象：收集全部凭据引用并解析明文；带密码时整体加密。 */
export async function exportBackup({ config, ctx, password, now = Date.now }) {
  if (!isPlainObject(config)) throw new BackupError('config-unavailable', '读取配置失败', 503);
  const credentials = {};
  for (const ref of collectCredentialRefs(config)) {
    const value = await resolveSecret(ctx, ref);
    if (value != null) credentials[ref] = value;
  }
  const exportedAt = new Date(now()).toISOString();
  const base = {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    pluginVersion: PLUGIN_VERSION,
    exportedAt,
    encrypted: false,
    config,
    credentials,
  };
  if (typeof password !== 'string' || password === '') return base;
  const { crypto, ciphertext } = encryptBackup({ config, credentials }, password);
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    pluginVersion: PLUGIN_VERSION,
    exportedAt,
    encrypted: true,
    crypto,
    ciphertext,
  };
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

/** 对象数组的稳定身份字段：凭据 key 用 apiKeyEnv，自定义来源用 id；其他数组整体比较。 */
function identityField(before, after) {
  const samples = [...before, ...after];
  if (samples.length === 0 || !samples.every(isPlainObject)) return null;
  if (samples.some((item) => Object.prototype.hasOwnProperty.call(item, 'apiKeyEnv'))) return 'apiKeyEnv';
  if (samples.some((item) => Object.prototype.hasOwnProperty.call(item, 'id'))) return 'id';
  return null;
}

function indexByIdentity(list, field) {
  const map = new Map();
  list.forEach((item, index) => {
    const raw = item[field];
    const id = typeof raw === 'string' && raw !== '' ? raw : `#${index}`;
    if (!map.has(id)) map.set(id, item);
  });
  return map;
}

/**
 * 递归对比配置：普通对象逐字段；带身份字段的对象数组（keys / custom）按条目比对，
 * 便于预览展示新增/修改/删除；其余（普通数组/标量）整体比较。
 */
function diffValues(before, after, path, out) {
  if (isPlainObject(before) && isPlainObject(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const childPath = path === '' ? key : `${path}.${key}`;
      const hasBefore = Object.prototype.hasOwnProperty.call(before, key);
      const hasAfter = Object.prototype.hasOwnProperty.call(after, key);
      if (!hasBefore) out.added.push({ path: childPath, value: after[key] });
      else if (!hasAfter) out.removed.push({ path: childPath, value: before[key] });
      else diffValues(before[key], after[key], childPath, out);
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const field = identityField(before, after);
    if (field != null) {
      const beforeMap = indexByIdentity(before, field);
      const afterMap = indexByIdentity(after, field);
      for (const [id, item] of beforeMap) {
        const childPath = `${path}[${id}]`;
        if (!afterMap.has(id)) out.removed.push({ path: childPath, value: item });
        else diffValues(item, afterMap.get(id), childPath, out);
      }
      for (const [id, item] of afterMap) {
        if (!beforeMap.has(id)) out.added.push({ path: `${path}[${id}]`, value: item });
      }
      return;
    }
  }
  if (!deepEqual(before, after)) out.modified.push({ path, before, after });
}

function hasForbiddenKey(value) {
  if (Array.isArray(value)) return value.some(hasForbiddenKey);
  if (!isPlainObject(value)) return false;
  return Object.keys(value).some((key) => key === '__proto__' || key === 'constructor' || key === 'prototype' || hasForbiddenKey(value[key]));
}

/** 把 schemastery 校验结果里的 volatile Ref 解包成普通值。 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');
function materialize(value) {
  if (Array.isArray(value)) return value.map(materialize);
  if (value != null && typeof value === 'object') {
    if (typeof value.get === 'function' && value[VOLATILE_WRITE] != null) return materialize(value.get());
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = materialize(child);
    return out;
  }
  return value;
}

/** 用当前插件的 Config schema 校验备份配置（校验失败 → invalid-backup）。 */
function normalizeConfig(candidate) {
  if (!isPlainObject(candidate)) throw new BackupError('invalid-backup', '备份缺少配置对象');
  if (hasForbiddenKey(candidate)) throw new BackupError('invalid-backup', '备份配置包含非法字段');
  let result;
  try {
    result = Config['~standard'].validate(candidate);
  } catch (error) {
    throw new BackupError('invalid-backup', `配置校验失败：${errorText(error)}`);
  }
  if (result == null || Array.isArray(result.issues) && result.issues.length > 0) {
    const message = result?.issues?.[0]?.message ?? '未知错误';
    throw new BackupError('invalid-backup', `配置校验失败：${message}`);
  }
  return materialize(result.value);
}

/** 校验并解包备份载荷（加密的先解密）。 */
function readBackupPayload(payload, password) {
  if (!isPlainObject(payload)) throw new BackupError('invalid-backup', '备份内容必须是 JSON 对象');
  if (payload.format !== BACKUP_FORMAT) throw new BackupError('invalid-backup', '不是本插件的备份文件');
  if (payload.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new BackupError('unsupported-version', `不支持的备份版本：${String(payload.formatVersion)}`);
  }
  if (payload.encrypted === true) {
    if (typeof password !== 'string' || password === '') throw new BackupError('decrypt-failed', '加密备份需要密码');
    const data = decryptBackup(payload, password);
    if (!isPlainObject(data.config) || !isPlainObject(data.credentials ?? {})) {
      throw new BackupError('invalid-backup', '解密后的备份结构不完整');
    }
    return { config: data.config, credentials: data.credentials ?? {}, encrypted: true };
  }
  if (payload.encrypted !== false && payload.encrypted !== undefined) {
    throw new BackupError('invalid-backup', 'encrypted 字段必须是布尔值');
  }
  if (!isPlainObject(payload.credentials ?? {})) throw new BackupError('invalid-backup', '凭据段必须是 JSON 对象');
  return { config: payload.config, credentials: payload.credentials ?? {}, encrypted: false };
}

/** 凭据差异：只报告需要写入的 added/modified（不删除备份之外的现有凭据），不返回明文。 */
async function diffCredentials(ctx, backupCredentials) {
  const added = [];
  const modified = [];
  const writes = [];
  for (const [ref, value] of Object.entries(backupCredentials)) {
    if (!isCredentialRefName(ref)) throw new BackupError('invalid-backup', `凭据引用名无效：${ref}`);
    if (typeof value !== 'string' || value.length === 0) throw new BackupError('invalid-backup', `凭据 ${ref} 的值无效`);
    const previous = await resolveSecret(ctx, ref);
    if (previous === value) continue;
    if (previous === undefined) added.push({ path: `credentials.${ref}`, secret: true });
    else modified.push({ path: `credentials.${ref}`, secret: true });
    writes.push({ ref, value, previous });
  }
  return { added, modified, writes };
}

async function rollbackCredentials(ctx, writes) {
  const credentials = ctx?.get?.('credentials');
  if (credentials == null) return;
  for (const write of [...writes].reverse()) {
    try {
      if (write.previous === undefined) {
        if (typeof credentials.unset === 'function') await credentials.unset(credentialRef(write.ref));
      } else {
        await credentials.set(credentialRef(write.ref), write.previous);
      }
    } catch {
      // 回滚尽力而为：失败不掩盖最初的错误。
    }
  }
}

/**
 * 恢复备份：校验 → 差异预览 →（apply 时）先写凭据再写配置；失败回滚。
 * @param {object} deps
 * @param {object} deps.payload 备份对象。
 * @param {string} [deps.password] 加密备份的密码。
 * @param {boolean} [deps.apply] true 时真正写入；缺省只预览。
 * @param {object} deps.ctx 插件上下文（ctx.get('credentials')）。
 * @param {() => object} deps.readConfig 读取当前配置快照（普通值）。
 * @param {(next: object) => Promise<void>} [deps.applyConfig] 写入配置（loader.update）。
 * @returns {Promise<object>} 预览或应用结果。
 */
export async function restoreBackup({ payload, password, apply = false, ctx, readConfig, applyConfig }) {
  const { config: rawConfig, credentials: rawCredentials, encrypted } = readBackupPayload(payload, password);
  const nextConfig = normalizeConfig(rawConfig);
  const currentConfig = normalizeConfig(typeof readConfig === 'function' ? readConfig() : {});

  const diff = { added: [], modified: [], removed: [] };
  diffValues(currentConfig, nextConfig, '', diff);
  const credentialDiff = await diffCredentials(ctx, rawCredentials);
  diff.added.push(...credentialDiff.added);
  diff.modified.push(...credentialDiff.modified);
  const changed = diff.added.length + diff.modified.length + diff.removed.length > 0;
  const preview = {
    ok: true,
    applied: false,
    encrypted,
    pluginVersion: PLUGIN_VERSION,
    formatVersion: BACKUP_FORMAT_VERSION,
    changed,
    diff,
    warnings: [],
  };
  if (!apply) return preview;
  if (!changed) return { ...preview, applied: true };

  const credentials = ctx?.get?.('credentials');
  if (credentialDiff.writes.length > 0 && (credentials == null || typeof credentials.set !== 'function')) {
    throw new BackupError('credentials-unavailable', '凭据服务不可用，未写入任何变更', 503);
  }
  if (typeof applyConfig !== 'function') {
    throw new BackupError('config-unavailable', '配置写入通道不可用，未写入任何变更', 503);
  }

  const written = [];
  try {
    for (const write of credentialDiff.writes) {
      await credentials.set(credentialRef(write.ref), write.value);
      written.push(write);
    }
  } catch {
    await rollbackCredentials(ctx, written);
    throw new BackupError('restore-failed', '写入凭据失败，已恢复原凭据，配置未改动', 500);
  }

  try {
    await applyConfig(nextConfig);
  } catch {
    try { await applyConfig(currentConfig); } catch { /* 保留原配置的尽力回滚 */ }
    await rollbackCredentials(ctx, written);
    throw new BackupError('restore-failed', '写入配置失败，已恢复原凭据并保留原配置', 500);
  }
  return { ...preview, applied: true };
}

function formatTimestamp(time) {
  const date = new Date(time);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

/* ------------------------------------------------------------------ *
 * 路由注册
 * ------------------------------------------------------------------ */

/**
 * 在宿主 webServer 上注册四条 exact JSON 路由。
 * @param {object} deps
 * @param {object} deps.webServer 宿主 webServer（register({kind, path, handler}) → disposer）。
 * @param {object} deps.ctx 插件上下文。
 * @param {object} deps.usage UsageService。
 * @param {() => object} deps.readConfig 当前生效配置快照。
 * @param {(next: object) => Promise<void>} deps.applyConfig 写入配置。
 * @param {object} [deps.logger]
 * @param {() => number} [deps.now]
 * @returns {{ routes: string[], unregister: () => void }}
 */
export function registerSurface({ webServer, ctx, usage, readConfig, applyConfig, logger, now = Date.now } = {}) {
  if (webServer == null || typeof webServer.register !== 'function') {
    return { routes: [], unregister() {} };
  }
  let disposed = false;
  const removers = [];
  const registered = [];
  const limiters = {
    usage: createRateLimiter({ limit: RATE_LIMITS.usage, now }),
    refresh: createRateLimiter({ limit: RATE_LIMITS.refresh, now }),
    backup: createRateLimiter({ limit: RATE_LIMITS.backup, now }),
    restore: createRateLimiter({ limit: RATE_LIMITS.restore, now }),
  };

  const sendUsage = async (res, refresh) => {
    const snapshot = usage == null ? null : await usage.snapshot({ refresh });
    if (snapshot == null) {
      sendJson(res, 503, { error: 'unavailable', message: '用量服务不可用' });
      return;
    }
    sendJson(res, 200, snapshot);
  };

  const routeDefs = [
    {
      path: API_PATHS.usage,
      methods: ['GET'],
      limiter: limiters.usage,
      handle: (req, res) => sendUsage(res, false),
    },
    {
      path: API_PATHS.usageRefresh,
      methods: ['POST'],
      limiter: limiters.refresh,
      handle: async (req, res) => {
        const parsed = await readJsonObject(req, res, { allowEmpty: true });
        if (parsed == null) return;
        await sendUsage(res, true);
      },
    },
    {
      path: API_PATHS.backup,
      methods: ['GET'],
      limiter: limiters.backup,
      handle: async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://placeholder.local');
        let password = headerValue(req, PASSWORD_HEADER);
        if (password == null) password = url.searchParams.get('password');
        if (typeof password !== 'string' || password === '') password = undefined;
        if (password != null && password.length > PASSWORD_MAX_LENGTH) {
          sendJson(res, 400, { error: 'bad-request', message: '密码过长' });
          return;
        }
        let config;
        try {
          config = typeof readConfig === 'function' ? readConfig() : null;
        } catch (error) {
          throw new BackupError('config-unavailable', '读取配置失败：' + errorText(error), 503);
        }
        const backup = await exportBackup({ config, ctx, password, now });
        const stamp = formatTimestamp(now());
        const filename = `dsh-web-search-pool-backup-${stamp}${backup.encrypted ? '-encrypted' : ''}.json`;
        const text = JSON.stringify(backup, null, 2);
        if (!res.headersSent) {
          res.writeHead(200, {
            ...JSON_HEADERS,
            'content-disposition': `attachment; filename="${filename}"`,
            'content-length': Buffer.byteLength(text),
          });
        }
        res.end(text);
      },
    },
    {
      path: API_PATHS.restore,
      methods: ['POST'],
      limiter: limiters.restore,
      handle: async (req, res) => {
        const parsed = await readJsonObject(req, res);
        if (parsed == null) return;
        const body = parsed.value;
        const password = typeof body.password === 'string' ? body.password : '';
        if (password.length > PASSWORD_MAX_LENGTH) {
          sendJson(res, 400, { error: 'bad-request', message: '密码过长' });
          return;
        }
        const result = await restoreBackup({
          payload: body.payload,
          password,
          apply: body.apply === true,
          ctx,
          readConfig,
          applyConfig,
        });
        sendJson(res, 200, result);
      },
    },
  ];

  const dispatch = async (route, req, res) => {
    try {
      if (disposed) {
        sendJson(res, 404, { error: 'not-found' });
        return;
      }
      const rejection = checkRequest(req, route.methods, route.limiter);
      if (rejection != null) {
        sendJson(res, rejection.status, rejection.body, rejection.headers);
        return;
      }
      await route.handle(req, res);
    } catch (error) {
      if (error instanceof BackupError) {
        sendJson(res, error.status, { error: error.code, message: error.message });
        return;
      }
      logger?.warn?.('search-pool api error: ' + errorText(error));
      sendJson(res, 500, { error: 'internal' });
    }
  };

  for (const route of routeDefs) {
    try {
      const remove = webServer.register({
        kind: 'exact',
        path: route.path,
        handler: (req, res) => dispatch(route, req, res),
      });
      if (typeof remove !== 'function') {
        logger?.warn?.('search-pool api: route registration returned no disposer: ' + route.path);
        continue;
      }
      removers.push(remove);
      registered.push(route.path);
    } catch (error) {
      logger?.warn?.('search-pool api: failed to register ' + route.path + ': ' + errorText(error));
    }
  }

  return {
    routes: registered,
    unregister() {
      if (disposed) return;
      disposed = true;
      for (const limiter of Object.values(limiters)) limiter.clear();
      for (const remove of removers.splice(0)) {
        try { remove(); } catch { /* 卸载失败不阻断关停 */ }
      }
    },
  };
}
