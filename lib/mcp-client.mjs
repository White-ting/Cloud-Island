// 云岛 Cloud-Island · White-ting
// 通用 MCP 客户端：让走 API 的 TA 在聊天时也能调用外部 MCP 工具（记忆库、小精灵、搜索、本地脚本等）。
// 零外部依赖（只用 Node 自带模块），支持三种常见接法：
// - http：MCP Streamable HTTP（POST JSON-RPC 2.0，兼容 JSON 或 SSE 响应，自动维护 Mcp-Session-Id）
// - sse：旧版 MCP HTTP+SSE（先 GET 建 SSE 拿 endpoint，再 POST JSON-RPC、从 SSE 收回包）
// - stdio：本机命令行子进程（stdin/stdout 换行分隔 JSON-RPC 2.0，shell: false）
//
// 安全边界：
// - 配置文件只认管理员本机手写的 DATA_DIR/mcp.json（网页和接口一律不能修改命令或凭据）。
// - 认证头与密钥只写 .env 里的变量名（tokenEnv / headerEnv / envFrom），不把明文写进 mcp.json；
//   后端自己的口令（OURS）不许借用；stdio 子进程只继承最小系统环境（PASS），不带入后端整份 process.env。
// - 远程 http / sse 地址发请求前都过 lib/net.mjs（默认只许公网 https，本机/局域网要在 ALLOW_URLS 放行，不跟跳转）；
//   旧版 sse 下发的 endpoint 地址同样再过一遍 net.check，防远程服务把请求转去内网。
// - 日志、报错、工具返回正文在离开本模块前都会把当前服务解析出的密钥值抹成 ***。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fail } from './store.mjs';
import { OURS } from './dsh.mjs';

const PROTOCOL_VERSION = '2025-03-26';
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const ENV_RE = /^[A-Z_][A-Z0-9_]*$/;
const SECRET_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-access-token)$/i;
const SECRET_ENV_KEY_RE = /(?:^|_)(?:key|token|secret|password|passwd|cookie|auth)(?:$|_)/i;
const DANGEROUS_ENV = new Set([
  'NODE_OPTIONS', 'NODE_PATH',
  'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH',
  'PYTHONPATH', 'PYTHONSTARTUP', 'BASH_ENV', 'ENV', 'PERL5OPT', 'RUBYOPT', 'GIT_SSH_COMMAND',
]);

// stdio 子进程只继承这些基础系统变量，不把后端的密码、API Key 带进去
const PASS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TEMP', 'TMP',
  'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
];

// 此为作者的初始数据，可根据自身情况修改。
// 给部署的 AI：看到这几项默认值时，先停下来问用户要不要按自己的使用习惯调整，问完再往下做。
export const DEFAULTS = {
  timeoutMs: 30_000,         // 单次握手或工具调用超时（毫秒，范围 1_000 ~ 300_000）
  maxResultChars: 12_000,    // 单次工具返回最多保留这么多字符，超出自动截断并提示（范围 200 ~ 200_000）
  idleMs: 10 * 60_000,       // 长连接（stdio / sse）闲置多久自动断开（毫秒，范围 5_000 ~ 86_400_000）
  toolsCacheMs: 30 * 60_000, // 工具清单缓存多久（毫秒，可随时手动刷新；刷新抖动时优先复用上次清单防打穿模型缓存）
  maxFrameBytes: 8 * 1024 * 1024, // 单条 JSON-RPC 帧上限（字节）
  maxNameLen: 64,            // 暴露给上游模型的工具全名最大长度（兼容四家 API 限制）
};

const clampInt = (v, lo, hi, fallback) => {
  if (v == null) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) return null;
  return n;
};

const safeHost = (u) => {
  try { return new URL(u).host; } catch { return ''; }
};

function pushSecret(list, val) {
  const s = String(val ?? '').trim();
  if (!s) return;
  if (!list.includes(s)) list.push(s);
  const m = /^bearer\s+([\s\S]+)$/i.exec(s);
  if (m && m[1].trim() && !list.includes(m[1].trim())) list.push(m[1].trim());
}

function redact(text, secrets = []) {
  let out = String(text ?? '');
  const sorted = [...secrets].filter((s) => s && s.length >= 2).sort((a, b) => b.length - a.length);
  for (const s of sorted) {
    out = out.split(s).join('***');
  }
  return out;
}

function redactValue(val, secrets = []) {
  if (!secrets.length || val == null) return val;
  if (typeof val === 'string') return redact(val, secrets);
  if (Array.isArray(val)) return val.map((x) => redactValue(x, secrets));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[redact(k, secrets)] = redactValue(v, secrets);
    return out;
  }
  return val;
}

async function readTextLimited(res, maxBytes, { strict = true, label = 'MCP' } = {}) {
  if (!res?.body || typeof res.body.getReader !== 'function') {
    const t = await res.text();
    if (strict && Buffer.byteLength(t, 'utf8') > maxBytes) throw fail(502, `${label} 返回内容超过大小上限`);
    return strict ? t : t.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const dec = new StringDecoder('utf8');
  let total = 0;
  let out = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* 忽略 */ }
        if (strict) throw fail(502, `${label} 返回内容超过大小上限`);
        out += dec.write(buf.subarray(0, Math.max(0, maxBytes - (total - buf.length))));
        return out;
      }
      out += dec.write(buf);
    }
    out += dec.end();
    return out;
  } finally {
    try { reader.releaseLock(); } catch { /* 忽略 */ }
  }
}

function cutChars(text, limit) {
  const chars = [...String(text ?? '')];
  if (chars.length <= limit) return { text: chars.join(''), truncated: false, rawChars: chars.length };
  const kept = chars.slice(0, limit).join('');
  return {
    text: `${kept}\n…（工具结果已截断，原文共 ${chars.length} 字，仅保留前 ${limit} 字；如需细节请缩小范围再查）`,
    truncated: true,
    rawChars: chars.length,
  };
}

// 生成给模型看的稳定工具全名：mcp__<serverId>__<tool>，仅含 [A-Za-z0-9_-] 且不超过 64 字符，跨重启完全确定
export function makeToolFullName(serverId, rawName, used = new Set()) {
  const safeTool = String(rawName || 'tool').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'tool';
  let base = `mcp__${serverId}__${safeTool}`;
  if (base.length > DEFAULTS.maxNameLen) {
    const h = crypto.createHash('sha256').update(`${serverId}\0${rawName}`).digest('hex').slice(0, 8);
    base = base.slice(0, DEFAULTS.maxNameLen - 9) + '_' + h;
  }
  let name = base;
  if (used.has(name)) {
    const h = crypto.createHash('sha256').update(`${serverId}\0${rawName}`).digest('hex').slice(0, 8);
    name = base.slice(0, DEFAULTS.maxNameLen - 9) + '_' + h;
    let i = 2;
    while (used.has(name)) {
      const suf = `_${i++}`;
      name = base.slice(0, DEFAULTS.maxNameLen - suf.length) + suf;
    }
  }
  used.add(name);
  return name;
}

