import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { loopbackFetch } from './loopback_fetch.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

export function isSqliteAvailable() {
  return typeof DatabaseSync === 'function';
}

function readVarint(buf, offset) {
  let val = 0n;
  let shift = 0n;
  let i = offset;
  while (i < buf.length && i - offset < 10) {
    const b = buf[i++];
    if (i - offset === 10 && b > 1) throw new RangeError('Invalid varint');
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [Number(val), i];
    shift += 7n;
  }
  throw new RangeError('Truncated varint');
}

export function parsePbMap(buf) {
  const fields = new Map();
  let i = 0;
  while (i < buf.length) {
    try {
      const [tag, ni] = readVarint(buf, i);
      i = ni;
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn === 0) break;
      if (!fields.has(fn)) fields.set(fn, []);
      if (wt === 0) {
        const [val, ni2] = readVarint(buf, i);
        i = ni2;
        fields.get(fn).push(val);
      } else if (wt === 2) {
        const [len, ni2] = readVarint(buf, i);
        i = ni2;
        if (len < 0 || i + len > buf.length) break;
        fields.get(fn).push(buf.subarray(i, i + len));
        i += len;
      } else if (wt === 5) {
        fields.get(fn).push(buf.subarray(i, i + 4));
        i += 4;
      } else if (wt === 1) {
        fields.get(fn).push(buf.subarray(i, i + 8));
        i += 8;
      } else break;
    } catch {
      break;
    }
  }
  return fields;
}

function formatFallbackModelId(rawId) {
  const s = String(rawId || '').trim();
  if (!s) return '';
  if (/^gemini-3\.8-flash/i.test(s)) return 'Gemini 3.8 Flash';
  if (/^gemini-4-neon/i.test(s)) return 'Gemini 4 Neon';
  if (/^gemini-4-hydrogen/i.test(s)) return 'Gemini 4 Hydrogen';
  if (/^gemini-4-carbon/i.test(s)) return 'Gemini 4 Carbon';
  if (/^gemini-4-argon/i.test(s)) return 'Gemini 4 Argon';
  if (/^gemini-pro-coordinator|^gemini-pro-orchestrator/i.test(s)) return 'Gemini Orchestrator';
  return s
    .replace(/-preview.*$/i, '')
    .replace(/-n\d*$/i, '')
    .split(/[-_]+/)
    .filter(Boolean)
    .map(w => (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

export function parseCompactStepTokens(metadataBuf, payloadBuf) {
  let summaryTokens = 0;
  let summaryBytes = 0;
  let extraBytes = 0;

  if (metadataBuf) {
    const mm = parsePbMap(Buffer.isBuffer(metadataBuf) ? metadataBuf : Buffer.from(metadataBuf));
    const u9 = mm.get(9)?.[0];
    if (Buffer.isBuffer(u9)) {
      const um = parsePbMap(u9);
      const replyTok = um.get(10)?.[0] || 0;
      const totalOut = um.get(3)?.[0] || 0;
      const thinkTok = um.get(9)?.[0] || 0;
      summaryTokens = replyTok || Math.max(0, totalOut - thinkTok) || 0;
    }
  }

  if (payloadBuf) {
    const pm = parsePbMap(Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf));
    const f30 = pm.get(30)?.[0];
    if (Buffer.isBuffer(f30)) {
      const m30 = parsePbMap(f30);
      const sumBuf = m30.get(5)?.[0];
      if (Buffer.isBuffer(sumBuf)) summaryBytes = sumBuf.length;
      for (const fn of [14, 30]) {
        for (const v of m30.get(fn) || []) {
          if (Buffer.isBuffer(v)) extraBytes += v.length;
        }
      }
    }
  }

  if (!summaryTokens && summaryBytes > 0) {
    summaryTokens = Math.round(summaryBytes / 3.2);
  }
  const extraTokens = extraBytes > 0 ? Math.min(8_000, Math.round(extraBytes / 3.5)) : 0;
  return { summaryTokens, summaryBytes, extraTokens };
}

export function estimatePostCompactContext({
  firstGenCtx = 0,
  learnedBaseTokens = 0,
  maxContext = 200_000,
  prevUsedContext = 0,
  compactMetaBuf = null,
  compactPayloadBuf = null,
}) {
  const { summaryTokens, extraTokens } = parseCompactStepTokens(compactMetaBuf, compactPayloadBuf);
  const baseCap = Math.max(16_000, Math.round((maxContext || 200_000) * 0.25));
  const baseSystemTokens = learnedBaseTokens > 0
    ? Math.min(learnedBaseTokens, baseCap)
    : firstGenCtx > 0
      ? Math.min(firstGenCtx, baseCap)
      : 16_000;
  const est = Math.max(summaryTokens + extraTokens, baseSystemTokens + summaryTokens + extraTokens);
  if (prevUsedContext > 0) {
    return Math.min(prevUsedContext, est);
  }
  return est;
}

export const MIN_DECODE_SPEED_TOKENS = 50;
export const MIN_DECODE_SPEED_STREAM_SEC = 0.35;
export const MAX_SANE_DECODE_TOK_PER_SEC = 800;

/**
 * Compute real streaming decode speed (tok/s) for a single LLM generation step.
 * - Excludes TTFT (prefill / server queue latency) from the denominator so output speed reflects
 *   true token generation rate and allows fair horizontal comparison across models.
 * - Filters out short steps (<50 output tokens or <0.35s streaming) and server-buffered burst
 *   anomalies (>800 tok/s, e.g. large tool-call payloads flushed in a single final chunk).
 */
export function computeDecodeSpeed({ totalOut = 0, ttft = null, streaming = null } = {}) {
  const out = Number(totalOut) || 0;
  const wait = typeof ttft === 'number' && Number.isFinite(ttft) && ttft >= 0 ? ttft : 0;
  const stream = typeof streaming === 'number' && Number.isFinite(streaming) && streaming >= 0 ? streaming : null;
  const totalSec = wait + (stream || 0);
  const e2eSpeed = totalSec > 0 && out > 0 ? Math.round((out / totalSec) * 10) / 10 : null;

  if (out <= 0 || stream === null || stream <= 0) {
    return { speed: null, e2eSpeed, speedSkipReason: 'no_stream' };
  }
  if (out < MIN_DECODE_SPEED_TOKENS || stream < MIN_DECODE_SPEED_STREAM_SEC) {
    return { speed: null, e2eSpeed, speedSkipReason: 'short_step' };
  }
  const rawDecode = out / stream;
  if (!Number.isFinite(rawDecode) || rawDecode <= 0) {
    return { speed: null, e2eSpeed, speedSkipReason: 'no_stream' };
  }
  if (rawDecode > MAX_SANE_DECODE_TOK_PER_SEC) {
    return { speed: null, e2eSpeed, speedSkipReason: 'buffered_burst' };
  }
  return {
    speed: Math.round(rawDecode * 10) / 10,
    e2eSpeed,
    speedSkipReason: '',
  };
}

export function parseGenMetadataRow(idx, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  const top = parsePbMap(buf);
  if (!top.has(1)) return null;

  const stepIndices = [];
  for (const val of top.get(2) || []) {
    if (typeof val === 'number') stepIndices.push(val);
    else if (Buffer.isBuffer(val)) {
      for (let off = 0; off < val.length;) {
        const [n, next] = readVarint(val, off);
        stepIndices.push(n);
        off = next;
      }
    }
  }

  const m1 = parsePbMap(top.get(1)[0]);
  const usage = parsePbMap(m1.get(4)?.[0] || Buffer.alloc(0));
  const uncachedIn = usage.get(2)?.[0] || 0;
  const cachedIn = usage.get(5)?.[0] || 0;
  const totalOut = usage.get(3)?.[0] || 0;
  const thinkTokens = usage.get(9)?.[0] || 0;
  const replyTokens = usage.get(10)?.[0] || Math.max(0, totalOut - thinkTokens);
  const contextTokens = uncachedIn + cachedIn;

  const readDuration = fn => {
    const raw = m1.get(fn)?.[0];
    if (!raw) return null;
    const d = parsePbMap(raw);
    const sec = (d.get(1)?.[0] || 0) + (d.get(2)?.[0] || 0) / 1e9;
    return Number.isFinite(sec) && sec >= 0 && sec < 3600 ? sec : null;
  };
  const ttft = readDuration(11);
  const streaming = readDuration(12);
  const { speed, e2eSpeed, speedSkipReason } = computeDecodeSpeed({ totalOut, ttft, streaming });

  let maxContextTokens = 0;
  const m9 = m1.get(9)?.[0] ? parsePbMap(m1.get(9)[0]) : null;
  const m10 = m9?.get(10)?.[0] ? parsePbMap(m9.get(10)[0]) : null;
  if (m10?.has(4)) maxContextTokens = m10.get(4)[0] || 0;

  const rawDisplay = Buffer.isBuffer(m1.get(21)?.[0]) ? m1.get(21)[0].toString('utf8').trim() : '';
  const rawModelId = Buffer.isBuffer(m1.get(19)?.[0]) ? m1.get(19)[0].toString('utf8').trim() : '';
  const modelDisplayName = rawDisplay || formatFallbackModelId(rawModelId);

  return {
    idx,
    stepIndices,
    uncachedIn,
    cachedIn,
    contextTokens,
    replyTokens,
    thinkTokens,
    totalOut,
    maxContextTokens,
    ttft,
    streaming,
    speed,
    e2eSpeed,
    speedSkipReason,
    modelDisplayName,
    rawModelId,
  };
}

export function normalizeModelFamily(rawName) {
  const s = String(rawName || '').trim();
  if (!s) return 'Unknown Model';
  return s.replace(/\s*\((?:off|low|medium|high|extra|xhigh|max|minimal|extra high)(?:\s+thinking)?\)\s*$/i, '').trim() || s;
}

export function detectModelProvider(modelName, rawModelId = '') {
  const s = `${modelName || ''} ${rawModelId || ''}`.toLowerCase();
  if (/gemini|gemma|google|palm|hydrogen|helium|carbon|neon|argon/.test(s)) return 'Google';
  if (/claude|opus|sonnet|haiku|anthropic/.test(s)) return 'Anthropic';
  if (/gpt|codex|openai|\bo[134](?:-|\b)/.test(s)) return 'OpenAI';
  if (/deepseek/.test(s)) return 'DeepSeek';
  if (/qwen/.test(s)) return 'Alibaba';
  return '会话日志';
}

function detectAppNameFromDir(convDir) {
  const norm = String(convDir || '').replace(/\\/g, '/').toLowerCase();
  if (norm.includes('/antigravity-cli/')) return 'AGY CLI';
  if (norm.includes('/antigravity-ide/')) return 'AGY IDE';
  return 'Antigravity';
}

// API rates ($ USD per 1M tokens)
export function getModelPricingUsdPerM(modelName) {
  const n = String(modelName || '').toLowerCase();
  if (n.includes('opus')) return { inPerM: 15.0, cachedPerM: 1.5, outPerM: 75.0 };
  if (n.includes('sonnet')) return { inPerM: 3.0, cachedPerM: 0.3, outPerM: 15.0 };
  if (n.includes('haiku')) return { inPerM: 0.8, cachedPerM: 0.08, outPerM: 4.0 };
  if (n.includes('carbon')) return { inPerM: 4.0, cachedPerM: 0.2, outPerM: 20.0 };
  if (n.includes('neon') || n.includes('ultra')) return { inPerM: 3.0, cachedPerM: 0.15, outPerM: 15.0 };
  if (n.includes('helium') || n.includes('hydrogen')) return { inPerM: 1.5, cachedPerM: 0.075, outPerM: 7.5 };
  if (n.includes('argon')) return { inPerM: 1.25, cachedPerM: 0.125, outPerM: 10.0 };
  if (n.includes('pro')) return { inPerM: 2.0, cachedPerM: 0.2, outPerM: 12.0 };
  if (/\b(?:flash|lite|mini)\b/.test(n)) return { inPerM: 0.3, cachedPerM: 0.03, outPerM: 2.5 };
  if (n.includes('gpt') || n.includes('codex') || /\bo[34]\b/.test(n)) return { inPerM: 2.5, cachedPerM: 0.25, outPerM: 10.0 };
  return { inPerM: 2.0, cachedPerM: 0.2, outPerM: 12.0 };
}

export function estimateRequestCostUsd(req) {
  const p = getModelPricingUsdPerM(req.modelDisplayName);
  const inputUsd = ((req.uncachedIn || 0) / 1e6) * p.inPerM;
  const cachedUsd = ((req.cachedIn || 0) / 1e6) * p.cachedPerM;
  const outputUsd = ((req.totalOut || 0) / 1e6) * p.outPerM;
  const totalUsd = inputUsd + cachedUsd + outputUsd;
  const savedUsd = ((req.cachedIn || 0) / 1e6) * Math.max(0, p.inPerM - p.cachedPerM);
  return { inputUsd, cachedUsd, outputUsd, totalUsd, savedUsd, pricing: p };
}

const MILESTONES = [
  { minTokens: 0, title: '算力启程者', icon: '🌱', nextAt: 1_000_000 },
  { minTokens: 1_000_000, title: '百万算力先锋', icon: '✨', nextAt: 10_000_000 },
  { minTokens: 10_000_000, title: '千万 Token 架构师', icon: '⚡', nextAt: 100_000_000 },
  { minTokens: 100_000_000, title: '亿级算力指挥官', icon: '🚀', nextAt: 500_000_000 },
  { minTokens: 500_000_000, title: '半十亿传奇领航者', icon: '👑', nextAt: 1_000_000_000 },
  { minTokens: 1_000_000_000, title: '十亿星海宗师', icon: '🌌', nextAt: 5_000_000_000 },
];

export function computeAchievement(totalTokens, totalOutputTokens) {
  let cur = MILESTONES[0];
  for (const m of MILESTONES) {
    if (totalTokens >= m.minTokens) cur = m;
  }
  const span = Math.max(1, cur.nextAt - cur.minTokens);
  const progressPct = Math.min(100, Math.max(0, Math.round(((totalTokens - cur.minTokens) / span) * 100)));
  return {
    title: cur.title,
    icon: cur.icon,
    nextAt: cur.nextAt,
    progressPct,
    booksEquivalent: Math.max(1, Math.round(totalTokens / 200_000)),
    codeLinesEquivalent: Math.max(1, Math.round(totalOutputTokens / 12)),
  };
}

export function extractPrimaryCommand(cmdLine, platform = process.platform) {
  if (typeof cmdLine !== 'string') return '';
  const text = cmdLine.trim();
  if (!text) return '';

  // Detect embedded python/node scripts in PowerShell / bash variables or here-strings
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  let pyVarHint = false;
  let nodeVarHint = false;
  for (const line of lines) {
    if (/^\$[a-zA-Z0-9_]+\s*=/.test(line)) {
      if (/python(?:w|3|\d+)?\.exe|python3?\b/i.test(line)) pyVarHint = true;
      if (/node\.exe|\bnode\b/i.test(line)) nodeVarHint = true;
      continue;
    }
    if (line.startsWith("@'") || line.startsWith('@"')) continue;
    // Strip leading cd / export / inline ENV=val / sudo / env prefixes
    let cleaned = line
      .replace(/^(?:cd|Set-Location)\s+[^;&|]+(?:&&|;)\s*/i, '')
      .replace(/^export\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/i, '')
      .replace(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+))\s+)+/, '')
      .replace(/^(?:sudo|env)\s+(?:-[A-Za-z]+\s+)*/, '')
      .trim();
    if (
      !cleaned
      || /^(?:if|then|elif|else|fi|for|foreach|while|until|do|done|case|esac|try|catch|finally)\b/.test(cleaned)
      || cleaned.startsWith('{')
      || cleaned.startsWith('}')
    ) {
      continue;
    }
    const amp = /^&\s+["']?([^"'\s]+)["']?/.exec(cleaned);
    if (amp) {
      const target = amp[1];
      if (target.startsWith('$')) {
        if (pyVarHint || /py/i.test(target)) return 'python';
        if (nodeVarHint || /node/i.test(target)) return 'node';
      } else {
        const base = basename(target).replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
        if (base) return base.toLowerCase();
      }
    }
    const first = /^["']?([a-zA-Z0-9_.:\\/+-]+)["']?/.exec(cleaned)?.[1] || '';
    if (!first) continue;
    if (first.includes('\\') || first.includes('/')) {
      const base = basename(first).replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
      if (/^python/i.test(base)) return 'python';
      return base || '';
    }
    if (/^python(?:\d|\.)*$/i.test(first)) return 'python';
    if (/^[a-zA-Z][a-zA-Z0-9_.-]{1,28}$/.test(first)) return first;
  }
  if (pyVarHint || /\bpython(?:\d|\.)?(?:\.exe)?\b/i.test(text)) return 'python';
  if (nodeVarHint || /\bnode(?:\.exe)?\b/i.test(text)) return 'node';
  if (/\bgit\b/i.test(text)) return 'git';
  if (/\bnpm\b/i.test(text)) return 'npm';
  return platform === 'win32' ? 'powershell' : 'bash';
}

