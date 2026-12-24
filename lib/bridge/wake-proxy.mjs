import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHttpDiagnosticLog } from './http-diagnostics.mjs';
import {
  buildTelemetryRecord,
  createResponseTelemetryObserver,
  estimateTokens,
  extractRequestTelemetry,
  getTelemetryRpcId,
} from './telemetry.mjs';
import { callId } from '../../providers/pi-dev/call-diagnostics.mjs';
import { publishUploadOrigin, receiveUpload } from '../../providers/pi-dev/upload.mjs';
import {
  createTempMetaLogger,
  createTempStreamObserver,
  extractOAuthMeta,
  extractRequestMeta,
  safeHeadersMeta,
  summarizeErrorPayload,
} from './temp-meta-log.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasActiveRuntimeLeases } from '../runtime-leases.mjs';
import {
  appendHintToMcpJsonPayload,
  appendHintToMcpSsePayload,
  appendSchemaHintToMcpJsonPayload,
  appendSchemaHintToMcpSsePayload,
  createConnectorHintsLoader,
  createConnectorPolicyLoader,
  detectDevExplorationToolCall,
  detectDevWriteToolCall,
  detectLocalServerCalls,
  extractDirectOuterDevToolName,
  extractFallbackDispatchSchemaHint,
  extractInitializeClientInfo,
  filterMcpJsonPayload,
  filterMcpSsePayload,
  inspectMediaRequest,
  inspectBlockedConnectorToolCall,
  inspectBlockedConnectorToolCallPrefix,
  isInitializeRequest,
  isNoisyDevSearchResponse,
  isPaginatedToolsListRequest,
  isWebSessionAdapterRequest,
  resolveConnectorClientPolicy,
  rewriteConnectorFallbackDevCall,
  shouldFilterResponseForRequest,
  urlAllowsLocalFallback,
} from './connector-policy.mjs';

const MAX_INSPECT_POST_BYTES = 256 * 1024;
const MAX_FILTER_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
const MAX_NUDGE_RESPONSE_BYTES = 128 * 1024;
const MAX_TOOL_RESPONSE_BYTES = 256 * 1024;
const MAX_SCHEMA_HINT_RESPONSE_BYTES = 4 * 1024;
const MAX_NUDGE_SSE_HOLD_MS = 1_500;
const MAX_SCHEMA_HINT_SSE_HOLD_MS = 150;
const MAX_DRAIN_BLOCKED_BYTES = 1024 * 1024;
const DRAIN_BLOCKED_TIMEOUT_MS = 2_000;
const DEFAULT_PREFIX_READ_TIMEOUT_MS = 15_000;

function drainBoundedRemainder(req, maxBytes = MAX_DRAIN_BLOCKED_BYTES, timeoutMs = DRAIN_BLOCKED_TIMEOUT_MS) {
  if (req.readableEnded) return Promise.resolve(true);
  if (req.destroyed || req.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    let drained = 0;
    let settled = false;
    let timer;
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onFail);
      req.off('aborted', onFail);
      if (!ok) req.pause();
      resolve(ok);
    };
    const onData = chunk => {
      drained += chunk.length;
      if (drained > maxBytes) finish(false);
    };
    const onEnd = () => finish(true);
    const onFail = () => finish(false);
    timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onFail);
    req.once('aborted', onFail);
    req.resume();
  });
}

function sessionCatalogKey(req, respHeaders = null) {
  const sid = respHeaders?.['mcp-session-id'] || req.headers['mcp-session-id'];
  const authDigest = req.headers.authorization
    ? crypto.createHash('sha256').update(String(req.headers.authorization)).digest('hex').slice(0, 24)
    : null;
  let principal;
  if (sid && authDigest) {
    principal = `sid:${sid}|auth:${authDigest}`;
  } else if (sid) {
    principal = `sid:${sid}`;
  } else if (authDigest) {
    principal = `auth:${authDigest}`;
  } else {
    const ua = String(req.headers['user-agent'] ?? '').trim().slice(0, 160);
    const uaDigest = ua ? crypto.createHash('sha256').update(ua).digest('hex').slice(0, 16) : '';
    principal = uaDigest ? `anon:${uaDigest}` : '__anon__';
  }
  return `${principal}\0${req.url || '/mcp'}`;
}

function nudgeHistoryKey(req) {
  if (req.headers.authorization) {
    const authDigest = crypto.createHash('sha256').update(String(req.headers.authorization)).digest('hex').slice(0, 24);
    return `auth:${authDigest}\0${req.url || '/mcp'}`;
  }
  return sessionCatalogKey(req);
}

function readBoundedPrefix(req, maxBytes, timeoutMs = DEFAULT_PREFIX_READ_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };
    const onData = chunk => {
      chunks.push(chunk);
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        cleanup();
        resolve({ buffer: Buffer.concat(chunks), exceeded: true });
      }
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ buffer: Buffer.concat(chunks), exceeded: false });
    };
    const onError = error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('request aborted'));
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const err = new Error('Request body prefix read timed out');
        err.code = 'PREFIX_TIMEOUT';
        reject(err);
      }, timeoutMs);
      timer.unref?.();
    }
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
  });
}

function decodeResponseBody(rawBuf, contentEncoding, maxOutputLength = MAX_DECOMPRESSED_BYTES) {
  const enc = String(contentEncoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return { ok: true, buffer: rawBuf, decoded: false };
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return { ok: true, buffer: zlib.gunzipSync(rawBuf, { maxOutputLength }), decoded: true };
    if (enc === 'deflate') return { ok: true, buffer: zlib.inflateSync(rawBuf, { maxOutputLength }), decoded: true };
    if (enc === 'br') return { ok: true, buffer: zlib.brotliDecompressSync(rawBuf, { maxOutputLength }), decoded: true };
  } catch {
    return { ok: false };
  }
  return { ok: false };
}

function buildBearerChallenge(publicUrl) {
  const base = 'Bearer error="invalid_token", error_description="Missing Authorization header"';
  const clean = typeof publicUrl === 'string' ? publicUrl.trim().replace(/\/+$/, '') : '';
  return clean ? `${base}, resource_metadata="${clean}/.well-known/oauth-protected-resource"` : base;
}

function isDirectLoopbackRequest(req) {
  const addr = req.socket?.remoteAddress || '';
  const local = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  if (!local) return false;
  if (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) {
    return false;
  }
  return true;
}

function parseAdapterBudgetHeader(req) {
  if (!isWebSessionAdapterRequest(req.headers) || !isDirectLoopbackRequest(req)) return null;
  const raw = req.headers['x-webharness-rpc-budget-ms'];
  if (typeof raw !== 'string' || !/^[0-9]{4,6}$/.test(raw)) return null;
  const ms = Number(raw);
  return Number.isSafeInteger(ms) && ms >= 5_000 && ms <= 300_000 ? ms : null;
}

function isToolRequest(body) {
  try { return JSON.parse(body)?.method === 'tools/call'; } catch { return false; }
}

function invokeHook(fn, ...args) {
  try { return fn?.(...args); } catch { return null; }
}

export async function loadToolHook(filename) {
  if (!filename) return null;
  try {
    if (!path.isAbsolute(filename)) throw new Error('absolute path required');
    const plugin = await import(pathToFileURL(filename).href);
    if (typeof plugin.default !== 'function') throw new Error('expected a default function');
    return plugin.default;
  } catch {
    console.error('Cannot load BRIDGE_TOOL_HOOK. Continuing without the hook.');
    return null;
  }
}

