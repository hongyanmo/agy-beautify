/**
 * Dual-Mode Live Thought Chain Translator for AGY Beautify (Zero-Dependency ESM):
 * 1. Free Machine Translation: Google GTX + Microsoft Bing Translator automatic fallback,
 *    with strict HTTPS host allowlist, code-span/block masking, per-route cooldowns,
 *    and incremental paragraph-level caching for fast live streaming.
 * 2. AI Polishing Translation: OpenAI-compatible `/chat/completions` with technical/concise
 *    engineering prompts, block-level caching, automatic fallback to machine translate,
 *    and local 0600 secret storage.
 */
import crypto from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import https from 'node:https';
import { dirname, join } from 'node:path';
import { gunzipSync, inflateSync } from 'node:zlib';
import {
  getApiConnectionKey,
  MODEL_LIST_MAX_BYTES,
  normalizeOpenAiBaseUrl,
  providerAppHeaders,
  providerHttpRequest,
  returnsText,
  TRUSTEDROUTER_BASE_URL,
} from './ext_providers.mjs';
import { getConfigDir } from './settings.mjs';

export const ALLOWED_MT_HOSTS = Object.freeze(new Set([
  'translate.googleapis.com',
  'clients5.google.com',
  'www.bing.com',
  'cn.bing.com',
  'api.mymemory.translated.net',
]));

export const VALID_TRANSLATE_MODES = Object.freeze(['off', 'machine', 'ai']);
export const VALID_TRANSLATE_VIEWS = Object.freeze(['translated', 'bilingual', 'raw']);
export const VALID_TARGET_LANGS = Object.freeze(['zh-CN', 'zh-TW', 'en', 'ja', 'ko']);
export const VALID_AI_STYLES = Object.freeze(['technical', 'concise']);
export const VALID_STREAM_POLICIES = Object.freeze(['hybrid', 'realtime', 'settled']);

const GTX_LANG_MAP = Object.freeze({
  'zh-CN': 'zh-CN',
  'zh-TW': 'zh-TW',
  en: 'en',
  ja: 'ja',
  ko: 'ko',
});

const BING_LANG_MAP = Object.freeze({
  'zh-CN': 'zh-Hans',
  'zh-TW': 'zh-Hant',
  en: 'en',
  ja: 'ja',
  ko: 'ko',
});

export const AI_SYSTEM_PROMPTS = Object.freeze({
  'zh-CN': Object.freeze({
    technical:
      '你是资深软件工程推理转译助手。请将输入的模型思考过程（Chain-of-Thought）准确、自然地转写润色为简体中文第一人称（「我」）工程手稿。若原文夹杂中文与外语（如英文），请保留通顺的中文并完整译出所有外语段落和句子，绝不漏翻。严格保留所有代码标识符、函数名、类名、文件路径、行号、终端命令与反引号格式不变；忠实还原技术因果推演与排查逻辑，不编造事实，不添加寒暄、标题前缀或额外解释，直接输出转写后的正文。',
    concise:
      '你是高效软件工程思考摘要助手。请将输入的模型思考过程提炼转写为简明利落的简体中文第一人称（「我」）推理脉络。保留所有精确文件路径、行号、关键代码标识符与核心依据，合并冗余重复的自我纠结句式，不加额外标题或套话，直接输出精炼后的正文。',
  }),
  'zh-TW': Object.freeze({
    technical:
      '你是資深軟體工程推論轉譯助手。請將輸入的模型思考過程（Chain-of-Thought）準確、自然地轉寫潤飾為繁體中文第一人稱（「我」）工程手稿。嚴格保留所有程式碼識別字、函式名稱、檔案路徑、行號、終端機指令與反引號格式不變；不添加寒暄或額外標題，直接輸出正文。',
    concise:
      '你是高效軟體工程思考摘要助手。請將輸入的思考過程提煉轉寫為簡明俐落的繁體中文第一人稱（「我」）推論脈絡，嚴格保留路徑、行號與關鍵程式碼識別字，直接輸出正文。',
  }),
  en: Object.freeze({
    technical:
      'You are a senior software engineering reasoning translator. Accurately and naturally rewrite the input Chain-of-Thought into first-person ("I") English engineering notes. Translate all non-English prose completely into natural English. Strictly preserve all code identifiers, function/class names, file paths, line numbers, terminal commands, and backtick formatting. Output the translated reasoning body directly with no greetings or headings.',
    concise:
      'You are an efficient software engineering reasoning summarizer. Distill and translate the input Chain-of-Thought into crisp first-person ("I") English engineering notes while preserving exact file paths, line numbers, and key identifiers. Output directly with no extra headings or filler.',
  }),
  ja: Object.freeze({
    technical:
      'あなたはシニアソフトウェアエンジニア向けの推論翻訳アシスタントです。入力された思考プロセスを自然な一人称（「私」）の日本語エンジニアリングノートへ正確に翻訳してください。コード識別子、関数名、ファイルパス、行番号、端末コマンド、バッククォートは変更せず保持し、挨拶や見出しを付けず本文のみを直接出力してください。',
    concise:
      '入力された思考プロセスを簡潔な一人称（「私」）の日本語推論メモへ翻訳・要約してください。ファイルパス・行番号・主要コード識別子を厳格に保持し、本文のみを直接出力してください。',
  }),
  ko: Object.freeze({
    technical:
      '당신은 시니어 소프트웨어 엔지니어링 추론 번역 어시스턴트입니다. 입력된 사고 과정을 자연스러운 1인칭("나") 한국어 엔지니어링 노트로 정확히 번역하세요. 코드 식별자, 함수명, 파일 경로, 줄 번호, 터미널 명령, 백틱 형식은 그대로 유지하고 인사말이나 제목 없이 본문만 직접 출력하세요.',
    concise:
      '입력된 사고 과정을 간결한 1인칭("나") 한국어 추론 메모로 번역·요약하세요. 정확한 파일 경로, 줄 번호, 핵심 코드 식별자를 유지하고 본문만 직접 출력하세요.',
  }),
});

const MT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