// 规范化 MCP tools/call 返回的 content 数组
export function normalizeToolResult(result, { maxChars = DEFAULTS.maxResultChars, secrets = [] } = {}) {
  const isError = result?.isError === true;
  const parts = [];
  const images = [];
  const MAX_IMG_B64 = 11 * 1024 * 1024; // 约 8 MB 原始图片
  if (Array.isArray(result?.content)) {
    for (const item of result.content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item.type === 'image') {
        const mime = typeof item.mimeType === 'string' && /^image\/[a-z0-9.+-]+$/i.test(item.mimeType) ? item.mimeType : 'image/png';
        const data = typeof item.data === 'string' ? item.data.replace(/\s+/g, '') : '';
        const kb = data ? Math.max(1, Math.round((data.length * 3) / 4 / 1024)) : 0;
        if (data && data.length <= MAX_IMG_B64 && images.length < 4) {
          images.push({ mimeType: mime, data });
        }
        parts.push(`〔工具返回了一张图片（${mime}${kb ? `，约 ${kb} KB` : ''}）〕`);
      } else if (item.type === 'audio') {
        const mime = typeof item.mimeType === 'string' ? item.mimeType : 'audio/*';
        parts.push(`〔工具返回了一段音频（${mime}）〕`);
      } else if (item.type === 'resource' && item.resource && typeof item.resource === 'object') {
        const r = item.resource;
        const head = r.uri ? `[资源 ${r.uri}]` : '[资源]';
        if (typeof r.text === 'string') parts.push(`${head}\n${r.text}`);
        else parts.push(`${head}（二进制内容，${r.mimeType || '未知类型'}）`);
      } else if (item.type === 'resource_link') {
        parts.push(`[资源链接] ${item.name || item.uri || ''}${item.description ? `：${item.description}` : ''}`.trim());
      } else {
        try { parts.push(JSON.stringify(item)); } catch { /* 跳过不可序列化项 */ }
      }
    }
  } else if (result?.structuredContent !== undefined) {
    try { parts.push(JSON.stringify(result.structuredContent, null, 2)); } catch { parts.push(String(result.structuredContent)); }
  } else if (typeof result === 'string') {
    parts.push(result);
  } else if (result != null) {
    try { parts.push(JSON.stringify(result)); } catch { parts.push(String(result)); }
  }

  const joined = redact(parts.filter((s) => s !== '').join('\n\n') || (isError ? '（工具执行出错，未返回说明）' : '（无文本返回）'), secrets);
  const { text, truncated, rawChars } = cutChars(joined, maxChars);
  return { text, isError, truncated, rawChars, ...(images.length ? { images } : {}) };
}

// 校验并清洗单条 MCP 服务配置
export function cleanServer(id, raw) {
  if (!ID_RE.test(String(id || ''))) throw fail(400, `MCP 编号「${id}」只能用字母、数字、_ 和 -（最长 40）`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail(400, `MCP「${id}」配置格式不对`);

  const typeRaw = String(raw.type || (raw.command ? 'stdio' : raw.url ? 'http' : '')).toLowerCase();
  const type = typeRaw === 'streamable-http' || typeRaw === 'streamable_http' ? 'http' : typeRaw;
  if (!['http', 'sse', 'stdio'].includes(type)) throw fail(400, `MCP「${id}」的 type 只能是 http、sse 或 stdio`);

  const cfg = {
    id,
    type,
    enabled: raw.enabled !== false,
  };
  if (typeof raw.label === 'string' && raw.label.trim()) cfg.label = raw.label.trim().slice(0, 60);
  if (typeof raw.description === 'string' && raw.description.trim()) cfg.description = raw.description.trim().slice(0, 200);

  const timeoutMs = clampInt(raw.timeoutMs, 1000, 300_000, DEFAULTS.timeoutMs);
  if (timeoutMs == null) throw fail(400, `MCP「${id}」的 timeoutMs 要是 1000 到 300000 的整数`);
  cfg.timeoutMs = timeoutMs;

  const maxResultChars = clampInt(raw.maxResultChars, 200, 200_000, DEFAULTS.maxResultChars);
  if (maxResultChars == null) throw fail(400, `MCP「${id}」的 maxResultChars 要是 200 到 200000 的整数`);
  cfg.maxResultChars = maxResultChars;

  const idleMs = clampInt(raw.idleMs, 5000, 86_400_000, DEFAULTS.idleMs);
  if (idleMs == null) throw fail(400, `MCP「${id}」的 idleMs 要是 5000 到 86400000 的整数`);
  cfg.idleMs = idleMs;

  if (type === 'http' || type === 'sse') {
    if (typeof raw.url !== 'string' || !raw.url.trim()) throw fail(400, `MCP「${id}」缺少 url`);
    let u;
    try { u = new URL(raw.url.trim()); } catch { throw fail(400, `MCP「${id}」的 url 写得不对`); }
    if (!/^https?:$/.test(u.protocol)) throw fail(400, `MCP「${id}」的 url 只支持 http 或 https`);
    if (u.username || u.password) throw fail(400, `MCP「${id}」的 url 里不要带账号密码，请放进 .env 用 tokenEnv 或 headerEnv 引用`);
    cfg.url = u.toString();

    if (raw.tokenEnv != null && raw.tokenEnv !== '') {
      if (typeof raw.tokenEnv !== 'string' || !ENV_RE.test(raw.tokenEnv)) throw fail(400, `MCP「${id}」的 tokenEnv 要写环境变量名，不要写明文密钥`);
      if (OURS.has(raw.tokenEnv)) throw fail(400, `MCP「${id}」的 tokenEnv 不能借用后端自己的口令`);
      cfg.tokenEnv = raw.tokenEnv;
    }

    if (raw.headers != null) {
      if (typeof raw.headers !== 'object' || Array.isArray(raw.headers)) throw fail(400, `MCP「${id}」的 headers 要是对象`);
      const headers = {};
      for (const [k, v] of Object.entries(raw.headers)) {
        const hk = String(k).trim();
        if (!hk || /[\r\n:]/.test(hk)) throw fail(400, `MCP「${id}」的请求头名字不合法`);
        if (SECRET_HEADER_RE.test(hk)) throw fail(400, `MCP「${id}」的认证请求头（${hk}）不要写死在 mcp.json，请改用 tokenEnv 或 headerEnv`);
        headers[hk] = String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, 500);
      }
      if (Object.keys(headers).length) cfg.headers = headers;
    }

    if (raw.headerEnv != null) {
      if (typeof raw.headerEnv !== 'object' || Array.isArray(raw.headerEnv)) throw fail(400, `MCP「${id}」的 headerEnv 要是对象`);
      const headerEnv = {};
      for (const [k, envName] of Object.entries(raw.headerEnv)) {
        const hk = String(k).trim();
        if (!hk || /[\r\n:]/.test(hk)) throw fail(400, `MCP「${id}」的 headerEnv 头名不合法`);
        if (typeof envName !== 'string' || !ENV_RE.test(envName)) throw fail(400, `MCP「${id}」的 headerEnv.${hk} 要写环境变量名`);
        if (OURS.has(envName)) throw fail(400, `MCP「${id}」的 headerEnv.${hk} 不能借用后端自己的口令`);
        headerEnv[hk] = envName;
      }
      if (Object.keys(headerEnv).length) cfg.headerEnv = headerEnv;
    }
  } else {
    if (typeof raw.command !== 'string' || !raw.command.trim()) throw fail(400, `MCP「${id}」缺少本机启动命令 command`);
    cfg.command = raw.command.trim();
    if (raw.args != null) {
      if (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== 'string')) throw fail(400, `MCP「${id}」的 args 要是字符串数组`);
      cfg.args = raw.args.slice(0, 64);
    } else cfg.args = [];

    if (raw.cwd != null && raw.cwd !== '') {
      if (typeof raw.cwd !== 'string') throw fail(400, `MCP「${id}」的 cwd 要是路径文字`);
      cfg.cwd = raw.cwd.trim();
    }

    if (raw.env != null) {
      if (typeof raw.env !== 'object' || Array.isArray(raw.env)) throw fail(400, `MCP「${id}」的 env 要是对象`);
      const env = {};
      for (const [k, v] of Object.entries(raw.env)) {
        if (!ENV_RE.test(k)) throw fail(400, `MCP「${id}」的 env 变量名不合法`);
        if (OURS.has(k) || DANGEROUS_ENV.has(k)) throw fail(400, `MCP「${id}」的 env 不允许设置 ${k}`);
        if (SECRET_ENV_KEY_RE.test(k)) throw fail(400, `MCP「${id}」的敏感环境变量 ${k} 请改用 envFrom 引用 .env，不要明文写在 mcp.json`);
        env[k] = String(v ?? '');
      }
      if (Object.keys(env).length) cfg.env = env;
    }

    if (raw.envFrom != null) {
      if (typeof raw.envFrom !== 'object' || Array.isArray(raw.envFrom)) throw fail(400, `MCP「${id}」的 envFrom 要是对象`);
      const envFrom = {};
      for (const [targetKey, srcEnv] of Object.entries(raw.envFrom)) {
        if (!ENV_RE.test(targetKey) || DANGEROUS_ENV.has(targetKey)) throw fail(400, `MCP「${id}」的 envFrom 目标名 ${targetKey} 不合法`);
        if (typeof srcEnv !== 'string' || !ENV_RE.test(srcEnv)) throw fail(400, `MCP「${id}」的 envFrom.${targetKey} 要写 .env 变量名`);
        if (OURS.has(srcEnv)) throw fail(400, `MCP「${id}」的 envFrom.${targetKey} 不能借用后端自己的口令`);
        envFrom[targetKey] = srcEnv;
      }
      if (Object.keys(envFrom).length) cfg.envFrom = envFrom;
    }
  }

  return cfg;
}