export function extractSkillName(pathStr) {
  if (typeof pathStr !== 'string' || !/SKILL\.md$/i.test(pathStr.trim())) return '';
  const norm = pathStr.trim().replace(/\\/g, '/');
  const direct = /\/skills\/([^/]+)\/SKILL\.md$/i.exec(norm);
  if (direct && direct[1] && direct[1].toLowerCase() !== 'skills') return direct[1];
  const pluginLevel = /\/([^/]+)\/skills\/SKILL\.md$/i.exec(norm);
  if (pluginLevel && pluginLevel[1]) return pluginLevel[1];
  const fallback = /\/([^/]+)\/SKILL\.md$/i.exec(norm);
  return fallback ? fallback[1] : '';
}

function parseWorkspaceInfo(workspaceUrisRaw) {
  if (!workspaceUrisRaw || typeof workspaceUrisRaw !== 'string') {
    return { label: '全局对话', parentLabel: '全局对话', pathHint: '' };
  }
  try {
    const arr = JSON.parse(workspaceUrisRaw);
    const first = Array.isArray(arr) ? String(arr[0] || '') : '';
    if (!first) return { label: '全局对话', parentLabel: '全局对话', pathHint: '' };
    const clean = decodeURIComponent(first.replace(/^file:\/\/(?:localhost)?/i, ''))
      .replace(/^\/([a-zA-Z]:)/, '$1')
      .replace(/[\\/]+$/, '');
    const parts = clean.split(/[\\/]+/).filter(Boolean);
    const label = parts[parts.length - 1] || '全局对话';
    const parentLabel = parts.length >= 2 ? `${parts[parts.length - 2]}/${label}` : label;
    return { label, parentLabel, pathHint: clean.replace(/\\/g, '/') };
  } catch {
    return { label: '全局对话', parentLabel: '全局对话', pathHint: '' };
  }
}

function parseWorkspaceLabel(workspaceUrisRaw) {
  return parseWorkspaceInfo(workspaceUrisRaw).label;
}

export function getConversationDirs(dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
  if (dataDir) {
    const root = resolve(dataDir);
    for (let dir = root; dir !== dirname(dir); dir = dirname(dir)) {
      if (basename(dir) === 'sidecar_data') return [join(dirname(dir), 'conversations')];
    }
    return [join(root, 'conversations')];
  }
  return ['antigravity', 'antigravity-ide', 'antigravity-cli'].map(p => join(homedir(), '.gemini', p, 'conversations'));
}

function readStepTimestamps(metadataBuf) {
  if (!metadataBuf) return { startMs: 0, endMs: 0, durationSec: 0, map: null };
  const sm = parsePbMap(Buffer.from(metadataBuf));
  const readTs = fn => {
    const raw = sm.get(fn)?.[0];
    if (!raw || !Buffer.isBuffer(raw)) return 0;
    const p = parsePbMap(raw);
    const sec = p.has(1) ? Number(p.get(1)[0]) : 0;
    const nano = p.has(2) ? Number(p.get(2)[0]) : 0;
    return sec > 0 ? sec * 1000 + Math.floor(nano / 1e6) : 0;
  };
  const ts1 = readTs(1);
  const ts7 = readTs(7);
  const ts8 = readTs(8);
  const startMs = ts1 || ts7 || ts8 || 0;
  const endMs = Math.max(ts8, ts7, ts1);
  const rawDur = startMs > 0 && endMs > startMs ? (endMs - startMs) / 1000 : 0;
  const durationSec = rawDur > 0 && rawDur <= 600 ? rawDur : 0;
  return { startMs, endMs, durationSec, map: sm };
}

function extractToolCallFromMeta(sm) {
  if (!sm) return null;
  for (const vals of sm.values()) {
    for (const v of vals) {
      if (!Buffer.isBuffer(v) || v.length < 6) continue;
      const inner = parsePbMap(v);
      const nBuf = inner.get(2)?.[0];
      const aBuf = inner.get(3)?.[0];
      if (!Buffer.isBuffer(nBuf) || !Buffer.isBuffer(aBuf)) continue;
      const name = nBuf.toString('utf8').trim();
      if (!name || name.length > 80 || !/^[a-zA-Z0-9_.:-]+$/.test(name)) continue;
      const argsStr = aBuf.toString('utf8');
      if (!argsStr.startsWith('{')) continue;
      let command = '';
      let skillName = '';
      let toolSummary = '';
      let targetPath = '';
      let query = '';
      let mcpServer = '';
      let mcpTool = '';
      let isDshSubagent = /^dsh_(run|status|stop|info)$/i.test(name);
      let dshRole = '';
      let dshTask = '';
      try {
        const args = JSON.parse(argsStr);
        if (name === 'call_mcp_tool') {
          mcpServer = String(args.ServerName || args.serverName || '').trim();
          mcpTool = String(args.ToolName || args.toolName || '').trim();
          const innerArgs = args.Arguments && typeof args.Arguments === 'object' ? args.Arguments : {};
          if (/dsh-subagent/i.test(mcpServer) || /^dsh_(run|status|stop|info)$/i.test(mcpTool)) {
            isDshSubagent = true;
            dshRole = String(innerArgs.role || innerArgs.role_id || '').trim().slice(0, 48);
            dshTask = String(innerArgs.task || '').replace(/\s+/g, ' ').trim().slice(0, 140);
          }
        } else if (isDshSubagent) {
          mcpTool = name;
          dshRole = String(args.role || args.role_id || '').trim().slice(0, 48);
          dshTask = String(args.task || '').replace(/\s+/g, ' ').trim().slice(0, 140);
        }
        if (name === 'run_command' || name.includes('command') || name.includes('bash')) {
          command = extractPrimaryCommand(args.CommandLine || args.command || args.cmd || '');
        }
        if (typeof args.toolSummary === 'string' && args.toolSummary.trim()) {
          toolSummary = args.toolSummary.trim();
        }
        const pathArg = args.Path || args.AbsolutePath || args.TargetFile || args.FilePath || args.DirectoryPath || '';
        if (typeof pathArg === 'string' && pathArg.trim()) {
          targetPath = pathArg.trim();
          if (/SKILL\.md$/i.test(targetPath)) {
            skillName = extractSkillName(targetPath);
          }
        }
        if (typeof args.query === 'string' && args.query.trim()) query = args.query.trim();
        else if (typeof args.Query === 'string' && args.Query.trim()) query = args.Query.trim();
        else if (typeof args.focus === 'string' && args.focus.trim()) toolSummary = args.focus.trim();
        else if (name === 'invoke_subagent' && typeof args.Role === 'string' && args.Role.trim()) {
          toolSummary = `${args.Role.trim()}${args.TypeName ? ` (${args.TypeName})` : ''}`;
        }
      } catch {}
      return {
        name,
        command,
        skillName,
        toolSummary,
        targetPath,
        query,
        mcpServer,
        mcpTool,
        isDshSubagent,
        dshRole,
        dshTask,
      };
    }
  }
  return null;
}

export function classifyToolCategory(tc) {
  if (!tc || !tc.name) return 'other';
  if (tc.isDshSubagent) return 'dshSubagent';
  const n = String(tc.mcpTool || tc.name).toLowerCase();
  if (/^dsh_(run|status|stop|info)$/.test(n)) return 'dshSubagent';
  if (['update_focus', 'update_steps', 'ask_question', 'list_plugin_accounts'].includes(n)) return 'housekeeping';
  if (n.includes('subagent') || n === 'send_message' || n === 'swarm' || n === 'run_workflow') return 'builtinSubagent';
  if (n === 'read_file' || n.includes('view_file') || n.includes('grep') || n.includes('find_by_name') || n.includes('list_dir') || n.includes('search_files')) return 'read';
  if (n === 'edit_file' || n === 'write_file' || n.includes('replace_file') || n.includes('write_to_file')) return 'edit';
  if (n === 'run_command' || n.includes('command') || n.includes('bash')) return 'command';
  if (n.includes('search_web') || n.includes('web_search') || n.includes('read_url')) return 'search';
  return 'other';
}