const KEY_REDACT_RE =
  /(sk-[A-Za-z0-9_\-]{6,}|gsk_[A-Za-z0-9_\-]{12,}|AIza[A-Za-z0-9_\-]{12,}|AQ\.[A-Za-z0-9._\-]{12,}|Bearer\s+[A-Za-z0-9._\-:+/=]{6,})/gi;

export function redactTranslationError(msg, secret = '') {
  let out = String(msg || '').replace(KEY_REDACT_RE, '[REDACTED]');
  if (secret && secret.length >= 6) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

export function normalizeTargetLang(lang) {
  const s = String(lang || '').trim();
  if (VALID_TARGET_LANGS.includes(s)) return s;
  const low = s.toLowerCase().replace(/_/g, '-');
  if (!low || low === 'auto') return 'zh-CN';
  if (/^zh-(tw|hk|mo|hant)/.test(low)) return 'zh-TW';
  if (low.startsWith('zh')) return 'zh-CN';
  if (low.startsWith('ja') || low === 'jp') return 'ja';
  if (low.startsWith('ko') || low === 'kr') return 'ko';
  if (low.startsWith('en')) return 'en';
  return 'zh-CN';
}

export function assertAllowedMtUrl(rawUrl) {
  let u;
  try {
    u = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl || ''));
  } catch {
    throw new Error('Blocked invalid machine translate URL');
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || !ALLOWED_MT_HOSTS.has(host) || u.username || u.password || (u.port && u.port !== '443')) {
    throw new Error(`Blocked non-allowlisted machine translate URL: ${u.protocol}//${host}`);
  }
  return u.href;
}

/**
 * Masks fenced code blocks and inline backtick code spans so machine translation
 * never corrupts identifiers, paths, commands, or code syntax.
 */