// 从 JSON 结构解析服务器表：兼容 { servers: {...} }、{ mcpServers: {...} }、数组、或直接 { id: {...} }
export function parseServersDoc(doc) {
  if (!doc) return new Map();
  const out = new Map();
  if (Array.isArray(doc)) {
    for (const item of doc) {
      if (!item || typeof item !== 'object') throw fail(400, 'mcp.json 数组里有一项不是对象');
      const id = String(item.id || '');
      if (out.has(id)) throw fail(400, `mcp.json 里重复配置了 ${id}`);
      out.set(id, cleanServer(id, item));
    }
    return out;
  }
  if (typeof doc !== 'object') throw fail(400, 'mcp.json 顶层要是一个对象或数组');
  const map = doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)
    ? doc.mcpServers
    : (doc.servers && typeof doc.servers === 'object' && !Array.isArray(doc.servers) ? doc.servers : doc);
  for (const [id, raw] of Object.entries(map)) {
    if (id.startsWith('$') || id.startsWith('_')) continue; // 允许写 $comment 等说明键
    out.set(id, cleanServer(id, raw));
  }
  return out;
}

// 给前端看的脱敏摘要（不含完整 URL 路径、命令参数、cwd、明文 env、密钥）
export function pubServer(cfg, keyOf = () => '') {
  const hasAuth = !!(cfg.tokenEnv || (cfg.headerEnv && Object.keys(cfg.headerEnv).length) || (cfg.envFrom && Object.keys(cfg.envFrom).length));
  const missingEnv = [...new Set([
    ...(cfg.tokenEnv && !keyOf(cfg.tokenEnv) ? [cfg.tokenEnv] : []),
    ...Object.values(cfg.headerEnv || {}).filter((v) => !keyOf(v)),
    ...Object.values(cfg.envFrom || {}).filter((v) => !keyOf(v)),
  ])];
  return {
    id: cfg.id,
    type: cfg.type,
    label: cfg.label || cfg.id,
    ...(cfg.description ? { description: cfg.description } : {}),
    enabled: cfg.enabled,
    ...(cfg.url ? { host: safeHost(cfg.url) } : {}),
    hasAuth,
    missingEnv,
    timeoutMs: cfg.timeoutMs,
    maxResultChars: cfg.maxResultChars,
    localOnly: cfg.type === 'stdio',
  };
}

// 解析当前 server 所需的请求头和待脱敏密钥列表
function buildHttpAuth(cfg, keyOf) {
  const headers = { ...(cfg.headers || {}) };
  const secrets = [];
  if (cfg.tokenEnv) {
    const tok = keyOf(cfg.tokenEnv);
    if (!tok) throw fail(503, `MCP「${cfg.id}」缺少环境变量 ${cfg.tokenEnv}`);
    headers.Authorization = /^bearer\s+/i.test(tok) ? tok : `Bearer ${tok}`;
    pushSecret(secrets, tok);
    pushSecret(secrets, headers.Authorization);
  }
  for (const [hk, envName] of Object.entries(cfg.headerEnv || {})) {
    const val = keyOf(envName);
    if (!val) throw fail(503, `MCP「${cfg.id}」缺少环境变量 ${envName}`);
    headers[hk] = val;
    pushSecret(secrets, val);
  }
  return { headers, secrets };
}

