import crypto from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';
import { normalizeRouteTool } from '../local-route-policy.mjs';

const MAX_ROUTES_PER_RECORD = 32;
const MAX_SNIPPET_DECODE_BYTES = 128 * 1024;
const TOKEN_DIVISOR = 4;
const SATORI_REQUEST_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const RPC_ID_SYMBOL = Symbol('rpcId');

function isJsonRpcId(value) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) || value === null;
}

function attachRpcId(target, parsed) {
  if (target && parsed && Object.hasOwn(parsed, 'id') && isJsonRpcId(parsed.id)) {
    Object.defineProperty(target, RPC_ID_SYMBOL, {
      value: parsed.id,
      enumerable: false,
      configurable: true,
    });
  }
  return target;
}

export function getTelemetryRpcId(reqTelemetry) {
  if (!reqTelemetry || typeof reqTelemetry !== 'object') return undefined;
  return Object.hasOwn(reqTelemetry, RPC_ID_SYMBOL) ? reqTelemetry[RPC_ID_SYMBOL] : undefined;
}

// Order matters: more specific token/header patterns run before generic KEY=VAL scrubbing.
const REDACT_RULES = [
  // Owner-link tickets are URL-safe bearer credentials, including in curl form data.
  [/ticket(?:=|%3d)(?:['"]|%22|%27)?[A-Za-z0-9_-]+/gi, 'ticket=[REDACTED]'],
  [/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1$2:[REDACTED]@'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/\b(?:sk-(?:proj-|ant-|live-|test-)?|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|pa-)[A-Za-z0-9._-]{10,}\b/g, '[REDACTED_KEY]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]'],
  [/\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH|COOKIE|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL)[A-Z0-9_]*)\s*=\s*(?:'[^']*'|"[^"]*"|\S+)/gi, '$1=[REDACTED]'],
  [/(--(?:token|api[-_]?key|password|passwd|secret|auth|bearer|cookie|client-secret)(?:=|\s+))(?:'[^']*'|"[^"]*"|\S+)/gi, '$1[REDACTED]'],
  [/(-H\s+['"]?(?:authorization|cookie|x-api-key|api-key)\s*:\s*)([^'"]+)/gi, '$1[REDACTED]'],
];

export function redactSensitiveText(input, maxLen = 140) {
  if (typeof input !== 'string') return '';
  let text = input.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!text) return '';
  for (const [pattern, replacement] of REDACT_RULES) {
    text = text.replace(pattern, replacement);
  }
  if (text.length > maxLen) {
    return `${text.slice(0, Math.max(1, maxLen - 3))}...`;
  }
  return text;
}

export function estimateTokens(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.round(bytes / TOKEN_DIVISOR);
}

export function hashOpaqueSession(raw) {
  if (typeof raw !== 'string' || !raw) return 'anon';
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
}

export function inferRepoLabel(candidatePath) {
  if (typeof candidatePath !== 'string') return undefined;
  const clean = candidatePath.trim().replace(/\\/g, '/');
  if (!clean) return undefined;
  const repoMatch = clean.match(/(?:^|\/)repo\/([^/]+)(?:\/|$)/);
  if (repoMatch) return repoMatch[1];
  const claiveMatch = clean.match(/\/\.local\/state\/claive\/([^/]+)\/worktree(?:\/|$)/);
  if (claiveMatch) return `claive:${claiveMatch[1].slice(0, 8)}`;
  const cfgMatch = clean.match(/\/\.config\/([^/]+)(?:\/|$)/);
  if (cfgMatch) return `.config/${cfgMatch[1]}`;
  if (clean.startsWith('/tmp/')) return 'tmp';
  if (!path.isAbsolute(clean)) {
    const first = clean.split('/').find(Boolean);
    return first && first !== '.' && first !== '..' ? first : undefined;
  }
  const parts = clean.split('/').filter(Boolean);
  if (parts.length >= 2) return parts.slice(-2).join('/');
  return parts[0];
}

function shortPathLabel(candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return undefined;
  const clean = candidatePath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length === 0) return '/';
  return parts.length <= 2 ? clean : parts.slice(-2).join('/');
}

function safeByteLength(value) {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (value === undefined || value === null) return 0;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 0;
  }
}

export function summarizeRouteCall(server, rawTool, args) {
  const srv = typeof server === 'string' && server ? server : 'unknown';
  const tool = normalizeRouteTool(srv, typeof rawTool === 'string' && rawTool ? rawTool : 'unknown');
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const summary = { server: srv, tool };

  const repoCandidate = a.codebaseRoot ?? a.cwd ?? a.path ?? a.targets?.[0]?.path ?? a.operations?.[0]?.path;
  const repo = inferRepoLabel(repoCandidate);
  if (repo) summary.repo = repo;

  if (srv === 'dev') {
    if (tool === 'exec' && Array.isArray(a.argv) && a.argv.length > 0) {
      const bin = path.basename(String(a.argv[0]));
      summary.bin = bin.slice(0, 48);
      summary.cmd = redactSensitiveText(a.argv.map(String).join(' '), 140);
      if (a.detach === true) summary.detached = true;
      if (typeof a.timeout_seconds === 'number') summary.timeout_s = a.timeout_seconds;
      return summary;
    }
    if (tool === 'bash' && typeof a.command === 'string') {
      const firstToken = a.command.trim().split(/[\s;&|]+/, 1)[0] || '';
      if (firstToken && /^[A-Za-z0-9._/-]+$/.test(firstToken)) summary.bin = path.basename(firstToken).slice(0, 48);
      summary.cmd = redactSensitiveText(a.command, 140);
      if (a.detach === true) summary.detached = true;
      if (typeof a.timeout_seconds === 'number') summary.timeout_s = a.timeout_seconds;
      return summary;
    }
    if (tool === 'read') {
      if (Array.isArray(a.targets)) {
        summary.files = a.targets.length;
        const first = shortPathLabel(a.targets[0]?.path);
        if (first) summary.target = first;
      } else {
        const target = shortPathLabel(a.path);
        if (target) summary.target = target;
      }
      if (typeof a.mode === 'string') summary.mode = a.mode;
      if (typeof a.limit === 'number') summary.limit = a.limit;
      return summary;
    }
    if (tool === 'search') {
      if (typeof a.pattern === 'string') summary.pattern = redactSensitiveText(a.pattern, 80);
      const target = shortPathLabel(a.path);
      if (target) summary.target = target;
      if (a.literal === true) summary.literal = true;
      return summary;
    }
    if (tool === 'list_directory') {
      const target = shortPathLabel(a.path);
      if (target) summary.target = target;
      if (typeof a.depth === 'number') summary.depth = a.depth;
      return summary;
    }
    if (tool === 'edit') {
      const targets = Array.isArray(a.targets) ? a.targets : [];
      summary.files = targets.length;
      summary.edits = targets.reduce((sum, t) => sum + (Array.isArray(t?.edits) ? t.edits.length : 0), 0);
      const first = shortPathLabel(targets[0]?.path);
      if (first) summary.target = first;
      return summary;
    }
    if (tool === 'write') {
      const target = shortPathLabel(a.path);
      if (target) summary.target = target;
      summary.content_bytes = safeByteLength(a.content);
      return summary;
    }
    if (tool === 'file_ops') {
      const ops = Array.isArray(a.operations) ? a.operations : [];
      summary.ops = ops.length;
      const kinds = [...new Set(ops.map(op => op?.kind).filter(k => typeof k === 'string'))];
      if (kinds.length > 0) summary.kinds = kinds;
      return summary;
    }
    if (tool === 'review_changes') {
      if (typeof a.rev === 'string') summary.rev = a.rev.slice(0, 48);
      if (Array.isArray(a.paths)) summary.files = a.paths.length;
      return summary;
    }
    if (tool === 'wait') {
      if (typeof a.name === 'string') summary.target = a.name.slice(0, 64);
      if (typeof a.condition?.kind === 'string') summary.kind = a.condition.kind;
      if (typeof a.hold_seconds === 'number') summary.hold_s = a.hold_seconds;
      if (a.cancel === true) summary.cancel = true;
      return summary;
    }
    if (tool === 'run_script') {
      summary.script_bytes = safeByteLength(a.script);
      return summary;
    }
  }

  if (srv === 'satori') {
    if (tool === 'search_codebase') {
      if (typeof a.query === 'string') summary.query = redactSensitiveText(a.query, 100);
      if (Array.isArray(a.alt_terms)) summary.alt_terms = a.alt_terms.length;
      if (typeof a.limit === 'number') summary.limit = a.limit;
      if (typeof a.scope === 'string') summary.scope = a.scope;
      return summary;
    }
    if (tool === 'read_file') {
      const target = shortPathLabel(a.path);
      if (target) summary.target = target;
      if (a.open_symbol) summary.open_symbol = true;
      if (typeof a.mode === 'string') summary.mode = a.mode;
      return summary;
    }
    if (tool === 'call_graph') {
      const file = shortPathLabel(a.symbolRef?.file);
      if (file) summary.target = file;
      const sym = a.symbolRef?.symbolLabel ?? a.symbolRef?.symbolId;
      if (typeof sym === 'string') summary.symbol = sym.slice(0, 64);
      if (typeof a.direction === 'string') summary.direction = a.direction;
      if (typeof a.depth === 'number') summary.depth = a.depth;
      return summary;
    }
    if (tool === 'manage_index') {
      if (typeof a.action === 'string') summary.action = a.action;
      if (typeof a.detail === 'string') summary.detail = a.detail;
      return summary;
    }
    const target = shortPathLabel(a.path);
    if (target) summary.target = target;
    if (typeof a.symbol === 'string') summary.symbol = a.symbol.slice(0, 64);
    return summary;
  }

  if (srv === 'terminal') {
    if (typeof a.name === 'string') summary.target = a.name.slice(0, 64);
    if (a.snapshot === true) summary.snapshot = true;
    if (a.present === true) summary.present = true;
    if (typeof a.command === 'string') summary.cmd = redactSensitiveText(a.command, 100);
    return summary;
  }

  if (srv === 'browser-fast' || srv === 'browser-devtools' || srv === 'browser-daily') {
    if (typeof a.browser_backend === 'string') summary.backend = a.browser_backend;
    if (typeof a.browser_profile === 'string') summary.profile = a.browser_profile.slice(0, 48);
    if (Array.isArray(a.actions)) summary.actions = a.actions.length;
    if (typeof a.action === 'string') summary.action = a.action;
    return summary;
  }

  if (srv === 'skill-library') {
    if (typeof a.query === 'string') summary.query = redactSensitiveText(a.query, 80);
    if (typeof a.id === 'string') summary.target = a.id.slice(0, 64);
    return summary;
  }

  const keys = Object.keys(a).slice(0, 8);
  if (keys.length > 0) summary.arg_keys = keys;
  return summary;
}

export function extractRequestTelemetry(bodyText, { exceeded = false, totalBytes = null } = {}) {
  const reqBytes = typeof totalBytes === 'number'
    ? totalBytes
    : Buffer.byteLength(bodyText ?? '', 'utf8');
  if (exceeded) {
    const methodMatch = /"method"\s*:\s*"([^"]{1,64})"/.exec(bodyText ?? '');
    const nameMatch = /"name"\s*:\s*"([^"]{1,128})"/.exec(bodyText ?? '');
    return {
      rpc_method: methodMatch?.[1] ?? 'unknown',
      ...(nameMatch?.[1] ? { outer_tool: nameMatch[1] } : {}),
      req_bytes: reqBytes,
      est_req_tokens: estimateTokens(reqBytes),
      req_oversized: true,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rpcMethod = typeof parsed.method === 'string' ? parsed.method : 'unknown';
  const base = attachRpcId({
    rpc_method: rpcMethod,
    req_bytes: reqBytes,
    est_req_tokens: estimateTokens(reqBytes),
    ...(rpcMethod === 'initialize' && typeof parsed.params?.protocolVersion === 'string' && parsed.params.protocolVersion
      ? { protocol_version: parsed.params.protocolVersion.slice(0, 32) }
      : {}),
  }, parsed);
  if (rpcMethod !== 'tools/call') return base;

  const outerTool = typeof parsed.params?.name === 'string' ? parsed.params.name : 'unknown';
  const args = parsed.params?.arguments;
  const routes = [];
  let batchSize = 1;
  let batchMode = 'single';

  if (outerTool === 'local_fallback_dispatch' || outerTool === 'fallback_dispatch') {
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      if (Array.isArray(args.calls) && args.calls.length > 0) {
        batchSize = args.calls.length;
        batchMode = args.sequential === true ? 'sequential' : 'parallel';
        for (const entry of args.calls.slice(0, MAX_ROUTES_PER_RECORD)) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          routes.push(summarizeRouteCall(entry.server ?? args.server, entry.tool ?? args.tool, entry.arguments));
        }
      } else {
        routes.push(summarizeRouteCall(args.server, args.tool, args.arguments));
      }
    }
  } else if (outerTool === 'local_tool_call' || outerTool === 'tool_call') {
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      routes.push(summarizeRouteCall(args.server, args.tool, args.arguments));
    }
  } else if (outerTool === 'local_tool_batch' || outerTool === 'tool_batch') {
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      const calls = Array.isArray(args.calls) ? args.calls : [];
      batchSize = calls.length || 1;
      batchMode = 'parallel';
      for (const entry of calls.slice(0, MAX_ROUTES_PER_RECORD)) {
        routes.push(summarizeRouteCall(args.server, args.tool, entry?.arguments));
      }
    }
  } else if (outerTool.startsWith('dev_')) {
    routes.push(summarizeRouteCall('dev', outerTool.slice(4), args));
  } else if (outerTool.startsWith('local_')) {
    routes.push(summarizeRouteCall('local', outerTool.slice(6), args));
  } else {
    routes.push(summarizeRouteCall('outer', outerTool, args));
  }

  const repos = [...new Set(routes.map(r => r.repo).filter(Boolean))].slice(0, 8);
  return attachRpcId({
    ...base,
    outer_tool: outerTool,
    batch_size: batchSize,
    batch_mode: batchMode,
    routes,
    ...(repos.length > 0 ? { repos } : {}),
  }, parsed);
}