export function maskCodeSpans(text) {
  const raw = String(text || '');
  const spans = [];
  let tag = 'AGYCODE';
  if (/__\s*AGYCODE/i.test(raw)) {
    do {
      tag = `AGYCODE${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    } while (raw.toUpperCase().includes(tag));
  }
  // Protect fenced code blocks first, then inline backtick spans
  let masked = raw.replace(/```[\s\S]*?```/g, match => `__${tag}_${spans.push(match) - 1}__`);
  masked = masked.replace(/`[^`\r\n]+`/g, match => `__${tag}_${spans.push(match) - 1}__`);
  return { masked, spans, tag };
}

export function restoreCodeSpans(translated, spans, tag) {
  const out = String(translated || '');
  if (!Array.isArray(spans) || spans.length === 0) return out;
  const re = new RegExp(`__\\s*${tag}\\s*_?\\s*(\\d+)\\s*__`, 'gi');
  return out.replace(re, (full, idx) => {
    const n = Number(idx);
    return Number.isInteger(n) && n >= 0 && n < spans.length ? spans[n] : full;
  });
}

/**
 * Determines whether input text actually needs translation into `targetLang`.
 * Strips code blocks, inline code, URLs, and paths before counting prose characters.
 */
export function needsTranslation(text, targetLang = 'zh-CN') {
  const lang = normalizeTargetLang(targetLang);
  const prose = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]+`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(?:[A-Za-z]:\\|\/)[\w./\\-]+/g, ' ')
    .trim();
  if (!prose || prose.length < 3) return false;

  const cjk = (prose.match(/[\u4e00-\u9fff]/g) || []).length;
  const kana = (prose.match(/[\u3040-\u30ff]/g) || []).length;
  const hangul = (prose.match(/[\uac00-\ud7af]/g) || []).length;
  const latin = (prose.match(/[A-Za-z]/g) || []).length;
  const totalLetters = cjk + kana + hangul + latin;
  if (totalLetters < 3) return false;

  if (lang === 'zh-CN' || lang === 'zh-TW') {
    // Count multi-word English sequences so mixed thoughts still get translated
    const englishWordRuns = prose.match(/[A-Za-z]{2,}(?:\s+[A-Za-z]{2,}){2,}/g) || [];
    if (englishWordRuns.length > 0) return true;
    if (cjk / totalLetters >= 0.65 && latin < 18 && kana < 6 && hangul < 6) return false;
    return latin >= 6 || kana >= 4 || hangul >= 4;
  }
  if (lang === 'en') {
    if (cjk < 4 && kana < 4 && hangul < 4) return false;
    return true;
  }
  if (lang === 'ja') {
    if ((kana + cjk) / totalLetters >= 0.6 && kana >= 4 && latin < 18) return false;
    return true;
  }
  if (lang === 'ko') {
    if (hangul / totalLetters >= 0.6 && latin < 18) return false;
    return true;
  }
  return true;
}

export function splitTextChunks(text, maxChars = 1350) {
  const raw = String(text || '');
  if (!raw) return [];
  if (raw.length <= maxChars) return [raw];

  const out = [];
  let i = 0;
  while (i < raw.length) {
    let end = Math.min(raw.length, i + maxChars);
    if (end < raw.length) {
      const floor = i + Math.floor(maxChars * 0.55);
      const nl = raw.lastIndexOf('\n', end - 1);
      const sent = Math.max(raw.lastIndexOf('. ', end - 1), raw.lastIndexOf('。', end - 1));
      const sp = raw.lastIndexOf(' ', end - 1);
      if (nl >= floor) end = nl + 1;
      else if (sent >= floor) end = sent + 1;
      else if (sp >= floor) end = sp + 1;
      // Avoid splitting UTF-16 surrogate pairs
      const hi = raw.charCodeAt(end - 1);
      const lo = raw.charCodeAt(end);
      if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
        end += end === i + 1 ? 1 : -1;
      }
    }
    out.push(raw.slice(i, end));
    i = end;
  }
  return out;
}

function sha1Short(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex');
}

function readStreamBuffer(res, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolveBuf, rejectBuf) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const done = (err, buf) => {
      if (settled) return;
      settled = true;
      if (err) rejectBuf(err);
      else resolveBuf(buf);
    };
    res.on('data', chunk => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += b.length;
      if (total > maxBytes) {
        res.destroy();
        done(new Error('Upstream response exceeded size limit'));
        return;
      }
      chunks.push(b);
    });
    res.on('end', () => done(null, Buffer.concat(chunks)));
    res.on('error', err => done(err));
  });
}

function decodeBodyText(buf, contentEncoding = '') {
  const enc = String(contentEncoding || '').toLowerCase();
  try {
    if (enc.includes('gzip')) return gunzipSync(buf).toString('utf8');
    if (enc.includes('deflate')) return inflateSync(buf).toString('utf8');
  } catch {}
  return buf.toString('utf8');
}

async function defaultHttpFetchText(urlStr, opts = {}) {
  // Support explicit direct bypass (ignoring HTTPS_PROXY env) for MT fallback routes
  if (opts.directOnly) {
    const target = new URL(urlStr);
    const bodyBuf = opts.body == null ? null : Buffer.from(String(opts.body), 'utf8');
    const reqHeaders = { ...(opts.headers || {}) };
    if (bodyBuf && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
      reqHeaders['content-length'] = String(bodyBuf.length);
    }
    return await new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) rejectPromise(err);
        else resolvePromise(val);
      };
      const req = https.request({
        hostname: target.hostname,
        port: Number(target.port) || 443,
        path: `${target.pathname}${target.search}`,
        method: opts.method || 'GET',
        headers: reqHeaders,
        agent: false,
      }, res => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          done(Object.assign(new Error(`HTTP ${status} redirect`), { status }));
          return;
        }
        readStreamBuffer(res)
          .then(buf => done(null, {
            status,
            headers: res.headers || {},
            text: decodeBodyText(buf, res.headers?.['content-encoding']),
          }))
          .catch(err => done(err));
      });
      const timer = setTimeout(() => {
        req.destroy();
        done(new Error('Request timeout'));
      }, opts.timeoutMs || 10_000);
      timer.unref?.();
      req.on('error', err => done(err));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }
  const { status, headers, response } = await providerHttpRequest(urlStr, opts);
  const buf = await readStreamBuffer(response, opts.maxBytes);
  return {
    status,
    headers: headers || {},
    text: decodeBodyText(buf, headers?.['content-encoding']),
  };
}

function parseBingPageTokens(html, now) {
  const s = String(html || '');
  const ig = s.match(/IG\s*:\s*"([^"]+)"/)?.[1];
  const iid = s.match(/data-iid="([^"]+)"/)?.[1] || 'translator.5023';
  const helper = s.match(/params_AbusePreventionHelper\s*=\s*\[(\d+)\s*,\s*"([^"]+)"\s*,\s*(\d+)\]/);
  if (!ig || !helper?.[1] || !helper?.[2]) return null;
  const ttlMs = Math.max(30_000, Math.min(Number(helper[3]) || 3_600_000, 3_600_000));
  return {
    ig,
    iid,
    key: helper[1],
    token: helper[2],
    count: 0,
    expiresAt: now + Math.max(5_000, ttlMs - 60_000),
  };
}

// ============================================================================
// Secure Local Secrets Store (`thought-translator-secrets.json`, mode 0600)
// Supports per-BaseURL independent API keys (schema v2) with v1 backwards compat.
// ============================================================================

export function getThoughtTranslatorSecretsPath(configDir = '') {
  return join(configDir || getConfigDir(), 'thought-translator-secrets.json');
}

function normalizeBaseUrlKey(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    return normalizeOpenAiBaseUrl(s).toLowerCase();
  } catch {
    return s.replace(/\/+$/, '').toLowerCase();
  }
}

export function readThoughtTranslatorSecrets(configDir = '') {
  const fp = getThoughtTranslatorSecretsPath(configDir);
  try {
    if (!existsSync(fp)) return { version: 2, apiKey: '', byBaseUrl: {} };
    const parsed = JSON.parse(readFileSync(fp, 'utf8'));
    const byBaseUrl = {};
    if (parsed?.byBaseUrl && typeof parsed.byBaseUrl === 'object') {
      for (const [rawU, rawK] of Object.entries(parsed.byBaseUrl)) {
        const nk = normalizeBaseUrlKey(rawU);
        const val = typeof rawK === 'string' ? rawK.trim() : '';
        if (nk && val) byBaseUrl[nk] = val;
      }
    }
    return {
      version: 2,
      apiKey: typeof parsed?.apiKey === 'string' ? parsed.apiKey.trim() : '',
      byBaseUrl,
    };
  } catch {
    return { version: 2, apiKey: '', byBaseUrl: {} };
  }
}

function persistThoughtTranslatorSecrets(payload, configDir = '') {
  const fp = getThoughtTranslatorSecretsPath(configDir);
  mkdirSync(dirname(fp), { recursive: true });
  const cleanPayload = {
    version: 2,
    apiKey: typeof payload?.apiKey === 'string' ? payload.apiKey.trim() : '',
    byBaseUrl: payload?.byBaseUrl && typeof payload.byBaseUrl === 'object' ? payload.byBaseUrl : {},
  };
  const tmp = `${fp}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(cleanPayload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tmp, fp);
  } catch {
    writeFileSync(fp, JSON.stringify(cleanPayload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try { unlinkSync(tmp); } catch {}
  }
  if (process.platform !== 'win32') {
    try { chmodSync(fp, 0o600); } catch {}
  }
  return cleanPayload;
}

export function writeThoughtTranslatorSecrets(apiKey, configDir = '', baseUrl = '') {
  const cur = readThoughtTranslatorSecrets(configDir);
  const clean = typeof apiKey === 'string' ? apiKey.trim() : '';
  const nk = normalizeBaseUrlKey(baseUrl);
  const nextByUrl = { ...cur.byBaseUrl };
  let nextLegacy = cur.apiKey;
  if (nk) {
    if (clean) {
      nextByUrl[nk] = clean;
      if (!nextLegacy) nextLegacy = clean;
    } else {
      const removed = nextByUrl[nk];
      delete nextByUrl[nk];
      if (removed && nextLegacy === removed) nextLegacy = '';
      if (Object.keys(nextByUrl).length === 0) nextLegacy = '';
    }
  } else {
    nextLegacy = clean;
    if (!clean) {
      // Clearing without specifying a baseUrl clears legacy key (keeps explicit per-URL keys intact)
      nextLegacy = '';
    }
  }
  return persistThoughtTranslatorSecrets({ version: 2, apiKey: nextLegacy, byBaseUrl: nextByUrl }, configDir);
}

export function resolveStoredApiKey(configDir = '', baseUrl = '') {
  const sec = readThoughtTranslatorSecrets(configDir);
  const nk = normalizeBaseUrlKey(baseUrl);
  if (nk && sec.byBaseUrl[nk]) return sec.byBaseUrl[nk];
  // Only fall back to legacy global key when no explicit per-URL map exists or no baseUrl was specified
  if (!nk) return sec.apiKey;
  // The legacy key belongs to whichever provider was configured before; TrustedRouter only gets its own
  if (nk === normalizeBaseUrlKey(TRUSTEDROUTER_BASE_URL)) return '';
  if (Object.keys(sec.byBaseUrl).length === 0) return sec.apiKey;
  return '';
}

export function maskSecretPreview(secret) {
  const s = String(secret || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

async function mapWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const results = new Array(list.length);
  const cap = Math.max(1, Math.min(limit, list.length));
  let cursor = 0;
  const runWorker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= list.length) break;
      results[idx] = await worker(list[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: cap }, runWorker));
  return results;
}

// ============================================================================
// LRU Map Helper
// ============================================================================

class LruCache {
  constructor(limit = 300) {
    this.limit = Math.max(10, limit);
    this.map = new Map();
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const val = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }
  set(key, val) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, val);
    while (this.map.size > this.limit) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
  clear() {
    this.map.clear();
  }
  get size() {
    return this.map.size;
  }
}