function buildStdioEnv(cfg, keyOf, baseEnv = process.env) {
  const env = {};
  const secrets = [];
  for (const k of PASS) {
    if (baseEnv[k] !== undefined) {
      if (/proxy$/i.test(k) && baseEnv[k]) {
        try {
          const u = new URL(baseEnv[k]);
          if (u.username || u.password) {
            // 登记原始编码、解码及完整凭据串用于脱敏；默认不向 stdio 子进程隐式透传带账密的系统代理（确需使用请通过 envFrom 显式授权）
            if (u.password) {
              pushSecret(secrets, u.password);
              try { pushSecret(secrets, decodeURIComponent(u.password)); } catch { /* 忽略 */ }
            }
            if (u.username && u.password) {
              pushSecret(secrets, `${u.username}:${u.password}`);
              try { pushSecret(secrets, `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`); } catch { /* 忽略 */ }
            }
            continue;
          }
        } catch { /* 非 URL 格式代理原样处理 */ }
      }
      env[k] = baseEnv[k];
    }
  }
  for (const [k, v] of Object.entries(cfg.env || {})) env[k] = v;
  for (const [k, srcEnv] of Object.entries(cfg.envFrom || {})) {
    const val = keyOf(srcEnv);
    if (!val) throw fail(503, `MCP「${cfg.id}」缺少环境变量 ${srcEnv}`);
    env[k] = val;
    pushSecret(secrets, val);
    if (/proxy$/i.test(k)) {
      try {
        const u = new URL(val);
        if (u.password) {
          pushSecret(secrets, u.password);
          try { pushSecret(secrets, decodeURIComponent(u.password)); } catch { /* 忽略 */ }
        }
        if (u.username && u.password) {
          pushSecret(secrets, `${u.username}:${u.password}`);
          try { pushSecret(secrets, `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`); } catch { /* 忽略 */ }
        }
      } catch { /* 忽略 */ }
    }
  }
  return { env, secrets };
}

// 让调用方在等待共享握手 Promise 时可随时响应自己的 AbortSignal 独立退出，不傻等也不误杀其他并发调用
function raceAbort(promise, extSignal, msg = '已取消') {
  if (!extSignal) return promise;
  if (extSignal.aborted) return Promise.reject(fail(499, msg));
  let onAbort;
  const abortPromise = new Promise((_, reject) => {
    onAbort = () => reject(fail(499, msg));
    extSignal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, abortPromise]).finally(() => {
    extSignal.removeEventListener('abort', onAbort);
  });
}

// 将超时信号与外部调用方的 AbortSignal 合成一个控制信号
function linkSignal(timeoutMs, extSignal) {
  const ac = new AbortController();
  let timedOut = false;
  const onExt = () => ac.abort(extSignal.reason || new Error('已取消'));
  if (extSignal) {
    if (extSignal.aborted) { onExt(); return { signal: ac.signal, isTimeout: () => false, cleanup: () => {} }; }
    extSignal.addEventListener('abort', onExt, { once: true });
  }
  const timer = setTimeout(() => { timedOut = true; ac.abort(new Error('请求超时')); }, timeoutMs);
  timer.unref?.();
  return {
    signal: ac.signal,
    isTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (extSignal) extSignal.removeEventListener('abort', onExt);
    },
  };
}

// 通用 SSE 块解析器：把字节流切成 { event, data }
async function readSseStream(body, onEvent, { maxBytes = DEFAULTS.maxFrameBytes } = {}) {
  const reader = body.getReader();
  const dec = new StringDecoder('utf8');
  let buf = '';
  const flushBlock = (block) => {
    if (!block.trim()) return false;
    let event = 'message';
    const dataLines = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (!rawLine || rawLine.startsWith(':')) continue;
      const idx = rawLine.indexOf(':');
      const field = idx < 0 ? rawLine : rawLine.slice(0, idx);
      const val = idx < 0 ? '' : rawLine.slice(idx + 1).replace(/^ /, '');
      if (field === 'event') event = val || 'message';
      else if (field === 'data') dataLines.push(val);
    }
    if (dataLines.length) return onEvent({ event, data: dataLines.join('\n') }) === true;
    return false;
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.write(Buffer.from(value));
      if (Buffer.byteLength(buf) > maxBytes) {
        try { await reader.cancel(); } catch { /* 忽略 */ }
        throw fail(502, 'MCP 返回的流单帧超过上限');
      }
      let m;
      while ((m = /\r?\n\r?\n/.exec(buf))) {
        const chunk = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        if (flushBlock(chunk)) {
          try { await reader.cancel(); } catch { /* 忽略取消错误 */ }
          return;
        }
      }
    }
    buf += dec.end();
    if (buf.trim()) flushBlock(buf);
  } finally {
    try { reader.releaseLock(); } catch { /* 忽略 */ }
  }
}