export function createWakeProxy({ port, backendPort, idleMs = 1800000, startupMs = 30000,
  maxQueued = 64, prefixReadTimeoutMs = DEFAULT_PREFIX_READ_TIMEOUT_MS,
  uploadStateDir = '', publicUrl = '', requireAuth = true, rejectUnauthMcp = false,
  hasActiveLeases = async () => false, startBackend, stopBackend,
  connectorPolicy = createConnectorPolicyLoader(),
  connectorHints = createConnectorHintsLoader(),
  toolHook = null,
  onTelemetry = null,
  onTempMeta = null,
  onDiagnostic = record => process.stderr.write(`${JSON.stringify(record)}\n`) }) {
  let state = 'asleep', active = 0, pending = 0, startPromise, stopPromise, timer, closing = false, lastFailure = false;
  const tempMeta = (event, fields = {}) => {
    if (typeof onTempMeta !== 'function') return;
    try { onTempMeta(event, fields); } catch {}
  };
  const setBackendState = (next, reason = undefined, extra = {}) => {
    if (state === next) return;
    const prev = state;
    state = next;
    tempMeta('backend_state', { prev, next, ...(reason ? { reason } : {}), ...extra });
  };
  const sessions = new Map();
  const writeHistories = new Map();
  const explorationHistories = new Map();
  const lastToolsHashByClient = new Map();
  let lastWarnedPolicySig = null;
  const MAX_SESSION_CATALOGS = 256;
  const WRITE_NUDGE_WINDOW_MS = 120_000;
  const WRITE_NUDGE_THRESHOLD = 3;
  const EXPLORE_NUDGE_WINDOW_MS = 120_000;
  const EXPLORE_SERVER_SUPPRESS_MS = 600_000;
  const EXPLORE_TOTAL_THRESHOLD = 3;
  const EXPLORE_SEARCH_THRESHOLD = 2;
  const updateSession = (sessionKey, updater) => {
    const existing = sessions.get(sessionKey) ?? {
      outerTools: null,
      hiddenTools: null,
      clientInfoName: null,
    };
    const next = typeof updater === 'function' ? updater(existing) : { ...existing, ...updater };
    sessions.delete(sessionKey);
    sessions.set(sessionKey, next);
    if (sessions.size > MAX_SESSION_CATALOGS) {
      sessions.delete(sessions.keys().next().value);
    }
    return next;
  };
  const setWriteHistory = (key, value) => {
    writeHistories.delete(key);
    writeHistories.set(key, value);
    if (writeHistories.size > MAX_SESSION_CATALOGS) {
      writeHistories.delete(writeHistories.keys().next().value);
    }
    return value;
  };
  const recordSessionCatalog = (sessionKey, outerTools, hiddenTools, { merge = false } = {}) => {
    if (!outerTools || outerTools.size === 0) return;
    updateSession(sessionKey, existing => ({
      ...existing,
      outerTools: merge && existing.outerTools ? new Set([...existing.outerTools, ...outerTools]) : new Set(outerTools),
      hiddenTools: hiddenTools instanceof Set
        ? (merge && existing.hiddenTools ? new Set([...existing.hiddenTools, ...hiddenTools]) : new Set(hiddenTools))
        : existing.hiddenTools,
    }));
  };
  // Count writes 1–2 at ingress without buffering responses; claim a single in-flight
  // nudge slot on write 3+ so only that response buffers to append the tip.
  const recordIngressDevWriteAndTryClaimNudge = key => {
    const now = Date.now();
    const entry = writeHistories.get(key) ?? { times: [], lastNudgedAt: 0, inFlightNudge: false };
    const recent = entry.times.filter(t => now - t <= WRITE_NUDGE_WINDOW_MS);
    const shouldNudge = !entry.inFlightNudge
      && recent.length >= (WRITE_NUDGE_THRESHOLD - 1)
      && (now - entry.lastNudgedAt) > WRITE_NUDGE_WINDOW_MS;
    if (!shouldNudge && !entry.inFlightNudge) {
      recent.push(now);
    }
    setWriteHistory(key, {
      times: recent,
      lastNudgedAt: entry.lastNudgedAt,
      inFlightNudge: shouldNudge ? true : entry.inFlightNudge,
    });
    return shouldNudge;
  };
  const releaseDevWriteNudgeClaim = key => {
    const existing = writeHistories.get(key);
    if (!existing?.inFlightNudge) return;
    setWriteHistory(key, { ...existing, inFlightNudge: false });
  };
  const commitDevWriteNudge = key => {
    setWriteHistory(key, {
      times: [],
      lastNudgedAt: Date.now(),
      inFlightNudge: false,
    });
  };
  const setExplorationHistory = (key, value) => {
    explorationHistories.delete(key);
    explorationHistories.set(key, value);
    if (explorationHistories.size > MAX_SESSION_CATALOGS) {
      explorationHistories.delete(explorationHistories.keys().next().value);
    }
    return value;
  };
  const recordLocalServerUse = (key, server) => {
    const now = Date.now();
    const entry = explorationHistories.get(key) ?? {
      events: [], lastUse: null, lastNudgedAt: 0, inFlightNudge: false,
    };
    entry.lastUse = { server, at: now };
    setExplorationHistory(key, entry);
  };
  const recordExplorationAndTryClaimNudge = (key, kind, nudgeSpec) => {
    if (!nudgeSpec || !kind) return null;
    const now = Date.now();
    const entry = explorationHistories.get(key) ?? {
      events: [], lastUse: null, lastNudgedAt: 0, inFlightNudge: false,
    };
    if (entry.lastUse?.server === nudgeSpec.server && now - entry.lastUse.at <= EXPLORE_SERVER_SUPPRESS_MS) return null;
    entry.lastUse = null;
    if (entry.inFlightNudge || (now - entry.lastNudgedAt) <= EXPLORE_NUDGE_WINDOW_MS) return null;
    const recent = entry.events.filter(ev => now - ev.t <= EXPLORE_NUDGE_WINDOW_MS);
    const priorSearches = recent.filter(ev => ev.kind === 'search').length;
    const unconditional = (kind === 'search' && priorSearches >= (EXPLORE_SEARCH_THRESHOLD - 1))
      || recent.length >= (EXPLORE_TOTAL_THRESHOLD - 1);
    const noisyOnly = !unconditional && kind === 'search';
    recent.push({ t: now, kind });
    setExplorationHistory(key, {
      events: recent,
      lastUse: entry.lastUse,
      lastNudgedAt: entry.lastNudgedAt,
      inFlightNudge: unconditional || noisyOnly,
    });
    if (unconditional) return { tip: nudgeSpec.tip, noisyOnly: false };
    if (noisyOnly) return { tip: nudgeSpec.tip, noisyOnly: true };
    return null;
  };
  const releaseExplorationNudgeClaim = key => {
    const existing = explorationHistories.get(key);
    if (!existing?.inFlightNudge) return;
    setExplorationHistory(key, { ...existing, inFlightNudge: false });
  };
  const commitExplorationNudge = key => {
    const existing = explorationHistories.get(key);
    setExplorationHistory(key, {
      events: [],
      lastUse: existing?.lastUse ?? null,
      lastNudgedAt: Date.now(),
      inFlightNudge: false,
    });
  };
  if (!Number.isSafeInteger(idleMs) || idleMs < 0) throw new Error('idleMs must be a non-negative integer');
  for (const [name, value] of Object.entries({ startupMs, maxQueued })) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  }
  let idleGeneration = 0, lastActivityAt = 0, startupController, managedClosing = false;
  const sockets = new Set();
  const cancelIdle = () => { idleGeneration++; clearTimeout(timer); timer = undefined; };
  const stop = async (reason = 'stop') => {
    cancelIdle();
    if (stopPromise) return stopPromise;
    setBackendState('stopping', reason);
    stopPromise = Promise.resolve().then(stopBackend).then(() => { setBackendState('asleep', reason); lastActivityAt = 0; }, () => { setBackendState('failed', `${reason}_error`); })
      .finally(() => { stopPromise = undefined; });
    return stopPromise;
  };
  const armIdle = () => {
    cancelIdle();
    if (idleMs === 0) return;
    const generation = idleGeneration;
    if (!closing && state === 'ready' && active === 0) {
      const remaining = lastActivityAt > 0 ? Math.max(1, idleMs - (Date.now() - lastActivityAt)) : idleMs;
      timer = setTimeout(async () => {
        try {
          const pinned = await hasActiveLeases();
          if (!closing && generation === idleGeneration && state === 'ready' && active === 0) {
            if (pinned) { lastActivityAt = Date.now(); armIdle(); } else await stop('idle_timeout');
          }
        } catch { if (generation === idleGeneration) { lastActivityAt = Date.now(); armIdle(); } } // An unreadable lease must not evict live work.
      }, remaining);
    }
  };
  const probeBackend = () => new Promise(resolve => {
    const probe = http.get({ hostname: '127.0.0.1', port: backendPort, path: '/health/ready', timeout: 1000 }, response => {
      response.resume(); resolve(response.statusCode === 200);
    });
    probe.once('error', () => resolve(false));
    probe.once('timeout', () => { probe.destroy(); resolve(false); });
  });
  const recoverBackend = async () => {
    if (closing || state !== 'failed' || startPromise || stopPromise) return;
    if (!await probeBackend()) return;
    // Reconcile stale failure state without stopping a healthy backend or its streams.
    // A concurrent lifecycle transition owns its own result.
    if (!closing && state === 'failed' && !startPromise && !stopPromise) {
      setBackendState('ready', 'recovered_probe'); lastFailure = false; lastActivityAt = Date.now(); armIdle();
    }
  };
  const ensureReady = async () => {
    cancelIdle();
    await recoverBackend();
    if (stopPromise) await stopPromise;
    if (closing) throw new Error('shutting down');
    if (state === 'ready') return;
    if (!startPromise) {
      if (state === 'failed') {
        if (active > 1) throw new Error('Backend recovery waits for in-flight requests');
        await stop('recover_failed');
      }
      setBackendState('starting', 'ensure_ready');
      const controller = new AbortController();
      startupController = controller;
      const launch = Promise.resolve().then(() => startBackend(controller.signal));
      const cancelled = new Promise((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      });
      const startupTimer = setTimeout(() => controller.abort(new Error('Backend startup timed out')), startupMs);
      startPromise = Promise.race([launch, cancelled]).then(() => {
        if (closing || controller.signal.aborted) throw new Error('shutting down');
        setBackendState('ready', 'started'); lastFailure = false; lastActivityAt = Date.now();
      }).catch(async (error) => {
        lastFailure = true; setBackendState('failed', 'startup_error', { error: error?.message || String(error) });
        controller.abort(error);
        // The startup callback must settle only after its controller is reaped.
        // Cleanup then runs after startup can no longer create another backend.
        await launch.catch(() => {});
        if (!managedClosing) await stop('startup_cleanup');
        setBackendState('failed', 'startup_cleanup_done'); throw error;
      }).finally(() => {
        clearTimeout(startupTimer); startPromise = undefined; startupController = undefined;
      });
    }
    await startPromise;
  };
  const server = http.createServer(async (req, res) => {
    const pathname = req.url?.split('?')[0];
    if (pathname === '/health/ready' || pathname === '/health/live') {
      await recoverBackend();
      let healthy = !closing && !lastFailure && state !== 'failed';
      if (healthy && state === 'ready') {
        healthy = await probeBackend();
      }
      if (!healthy) {
        tempMeta('health_unhealthy', { path: pathname, backend_state: state, closing, last_failure: lastFailure });
      }
      res.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ status: healthy ? 'available' : 'failed', backend: state }));
      return;
    }
    // Handled before logging, so upload tokens never reach a log. It needs no backend.
    if (uploadStateDir && !closing && await receiveUpload(req, res, uploadStateDir)) return;
    const requestId = callId(req.headers['x-webharness-request-id']);
    const startedAt = performance.now();
    const hasAuth = typeof req.headers.authorization === 'string' && req.headers.authorization.trim().length > 0;
    let forwarded = false;
    let resolvedClientPolicy = null;
    let responseStatus = null;
    let telemetry = null;
    const temp = typeof onTempMeta === 'function' ? {
      emitted: false,
      reqMeta: extractRequestMeta(req),
      backendStateAtIngress: state,
      activeAtIngress: active,
      pendingAtIngress: pending,
      streamObserver: createTempStreamObserver({ startedAtMs: startedAt }),
      closeCause: null,
      errorCode: null,
      errorDetail: null,
      wakeMs: null,
      upstreamReqAtMs: null,
      upstreamHeaderMs: null,
      upstreamHeaders: null,
      upstreamEnded: false,
      oauthMeta: null,
      rewrittenText: null,
    } : null;
    const diagnose = (event, fields = {}) => {
      try { onDiagnostic({ timestamp: new Date().toISOString(), event, layer: 'wake-proxy', request_id: requestId, ...fields }); } catch {}
    };
    const emitTempMeta = () => {
      if (!temp || temp.emitted) return;
      temp.emitted = true;
      try {
        const nowMs = performance.now();
        const outcome = res.writableFinished ? 'finished' : 'disconnected';
        const closeCause = temp.closeCause ?? (outcome === 'finished' ? 'normal_end' : 'client_closed_early');
        const reqInfo = telemetry?.reqTelemetry
          ? (telemetry.extraReqBytes > 0
            ? { ...telemetry.reqTelemetry, req_bytes: (telemetry.reqTelemetry.req_bytes ?? 0) + telemetry.extraReqBytes }
            : telemetry.reqTelemetry)
          : null;
        const resErrorSummary = summarizeErrorPayload(temp.rewrittenText ?? temp.streamObserver.headText());
        tempMeta('http_meta', {
          request_id: requestId,
          ...temp.reqMeta,
          backend_state_at_ingress: temp.backendStateAtIngress,
          backend_state_at_close: state,
          active_at_ingress: temp.activeAtIngress,
          pending_at_ingress: temp.pendingAtIngress,
          forwarded,
          status: res.statusCode,
          outcome,
          close_cause: closeCause,
          duration_ms: Math.max(0, Math.round(nowMs - startedAt)),
          ...(temp.wakeMs !== null ? { wake_ms: temp.wakeMs } : {}),
          ...(temp.upstreamHeaderMs !== null ? { upstream_header_ms: temp.upstreamHeaderMs } : {}),
          ...(telemetry ? {
            client_rule: telemetry.clientRule,
            client_info: telemetry.clientInfo,
            rpc_budget_seconds: telemetry.rpcBudgetSeconds,
            blocked_write: telemetry.blockedWrite || undefined,
            rewritten_fallback: telemetry.rewrittenFallback || undefined,
            schema_hint_sent: telemetry.schemaHintSent || undefined,
            nudge_sent: telemetry.nudgeSent || undefined,
          } : {}),
          ...(reqInfo ? {
            rpc_method: reqInfo.rpc_method,
            rpc_id: getTelemetryRpcId(telemetry?.reqTelemetry),
            outer_tool: reqInfo.outer_tool,
            batch_size: reqInfo.batch_size,
            batch_mode: reqInfo.batch_mode,
            routes: reqInfo.routes,
            repos: reqInfo.repos,
            req_bytes: reqInfo.req_bytes,
            req_oversized: reqInfo.req_oversized || undefined,
          } : {}),
          ...(temp.oauthMeta ? { oauth_meta: temp.oauthMeta } : {}),
          res_headers: temp.upstreamHeaders ?? safeHeadersMeta(res.getHeaders()),
          stream: temp.streamObserver.summary(nowMs),
          ...(temp.errorCode ? { error_code: temp.errorCode } : {}),
          ...(temp.errorDetail ? { error_detail: String(temp.errorDetail).slice(0, 200) } : {}),
          ...(resErrorSummary ? { res_error_summary: resErrorSummary } : {}),
        });
      } catch {}
    };
    res.setHeader('x-webharness-request-id', requestId);
    diagnose('http_started');
    res.once('close', () => diagnose('http_completed', {
      method: req.method, status: res.statusCode, outcome: res.writableFinished ? 'finished' : 'disconnected',
      forwarded, has_auth: hasAuth, duration_ms: Math.round(performance.now() - startedAt),
      ...(resolvedClientPolicy ? {
        matched_rule: resolvedClientPolicy.matchedRule,
        rpc_budget_seconds: resolvedClientPolicy.rpcBudgetSeconds,
      } : {}),
    }));
    if (temp) {
      res.once('close', emitTempMeta);
      req.once('aborted', () => { temp.closeCause ??= 'client_aborted'; });
      req.on('error', err => {
        temp.closeCause ??= 'client_req_error';
        temp.errorCode ??= err?.code;
        temp.errorDetail ??= err?.message;
      });
    }
    if (closing || pending >= maxQueued) {
      if (temp) temp.closeCause = 'rejected_overloaded';
      res.writeHead(503); res.end('Gateway unavailable'); return;
    }
    // Never wake or burden 1MCP for unauthenticated DELETE /mcp teardowns (asleep or awake),
    // and when rejectUnauthMcp is enabled (production --enable-auth), fast-reject unauthenticated
    // POST /mcp and proxied/external GET /mcp requests with the OAuth Bearer challenge instead
    // of cold-waking 1MCP (direct loopback GET /mcp smoke probes remain allowed).
    const isLoopbackWs = isWebSessionAdapterRequest(req.headers) && isDirectLoopbackRequest(req);
    const isUnauthMcp = requireAuth && !hasAuth && pathname === '/mcp' && !isLoopbackWs;
    const fastRejectUnauthMcp = isUnauthMcp && (
      req.method === 'DELETE'
      || (rejectUnauthMcp && (req.method === 'POST' || !isDirectLoopbackRequest(req)))
    );
    if (fastRejectUnauthMcp) {
      if (temp) temp.closeCause = req.method === 'DELETE' ? 'unauth_delete_rejected' : 'unauth_mcp_rejected';
      req.resume();
      const body = JSON.stringify({ error: 'invalid_token', error_description: 'Missing Authorization header' });
      res.writeHead(401, {
        'www-authenticate': buildBearerChallenge(publicUrl),
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(body)),
        'cache-control': 'no-store',
      });
      res.end(body);
      return;
    }
    const isWebSession = isWebSessionAdapterRequest(req.headers);
    const adapterBudgetMs = (pathname === '/mcp' && req.method === 'POST')
      ? parseAdapterBudgetHeader(req)
      : null;
    const wsHints = (isWebSession && pathname === '/mcp' && req.method === 'POST' && typeof connectorHints === 'function')
      ? connectorHints()
      : null;
    const hasWsToolDescHints = Boolean(wsHints?.toolDescriptions && Object.keys(wsHints.toolDescriptions).length > 0);
    const loadedPolicy = (pathname === '/mcp' && req.method === 'POST' && !isWebSession)
      ? connectorPolicy()
      : null;
    if (loadedPolicy?.warnings?.length > 0 && loadedPolicy._sig !== lastWarnedPolicySig) {
      lastWarnedPolicySig = loadedPolicy._sig;
      diagnose('connector_policy_parse_warning', { warnings: loadedPolicy.warnings.slice(0, 8) });
    }
    const applyConnectorPolicy = Boolean(loadedPolicy && (
      loadedPolicy.default?.connectorMediaTools === false
      || loadedPolicy.default?.connectorWriteTools === false
      || loadedPolicy.default?.compatAnnotations === true
      || loadedPolicy.default?.rpcBudgetSeconds != null
      || (Array.isArray(loadedPolicy.clients) && loadedPolicy.clients.some(c =>
        c?.connectorWriteTools === false || c?.compatAnnotations === true || c?.rpcBudgetSeconds != null
      ))
      || (Array.isArray(loadedPolicy.clients) && loadedPolicy.clients.length > 0)
      || loadedPolicy.logClientIdentifiers === true
      || loadedPolicy.connectorWriteTools === false
    ));
    const captureTelemetry = typeof onTelemetry === 'function' && pathname === '/mcp' && req.method === 'POST';

    pending++; active++; cancelIdle();
    let upstream;
    let clientClosed = false;
    let upstreamFailed = false;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        // Rejected 401 probes (e.g. stale client DELETE /mcp teardowns) must not reset the idle sleep deadline.
        if (responseStatus !== 401) lastActivityAt = Date.now();
        active--;
        armIdle();
      }
    };
    res.once('close', () => {
      if (!res.writableFinished && !upstreamFailed) clientClosed = true;
      upstream?.destroy();
      release();
    });
    req.once('aborted', () => {
      clientClosed = true;
      upstream?.destroy();
      release();
    });
    // Pause incoming bodies while the backend starts unless we inspect a bounded prefix first.
    if (!applyConnectorPolicy && !captureTelemetry && !hasWsToolDescHints) req.pause();
    let timeout;
    let nudgeClaimed = false;
    let exploreNudgeClaimed = false;
    let activeNudgeKey = null;
    const releaseNudge = () => {
      if (nudgeClaimed && activeNudgeKey) {
        nudgeClaimed = false;
        releaseDevWriteNudgeClaim(activeNudgeKey);
      }
      if (exploreNudgeClaimed && activeNudgeKey) {
        exploreNudgeClaimed = false;
        releaseExplorationNudgeClaim(activeNudgeKey);
      }
    };
    res.once('close', releaseNudge);
    telemetry = captureTelemetry ? {
      emitted: false,
      sessionKey: sessionCatalogKey(req),
      clientRule: isWebSession ? 'websession' : 'default',
      clientInfo: null,
      userAgent: String(req.headers['user-agent'] || '').slice(0, 80) || null,
      rpcBudgetSeconds: adapterBudgetMs !== null ? Math.round(adapterBudgetMs / 1_000) : null,
      reqTelemetry: null,
      extraReqBytes: 0,
      observer: createResponseTelemetryObserver(),
      rewrittenText: null,
      contentEncoding: '',
      contentType: '',
      wakeMs: 0,
      blockedWrite: false,
      rewrittenFallback: false,
      schemaHintSent: false,
      nudgeSent: null,
    } : null;
    const emitTelemetry = () => {
      if (!telemetry || telemetry.emitted) return;
      telemetry.emitted = true;
      try {
        const reqInfo = telemetry.reqTelemetry
          ? (telemetry.extraReqBytes > 0
            ? {
              ...telemetry.reqTelemetry,
              req_bytes: (telemetry.reqTelemetry.req_bytes ?? 0) + telemetry.extraReqBytes,
              est_req_tokens: estimateTokens((telemetry.reqTelemetry.req_bytes ?? 0) + telemetry.extraReqBytes),
            }
            : telemetry.reqTelemetry)
          : null;
        const outcome = res.writableFinished ? 'finished' : 'disconnected';
        const resInfo = telemetry.observer.finalize({
          rewrittenText: telemetry.rewrittenText,
          contentEncoding: telemetry.contentEncoding,
          contentType: telemetry.contentType,
          rpcMethod: reqInfo?.rpc_method ?? null,
          rpcId: getTelemetryRpcId(telemetry.reqTelemetry),
          reqTelemetry: reqInfo,
          outcome,
        });
        let schemaChanged = false;
        if (reqInfo?.rpc_method === 'tools/list' && resInfo?.tools_sha256) {
          const ruleKey = telemetry.clientRule || 'default';
          const prevHash = lastToolsHashByClient.get(ruleKey);
          if (prevHash !== undefined && prevHash !== resInfo.tools_sha256) {
            schemaChanged = true;
          }
          lastToolsHashByClient.delete(ruleKey);
          lastToolsHashByClient.set(ruleKey, resInfo.tools_sha256);
          if (lastToolsHashByClient.size > MAX_SESSION_CATALOGS) {
            lastToolsHashByClient.delete(lastToolsHashByClient.keys().next().value);
          }
        }
        onTelemetry(buildTelemetryRecord({
          requestId,
          sessionKey: telemetry.sessionKey,
          clientRule: telemetry.clientRule,
          clientInfo: telemetry.clientInfo,
          userAgent: telemetry.userAgent,
          rpcBudgetSeconds: telemetry.rpcBudgetSeconds,
          reqTelemetry: reqInfo,
          resTelemetry: resInfo,
          status: res.statusCode,
          outcome,
          durationMs: Math.round(performance.now() - startedAt),
          wakeMs: telemetry.wakeMs,
          blockedWrite: telemetry.blockedWrite,
          rewrittenFallback: telemetry.rewrittenFallback,
          schemaHintSent: telemetry.schemaHintSent,
          schemaChanged,
          nudgeSent: telemetry.nudgeSent,
        }));
      } catch { /* Telemetry must never affect request handling. */ }
    };
    if (telemetry) res.once('close', emitTelemetry);
    try {
      let bufferedReqBody = null;
      let rewrittenToolName = null;
      let schemaHintToolName = null;
      let schemaHintDetail = null;
      let filterResponse = false;
      let wsHintFilter = false;
      let paginatedToolsList = false;
      let appendRunScriptHint = false;
      let activeExploreNudge = null;
      let toolCall = null;
      let commitDelivery = null;
      let loadedHints = null;
      let activeClientPolicy = null;
      let initClientInfo = null;
      let sessionCanUseFallback = false;
      if (applyConnectorPolicy || captureTelemetry || hasWsToolDescHints) {
        let prefix;
        try {
          prefix = await readBoundedPrefix(req, MAX_INSPECT_POST_BYTES, prefixReadTimeoutMs);
        } catch (error) {
          if (error?.code === 'PREFIX_TIMEOUT' && !res.destroyed && !res.headersSent) {
            if (temp) { temp.closeCause = 'prefix_timeout'; temp.errorCode = 'PREFIX_TIMEOUT'; }
            res.writeHead(408, { 'content-type': 'text/plain', 'connection': 'close', 'cache-control': 'no-store' });
            res.end('Request body timeout');
            req.destroy();
            return;
          }
          if (temp) { temp.closeCause ??= 'prefix_read_error'; temp.errorCode ??= error?.code; temp.errorDetail ??= error?.message; }
          if (!res.destroyed) res.destroy();
          return;
        }
        if (res.destroyed || req.aborted || closing) {
          if (closing && !res.destroyed && !res.headersSent) { res.writeHead(503); res.end('Gateway unavailable'); }
          return;
        }
        const bodyText = prefix.buffer.toString('utf8');
        if (telemetry) {
          telemetry.reqTelemetry = extractRequestTelemetry(bodyText, {
            exceeded: prefix.exceeded,
            totalBytes: prefix.buffer.length,
          });
        }
        if (!applyConnectorPolicy) {
          bufferedReqBody = prefix.exceeded
            ? { prefix: prefix.buffer, streamRemainder: true }
            : prefix.buffer;
          if (hasWsToolDescHints && !prefix.exceeded && shouldFilterResponseForRequest(bodyText)) {
            loadedHints = wsHints;
            filterResponse = true;
            wsHintFilter = true;
            paginatedToolsList = isPaginatedToolsListRequest(bodyText);
          }
        } else {
        const sessionKey = sessionCatalogKey(req);
        activeNudgeKey = nudgeHistoryKey(req);
        const reqIsInit = !prefix.exceeded && isInitializeRequest(bodyText);
        if (reqIsInit) {
          initClientInfo = extractInitializeClientInfo(bodyText);
          // Cache clientInfo on identified sessions or bearer principals; anonymous
          // pre-session initialize requests wait for 1MCP to assign mcp-session-id.
          if (initClientInfo && (req.headers['mcp-session-id'] || req.headers.authorization)) {
            updateSession(sessionKey, { clientInfoName: initClientInfo.name });
          }
        }
        const sessionState = sessions.get(sessionKey) ?? null;
        const knownClientInfoName = reqIsInit
          ? (initClientInfo?.name ?? null)
          : (sessionState?.clientInfoName ?? null);
        activeClientPolicy = resolveConnectorClientPolicy(loadedPolicy, {
          url: req.url,
          headers: req.headers,
          clientInfoName: knownClientInfoName,
        });
        resolvedClientPolicy = activeClientPolicy;
        if (telemetry) {
          telemetry.sessionKey = sessionKey;
          telemetry.clientRule = activeClientPolicy.matchedRule || 'default';
          telemetry.clientInfo = knownClientInfoName;
          telemetry.rpcBudgetSeconds = activeClientPolicy.rpcBudgetSeconds ?? null;
        }
        const hideWriteTools = activeClientPolicy.connectorWriteTools === false;
        const compatAnnotations = activeClientPolicy.compatAnnotations === true;
        const observedForSession = sessionState?.outerTools ?? null;
        const hiddenForSession = sessionState?.hiddenTools ?? null;

        if (!prefix.exceeded && shouldFilterResponseForRequest(bodyText)) {
          diagnose('connector_client_identified', {
            user_agent: String(req.headers['user-agent'] || '').slice(0, 160),
            client_info: typeof knownClientInfoName === 'string' ? knownClientInfoName.slice(0, 160) : null,
            query_client: typeof activeClientPolicy.queryClient === 'string' ? activeClientPolicy.queryClient.slice(0, 160) : null,
            matched_rule: activeClientPolicy.matchedRule,
            connector_write_tools: activeClientPolicy.connectorWriteTools,
            compat_annotations: compatAnnotations,
            banner: activeClientPolicy.banner,
            rpc_budget_seconds: activeClientPolicy.rpcBudgetSeconds,
          });
        }

        // Fail closed on blocking too: only block direct writes once local_fallback_dispatch
        // has been positively observed for this session/token/URL catalog so cold-restarted
        // restricted / trusted-dev / tag:dev-only clients are never bricked.
        sessionCanUseFallback = hideWriteTools
          && observedForSession instanceof Set
          && (observedForSession.has('local_fallback_dispatch') || observedForSession.has('fallback_dispatch'));
        const hideMediaTools = activeClientPolicy.connectorMediaTools === false;
        const media = hideMediaTools ? inspectMediaRequest(bodyText, prefix.exceeded) : {};
        const blocked = media.blocked ?? (sessionCanUseFallback
          ? (prefix.exceeded
            ? inspectBlockedConnectorToolCallPrefix(bodyText, hiddenForSession)
            : inspectBlockedConnectorToolCall(bodyText, hiddenForSession))
          : null);
        if (blocked !== null) {
          if (telemetry) {
            telemetry.blockedWrite = !media.blocked;
            telemetry.rewrittenText = blocked;
          }
          let drained = true;
          if (prefix.exceeded) {
            drained = await drainBoundedRemainder(req);
          }
          if (res.destroyed || req.aborted) return;
          const payload = Buffer.from(blocked, 'utf8');
          const respHeaders = {
            'content-type': 'application/json',
            'content-length': String(payload.length),
            'cache-control': 'no-store',
          };
          if (!drained) respHeaders.connection = 'close';
          res.writeHead(200, respHeaders);
          res.end(payload);
          return;
        }
        if (!prefix.exceeded) {
          loadedHints = typeof connectorHints === 'function' ? connectorHints() : null;
          const primaryExploreNudge = loadedHints?.explorationNudges?.[0];
          const usedNudgeServer = primaryExploreNudge && detectLocalServerCalls(bodyText).includes(primaryExploreNudge.server);
          if (usedNudgeServer) {
            recordLocalServerUse(activeNudgeKey, primaryExploreNudge.server);
          }
          if (hideWriteTools && detectDevWriteToolCall(bodyText)) {
            appendRunScriptHint = recordIngressDevWriteAndTryClaimNudge(activeNudgeKey);
            nudgeClaimed = appendRunScriptHint;
          }
          if (!appendRunScriptHint && primaryExploreNudge && !usedNudgeServer) {
            const exploreKind = detectDevExplorationToolCall(bodyText);
            if (exploreKind) {
              activeExploreNudge = recordExplorationAndTryClaimNudge(activeNudgeKey, exploreKind, primaryExploreNudge);
              exploreNudgeClaimed = Boolean(activeExploreNudge);
            }
          }
          const rewrittenReq = hideWriteTools
            ? rewriteConnectorFallbackDevCall(bodyText, observedForSession)
            : null;
          const workingReqBody = rewrittenReq !== null ? rewrittenReq.body : bodyText;
          if (rewrittenReq !== null) {
            rewrittenToolName = rewrittenReq.rewrittenName;
            if (telemetry) telemetry.rewrittenFallback = true;
          }
          bufferedReqBody = workingReqBody !== bodyText
            ? Buffer.from(workingReqBody, 'utf8')
            : prefix.buffer;
          // Watch for 1MCP's bare schema_input_invalid on fast-pathed dev_* calls,
          // direct outer dev_* calls, and outer local_fallback_dispatch calls when
          // connector policy is active for this client (never on permissive clients).
          if (rewrittenToolName) {
            schemaHintToolName = rewrittenToolName;
          } else if (hideWriteTools || compatAnnotations) {
            const directDev = extractDirectOuterDevToolName(bodyText);
            if (directDev) {
              schemaHintToolName = directDev;
            } else {
              const fallbackHint = extractFallbackDispatchSchemaHint(bodyText);
              if (fallbackHint) {
                schemaHintToolName = fallbackHint.toolName;
                schemaHintDetail = fallbackHint.detail;
              }
            }
          }
          const hasToolDescHints = Boolean(loadedHints?.toolDescriptions && Object.keys(loadedHints.toolDescriptions).length > 0);
          filterResponse = media.discovery || ((hideMediaTools || hideWriteTools || compatAnnotations || hasToolDescHints) && shouldFilterResponseForRequest(bodyText));
          paginatedToolsList = filterResponse && isPaginatedToolsListRequest(bodyText);
          if (toolHook && !filterResponse && isToolRequest(bodyText)) {
            toolCall = invokeHook(toolHook, { matchedRule: activeClientPolicy?.matchedRule, bodyText });
            if (toolCall) {
              res.once('close', () => {
                invokeHook(toolCall.finish, {
                  ok: Boolean(res.writableFinished && !upstreamFailed && !req.aborted && responseStatus >= 200 && responseStatus < 300),
                });
              });
            }
          }
        } else {
          // Oversized POST body (>256 KiB) cannot be initialize/tools/list; forward prefix + remainder.
          bufferedReqBody = { prefix: prefix.buffer, streamRemainder: true };
        }
        }
      }

      const wakeStart = performance.now();
      await Promise.race([ensureReady(), new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Backend startup timed out')), startupMs);
      })]);
      const wakeElapsed = Math.round(performance.now() - wakeStart);
      if (telemetry) telemetry.wakeMs = wakeElapsed;
      if (temp) temp.wakeMs = wakeElapsed;
      if (res.destroyed || req.aborted || closing) { releaseNudge(); return; }
      forwarded = true;
      diagnose('http_forwarding');
      const forwardHeaders = { ...req.headers, 'x-webharness-request-id': requestId };
      delete forwardHeaders['x-webharness-rpc-budget-ms'];
      if (activeClientPolicy?.rpcBudgetSeconds != null) {
        forwardHeaders['x-webharness-rpc-budget-ms'] = String(activeClientPolicy.rpcBudgetSeconds * 1_000);
      } else if (adapterBudgetMs !== null) {
        forwardHeaders['x-webharness-rpc-budget-ms'] = String(adapterBudgetMs);
      }
      if (Buffer.isBuffer(bufferedReqBody)) {
        delete forwardHeaders['transfer-encoding'];
        forwardHeaders['content-length'] = String(bufferedReqBody.length);
      }
      if (rewrittenToolName && forwardHeaders['mcp-name'] === 'local_fallback_dispatch') {
        forwardHeaders['mcp-name'] = rewrittenToolName;
      }
      const watchSchemaHint = Boolean(schemaHintToolName);
      const watchExploreHint = Boolean(activeExploreNudge);
      const watchToolResponse = Boolean(toolCall);
      if (filterResponse || appendRunScriptHint || watchExploreHint || watchSchemaHint || watchToolResponse) {
        forwardHeaders['accept-encoding'] = 'identity';
      }
      if (temp) temp.upstreamReqAtMs = performance.now();
      upstream = http.request({ hostname: '127.0.0.1', port: backendPort,
        method: req.method, path: req.url, headers: forwardHeaders }, (response) => {
        responseStatus = response.statusCode;
        const headers = [];
        if (initClientInfo && response.headers['mcp-session-id']) {
          updateSession(sessionCatalogKey(req, response.headers), { clientInfoName: initClientInfo.name });
        }
        if (temp) {
          temp.upstreamHeaderMs = Math.round(performance.now() - temp.upstreamReqAtMs);
          temp.upstreamHeaders = safeHeadersMeta(response.headers);
          if (req.method === 'GET' && pathname === '/mcp' && response.statusCode === 200) {
            tempMeta('sse_opened', {
              request_id: requestId,
              ...temp.reqMeta,
              wake_ms: temp.wakeMs,
              upstream_header_ms: temp.upstreamHeaderMs,
              status: response.statusCode,
              res_headers: temp.upstreamHeaders,
            });
          }
          response.once('end', () => { temp.upstreamEnded = true; });
          response.once('aborted', () => { temp.closeCause ??= 'upstream_aborted'; });
          response.once('close', () => { if (!temp.upstreamEnded) temp.closeCause ??= 'upstream_closed_early'; });
          response.on('error', err => {
            temp.closeCause ??= 'upstream_res_error';
            temp.errorCode ??= err?.code;
            temp.errorDetail ??= err?.message;
          });
        }
        if (telemetry) {
          if (response.headers['mcp-session-id']) {
            telemetry.sessionKey = sessionCatalogKey(req, response.headers);
          }
          telemetry.contentEncoding = String(response.headers['content-encoding'] || '');
          telemetry.contentType = String(response.headers['content-type'] || '');
        }
        const contentType = String(response.headers['content-type'] || '').toLowerCase();
        const isSse = contentType.includes('text/event-stream');
        const shouldRewrite = (filterResponse || appendRunScriptHint || watchExploreHint || watchSchemaHint || watchToolResponse)
          && response.statusCode >= 200 && response.statusCode < 300
          && (contentType.includes('application/json') || isSse);
        if (shouldRewrite) {
          const maxBufferBytes = filterResponse
            ? MAX_FILTER_RESPONSE_BYTES
            : (watchToolResponse
              ? MAX_TOOL_RESPONSE_BYTES
              : ((appendRunScriptHint || watchExploreHint) ? MAX_NUDGE_RESPONSE_BYTES : MAX_SCHEMA_HINT_RESPONSE_BYTES));
          const maxSseHoldMs = (appendRunScriptHint || watchExploreHint || watchToolResponse) ? MAX_NUDGE_SSE_HOLD_MS : MAX_SCHEMA_HINT_SSE_HOLD_MS;
          const respChunks = [];
          let respBytes = 0;
          let passthrough = false;
          let sseHoldTimer;
          const onResponseError = () => {
            upstreamFailed = true;
            clearTimeout(sseHoldTimer);
            releaseNudge();
            invokeHook(toolCall?.finish, { ok: false, error: 'upstream_response_error' });
            res.destroy();
          };
          const flushPassthrough = () => {
            clearTimeout(sseHoldTimer);
            if (passthrough || res.destroyed) return;
            passthrough = true;
            releaseNudge();
            response.off('data', onData);
            response.off('end', onEnd);
            for (let i = 0; i < response.rawHeaders.length; i += 2) {
              if (response.rawHeaders[i].toLowerCase() !== 'x-webharness-request-id') headers.push(response.rawHeaders[i], response.rawHeaders[i + 1]);
            }
            res.writeHead(response.statusCode, headers);
            for (const c of respChunks) {
              telemetry?.observer.observe(c);
              res.write(c);
            }
            respChunks.length = 0;
            if (telemetry) response.on('data', chunk => telemetry.observer.observe(chunk));
            if (temp) response.on('data', chunk => temp.streamObserver.observe(chunk));
            response.once('end', () => res.addTrailers(response.trailers));
            response.pipe(res);
          };
          const onData = chunk => {
            temp?.streamObserver.observe(chunk);
            respChunks.push(chunk);
            respBytes += chunk.length;
            if (respBytes > maxBufferBytes) {
              if (filterResponse) {
                clearTimeout(sseHoldTimer);
                respChunks.length = 0;
                response.off('data', onData);
                response.off('end', onEnd);
                response.off('error', onResponseError);
                response.on('error', () => {});
                if (!res.destroyed && !res.headersSent) {
                  res.writeHead(502, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
                  res.end('Backend response exceeded connector policy filter limit');
                }
                response.destroy();
                return;
              }
              flushPassthrough();
            }
          };
          const onEnd = () => {
            clearTimeout(sseHoldTimer);
            if (res.destroyed || passthrough) return;
            const rawBuf = Buffer.concat(respChunks);
            const decoded = decodeResponseBody(rawBuf, response.headers['content-encoding']);
            if (!decoded.ok) {
              releaseNudge();
              if (filterResponse) {
                res.writeHead(502, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
                res.end('Unsupported backend content encoding for connector policy filtering');
                return;
              }
              for (let i = 0; i < response.rawHeaders.length; i += 2) {
                if (response.rawHeaders[i].toLowerCase() !== 'x-webharness-request-id') headers.push(response.rawHeaders[i], response.rawHeaders[i + 1]);
              }
              res.writeHead(response.statusCode, headers);
              res.end(rawBuf);
              return;
            }
            const rawText = decoded.buffer.toString('utf8');
            let rewritten = null;
            if (filterResponse) {
              const respSessionKey = sessionCatalogKey(req, response.headers);
              const priorCatalog = sessions.get(respSessionKey)?.outerTools ?? sessions.get(sessionCatalogKey(req))?.outerTools ?? null;
              const priorHasFallback = priorCatalog instanceof Set
                && (priorCatalog.has('local_fallback_dispatch') || priorCatalog.has('fallback_dispatch'));
              const knownHasFallback = Boolean(paginatedToolsList && priorHasFallback);
              const allowBannerWithoutTools = urlAllowsLocalFallback(req.url)
                && (!(priorCatalog instanceof Set) || priorHasFallback);
              const observedOuterTools = new Set();
              const observedHiddenTools = new Set();
              const filterOpts = wsHintFilter
                ? {
                  knownHasFallback,
                  allowBannerWithoutTools: false,
                  hideWriteTools: false,
                  compatAnnotations: false,
                  banner: 'none',
                  rpcBudgetSeconds: null,
                  connectorHints: loadedHints,
                  attachHintMeta: true,
                }
                : {
                  knownHasFallback,
                  allowBannerWithoutTools,
                  hideMediaTools: activeClientPolicy?.connectorMediaTools === false,
                  hideWriteTools: activeClientPolicy?.connectorWriteTools === false,
                  compatAnnotations: activeClientPolicy?.compatAnnotations === true,
                  banner: activeClientPolicy?.banner ?? 'default',
                  rpcBudgetSeconds: activeClientPolicy?.rpcBudgetSeconds ?? null,
                  connectorHints: loadedHints,
                };
              rewritten = isSse
                ? filterMcpSsePayload(rawText, observedHiddenTools, observedOuterTools, filterOpts)
                : filterMcpJsonPayload(rawText, observedHiddenTools, observedOuterTools, filterOpts);
              if (observedOuterTools.size > 0) {
                recordSessionCatalog(respSessionKey, observedOuterTools, observedHiddenTools, { merge: paginatedToolsList });
              }
            } else {
              let working = rawText;
              if (watchSchemaHint) {
                const hintOpts = {
                  includeLocalSchemaHint: sessionCanUseFallback,
                  ...(schemaHintDetail ? { detail: schemaHintDetail } : {}),
                };
                const schemaEnriched = isSse
                  ? appendSchemaHintToMcpSsePayload(working, schemaHintToolName, hintOpts)
                  : appendSchemaHintToMcpJsonPayload(working, schemaHintToolName, hintOpts);
                if (schemaEnriched !== null) {
                  working = schemaEnriched;
                  rewritten = working;
                  if (telemetry) telemetry.schemaHintSent = true;
                }
              }
              if (appendRunScriptHint) {
                const nudged = isSse ? appendHintToMcpSsePayload(working) : appendHintToMcpJsonPayload(working);
                if (nudged !== null) {
                  working = nudged;
                  rewritten = nudged;
                  nudgeClaimed = false;
                  commitDevWriteNudge(activeNudgeKey ?? nudgeHistoryKey(req));
                  if (telemetry) telemetry.nudgeSent = 'write_batch';
                } else {
                  releaseNudge();
                }
              }
              if (watchExploreHint && activeExploreNudge) {
                const shouldAppendExplore = !activeExploreNudge.noisyOnly || isNoisyDevSearchResponse(working);
                const nudged = shouldAppendExplore
                  ? (isSse ? appendHintToMcpSsePayload(working, activeExploreNudge.tip) : appendHintToMcpJsonPayload(working, activeExploreNudge.tip))
                  : null;
                if (nudged !== null) {
                  working = nudged;
                  rewritten = nudged;
                  exploreNudgeClaimed = false;
                  commitExplorationNudge(activeNudgeKey ?? nudgeHistoryKey(req));
                  if (telemetry) telemetry.nudgeSent = 'explore_satori';
                } else {
                  releaseNudge();
                }
              }
              if (toolCall) {
                const result = invokeHook(toolCall.rewrite, working, isSse);
                if (typeof result?.text === 'string') {
                  working = result.text;
                  rewritten = working;
                  commitDelivery = result.delivered;
                  if (telemetry && !telemetry.nudgeSent) telemetry.nudgeSent = result.kind;
                }
              }
            }
            if (telemetry) {
              telemetry.rewrittenText = rewritten !== null ? rewritten : rawText;
            }
            if (temp) {
              temp.rewrittenText = rewritten !== null ? rewritten : rawText;
            }
            const finalBuf = rewritten !== null ? Buffer.from(rewritten, 'utf8') : decoded.buffer;
            for (let i = 0; i < response.rawHeaders.length; i += 2) {
              const name = response.rawHeaders[i].toLowerCase();
              if (name === 'x-webharness-request-id' || name === 'content-length' || name === 'transfer-encoding') continue;
              if (decoded.decoded && name === 'content-encoding') continue;
              headers.push(response.rawHeaders[i], response.rawHeaders[i + 1]);
            }
            headers.push('content-length', String(finalBuf.length));
            if (commitDelivery) {
              const commit = commitDelivery;
              res.once('close', () => {
                if (res.writableFinished && !clientClosed && !req.aborted) invokeHook(commit);
              });
            }
            res.writeHead(response.statusCode, headers);
            res.end(finalBuf);
          };
          // Do not delay keepalives on long-running SSE tool calls for best-effort hints.
          if (!filterResponse && isSse) {
            sseHoldTimer = setTimeout(flushPassthrough, maxSseHoldMs);
            sseHoldTimer.unref?.();
          }
          response.on('data', onData);
          response.on('error', onResponseError);
          response.once('end', onEnd);
          return;
        }
        releaseNudge();
        for (let i = 0; i < response.rawHeaders.length; i += 2) {
          if (response.rawHeaders[i].toLowerCase() !== 'x-webharness-request-id') headers.push(response.rawHeaders[i], response.rawHeaders[i + 1]);
        }
        res.writeHead(response.statusCode, headers);
        if (telemetry || temp) {
          response.on('data', chunk => {
            telemetry?.observer.observe(chunk);
            temp?.streamObserver.observe(chunk);
          });
        }
        response.on('error', () => { upstreamFailed = true; res.destroy(); });
        response.once('end', () => res.addTrailers(response.trailers));
        response.pipe(res);
      });
      upstream.on('error', (error) => {
        releaseNudge();
        invokeHook(toolCall?.finish, { ok: false, error: error?.code || error?.message || 'upstream_error' });
        // Client-initiated disconnects destroy the upstream socket intentionally; do not
        // misreport them as backend failures or poison healthy backend state.
        if (clientClosed || req.aborted) return;
        if (temp) {
          temp.closeCause ??= 'upstream_error';
          temp.errorCode ??= error?.code || 'BACKEND_CONNECTION_FAILED';
          temp.errorDetail ??= error?.message;
        }
        diagnose('http_failed', { error_code: 'BACKEND_CONNECTION_FAILED', mutation_state: 'unknown' });
        // Never replay a request: it may already have performed a mutation.
        setBackendState('failed', 'upstream_error', { error: error?.message }); lastFailure = true; cancelIdle();
        if (!res.headersSent) { res.writeHead(502); res.end('Backend connection failed'); }
        else res.destroy();
      });
      if (Buffer.isBuffer(bufferedReqBody)) {
        upstream.end(bufferedReqBody);
      } else if (bufferedReqBody && bufferedReqBody.streamRemainder) {
        if (req.readableEnded) {
          upstream.addTrailers(req.trailers);
          upstream.end(bufferedReqBody.prefix);
        } else {
          upstream.write(bufferedReqBody.prefix);
          if (telemetry) req.on('data', chunk => { telemetry.extraReqBytes += chunk.length; });
          req.once('end', () => upstream.addTrailers(req.trailers));
          req.pipe(upstream);
          req.resume();
        }
      } else {
        if (temp && (req.method === 'POST' || req.method === 'PUT')) {
          const oauthChunks = [];
          let oauthBytes = 0;
          req.on('data', chunk => {
            if (oauthBytes < 8192) {
              oauthChunks.push(chunk.subarray(0, 8192 - oauthBytes));
              oauthBytes += chunk.length;
            }
          });
          req.once('end', () => {
            if (oauthChunks.length > 0) {
              temp.oauthMeta = extractOAuthMeta(Buffer.concat(oauthChunks).toString('utf8'), req.headers['content-type']);
            }
          });
        }
        req.once('end', () => upstream.addTrailers(req.trailers));
        req.pipe(upstream);
        req.resume();
      }
    } catch (error) {
      releaseNudge();
      if (temp) {
        temp.closeCause ??= 'backend_unavailable';
        temp.errorCode ??= error?.code || 'BACKEND_UNAVAILABLE';
        temp.errorDetail ??= error?.message;
      }
      diagnose('http_failed', { error_code: 'BACKEND_UNAVAILABLE', mutation_state: forwarded ? 'unknown' : 'not_forwarded' });
      if (!res.destroyed) { res.writeHead(503); res.end('Backend unavailable'); }
    } finally { clearTimeout(timeout); pending--; armIdle(); }
  });
  const rejectUpgrade = (_req, socket) => { socket.end('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); };
  server.on('clientError', (err, socket) => {
    tempMeta('client_error', { code: err?.code, message: err?.message, bytes_read: socket?.bytesRead });
  });
  server.on('connect', rejectUpgrade); server.on('upgrade', rejectUpgrade);
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        if (idleMs === 0 && !closing) {
          void ensureReady().catch(() => {});
        }
        resolve();
      });
    }),
    close: async ({ managed = false } = {}) => {
      closing = true; managedClosing = managed; startupController?.abort(new Error('shutting down'));
      cancelIdle(); server.close();
      for (const socket of sockets) socket.destroy();
      if (startPromise) await startPromise.catch(() => {});
      if (!managed) await stop();
    },
  };
}

