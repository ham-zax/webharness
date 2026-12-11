import crypto from 'node:crypto';
import os from 'node:os';
import { createHttpDiagnosticLog } from './http-diagnostics.mjs';
import { redactSensitiveText } from './telemetry.mjs';

const SENSITIVE_KEY_RE = /^(?:authorization|cookie|set-cookie|token|access_token|refresh_token|id_token|code|code_verifier|client_secret|password|secret|x-api-key|api-key)$/i;

export function shortHash(value) {
  if (typeof value !== 'string' || !value) return null;
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
}

export function maskUrlPath(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl || '/', 'http://127.0.0.1');
  } catch {
    return { path: '<invalid>', query_keys: [] };
  }
  const parts = parsed.pathname.split('/').filter(Boolean);
  let path = parsed.pathname || '/';
  if (parts[0] === 'v1' && parts[1] === 's' && parts[2]) {
    path = parts[3] ? `/v1/s/{secret}/${parts[3]}` : '/v1/s/{secret}';
  } else if (parts[0] === 'v1' && parts[1] === 'operations' && parts[2]) {
    path = parts[4] === 'chunk'
      ? '/v1/operations/{secret}/{operation}/chunk/{chunk}'
      : '/v1/operations/{secret}/{operation}';
  } else if (parts[0] === 'v1' && parts[1] === 'confirm' && parts[2]) {
    path = '/v1/confirm/{secret}';
  }
  const queryKeys = [...new Set(parsed.searchParams.keys())].sort().slice(0, 24);
  const queryClient = parsed.searchParams.get('client');
  return {
    path,
    query_keys: queryKeys,
    ...(queryClient ? { query_client: redactSensitiveText(queryClient, 48) } : {}),
  };
}

function headerString(headers, name) {
  const val = headers?.[name];
  if (Array.isArray(val)) return val.join(', ');
  return typeof val === 'string' ? val : '';
}

function safeRefererHost(referer) {
  if (!referer) return undefined;
  try {
    return new URL(referer).host || undefined;
  } catch {
    return undefined;
  }
}

export function safeHeadersMeta(headers = {}) {
  const out = {};
  const copyStr = (hdr, key, maxLen = 120) => {
    const val = headerString(headers, hdr).trim();
    if (val) out[key] = redactSensitiveText(val, maxLen);
  };
  copyStr('host', 'host_header', 96);
  copyStr('user-agent', 'user_agent', 120);
  copyStr('accept', 'accept', 96);
  copyStr('content-type', 'content_type', 96);
  copyStr('content-length', 'content_length', 24);
  copyStr('content-encoding', 'content_encoding', 32);
  copyStr('transfer-encoding', 'transfer_encoding', 32);
  copyStr('connection', 'connection', 32);
  copyStr('cache-control', 'cache_control', 64);
  copyStr('retry-after', 'retry_after', 32);
  copyStr('cf-ray', 'cf_ray', 48);
  copyStr('cf-ipcountry', 'cf_ipcountry', 16);
  copyStr('x-forwarded-proto', 'forwarded_proto', 16);
  copyStr('origin', 'origin', 96);
  copyStr('last-event-id', 'last_event_id', 80);
  copyStr('mcp-protocol-version', 'mcp_protocol_version', 32);
  copyStr('x-webharness-request-id', 'x_webharness_request_id', 64);
  copyStr('x-webharness-rpc-budget-ms', 'x_webharness_rpc_budget_ms', 16);
  if (headers['x-forwarded-for']) out.has_x_forwarded_for = true;
  const refHost = safeRefererHost(headerString(headers, 'referer'));
  if (refHost) out.referer_host = refHost;
  const sid = headerString(headers, 'mcp-session-id').trim();
  if (sid) out.mcp_session_hash = shortHash(sid);
  const auth = headerString(headers, 'authorization').trim();
  if (auth) {
    const scheme = auth.split(/\s+/, 1)[0];
    out.auth_scheme = scheme ? scheme.slice(0, 24) : 'present';
    out.auth_hash = shortHash(auth);
  }
  const wwwAuth = headerString(headers, 'www-authenticate');
  if (wwwAuth) {
    const errMatch = wwwAuth.match(/\berror="([^"]{1,48})"/i);
    out.www_authenticate = errMatch ? errMatch[1] : 'present';
  }
  return out;
}

export function extractRequestMeta(req) {
  const { path, query_keys, query_client } = maskUrlPath(req?.url || '/');
  return {
    method: req?.method || 'UNKNOWN',
    path,
    query_keys,
    ...(query_client ? { query_client } : {}),
    remote_addr: req?.socket?.remoteAddress || undefined,
    ...safeHeadersMeta(req?.headers),
  };
}