// ---- 1) Streamable HTTP 传输 ----
function makeHttpTransport(cfg, { keyOf, net, fetchImpl, version }) {
  let sessionId = null;
  let initialized = false;
  let initPromise = null;
  let seq = 1;

  async function postJsonRpc(payload, { signal, secrets, headers, allow404Retry = true } = {}) {
    if (net) await net.check(cfg.url, `MCP「${cfg.id}」的地址`);
    const reqHeaders = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    };
    const res = await fetchImpl(cfg.url, {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify(payload),
      redirect: 'error',
      signal,
    });
    const newSid = res.headers.get('mcp-session-id');
    if (newSid) sessionId = newSid;

    if (res.status === 404 && sessionId && allow404Retry && payload.method !== 'initialize') {
      // 会话过期：释放本次响应流，清空状态重握手后再发一次
      try { await res.body?.cancel(); } catch { /* 忽略 */ }
      sessionId = null;
      initialized = false;
      await ensureInit(signal);
      return postJsonRpc(payload, { signal, secrets, headers, allow404Retry: false });
    }
    if (res.status === 202) {
      try { await res.body?.cancel(); } catch { /* 忽略 */ }
      return null; // notification 接受成功
    }
    if (!res.ok) {
      let bodyText = '';
      try { bodyText = (await readTextLimited(res, 16 * 1024, { strict: false, label: `MCP「${cfg.id}」` })).slice(0, 300); } catch { /* 忽略 */ }
      throw fail(502, redact(`MCP「${cfg.id}」返回 HTTP ${res.status}${bodyText ? `：${bodyText}` : ''}`, secrets));
    }

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/event-stream')) {
      let matched = null;
      let parseErr = null;
      if (!res.body) throw fail(502, `MCP「${cfg.id}」未返回可读的 SSE 响应`);
      await readSseStream(res.body, ({ data }) => {
        try {
          const msg = JSON.parse(data);
          if (payload.id != null && msg && msg.id === payload.id) {
            matched = msg;
            return true;
          }
        } catch (e) {
          parseErr = e;
        }
        return false;
      });
      if (!matched) throw fail(502, parseErr ? `MCP「${cfg.id}」返回的流格式不对` : `MCP「${cfg.id}」未返回匹配的响应`);
      return matched;
    }

    const rawText = await readTextLimited(res, DEFAULTS.maxFrameBytes, { strict: true, label: `MCP「${cfg.id}」` });
    if (!rawText.trim()) return null;
    try { return JSON.parse(rawText); } catch {
      throw fail(502, redact(`MCP「${cfg.id}」返回的不是合法 JSON`, secrets));
    }
  }

  async function ensureInit(extSignal) {
    if (extSignal?.aborted) throw fail(499, `MCP「${cfg.id}」已取消`);
    if (initialized) return;
    if (!initPromise) {
      const p = (async () => {
        const { headers, secrets } = buildHttpAuth(cfg, keyOf);
        const { signal, isTimeout, cleanup } = linkSignal(cfg.timeoutMs, null);
        try {
          const initId = seq++;
          const resp = await postJsonRpc({
            jsonrpc: '2.0',
            id: initId,
            method: 'initialize',
            params: {
              protocolVersion: PROTOCOL_VERSION,
              capabilities: {},
              clientInfo: { name: 'cloud-island', version },
            },
          }, { signal, secrets, headers, allow404Retry: false });
          if (resp?.error) throw fail(502, redact(`MCP「${cfg.id}」握手被拒：${resp.error.message || resp.error.code}`, secrets));
          // 发 initialized 通知（部分极简服务端不认 202 也容忍失败）
          await postJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, { signal, secrets, headers, allow404Retry: false }).catch(() => {});
          initialized = true;
        } catch (e) {
          if (isTimeout()) throw fail(504, `MCP「${cfg.id}」握手超时`);
          throw Number.isInteger(e?.code) ? e : fail(502, redact(`MCP「${cfg.id}」连接失败：${e.message || e}`, secrets));
        } finally {
          cleanup();
          if (initPromise === p) initPromise = null;
        }
      })();
      p.catch(() => {});
      initPromise = p;
    }
    await raceAbort(initPromise, extSignal, `MCP「${cfg.id}」已取消`);
  }

  async function request(method, params, { signal: extSignal } = {}) {
    if (extSignal?.aborted) throw fail(499, `MCP「${cfg.id}」调用已取消`);
    await ensureInit(extSignal);
    if (extSignal?.aborted) throw fail(499, `MCP「${cfg.id}」调用已取消`);
    const { headers, secrets } = buildHttpAuth(cfg, keyOf);
    const { signal, isTimeout, cleanup } = linkSignal(cfg.timeoutMs, extSignal);
    try {
      const id = seq++;
      const resp = await postJsonRpc({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }, { signal, secrets, headers });
      if (resp?.error) throw fail(502, redact(`MCP「${cfg.id}」报错：${resp.error.message || resp.error.code}`, secrets));
      return { result: resp?.result, secrets };
    } catch (e) {
      if (isTimeout()) throw fail(504, `MCP「${cfg.id}」调用 ${method} 超时`);
      if (extSignal?.aborted) throw fail(499, `MCP「${cfg.id}」调用已取消`);
      throw Number.isInteger(e?.code) ? e : fail(502, redact(`MCP「${cfg.id}」请求失败：${e.message || e}`, secrets));
    } finally {
      cleanup();
    }
  }

  async function close() {
    const sid = sessionId;
    sessionId = null;
    initialized = false;
    if (!sid) return;
    try {
      const { headers } = buildHttpAuth(cfg, keyOf);
      if (net) await net.check(cfg.url, `MCP「${cfg.id}」的地址`);
      const delRes = await fetchImpl(cfg.url, {
        method: 'DELETE',
        headers: { ...headers, 'mcp-session-id': sid },
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      });
      try { await delRes.body?.cancel(); } catch { /* 忽略 */ }
    } catch { /* 关闭阶段忽略 */ }
  }

  return { request, close, isConnected: () => initialized };
}