// Each controller has its own process group. Abort terminates and reaps it
// before the caller runs the existing scoped backend cleanup. 1MCP's own
// setsid group remains owned by common.sh and is stopped by that cleanup.
export function runBackendControl(control, action, { signal } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [control, action], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
    let aborted = false, termination;
    const killGroup = kind => {
      if (!child.pid) return;
      try { process.kill(-child.pid, kind); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    const abort = () => {
      if (aborted) return;
      aborted = true;
      killGroup('SIGTERM');
      termination = new Promise(done => setTimeout(() => { killGroup('SIGKILL'); done(); }, 500));
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.once('error', error => { signal?.removeEventListener('abort', abort); reject(error); });
    child.once('close', async code => {
      signal?.removeEventListener('abort', abort);
      if (termination) await termination;
      if (aborted) reject(signal.reason);
      else if (code === 0) resolve();
      else reject(new Error(`${action} exited ${code}`));
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const control = fileURLToPath(new URL('./backend-control.sh', import.meta.url));
  const stateRoot = process.env.BRIDGE_STATE_DIR || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'mcp-dev-bridge');
  const diagnostics = createHttpDiagnosticLog(path.join(stateRoot, 'logs', 'wake-proxy-calls.log'));
  const telemetryEnabled = process.env.BRIDGE_TELEMETRY_ENABLED !== '0';
  const telemetryLog = telemetryEnabled
    ? createHttpDiagnosticLog(path.join(stateRoot, 'logs', 'telemetry.jsonl'), {
      maxBytes: 25 * 1024 * 1024,
      maxFiles: 4,
      maxQueued: 256,
      maxRecordBytes: 16384,
    })
    : null;
  const tempMetaLog = createTempMetaLogger({
    file: path.join(stateRoot, 'logs', 'temp-wake-proxy-meta.jsonl'),
  });
  const rawWakeIdleMs = process.env.BRIDGE_WAKE_IDLE_MS;
  const toolHook = await loadToolHook(process.env.BRIDGE_TOOL_HOOK);
  const proxy = createWakeProxy({ port: Number(process.env.MCP_ONE_MCP_PORT || 3050),
    backendPort: Number(process.env.BRIDGE_BACKEND_PORT || (Number(process.env.MCP_ONE_MCP_PORT || 3050) + 10)),
    idleMs: rawWakeIdleMs === undefined || rawWakeIdleMs === '' ? 1800000 : Number(rawWakeIdleMs),
    startupMs: Number(process.env.BRIDGE_WAKE_STARTUP_MS || 30000),
    uploadStateDir: path.join(stateRoot, 'dev'),
    publicUrl: process.env.MCP_PUBLIC_URL || process.env.TUNNEL_URL || '',
    rejectUnauthMcp: process.env.BRIDGE_REQUIRE_AUTH !== '0',
    hasActiveLeases: () => hasActiveRuntimeLeases(process.env.MCP_LIFECYCLE_LEASE_DIR),
    connectorHints: createConnectorHintsLoader(path.join(stateRoot, 'local-1mcp', 'connector-hints.json')),
    toolHook,
    onTelemetry: telemetryLog ? telemetryLog.log : null,
    onTempMeta: tempMetaLog.enabled ? tempMetaLog.log : null,
    startBackend: signal => runBackendControl(control, 'start', { signal }),
    stopBackend: () => runBackendControl(control, 'stop'), onDiagnostic: diagnostics.log });
  let shutdown;
  const close = managed => {
    shutdown ??= proxy.close({ managed }).finally(async () => {
      await Promise.allSettled([diagnostics.flush(), telemetryLog?.flush(), tempMetaLog.flush()]);
      process.exit(0);
    });
  };
  process.once('SIGUSR2', () => close(true)); // Lifecycle owner stops the backend under its held lock.
  process.once('SIGTERM', () => close(false)); process.once('SIGINT', () => close(false));
  await publishUploadOrigin(path.join(stateRoot, 'dev'), process.env.MCP_PUBLIC_URL || process.env.TUNNEL_URL || '')
    .catch(error => console.error(`Upload links are unavailable: ${error.message}`));
  await proxy.listen();
}
