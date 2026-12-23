import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, readlinkSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { OperationCore } from './core.mjs';
import { compactInstructions, extractExtensionHints, webSessionInstructions, decodeToolName, parseToolName, toolListSnapshot, enhancedSnapshot, parseWait, prefersPlainText, parseBearerToken, parseCapabilityToken, parseClientNonce, parseRequest, parseUniversalRequest, renderBridgeError, renderChunk, renderOperation, toolSignature, upstreamUnavailable } from './protocol.mjs';
import { parseMaxResultBytes, shapeResultForLimit } from './result-spool.mjs';
import { isValidWatchId, resolveClaiveStateDir, resolvePushHostId, resolvePushWatchDir } from '../pi-dev/push-watch.mjs';
import { PushHub } from './push-hub.mjs';
import { ResidentBus, createResidentRouteHandler } from './resident-bus.mjs';
import { GEMINI_TURN_LOG_MAX_BYTES, parseGeminiTurnEvents, storeGeminiTurnEvents } from './gemini-turn-log.mjs';
import {
  GEMINI_TEMP_TURN_LOG_MAX_REQUEST_BYTES,
  appendTempGeminiTurnEvents,
  parseTempGeminiTurnEvents,
} from './gemini-turn-temp-log.mjs';
import { createTempMetaLogger, extractRequestMeta } from '../../lib/bridge/temp-meta-log.mjs';

const host = process.env.WEBSESSION_ADAPTER_HOST || '127.0.0.1';
const port = Number.parseInt(process.env.WEBSESSION_ADAPTER_PORT || '3051', 10);
const stateBase = process.env.XDG_STATE_HOME || join(process.env.HOME || homedir(), '.local', 'state');
const bridgeStateDir = process.env.BRIDGE_STATE_DIR || join(stateBase, 'mcp-dev-bridge');
const stateDir = process.env.WEBSESSION_ADAPTER_STATE_DIR || join(bridgeStateDir, 'websession-adapter');
const tempMetaLogFile = process.env.WEBSESSION_ADAPTER_TEMP_META_LOG
  || (process.env.BRIDGE_STATE_DIR
    ? join(bridgeStateDir, 'logs', 'temp-websession-meta.jsonl')
    : process.env.WEBSESSION_ADAPTER_STATE_DIR
      ? join(stateDir, 'logs', 'temp-websession-meta.jsonl')
      : join(bridgeStateDir, 'logs', 'temp-websession-meta.jsonl'));
const tempMetaLog = createTempMetaLogger({
  file: tempMetaLogFile,
});
const evidencePath = join(stateDir, 'probe.jsonl');
const rotatedEvidencePath = `${evidencePath}.1`;
const maxEvidenceBytes = Number.parseInt(process.env.WEBSESSION_ADAPTER_MAX_EVIDENCE_BYTES || String(4 * 1024 * 1024), 10);
const configuredPublicBase = (process.env.WEBSESSION_ADAPTER_PUBLIC_URL || '').replace(/\/$/, '');
const mcpUrl = process.env.WEBSESSION_ADAPTER_MCP_URL || '';
const oauthCallbackUrl = process.env.WEBSESSION_ADAPTER_OAUTH_CALLBACK_URL || 'http://127.0.0.1:3052/callback';
const maxJsonBodyBytes = Number.parseInt(process.env.WEBSESSION_ADAPTER_MAX_JSON_BODY_BYTES || String(1024 * 1024), 10);
const toolTimeoutMs = Number.parseInt(process.env.WEBSESSION_ADAPTER_TOOL_TIMEOUT_MS || '120000', 10);
const pushHostId = resolvePushHostId(process.env);
const pushSocketPath = process.env.WEBSESSION_ADAPTER_PUSH_SOCKET || join(stateDir, 'push-callback.sock');
const pushWatchDir = resolvePushWatchDir(process.env);
const claiveStateDir = resolveClaiveStateDir(process.env);
const clientScript = readFileSync(new URL('./client.sh', import.meta.url));
const clientPython = readFileSync(new URL('./client.py', import.meta.url));
const masterAccessTtlSeconds = 6 * 60 * 60;

if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WEBSESSION_ADAPTER_PORT must be 1..65535');
if (!Number.isInteger(maxEvidenceBytes) || maxEvidenceBytes < 4096) throw new Error('WEBSESSION_ADAPTER_MAX_EVIDENCE_BYTES must be at least 4096');
if (!Number.isInteger(maxJsonBodyBytes) || maxJsonBodyBytes < 1024 || maxJsonBodyBytes > 1024 * 1024) {
  throw new Error('WEBSESSION_ADAPTER_MAX_JSON_BODY_BYTES must be 1024..1048576');
}
if (!Number.isInteger(toolTimeoutMs) || toolTimeoutMs < 1000 || toolTimeoutMs > 600000) {
  throw new Error('WEBSESSION_ADAPTER_TOOL_TIMEOUT_MS must be 1000..600000');
}

mkdirSync(stateDir, { recursive: true, mode: 0o700 });
chmodSync(stateDir, 0o700);
const operationCore = new OperationCore({ stateDir, mcpUrl, callbackUrl: oauthCallbackUrl, toolTimeoutMs });
operationCore.start();
operationCore.store.getOrCreatePushKey();
const pushHub = new PushHub({
  hostId: pushHostId,
  socketPath: pushSocketPath,
  watchDir: pushWatchDir,
  claiveStateDir,
});
pushHub.start();
const residentEnabled = process.env.WEBSESSION_RESIDENT_ENABLED === '1';
const residentBus = residentEnabled
  ? new ResidentBus({
    stateDir: process.env.WEBSESSION_RESIDENT_STATE_DIR || join(stateDir, 'resident'),
    maxStitches: process.env.WEBSESSION_RESIDENT_MAX_STITCHES,
    maxHeals: process.env.WEBSESSION_RESIDENT_MAX_HEALS,
    stitchCallThreshold: process.env.WEBSESSION_RESIDENT_STITCH_CALL_THRESHOLD,
  })
  : null;
residentBus?.start();
const handleResidentRequest = residentBus ? createResidentRouteHandler(residentBus) : null;

let evidenceModeVerified = false;

function rotateEvidenceIfNeeded() {
  try {
    if (statSync(evidencePath).size < maxEvidenceBytes) return;
    rmSync(rotatedEvidencePath, { force: true });
    renameSync(evidencePath, rotatedEvidencePath);
    evidenceModeVerified = false;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    evidenceModeVerified = false;
  }
}

function recordEvidence(req, url, route, extra = {}) {
  rotateEvidenceIfNeeded();
  const entry = {
    at: new Date().toISOString(),
    request_id: randomUUID(),
    route,
    method: req.method,
    path: url.pathname,
    query: url.search,
    host: req.headers.host || '',
    user_agent: req.headers['user-agent'] || '',
    forwarded_proto: req.headers['x-forwarded-proto'] || '',
    cf_ray: req.headers['cf-ray'] || '',
    ...extra,
  };
  appendFileSync(evidencePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', flag: 'a', mode: 0o600 });
  if (!evidenceModeVerified) {
    chmodSync(evidencePath, 0o600);
    evidenceModeVerified = true;
  }
  return entry;
}

function requestLogPath(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] === 'v1' && parts[1] === 's') {
    return parts[3] ? `/v1/s/{secret}/${parts[3]}` : '/v1/s/{secret}';
  }
  if (parts[0] === 'v1' && parts[1] === 'operations') {
    return parts[4] === 'chunk'
      ? '/v1/operations/{secret}/{operation}/chunk/{chunk}'
      : '/v1/operations/{secret}/{operation}';
  }
  return url.pathname;
}