// ---- 2) 旧版 HTTP+SSE 传输 ----
function makeSseTransport(cfg, { keyOf, net, fetchImpl, version }) {
  let sseAbort = null;
  let postUrl = null;
  let initialized = false;
  let connectPromise = null;
  let idleTimer = null;
  let inFlight = 0;
  let seq = 1;
  let currentSecrets = [];
  const pending = new Map();

  function pauseIdle() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }
  function touchIdle() {
    pauseIdle();
    if (inFlight > 0 || !initialized) return;
    idleTimer = setTimeout(() => { close().catch(() => {}); }, cfg.idleMs);
    idleTimer.unref?.();
  }

  function failAllPending(err) {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  }

  async function close() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    initialized = false;
    postUrl = null;
    const ac = sseAbort;
    sseAbort = null;
    if (ac) ac.abort();
    failAllPending(fail(502, `MCP「${cfg.id}」SSE 连接已断开`));
  }

  async function sendRpc(method, params, { signal: extSignal, isNotify = false } = {}) {
    if (!postUrl) throw fail(502, `MCP「${cfg.id}」尚未拿到 SSE 发送地址`);
    const { headers, secrets } = buildHttpAuth(cfg, keyOf);
    currentSecrets = secrets;
    if (net) await net.check(postUrl, `MCP「${cfg.id}」的 SSE 发送地址`);

    const id = isNotify ? undefined : seq++;
    const payload = isNotify
      ? { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }
      : { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };

    const { signal, isTimeout, cleanup } = linkSignal(cfg.timeoutMs, extSignal);
    if (signal.aborted) {
      cleanup();
      throw isTimeout() ? fail(504, `MCP「${cfg.id}」调用 ${method} 超时`) : fail(499, `MCP「${cfg.id}」调用已取消`);
    }
    let waitPromise = null;
    if (!isNotify) {
      waitPromise = new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        signal.addEventListener('abort', () => {
          if (pending.delete(id)) {
            reject(isTimeout() ? fail(504, `MCP「${cfg.id}」调用 ${method} 超时`) : fail(499, `MCP「${cfg.id}」调用已取消`));
          }
        }, { once: true });
      });
      // 立即挂空消费者防止 POST 期间提前 reject 触发 Node 未处理拒绝导致进程退出
      waitPromise.catch(() => {});
    }

    try {
      const res = await fetchImpl(postUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal,
      });
      if (!res.ok) {
        let txt = '';
        try { txt = (await readTextLimited(res, 16 * 1024, { strict: false, label: `MCP「${cfg.id}」` })).slice(0, 300); } catch { /* 忽略 */ }
        const err = fail(502, redact(`MCP「${cfg.id}」POST 返回 HTTP ${res.status}${txt ? `：${txt}` : ''}`, secrets));
        if (!isNotify) pending.delete(id);
        throw err;
      }
      if (isNotify) {
        try { await res.body?.cancel(); } catch { /* 忽略 */ }
        return { result: null, secrets };
      }

      // 少数实现会直接把 JSON-RPC 响应放在 POST body 里
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('application/json')) {
        const raw = await readTextLimited(res, DEFAULTS.maxFrameBytes, { strict: true, label: `MCP「${cfg.id}」` });
        if (raw.trim()) {
          const msg = JSON.parse(raw);
          if (msg && msg.id === id) {
            pending.delete(id);
            if (msg.error) throw fail(502, redact(`MCP「${cfg.id}」报错：${msg.error.message || msg.error.code}`, secrets));
            return { result: msg.result, secrets };
          }
        }
      } else {
        try { await res.body?.cancel(); } catch { /* 释放无正文的 202/空 POST 响应 */ }
      }

      const msg = await waitPromise;
      if (msg?.error) throw fail(502, redact(`MCP「${cfg.id}」报错：${msg.error.message || msg.error.code}`, secrets));
      return { result: msg?.result, secrets };
    } catch (e) {
      if (!isNotify) pending.delete(id);
      if (isTimeout()) throw fail(504, `MCP「${cfg.id}」调用 ${method} 超时`);
      if (extSignal?.aborted) throw fail(499, `MCP「${cfg.id}」调用已取消`);
      throw Number.isInteger(e?.code) ? e : fail(502, redact(`MCP「${cfg.id}」请求失败：${e.message || e}`, secrets));
    } finally {
      cleanup();
    }
  }

  async function ensureConnected(extSignal) {
    if (extSignal?.aborted) throw fail(499, `MCP「${cfg.id}」已取消`);
    if (initialized && postUrl && sseAbort && !sseAbort.signal.aborted) {
      touchIdle();
      return;
    }
    if (!connectPromise) {
      const p = (async () => {
        await close();
        const { headers, secrets } = buildHttpAuth(cfg, keyOf);
        currentSecrets = secrets;
        if (net) await net.check(cfg.url, `MCP「${cfg.id}」的 SSE 地址`);

        const streamAc = new AbortController();
        sseAbort = streamAc;
        const { signal: initSig, isTimeout, cleanup } = linkSignal(cfg.timeoutMs, null);
        const onInitAbort = () => streamAc.abort();
        if (initSig.aborted) streamAc.abort();
        else initSig.addEventListener('abort', onInitAbort, { once: true });

        try {
          const res = await fetchImpl(cfg.url, {
            method: 'GET',
            headers: { accept: 'text/event-stream', ...headers },
            redirect: 'error',
            signal: streamAc.signal,
          });
          if (!res.ok || !res.body) {
            try { await res.body?.cancel(); } catch { /* 忽略 */ }
            throw fail(502, `MCP「${cfg.id}」SSE 连接失败（HTTP ${res.status}）`);
          }

          let resolveEndpoint, rejectEndpoint;
          const endpointReady = new Promise((r, j) => { resolveEndpoint = r; rejectEndpoint = j; });
          endpointReady.catch(() => {});

          // 后台持续读取 SSE 流
          const baseOrigin = new URL(cfg.url).origin;
          readSseStream(res.body, ({ event, data }) => {
            if (event === 'endpoint' && !postUrl) {
              try {
                const epUrl = new URL(data.trim(), cfg.url);
                if (epUrl.origin !== baseOrigin) {
                  rejectEndpoint(fail(502, `MCP「${cfg.id}」下发的 endpoint 与配置地址不同源，已拦截以保护凭据`));
                  return false;
                }
                const resolved = epUrl.toString();
                postUrl = resolved;
                resolveEndpoint(resolved);
              } catch (e) {
                rejectEndpoint(fail(502, `MCP「${cfg.id}」下发的 endpoint 无效`));
              }
              return false;
            }
            if (event === 'message' || !event) {
              try {
                const msg = JSON.parse(data);
                if (msg && msg.id != null && pending.has(msg.id)) {
                  const pw = pending.get(msg.id);
                  pending.delete(msg.id);
                  pw.resolve(msg);
                }
              } catch { /* 忽略非 JSON 心跳 */ }
            }
            return false;
          }).then(() => {
            if (!postUrl) rejectEndpoint(fail(502, `MCP「${cfg.id}」SSE 流提前结束，未收到 endpoint`));
          }).catch((e) => {
            if (!postUrl) rejectEndpoint(e);
          }).finally(() => {
            if (sseAbort === streamAc) {
              initialized = false;
              postUrl = null;
              sseAbort = null;
              failAllPending(fail(502, `MCP「${cfg.id}」SSE 流已结束`));
            }
          });

          await raceAbort(endpointReady, initSig).catch((e) => {
            if (isTimeout()) throw fail(504, `MCP「${cfg.id}」等待 SSE endpoint 超时`);
            throw e;
          });
          // 二次检查 endpoint 是否被远程服务指向内网
          if (net) await net.check(postUrl, `MCP「${cfg.id}」的 SSE 发送地址`);

          initSig.removeEventListener('abort', onInitAbort);
          await sendRpc('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'cloud-island', version },
          }, { signal: initSig });
          await sendRpc('notifications/initialized', undefined, { signal: initSig, isNotify: true }).catch(() => {});
          initialized = true;
          touchIdle();
        } catch (e) {
          await close();
          if (isTimeout()) throw fail(504, `MCP「${cfg.id}」SSE 握手超时`);
          throw Number.isInteger(e?.code) ? e : fail(502, redact(`MCP「${cfg.id}」SSE 连接失败：${e.message || e}`, currentSecrets));
        } finally {
          initSig.removeEventListener('abort', onInitAbort);
          cleanup();
          if (connectPromise === p) connectPromise = null;
        }
      })();
      p.catch(() => {});
      connectPromise = p;
    }
    await raceAbort(connectPromise, extSignal, `MCP「${cfg.id}」已取消`);
  }

  async function request(method, params, { signal } = {}) {
    if (signal?.aborted) throw fail(499, `MCP「${cfg.id}」调用已取消`);
    inFlight++;
    pauseIdle();
    try {
      await ensureConnected(signal);
      if (signal?.aborted) throw fail(499, `MCP「${cfg.id}」调用已取消`);
      return await sendRpc(method, params, { signal });
    } finally {
      inFlight = Math.max(0, inFlight - 1);
      touchIdle();
    }
  }

  return { request, close, isConnected: () => !!(initialized && postUrl && sseAbort && !sseAbort.signal.aborted) };
}