function parseJsonRpcPayloads(text, contentType = '') {
  if (typeof text !== 'string' || !text) return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  const ct = String(contentType || '').toLowerCase();
  const looksSse = ct.includes('text/event-stream')
    || (!trimmed.startsWith('{') && !trimmed.startsWith('[') && /(?:^|\r?\n)data:/.test(text));
  const candidates = [];
  if (looksSse) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('data:')) {
          const value = line.slice(5);
          dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
        }
      }
      if (dataLines.length > 0) {
        const joined = dataLines.join('\n').trim();
        if (joined.startsWith('{')) candidates.push(joined);
      }
    }
  } else if (trimmed.startsWith('{')) {
    candidates.push(trimmed);
  }
  const payloads = [];
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payloads.push(parsed);
      }
    } catch { /* ignore malformed candidate */ }
  }
  return payloads;
}

function selectJsonRpcResponse(payloads, expectedRpcId) {
  const responses = payloads.filter(p => Object.hasOwn(p, 'result') || Object.hasOwn(p, 'error'));
  if (expectedRpcId !== undefined) {
    const matched = responses.filter(p => Object.hasOwn(p, 'id') && p.id === expectedRpcId);
    return matched.length === 1 ? matched[0] : null;
  }
  return responses[0] ?? null;
}