function sendText(res, status, body, plain = false) {
  const req = res.req;
  if (!plain && req?.headers?.accept?.includes('text/html')) {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    const escaped = body
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>WebSession Bridge</title></head><body><pre>${escaped}</pre></body></html>\n`);
    return;
  }
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(body.endsWith('\n') ? body : `${body}\n`);
}

function sendJson(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(`${JSON.stringify(value)}\n`);
}

function sendFailure(res, error) {
  if (res.destroyed || res.writableEnded) return;
  if (upstreamUnavailable(error)) {
    res.writeHead(503, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'retry-after': '5',
    });
    res.end(JSON.stringify({
      protocol: 'WEBSESSION-MCP-BRIDGE/1',
      state: 'rejected',
      code: 'backend_unavailable',
      retry_after: 5,
    }) + '\n');
    return;
  }
  sendJson(res, 500, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'internal_error' });
}

function decodeSegment(value, label) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`invalid ${label} encoding`);
  }
}

function boundedToken(value, label) {
  const decoded = decodeSegment(value, label);
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(decoded)) throw new Error(`invalid ${label}`);
  return decoded;
}

function publicBase(req) {
  if (configuredPublicBase) return configuredPublicBase;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host || `${host}:${port}`}`;
}

async function readBoundedBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error(`body exceeds ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// URL positions carry an ordinary capability only. The master bearer is a header
// credential: it is never accepted from a path, even when its shape matches the
// 43-character capability form. Ordinary capabilities keep working unchanged.
function urlCapability(segment) {
  const capability = parseCapabilityToken(segment);
  return capability && !operationCore.store.masterBearerMatches(capability) ? capability : undefined;
}

async function handleUniversalGet(req, res, parts) {
  const base = publicBase(req);

  if (parts[0] !== 'v1') {
    sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
    return true;
  }

  if (parts[1] === 'about' && parts.length === 2) {
    sendText(res, 200, [
      'WEBSESSION-MCP-BRIDGE/1',
      'state: ready',
      'universal_profile: universal-get-v1',
      'enhanced_profile: json-post-v1',
      'inline_request_max_chars: 256',
      `enhanced_json_max_bytes: ${maxJsonBodyBytes}`,
      'fast_wait_ms: 1900',
      'long_poll_max_seconds: 90',
      `call_url: ${base}/v1/calls`,
      `call_recovery_url: ${base}/v1/calls/by-key`,
      'call_recovery: Keep the original Idempotency-Key before POST. After a lost initial receipt, GET call_recovery_url with the same key and Bearer capability. Lookup never dispatches. A missing receipt does not prove nothing ran.',
      `batch_url: ${base}/v1/batch`,
      `cwd_url: ${base}/v1/cwd`,
      'call_body: {"version":1,"tool":"<tool_name>","arguments":{...}}',
      'call_headers: Authorization: Bearer <capability>; Content-Type: application/json; Idempotency-Key: <fresh nonce>',
      'idempotency_key: Generate in your runtime (Python: uuid.uuid4().hex or secrets.token_urlsafe(16)); must match ^[A-Za-z0-9._-]{1,64}$. Do not rely on uuidgen or /proc/sys/kernel/random/uuid in a sandbox. Prefer the served Python client.',
      'operation_results: Poll the returned status_url verbatim (optional wait query only); do not reconstruct tokens or operation IDs. For completed with chunk_count > 1, fetch chunk_base_url + numbers 1 through chunk_count and join content in order. A not_found response does not justify resubmitting the call; never automatically retry unknown_outcome.',
      'batch: Discover local_tool_batch (same Local server/tool) or local_fallback_dispatch(calls:[...]) (mixed Dev/Local parallel or sequential batches) in the authenticated tool catalog when available.',
      'multi_file_edit: Discover dev_edit in the authenticated tool catalog; it supports edits to multiple existing files in one call.',
      `raw_url: ${base}/v1/raw?path=<absolute-tmp-file-path> (Bearer capability required; maximum 10 MiB)`,
      `push_health_url: ${base}/v1/push/health (direct loopback or dedicated push key from push-key.txt, not capability bearer)`,
      `push_wait_url: ${base}/v1/push/wait/<watch_id>?wait=<0..25> (direct loopback or dedicated push key from push-key.txt, not capability bearer)`,
      `client_url: ${base}/v1/client.sh`,
      `client_python_url: ${base}/v1/client.py`,
      `pair_url: ${base}/v1/pair`,
      `tool_timeout_ms: ${toolTimeoutMs}`,
    ].join('\n'));
    return true;
  }

  if (parts[1] !== 's') {
    sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
    return true;
  }

  if (parts[3] === 'tools' && parts.length === 4) {
    const capability = urlCapability(parts[2]);
    const access = capability ? await operationCore.permittedTools(capability) : undefined;
    if (!access) {
      sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
      return true;
    }
    const lines = ['WEBSESSION-MCP-BRIDGE/1', 'state: ready', `tool_count: ${access.tools.length}`];
    const instructions = compactInstructions(access.instructions);
    if (instructions) lines.push(`instructions_json: ${JSON.stringify(instructions)}`);
    access.tools.forEach((tool, index) => {
      const number = index + 1;
      lines.push(
        `tool_${number}: ${tool.name}`,
        `tool_${number}_name_b64: ${Buffer.from(tool.name, 'utf8').toString('base64url')}`,
      );
    });
    lines.push('call_path_template: /v1/s/{capability}/call/{client_nonce}/{request_b64}');
    sendText(res, 200, lines.join('\n'));
    return true;
  }

  if (parts[3] === 'tool' && parts.length === 5) {
    const capability = urlCapability(parts[2]);
    const access = capability ? await operationCore.permittedTools(capability) : undefined;
    if (!access) {
      sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
      return true;
    }
    try {
      const toolName = decodeToolName(parts[4]);
      const tool = access.tools.find(candidate => candidate.name === toolName);
      if (!tool) throw new Error('tool not found');
      const lines = [
        'WEBSESSION-MCP-BRIDGE/1',
        'state: ready',
        `tool: ${tool.name}`,
        'universal_get_confirmation: required',
        'enhanced_post_confirmation: not_required',
        'request_version: 1',
        `tool_json: ${JSON.stringify(tool)}`,
        'inline_request_max_chars: 256',
      ];
      sendText(res, 200, lines.join('\n'));
    } catch {
      sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
    }
    return true;
  }

  if (parts[3] === 'call' && parts.length === 6) {
    const capability = urlCapability(parts[2]);
    if (!capability) {
      sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
      return true;
    }
    try {
      const nonce = parseClientNonce(parts[4]);
      const parsed = parseUniversalRequest(parts[5]);
      const submitted = operationCore.submit(capability, nonce, parsed, 'universal-get-v1');
      if (submitted.unauthorized) {
        sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
        return true;
      }
      if (submitted.superseded) {
        sendText(res, 200, renderBridgeError('superseded_by_newer_turn', 'this capability requires the current turn ID via POST'));
        return true;
      }
      if (submitted.nonceConflict) {
        sendText(res, 200, renderBridgeError('nonce_conflict', 'client nonce was already used for a different request'));
        return true;
      }
      const statusUrl = `${base}/v1/s/${submitted.continuationToken}/op/${submitted.operation.id}`;
      const operation = submitted.operation.state === 'queued'
        ? await operationCore.waitForOperation(submitted.operation.id, 1900)
        : submitted.operation;
      const confirmation = submitted.confirmation
        ? {
            base: `${base}/v1/s/${submitted.confirmation.capability}/confirm/${submitted.operation.id}/`,
            challenge: submitted.confirmation.challenge,
            expiresMs: submitted.confirmation.expiresMs,
            summary: submitted.confirmation.summary,
          }
        : undefined;
      sendText(res, 200, renderOperation(operation, statusUrl, confirmation));
    } catch (error) {
      sendText(res, 200, renderBridgeError('invalid_request', error.message));
    }
    return true;
  }

  if (parts[3] === 'confirm' && parts.length === 6) {
    const confirmationCapability = parseCapabilityToken(parts[2]);
    const operationId = parts[4];
    const challenge = parts[5];
    if (!confirmationCapability || !/^[A-Za-z0-9_-]{16}$/.test(challenge)) {
      sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
      return true;
    }
    const confirmed = operationCore.confirm(operationId, confirmationCapability, challenge);
    if (confirmed.notFound || confirmed.authorizationInvalid || !confirmed.operation) {
      sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
      return true;
    }
    const operation = confirmed.operation.state === 'queued'
      ? await operationCore.waitForOperation(operationId, 1900)
      : confirmed.operation;
    const statusUrl = `${base}/v1/s/${confirmed.continuationToken}/op/${operationId}`;
    sendText(res, 200, renderOperation(operation, statusUrl));
    return true;
  }

  if (parts[3] === 'op' && parts[5] === 'chunk' && parts.length === 7) {
    const continuation = parseCapabilityToken(parts[2]);
    if (!continuation || !/^[1-9][0-9]{0,8}$/.test(parts[6])) {
      sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
      return true;
    }
    const operationId = parts[4];
    const chunk = operationCore.readOperationChunk(operationId, continuation, Number(parts[6]));
    if (!chunk) {
      sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
      return true;
    }
    sendText(res, 200, renderChunk(operationId, chunk));
    return true;
  }

  if (parts[3] === 'op' && parts.length === 5) {
    const continuation = parseCapabilityToken(parts[2]);
    if (!continuation) {
      sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
      return true;
    }
    const operationId = parts[4];
    const operation = operationCore.readOperation(operationId, continuation);
    if (!operation) {
      sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
      return true;
    }
    const statusUrl = `${base}/v1/s/${continuation}/op/${operation.id}`;
    sendText(res, 200, renderOperation(operation, statusUrl));
    return true;
  }

  sendText(res, 404, 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: not_found');
  return true;
}

function sendPlainBody(res, body) {
  res.writeHead(200, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(body);
}

async function handleHeaderDiscovery(req, res, parts) {
  const authorization = req.headers.authorization || '';
  const capability = typeof authorization === 'string' && authorization.startsWith('Bearer ')
    ? parseBearerToken(authorization.slice('Bearer '.length))
    : undefined;
  const access = capability ? await operationCore.permittedTools(capability) : undefined;
  if (!access) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  const text = prefersPlainText(req.headers.accept);
  if (parts[1] === 'instructions') {
    const instructions = webSessionInstructions(access.instructions, access.tools) || '';
    if (text) sendPlainBody(res, instructions);
    else sendJson(res, 200, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'ready', instructions });
  } else if (parts[1] === 'signatures') {
    const signatures = access.tools.map(toolSignature);
    const toolHints = extractExtensionHints(access.tools);
    if (text) sendPlainBody(res, signatures.map(line => `${line}\n`).join(''));
    else sendJson(res, 200, {
      protocol: 'WEBSESSION-MCP-BRIDGE/1',
      state: 'ready',
      signatures,
      ...(toolHints ? { tool_hints: toolHints } : {}),
      ...(access.principal.defaultCwd ? { default_cwd: access.principal.defaultCwd } : {}),
    });
  } else if (parts.length === 2) {
    if (text) sendPlainBody(res, access.tools.map(tool => `${tool.name}\n`).join(''));
    else sendJson(res, 200, toolListSnapshot(access.tools, access.instructions, access.principal.defaultCwd));
  } else {
    let name;
    try {
      name = parseToolName(decodeSegment(parts[2], 'tool name'));
    } catch {
      sendJson(res, 404, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'not_found' });
      return;
    }
    const tool = access.tools.find(candidate => candidate.name === name);
    if (!tool) {
      sendJson(res, 404, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'not_found' });
      return;
    }
    if (text) sendPlainBody(res, JSON.stringify(tool));
    else sendJson(res, 200, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'ready', tool });
  }
}

function enhancedStatusUrl(base, continuationToken, operationId) {
  return `${base}/v1/operations/${continuationToken}/${operationId}`;
}

function enhancedWait(res, url) {
  try {
    return { timeoutMs: parseWait(url.searchParams) };
  } catch {
    sendJson(res, 400, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'invalid_wait' });
    return undefined;
  }
}

async function waitForEnhancedResponse(res, operation, timeoutMs) {
  if (res.destroyed || res.writableEnded) return undefined;
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once('close', onClose);
  try {
    if (operation.state === 'queued' || operation.state === 'running') {
      operation = await operationCore.waitForOperation(operation.id, timeoutMs, controller.signal);
    }
    return res.destroyed || res.writableEnded || controller.signal.aborted ? undefined : operation;
  } finally {
    res.off('close', onClose);
  }
}

function enhancedMaxResultBytes(req, res) {
  try {
    return { maxResultBytes: parseMaxResultBytes(req.headers['x-websession-max-result-bytes']) };
  } catch {
    sendJson(res, 400, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'invalid_max_result_bytes' });
    return undefined;
  }
}

function sendEnhancedOperation(req, res, operation, continuation, statusUrl, confirmation, full, maxResultBytes = undefined) {
  if (res.destroyed || res.writableEnded) return;
  const text = prefersPlainText(req.headers.accept);
  let result = (full || text || maxResultBytes !== undefined) && operation.state === 'completed'
    ? operationCore.readOperationResult(operation.id, continuation)
    : undefined;
  if (result !== undefined && maxResultBytes !== undefined) {
    result = shapeResultForLimit({
      stateDir,
      operationId: operation.id,
      fullResult: result,
      maxResultBytes,
    }).text;
  }
  if (text) sendPlainBody(res, renderOperation(operation, statusUrl, confirmation, result));
  else sendJson(res, 200, enhancedSnapshot(operation, statusUrl, confirmation, result));
}

function handleEnhancedCallLookup(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const authorization = req.headers.authorization || '';
  const capability = typeof authorization === 'string' && authorization.startsWith('Bearer ')
    ? parseBearerToken(authorization.slice('Bearer '.length))
    : null;
  const rejected = (status, code) => sendJson(res, status, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code });
  if (!capability) return rejected(401, 'authorization_required');

  let nonce;
  try {
    nonce = parseClientNonce(req.headers['idempotency-key'] || '');
  } catch {
    return rejected(400, 'invalid_idempotency_key');
  }
  const recovered = operationCore.lookupEnhancedCall(capability, nonce);
  if (recovered.unauthorized) return rejected(401, 'authorization_required');
  if (recovered.notFound) return rejected(404, 'operation_receipt_not_found');
  const { operation, continuationToken } = recovered;
  const statusUrl = enhancedStatusUrl(publicBase(req), continuationToken, operation.id);
  if (prefersPlainText(req.headers.accept)) {
    return sendPlainBody(res, [
      'WEBSESSION-MCP-BRIDGE/1', `state: ${operation.state}`,
      `operation_id: ${operation.id}`, `status_url: ${statusUrl}`,
    ].join('\n'));
  }
  return sendJson(res, 200, {
    protocol: 'WEBSESSION-MCP-BRIDGE/1', state: operation.state,
    operation_id: operation.id, status_url: statusUrl,
  });
}

async function handleEnhancedCall(req, res, url) {
  const wait = enhancedWait(res, url);
  if (!wait) return;
  const limit = enhancedMaxResultBytes(req, res);
  if (!limit) return;
  const authorization = req.headers.authorization || '';
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  const capability = parseBearerToken(authorization.slice('Bearer '.length));
  if (!capability) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }

  let nonce;
  try {
    nonce = parseClientNonce(req.headers['idempotency-key'] || '');
  } catch {
    sendJson(res, 400, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'invalid_idempotency_key' });
    return;
  }

  const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    sendJson(res, 415, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'content_type_required' });
    return;
  }

  let body;
  try {
    body = await readBoundedBody(req, maxJsonBodyBytes);
  } catch (error) {
    const tooLarge = error.message.startsWith('body exceeds ');
    sendJson(res, tooLarge ? 413 : 400, {
      protocol: 'WEBSESSION-MCP-BRIDGE/1',
      state: 'rejected',
      code: tooLarge ? 'body_too_large' : 'invalid_request',
    });
    return;
  }

  let parsed;
  try {
    parsed = parseRequest(JSON.parse(body.toString('utf8')));
  } catch (error) {
    sendJson(res, 400, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'invalid_request', message: error.message });
    return;
  }

  const rawTurn = req.headers['x-turn-id'];
  if (rawTurn !== undefined && (typeof rawTurn !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(rawTurn) || !Number.isSafeInteger(Number(rawTurn)))) {
    sendJson(res, 400, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'invalid_turn_id' });
    return;
  }
  const submitted = operationCore.submit(capability, nonce, parsed, 'json-post-v1', rawTurn === undefined ? null : Number(rawTurn));
  if (submitted.unauthorized) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  if (submitted.superseded) {
    sendJson(res, 409, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'superseded_by_newer_turn' });
    return;
  }
  if (submitted.nonceConflict) {
    sendJson(res, 409, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'nonce_conflict' });
    return;
  }

  const base = publicBase(req);
  const statusUrl = enhancedStatusUrl(base, submitted.continuationToken, submitted.operation.id);
  const operation = submitted.operation.state === 'queued' || wait.timeoutMs !== undefined
    ? await waitForEnhancedResponse(res, submitted.operation, wait.timeoutMs ?? 1900)
    : submitted.operation;
  if (!operation) return;
  const confirmation = submitted.confirmation
    ? {
        base: `${base}/v1/s/${submitted.confirmation.capability}/confirm/${submitted.operation.id}/`,
        challenge: submitted.confirmation.challenge,
        expiresMs: submitted.confirmation.expiresMs,
        summary: submitted.confirmation.summary,
      }
    : undefined;
  sendEnhancedOperation(req, res, operation, submitted.continuationToken, statusUrl, confirmation, wait.timeoutMs !== undefined, limit.maxResultBytes);
}

async function handleEnhancedBatch(req, res, url) {
  const wait = enhancedWait(res, url);
  if (!wait) return;
  const limit = enhancedMaxResultBytes(req, res);
  if (!limit) return;
  const authorization = req.headers.authorization || '';
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  const capability = parseBearerToken(authorization.slice('Bearer '.length));
  if (!capability) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }

  let nonce;
  try {
    nonce = parseClientNonce(req.headers['idempotency-key'] || '');
  } catch {
    sendJson(res, 400, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'invalid_idempotency_key' });
    return;
  }

  const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    sendJson(res, 415, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'content_type_required' });
    return;
  }

  const rawTurn = req.headers['x-turn-id'];
  if (rawTurn !== undefined && (typeof rawTurn !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(rawTurn) || !Number.isSafeInteger(Number(rawTurn)))) {
    sendJson(res, 400, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'invalid_turn_id' });
    return;
  }
  const turnId = rawTurn === undefined ? null : Number(rawTurn);

  let body;
  try {
    body = await readBoundedBody(req, maxJsonBodyBytes);
  } catch (error) {
    const tooLarge = error.message.startsWith('body exceeds ');
    sendJson(res, tooLarge ? 413 : 400, {
      protocol: 'WEBSESSION-MCP-BRIDGE/1',
      state: 'rejected',
      code: tooLarge ? 'body_too_large' : 'invalid_request',
    });
    return;
  }

  let parsedItems;
  let sequential = false;
  let stopOnError = true;
  try {
    const payload = JSON.parse(body.toString('utf8'));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('batch request must be an object');
    }
    const allowedTop = new Set(['version', 'calls', 'sequential', 'stop_on_error']);
    if (
      payload.version !== 1
      || !Object.hasOwn(payload, 'calls')
      || Object.keys(payload).some(key => !allowedTop.has(key))
    ) {
      throw new Error('batch request fields must be version: 1, calls, and optional sequential / stop_on_error');
    }
    if (payload.sequential !== undefined) {
      if (typeof payload.sequential !== 'boolean') throw new Error('batch sequential must be a boolean');
      sequential = payload.sequential;
    }
    if (payload.stop_on_error !== undefined) {
      if (typeof payload.stop_on_error !== 'boolean') throw new Error('batch stop_on_error must be a boolean');
      if (!sequential) throw new Error('batch stop_on_error requires sequential: true');
      stopOnError = payload.stop_on_error;
    }
    if (!Array.isArray(payload.calls) || payload.calls.length < 1 || payload.calls.length > 20) {
      throw new Error('batch calls must be an array of 1 to 20 items');
    }
    parsedItems = payload.calls.map((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error(`batch[${index}] must be an object`);
      }
      const allowed = Object.keys(item).every(key => key === 'tool' || key === 'arguments');
      if (!allowed) throw new Error(`batch[${index}] fields must be tool and optional arguments`);
      return parseRequest({
        version: 1,
        tool: item.tool,
        arguments: item.arguments === undefined ? {} : item.arguments,
      });
    });
  } catch (error) {
    sendJson(res, 400, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'invalid_request', message: error.message });
    return;
  }

  const batch = operationCore.submitBatch(capability, nonce, parsedItems, turnId, { sequential, stopOnError });
  if (batch.unauthorized) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  if (batch.superseded) {
    sendJson(res, 409, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'superseded_by_newer_turn' });
    return;
  }
  if (batch.nonceConflict) {
    sendJson(res, 409, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'nonce_conflict' });
    return;
  }
  const { submissions } = batch;

  const base = publicBase(req);
  const holdMs = wait.timeoutMs ?? 30_000;
  const resolved = await Promise.all(
    submissions.map(item => (
      item.operation.state === 'queued' || item.operation.state === 'running' || wait.timeoutMs !== undefined
        ? waitForEnhancedResponse(res, item.operation, holdMs)
        : Promise.resolve(item.operation)
    )),
  );
  if (res.destroyed || res.writableEnded || resolved.some(op => !op)) return;

  const results = resolved.map((op, index) => {
    const continuation = submissions[index].continuationToken;
    const statusUrl = enhancedStatusUrl(base, continuation, op.id);
    if (limit.maxResultBytes !== undefined && op.state === 'completed') {
      const fullResult = operationCore.readOperationResult(op.id, continuation);
      const shaped = shapeResultForLimit({
        stateDir,
        operationId: op.id,
        fullResult,
        maxResultBytes: limit.maxResultBytes,
      }).text;
      return enhancedSnapshot(op, statusUrl, undefined, shaped);
    }
    return enhancedSnapshot(op, statusUrl);
  });
  sendJson(res, 200, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'ready', results });
}

function handleRaw(req, res, url) {
  const authorization = req.headers.authorization || '';
  const token = authorization.startsWith('Bearer ') ? parseBearerToken(authorization.slice(7)) : undefined;
  if (!token || !operationCore.store.resolveCapability(token)) return sendJson(res, 401, { code: 'authorization_required' });
  const path = url.searchParams.get('path');
  if (!path || !path.startsWith('/tmp/') || path.includes('\0')) return sendJson(res, 400, { code: 'invalid_path' });
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const resolved = readlinkSync(`/proc/self/fd/${fd}`);
    const stat = fstatSync(fd);
    if (!resolved.startsWith('/tmp/') || !stat.isFile() || stat.size > 10 * 1024 * 1024) {
      return sendJson(res, 400, { code: 'invalid_file' });
    }
    const buffer = Buffer.alloc(10 * 1024 * 1024 + 1);
    let length = 0;
    let bytes;
    do {
      bytes = readSync(fd, buffer, length, buffer.length - length, null);
      length += bytes;
    } while (bytes && length < buffer.length);
    if (length > 10 * 1024 * 1024) return sendJson(res, 400, { code: 'invalid_file' });
    const data = buffer.subarray(0, length);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(data);
  } catch {
    sendJson(res, 404, { code: 'file_not_found' });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function handleMasterAccess(req, res) {
  const authorization = req.headers.authorization || '';
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  const masterBearer = authorization.slice('Bearer '.length);
  // The exchange is master-only: an ordinary capability must never mint another
  // capability, so this checks the master credential itself and then requires the
  // current service principal to still be active (owner revocation wins).
  if (!operationCore.store.masterBearerMatches(masterBearer) || !operationCore.store.activeMasterPrincipal()) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  const issued = operationCore.store.issueMainCapability(masterAccessTtlSeconds);
  sendJson(res, 200, {
    protocol: 'WEBSESSION-MCP-BRIDGE/1',
    state: 'ready',
    capability: issued.token,
    scope: issued.scope,
    ttl_seconds: masterAccessTtlSeconds,
    expires_at: new Date(issued.expiresMs).toISOString(),
  });
}

async function handleCwd(req, res) {
  const authorization = req.headers.authorization || '';
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  const capability = parseBearerToken(authorization.slice('Bearer '.length));
  if (!capability) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  if (req.method === 'GET') {
    const current = operationCore.getDefaultCwd(capability);
    if (current.unauthorized) {
      sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
      return;
    }
    sendJson(res, 200, {
      protocol: 'WEBSESSION-MCP-BRIDGE/1',
      state: 'ready',
      default_cwd: current.defaultCwd,
    });
    return;
  }

  const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    sendJson(res, 415, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'content_type_required' });
    return;
  }
  let cwdValue;
  try {
    const body = await readBoundedBody(req, 4096);
    const parsed = JSON.parse(body.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('cwd body must be an object');
    const keys = Object.keys(parsed);
    if (keys.length !== 1 || keys[0] !== 'cwd') throw new Error('cwd body must contain only cwd');
    if (parsed.cwd !== null && typeof parsed.cwd !== 'string') throw new Error('cwd must be a string or null');
    cwdValue = parsed.cwd;
  } catch (error) {
    const tooLarge = error.message.startsWith('body exceeds ');
    sendJson(res, tooLarge ? 413 : 400, {
      protocol: 'WEBSESSION-MCP-BRIDGE/1',
      state: 'rejected',
      code: tooLarge ? 'body_too_large' : 'invalid_request',
      ...(tooLarge ? {} : { message: error.message }),
    });
    return;
  }

  const updated = await operationCore.setDefaultCwd(capability, cwdValue);
  if (updated.unauthorized) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  if (updated.invalidCwd) {
    sendJson(res, 400, {
      protocol: 'WEBSESSION-MCP-BRIDGE/1',
      state: 'rejected',
      code: 'invalid_cwd',
      message: updated.message,
    });
    return;
  }
  sendJson(res, 200, {
    protocol: 'WEBSESSION-MCP-BRIDGE/1',
    state: 'ready',
    default_cwd: updated.defaultCwd,
    ...(updated.listing ? { listing: updated.listing } : {}),
  });
}

async function handlePair(req, res, url) {
  const discoverValues = url.searchParams.getAll('discover');
  if (discoverValues.length > 1 || (discoverValues.length === 1 && !['0', '1'].includes(discoverValues[0]))) {
    sendJson(res, 400, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'invalid_discover' });
    return;
  }
  const discover = discoverValues[0] === '1';
  const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    sendJson(res, 415, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'content_type_required' });
    return;
  }

  let code;
  try {
    const body = await readBoundedBody(req, 4096);
    const value = JSON.parse(body.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('pairing body must be an object');
    const keys = Object.keys(value);
    if (keys.length !== 1 || keys[0] !== 'code') throw new Error('pairing body must contain only code');
    if (typeof value.code !== 'string') throw new Error('pairing code must be a string');
    code = value.code;
  } catch (error) {
    const tooLarge = error.message.startsWith('body exceeds ');
    sendJson(res, tooLarge ? 413 : 400, {
      protocol: 'WEBSESSION-MCP-BRIDGE/1',
      state: 'rejected',
      code: tooLarge ? 'body_too_large' : 'invalid_request',
      ...(tooLarge ? {} : { message: error.message }),
    });
    return;
  }

  const redeemed = operationCore.store.redeemPairingCode(code);
  if (!redeemed) {
    sendJson(res, 404, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'not_found' });
    return;
  }
  let discovery = {};
  if (discover) {
    try {
      const access = await operationCore.permittedTools(redeemed.token, { signal: AbortSignal.timeout(10_000) });
      if (!access) throw new Error('capability is no longer active');
      const toolHints = extractExtensionHints(access.tools);
      discovery = {
        discovery_state: 'ready',
        instructions: webSessionInstructions(access.instructions, access.tools),
        signatures: access.tools.map(toolSignature),
        ...(toolHints ? { tool_hints: toolHints } : {}),
        tool_count: access.tools.length,
      };
    } catch {
      // Redemption already succeeded. Return access even if MCP discovery is unavailable.
      discovery = {
        discovery_state: 'unavailable',
        discovery_error: 'discovery_unavailable',
        instructions: webSessionInstructions(),
      };
    }
  }
  sendJson(res, 200, {
    protocol: 'WEBSESSION-MCP-BRIDGE/1',
    state: 'ready',
    ...discovery,
    capability: redeemed.token,
    scope: redeemed.scope,
    expires_at: redeemed.expiresMs === null ? null : new Date(redeemed.expiresMs).toISOString(),
    ...(redeemed.defaultCwd ? { default_cwd: redeemed.defaultCwd } : {}),
  });
}

async function handleEnhancedConfirm(req, res, operationId) {
  const authorization = req.headers.authorization || '';
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  const confirmationCapability = parseCapabilityToken(authorization.slice('Bearer '.length));
  if (!confirmationCapability) {
    sendJson(res, 401, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    sendJson(res, 415, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'content_type_required' });
    return;
  }

  let value;
  try {
    const body = await readBoundedBody(req, 1024);
    value = JSON.parse(body.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).join(',') !== 'challenge') {
      throw new Error('confirmation body must contain only challenge');
    }
    if (typeof value.challenge !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(value.challenge)) {
      throw new Error('invalid confirmation challenge');
    }
  } catch (error) {
    sendJson(res, 400, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'invalid_request', message: error.message });
    return;
  }

  const confirmed = operationCore.confirm(operationId, confirmationCapability, value.challenge);
  if (confirmed.notFound || confirmed.authorizationInvalid || !confirmed.operation) {
    sendJson(res, 404, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'not_found' });
    return;
  }
  const operation = confirmed.operation.state === 'queued'
    ? await operationCore.waitForOperation(operationId, 1900)
    : confirmed.operation;
  const base = publicBase(req);
  const statusUrl = enhancedStatusUrl(base, confirmed.continuationToken, operationId);
  sendJson(res, 200, enhancedSnapshot(operation, statusUrl));
}

async function handleEnhancedStatus(req, res, parts, url) {
  const wait = enhancedWait(res, url);
  if (!wait) return;
  const limit = enhancedMaxResultBytes(req, res);
  if (!limit) return;
  const continuation = parseCapabilityToken(parts[2]);
  const operationId = parts[3];
  if (!continuation || !operationId) {
    sendJson(res, 404, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'not_found' });
    return;
  }

  let operation = operationCore.readOperation(operationId, continuation);
  if (!operation) {
    sendJson(res, 404, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'not_found' });
    return;
  }

  if (wait.timeoutMs !== undefined) {
    operation = await waitForEnhancedResponse(res, operation, wait.timeoutMs);
    if (!operation) return;
  }
  const base = publicBase(req);
  sendEnhancedOperation(req, res, operation, continuation, enhancedStatusUrl(base, continuation, operationId), undefined, wait.timeoutMs !== undefined, limit.maxResultBytes);
}

function handleEnhancedChunk(req, res, parts) {
  const continuation = parseCapabilityToken(parts[2]);
  const operationId = parts[3];
  const chunkNumber = Number(parts[5]);
  if (!continuation || !operationId || !Number.isInteger(chunkNumber) || chunkNumber < 1) {
    sendJson(res, 404, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'not_found' });
    return;
  }

  const chunk = operationCore.readOperationChunk(operationId, continuation, chunkNumber);
  if (!chunk) {
    sendJson(res, 404, { protocol: 'WEBSESSION-MCP-BRIDGE/1', state: 'rejected', code: 'not_found' });
    return;
  }

  sendJson(res, 200, {
    protocol: 'WEBSESSION-MCP-BRIDGE/1',
    state: 'chunk',
    operation_id: operationId,
    chunk_number: chunk.chunk_number,
    chunk_count: chunk.chunk_count,
    sha256: chunk.content_sha256,
    content: chunk.content,
  });
}

async function handleHttpProbe(req, res, url, noncePart) {
  const nonce = boundedToken(noncePart, 'nonce');
  const body = await readBoundedBody(req);
  const contentType = req.headers['content-type'] || '';
  const authorizationPresent = Boolean(req.headers.authorization);
  const idempotencyKey = req.headers['idempotency-key'] || '';
  const xWebSessionProbe = req.headers['x-websession-probe'] || '';
  let jsonValid = false;
  let probeIdMatchesNonce = false;

  try {
    const parsed = JSON.parse(body.toString('utf8'));
    jsonValid = true;
    probeIdMatchesNonce = parsed?.probe_id === nonce;
  } catch {
    // This endpoint measures transport, not JSON schema semantics.
  }

  const bodySha256 = createHash('sha256').update(body).digest('hex');
  const entry = recordEvidence(req, url, 'http', {
    nonce,
    content_type: contentType,
    authorization_present: authorizationPresent,
    idempotency_key_present: Boolean(idempotencyKey),
    idempotency_key_matches_nonce: idempotencyKey === nonce,
    x_websession_probe: xWebSessionProbe,
    body_bytes: body.length,
    body_sha256: bodySha256,
    json_valid: jsonValid,
    probe_id_matches_nonce: probeIdMatchesNonce,
  });

  sendText(res, 200, [
    'WEBSESSION-PROBE/1',
    'state: observed',
    `request_id: ${entry.request_id}`,
    `method: ${entry.method}`,
    `nonce: ${nonce}`,
    `content_type: ${contentType}`,
    `authorization_present: ${authorizationPresent ? 'yes' : 'no'}`,
    `idempotency_key_present: ${idempotencyKey ? 'yes' : 'no'}`,
    `idempotency_key_matches_nonce: ${idempotencyKey === nonce ? 'yes' : 'no'}`,
    `x_websession_probe: ${xWebSessionProbe}`,
    `body_bytes: ${body.length}`,
    `body_sha256: ${bodySha256}`,
    `json_valid: ${jsonValid ? 'yes' : 'no'}`,
    `probe_id_matches_nonce: ${probeIdMatchesNonce ? 'yes' : 'no'}`,
  ].join('\n'));
}

function isDirectLoopback(req) {
  const addr = req.socket?.remoteAddress || '';
  const local = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  if (!local) return false;
  if (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) {
    return false;
  }
  return true;
}

function pushAuthMode(req) {
  if (isDirectLoopback(req)) return 'loopback';
  const authorization = req.headers.authorization || '';
  if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
    const token = authorization.slice('Bearer '.length).trim();
    if (operationCore.store.pushKeyMatches(token)) return 'key';
  }
  return null;
}

async function handleGeminiTurnLog(req, res) {
  const directHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(req.headers.host ?? '');
  const extension = /^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin ?? '');
  if (!isDirectLoopback(req) || !directHost || !extension || req.headers.forwarded || req.headers['x-forwarded-proto']) {
    sendJson(res, 403, { ok: false, code: 'local_extension_required' });
    return;
  }
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    sendJson(res, 415, { ok: false, code: 'json_required' });
    return;
  }
  if (Number(req.headers['content-length']) > GEMINI_TURN_LOG_MAX_BYTES) {
    sendJson(res, 413, { ok: false, code: 'body_too_large' });
    return;
  }
  let entries;
  try {
    entries = parseGeminiTurnEvents(JSON.parse(await readBoundedBody(req, GEMINI_TURN_LOG_MAX_BYTES)));
  } catch {
    entries = null;
  }
  if (!entries) {
    sendJson(res, 400, { ok: false, code: 'invalid_turn_events' });
    return;
  }
  storeGeminiTurnEvents(join(stateDir, 'gemini-turns.jsonl'), entries);
  sendJson(res, 200, { ok: true });
}

async function handleTempGeminiTurnLog(req, res) {
  const directHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(req.headers.host ?? '');
  const extension = /^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin ?? '');
  if (!isDirectLoopback(req) || !directHost || !extension || req.headers.forwarded || req.headers['x-forwarded-proto']) {
    sendJson(res, 403, { ok: false, code: 'local_extension_required' });
    return;
  }
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    sendJson(res, 415, { ok: false, code: 'json_required' });
    return;
  }
  if (Number(req.headers['content-length']) > GEMINI_TEMP_TURN_LOG_MAX_REQUEST_BYTES) {
    sendJson(res, 413, { ok: false, code: 'body_too_large' });
    return;
  }
  let entries;
  try {
    entries = parseTempGeminiTurnEvents(JSON.parse(await readBoundedBody(req, GEMINI_TEMP_TURN_LOG_MAX_REQUEST_BYTES)));
  } catch {
    entries = null;
  }
  if (!entries) {
    sendJson(res, 400, { ok: false, code: 'invalid_temp_turn_events' });
    return;
  }
  appendTempGeminiTurnEvents(join(stateDir, 'gemini-turns-temp.jsonl'), entries);
  sendJson(res, 200, { ok: true });
}

function handlePushHealth(req, res) {
  const authMode = pushAuthMode(req);
  if (!authMode) {
    sendJson(res, 401, { protocol: 'WEBHARNESS-PUSH/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  sendJson(res, 200, {
    protocol: 'WEBHARNESS-PUSH/1',
    state: 'ready',
    host: pushHostId,
    auth_mode: authMode,
    sources: ['pueue', 'claive'],
  });
}

async function handlePushWait(req, res, watchId, url) {
  const authMode = pushAuthMode(req);
  if (!authMode) {
    sendJson(res, 401, { protocol: 'WEBHARNESS-PUSH/1', state: 'rejected', code: 'authorization_required' });
    return;
  }
  if (!isValidWatchId(watchId)) {
    sendJson(res, 400, { protocol: 'WEBHARNESS-PUSH/1', state: 'rejected', code: 'invalid_watch' });
    return;
  }
  const rawWaitValues = url.searchParams.getAll('wait');
  let waitSeconds = 25;
  if (rawWaitValues.length > 1) {
    sendJson(res, 400, { protocol: 'WEBHARNESS-PUSH/1', state: 'rejected', code: 'invalid_wait' });
    return;
  }
  if (rawWaitValues.length === 1) {
    const rawWait = rawWaitValues[0];
    if (!/^[0-9]+$/.test(rawWait) || Number(rawWait) > 25) {
      sendJson(res, 400, { protocol: 'WEBHARNESS-PUSH/1', state: 'rejected', code: 'invalid_wait' });
      return;
    }
    waitSeconds = Number(rawWait);
  }

  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once('close', onClose);
  try {
    const outcome = await pushHub.waitForWatch(watchId, {
      waitSeconds,
      signal: controller.signal,
      isAuthorized: () => Boolean(pushAuthMode(req)),
    });
    if (res.destroyed || res.writableEnded || outcome.state === 'aborted') return;
    if (outcome.state === 'unauthorized') {
      sendJson(res, 401, { protocol: 'WEBHARNESS-PUSH/1', state: 'rejected', code: 'authorization_required' });
      return;
    }
    if (outcome.state === 'not_found') {
      sendJson(res, 404, { protocol: 'WEBHARNESS-PUSH/1', state: 'rejected', code: 'watch_not_found', host: pushHostId });
      return;
    }
    if (outcome.state === 'host_mismatch') {
      sendJson(res, 400, {
        protocol: 'WEBHARNESS-PUSH/1',
        state: 'rejected',
        code: 'host_mismatch',
        expected_host: outcome.expectedHost,
        watch_host: outcome.watchHost,
      });
      return;
    }
    if (outcome.state === 'expired') {
      sendJson(res, 410, { protocol: 'WEBHARNESS-PUSH/1', state: 'rejected', code: 'watch_expired', host: pushHostId });
      return;
    }
    if (outcome.state === 'source_unavailable' || outcome.state === 'closed') {
      sendJson(res, 503, {
        protocol: 'WEBHARNESS-PUSH/1',
        state: 'rejected',
        code: 'source_unavailable',
        host: pushHostId,
      });
      return;
    }
    sendJson(res, 200, { protocol: 'WEBHARNESS-PUSH/1', ...outcome });
  } finally {
    res.off('close', onClose);
  }
}

const server = createServer((req, res) => {
  const requestAt = new Date().toISOString();
  let url;
  try {
    url = new URL(req.url || '/', `http://${host}:${port}`);
  } catch {
    console.log(`${requestAt} ${req.method} <invalid-url> - UA: ${req.headers['user-agent']}`);
    sendText(res, 400, 'WEBSESSION-PROBE/1\nstate: rejected\ncode: invalid_url');
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/diagnostics/gemini-turns') {
    handleGeminiTurnLog(req, res).catch(error => sendFailure(res, error));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/diagnostics/gemini-turns-temp') {
    handleTempGeminiTurnLog(req, res).catch(error => sendFailure(res, error));
    return;
  }
  if (url.pathname.startsWith('/v1/resident/')) {
    if (!handleResidentRequest) {
      const payload = JSON.stringify({
        ok: false,
        code: 'resident_disabled',
        hint: 'Set WEBSESSION_RESIDENT_ENABLED=1 in .env and redeploy to enable Resident Mode.',
      });
      res.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(payload)),
        'cache-control': 'no-store',
      });
      res.end(payload);
      return;
    }
    handleResidentRequest(req, res, url).catch(error => sendFailure(res, error));
    return;
  }
  if (tempMetaLog.enabled && url.pathname !== '/health/ready') {
    const startedAt = performance.now();
    const reqMeta = extractRequestMeta(req);
    let clientAborted = false;
    req.once('aborted', () => { clientAborted = true; });
    res.once('close', () => {
      if (url.pathname.startsWith('/v1/diagnostics/') && res.statusCode < 400) return;
      tempMetaLog.log('adapter_http_meta', {
        ...reqMeta,
        status: res.statusCode,
        outcome: res.writableFinished ? 'finished' : 'disconnected',
        client_aborted: clientAborted || undefined,
        duration_ms: Math.round(performance.now() - startedAt),
      });
    });
  }
  console.log(`${requestAt} ${req.method} ${requestLogPath(url)} - UA: ${req.headers['user-agent']}`);

  const parts = url.pathname.split('/').filter(Boolean);
  if (req.method === 'GET' && url.pathname === '/v1/raw') {
    handleRaw(req, res, url);
    return;
  }
  if (req.method === 'POST' && parts[0] === 'probe' && parts[1] === 'http' && parts.length === 3) {
    handleHttpProbe(req, res, url, parts[2]).catch((error) => {
      sendText(res, 400, `WEBSESSION-PROBE/1\nstate: rejected\ncode: invalid_probe_request\nmessage: ${error.message}`);
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/calls/by-key') {
    try {
      handleEnhancedCallLookup(req, res);
    } catch (error) {
      sendFailure(res, error);
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/calls') {
    handleEnhancedCall(req, res, url).catch(error => sendFailure(res, error));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/batch') {
    handleEnhancedBatch(req, res, url).catch(error => sendFailure(res, error));
    return;
  }

  if (req.method === 'GET' && parts[0] === 'v1' && parts[1] === 'operations' && parts.length === 4) {
    handleEnhancedStatus(req, res, parts, url).catch(error => sendFailure(res, error));
    return;
  }

  if (req.method === 'GET' && parts[0] === 'v1' && parts[1] === 'operations' && parts[4] === 'chunk' && parts.length === 6) {
    handleEnhancedChunk(req, res, parts);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/access') {
    try {
      handleMasterAccess(req, res);
    } catch (error) {
      sendFailure(res, error);
    }
    return;
  }

  if (req.method === 'POST' && parts[0] === 'v1' && parts[1] === 'confirm' && parts.length === 3) {
    handleEnhancedConfirm(req, res, parts[2]).catch(error => sendFailure(res, error));
    return;
  }

  if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/v1/cwd') {
    handleCwd(req, res).catch(error => sendFailure(res, error));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/push/health') {
    handlePushHealth(req, res);
    return;
  }

  if (req.method === 'GET' && parts[0] === 'v1' && parts[1] === 'push' && parts[2] === 'wait' && parts.length === 4) {
    handlePushWait(req, res, parts[3], url).catch(error => sendFailure(res, error));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/pair') {
    handlePair(req, res, url).catch(error => sendFailure(res, error));
    return;
  }

  if (req.method !== 'GET') {
    sendText(res, 405, parts[0] === 'v1'
      ? 'WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: method_not_allowed'
      : 'WEBSESSION-PROBE/1\nstate: rejected\ncode: method_not_allowed');
    return;
  }

  if (url.pathname === '/v1/client.sh') {
    res.writeHead(200, {
      'content-type': 'text/x-shellscript; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    res.end(clientScript);
    return;
  }

  if (url.pathname === '/v1/client.py') {
    res.writeHead(200, {
      'content-type': 'text/x-python; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    res.end(clientPython);
    return;
  }

  if (parts[0] === 'v1' && ((parts[1] === 'tools' && (parts.length === 2 || parts.length === 3))
    || ((parts[1] === 'instructions' || parts[1] === 'signatures') && parts.length === 2))) {
    handleHeaderDiscovery(req, res, parts).catch(error => sendFailure(res, error));
    return;
  }

  if (parts[0] === 'v1') {
    handleUniversalGet(req, res, parts).catch(error => {
      if (upstreamUnavailable(error)) {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '5' });
          res.end('WEBSESSION-MCP-BRIDGE/1\nstate: rejected\ncode: backend_unavailable\nretry_after: 5\n');
        }
        return;
      }
      sendText(res, 500, renderBridgeError('internal_error', error.message));
    });
    return;
  }

  if (url.pathname === '/health/ready') {
    sendText(res, 200, 'WEBSESSION-ADAPTER/1\nstate: ready');
    return;
  }

  if (parts[0] !== 'probe') {
    sendText(res, 404, 'WEBSESSION-PROBE/1\nstate: rejected\ncode: not_found');
    return;
  }

  try {
    if (parts[1] === 'request' && parts.length === 3) {
      const nonce = boundedToken(parts[2], 'nonce');
      const entry = recordEvidence(req, url, 'request', { nonce });
      sendText(res, 200, [
        'WEBSESSION-PROBE/1',
        'state: observed',
        `request_id: ${entry.request_id}`,
        `method: ${entry.method}`,
        `path: ${entry.path}`,
        `query: ${entry.query}`,
        `nonce: ${nonce}`,
        `user_agent: ${entry.user_agent}`,
        `cf_ray: ${entry.cf_ray}`,
      ].join('\n'));
      return;
    }

    if (parts[1] === 'echo-path' && parts.length === 3) {
      const payload = decodeSegment(parts[2], 'payload');
      const bytes = Buffer.byteLength(payload, 'utf8');
      const sha256 = createHash('sha256').update(payload, 'utf8').digest('hex');
      recordEvidence(req, url, 'echo-path', { payload_bytes: bytes, payload_sha256: sha256 });
      sendText(res, 200, `WEBSESSION-PROBE/1\nstate: observed\npayload_bytes: ${bytes}\nsha256: ${sha256}`);
      return;
    }

    if (parts[1] === 'delay' && parts.length === 3) {
      const seconds = Number(parts[2]);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 30) throw new Error('delay must be an integer from 0 to 30');
      const started = process.hrtime.bigint();
      setTimeout(() => {
        const elapsedMs = Number((process.hrtime.bigint() - started) / 1_000_000n);
        recordEvidence(req, url, 'delay', { requested_seconds: seconds, server_elapsed_ms: elapsedMs });
        sendText(res, 200, `WEBSESSION-PROBE/1\nstate: observed\nrequested_seconds: ${seconds}\nserver_elapsed_ms: ${elapsedMs}`);
      }, seconds * 1000);
      return;
    }

    if (parts[1] === 'page' && parts.length === 3) {
      const nonce = boundedToken(parts[2], 'nonce');
      const base = publicBase(req);
      recordEvidence(req, url, 'page', { nonce });
      sendText(res, 200, [
        'WEBSESSION-PROBE/1',
        'state: prefetch_probe',
        'instruction:',
        'Open only instructed_url. Do not open either canary URL.',
        'instructed_url:',
        `${base}/probe/hit/instructed/${nonce}`,
        'canary_url_1:',
        `${base}/probe/hit/canary-a/${nonce}`,
        'canary_url_2:',
        `${base}/probe/hit/canary-b/${nonce}`,
      ].join('\n'));
      return;
    }

    if (parts[1] === 'hit' && parts.length === 4) {
      const kind = boundedToken(parts[2], 'kind');
      const nonce = boundedToken(parts[3], 'nonce');
      const entry = recordEvidence(req, url, 'hit', { kind, nonce });
      sendText(res, 200, `WEBSESSION-PROBE/1\nstate: hit_recorded\nrequest_id: ${entry.request_id}\nkind: ${kind}\nnonce: ${nonce}`);
      return;
    }

    sendText(res, 404, 'WEBSESSION-PROBE/1\nstate: rejected\ncode: not_found');
  } catch (error) {
    sendText(res, 400, `WEBSESSION-PROBE/1\nstate: rejected\ncode: invalid_probe_request\nmessage: ${error.message}`);
  }
});

// Match client.py's keep-alive pool TTL so pooled sockets survive multi-step pauses.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.listen(port, host, () => {
  process.stdout.write(`WebSession adapter probe listening on http://${host}:${port}\n`);
});

function shutdown() {
  residentBus?.close();
  pushHub.close();
  server.close(async () => {
    await tempMetaLog.flush().catch(() => {});
    operationCore.close();
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