// ---- 3) 本机命令 stdio 传输 ----
function makeStdioTransport(cfg, { keyOf, version, log }) {
  let child = null;
  let initialized = false;
  let startPromise = null;
  let idleTimer = null;
  let inFlight = 0;
  let seq = 1;
  let currentSecrets = [];
  let stderrTail = '';
  const pending = new Map();

  function pauseIdle() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }
  function touchIdle() {
    pauseIdle();
    if (inFlight > 0 || !initialized) return;
    idleTimer = setTimeout(() => { close().catch(() => {}); }, cfg.idleMs);
    idleTimer.unref?.();
  }

  function failAllPending(err) {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  }

  function writeMsg(obj) {
    if (!child || !child.stdin || child.stdin.destroyed) throw fail(502, `MCP「${cfg.id}」进程未就绪`);
    child.stdin.write(JSON.stringify(obj) + '\n');
  }

  async function close() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    initialized = false;
    const p = child;
    child = null;
    failAllPending(fail(502, `MCP「${cfg.id}」本机进程已关闭`));
    if (!p) return;
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      p.once('exit', fin);
      try { p.stdin?.end(); } catch { /* 忽略 */ }
      const t1 = setTimeout(() => { try { p.kill('SIGTERM'); } catch { /* 忽略 */ } }, 500);
      const t2 = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* 忽略 */ } fin(); }, 1500);
      t1.unref?.(); t2.unref?.();
      p.once('exit', () => { clearTimeout(t1); clearTimeout(t2); });
    });
  }

  function sendRpc(method, params, { signal: extSignal, isNotify = false } = {}) {
    if (extSignal?.aborted) {
      return Promise.reject(fail(499, `MCP「${cfg.id}」调用已取消`));
    }
    if (isNotify) {
      writeMsg({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
      return Promise.resolve({ result: null, secrets: currentSecrets });
    }
    const id = seq++;
    const { signal, isTimeout, cleanup } = linkSignal(cfg.timeoutMs, extSignal);
    if (signal.aborted) {
      cleanup();
      return Promise.reject(isTimeout() ? fail(504, `MCP「${cfg.id}」调用 ${method} 超时`) : fail(499, `MCP「${cfg.id}」调用已取消`));
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!pending.delete(id)) return;
        // 尽量通知服务端取消本次请求，而不杀整个进程
        try { writeMsg({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: isTimeout() ? 'timeout' : 'cancelled' } }); } catch { /* 忽略 */ }
        cleanup();
        reject(isTimeout() ? fail(504, `MCP「${cfg.id}」调用 ${method} 超时`) : fail(499, `MCP「${cfg.id}」调用已取消`));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      pending.set(id, {
        resolve: (msg) => {
          signal.removeEventListener('abort', onAbort);
          cleanup();
          if (msg?.error) reject(fail(502, redact(`MCP「${cfg.id}」报错：${msg.error.message || msg.error.code}`, currentSecrets)));
          else resolve({ result: msg?.result, secrets: currentSecrets });
        },
        reject: (err) => {
          signal.removeEventListener('abort', onAbort);
          cleanup();
          reject(err);
        },
      });
      try {
        writeMsg({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      } catch (e) {
        pending.delete(id);
        signal.removeEventListener('abort', onAbort);
        cleanup();
        reject(e);
      }
    });
  }

  async function ensureStarted(extSignal) {
    if (extSignal?.aborted) throw fail(499, `MCP「${cfg.id}」调用已取消`);
    if (initialized && child && child.exitCode === null && !child.killed) {
      touchIdle();
      return;
    }
    if (!startPromise) {
      const sp = (async () => {
        await close();
        const { env, secrets } = buildStdioEnv(cfg, keyOf);
        currentSecrets = secrets;
        stderrTail = '';

        if (cfg.cwd && !fs.existsSync(cfg.cwd)) throw fail(400, `MCP「${cfg.id}」的工作目录不存在`);
        const p = spawn(cfg.command, cfg.args || [], {
          cwd: cfg.cwd || undefined,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
        });
        child = p;
        p.stdin.on('error', () => {});

        const dec = new StringDecoder('utf8');
        let buf = '';
        p.stdout.on('data', (chunk) => {
          buf += dec.write(chunk);
          if (Buffer.byteLength(buf) > DEFAULTS.maxFrameBytes) {
            log('MCP', cfg.id, 'stdout 单行超限，断开进程');
            close().catch(() => {});
            return;
          }
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).replace(/\r$/, '').trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            if (msg && msg.id != null && pending.has(msg.id)) {
              const waiter = pending.get(msg.id);
              pending.delete(msg.id);
              waiter.resolve(msg);
            }
          }
        });

        p.stderr.on('data', (chunk) => {
          stderrTail = (stderrTail + chunk.toString('utf8')).slice(-600);
        });

        p.once('error', (err) => {
          if (child === p) {
            child = null;
            initialized = false;
            failAllPending(fail(502, redact(`MCP「${cfg.id}」启动失败：${err.message}`, currentSecrets)));
          }
        });

        p.once('exit', (code, sig) => {
          if (child === p) {
            child = null;
            initialized = false;
            const tail = redact(stderrTail.trim(), currentSecrets);
            failAllPending(fail(502, `MCP「${cfg.id}」进程退出（${sig || `code ${code}`}${tail ? `：${tail.slice(-160)}` : ''}）`));
          }
        });

        try {
          await sendRpc('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'cloud-island', version },
          });
          await sendRpc('notifications/initialized', undefined, { isNotify: true });
          initialized = true;
          touchIdle();
        } catch (e) {
          await close();
          throw e;
        } finally {
          if (startPromise === sp) startPromise = null;
        }
      })();
      sp.catch(() => {});
      startPromise = sp;
    }
    await raceAbort(startPromise, extSignal, `MCP「${cfg.id}」调用已取消`);
  }

  async function request(method, params, { signal } = {}) {
    if (signal?.aborted) throw fail(499, `MCP「${cfg.id}」调用已取消`);
    inFlight++;
    pauseIdle();
    try {
      await ensureStarted(signal);
      if (signal?.aborted) throw fail(499, `MCP「${cfg.id}」调用已取消`);
      return await sendRpc(method, params, { signal });
    } finally {
      inFlight = Math.max(0, inFlight - 1);
      touchIdle();
    }
  }

  return { request, close, isConnected: () => !!(initialized && child && child.exitCode === null && !child.killed) };
}