export function extractToolsListSignature(text, contentType = '', expectedRpcId = undefined) {
  const payloads = parseJsonRpcPayloads(text, contentType);
  if (expectedRpcId !== undefined) {
    const matched = selectJsonRpcResponse(payloads, expectedRpcId);
    const tools = matched?.result?.tools;
    if (Array.isArray(tools)) {
      return {
        tool_count: tools.length,
        tools_sha256: crypto.createHash('sha256').update(JSON.stringify(tools)).digest('hex').slice(0, 12),
      };
    }
    return null;
  }
  for (const parsed of payloads) {
    const tools = parsed?.result?.tools;
    if (Array.isArray(tools)) {
      return {
        tool_count: tools.length,
        tools_sha256: crypto.createHash('sha256').update(JSON.stringify(tools)).digest('hex').slice(0, 12),
      };
    }
  }
  return null;
}

export function extractSatoriCorrelation(text, {
  reqTelemetry = null,
  rpcId = undefined,
  contentType = '',
  payloadComplete = true,
  outcome = 'finished',
} = {}) {
  if (reqTelemetry?.rpc_method !== 'tools/call' || !Array.isArray(reqTelemetry.routes)) {
    return {};
  }
  const satoriIndices = new Set();
  for (let i = 0; i < reqTelemetry.routes.length; i++) {
    if (reqTelemetry.routes[i]?.server === 'satori') satoriIndices.add(i);
  }
  if (satoriIndices.size === 0) return {};
  if (!payloadComplete || outcome === 'disconnected' || typeof text !== 'string' || !text.trim()) {
    return { satori_correlation: 'unavailable' };
  }
  const expectedRpcId = rpcId !== undefined ? rpcId : getTelemetryRpcId(reqTelemetry);
  const payloads = parseJsonRpcPayloads(text, contentType);
  const rpc = selectJsonRpcResponse(payloads, expectedRpcId);
  if (!rpc || !rpc.result || typeof rpc.result !== 'object' || Array.isArray(rpc.result)) {
    return { satori_correlation: 'unavailable' };
  }
  if (reqTelemetry.batch_mode === 'single') {
    const id = rpc.result?._meta?.['satori/request_id'];
    if (typeof id === 'string' && SATORI_REQUEST_ID_RE.test(id)) {
      return { satori_calls: [{ request_id: id, nested_call_id: '0' }] };
    }
    return { satori_correlation: 'unavailable' };
  }
  const entries = rpc.result?.structuredContent?.results;
  if (!Array.isArray(entries)) {
    return { satori_correlation: 'unavailable' };
  }
  const rawSatoriCalls = [];
  const seenIndices = new Set();
  const idCounts = new Map();
  let fulfilledSatoriCount = 0;
  let hasMalformedEntry = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const idx = entry.index;
    if (!Number.isInteger(idx) || !satoriIndices.has(idx)) continue;
    if (seenIndices.has(idx)) {
      hasMalformedEntry = true;
      continue;
    }
    if (entry.status !== 'fulfilled' && entry.status !== 'rejected') {
      hasMalformedEntry = true;
      continue;
    }
    seenIndices.add(idx);
    if (entry.status !== 'fulfilled') continue;
    fulfilledSatoriCount++;
    const id = entry.result?._meta?.['satori/request_id'];
    if (typeof id === 'string' && SATORI_REQUEST_ID_RE.test(id)) {
      idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
      rawSatoriCalls.push({ request_id: id, nested_call_id: String(idx) });
    }
  }
  const satoriCalls = rawSatoriCalls
    .filter(call => idCounts.get(call.request_id) === 1)
    .sort((a, b) => Number(a.nested_call_id) - Number(b.nested_call_id))
    .slice(0, MAX_ROUTES_PER_RECORD);
  const missingSatoriCount = satoriIndices.size - seenIndices.size;
  const hasDuplicateId = rawSatoriCalls.length !== satoriCalls.length;
  if (fulfilledSatoriCount === 0) {
    return (missingSatoriCount > 0 || hasMalformedEntry) ? { satori_correlation: 'unavailable' } : {};
  }
  if (missingSatoriCount === 0 && !hasMalformedEntry && !hasDuplicateId && satoriCalls.length === fulfilledSatoriCount) {
    return { satori_calls: satoriCalls };
  }
  if (satoriCalls.length > 0) {
    return { satori_calls: satoriCalls, satori_correlation: 'partial' };
  }
  return { satori_correlation: 'unavailable' };
}