// ============================================================================
// Dual-Mode Thought Translator Service
// ============================================================================

export function createThoughtTranslator({
  configDir = '',
  getProxyUrl = async () => '',
  httpRequestImpl = defaultHttpFetchText,
  now = () => Date.now(),
} = {}) {
  const fullCache = new LruCache(240);
  const paraCache = new LruCache(800);
  const inflight = new Map();
  const routeCooldowns = new Map();
  const bingSessions = new Map();
  const noReasoningEffortModels = new Set();

  const isRouteCooling = routeId => {
    const rec = routeCooldowns.get(routeId);
    if (!rec) return false;
    if (now() >= rec.until) {
      routeCooldowns.delete(routeId);
      return false;
    }
    return true;
  };

  const markRouteCooldown = (routeId, status, reason = '') => {
    const ms = status === 429 || status === 403 ? 60_000 : 20_000;
    routeCooldowns.set(routeId, {
      until: now() + ms,
      status: Number(status) || 0,
      reason: String(reason || ''),
    });
  };

  const resolveProxy = async () => {
    try {
      const p = await getProxyUrl?.();
      return typeof p === 'string' ? p.trim() : '';
    } catch {
      return '';
    }
  };

  const resolveAiApiKey = settings => {
    const reuseId = String(settings?.thoughtTranslateAiConnId || '').trim();
    if (reuseId) {
      const reused = getApiConnectionKey(reuseId, configDir);
      if (reused) return reused;
    }
    return resolveStoredApiKey(configDir, settings?.thoughtTranslateAiBaseUrl || '');
  };

  const resolveAiEndpoint = settings => {
    const reuseId = String(settings?.thoughtTranslateAiConnId || '').trim();
    if (reuseId && Array.isArray(settings?.extSubagentApiConnections)) {
      const conn = settings.extSubagentApiConnections.find(c => c?.id === reuseId);
      if (conn?.baseUrl) {
        const normUrl = normalizeOpenAiBaseUrl(conn.baseUrl);
        return {
          baseUrl: normUrl,
          model: String(settings?.thoughtTranslateAiModel || conn.models?.[0]?.id || '').trim(),
          apiKey: getApiConnectionKey(reuseId, configDir) || resolveStoredApiKey(configDir, normUrl),
          connName: conn.name || conn.id,
        };
      }
    }
    const rawUrl = String(settings?.thoughtTranslateAiBaseUrl || '').trim();
    const baseUrl = rawUrl ? normalizeOpenAiBaseUrl(rawUrl) : '';
    const model = String(settings?.thoughtTranslateAiModel || '').trim();
    const apiKey = resolveStoredApiKey(configDir, baseUrl);
    return { baseUrl, model, apiKey, connName: '' };
  };

  // --- Route 1: Google GTX ---
  async function translateChunkGtx(chunk, targetLang, { proxyUrl = '', directOnly = false } = {}, timeoutMs = 10_000) {
    const tl = GTX_LANG_MAP[targetLang] || 'zh-CN';
    const url = assertAllowedMtUrl(
      `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(chunk)}`,
    );
    const res = await httpRequestImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': MT_USER_AGENT,
        Accept: 'application/json,text/plain,*/*',
        'Accept-Encoding': 'identity',
      },
      timeoutMs,
      proxyUrl,
      directOnly,
    });
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(`Google GTX HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      throw new Error('Google GTX 返回了无效 JSON');
    }
    if (!Array.isArray(parsed) || !Array.isArray(parsed[0])) {
      throw new Error('Google GTX 响应格式异常');
    }
    const joined = parsed[0]
      .map(seg => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
      .join('');
    if (!joined.trim() && chunk.trim()) {
      throw new Error('Google GTX 返回空译文');
    }
    return joined;
  }

  // --- Route 1b: Google Chrome Dict API (`clients5.google.com`, immune to many GTX shared-IP 429s) ---
  async function translateChunkGoogleDict(chunk, targetLang, { proxyUrl = '', directOnly = false } = {}, timeoutMs = 10_000) {
    const tl = GTX_LANG_MAP[targetLang] || 'zh-CN';
    const url = assertAllowedMtUrl(
      `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(tl)}&q=${encodeURIComponent(chunk)}`,
    );
    const res = await httpRequestImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': MT_USER_AGENT,
        Accept: 'application/json,text/plain,*/*',
        'Accept-Encoding': 'identity',
      },
      timeoutMs,
      proxyUrl,
      directOnly,
    });
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(`Google Dict HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      throw new Error('Google Dict 返回了无效 JSON');
    }
    let joined = '';
    if (Array.isArray(parsed)) {
      if (typeof parsed[0] === 'string') {
        joined = parsed.filter(x => typeof x === 'string').join('');
      } else {
        joined = parsed.map(item => (Array.isArray(item) && typeof item[0] === 'string' ? item[0] : '')).join('');
      }
    }
    if (!joined.trim() && chunk.trim()) {
      throw new Error('Google Dict 返回空译文');
    }
    return joined;
  }

  // --- Route 3: MyMemory Free MT (final worldwide fallback) ---
  function guessMyMemorySourceLang(text, targetLang) {
    const s = String(text || '');
    const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
    const kana = (s.match(/[\u3040-\u30ff]/g) || []).length;
    const hangul = (s.match(/[\uac00-\ud7af]/g) || []).length;
    const latin = (s.match(/[A-Za-z]/g) || []).length;
    if (latin >= cjk && latin >= kana && latin >= hangul && targetLang !== 'en') return 'en';
    if (kana > 3 && targetLang !== 'ja') return 'ja';
    if (hangul > 3 && targetLang !== 'ko') return 'ko';
    if (cjk > 3 && targetLang !== 'zh-CN' && targetLang !== 'zh-TW') return 'zh-CN';
    return targetLang === 'en' ? 'zh-CN' : 'en';
  }

  async function translateChunkMyMemory(chunk, targetLang, { proxyUrl = '', directOnly = false } = {}, timeoutMs = 10_000) {
    const tl = GTX_LANG_MAP[targetLang] || 'zh-CN';
    const sl = guessMyMemorySourceLang(chunk, targetLang);
    const url = assertAllowedMtUrl(
      `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk)}&langpair=${encodeURIComponent(`${sl}|${tl}`)}`,
    );
    const res = await httpRequestImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': MT_USER_AGENT,
        Accept: 'application/json',
        'Accept-Encoding': 'identity',
      },
      timeoutMs,
      proxyUrl,
      directOnly,
    });
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(`MyMemory HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      throw new Error('MyMemory 返回了无效 JSON');
    }
    if (parsed?.quotaFinished || Number(parsed?.responseStatus) === 429) {
      const err = new Error('MyMemory 今日免费额度已达上限');
      err.status = 429;
      throw err;
    }
    const out = parsed?.responseData?.translatedText;
    if (typeof out !== 'string' || !out.trim()) {
      throw new Error('MyMemory 返回空译文');
    }
    return out;
  }

  // --- Route 2: Microsoft Bing Translator ---
  async function ensureBingSession({ proxyUrl = '', directOnly = false } = {}, timeoutMs = 9_000) {
    const chanKey = directOnly ? 'direct' : `proxy:${proxyUrl || 'env'}`;
    const existing = bingSessions.get(chanKey);
    if (existing && now() < existing.expiresAt && existing.count < 80) {
      return existing;
    }
    const hosts = directOnly ? ['cn.bing.com', 'www.bing.com'] : ['www.bing.com', 'cn.bing.com'];
    let lastErr = null;
    for (const host of hosts) {
      try {
        const pageUrl = assertAllowedMtUrl(`https://${host}/translator`);
        const res = await httpRequestImpl(pageUrl, {
          method: 'GET',
          headers: {
            'User-Agent': MT_USER_AGENT,
            Accept: 'text/html,application/xhtml+xml',
            'Accept-Encoding': 'identity',
          },
          timeoutMs,
          proxyUrl,
          directOnly,
        });
        if (res.status >= 200 && res.status < 300) {
          const parsed = parseBingPageTokens(res.text, now());
          if (parsed) {
            const setCookies = res.headers?.['set-cookie'];
            const cookieStr = Array.isArray(setCookies)
              ? setCookies.map(c => String(c || '').split(';')[0]).filter(Boolean).join('; ')
              : (typeof setCookies === 'string' ? setCookies.split(';')[0] : '');
            const sess = { ...parsed, host, cookie: cookieStr, chanKey };
            bingSessions.set(chanKey, sess);
            return sess;
          }
        }
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('无法获取 Bing 翻译会话令牌');
  }

  async function translateChunkBing(chunk, targetLang, { proxyUrl = '', directOnly = false } = {}, timeoutMs = 10_000) {
    const sess = await ensureBingSession({ proxyUrl, directOnly }, Math.min(timeoutMs, 9_000));
    sess.count++;
    const to = BING_LANG_MAP[targetLang] || 'zh-Hans';
    const host = sess.host || 'www.bing.com';
    const trUrl = assertAllowedMtUrl(
      `https://${host}/ttranslatev3?isVertical=1&IG=${encodeURIComponent(sess.ig)}&IID=${encodeURIComponent(sess.iid)}.${sess.count}`,
    );
    const body = new URLSearchParams({
      fromLang: 'auto-detect',
      text: chunk,
      to,
      token: sess.token,
      key: sess.key,
    }).toString();

    const res = await httpRequestImpl(trUrl, {
      method: 'POST',
      headers: {
        'User-Agent': MT_USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json',
        Origin: `https://${host}`,
        Referer: `https://${host}/translator`,
        'Accept-Encoding': 'identity',
        ...(sess.cookie ? { Cookie: sess.cookie } : {}),
      },
      body,
      timeoutMs,
      proxyUrl,
      directOnly,
    });
    if (res.status < 200 || res.status >= 300) {
      if (res.status === 401 || res.status === 403) bingSessions.delete(sess.chanKey);
      const err = new Error(`Bing HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      bingSessions.delete(sess.chanKey);
      throw new Error('Bing 返回了无效 JSON');
    }
    const out = parsed?.[0]?.translations?.[0]?.text;
    if (typeof out !== 'string') {
      bingSessions.delete(sess.chanKey);
      throw new Error('Bing 翻译结果缺失（可能触发风控）');
    }
    return out;
  }

  async function translatePieceMachine(piece, targetLang, proxyUrl) {
    const { masked, spans, tag } = maskCodeSpans(piece);
    if (!masked.trim()) return { text: piece, route: 'passthrough' };

    const routes = [];
    if (proxyUrl) {
      routes.push({ id: 'gtx:proxy', label: 'gtx', maxChars: 1350, fn: translateChunkGtx, net: { proxyUrl, directOnly: false } });
      routes.push({ id: 'gdict:proxy', label: 'google', maxChars: 1200, fn: translateChunkGoogleDict, net: { proxyUrl, directOnly: false } });
      routes.push({ id: 'bing:proxy', label: 'bing', maxChars: 850, fn: translateChunkBing, net: { proxyUrl, directOnly: false } });
    }
    routes.push({ id: 'gdict:direct', label: 'google', maxChars: 1200, fn: translateChunkGoogleDict, net: { proxyUrl: '', directOnly: true } });
    routes.push({ id: 'gtx:direct', label: 'gtx', maxChars: 1350, fn: translateChunkGtx, net: { proxyUrl: '', directOnly: true } });
    routes.push({ id: 'bing:direct', label: 'bing', maxChars: 850, fn: translateChunkBing, net: { proxyUrl: '', directOnly: true } });
    routes.push({ id: 'mymemory:direct', label: 'mymemory', maxChars: 420, fn: translateChunkMyMemory, net: { proxyUrl: '', directOnly: true } });

    // Prefer non-cooling routes first; if all cooling, still try in order
    const ordered = [
      ...routes.filter(r => !isRouteCooling(r.id)),
      ...routes.filter(r => isRouteCooling(r.id)),
    ];

    let lastErr = null;
    for (const route of ordered) {
      try {
        const chunks = splitTextChunks(masked, route.maxChars);
        const translatedChunks = [];
        for (const ch of chunks) {
          translatedChunks.push(await route.fn(ch, targetLang, route.net));
        }
        const restored = restoreCodeSpans(translatedChunks.join(''), spans, tag);
        return { text: restored, route: route.label };
      } catch (err) {
        lastErr = err;
        markRouteCooldown(route.id, err?.status || 0, err?.message || '');
      }
    }
    throw lastErr || new Error('免费机翻通道均不可用');
  }

  async function runMachineTranslation(text, targetLang, proxyUrl, { force = false } = {}) {
    // Split preserving blank-line separators so completed streaming paragraphs hit paraCache
    const tokens = String(text || '').split(/(\n{2,})/);
    const outParts = [...tokens];
    const jobs = [];
    let usedRoute = 'cache';

    for (let i = 0; i < tokens.length; i++) {
      if (i % 2 === 1) continue;
      const tok = tokens[i];
      if (!tok.trim() || /^\s*```[\s\S]*```\s*$/.test(tok) || !needsTranslation(tok, targetLang)) continue;
      const pKey = `mt:${targetLang}:${sha1Short(tok)}`;
      const cached = !force ? paraCache.get(pKey) : undefined;
      if (typeof cached === 'string') {
        outParts[i] = cached;
        continue;
      }
      jobs.push({ idx: i, tok, pKey });
    }

    if (jobs.length > 0) {
      await mapWithConcurrency(jobs, 2, async job => {
        const res = await translatePieceMachine(job.tok, targetLang, proxyUrl);
        paraCache.set(job.pKey, res.text);
        outParts[job.idx] = res.text;
        usedRoute = res.route;
      });
    }

    return {
      translated: outParts.join(''),
      engine: 'machine',
      route: usedRoute,
    };
  }

  // --- OpenAI-Compatible AI Polish ---
  async function translateBlockAi(block, {
    baseUrl,
    model,
    apiKey,
    targetLang,
    style,
    disableThinking = true,
    proxyUrl,
    timeoutMs = 32_000,
  }) {
    const langPack = AI_SYSTEM_PROMPTS[targetLang] || AI_SYSTEM_PROMPTS['zh-CN'];
    const systemPrompt = langPack[style] || langPack.technical;
    const url = `${baseUrl}/chat/completions`;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Accept-Encoding': 'identity',
      ...providerAppHeaders(baseUrl),
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const capKey = `${baseUrl}::${model}`;
    const shouldSendEffort = Boolean(disableThinking)
      && !noReasoningEffortModels.has(capKey)
      && /(generativelanguage\.googleapis\.com|api\.openai\.com|openrouter\.ai|api\.trustedrouter\.com)/i.test(baseUrl);

    const doRequest = async sendEffort => {
      const bodyObj = {
        model,
        stream: false,
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: block },
        ],
        ...(sendEffort ? { reasoning_effort: 'minimal' } : {}),
      };
      return await httpRequestImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        timeoutMs,
        proxyUrl,
      });
    };

    let res = await doRequest(shouldSendEffort);
    // If upstream rejects reasoning_effort with 400, cache capability and retry cleanly once
    if (shouldSendEffort && res.status === 400) {
      noReasoningEffortModels.add(capKey);
      res = await doRequest(false);
    }

    if (res.status < 200 || res.status >= 300) {
      let detail = '';
      try {
        const j = JSON.parse(res.text);
        detail = j?.error?.message || j?.message || '';
      } catch {
        detail = res.text.slice(0, 160);
      }
      throw new Error(redactTranslationError(`AI API HTTP ${res.status}${detail ? ': ' + detail : ''}`, apiKey));
    }
    let parsed;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      throw new Error('AI API 返回了无效 JSON');
    }
    const content = parsed?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('AI API 返回内容为空');
    }
    return content.trim();
  }

  async function runAiTranslation(text, settings, targetLang, proxyUrl, { force = false } = {}) {
    let ep;
    try {
      ep = resolveAiEndpoint(settings);
    } catch (err) {
      throw new Error(redactTranslationError(err?.message || 'AI API 地址配置无效'));
    }
    if (!ep.baseUrl) throw new Error('尚未配置 AI 翻译 API Base URL');
    if (!ep.model) throw new Error('尚未配置 AI 翻译模型 ID');

    const style = VALID_AI_STYLES.includes(settings?.thoughtTranslateAiStyle)
      ? settings.thoughtTranslateAiStyle
      : 'technical';
    const disableThinking = settings?.thoughtTranslateAiDisableThinking !== false;

    // Group paragraphs into ~3200-char blocks so completed blocks stay cached during live streaming
    const rawParas = String(text || '').split(/\n{2,}/);
    const blocks = [];
    let cur = '';
    for (const p of rawParas) {
      if (!cur) {
        cur = p;
      } else if (cur.length + 2 + p.length <= 3200) {
        cur += '\n\n' + p;
      } else {
        blocks.push(cur);
        cur = p;
      }
    }
    if (cur) blocks.push(cur);

    const outBlocks = [...blocks];
    const aiJobs = [];
    for (let i = 0; i < blocks.length; i++) {
      const blk = blocks[i];
      if (!blk.trim() || !needsTranslation(blk, targetLang)) continue;
      const bKey = `ai:${targetLang}:${style}:${disableThinking ? 1 : 0}:${ep.baseUrl}:${ep.model}:${sha1Short(blk)}`;
      const cached = !force ? paraCache.get(bKey) : undefined;
      if (typeof cached === 'string') {
        outBlocks[i] = cached;
        continue;
      }
      aiJobs.push({ idx: i, blk, bKey });
    }

    // Bounded parallel AI block translation (concurrency 3) prevents timeouts on 10k+ char thoughts
    if (aiJobs.length > 0) {
      await mapWithConcurrency(aiJobs, 3, async job => {
        const subChunks = splitTextChunks(job.blk, 3600);
        const trSubs = await mapWithConcurrency(subChunks, 2, sub => translateBlockAi(sub, {
          baseUrl: ep.baseUrl,
          model: ep.model,
          apiKey: ep.apiKey,
          targetLang,
          style,
          disableThinking,
          proxyUrl,
        }));
        const joined = trSubs.join('\n\n');
        paraCache.set(job.bKey, joined);
        outBlocks[job.idx] = joined;
      });
    }

    return {
      translated: outBlocks.join('\n\n'),
      engine: 'ai',
      route: ep.model,
    };
  }

  async function translate(rawText, settings = {}, { force = false, modeOverride = '' } = {}) {
    const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
    const targetLang = normalizeTargetLang(settings?.thoughtTranslateTargetLang || 'zh-CN');
    const mode = VALID_TRANSLATE_MODES.includes(modeOverride)
      ? modeOverride
      : (VALID_TRANSLATE_MODES.includes(settings?.thoughtTranslateMode) ? settings.thoughtTranslateMode : 'off');

    if (!text) {
      return { ok: true, translated: '', skipped: true, engine: mode, route: 'empty', latencyMs: 0 };
    }
    if (mode === 'off') {
      return { ok: true, translated: text, skipped: true, engine: 'off', route: 'off', latencyMs: 0 };
    }
    if (!force && !needsTranslation(text, targetLang)) {
      return { ok: true, translated: text, skipped: true, engine: mode, route: 'already-target-lang', latencyMs: 0 };
    }

    const style = VALID_AI_STYLES.includes(settings?.thoughtTranslateAiStyle)
      ? settings.thoughtTranslateAiStyle
      : 'technical';
    const aiTag = mode === 'ai'
      ? `${settings?.thoughtTranslateAiConnId || ''}|${settings?.thoughtTranslateAiBaseUrl || ''}|${settings?.thoughtTranslateAiModel || ''}|${style}`
      : '';
    const cacheKey = `${mode}:${targetLang}:${aiTag}:${sha1Short(text)}`;

    if (!force) {
      const hit = fullCache.get(cacheKey);
      if (hit) return { ...hit, cached: true, latencyMs: 0 };
      const existing = inflight.get(cacheKey);
      if (existing) return await existing;
    }

    const task = (async () => {
      const t0 = now();
      const proxyUrl = await resolveProxy();

      if (mode === 'ai') {
        try {
          const aiRes = await runAiTranslation(text, settings, targetLang, proxyUrl, { force });
          const out = {
            ok: true,
            translated: aiRes.translated,
            engine: 'ai',
            route: aiRes.route,
            fallback: false,
            fallbackReason: '',
            skipped: false,
            cached: false,
            latencyMs: Math.max(0, now() - t0),
          };
          fullCache.set(cacheKey, out);
          return out;
        } catch (aiErr) {
          const reason = redactTranslationError(aiErr?.message || 'AI 转译失败', resolveAiApiKey(settings));
          if (settings?.thoughtTranslateAiFallback === false) {
            return {
              ok: false,
              error: reason,
              engine: 'ai',
              route: 'error',
              fallback: false,
              latencyMs: Math.max(0, now() - t0),
            };
          }
          // Automatic fallback to free machine translation
          try {
            const mtRes = await runMachineTranslation(text, targetLang, proxyUrl, { force });
            const out = {
              ok: true,
              translated: mtRes.translated,
              engine: 'machine',
              route: mtRes.route,
              fallback: true,
              fallbackReason: reason,
              skipped: false,
              cached: false,
              latencyMs: Math.max(0, now() - t0),
            };
            fullCache.set(cacheKey, out);
            return out;
          } catch (mtErr) {
            return {
              ok: false,
              error: `${reason}；降级机翻也失败：${redactTranslationError(mtErr?.message || '')}`,
              engine: 'ai',
              route: 'error',
              fallback: true,
              latencyMs: Math.max(0, now() - t0),
            };
          }
        }
      }

      // Free machine translation mode
      try {
        const mtRes = await runMachineTranslation(text, targetLang, proxyUrl, { force });
        const out = {
          ok: true,
          translated: mtRes.translated,
          engine: 'machine',
          route: mtRes.route,
          fallback: false,
          fallbackReason: '',
          skipped: false,
          cached: false,
          latencyMs: Math.max(0, now() - t0),
        };
        fullCache.set(cacheKey, out);
        return out;
      } catch (mtErr) {
        return {
          ok: false,
          error: redactTranslationError(mtErr?.message || '机翻请求失败'),
          engine: 'machine',
          route: 'error',
          fallback: false,
          latencyMs: Math.max(0, now() - t0),
        };
      }
    })();

    inflight.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (inflight.get(cacheKey) === task) inflight.delete(cacheKey);
    }
  }

  async function testTranslation(settings = {}, sampleText = '') {
    const sample = String(sampleText || '').trim()
      || 'I need to inspect `telemetry.mjs` and `injector.mjs` first to verify how the live chain-of-thought card reads running steps before implementing dual-mode translation.';
    return await translate(sample, settings, { force: true });
  }

  async function listModels(settings = {}, { apiKeyOverride = '' } = {}) {
    let ep;
    try {
      ep = resolveAiEndpoint(settings);
    } catch (err) {
      return { ok: false, error: redactTranslationError(err?.message || 'AI API 地址配置无效'), models: [] };
    }
    const apiKey = String(apiKeyOverride || '').trim() || ep.apiKey;
    if (!ep.baseUrl) {
      return { ok: false, error: '请先填写或选择一个 AI API Base URL', models: [] };
    }
    const proxyUrl = await resolveProxy();
    const headers = {
      Accept: 'application/json',
      'Accept-Encoding': 'identity',
      ...providerAppHeaders(ep.baseUrl),
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    try {
      const res = await httpRequestImpl(`${ep.baseUrl}/models`, {
        method: 'GET',
        headers,
        timeoutMs: 18_000,
        maxBytes: MODEL_LIST_MAX_BYTES,
        proxyUrl,
      });
      if (res.status < 200 || res.status >= 300) {
        let detail = '';
        try {
          const j = JSON.parse(res.text);
          detail = j?.error?.message || j?.message || '';
        } catch {
          detail = res.text.slice(0, 140);
        }
        return {
          ok: false,
          error: redactTranslationError(`拉取模型列表失败 (HTTP ${res.status}${detail ? ': ' + detail : ''})`, apiKey),
          models: [],
        };
      }
      let parsed;
      try {
        parsed = JSON.parse(res.text);
      } catch {
        return { ok: false, error: '服务端返回的模型列表不是有效 JSON', models: [] };
      }
      const rawList = Array.isArray(parsed?.data)
        ? parsed.data
        : Array.isArray(parsed?.models)
          ? parsed.models
          : null;
      if (!rawList) {
        return { ok: false, error: '服务端 /models 返回格式不受支持（缺少 data 数组）', models: [] };
      }
      const isGeminiHost = /generativelanguage\.googleapis\.com/i.test(ep.baseUrl);
      const nonChatRe = /(?:^|[-_/])(embedding|embed|imagen|veo|tts|audio|image|whisper|dall-e|moderation|rerank|aqa|bison|gecko|lyria|chirp|nano-banana)(?:$|[-_/.])/i;
      const seen = new Set();
      const allModels = [];
      for (const item of rawList) {
        let id = String(item?.id || item?.slug || item?.name || '').trim();
        if (isGeminiHost && id.startsWith('models/')) id = id.slice(7);
        if (!id || id.length > 96 || !/^[a-zA-Z0-9._:/-]+$/.test(id) || seen.has(id) || !returnsText(item)) continue;
        seen.add(id);
        const label = typeof item?.displayName === 'string' && item.displayName.trim()
          ? item.displayName.trim().slice(0, 80)
          : (typeof item?.name === 'string' && item.name.trim() && item.name.trim() !== id && !item.name.startsWith('models/'))
            ? item.name.trim().slice(0, 80)
            : id;
        allModels.push({ id, name: label, isChat: !nonChatRe.test(id) });
      }
      const chatOnly = allModels.filter(m => m.isChat);
      const finalList = (chatOnly.length > 0 ? chatOnly : allModels).map(({ id, name }) => ({ id, name }));
      finalList.sort((a, b) => {
        // Put fast flash/lite/mini/chat translation-friendly models near top
        const score = s => (/(flash-lite|flash|mini|chat|haiku)/i.test(s) ? 0 : 1);
        const diff = score(a.id) - score(b.id);
        return diff !== 0 ? diff : a.id.localeCompare(b.id, undefined, { numeric: true });
      });
      return {
        ok: true,
        models: finalList,
        totalRaw: allModels.length,
      };
    } catch (err) {
      return {
        ok: false,
        error: redactTranslationError(err?.message || '拉取模型列表失败', apiKey),
        models: [],
      };
    }
  }

  function saveApiKey(rawKey, baseUrl = '') {
    const clean = String(rawKey || '').trim();
    writeThoughtTranslatorSecrets(clean, configDir, baseUrl);
    fullCache.clear();
    return getPublicStatus(baseUrl ? { thoughtTranslateAiBaseUrl: baseUrl } : {});
  }

  function clearCache() {
    fullCache.clear();
    paraCache.clear();
    routeCooldowns.clear();
    bingSessions.clear();
    noReasoningEffortModels.clear();
    return getPublicStatus();
  }

  function getPublicStatus(settings = {}) {
    const sec = readThoughtTranslatorSecrets(configDir);
    const baseUrl = String(settings?.thoughtTranslateAiBaseUrl || '').trim();
    const activeKey = resolveStoredApiKey(configDir, baseUrl);
    const keyPreviewsByBaseUrl = {};
    for (const [u, k] of Object.entries(sec.byBaseUrl || {})) {
      if (k) keyPreviewsByBaseUrl[u] = maskSecretPreview(k);
    }
    const cooldowns = {};
    for (const [id, rec] of routeCooldowns.entries()) {
      if (rec.until > now()) {
        cooldowns[id] = { remainingSec: Math.ceil((rec.until - now()) / 1000), status: rec.status };
      } else {
        routeCooldowns.delete(id);
      }
    }
    return {
      hasApiKey: Boolean(activeKey),
      apiKeyPreview: maskSecretPreview(activeKey),
      hasLegacyApiKey: Boolean(sec.apiKey),
      legacyApiKeyPreview: maskSecretPreview(sec.apiKey),
      keyPreviewsByBaseUrl,
      savedKeyCount: Object.keys(keyPreviewsByBaseUrl).length || (sec.apiKey ? 1 : 0),
      fullCacheSize: fullCache.size,
      paraCacheSize: paraCache.size,
      cooldowns,
    };
  }

  return {
    translate,
    testTranslation,
    listModels,
    saveApiKey,
    clearCache,
    getPublicStatus,
  };
}