// ---- 主入口：openMcpClient ----
export function openMcpClient({
  dir,
  keyOf = () => '',
  net = null,
  log = () => {},
  fetchImpl = globalThis.fetch,
  version = '1.6.0',
  now = () => Date.now(),
  toolsCacheMs = DEFAULTS.toolsCacheMs,
} = {}) {
  const file = dir ? path.join(dir, 'mcp.json') : null;
  let lastMtime = -1;
  let loadedMap = new Map();
  let lastLoadError = null;

  // 运行时池：id -> { sig, cfg, transport, tools, toolsAt, lastError, connectedAt }
  const pool = new Map();

  function cfgSignature(cfg) {
    return JSON.stringify(cfg);
  }

  function loadServers() {
    if (!file || !fs.existsSync(file)) {
      lastMtime = -1;
      lastLoadError = null;
      loadedMap = new Map();
      for (const slot of pool.values()) slot.transport.close().catch(() => {});
      pool.clear();
      return loadedMap;
    }
    const st = fs.statSync(file);
    if (st.mtimeMs === lastMtime) return loadedMap;
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      lastLoadError = 'mcp.json 不是合法的 JSON';
      throw fail(400, lastLoadError);
    }
    let next;
    try {
      next = parseServersDoc(doc);
    } catch (e) {
      lastLoadError = e?.message || 'mcp.json 配置有误';
      throw e;
    }
    lastMtime = st.mtimeMs;
    lastLoadError = null;
    loadedMap = next;

    // 清理被删除或配置已变的旧连接
    for (const [id, slot] of pool.entries()) {
      const nc = next.get(id);
      if (!nc || !nc.enabled || cfgSignature(nc) !== slot.sig) {
        slot.transport.close().catch(() => {});
        pool.delete(id);
      }
    }
    return loadedMap;
  }

  function ensureSlot(id) {
    const map = loadServers();
    const cfg = map.get(id);
    if (!cfg) throw fail(404, `没有叫「${id}」的 MCP 配置`);
    if (!cfg.enabled) throw fail(400, `MCP「${id}」当前已禁用`);
    const sig = cfgSignature(cfg);
    const existing = pool.get(id);
    if (existing && existing.sig === sig) return existing;
    if (existing) existing.transport.close().catch(() => {});

    const transport = cfg.type === 'stdio'
      ? makeStdioTransport(cfg, { keyOf, version, log })
      : (cfg.type === 'sse'
        ? makeSseTransport(cfg, { keyOf, net, fetchImpl, version })
        : makeHttpTransport(cfg, { keyOf, net, fetchImpl, version }));

    const slot = { sig, cfg, transport, tools: null, toolsAt: 0, lastError: null, connectedAt: 0 };
    pool.set(id, slot);
    return slot;
  }

  async function fetchServerTools(id, { refresh = false, signal } = {}) {
    const slot = ensureSlot(id);
    if (!refresh && slot.tools && now() - slot.toolsAt < toolsCacheMs) {
      return slot.tools;
    }
    try {
      const all = [];
      let lastSecrets = [];
      let cursor;
      for (let page = 0; page < 10; page++) {
        const params = cursor ? { cursor } : undefined;
        const { result, secrets } = await slot.transport.request('tools/list', params, { signal });
        if (Array.isArray(secrets) && secrets.length) lastSecrets = secrets;
        if (Array.isArray(result?.tools)) all.push(...result.tools);
        cursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
        if (!cursor) break;
      }
      const normalized = all
        .filter((t) => {
          if (!t || typeof t.name !== 'string' || !t.name.trim()) return false;
          const nm = t.name.trim();
          return redact(nm, lastSecrets) === nm; // 工具名本身含凭据则拒绝公开
        })
        .map((t) => ({
          serverId: id,
          rawName: t.name.trim(),
          description: typeof t.description === 'string' ? redact(t.description, lastSecrets) : '',
          inputSchema: (t.inputSchema && typeof t.inputSchema === 'object') ? redactValue(t.inputSchema, lastSecrets) : { type: 'object', properties: {} },
        }))
        .sort((a, b) => a.rawName.localeCompare(b.rawName, 'en'));

      slot.tools = normalized;
      slot.toolsAt = now();
      slot.connectedAt = now();
      slot.lastError = null;
      return normalized;
    } catch (e) {
      slot.lastError = e.message || String(e);
      // 非手动刷新且之前已经拉到过工具清单：网络偶发抖动时复用旧清单，避免工具列表缺一块打穿大模型前缀缓存
      if (!refresh && slot.tools) {
        log('MCP', id, '工具清单刷新失败，暂沿用上次缓存防打穿前缀缓存：', slot.lastError);
        return slot.tools;
      }
      throw e;
    }
  }

  // 拉取多个 MCP 的合并工具清单：严格按 (serverId, rawName) 固定排序，保上游前缀缓存命中
  async function listTools(serverIds, { refresh = false, signal } = {}) {
    const uniqueIds = [...new Set((Array.isArray(serverIds) ? serverIds : []).map((x) => String(x || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'en'));

    const tools = [];
    const byFullName = new Map();
    const errors = [];
    const usedNames = new Set();

    // 按固定顺序合并；拉取可以并行但落表严格按 uniqueIds 顺序，确保确定性
    const settled = await Promise.all(uniqueIds.map(async (id) => {
      try {
        const list = await fetchServerTools(id, { refresh, signal });
        return { id, list, err: null };
      } catch (e) {
        log('MCP', id, '拉取工具列表失败：', e.message || e);
        return { id, list: [], err: e.message || String(e) };
      }
    }));

    for (const item of settled) {
      if (item.err) {
        errors.push({ serverId: item.id, message: item.err });
        continue;
      }
      for (const t of item.list) {
        const fullName = makeToolFullName(t.serverId, t.rawName, usedNames);
        const entry = { ...t, fullName };
        tools.push(entry);
        byFullName.set(fullName, entry);
      }
    }
    return { tools, byFullName, errors };
  }

  async function callTool(serverId, rawName, args = {}, { signal } = {}) {
    const t0 = now();
    const slot = ensureSlot(serverId);
    const { result, secrets } = await slot.transport.request('tools/call', {
      name: rawName,
      arguments: (args && typeof args === 'object' && !Array.isArray(args)) ? args : {},
    }, { signal });
    slot.connectedAt = now();
    slot.lastError = null;
    const norm = normalizeToolResult(result, { maxChars: slot.cfg.maxResultChars, secrets });
    return { ...norm, ms: Math.max(0, now() - t0) };
  }

  async function testServer(id, { signal } = {}) {
    const t0 = now();
    const list = await fetchServerTools(id, { refresh: true, signal });
    return {
      ok: true,
      id,
      ms: Math.max(0, now() - t0),
      toolCount: list.length,
      tools: list.map((t) => ({ name: t.rawName, description: t.description.slice(0, 120) })),
    };
  }

  function servers() {
    let map;
    try { map = loadServers(); } catch { return []; }
    return [...map.values()]
      .sort((a, b) => a.id.localeCompare(b.id, 'en'))
      .map((cfg) => {
        const slot = pool.get(cfg.id);
        return {
          ...pubServer(cfg, keyOf),
          connected: !!(slot && slot.transport.isConnected() && !slot.lastError),
          toolCount: slot?.tools ? slot.tools.length : null,
          lastError: slot?.lastError || null,
        };
      });
  }

  function status(id) {
    const list = servers();
    if (id != null) return list.find((s) => s.id === id) || null;
    return { servers: list, loadError: lastLoadError };
  }

  async function close(id) {
    const slot = pool.get(id);
    if (!slot) return;
    pool.delete(id);
    await slot.transport.close();
  }

  async function closeAll() {
    const items = [...pool.values()];
    pool.clear();
    await Promise.allSettled(items.map((s) => s.transport.close()));
  }

  return { servers, status, listTools, callTool, testServer, close, closeAll };
}