export function extractThoughtFromStepPayload(payloadBuf) {
  if (!payloadBuf) return { thought: '', reply: '', toolCallCount: 0 };
  try {
    const top = parsePbMap(Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf));
    const f20raw = top.get(20)?.[0];
    if (!Buffer.isBuffer(f20raw)) return { thought: '', reply: '', toolCallCount: 0 };
    const f20 = parsePbMap(f20raw);
    const readStr = fn => {
      const b = f20.get(fn)?.[0];
      if (!Buffer.isBuffer(b) || !b.length) return '';
      const txt = b.toString('utf8').trim();
      return txt;
    };
    const thought = readStr(3);
    const reply = readStr(8) || readStr(1) || readStr(2);
    const toolCallCount = Array.isArray(f20.get(7)) ? f20.get(7).length : 0;
    return { thought, reply, toolCallCount };
  } catch {
    return { thought: '', reply: '', toolCallCount: 0 };
  }
}

export function evaluateTurnCompletion({
  officialRunState = '',
  latest = null,
  runningChildCount = 0,
  runningDshCount = 0,
  waitingApproval = false,
} = {}) {
  const runState = String(officialRunState || '').trim();
  const pendingBgCount = Array.isArray(latest?.pendingBackgroundTasks) ? latest.pendingBackgroundTasks.length : 0;
  if (waitingApproval) {
    return { ready: false, busy: true, idleWithoutFinalReply: false, reason: 'waiting-approval', isCancelled: false, isFinalReply: false };
  }
  if (runState === 'RUN_STATE_RUNNING' || runState === 'RUN_STATE_CANCELLING') {
    return { ready: false, busy: true, idleWithoutFinalReply: false, reason: 'ls-running', isCancelled: false, isFinalReply: false };
  }
  if (latest?.hasRunning) {
    return { ready: false, busy: true, idleWithoutFinalReply: false, reason: 'step-running', isCancelled: false, isFinalReply: false };
  }
  if (pendingBgCount > 0) {
    return { ready: false, busy: true, idleWithoutFinalReply: false, reason: 'pending-bg-tasks', isCancelled: false, isFinalReply: false };
  }
  if (Number(runningChildCount) > 0) {
    return { ready: false, busy: true, idleWithoutFinalReply: false, reason: 'running-subagents', isCancelled: false, isFinalReply: false };
  }
  if (Number(runningDshCount) > 0) {
    return { ready: false, busy: true, idleWithoutFinalReply: false, reason: 'running-dsh', isCancelled: false, isFinalReply: false };
  }
  if (runState && runState !== 'RUN_STATE_IDLE') {
    return { ready: false, busy: true, idleWithoutFinalReply: false, reason: `ls-state:${runState}`, isCancelled: false, isFinalReply: false };
  }
  const isCancelled = latest?.lastStepStatus === 7;
  if (latest?.awaitingPlanner && latest.lastStepStatus !== 6 && latest.lastStepStatus !== 7) {
    return { ready: false, busy: true, idleWithoutFinalReply: false, reason: 'awaiting-planner', isCancelled: false, isFinalReply: false };
  }
  const isFinalReply = Boolean(latest?.isFinalReply);
  return {
    ready: isFinalReply,
    busy: false,
    idleWithoutFinalReply: !isFinalReply,
    reason: isCancelled ? 'cancelled' : (isFinalReply ? 'final-reply' : 'idle-no-final-reply'),
    isCancelled,
    isFinalReply,
  };
}

export function formatToolStepLabel(tc) {
  if (!tc || !tc.name) return { icon: '⚙', label: '调用工具', detail: '' };
  if (tc.isDshSubagent) {
    const tn = String(tc.mcpTool || tc.name).toLowerCase();
    if (tn.includes('dsh_run')) {
      return {
        icon: '🤖',
        label: tc.dshRole ? `派发 DSH 子代理 (${tc.dshRole})` : '派发 DSH 外部子代理',
        detail: tc.dshTask || '',
      };
    }
    if (tn.includes('dsh_status')) return { icon: '📡', label: '查询 DSH 子代理进度', detail: '' };
    if (tn.includes('dsh_info')) return { icon: 'ℹ️', label: '查询 DSH 子代理配置', detail: '' };
    if (tn.includes('dsh_stop')) return { icon: '🛑', label: '中止 DSH 子代理', detail: '' };
  }
  const n = tc.name.toLowerCase();
  const shortFile = tc.targetPath ? basename(tc.targetPath.replace(/\\/g, '/')) : '';
  if (n === 'read_file' || n.includes('view_file') || n.includes('read')) {
    return { icon: '📖', label: shortFile ? `读取文件 ${shortFile}` : '读取文件', detail: tc.toolSummary || shortFile };
  }
  if (n === 'edit_file' || n.includes('replace') || n.includes('multi_replace')) {
    return { icon: '✎', label: shortFile ? `修改文件 ${shortFile}` : '修改文件', detail: tc.toolSummary || shortFile };
  }
  if (n === 'write_file' || n.includes('write_to_file')) {
    return { icon: '📝', label: shortFile ? `写入文件 ${shortFile}` : '写入文件', detail: tc.toolSummary || shortFile };
  }
  if (n === 'run_command' || n.includes('command') || n.includes('bash')) {
    return { icon: '⚡', label: tc.toolSummary || (tc.command ? `运行命令 (${tc.command})` : '运行终端命令'), detail: tc.command || '' };
  }
  if (n.includes('search_web') || n.includes('web_search')) {
    return { icon: '🔍', label: tc.query ? `搜索网页：${tc.query.slice(0, 36)}` : '搜索网页', detail: tc.query || '' };
  }
  if (n.includes('grep') || n.includes('find') || n.includes('list_dir')) {
    return { icon: '🔎', label: tc.toolSummary || (shortFile ? `检索目录 ${shortFile}` : '检索代码库'), detail: shortFile || tc.query || '' };
  }
  if (n.includes('subagent') || n.includes('browser')) {
    return { icon: '🧩', label: tc.toolSummary || `内置子代理 (${tc.name})`, detail: '' };
  }
  if (n === 'call_mcp_tool' && tc.mcpTool) {
    return { icon: '🔌', label: `MCP 工具 ${tc.mcpTool}`, detail: tc.mcpServer || '' };
  }
  return { icon: '⚙', label: tc.toolSummary || `调用工具 ${tc.name}`, detail: shortFile || tc.command || '' };
}