function hasRouteMatching(reqTelemetry, predicate) {
  const routes = reqTelemetry?.routes;
  if (!Array.isArray(routes) || routes.length === 0) return true;
  return routes.some(predicate);
}

function isCommandRoute(route) {
  return route?.server === 'dev' && (route.tool === 'exec' || route.tool === 'bash' || route.tool === 'run_script');
}

const BATCH_SECTION_HEADER_RE = /^call (\d+)(?: \([^\n]+\))?(?: \[([^\]\n]+)\])?: (fulfilled(?: \(downstream isError\))?|rejected [A-Z0-9_]+:.*)$/;

function parseTrailingCommandFooter(blockText) {
  const out = { exitCode: null, timedOut: false, promoted: false };
  if (typeof blockText !== 'string' || !blockText) return out;
  const lines = blockText.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && (!lines[lines.length - 1].trim() || /^\[tip:\s/.test(lines[lines.length - 1].trim()))) {
    lines.pop();
  }
  if (lines.length === 0) return out;
  const last = lines[lines.length - 1].trim();
  const exitMatch = /^\[exit (-?\d+)(?:\s*·\s*[0-9.]+s)?\]$/.exec(last);
  if (exitMatch) {
    out.exitCode = Number(exitMatch[1]);
    return out;
  }
  if (/^\[(?:timed out after [0-9.]+s(?:\s*·\s*[0-9.]+s)?|hard timeout after [0-9.]+s)\]$/.test(last)) {
    out.timedOut = true;
    return out;
  }
  const tailWindow = lines.slice(-5);
  if (tailWindow.some(line => /^\[still running after [0-9.]+s\s*·\s*promoted to job /.test(line.trim()))) {
    out.promoted = true;
  }
  return out;
}

function contentBlocksText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

function parseBatchTextSections(renderedText) {
  if (typeof renderedText !== 'string' || !renderedText) return null;
  const lines = renderedText.replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let current = null;
  for (const line of lines) {
    const match = BATCH_SECTION_HEADER_RE.exec(line);
    if (match) {
      if (current) sections.push(current);
      const routeTag = match[2] || '';
      const slash = routeTag.indexOf('/');
      current = {
        index: Number(match[1]),
        server: slash > 0 ? routeTag.slice(0, slash) : undefined,
        tool: slash > 0 ? routeTag.slice(slash + 1) : undefined,
        statusText: match[3],
        lines: [],
      };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);
  return sections.length > 0 ? sections : null;
}

function inspectResponseTextSignals(text, { rpcMethod = null, contentType = '', rpcId = undefined, reqTelemetry = null } = {}) {
  if (typeof text !== 'string' || !text) return {};
  const out = {};
  const payloads = parseJsonRpcPayloads(text, contentType);
  const rpc = payloads.length > 0
    ? (selectJsonRpcResponse(payloads, rpcId)
      ?? (payloads.length === 1 && !Object.hasOwn(payloads[0], 'id') ? selectJsonRpcResponse(payloads, undefined) : null))
    : null;

  if (rpc) {
    if (rpc.error || rpc.result?.isError === true) out.is_error = true;
  } else if (/"isError"\s*:\s*true\b/.test(text) || /"error"\s*:\s*\{/.test(text)) {
    out.is_error = true;
  }
  if (rpcMethod === 'tools/list') {
    const sig = extractToolsListSignature(text, contentType, rpcId);
    if (sig) {
      out.tool_count = sig.tool_count;
      out.tools_sha256 = sig.tools_sha256;
    }
    return out;
  }
  if (rpcMethod && rpcMethod !== 'tools/call') {
    return out;
  }

  const hasCommandRoute = hasRouteMatching(reqTelemetry, isCommandRoute);
  const renderedText = rpc?.result ? contentBlocksText(rpc.result.content) : null;
  const structuredResults = Array.isArray(rpc?.result?.structuredContent?.results)
    ? rpc.result.structuredContent.results
    : null;
  const textSections = !structuredResults && renderedText ? parseBatchTextSections(renderedText) : null;
  const failedIndices = new Set();
  let batchErrCount = 0;
  const commandExitCodes = [];

  if (structuredResults) {
    const defaultServer = rpc.result.structuredContent?.server;
    const defaultTool = rpc.result.structuredContent?.tool;
    for (let pos = 0; pos < structuredResults.length; pos += 1) {
      const entry = structuredResults[pos];
      if (!entry || typeof entry !== 'object') continue;
      const idx = Number.isInteger(entry.index) ? entry.index : pos;
      if (entry.status === 'rejected' || entry.result?.isError === true) {
        failedIndices.add(idx);
        batchErrCount += 1;
        out.is_error = true;
        continue;
      }
      if (entry.status !== 'fulfilled') continue;
      const route = reqTelemetry?.routes?.[idx] ?? {
        server: entry.server ?? defaultServer,
        tool: entry.tool ?? defaultTool,
      };
      if (!reqTelemetry?.routes || isCommandRoute(route)) {
        const footer = parseTrailingCommandFooter(contentBlocksText(entry.result?.content));
        if (footer.promoted) out.promoted_job = true;
        if (footer.timedOut) {
          out.timed_out = true;
          out.is_error = true;
          failedIndices.add(idx);
        }
        if (footer.exitCode !== null) {
          commandExitCodes.push(footer.exitCode);
          if (footer.exitCode !== 0) {
            out.is_error = true;
            failedIndices.add(idx);
          }
        }
      }
    }
  } else if (textSections) {
    for (const sec of textSections) {
      if (sec.statusText.startsWith('rejected ') || sec.statusText.includes('(downstream isError)')) {
        failedIndices.add(sec.index);
        batchErrCount += 1;
        out.is_error = true;
        continue;
      }
      const route = reqTelemetry?.routes?.[sec.index] ?? (sec.server ? { server: sec.server, tool: sec.tool } : null);
      if (!reqTelemetry?.routes || !route || isCommandRoute(route)) {
        const footer = parseTrailingCommandFooter(sec.lines.join('\n'));
        if (footer.promoted) out.promoted_job = true;
        if (footer.timedOut) {
          out.timed_out = true;
          out.is_error = true;
          failedIndices.add(sec.index);
        }
        if (footer.exitCode !== null) {
          commandExitCodes.push(footer.exitCode);
          if (footer.exitCode !== 0) {
            out.is_error = true;
            failedIndices.add(sec.index);
          }
        }
      }
    }
  } else if (renderedText !== null) {
    if (hasCommandRoute) {
      const footer = parseTrailingCommandFooter(renderedText);
      if (footer.promoted) out.promoted_job = true;
      if (footer.timedOut) {
        out.timed_out = true;
        out.is_error = true;
      }
      if (footer.exitCode !== null) {
        commandExitCodes.push(footer.exitCode);
        if (footer.exitCode !== 0) out.is_error = true;
      }
    }
  } else {
    // Fallback for truncated/unparseable payloads (>128 KiB overflow): anchor footers to end-of-block.
    if (hasCommandRoute) {
      const exitMatches = [...text.matchAll(/\[exit (-?\d+)(?:\s*·\s*[0-9.]+s)?\](?=(?:\\n|\n)(?:\[tip:|call \d+)|"|$)/g)];
      for (const m of exitMatches) commandExitCodes.push(Number(m[1]));
      if (/\[(?:timed out after [0-9.]+s(?:\s*·\s*[0-9.]+s)?|hard timeout after [0-9.]+s)\](?=(?:\\n|\n)(?:\[tip:|call \d+)|"|$)/.test(text)) {
        out.timed_out = true;
        out.is_error = true;
      }
      if (/\[still running after [0-9.]+s\s*·\s*promoted to job [^\n\\"]+\](?:\\n|\n)log: /.test(text)) {
        out.promoted_job = true;
      }
    }
    const headerErrMatches = [...text.matchAll(/call (\d+)(?: \([^)\n]+\))?(?: \[[^\]\n]+\])?: (?:rejected|fulfilled \(downstream isError\))/g)];
    batchErrCount = headerErrMatches.length;
    for (const m of headerErrMatches) failedIndices.add(Number(m[1]));
    if (batchErrCount > 0) out.is_error = true;
  }

  if (commandExitCodes.length > 0) {
    const nonZero = commandExitCodes.find(c => c !== 0);
    out.exit_code = nonZero !== undefined ? nonZero : 0;
    if (nonZero !== undefined) out.is_error = true;
  }
  if (batchErrCount > 0) {
    out.batch_failed = batchErrCount;
    out.is_error = true;
  }
  if (failedIndices.size > 0) {
    out.failed_route_indices = [...failedIndices].sort((a, b) => a - b).slice(0, MAX_ROUTES_PER_RECORD);
  }

  const searchText = renderedText ?? text;
  if (/\[truncated\s*·\s*\d+ bytes total|\[showing \d+ matches \(capped at \d+\)|\[patch truncated;/.test(searchText)) {
    out.truncated = true;
  }
  if (hasRouteMatching(reqTelemetry, r => r?.server === 'dev' && r.tool === 'search')) {
    const matchCount = searchText.match(/\[(?:showing )?(\d+) matches?(?: \(capped at \d+\))?\]/i);
    if (matchCount) out.search_matches = Number(matchCount[1]);
  }
  if (out.is_error) {
    const codeMatch = text.match(/\\?"(?:error_code|code)\\?"\s*:\s*\\?"([A-Z][A-Z0-9_]{2,48})\\?"/)
      ?? text.match(/\b(ENOENT|EACCES|EISDIR|ENOTDIR|EEXIST|TIMEOUT|ROOT_NOT_AUTHORIZED|BROAD_ROOT_NOT_ALLOWED|INVALID_WORKSPACE_ROOT|INVALID_ARGUMENTS|SCHEMA_MISMATCH|DOWNSTREAM_UNAVAILABLE|INNER_START_FAILED|BACKEND_UNAVAILABLE|BACKEND_CONNECTION_FAILED|UNKNOWN_SERVER|UNKNOWN_TOOL|EDIT_PARTIAL|POLICY_CHANGED|MCP_ERROR_-32602)\b/);
    if (codeMatch) out.error_code = codeMatch[1];
  }
  if (
    hasRouteMatching(reqTelemetry, r => r?.server === 'satori')
    && /\\?"mode\\?"\s*:\s*\\?"auto_indexing\\?"|\\?"status\\?"\s*:\s*\\?"indexing\\?"/.test(text)
  ) {
    out.satori_auto_indexing = true;
  }
  return out;
}

export function createResponseTelemetryObserver({ maxSnippetBytes = 2048 } = {}) {
  let wireBytes = 0;
  let headBuf = Buffer.alloc(0);
  let tailBuf = Buffer.alloc(0);
  let fullBuf = Buffer.alloc(0);
  let fullOverflow = false;

  return {
    observe(chunk) {
      if (!chunk) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      wireBytes += buf.length;
      if (!fullOverflow) {
        if (fullBuf.length + buf.length <= MAX_SNIPPET_DECODE_BYTES) {
          fullBuf = fullBuf.length === 0 ? Buffer.from(buf) : Buffer.concat([fullBuf, buf]);
        } else {
          fullOverflow = true;
          fullBuf = Buffer.alloc(0);
        }
      }
      if (headBuf.length < maxSnippetBytes) {
        const take = buf.subarray(0, maxSnippetBytes - headBuf.length);
        headBuf = headBuf.length === 0 ? Buffer.from(take) : Buffer.concat([headBuf, take]);
      }
      if (buf.length >= maxSnippetBytes) {
        tailBuf = Buffer.from(buf.subarray(buf.length - maxSnippetBytes));
      } else if (tailBuf.length + buf.length <= maxSnippetBytes) {
        tailBuf = tailBuf.length === 0 ? Buffer.from(buf) : Buffer.concat([tailBuf, buf]);
      } else {
        const combined = Buffer.concat([tailBuf, buf]);
        tailBuf = Buffer.from(combined.subarray(combined.length - maxSnippetBytes));
      }
    },

    finalize({
      rewrittenText = null,
      contentEncoding = '',
      contentType = '',
      rpcMethod = null,
      rpcId = undefined,
      reqTelemetry = null,
      outcome = 'finished',
    } = {}) {
      const effectiveRpcId = rpcId !== undefined ? rpcId : getTelemetryRpcId(reqTelemetry);
      if (typeof rewrittenText === 'string') {
        const resBytes = Buffer.byteLength(rewrittenText, 'utf8');
        return {
          res_bytes: resBytes,
          est_res_tokens: estimateTokens(resBytes),
          ...inspectResponseTextSignals(rewrittenText, { rpcMethod, contentType, rpcId: effectiveRpcId, reqTelemetry }),
          ...extractSatoriCorrelation(rewrittenText, { reqTelemetry, rpcId: effectiveRpcId, contentType, payloadComplete: true, outcome }),
        };
      }
      const enc = String(contentEncoding || '').trim().toLowerCase();
      if (enc && enc !== 'identity') {
        if (!fullOverflow && fullBuf.length > 0) {
          try {
            const decoded = (enc === 'gzip' || enc === 'x-gzip')
              ? zlib.gunzipSync(fullBuf, { maxOutputLength: MAX_SNIPPET_DECODE_BYTES * 4 })
              : enc === 'deflate'
                ? zlib.inflateSync(fullBuf, { maxOutputLength: MAX_SNIPPET_DECODE_BYTES * 4 })
                : enc === 'br'
                  ? zlib.brotliDecompressSync(fullBuf, { maxOutputLength: MAX_SNIPPET_DECODE_BYTES * 4 })
                  : null;
            if (decoded) {
              const decodedText = decoded.toString('utf8');
              return {
                res_bytes: decoded.length,
                wire_bytes: wireBytes,
                est_res_tokens: estimateTokens(decoded.length),
                ...inspectResponseTextSignals(decodedText, { rpcMethod, contentType, rpcId: effectiveRpcId, reqTelemetry }),
                ...extractSatoriCorrelation(decodedText, { reqTelemetry, rpcId: effectiveRpcId, contentType, payloadComplete: true, outcome }),
              };
            }
          } catch {
            // Fall through to compressed wire-bytes-only summary.
          }
        }
        return {
          res_bytes: wireBytes,
          est_res_tokens: estimateTokens(wireBytes),
          compressed: true,
          ...extractSatoriCorrelation('', { reqTelemetry, rpcId: effectiveRpcId, contentType, payloadComplete: false, outcome }),
        };
      }
      const hasCompleteBody = !fullOverflow && fullBuf.length > 0;
      const fullText = hasCompleteBody ? fullBuf.toString('utf8') : null;
      const sampleText = fullText !== null
        ? fullText
        : `${headBuf.toString('utf8')}\n${tailBuf.toString('utf8')}`;
      return {
        res_bytes: wireBytes,
        est_res_tokens: estimateTokens(wireBytes),
        ...inspectResponseTextSignals(sampleText, { rpcMethod, contentType, rpcId: effectiveRpcId, reqTelemetry }),
        ...extractSatoriCorrelation(fullText ?? '', {
          reqTelemetry,
          rpcId: effectiveRpcId,
          contentType,
          payloadComplete: hasCompleteBody,
          outcome,
        }),
      };
    },
  };
}

export function buildTelemetryRecord({
  requestId,
  sessionKey,
  clientRule,
  clientInfo,
  userAgent = null,
  rpcBudgetSeconds,
  reqTelemetry,
  resTelemetry,
  status,
  outcome,
  durationMs,
  wakeMs,
  blockedWrite = false,
  rewrittenFallback = false,
  schemaHintSent = false,
  schemaChanged = false,
  nudgeSent = null,
}) {
  const rpcMethod = reqTelemetry?.rpc_method;
  const includeUa = Boolean(userAgent) && (rpcMethod === 'initialize' || rpcMethod === 'tools/list');
  const rec = {
    v: 1,
    ts: new Date().toISOString(),
    request_id: requestId,
    session: hashOpaqueSession(sessionKey),
    client: clientRule || 'default',
    ...(clientInfo ? { client_info: String(clientInfo).slice(0, 64) } : {}),
    ...(includeUa ? { user_agent: String(userAgent).slice(0, 80) } : {}),
    ...reqTelemetry,
    status,
    outcome,
    duration_ms: durationMs,
    ...(typeof wakeMs === 'number' && wakeMs >= 50 ? { wake_ms: wakeMs } : {}),
    ...(typeof rpcBudgetSeconds === 'number' ? {
      rpc_budget_s: rpcBudgetSeconds,
      budget_pct: Math.round((durationMs / (rpcBudgetSeconds * 1000)) * 100),
    } : {}),
    ...resTelemetry,
  };
  if (status >= 400 || outcome === 'disconnected') rec.is_error = true;
  if (blockedWrite) rec.blocked_write = true;
  if (rewrittenFallback) rec.rewritten_fallback = true;
  if (schemaHintSent) rec.schema_hint_sent = true;
  if (schemaChanged) rec.schema_changed = true;
  if (nudgeSent) rec.nudge_sent = nudgeSent;
  return rec;
}