export function extractOAuthMeta(bodyText, contentType = '') {
  if (typeof bodyText !== 'string' || !bodyText.trim()) return null;
  const ct = String(contentType || '').toLowerCase();
  const meta = {};
  if (ct.includes('application/x-www-form-urlencoded') || (!ct.includes('json') && bodyText.includes('='))) {
    const params = new URLSearchParams(bodyText.slice(0, 8192));
    const grantType = params.get('grant_type');
    const clientId = params.get('client_id');
    const respType = params.get('response_type');
    if (grantType) meta.grant_type = grantType.slice(0, 48);
    if (respType) meta.response_type = respType.slice(0, 48);
    if (clientId) meta.client_id = redactSensitiveText(clientId, 64);
    if (params.has('code')) meta.has_code = true;
    if (params.has('refresh_token')) meta.has_refresh_token = true;
    if (params.has('code_verifier')) meta.has_code_verifier = true;
    meta.param_keys = [...new Set(params.keys())]
      .map(k => (SENSITIVE_KEY_RE.test(k) ? k.toLowerCase() : k))
      .slice(0, 16);
    return meta;
  }
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed.grant_type === 'string') meta.grant_type = parsed.grant_type.slice(0, 48);
      if (typeof parsed.client_name === 'string') meta.client_name = redactSensitiveText(parsed.client_name, 64);
      meta.body_keys = Object.keys(parsed).slice(0, 16);
      return meta;
    }
  } catch {
    return null;
  }
  return null;
}

export function summarizeErrorPayload(text) {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const trimmed = text.trim();
  const dataMatch = trimmed.match(/(?:^|\r?\n)data:\s*(\{[\s\S]*)$/);
  const candidate = dataMatch ? dataMatch[1].trim() : trimmed;
  if (candidate.startsWith('{')) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed?.error && typeof parsed.error === 'object') {
        const code = parsed.error.code !== undefined ? String(parsed.error.code) : '';
        const msg = typeof parsed.error.message === 'string' ? redactSensitiveText(parsed.error.message, 200) : '';
        return code || msg ? `${code ? `${code}: ` : ''}${msg}`.trim() : undefined;
      }
      if (typeof parsed?.error === 'string') {
        const desc = typeof parsed.error_description === 'string'
          ? `: ${redactSensitiveText(parsed.error_description, 160)}`
          : '';
        return redactSensitiveText(`${parsed.error}${desc}`, 220);
      }
      if (parsed?.result?.isError === true) {
        const firstText = parsed.result.content?.find?.(b => typeof b?.text === 'string')?.text || '';
        return firstText ? redactSensitiveText(firstText, 220) : 'tool_result_isError';
      }
    } catch {
      return redactSensitiveText(trimmed, 220);
    }
  }
  if (/isError|"error"\s*:|invalid_|error|failed|denied|timeout|unavailable/i.test(trimmed)) {
    return redactSensitiveText(trimmed, 220);
  }
  return undefined;
}

export function createTempStreamObserver({ startedAtMs = performance.now(), maxHeadBytes = 4096 } = {}) {
  let chunkCount = 0;
  let wireBytes = 0;
  let firstChunkMs = null;
  let lastChunkMs = null;
  let sseEvents = 0;
  let sseKeepalives = 0;
  let headBuf = Buffer.alloc(0);
  let tailStr = '';

  return {
    observe(chunk, nowMs = performance.now()) {
      if (!chunk) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const elapsed = Math.max(0, Math.round(nowMs - startedAtMs));
      if (firstChunkMs === null) firstChunkMs = elapsed;
      lastChunkMs = elapsed;
      chunkCount += 1;
      wireBytes += buf.length;
      if (headBuf.length < maxHeadBytes) {
        const take = buf.subarray(0, maxHeadBytes - headBuf.length);
        headBuf = headBuf.length === 0 ? Buffer.from(take) : Buffer.concat([headBuf, take]);
      }
      const chunkStr = buf.toString('utf8');
      const combined = tailStr + chunkStr;
      const lines = combined.split(/\r?\n/);
      tailStr = lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') sseEvents += 1;
        else if (line.startsWith(':')) sseKeepalives += 1;
      }
    },
    headText() {
      return headBuf.toString('utf8');
    },
    summary(nowMs = performance.now()) {
      const elapsed = Math.max(0, Math.round(nowMs - startedAtMs));
      return {
        chunk_count: chunkCount,
        wire_bytes: wireBytes,
        ...(firstChunkMs !== null ? { first_chunk_ms: firstChunkMs } : {}),
        ...(lastChunkMs !== null ? {
          last_chunk_ms: lastChunkMs,
          idle_since_last_chunk_ms: Math.max(0, elapsed - lastChunkMs),
        } : {}),
        ...(sseEvents > 0 ? { sse_events: sseEvents } : {}),
        ...(sseKeepalives > 0 ? { sse_keepalives: sseKeepalives } : {}),
      };
    },
  };
}

export function createTempMetaLogger({
  file,
  enabled = process.env.BRIDGE_TEMP_META_LOG !== '0',
  host = os.hostname(),
  maxBytes = 25 * 1024 * 1024,
  maxFiles = 3,
  maxQueued = 512,
  maxRecordBytes = 16384,
} = {}) {
  if (!enabled || !file) {
    return {
      enabled: false,
      log: () => {},
      flush: async () => {},
    };
  }
  const writer = createHttpDiagnosticLog(file, { maxBytes, maxFiles, maxQueued, maxRecordBytes });
  return {
    enabled: true,
    log(event, fields = {}) {
      writer.log({
        v: 1,
        temp: true,
        ts: new Date().toISOString(),
        host,
        event,
        ...fields,
      });
    },
    flush: () => writer.flush(),
  };
}