function dateKeyLocal(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function roundUsd(v) {
  return Math.round((Number(v) || 0) * 10000) / 10000;
}

function roundSec(v) {
  return Math.round((Number(v) || 0) * 10) / 10;
}

export function roundQuotaPct(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

export function detectQuotaPoolKey(modelName, rawModelId = '') {
  const s = `${modelName || ''} ${rawModelId || ''}`.toLowerCase();
  if (/claude|opus|sonnet|haiku|anthropic|gpt|codex|openai|\bo[134](?:-|\b)|3p/.test(s)) return '3p';
  if (/gemini|gemma|google|palm|hydrogen|helium|carbon|neon|argon/.test(s)) return 'gemini';
  return 'gemini';
}

export function poolKeyFromGroupName(name) {
  const s = String(name || '').toLowerCase();
  if (/claude|gpt|3p|anthropic|openai/.test(s)) return '3p';
  if (/gemini|google|gemma/.test(s)) return 'gemini';
  return s.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'pool';
}

function isWeeklyWindow(w) {
  if (!w) return false;
  const k = `${w.window || ''} ${w.id || ''} ${w.label || ''}`.toLowerCase();
  return k.includes('week') || k.includes('周');
}

function parseIsoMs(iso) {
  const ms = Date.parse(String(iso || ''));
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function createEmptyLedger() {
  return { version: 1, updatedAt: 0, pools: {} };
}

function addToNumericMap(mapObj, key, delta) {
  const v = Number(delta) || 0;
  if (!key || v <= 0) return;
  mapObj[key] = roundQuotaPct((Number(mapObj[key]) || 0) + v);
}

function sumNumericMap(mapObj) {
  let sum = 0;
  for (const v of Object.values(mapObj || {})) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) sum += n;
  }
  return sum;
}

function getDefaultQuotaLedgerPath() {
  return join(homedir(), '.gemini', 'config', 'agy-beautify', 'quota-ledger.json');
}

function makeReqDedupSig(req) {
  if (!req || !req.atMs) return '';
  const fam = normalizeModelFamily(req.modelDisplayName || req.rawModelId);
  return `${req.atMs}|${fam}|${req.uncachedIn || 0}|${req.cachedIn || 0}|${req.totalOut || 0}`;
}

export function parseQuotaGroups(data) {
  const rawGroups = data?.response?.groups ?? data?.groups ?? [];
  const winRank = w => {
    const k = String(w || '').toLowerCase();
    if (k.includes('5h') || k.includes('five')) return 0;
    if (k.includes('day') || k.includes('24h')) return 1;
    if (k.includes('week')) return 2;
    return 3;
  };
  return (Array.isArray(rawGroups) ? rawGroups : []).map(g => {
    const rawList = Array.isArray(g.buckets)
      ? g.buckets
      : Array.isArray(g.quotaWindows)
        ? g.quotaWindows
        : Array.isArray(g.windows)
          ? g.windows
          : [];
    const windows = rawList
      .map(w => ({
        id: w.bucketId || w.id || '',
        window: w.window || w.windowType || '',
        label: w.window === '5h'
          ? '5 小时'
          : w.window === 'weekly'
            ? '周额度'
            : (w.displayName || w.label || w.window || w.windowType || '窗口'),
        remainingFraction: typeof w.remainingFraction === 'number' ? w.remainingFraction : null,
        resetTime: typeof w.resetTime === 'string' ? w.resetTime : '',
      }))
      .sort((a, b) => winRank(a.window || a.id) - winRank(b.window || b.id));
    const primary = windows.find(w => typeof w.remainingFraction === 'number') || windows[0] || null;
    const soonestReset = windows
      .map(w => ({ ts: Date.parse(w.resetTime || ''), iso: w.resetTime }))
      .filter(x => Number.isFinite(x.ts) && x.ts > 0)
      .sort((a, b) => a.ts - b.ts)[0]?.iso || '';
    return {
      name: g.displayName || g.groupName || g.id || 'Model Pool',
      remainingFraction: typeof g.remainingFraction === 'number' ? g.remainingFraction : (primary?.remainingFraction ?? null),
      resetTime: g.resetTime || primary?.resetTime || soonestReset || '',
      windows,
    };
  });
}

export function createTelemetryEngine(opts = {}) {
  const hasCustomDirs = Object.prototype.hasOwnProperty.call(opts, 'conversationDirs');
  const conversationDirs = opts.conversationDirs || getConversationDirs();
  const ledgerPath = opts.ledgerPath === null
    ? null
    : (typeof opts.ledgerPath === 'string' && opts.ledgerPath.trim()
      ? opts.ledgerPath.trim()
      : (hasCustomDirs ? null : getDefaultQuotaLedgerPath()));
  const fileCache = new Map();
  let quotaCache = { groups: [], fetchedAt: 0 };
  let quotaStatus = { ok: true, fetchedAt: 0, error: '', stale: false };

  const loadQuotaLedger = () => {
    if (!ledgerPath || !existsSync(ledgerPath)) return createEmptyLedger();
    try {
      const raw = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      if (raw && typeof raw === 'object' && raw.pools && typeof raw.pools === 'object') {
        return {
          version: 1,
          updatedAt: Number(raw.updatedAt) || 0,
          pools: raw.pools,
        };
      }
    } catch {}
    return createEmptyLedger();
  };

  let quotaLedger = loadQuotaLedger();
  const attributedReqKeysByPool = new Map();

  const saveQuotaLedger = () => {
    if (!ledgerPath) return false;
    const json = JSON.stringify(quotaLedger, null, 2);
    const tmpPath = `${ledgerPath}.tmp-${process.pid}`;
    try {
      mkdirSync(dirname(ledgerPath), { recursive: true });
      writeFileSync(tmpPath, json, 'utf8');
      renameSync(tmpPath, ledgerPath);
      return true;
    } catch {
      try {
        writeFileSync(ledgerPath, json, 'utf8');
        try { unlinkSync(tmpPath); } catch {}
        return true;
      } catch {
        try { unlinkSync(tmpPath); } catch {}
        return false;
      }
    }
  };

  const resetQuotaLedger = () => {
    quotaLedger = createEmptyLedger();
    attributedReqKeysByPool.clear();
    return saveQuotaLedger();
  };

  const listSortedDbEntries = () => {
    const out = [];
    for (const dir of conversationDirs) {
      const appName = detectAppNameFromDir(dir);
      let entries;
      try { entries = readdirSync(dir); } catch { continue; }
      for (const file of entries) {
        if (!file.endsWith('.db')) continue;
        const dbPath = join(dir, file);
        const st = statSync(dbPath, { throwIfNoEntry: false });
        if (!st?.isFile()) continue;
        const createdMs = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
        out.push({ dbPath, appName, createdMs, mtimeMs: st.mtimeMs || 0 });
      }
    }
    return out.sort((a, b) => (a.createdMs - b.createdMs) || (a.mtimeMs - b.mtimeMs) || a.dbPath.localeCompare(b.dbPath));
  };

  const ensurePoolCycle = (poolKey, poolName, weeklyWin, nowMs) => {
    if (!quotaLedger.pools[poolKey]) {
      quotaLedger.pools[poolKey] = {
        name: poolName || poolKey,
        activeCycleId: '',
        cycles: {},
      };
    }
    const pool = quotaLedger.pools[poolKey];
    if (poolName) pool.name = poolName;
    const resetTime = typeof weeklyWin.resetTime === 'string' ? weeklyWin.resetTime : '';
    const resetMs = parseIsoMs(resetTime);
    const rem = Number(weeklyWin.remainingFraction);
    const active = pool.activeCycleId ? pool.cycles[pool.activeCycleId] : null;

    let sameCycle = false;
    if (active) {
      const prevResetMs = parseIsoMs(active.resetTime);
      const prevRem = typeof active.lastRemainingFraction === 'number' ? active.lastRemainingFraction : null;
      const resetAdvanced = prevResetMs > 0 && resetMs > 0 && (resetMs - prevResetMs) > 6 * 3600_000;
      const resetRebounded = prevRem !== null && Number.isFinite(rem) && (rem - prevRem) > 0.05;
      const sameReset = prevResetMs > 0 && resetMs > 0 && Math.abs(resetMs - prevResetMs) <= 10 * 60_000;
      const bothEmptyReset = !prevResetMs && !resetMs;
      sameCycle = !resetAdvanced && !resetRebounded && (sameReset || bothEmptyReset);
    }

    if (sameCycle && active) {
      return { pool, cycle: active, isNew: false };
    }

    const cycleEndMs = resetMs > 0 ? resetMs : nowMs + 7 * 86400_000;
    const cycleStartMs = cycleEndMs - 7 * 86400_000;
    const cycleId = `${poolKey}:${resetTime || dateKeyLocal(nowMs)}`;
    const cycle = {
      resetTime,
      cycleStartMs,
      cycleEndMs,
      firstSeenAt: nowMs,
      lastSeenAt: nowMs,
      lastRemainingFraction: Number.isFinite(rem) ? rem : null,
      lastAttributedAtMs: nowMs,
      unattributedPct: 0,
      measuredByConv: {},
      measuredByDay: {},
    };
    pool.cycles[cycleId] = cycle;
    pool.activeCycleId = cycleId;
    attributedReqKeysByPool.delete(poolKey);

    // Keep at most 8 cycles per pool
    const ids = Object.keys(pool.cycles).sort((a, b) => (pool.cycles[b].firstSeenAt || 0) - (pool.cycles[a].firstSeenAt || 0));
    for (const staleId of ids.slice(8)) delete pool.cycles[staleId];

    return { pool, cycle, isNew: true };
  };

  const collectPoolRequestsSince = (poolKey, minAtMs) => {
    const out = [];
    const seenReqSigs = new Map();
    for (const entry of listSortedDbEntries()) {
      const snap = inspectDbFile(entry.dbPath);
      if (!snap || !snap.requests?.length) continue;
      for (const req of snap.requests) {
        if (!req.atMs || req.atMs < minAtMs) continue;
        if (detectQuotaPoolKey(req.modelDisplayName, req.rawModelId) !== poolKey) continue;
        const totalTokens = (req.uncachedIn || 0) + (req.cachedIn || 0) + (req.totalOut || 0);
        if (totalTokens <= 0) continue;
        const reqSig = makeReqDedupSig(req);
        if (reqSig) {
          const owner = seenReqSigs.get(reqSig);
          if (owner && owner !== snap.conversationId) continue;
          if (!owner) seenReqSigs.set(reqSig, snap.conversationId);
        }
        const cost = estimateRequestCostUsd(req);
        const weight = cost.totalUsd > 0 ? cost.totalUsd : (totalTokens / 1e6);
        out.push({
          reqKey: `${snap.conversationId}:${req.idx}`,
          convId: snap.conversationId,
          dateKey: dateKeyLocal(req.atMs),
          atMs: req.atMs,
          poolKey,
          weight,
        });
      }
    }
    return out;
  };

  const recordQuotaSnapshot = (groups, nowMs = Date.now()) => {
    if (!Array.isArray(groups) || !groups.length) return { changed: false, deltas: [] };
    let changed = false;
    const deltas = [];

    for (const g of groups) {
      const weeklyWin = (Array.isArray(g?.windows) ? g.windows : []).find(
        w => isWeeklyWindow(w) && typeof w.remainingFraction === 'number',
      );
      if (!weeklyWin) continue;
      const poolKey = poolKeyFromGroupName(g.name);
      const currRem = Math.max(0, Math.min(1, Number(weeklyWin.remainingFraction)));
      const { cycle, isNew } = ensurePoolCycle(poolKey, g.name, weeklyWin, nowMs);

      if (isNew) {
        const baselineSet = new Set();
        const baselineReqs = collectPoolRequestsSince(poolKey, cycle.cycleStartMs || 0);
        for (const r of baselineReqs) baselineSet.add(r.reqKey);
        attributedReqKeysByPool.set(poolKey, baselineSet);
        changed = true;
        continue;
      }

      const prevRem = typeof cycle.lastRemainingFraction === 'number' ? cycle.lastRemainingFraction : currRem;
      const deltaPct = (prevRem - currRem) * 100;

      if (deltaPct > 0.0001) {
        const seenSet = attributedReqKeysByPool.get(poolKey) || new Set();
        const minAtMs = Math.max(cycle.cycleStartMs || 0, (cycle.lastAttributedAtMs || cycle.firstSeenAt || nowMs) - 10_000);
        const candidates = collectPoolRequestsSince(poolKey, minAtMs)
          .filter(r => !seenSet.has(r.reqKey));
        const totalWeight = candidates.reduce((acc, r) => acc + r.weight, 0);

        if (totalWeight > 0) {
          let maxAtMs = cycle.lastAttributedAtMs || 0;
          for (const r of candidates) {
            const share = deltaPct * (r.weight / totalWeight);
            addToNumericMap(cycle.measuredByConv, r.convId, share);
            addToNumericMap(cycle.measuredByDay, r.dateKey, share);
            seenSet.add(r.reqKey);
            if (r.atMs > maxAtMs) maxAtMs = r.atMs;
          }
          if (seenSet.size > 4000) {
            const trimmed = [...seenSet].slice(-2000);
            attributedReqKeysByPool.set(poolKey, new Set(trimmed));
          } else {
            attributedReqKeysByPool.set(poolKey, seenSet);
          }
          cycle.lastAttributedAtMs = Math.max(cycle.lastAttributedAtMs || 0, maxAtMs);
        } else {
          cycle.unattributedPct = roundQuotaPct((Number(cycle.unattributedPct) || 0) + deltaPct);
          addToNumericMap(cycle.measuredByDay, dateKeyLocal(nowMs), deltaPct);
          cycle.lastAttributedAtMs = nowMs;
        }

        cycle.lastRemainingFraction = currRem;
        cycle.lastSeenAt = nowMs;
        changed = true;
        deltas.push({ poolKey, deltaPct: roundQuotaPct(deltaPct), matchedRequests: candidates.length });
      } else if (currRem > prevRem) {
        cycle.lastRemainingFraction = currRem;
        cycle.lastSeenAt = nowMs;
        changed = true;
      }
    }

    if (changed) {
      quotaLedger.updatedAt = nowMs;
      saveQuotaLedger();
    }
    return { changed, deltas };
  };

  const buildWeeklyQuotaSummary = (allPoolRequests, groups = quotaCache.groups, nowMs = Date.now()) => {
    const todayKey = dateKeyLocal(nowMs);
    const liveWeeklyByKey = new Map();
    for (const g of Array.isArray(groups) ? groups : []) {
      const weeklyWin = (Array.isArray(g?.windows) ? g.windows : []).find(
        w => isWeeklyWindow(w) && typeof w.remainingFraction === 'number',
      );
      if (!weeklyWin) continue;
      liveWeeklyByKey.set(poolKeyFromGroupName(g.name), { group: g, weeklyWin });
    }

    const poolKeys = new Set([...liveWeeklyByKey.keys(), ...Object.keys(quotaLedger.pools || {})]);
    const pools = [];
    const byConv = {};
    const byDay = {};

    const ensureEntry = (mapObj, key) => {
      if (!mapObj[key]) {
        mapObj[key] = { totalPct: 0, measuredPct: 0, estimatedPct: 0, byPool: {} };
      }
      return mapObj[key];
    };

    const addPoolShare = (targetMap, entityKey, poolKey, poolName, measuredPct, estimatedPct) => {
      const m = Number(measuredPct) || 0;
      const e = Number(estimatedPct) || 0;
      if (m <= 0 && e <= 0) return;
      const entry = ensureEntry(targetMap, entityKey);
      entry.measuredPct = roundQuotaPct(entry.measuredPct + m);
      entry.estimatedPct = roundQuotaPct(entry.estimatedPct + e);
      entry.totalPct = roundQuotaPct(entry.measuredPct + entry.estimatedPct);
      const prevPool = entry.byPool[poolKey] || { name: poolName, totalPct: 0, measuredPct: 0, estimatedPct: 0 };
      prevPool.measuredPct = roundQuotaPct(prevPool.measuredPct + m);
      prevPool.estimatedPct = roundQuotaPct(prevPool.estimatedPct + e);
      prevPool.totalPct = roundQuotaPct(prevPool.measuredPct + prevPool.estimatedPct);
      entry.byPool[poolKey] = prevPool;
    };

    for (const poolKey of poolKeys) {
      const live = liveWeeklyByKey.get(poolKey);
      const ledgerPool = quotaLedger.pools?.[poolKey];
      const activeCycle = ledgerPool?.activeCycleId ? ledgerPool.cycles?.[ledgerPool.activeCycleId] : null;
      const poolName = live?.group?.name || ledgerPool?.name || poolKey;
      const resetTime = live?.weeklyWin?.resetTime || activeCycle?.resetTime || '';
      const resetMs = parseIsoMs(resetTime);
      const cycleEndMs = resetMs > 0 ? resetMs : (activeCycle?.cycleEndMs || (nowMs + 7 * 86400_000));
      const cycleStartMs = cycleEndMs - 7 * 86400_000;

      const remFrac = live?.weeklyWin
        ? Math.max(0, Math.min(1, Number(live.weeklyWin.remainingFraction)))
        : (typeof activeCycle?.lastRemainingFraction === 'number' ? activeCycle.lastRemainingFraction : null);
      if (remFrac === null) continue;

      const remainingPct = roundQuotaPct(remFrac * 100);
      const usedPct = roundQuotaPct(Math.max(0, 100 - remainingPct));

      const measuredByConv = activeCycle?.measuredByConv || {};
      const measuredByDay = activeCycle?.measuredByDay || {};
      const measuredSum = sumNumericMap(measuredByConv) + (Number(activeCycle?.unattributedPct) || 0);
      const measuredTotalPct = roundQuotaPct(Math.min(usedPct, measuredSum));
      const estimatedResidualPct = roundQuotaPct(Math.max(0, usedPct - measuredSum));

      const convWeights = new Map();
      const dayWeights = new Map();
      let totalWeight = 0;
      if (estimatedResidualPct > 0.0001) {
        for (const r of allPoolRequests) {
          if (r.poolKey !== poolKey) continue;
          if (r.atMs < cycleStartMs || r.atMs > cycleEndMs + 86400_000) continue;
          if (r.weight <= 0) continue;
          totalWeight += r.weight;
          convWeights.set(r.convId, (convWeights.get(r.convId) || 0) + r.weight);
          dayWeights.set(r.dateKey, (dayWeights.get(r.dateKey) || 0) + r.weight);
        }
      }

      const estimatedByConv = {};
      const estimatedByDay = {};
      if (estimatedResidualPct > 0.0001 && totalWeight > 0) {
        for (const [cid, w] of convWeights.entries()) {
          estimatedByConv[cid] = roundQuotaPct(estimatedResidualPct * (w / totalWeight));
        }
        for (const [dk, w] of dayWeights.entries()) {
          estimatedByDay[dk] = roundQuotaPct(estimatedResidualPct * (w / totalWeight));
        }
      }

      const allConvIds = new Set([...Object.keys(measuredByConv), ...Object.keys(estimatedByConv)]);
      for (const cid of allConvIds) {
        addPoolShare(byConv, cid, poolKey, poolName, measuredByConv[cid] || 0, estimatedByConv[cid] || 0);
      }
      const allDayKeys = new Set([...Object.keys(measuredByDay), ...Object.keys(estimatedByDay)]);
      for (const dk of allDayKeys) {
        addPoolShare(byDay, dk, poolKey, poolName, measuredByDay[dk] || 0, estimatedByDay[dk] || 0);
      }

      const todayMeasuredPct = roundQuotaPct(Number(measuredByDay[todayKey]) || 0);
      const todayEstimatedPct = roundQuotaPct(Number(estimatedByDay[todayKey]) || 0);
      const todayUsedPct = roundQuotaPct(todayMeasuredPct + todayEstimatedPct);

      pools.push({
        poolKey,
        name: poolName,
        remainingPct,
        usedPct,
        resetTime,
        cycleStartMs,
        cycleEndMs,
        measuredPct: measuredTotalPct,
        estimatedPct: estimatedResidualPct,
        unattributedPct: roundQuotaPct(Number(activeCycle?.unattributedPct) || 0),
        todayUsedPct,
        todayMeasuredPct,
        todayEstimatedPct,
      });
    }

    const todayEntry = byDay[todayKey] || { totalPct: 0, measuredPct: 0, estimatedPct: 0, byPool: {} };
    return {
      updatedAt: nowMs,
      todayKey,
      hasLedger: Boolean(ledgerPath),
      todayUsedPct: roundQuotaPct(todayEntry.totalPct),
      todayMeasuredPct: roundQuotaPct(todayEntry.measuredPct),
      todayEstimatedPct: roundQuotaPct(todayEntry.estimatedPct),
      todayByPool: pools.map(p => ({
        poolKey: p.poolKey,
        name: p.name,
        todayUsedPct: p.todayUsedPct,
        todayMeasuredPct: p.todayMeasuredPct,
        todayEstimatedPct: p.todayEstimatedPct,
        usedPct: p.usedPct,
        remainingPct: p.remainingPct,
        resetTime: p.resetTime,
      })),
      pools,
      byDay,
      byConv,
    };
  };

  let convMetaCache = { map: new Map(), at: 0 };
  const readConversationMeta = (force = false) => {
    const now = Date.now();
    if (!force && convMetaCache.at && now - convMetaCache.at < 3000) return convMetaCache.map;
    const meta = new Map();
    if (!DatabaseSync) return meta;
    for (const dir of conversationDirs) {
      const sumPath = join(dirname(dir), 'conversation_summaries.db');
      if (!existsSync(sumPath)) continue;
      let db;
      try {
        db = new DatabaseSync(sumPath, { readOnly: true });
        let rows;
        try {
          rows = db.prepare('SELECT conversation_id, title, preview, step_count, workspace_uris, project_id FROM conversation_summaries').all();
        } catch {
          rows = db.prepare('SELECT conversation_id, title, preview, step_count, workspace_uris FROM conversation_summaries').all();
        }
        for (const row of rows) {
          if (!row?.conversation_id) continue;
          const id = String(row.conversation_id);
          const wsInfo = parseWorkspaceInfo(row.workspace_uris);
          meta.set(id, {
            title: String(row.title || row.preview || '').trim(),
            workspace: wsInfo.label,
            workspaceParentLabel: wsInfo.parentLabel,
            workspacePath: wsInfo.pathHint,
            projectId: String(row.project_id || '').trim(),
            stepCount: Number(row.step_count) || 0,
          });
        }
      } catch {}
      finally { try { db?.close(); } catch {} }
    }
    convMetaCache = { map: meta, at: now };
    return meta;
  };

  const getConversationMeta = conversationId => {
    const cid = String(conversationId || '').trim();
    if (!cid) return null;
    const m = readConversationMeta().get(cid);
    if (!m) return null;
    return { id: cid, ...m };
  };

  const listRecentConversations = (limit = 15) => {
    const metaMap = readConversationMeta();
    const seen = new Map();
    for (const dir of conversationDirs) {
      let entries;
      try { entries = readdirSync(dir); } catch { continue; }
      for (const file of entries) {
        if (!file.endsWith('.db')) continue;
        const p = join(dir, file);
        const st = statSync(p, { throwIfNoEntry: false });
        if (!st?.isFile()) continue;
        const walSt = statSync(p + '-wal', { throwIfNoEntry: false });
        const updatedAtMs = Math.max(st.mtimeMs || 0, walSt?.mtimeMs || 0);
        const id = basename(file, '.db');
        const prev = seen.get(id);
        if (!prev || updatedAtMs > prev.updatedAtMs) {
          const meta = metaMap.get(id);
          seen.set(id, {
            id,
            title: meta?.title || '',
            workspace: meta?.workspace || '全局对话',
            workspaceParentLabel: meta?.workspaceParentLabel || meta?.workspace || '全局对话',
            workspacePath: meta?.workspacePath || '',
            projectId: meta?.projectId || '',
            stepCount: meta?.stepCount || 0,
            updatedAtMs,
          });
        }
      }
    }
    return [...seen.values()]
      .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
      .slice(0, Math.max(1, Number(limit) || 15));
  };

  const resolveDb = (conversationId, allowLatest = true) => {
    if (conversationId && /^[0-9a-zA-Z_-]+$/.test(conversationId)) {
      for (const dir of conversationDirs) {
        const p = join(dir, `${conversationId}.db`);
        if (statSync(p, { throwIfNoEntry: false })?.isFile()) return p;
      }
    }
    if (!allowLatest) return null;
    let best = null;
    let bestMtime = -1;
    for (const dir of conversationDirs) {
      let entries;
      try { entries = readdirSync(dir); } catch { continue; }
      for (const file of entries) {
        if (!file.endsWith('.db')) continue;
        const p = join(dir, file);
        const st = statSync(p, { throwIfNoEntry: false });
        if (st && st.mtimeMs > bestMtime) {
          bestMtime = st.mtimeMs;
          best = p;
        }
      }
    }
    return best;
  };

  const inspectDbFile = dbPath => {
    if (!DatabaseSync) return null;
    const st = statSync(dbPath, { throwIfNoEntry: false });
    if (!st) return null;
    const walSt = statSync(dbPath + '-wal', { throwIfNoEntry: false });
    const sig = `${st.mtimeMs}:${st.size}:${walSt?.mtimeMs || 0}:${walSt?.size || 0}`;
    const hit = fileCache.get(dbPath);
    if (hit && hit.sig === sig) return hit.data;

    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      const stepTimeByIdx = new Map();
      const toolEvents = [];
      let lastStepMs = st.mtimeMs;
      let totalSteps = 0;
      let userTurns = 0;
      let plannerStepSec = 0;
      const completedCompacts = [];
      let pendingCompactCount = 0;
      let lastUserStepIdx = -1;
      let lastUserStepMs = 0;

      try {
        const stmt = db.prepare(
          'SELECT idx, step_type, status, metadata, CASE WHEN step_type = 23 AND status = 3 THEN step_payload ELSE NULL END AS compact_payload FROM steps',
        );
        for (const s of stmt.all()) {
          totalSteps++;
          const { startMs, endMs, durationSec, map } = readStepTimestamps(s.metadata);
          const atMs = endMs || startMs || 0;
          if (s.step_type === 14) {
            userTurns++;
            if (Number(s.idx) > lastUserStepIdx) {
              lastUserStepIdx = Number(s.idx);
              lastUserStepMs = atMs || lastStepMs;
            }
          }
          if (s.step_type === 23) {
            if (s.status === 3) {
              completedCompacts.push({
                idx: Number(s.idx) || 0,
                metadata: s.metadata || null,
                payload: s.compact_payload || null,
              });
            } else if (s.status === 1 || s.status === 2) {
              pendingCompactCount++;
            }
          }
          if (atMs > 0) {
            stepTimeByIdx.set(s.idx, atMs);
            if (atMs > lastStepMs) lastStepMs = atMs;
          }
          if (s.step_type === 15 && durationSec > 0) {
            plannerStepSec += durationSec;
          }
          if (s.step_type === 132 || map) {
            const tc = extractToolCallFromMeta(map);
            if (tc) {
              const category = classifyToolCategory(tc);
              const fmt = formatToolStepLabel(tc);
              const effectiveName = tc.mcpTool || tc.name;
              toolEvents.push({
                idx: Number(s.idx) || 0,
                stepStatus: Number(s.status) || 0,
                name: tc.name,
                effectiveName,
                category,
                icon: fmt.icon,
                label: fmt.label,
                detail: fmt.detail,
                command: tc.command,
                skillName: tc.skillName,
                isDshSubagent: Boolean(tc.isDshSubagent),
                isDshRun: Boolean(tc.isDshSubagent && /dsh_run/i.test(effectiveName) && Number(s.status) !== 7),
                dshRole: tc.dshRole || '',
                dshTask: tc.dshTask || '',
                atMs: atMs || lastStepMs || st.mtimeMs,
                durationSec,
              });
            }
          }
        }
      } catch {}

      // Extract live turn chain-of-thought & running tool activity (only scans current turn tail)
      let activity = {
        running: false,
        phase: 'idle',
        startedAtMs: 0,
        lastActivityMs: walSt?.mtimeMs || lastStepMs || st.mtimeMs,
        thoughtText: '',
        thoughtSteps: [],
        turnKey: '',
        thoughtCount: 0,
        activeTool: null,
        recentSteps: [],
        turnStepCount: 0,
      };
      try {
        if (lastUserStepIdx >= 0) {
          const turnRows = db.prepare(
            'SELECT idx, step_type, status, metadata, CASE WHEN step_type = 15 THEN step_payload ELSE NULL END AS thought_payload FROM steps WHERE idx > ? ORDER BY idx ASC',
          ).all(lastUserStepIdx);
          let hasRunning = false;
          let runningStep = null;
          let latestThought = '';
          let thoughtCount = 0;
          const thoughtSteps = [];
          let latestReply = '';
          let turnStartMs = lastUserStepMs || 0;
          let latestActMs = walSt?.mtimeMs || st.mtimeMs;
          const stepItems = [];

          for (const tr of turnRows) {
            const ts = readStepTimestamps(tr.metadata);
            const tMs = ts.endMs || ts.startMs || 0;
            if (!turnStartMs && ts.startMs) turnStartMs = ts.startMs;
            if (tMs > latestActMs) latestActMs = tMs;
            const isRun = tr.status === 2 || tr.status === 1;
            if (isRun) {
              hasRunning = true;
              runningStep = tr;
            }
            if (tr.step_type === 15) {
              const { thought, reply } = extractThoughtFromStepPayload(tr.thought_payload);
              if (thought) {
                thoughtCount++;
                const cleanTh = thought.replace(/\r\n/g, '\n').trim();
                latestThought = cleanTh;
                thoughtSteps.push({ idx: tr.idx, seq: thoughtCount, text: cleanTh.slice(0, 20000) });
              }
              if (reply) latestReply = reply;
            } else if (tr.step_type === 132) {
              const tc = extractToolCallFromMeta(ts.map);
              if (tc && tc.name !== 'update_focus' && tc.name !== 'update_steps') {
                const fmt = formatToolStepLabel(tc);
                stepItems.push({
                  idx: tr.idx,
                  kind: 'tool',
                  name: tc.name,
                  icon: fmt.icon,
                  label: fmt.label,
                  detail: fmt.detail,
                  status: isRun ? 'running' : 'done',
                });
              }
            }
          }

          let phase = 'idle';
          let activeTool = null;
          if (hasRunning && runningStep) {
            if (runningStep.step_type === 132) {
              phase = 'tool';
              const ts = readStepTimestamps(runningStep.metadata);
              const tc = extractToolCallFromMeta(ts.map);
              const fmt = formatToolStepLabel(tc);
              activeTool = { name: tc?.name || 'tool', icon: fmt.icon, label: fmt.label, detail: fmt.detail };
            } else if (runningStep.step_type === 15) {
              const { reply } = extractThoughtFromStepPayload(runningStep.thought_payload);
              phase = reply ? 'responding' : 'thinking';
            } else {
              phase = 'thinking';
            }
          } else if (turnRows.length === 0 && lastUserStepMs > 0 && Date.now() - lastUserStepMs < 120_000) {
            // User just submitted a turn and language_server hasn't persisted step 15 yet
            hasRunning = true;
            phase = 'connecting';
          }

          const fullLatestThought = latestThought ? latestThought.replace(/\r\n/g, '\n').trim() : '';
          activity = {
            running: hasRunning,
            phase,
            startedAtMs: turnStartMs || lastStepMs || st.mtimeMs,
            lastActivityMs: latestActMs,
            thoughtText: fullLatestThought.slice(0, 32000),
            thoughtTruncated: fullLatestThought.length > 32000,
            thoughtLength: fullLatestThought.length,
            thoughtSteps: thoughtSteps.slice(-12),
            turnKey: `${lastUserStepIdx}:${turnStartMs || 0}`,
            thoughtCount,
            hasReply: Boolean(latestReply),
            activeTool,
            recentSteps: stepItems.slice(-5),
            turnStepCount: turnRows.length,
          };
        }
      } catch {}

      const parsed = [];
      for (const row of genRows) {
        const item = parseGenMetadataRow(row.idx, row.data);
        if (!item) continue;
        let atMs = 0;
        for (const si of item.stepIndices) {
          const ms = stepTimeByIdx.get(si);
          if (ms && ms > atMs) atMs = ms;
        }
        item.atMs = atMs || lastStepMs || st.mtimeMs;
        parsed.push(item);
      }

      const lastWithContext = [...parsed].reverse().find(r => r.contextTokens > 0) || parsed[parsed.length - 1] || null;
      const firstWithContext = parsed.find(r => r.contextTokens > 0) || null;
      // Prefer the latest substantial decode step (>=80 tok & >=1.0s stream) so short tool-call steps never flash noisy speed
      const revParsed = [...parsed].reverse();
      const lastWithSpeed = revParsed.find(r => r.speed !== null && r.totalOut >= 80 && (r.streaming || 0) >= 1.0)
        || revParsed.find(r => r.speed !== null)
        || null;
      const maxContext = lastWithContext?.maxContextTokens || 200_000;
      const rawUsedContext = lastWithContext ? (lastWithContext.contextTokens + lastWithContext.replyTokens) : 0;
      const lastGenMaxStep = lastWithContext?.stepIndices?.length ? Math.max(...lastWithContext.stepIndices) : -1;

      // Detect if a /compact checkpoint (step_type=23, status=3) just completed AFTER the last LLM generation!
      // Antigravity does not write a new gen_metadata row until the user sends the next turn, so without this
      // the UI stays stuck showing the pre-compaction context percentage until the next message.
      const latestCompact = completedCompacts.length
        ? completedCompacts.reduce((a, b) => (b.idx > a.idx ? b : a))
        : null;
      let compacted = false;
      let usedContext = rawUsedContext;
      let uncachedIn = lastWithContext?.uncachedIn || 0;
      let cachedIn = lastWithContext?.cachedIn || 0;
      let replyTokens = lastWithContext?.replyTokens || 0;
      let thinkTokens = lastWithContext?.thinkTokens || 0;
      let cacheHitPct = lastWithContext?.contextTokens > 0
        ? Math.round((lastWithContext.cachedIn / lastWithContext.contextTokens) * 100)
        : null;

      if (latestCompact && latestCompact.idx > lastGenMaxStep) {
        // Learn exact system-prompt baseline from any earlier completed compact + next gen_metadata pair if present
        let learnedBaseTokens = 0;
        for (let ci = completedCompacts.length - 1; ci >= 0; ci--) {
          const prevCp = completedCompacts[ci];
          if (prevCp.idx >= latestCompact.idx) continue;
          const afterGen = parsed.find(g => g.contextTokens > 0 && g.stepIndices.length && Math.min(...g.stepIndices) > prevCp.idx);
          if (afterGen) {
            const prevTok = parseCompactStepTokens(prevCp.metadata, prevCp.payload);
            const base = afterGen.contextTokens - prevTok.summaryTokens - prevTok.extraTokens;
            if (base >= 4_000 && base <= maxContext * 0.35) {
              learnedBaseTokens = base;
              break;
            }
          }
        }
        compacted = true;
        usedContext = estimatePostCompactContext({
          firstGenCtx: firstWithContext?.contextTokens || 0,
          learnedBaseTokens,
          maxContext,
          prevUsedContext: rawUsedContext,
          compactMetaBuf: latestCompact.metadata,
          compactPayloadBuf: latestCompact.payload,
        });
        uncachedIn = usedContext;
        cachedIn = 0;
        replyTokens = 0;
        thinkTokens = 0;
        cacheHitPct = null;
      }

      let sessionTokens = 0;
      let sessionCostUsd = 0;
      for (const req of parsed) {
        const total = (req.uncachedIn || 0) + (req.cachedIn || 0) + (req.totalOut || 0);
        if (total <= 0) continue;
        sessionTokens += total;
        sessionCostUsd += estimateRequestCostUsd(req).totalUsd;
      }

      const data = {
        conversationId: basename(dbPath, '.db'),
        requestCount: parsed.length,
        totalSteps,
        userTurns,
        plannerStepSec,
        lastUpdatedMs: lastStepMs,
        modelName: lastWithContext?.modelDisplayName || '',
        usedContext,
        maxContext,
        contextPct: maxContext > 0 ? Math.min(100, Math.round((usedContext / maxContext) * 1000) / 10) : 0,
        compacted,
        completedCompactCount: completedCompacts.length,
        hasPendingCompact: pendingCompactCount > 0,
        lastCompactStepIdx: latestCompact?.idx ?? -1,
        uncachedIn,
        cachedIn,
        replyTokens,
        thinkTokens,
        sessionTokens,
        sessionCostUsd: roundUsd(sessionCostUsd),
        cacheHitPct,
        speedTokPerSec: lastWithSpeed?.speed ?? null,
        activity,
        requests: parsed,
        toolEvents,
      };
      fileCache.set(dbPath, { sig, data });
      return data;
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch {}
    }
  };

  const getConversationMetrics = conversationId => {
    const cid = String(conversationId || '').trim();
    const dbPath = cid ? resolveDb(cid, false) : null;
    if (!dbPath) {
      return {
        conversationId: cid,
        requestCount: 0,
        modelName: '',
        usedContext: 0,
        maxContext: 200_000,
        contextPct: 0,
        compacted: false,
        completedCompactCount: 0,
        hasPendingCompact: false,
        lastCompactStepIdx: -1,
        uncachedIn: 0,
        cachedIn: 0,
        replyTokens: 0,
        thinkTokens: 0,
        sessionTokens: 0,
        sessionCostUsd: 0,
        cacheHitPct: null,
        speedTokPerSec: null,
      };
    }
    const snap = inspectDbFile(dbPath);
    if (!snap) return null;
    const { requests: _r, toolEvents: _t, ...summary } = snap;
    return summary;
  };

  const getConversationAttribution = (conversationId, { allowLatest = false } = {}) => {
    const cid = String(conversationId || '').trim();
    const dbPath = cid ? resolveDb(cid, allowLatest) : null;
    if (!dbPath) return null;
    const snap = inspectDbFile(dbPath);
    if (!snap) return null;
    const metaMap = readConversationMeta();
    const meta = metaMap.get(snap.conversationId);

    let totalTokens = 0;
    let uncachedIn = 0;
    let cachedIn = 0;
    let totalOut = 0;
    let thinkTokens = 0;
    let replyTokens = 0;
    let costUsd = 0;
    let savedUsd = 0;
    let activeSec = 0;
    let speedOutSum = 0;
    let speedStreamSum = 0;
    let ttftSum = 0;
    let ttftCnt = 0;

    for (const req of snap.requests || []) {
      const total = req.uncachedIn + req.cachedIn + req.totalOut;
      if (total <= 0) continue;
      const cost = estimateRequestCostUsd(req);
      totalTokens += total;
      uncachedIn += req.uncachedIn || 0;
      cachedIn += req.cachedIn || 0;
      totalOut += req.totalOut || 0;
      thinkTokens += req.thinkTokens || 0;
      replyTokens += req.replyTokens || 0;
      costUsd += cost.totalUsd;
      savedUsd += cost.savedUsd;
      activeSec += (req.ttft || 0) + (req.streaming || 0);
      if (typeof req.speed === 'number' && req.speed > 0 && typeof req.streaming === 'number' && req.streaming >= MIN_DECODE_SPEED_STREAM_SEC && req.totalOut >= MIN_DECODE_SPEED_TOKENS) {
        speedOutSum += req.totalOut;
        speedStreamSum += req.streaming;
      }
      if (typeof req.ttft === 'number' && req.ttft > 0) {
        ttftSum += req.ttft;
        ttftCnt += 1;
      }
    }

    const categoryCounts = { read: 0, edit: 0, command: 0, search: 0, builtinSubagent: 0, dshSubagent: 0, other: 0 };
    let directToolCount = 0;
    let dshDispatchCount = 0;
    let builtinSubagentCount = 0;
    const actions = [];

    for (const ev of snap.toolEvents || []) {
      activeSec += ev.durationSec || 0;
      const cat = ev.category || 'other';
      if (cat === 'housekeeping') continue;
      if (Object.prototype.hasOwnProperty.call(categoryCounts, cat)) {
        categoryCounts[cat] += 1;
      } else {
        categoryCounts.other += 1;
      }
      if (cat === 'dshSubagent') {
        if (ev.isDshRun) dshDispatchCount += 1;
      } else {
        directToolCount += 1;
        if (cat === 'builtinSubagent') builtinSubagentCount += 1;
      }
      actions.push({
        idx: ev.idx || 0,
        atMs: ev.atMs || 0,
        actor: cat === 'dshSubagent' ? 'main->dsh' : 'main',
        category: cat,
        effectiveName: ev.effectiveName || ev.name,
        icon: ev.icon || '⚙',
        label: ev.label || ev.name,
        detail: ev.detail || '',
        durationSec: roundSec(ev.durationSec || 0),
        isDshRun: Boolean(ev.isDshRun),
        dshRole: ev.dshRole || '',
        dshTask: ev.dshTask || '',
      });
    }

    const promptIn = uncachedIn + cachedIn;
    return {
      conversationId: snap.conversationId,
      title: meta?.title || snap.conversationId.slice(0, 8),
      workspace: meta?.workspace || '全局对话',
      modelName: normalizeModelFamily(snap.modelName || ''),
      requests: snap.requests?.length || 0,
      turns: snap.userTurns || 0,
      steps: snap.totalSteps || 0,
      totalTokens,
      uncachedIn,
      cachedIn,
      totalOut,
      thinkTokens,
      replyTokens,
      cacheHitPct: promptIn > 0 ? Math.round((cachedIn / promptIn) * 100) : 0,
      costUsd: roundUsd(costUsd),
      savedUsd: roundUsd(savedUsd),
      activeSec: roundSec(activeSec),
      avgSpeed: speedStreamSum > 0 ? Math.round((speedOutSum / speedStreamSum) * 10) / 10 : null,
      avgTtft: ttftCnt > 0 ? Math.round((ttftSum / ttftCnt) * 10) / 10 : null,
      directToolCount,
      dshDispatchCount,
      builtinSubagentCount,
      categoryCounts,
      lastUpdatedMs: snap.lastUpdatedMs || 0,
      actions: actions.slice(-60),
    };
  };

  const makeEmptyBucket = () => ({
    tokens: 0, requests: 0, cached: 0, uncached: 0, output: 0, think: 0, reply: 0,
    costUsd: 0, savedUsd: 0, inputUsd: 0, cachedUsd: 0, outputUsd: 0,
    toolCalls: 0, turns: 0,
    waitSec: 0, thinkSec: 0, replySec: 0, toolSec: 0,
    _speedOutSum: 0, _speedStreamSum: 0, _speedCount: 0,
    _ttftSum: 0, _ttftCount: 0, _ttftValues: [],
    _sessions: new Set(),
    _byModel: new Map(),
    _byTool: new Map(),
    _byCmd: new Map(),
    _bySkill: new Map(),
  });

  const finalizeBucket = b => {
    const avgSpeed = b._speedStreamSum > 0
      ? Math.round((b._speedOutSum / b._speedStreamSum) * 10) / 10
      : null;
    const avgTtft = b._ttftCount > 0 ? Math.round((b._ttftSum / b._ttftCount) * 10) / 10 : null;
    let p95Ttft = null;
    if (b._ttftValues.length > 0) {
      const sorted = [...b._ttftValues].sort((a, c) => a - c);
      const pIdx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
      p95Ttft = Math.round(sorted[pIdx] * 10) / 10;
    }
    const totalSec = b.waitSec + b.thinkSec + b.replySec + b.toolSec;
    return {
      tokens: b.tokens,
      requests: b.requests,
      cached: b.cached,
      uncached: b.uncached,
      output: b.output,
      think: b.think,
      reply: b.reply,
      costUsd: roundUsd(b.costUsd),
      savedUsd: roundUsd(b.savedUsd),
      inputUsd: roundUsd(b.inputUsd),
      cachedUsd: roundUsd(b.cachedUsd),
      outputUsd: roundUsd(b.outputUsd),
      avgSpeed,
      speedSamples: b._speedCount,
      avgTtft,
      p95Ttft,
      toolCalls: b.toolCalls,
      turns: b.turns,
      sessions: b._sessions.size,
      timings: {
        waitSec: roundSec(b.waitSec),
        thinkSec: roundSec(b.thinkSec),
        replySec: roundSec(b.replySec),
        toolSec: roundSec(b.toolSec),
        totalSec: roundSec(totalSec),
      },
      byModel: [...b._byModel.values()]
        .map(({ _speedOutSum, _speedStreamSum, _speedCount, _ttftSum, _ttftCount, ...m }) => ({
          ...m,
          costUsd: roundUsd(m.costUsd),
          savedUsd: roundUsd(m.savedUsd),
          avgSpeed: _speedStreamSum > 0 ? Math.round((_speedOutSum / _speedStreamSum) * 10) / 10 : null,
          speedSamples: _speedCount || 0,
          avgTtft: _ttftCount > 0 ? Math.round((_ttftSum / _ttftCount) * 10) / 10 : null,
        }))
        .sort((a, b2) => b2.costUsd - a.costUsd)
        .slice(0, 8),
      topTools: [...b._byTool.values()]
        .map(t => ({ ...t, durationSec: roundSec(t.durationSec) }))
        .sort((a, b2) => b2.count - a.count)
        .slice(0, 10),
      topCommands: [...b._byCmd.values()]
        .sort((a, b2) => b2.count - a.count)
        .slice(0, 10),
      topSkills: [...b._bySkill.values()]
        .sort((a, b2) => b2.count - a.count)
        .slice(0, 10),
    };
  };

  const getUsageDashboard = ({ sinceMs = 0 } = {}) => {
    const now = Date.now();
    const baselineMs = Math.max(0, Number(sinceMs) || 0);
    const todayKey = dateKeyLocal(now);
    const day7Cutoff = now - 7 * 86400_000;
    const day30Cutoff = now - 30 * 86400_000;

    const rawTotals = {
      today: makeEmptyBucket(),
      week: makeEmptyBucket(),
      month: makeEmptyBucket(),
      all: makeEmptyBucket(),
    };
    const byDay84 = new Map();
    const byWorkspace = new Map();
    const allConversations = [];
    const allRequestLogs = [];
    const allPoolRequests = [];
    const seenReqSigs = new Map();
    const metaMap = readConversationMeta();

    // Build 140-day (20-week) calendar map ending today
    for (let i = 139; i >= 0; i--) {
      const ts = now - i * 86400_000;
      const d = new Date(ts);
      const dk = dateKeyLocal(ts);
      byDay84.set(dk, {
        date: dk,
        dow: (d.getDay() + 6) % 7, // 0=Mon .. 6=Sun
        tokens: 0, cached: 0, uncached: 0, output: 0,
        requests: 0, costUsd: 0, savedUsd: 0,
        _sessions: new Set(),
      });
    }

    const addRequestToBucket = (bucket, req, cost, convId) => {
      const total = req.uncachedIn + req.cachedIn + req.totalOut;
      bucket.tokens += total;
      bucket.cached += req.cachedIn;
      bucket.uncached += req.uncachedIn;
      bucket.output += req.totalOut;
      bucket.think += req.thinkTokens;
      bucket.reply += req.replyTokens;
      bucket.requests += 1;
      bucket.costUsd += cost.totalUsd;
      bucket.savedUsd += cost.savedUsd;
      bucket.inputUsd += cost.inputUsd;
      bucket.cachedUsd += cost.cachedUsd;
      bucket.outputUsd += cost.outputUsd;
      bucket._sessions.add(convId);

      // Timing breakdown: ttft -> waitSec; streaming -> split between thinkSec & replySec by token share
      if (typeof req.ttft === 'number' && req.ttft > 0) {
        bucket.waitSec += req.ttft;
        bucket._ttftSum += req.ttft;
        bucket._ttftCount += 1;
        bucket._ttftValues.push(req.ttft);
      }
      if (typeof req.streaming === 'number' && req.streaming > 0) {
        const outSum = req.thinkTokens + req.replyTokens;
        const thinkShare = outSum > 0 ? req.thinkTokens / outSum : 0;
        bucket.thinkSec += req.streaming * thinkShare;
        bucket.replySec += req.streaming * (1 - thinkShare);
      }

      const validDecode = typeof req.speed === 'number'
        && req.speed > 0
        && typeof req.streaming === 'number'
        && req.streaming >= MIN_DECODE_SPEED_STREAM_SEC
        && req.totalOut >= MIN_DECODE_SPEED_TOKENS;
      if (validDecode) {
        bucket._speedOutSum += req.totalOut;
        bucket._speedStreamSum += req.streaming;
        bucket._speedCount += 1;
      }

      const fam = normalizeModelFamily(req.modelDisplayName);
      const m = bucket._byModel.get(fam) || {
        model: fam,
        tokens: 0, cached: 0, uncached: 0, output: 0, requests: 0,
        costUsd: 0, savedUsd: 0,
        inPerM: cost.pricing.inPerM, cachedPerM: cost.pricing.cachedPerM, outPerM: cost.pricing.outPerM,
        _speedOutSum: 0, _speedStreamSum: 0, _speedCount: 0,
        _ttftSum: 0, _ttftCount: 0,
      };
      m.tokens += total;
      m.cached += req.cachedIn;
      m.uncached += req.uncachedIn;
      m.output += req.totalOut;
      m.requests += 1;
      m.costUsd += cost.totalUsd;
      m.savedUsd += cost.savedUsd;
      if (validDecode) {
        m._speedOutSum += req.totalOut;
        m._speedStreamSum += req.streaming;
        m._speedCount += 1;
      }
      if (typeof req.ttft === 'number' && req.ttft > 0) {
        m._ttftSum += req.ttft;
        m._ttftCount += 1;
      }
      bucket._byModel.set(fam, m);
    };

    const addToolToBucket = (bucket, ev) => {
      bucket.toolCalls += 1;
      bucket.toolSec += ev.durationSec || 0;
      const t = bucket._byTool.get(ev.name) || { name: ev.name, count: 0, durationSec: 0 };
      t.count += 1;
      t.durationSec += ev.durationSec || 0;
      bucket._byTool.set(ev.name, t);

      if (ev.command) {
        const c = bucket._byCmd.get(ev.command) || { name: ev.command, count: 0 };
        c.count += 1;
        bucket._byCmd.set(ev.command, c);
      }
      if (ev.skillName) {
        const sk = bucket._bySkill.get(ev.skillName) || { name: ev.skillName, count: 0, lastUsedMs: 0 };
        sk.count += 1;
        if (ev.atMs > sk.lastUsedMs) sk.lastUsedMs = ev.atMs;
        bucket._bySkill.set(ev.skillName, sk);
      }
    };

    let scannedConversations = 0;
    for (const entry of listSortedDbEntries()) {
      const appName = entry.appName;
      const snap = inspectDbFile(entry.dbPath);
      if (!snap) continue;
      scannedConversations++;
      const meta = metaMap.get(snap.conversationId);
      const title = meta?.title || snap.conversationId.slice(0, 8);
      const workspace = meta?.workspace || '全局对话';

      let convTokens = 0;
      let convUncached = 0;
      let convCached = 0;
      let convOutput = 0;
      let convCost = 0;
      let convSaved = 0;
      let convReqs = 0;
      let convActiveSec = 0;
      let convToolCalls = 0;
      let convDshDispatches = 0;
      let convDirectTools = 0;

      for (const req of snap.requests) {
        const total = req.uncachedIn + req.cachedIn + req.totalOut;
        if (total <= 0) continue;
        if (baselineMs > 0 && req.atMs < baselineMs) continue;
        const reqSig = makeReqDedupSig(req);
        if (reqSig) {
          const owner = seenReqSigs.get(reqSig);
          if (owner && owner !== snap.conversationId) continue;
          if (!owner) seenReqSigs.set(reqSig, snap.conversationId);
        }
        const cost = estimateRequestCostUsd(req);
        convTokens += total;
        convUncached += req.uncachedIn || 0;
        convCached += req.cachedIn || 0;
        convOutput += req.totalOut || 0;
        convCost += cost.totalUsd;
        convSaved += cost.savedUsd;
        convReqs += 1;
        convActiveSec += (req.ttft || 0) + (req.streaming || 0);

        addRequestToBucket(rawTotals.all, req, cost, snap.conversationId);
        const dk = dateKeyLocal(req.atMs);
        if (dk === todayKey) addRequestToBucket(rawTotals.today, req, cost, snap.conversationId);
        if (req.atMs >= day7Cutoff) addRequestToBucket(rawTotals.week, req, cost, snap.conversationId);
        if (req.atMs >= day30Cutoff) addRequestToBucket(rawTotals.month, req, cost, snap.conversationId);

        allRequestLogs.push({
          idx: req.idx,
          atMs: req.atMs,
          dateKey: dk,
          app: appName,
          provider: detectModelProvider(req.modelDisplayName, req.rawModelId),
          model: req.modelDisplayName || normalizeModelFamily(req.rawModelId) || 'Unknown',
          modelFamily: normalizeModelFamily(req.modelDisplayName || req.rawModelId),
          modelId: req.rawModelId || '',
          convId: snap.conversationId,
          convTitle: title.slice(0, 48),
          workspace,
          costUsd: roundUsd(cost.totalUsd),
          savedUsd: roundUsd(cost.savedUsd),
          uncachedIn: req.uncachedIn || 0,
          cachedIn: req.cachedIn || 0,
          totalOut: req.totalOut || 0,
          thinkTokens: req.thinkTokens || 0,
          replyTokens: req.replyTokens || 0,
          ttft: typeof req.ttft === 'number' ? Math.round(req.ttft * 10) / 10 : null,
          streaming: typeof req.streaming === 'number' ? Math.round(req.streaming * 10) / 10 : null,
          speed: typeof req.speed === 'number' ? req.speed : null,
          e2eSpeed: typeof req.e2eSpeed === 'number' ? req.e2eSpeed : null,
          speedSkipReason: req.speedSkipReason || '',
        });

        if (req.atMs >= now - 14 * 86400_000) {
          allPoolRequests.push({
            convId: snap.conversationId,
            dateKey: dk,
            atMs: req.atMs,
            poolKey: detectQuotaPoolKey(req.modelDisplayName, req.rawModelId),
            weight: cost.totalUsd > 0 ? cost.totalUsd : (total / 1e6),
          });
        }

        if (byDay84.has(dk)) {
          const d = byDay84.get(dk);
          d.tokens += total;
          d.cached += req.cachedIn;
          d.uncached += req.uncachedIn;
          d.output += req.totalOut;
          d.requests += 1;
          d.costUsd += cost.totalUsd;
          d.savedUsd += cost.savedUsd;
          d._sessions.add(snap.conversationId);
        }
      }

      for (const ev of snap.toolEvents || []) {
        if (baselineMs > 0 && ev.atMs < baselineMs) continue;
        convToolCalls += 1;
        if (ev.isDshRun) convDshDispatches += 1;
        if (ev.category !== 'dshSubagent' && ev.category !== 'housekeeping') convDirectTools += 1;
        convActiveSec += ev.durationSec || 0;
        addToolToBucket(rawTotals.all, ev);
        const dk = dateKeyLocal(ev.atMs);
        if (dk === todayKey) addToolToBucket(rawTotals.today, ev);
        if (ev.atMs >= day7Cutoff) addToolToBucket(rawTotals.week, ev);
        if (ev.atMs >= day30Cutoff) addToolToBucket(rawTotals.month, ev);
      }

      // Attribute turns to active buckets
      if (snap.userTurns > 0 && (baselineMs === 0 || convReqs > 0 || convToolCalls > 0)) {
        rawTotals.all.turns += snap.userTurns;
        if (dateKeyLocal(snap.lastUpdatedMs) === todayKey) rawTotals.today.turns += snap.userTurns;
        if (snap.lastUpdatedMs >= day7Cutoff) rawTotals.week.turns += snap.userTurns;
        if (snap.lastUpdatedMs >= day30Cutoff) rawTotals.month.turns += snap.userTurns;
      }

      if (convTokens > 0 || convToolCalls > 0) {
        const ws = byWorkspace.get(workspace) || { name: workspace, sessions: 0, tokens: 0, costUsd: 0, toolCalls: 0 };
        ws.sessions += 1;
        ws.tokens += convTokens;
        ws.costUsd += convCost;
        ws.toolCalls += convToolCalls;
        byWorkspace.set(workspace, ws);

        const convPromptIn = convUncached + convCached;
        allConversations.push({
          id: snap.conversationId,
          title,
          workspace,
          model: normalizeModelFamily(snap.modelName),
          tokens: convTokens,
          uncachedIn: convUncached,
          cachedIn: convCached,
          output: convOutput,
          cacheHitPct: convPromptIn > 0 ? Math.round((convCached / convPromptIn) * 100) : 0,
          costUsd: roundUsd(convCost),
          savedUsd: roundUsd(convSaved),
          requests: convReqs,
          turns: snap.userTurns || 0,
          steps: snap.totalSteps || meta?.stepCount || 0,
          toolCalls: convToolCalls,
          directToolCalls: convDirectTools,
          dshDispatchCount: convDshDispatches,
          activeSec: roundSec(convActiveSec),
          usedContext: snap.usedContext || 0,
          maxContext: snap.maxContext || 200_000,
          contextPct: snap.contextPct || 0,
          lastUpdatedMs: snap.lastUpdatedMs,
        });
      }
    }

    const totals = {
      today: finalizeBucket(rawTotals.today),
      week: finalizeBucket(rawTotals.week),
      month: finalizeBucket(rawTotals.month),
      all: finalizeBucket(rawTotals.all),
    };

    const weeklyQuota = buildWeeklyQuotaSummary(allPoolRequests, quotaCache.groups, now);

    const heatmap = [...byDay84.values()].map(({ _sessions, ...d }) => {
      const wq = weeklyQuota.byDay[d.date];
      return {
        ...d,
        sessions: _sessions.size,
        costUsd: roundUsd(d.costUsd),
        savedUsd: roundUsd(d.savedUsd),
        weeklyPct: wq ? wq.totalPct : 0,
        weeklyMeasuredPct: wq ? wq.measuredPct : 0,
        weeklyEstimatedPct: wq ? wq.estimatedPct : 0,
      };
    });
    const daily14 = heatmap.slice(-14);
    for (const c of allConversations) {
      const wq = weeklyQuota.byConv[c.id];
      c.weeklyPct = wq ? wq.totalPct : 0;
      c.weeklyMeasuredPct = wq ? wq.measuredPct : 0;
      c.weeklyEstimatedPct = wq ? wq.estimatedPct : 0;
      c.weeklyByPool = wq ? wq.byPool : {};
    }
    const sortedConvs = allConversations.sort((a, b) => b.costUsd - a.costUsd);
    const recentRequests = allRequestLogs
      .sort((a, b) => (b.atMs - a.atMs) || (b.idx - a.idx))
      .slice(0, 300);

    return {
      scannedConversations,
      updatedAt: now,
      sinceMs: baselineMs,
      totals,
      achievement: computeAchievement(totals.all.tokens, totals.all.output),
      daily14,
      heatmap,
      weeklyQuota,
      byModel: totals.all.byModel,
      byWorkspace: [...byWorkspace.values()]
        .map(w => ({ ...w, costUsd: roundUsd(w.costUsd) }))
        .sort((a, b) => b.costUsd - a.costUsd)
        .slice(0, 12),
      conversations: sortedConvs,
      topConversations: sortedConvs.slice(0, 6),
      recentRequests,
    };
  };

  const fetchQuota = async (forceOrOpts = false) => {
    const force = typeof forceOrOpts === 'object' && forceOrOpts !== null
      ? Boolean(forceOrOpts.force)
      : Boolean(forceOrOpts);
    const now = Date.now();
    if (!force && now - quotaCache.fetchedAt < 30_000 && quotaCache.groups.length) return quotaCache.groups;
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!addr || !csrf) {
      quotaStatus = {
        ok: false,
        fetchedAt: quotaCache.fetchedAt,
        error: 'missing_ls_credentials',
        stale: Boolean(quotaCache.groups.length),
      };
      return quotaCache.groups;
    }
    try {
      const res = await loopbackFetch(`http://${addr}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrf },
        body: '{}',
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          quotaCache = { groups: [], fetchedAt: 0 };
        }
        quotaStatus = {
          ok: false,
          fetchedAt: quotaCache.fetchedAt,
          error: `HTTP ${res.status}`,
          stale: Boolean(quotaCache.groups.length),
        };
        return quotaCache.groups;
      }
      const data = await res.json();
      const groups = parseQuotaGroups(data);
      quotaCache = { groups, fetchedAt: now };
      quotaStatus = { ok: true, fetchedAt: now, error: '', stale: false };
      recordQuotaSnapshot(groups, now);
      return groups;
    } catch (err) {
      quotaStatus = {
        ok: false,
        fetchedAt: quotaCache.fetchedAt,
        error: err?.message || 'network_error',
        stale: Boolean(quotaCache.groups.length),
      };
      return quotaCache.groups;
    }
  };

  const getLatestConversationReply = conversationId => {
    const cid = String(conversationId || '').trim();
    if (!cid || !DatabaseSync) return null;
    const dbPath = resolveDb(cid, false);
    if (!dbPath) return null;
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const agg = db.prepare('SELECT COUNT(*) AS total, MAX(idx) AS maxIdx FROM steps').get() || {};
      const runningRow = db.prepare('SELECT idx FROM steps WHERE status IN (1, 2, 4) ORDER BY idx DESC LIMIT 1').get();
      const recentDesc = db.prepare(
        'SELECT idx, step_type, status, metadata, step_payload FROM steps ORDER BY idx DESC LIMIT 120',
      ).all();
      const recentAsc = [...recentDesc].reverse();

      const escapedCid = cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const taskIdRe = new RegExp(`${escapedCid}/task-\\d+`, 'g');
      const activeBgTasks = new Map();
      const nowMs = Date.now();

      for (const row of recentAsc) {
        const s = row.step_payload ? Buffer.from(row.step_payload).toString('utf8') : '';
        if (row.step_type === 132) {
          const selfTaskId = `${cid}/task-${row.idx}`;
          const selfTaskRe = new RegExp(`${escapedCid}/task-${row.idx}(?!\\d)`);
          const isDaemonOrTimer = /"IsDaemon"\s*:\s*true/i.test(s)
            || /"CronExpression"\s*:/i.test(s)
            || /"DurationSeconds"\s*:/i.test(s);
          if (row.status !== 6 && row.status !== 7 && !isDaemonOrTimer && selfTaskRe.test(s)) {
            const ts = readStepTimestamps(row.metadata);
            activeBgTasks.set(selfTaskId, ts.endMs || ts.startMs || 0);
          }
          if (/manage_task/i.test(s) && /"Action"\s*:\s*"kill"/i.test(s)) {
            const killed = s.match(taskIdRe) || [];
            for (const tid of killed) activeBgTasks.delete(tid);
          }
        } else if (row.step_type === 101) {
          if (/background tasks have been stopped due to server restart/i.test(s)) {
            activeBgTasks.clear();
          }
          const matched = s.match(taskIdRe) || [];
          if (matched.length) {
            const isProgressOnlyPing = /still running/i.test(s)
              && !/finished|exited|stopped|failed|cancelled|canceled|terminated/i.test(s);
            if (!isProgressOnlyPing) {
              for (const tid of matched) activeBgTasks.delete(tid);
            }
          }
        }
      }

      const pendingBackgroundTasks = [];
      for (const [tid, atMs] of activeBgTasks.entries()) {
        if (atMs > 0 && nowMs - atMs > 25 * 60_000) continue;
        pendingBackgroundTasks.push(tid);
      }

      const lastRow = recentDesc[0] || null;
      const lastStepType = lastRow ? Number(lastRow.step_type) : 0;
      const lastStepStatus = lastRow ? Number(lastRow.status) : 0;
      const lastStepParsed = (lastRow && lastRow.step_type === 15)
        ? extractThoughtFromStepPayload(lastRow.step_payload)
        : { thought: '', reply: '', toolCallCount: 0 };
      const lastStepToolCalls = lastStepParsed.toolCallCount || 0;

      const replyRows = db.prepare(
        'SELECT idx, status, step_payload FROM steps WHERE step_type = 15 ORDER BY idx DESC LIMIT 16',
      ).all();
      let replyStepIdx = -1;
      let replyText = '';
      let replyToolCalls = 0;
      for (const row of replyRows) {
        if (row.status === 1 || row.status === 2 || row.status === 4) continue;
        const parsed = extractThoughtFromStepPayload(row.step_payload);
        if (parsed.reply) {
          if (parsed.toolCallCount === 0) {
            replyStepIdx = Number(row.idx);
            replyText = parsed.reply.replace(/\r\n/g, '\n').trim();
            replyToolCalls = 0;
            break;
          }
          if (replyStepIdx < 0) {
            replyStepIdx = Number(row.idx);
            replyText = parsed.reply.replace(/\r\n/g, '\n').trim();
            replyToolCalls = parsed.toolCallCount;
          }
        }
      }

      const maxStepIdx = Number.isFinite(Number(agg.maxIdx)) ? Number(agg.maxIdx) : -1;
      const hasRunning = Boolean(runningRow);
      const awaitingPlanner = Boolean(
        lastStepType === 14
        || lastStepType === 101
        || lastStepType === 132
        || lastStepType === 23
        || (lastStepType === 15 && lastStepToolCalls > 0),
      );
      const isFinalReply = Boolean(
        !hasRunning
        && pendingBackgroundTasks.length === 0
        && lastStepType === 15
        && (lastStepStatus === 3 || lastStepStatus === 5)
        && lastStepToolCalls === 0
        && replyToolCalls === 0
        && replyStepIdx === maxStepIdx
        && Boolean(replyText),
      );

      return {
        conversationId: cid,
        totalSteps: Number(agg.total) || 0,
        maxStepIdx,
        hasRunning,
        lastStepType,
        lastStepStatus,
        lastStepToolCalls,
        pendingBackgroundTasks,
        awaitingPlanner,
        isFinalReply,
        replyStepIdx,
        replyText,
      };
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch {}
    }
  };

  return {
    getConversationMetrics,
    getConversationAttribution,
    getConversationMeta,
    listRecentConversations,
    getLatestConversationReply,
    getUsageDashboard,
    fetchQuota,
    getQuotaStatus: () => ({ ...quotaStatus }),
    resetQuotaLedger,
    recordQuotaSnapshot,
    getWeeklyQuotaSummary: (groups = quotaCache.groups) => {
      const dash = getUsageDashboard();
      if (groups !== quotaCache.groups) return buildWeeklyQuotaSummary(
        collectPoolRequestsSince('gemini', Date.now() - 14 * 86400_000).concat(collectPoolRequestsSince('3p', Date.now() - 14 * 86400_000)),
        groups,
        Date.now(),
      );
      return dash.weeklyQuota;
    },
  };
}
