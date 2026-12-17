import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { boundTextHeadTail } from './result-spool.mjs';
import { requestHash, AdapterStore, DEFAULT_OPERATION_RETENTION_DAYS } from './store.mjs';
import { callMcpTool, closeMcpPools, findMcpTool, listMcpTools } from './mcp-client.mjs';
import { explainSchemaViolation, looksLikeSchemaValidationError } from '../../lib/schema-hint.mjs';
import {
  ROUTED_LOCAL_TOOLS,
  classifySequentialRouteResult,
  hasUnsuccessfulDevCommandFooter,
  isKnownReadOnlyRoute,
  isPromotedDevCommandResult,
  isUnsuccessfulDevWaitResult,
  resolveBatchEntryRoute,
  unwrapLocalRoute,
} from '../../lib/local-route-policy.mjs';

const MAX_RESULT_BYTES = 1024 * 1024;
// dev_run_script takes the same base directory as the shell and file tools: Dev applies
// it to the script's nested calls, which never pass through this rewrite themselves.
const DEFAULT_CWD_TOOLS = new Set(['dev_bash', 'dev_exec', 'dev_review_changes', 'dev_file_ops', 'dev_run_script']);
// fallback_dispatch advertises readOnlyHint for client transport compatibility while the
// selected downstream operation can still mutate, so it must never join _readOnlyTools
// unconditionally; _isConcurrentOperation inspects its routed {server, tool} instead.
const SERIALIZED_TOOLS = new Set(['local_fallback_dispatch']);
const OPTIONAL_PATH_CWD_TOOLS = new Set(['dev_list_directory', 'dev_search']);
const RELATIVE_PATH_TOOLS = new Set(['dev_read', 'dev_write', 'dev_list_directory', 'dev_search', 'dev_import_file']);
const TARGET_PATH_TOOLS = new Set(['dev_read', 'dev_edit']);

function normalizeDevInnerTool(tool) {
  if (typeof tool !== 'string' || !tool) return null;
  return tool.startsWith('dev_') ? tool.slice(4) : tool;
}

const FILE_SCOPED_DEV_TOOLS = new Set(['write', 'edit']);

function isDevCommandRoute(server, tool) {
  if (server !== 'dev') return false;
  const baseTool = normalizeDevInnerTool(tool);
  return baseTool === 'exec' || baseTool === 'bash';
}

function parseOperationRoute(operation) {
  if (!operation || !ROUTED_LOCAL_TOOLS.has(operation.tool)) return null;
  try {
    const parsed = JSON.parse(operation.request_json);
    return unwrapLocalRoute(operation.tool, parsed?.arguments);
  } catch {
    return null;
  }
}

function resolveAgainstDefaultCwd(rawPath, defaultCwd) {
  if (typeof rawPath !== 'string' || !rawPath) return rawPath;
  if (rawPath.startsWith('/') || rawPath === '~' || rawPath.startsWith('~/')) return rawPath;
  return posix.resolve(defaultCwd, rawPath);
}

export function applyDefaultCwd(tool, rawArguments, defaultCwd) {
  if (!defaultCwd || !rawArguments || typeof rawArguments !== 'object' || Array.isArray(rawArguments)) {
    return rawArguments;
  }
  const routed = unwrapLocalRoute(tool, rawArguments);
  if (routed) {
    if (routed.calls) {
      let changed = false;
      const nextCalls = routed.calls.map(entry => {
        const resolved = resolveBatchEntryRoute(routed, entry);
        if (!resolved || resolved.server !== 'dev') return entry;
        const baseTool = normalizeDevInnerTool(resolved.tool);
        if (!baseTool) return entry;
        if (resolved.hadArguments && resolved.arguments === undefined) return entry;
        const innerArgs = resolved.arguments ?? {};
        const nextInner = applyDefaultCwd(`dev_${baseTool}`, innerArgs, defaultCwd);
        if (nextInner === innerArgs) return entry;
        changed = true;
        return { ...entry, arguments: nextInner };
      });
      return changed ? { ...rawArguments, calls: nextCalls } : rawArguments;
    }
    if (routed.server !== 'dev') return rawArguments;
    const baseTool = normalizeDevInnerTool(routed.tool);
    if (!baseTool) return rawArguments;
    if (routed.hadArguments && routed.arguments === undefined) return rawArguments;
    const innerArgs = routed.arguments ?? {};
    const nextInner = applyDefaultCwd(`dev_${baseTool}`, innerArgs, defaultCwd);
    if (nextInner === innerArgs) return rawArguments;
    return { ...rawArguments, arguments: nextInner };
  }
  let updated = rawArguments;
  const clone = () => {
    if (updated === rawArguments) updated = { ...rawArguments };
    return updated;
  };
  if (DEFAULT_CWD_TOOLS.has(tool)) {
    if (rawArguments.cwd === undefined) {
      clone().cwd = defaultCwd;
    } else if (typeof rawArguments.cwd === 'string') {
      const resolved = resolveAgainstDefaultCwd(rawArguments.cwd, defaultCwd);
      if (resolved !== rawArguments.cwd) clone().cwd = resolved;
    }
  }
  if (OPTIONAL_PATH_CWD_TOOLS.has(tool) && rawArguments.path === undefined) {
    clone().path = defaultCwd;
  } else if (RELATIVE_PATH_TOOLS.has(tool) && typeof rawArguments.path === 'string') {
    const resolved = resolveAgainstDefaultCwd(rawArguments.path, defaultCwd);
    if (resolved !== rawArguments.path) clone().path = resolved;
  }
  if (TARGET_PATH_TOOLS.has(tool) && Array.isArray(rawArguments.targets)) {
    let changed = false;
    const nextTargets = rawArguments.targets.map(target => {
      if (!target || typeof target !== 'object' || typeof target.path !== 'string') return target;
      const resolved = resolveAgainstDefaultCwd(target.path, defaultCwd);
      if (resolved === target.path) return target;
      changed = true;
      return { ...target, path: resolved };
    });
    if (changed) clone().targets = nextTargets;
  }
  if (tool === 'dev_wait' && rawArguments.condition && typeof rawArguments.condition === 'object' && !Array.isArray(rawArguments.condition)) {
    const cond = rawArguments.condition;
    if (cond.kind === 'file_exists' || cond.kind === 'file_changed') {
      let nextCond = cond;
      if (typeof cond.path === 'string') {
        const resolved = resolveAgainstDefaultCwd(cond.path, defaultCwd);
        if (resolved !== cond.path) nextCond = { ...nextCond, path: resolved };
      }
      if (cond.kind === 'file_exists' && typeof cond.companion_log_path === 'string') {
        const resolvedLog = resolveAgainstDefaultCwd(cond.companion_log_path, defaultCwd);
        if (resolvedLog !== cond.companion_log_path) nextCond = { ...nextCond, companion_log_path: resolvedLog };
      }
      if (nextCond !== cond) clone().condition = nextCond;
    }
  }
  return updated;
}

function admittedDefaultCwd(operation) {
  if (operation?.admitted_cwd_json == null) return undefined;
  try {
    const value = JSON.parse(operation.admitted_cwd_json);
    return value === null || (typeof value === 'string' && posix.isAbsolute(value)) ? value : undefined;
  } catch {
    return undefined;
  }
}

export const MAX_TOOL_ERROR_BYTES = 16 * 1024;

function boundedError(error, maxBytes = MAX_TOOL_ERROR_BYTES) {
  const text = error instanceof Error ? error.message : String(error);
  return boundTextHeadTail(text, maxBytes, { headShare: 0.4 });
}

export function renderToolResult(result) {
  if (result?.isError) {
    const text = Array.isArray(result.content)
      ? result.content.filter(block => block?.type === 'text').map(block => block.text).join('\n')
      : 'MCP tool failed';
    throw new Error(text || 'MCP tool failed');
  }
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const textOnly = blocks.length > 0 && blocks.every(block => block?.type === 'text');
  // A tool that returns structuredContent also renders the same payload as text, so
  // sending the whole envelope billed the model twice for one result. Send one form:
  // the rendered text, which carries the tool's own guidance (a detached exec's wait
  // hint, for example), and fall back to the structured value when the content is not
  // plain text.
  const text = textOnly
    ? blocks.map(block => block.text).join('\n')
    : result?.structuredContent !== undefined
      ? JSON.stringify(result.structuredContent)
      : JSON.stringify(result);
  if (Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES) throw new Error('result_too_large');
  return text;
}

export function deriveAdapterRpcBudgetMs(toolTimeoutMs) {
  if (!Number.isSafeInteger(toolTimeoutMs) || toolTimeoutMs <= 0) return undefined;
  const margin = Math.min(5_000, Math.max(2_000, Math.floor(toolTimeoutMs * 0.1)));
  const raw = toolTimeoutMs - margin;
  if (raw < 5_000) return toolTimeoutMs >= 6_000 ? 5_000 : undefined;
  return Math.min(300_000, raw);
}

function normalizeTargetPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0')) return null;
  if (rawPath === '~') return posix.normalize(homedir());
  if (rawPath.startsWith('~/')) {
    return posix.resolve(homedir(), rawPath.slice(2));
  }
  return posix.normalize(rawPath);
}

function extractSingleFileScopedPaths(baseTool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  if (baseTool === 'write') {
    const normalized = normalizeTargetPath(args.path);
    return normalized ? [normalized] : null;
  }
  if (baseTool === 'edit') {
    if (!Array.isArray(args.targets) || args.targets.length === 0) return null;
    const paths = [];
    for (const target of args.targets) {
      if (!target || typeof target !== 'object' || Array.isArray(target)) return null;
      const normalized = normalizeTargetPath(target.path);
      if (!normalized) return null;
      paths.push(normalized);
    }
    return paths;
  }
  return null;
}

const BATCH_CALL_HEADER = /^call (\d+)(?: \([^\n]+\))?(?: \[([^\]\n]+)\])?: (?:fulfilled(?: \(downstream isError\))?|rejected [A-Z0-9_]+:.*)$/;

function isDevWaitRoute(server, tool) {
  return server === 'dev' && normalizeDevInnerTool(tool) === 'wait';
}

function resolveOperationSingleRoute(operation) {
  if (!operation) return null;
  if (operation.tool.startsWith('dev_')) {
    return { server: 'dev', tool: normalizeDevInnerTool(operation.tool) };
  }
  const route = parseOperationRoute(operation);
  if (!route || Array.isArray(route.calls)) return null;
  return { server: route.server, tool: normalizeDevInnerTool(route.tool) ?? route.tool };
}

function classifyNestedBatchEntries(results, parsedServer, parsedTool, route) {
  let sawFailed = false;
  for (let i = 0; i < results.length; i += 1) {
    const entry = results[i];
    if (entry?.status === 'rejected') {
      if (entry?.error?.code === 'DEFERRED_AFTER_PROMOTION') return 'promoted';
      sawFailed = true;
      continue;
    }
    if (entry?.result?.isError === true) {
      sawFailed = true;
      continue;
    }
    if (entry?.status === 'fulfilled') {
      const idx = Number.isInteger(entry.index) ? entry.index : i;
      const reqEntry = route?.calls?.[idx] ? resolveBatchEntryRoute(route, route.calls[idx]) : null;
      const entryServer = entry.server ?? parsedServer ?? reqEntry?.server ?? route?.server;
      const entryTool = entry.tool ?? parsedTool ?? reqEntry?.tool ?? route?.tool;
      const outcome = classifySequentialRouteResult(entryServer, entryTool, entry.result);
      if (outcome === 'promoted') return 'promoted';
      if (outcome === 'failed') sawFailed = true;
    }
  }
  return sawFailed ? 'failed' : 'succeeded';
}

function resolveHeaderSectionRoute(callIndex, routeTag, route) {
  if (routeTag) {
    const slash = routeTag.indexOf('/');
    if (slash > 0) {
      return { server: routeTag.slice(0, slash), tool: routeTag.slice(slash + 1) };
    }
  }
  if (route?.calls && Number.isInteger(callIndex) && callIndex >= 0 && callIndex < route.calls.length) {
    const resolved = resolveBatchEntryRoute(route, route.calls[callIndex]);
    if (resolved) return { server: resolved.server, tool: resolved.tool };
  }
  return route ? { server: route.server, tool: route.tool } : null;
}

function classifyBatchTextOutcome(text, route) {
  if (typeof text !== 'string' || text.length === 0) return 'succeeded';
  const lines = text.split('\n');
  let section = [];
  let sectionRoute = null;
  let sawFailed = false;
  const flushSection = () => {
    if (!sectionRoute || section.length === 0) return null;
    const body = section.join('\n');
    if (isDevCommandRoute(sectionRoute.server, sectionRoute.tool)) {
      if (isPromotedDevCommandResult(body)) return 'promoted';
      if (hasUnsuccessfulCommandFooter(body)) sawFailed = true;
    } else if (isDevWaitRoute(sectionRoute.server, sectionRoute.tool)) {
      if (isUnsuccessfulDevWaitResult(body)) sawFailed = true;
    }
    return null;
  };
  for (const line of lines) {
    const match = BATCH_CALL_HEADER.exec(line);
    if (match) {
      if (flushSection() === 'promoted') return 'promoted';
      section = [];
      sectionRoute = null;
      if (/^call \d+(?: \([^\n]+\))?(?: \[[^\]\n]+\])?: rejected DEFERRED_AFTER_PROMOTION:/.test(line)) {
        return 'promoted';
      }
      if (/^call \d+(?: \([^\n]+\))?(?: \[[^\]\n]+\])?: (?:rejected [A-Z0-9_]+:|fulfilled \(downstream isError\)$)/.test(line)) {
        sawFailed = true;
      } else {
        sectionRoute = resolveHeaderSectionRoute(Number.parseInt(match[1], 10), match[2], route);
      }
    } else if (sectionRoute) {
      section.push(line);
    }
  }
  if (flushSection() === 'promoted') return 'promoted';
  return sawFailed ? 'failed' : 'succeeded';
}

function classifyMcpStepResult(operation, result) {
  if (result?.isError === true) return 'failed';
  const route = parseOperationRoute(operation);
  const isLocalBatch = operation.tool === 'local_tool_batch'
    || (operation.tool === 'local_fallback_dispatch' && Array.isArray(route?.calls));
  if (isLocalBatch) {
    const structuredResults = result?.structuredContent?.results;
    if (Array.isArray(structuredResults)) {
      return classifyNestedBatchEntries(
        structuredResults,
        result.structuredContent?.server,
        result.structuredContent?.tool,
        route,
      );
    }
    const text = Array.isArray(result?.content)
      ? result.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
      : '';
    try {
      const parsed = JSON.parse(text);
      const results = parsed?.structuredContent?.results ?? parsed?.results;
      if (Array.isArray(results)) {
        return classifyNestedBatchEntries(
          results,
          parsed?.structuredContent?.server ?? parsed?.server,
          parsed?.structuredContent?.tool ?? parsed?.tool,
          route,
        );
      }
    } catch {
      // Rendered text batch output.
    }
    return classifyBatchTextOutcome(text, route);
  }
  const single = resolveOperationSingleRoute(operation);
  if (!single) return 'succeeded';
  return classifySequentialRouteResult(single.server, single.tool, result);
}

export function hasUnsuccessfulCommandFooter(text) {
  return typeof text === 'string' && hasUnsuccessfulDevCommandFooter(text);
}

export class OperationCore {
  constructor({ stateDir, mcpUrl, callbackUrl, toolTimeoutMs }) {
    this.store = new AdapterStore(stateDir);
    this.mcpUrl = mcpUrl;
    this.callbackUrl = callbackUrl;
    this.toolTimeoutMs = toolTimeoutMs;
    this.rpcBudgetMs = deriveAdapterRpcBudgetMs(toolTimeoutMs);
    this._active = new Map();
    this._tails = new Map();
    this._fileActive = new Map();
    this._filePathTails = new Map();
    this._readOnlyTools = new Set([
      'dev_read',
      'dev_list_directory',
      'dev_search',
      'dev_review_changes',
      'dev_mutation_status',
      'dev_push_watch',
      // dev_wait is non-readOnly in pi-dev (arming/cancel writes durable wait state),
      // but stays concurrent here so waits never deadlock behind a running dev_bash/dev_exec.
      'dev_wait',
      'local_tool_list',
      'local_tool_schema',
    ]);
  }

  start() {
    this.store.recoverOperations();
    const rawDays = process.env.WEBSESSION_ADAPTER_RETENTION_DAYS;
    const retentionDays = rawDays === undefined || rawDays === ''
      ? DEFAULT_OPERATION_RETENTION_DAYS
      : Number(rawDays);
    if (Number.isFinite(retentionDays) && retentionDays > 0) {
      const runPrune = () => {
        try {
          const stats = this.store.pruneExpired({ retentionDays, vacuum: 'auto' });
          if (stats.operationsDeleted > 0 || stats.capabilitiesDeleted > 0 || stats.vacuumed) {
            console.log(`operations.sqlite pruned: ops=${stats.operationsDeleted} caps=${stats.capabilitiesDeleted} pairings=${stats.pairingCodesDeleted} vacuumed=${stats.vacuumed}`);
          }
        } catch (error) {
          console.error(`operations.sqlite prune warning: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      runPrune();
      this._pruneTimer = setInterval(runPrune, 24 * 60 * 60 * 1000);
      this._pruneTimer.unref?.();
    }
    if (!this.mcpUrl) return;
    for (const item of this.store.recoverableScheduleItems()) {
      if (item.kind === 'sequential_batch') {
        this._scheduleSequentialBatch(item.principalId, item.batchId);
      } else {
        this._schedule(item.id);
      }
    }
  }

  close() {
    if (this._pruneTimer) {
      clearInterval(this._pruneTimer);
      this._pruneTimer = null;
    }
    this.store.close();
    return closeMcpPools();
  }

  async permittedTools(capabilityToken, { signal } = {}) {
    const principal = this.store.resolveCapability(capabilityToken);
    if (!principal) return undefined;
    if (!this.mcpUrl) throw new Error('adapter MCP URL is unavailable');
    const listed = await listMcpTools({
      mcpUrl: this.mcpUrl,
      stateDir: this.store.stateDir,
      callbackUrl: this.callbackUrl,
      signal,
    });
    for (const tool of listed.tools) {
      if (tool?.annotations?.readOnlyHint === true && typeof tool.name === 'string' && !SERIALIZED_TOOLS.has(tool.name)) this._readOnlyTools.add(tool.name);
    }
    return { principal, tools: listed.tools, instructions: listed.instructions };
  }

  getDefaultCwd(capabilityToken) {
    const principal = this.store.resolveCapability(capabilityToken);
    if (!principal) return { unauthorized: true };
    return { defaultCwd: principal.defaultCwd };
  }

  async setDefaultCwd(capabilityToken, requestedCwd) {
    const principal = this.store.resolveCapability(capabilityToken);
    if (!principal) return { unauthorized: true };
    if (requestedCwd === null || requestedCwd === '') {
      const updated = this.store.updateCapabilityDefaultCwd(principal.id, null);
      if (updated === undefined) return { unauthorized: true };
      return { defaultCwd: null };
    }
    if (typeof requestedCwd !== 'string' || requestedCwd.includes('\0')) {
      return { invalidCwd: true, message: 'cwd must be a non-empty string without NUL bytes, or null to clear' };
    }
    const candidate = (requestedCwd.startsWith('/') || requestedCwd === '~' || requestedCwd.startsWith('~/'))
      ? requestedCwd
      : (principal.defaultCwd ? posix.resolve(principal.defaultCwd, requestedCwd) : requestedCwd);
    if (!this.mcpUrl) throw new Error('adapter MCP URL is unavailable');
    const listed = await listMcpTools({
      mcpUrl: this.mcpUrl,
      stateDir: this.store.stateDir,
      callbackUrl: this.callbackUrl,
    });
    if (listed.tools.some(tool => tool?.name === 'dev_list_directory')) {
      let result;
      try {
        result = await callMcpTool(
          { mcpUrl: this.mcpUrl, stateDir: this.store.stateDir, callbackUrl: this.callbackUrl, timeoutMs: this.toolTimeoutMs },
          'dev_list_directory',
          { path: candidate, limit: 30 },
        );
      } catch (error) {
        return { invalidCwd: true, message: boundedError(error) };
      }
      let listing;
      try {
        listing = renderToolResult(result);
      } catch (error) {
        return { invalidCwd: true, message: boundedError(error) };
      }
      const firstLine = listing.split('\n', 1)[0] || '';
      const canonical = firstLine.startsWith('dir: ') ? firstLine.slice('dir: '.length).trim() : candidate;
      if (!canonical || canonical.includes('\0')) {
        return { invalidCwd: true, message: 'unable to resolve canonical directory path' };
      }
      const updated = this.store.updateCapabilityDefaultCwd(principal.id, canonical);
      if (updated === undefined) return { unauthorized: true };
      return { defaultCwd: canonical, listing };
    }
    if (!candidate.startsWith('/')) {
      return { invalidCwd: true, message: 'cwd must be an absolute path when dev_list_directory is unavailable' };
    }
    const normalized = posix.normalize(candidate);
    const updated = this.store.updateCapabilityDefaultCwd(principal.id, normalized);
    if (updated === undefined) return { unauthorized: true };
    return { defaultCwd: normalized };
  }

  submit(
    capabilityToken,
    clientNonce,
    parsedRequest,
    sourceProfile,
    turnId = null,
    { deferSchedule = false, ...admission } = {},
  ) {
    let result;
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      result = this._admit(capabilityToken, clientNonce, parsedRequest, sourceProfile, turnId, admission);
      this.store.db.exec(result.operation ? 'COMMIT' : 'ROLLBACK');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    if (!deferSchedule && result.operation?.state === 'queued') this._schedule(result.operation.id);
    return result;
  }

  _admit(
    capabilityToken, clientNonce, parsedRequest, sourceProfile, turnId,
    { requestHashOverride, batchId = null, batchIndex = null, stopOnError = null, submissionKind = 'single' } = {},
  ) {
    if (!this.mcpUrl) throw new Error('adapter MCP URL is unavailable');
    const principal = this.store.resolveCapability(capabilityToken);
    if (!principal) return { unauthorized: true };
    if (!this.store.advanceTurn(principal.id, turnId)) return { superseded: true };

    const classification = sourceProfile === 'universal-get-v1' ? 'confirmation_required' : 'automatic';
    const hash = requestHashOverride || requestHash(parsedRequest.requestJson);
    const state = classification === 'automatic' ? 'queued' : 'confirmation_required';
    const submitted = this.store.submitOperation(principal.id, clientNonce, parsedRequest.requestJson, hash, {
      tool: parsedRequest.normalized.tool,
      policyClass: classification,
      sourceProfile,
      state,
      turnId,
      batchId,
      batchIndex,
      stopOnError,
      submissionKind,
      admittedCwd: principal.defaultCwd,
    });
    if (
      !submitted.operation
      || submitted.operation.request_hash !== hash
      || submitted.operation.turn_id !== turnId
      || submitted.operation.batch_id !== batchId
      || submitted.operation.batch_index !== batchIndex
      || submitted.operation.stop_on_error !== stopOnError
      || (submitted.operation.submission_kind !== null && submitted.operation.submission_kind !== submissionKind)
    ) {
      return { nonceConflict: true };
    }

    const response = {
      operation: submitted.operation,
      continuationToken: this.store.continuationToken(submitted.operation.id),
      created: submitted.created,
    };
    if (submitted.operation.state === 'confirmation_required') {
      response.confirmation = {
        capability: submitted.confirmationCapability || this.store.confirmationCapability(submitted.operation.id),
        challenge: submitted.challenge || this.store.confirmationChallenge(submitted.operation.id),
        expiresMs: submitted.operation.confirmation_expires_ms,
        summary: `invoke ${parsedRequest.normalized.tool}`,
      };
    }
    return response;
  }

  submitBatch(capabilityToken, clientNonce, parsedItems, turnId = null, { sequential = false, stopOnError = true } = {}) {
    // Domain separation and the complete nonce keep batch item identities distinct.
    const nonceHash = createHash('sha256').update(clientNonce).digest('base64url');
    const batchId = sequential ? `seq.${nonceHash}` : null;
    const persistedStopOnError = sequential ? (stopOnError ? 1 : 0) : null;
    const submissions = [];
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      for (let index = 0; index < parsedItems.length; index += 1) {
        const itemHash = sequential
          ? requestHash(`${parsedItems[index].requestJson}|seq:${stopOnError ? 1 : 0}:${index}:${parsedItems.length}`)
          : undefined;
        const submitted = this._admit(
          capabilityToken,
          `batch.${nonceHash}.${index}`,
          parsedItems[index],
          'json-post-v1',
          turnId,
          {
            submissionKind: 'batch_item',
            requestHashOverride: itemHash,
            batchId,
            batchIndex: sequential ? index : null,
            stopOnError: persistedStopOnError,
          },
        );
        if (submitted.unauthorized || submitted.superseded || submitted.nonceConflict) {
          this.store.db.exec('ROLLBACK');
          return submitted;
        }
        submissions.push(submitted);
      }
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    if (sequential) {
      this._scheduleSequentialBatch(submissions[0].operation.principal_id, batchId);
    } else {
      for (const submitted of submissions) {
        if (submitted.operation.state === 'queued') this._schedule(submitted.operation.id);
      }
    }
    return { submissions };
  }

  _isUnsuccessfulStep(operation) {
    return this._classifyOperationOutcome(operation) === 'failed';
  }

  _classifyOperationOutcome(operation) {
    if (!operation || operation.state !== 'completed') return 'failed';
    if (operation.step_outcome === 'promoted' || operation.step_outcome === 'failed' || operation.step_outcome === 'succeeded') {
      return operation.step_outcome;
    }
    const route = parseOperationRoute(operation);
    const isLocalBatch = operation.tool === 'local_tool_batch'
      || (operation.tool === 'local_fallback_dispatch' && Array.isArray(route?.calls));
    if (isLocalBatch) {
      const full = operation.result_text ?? this.store.getOperationResult(operation.id) ?? '';
      try {
        const parsed = JSON.parse(full);
        const results = parsed?.structuredContent?.results ?? parsed?.results;
        if (Array.isArray(results)) {
          return classifyNestedBatchEntries(
            results,
            parsed?.structuredContent?.server ?? parsed?.server,
            parsed?.structuredContent?.tool ?? parsed?.tool,
            route,
          );
        }
      } catch {
        return classifyBatchTextOutcome(full, route);
      }
      return 'succeeded';
    }
    const single = resolveOperationSingleRoute(operation);
    if (!single) return 'succeeded';
    if (isDevCommandRoute(single.server, single.tool)) {
      const tail = operation.result_text ?? this.store.getOperationTailText(operation.id) ?? '';
      if (isPromotedDevCommandResult(tail)) return 'promoted';
      if (hasUnsuccessfulCommandFooter(tail)) return 'failed';
      return 'succeeded';
    }
    if (isDevWaitRoute(single.server, single.tool)) {
      const text = operation.result_text ?? this.store.getOperationResult(operation.id) ?? '';
      return isUnsuccessfulDevWaitResult(text) ? 'failed' : 'succeeded';
    }
    return 'succeeded';
  }

  _scheduleSequentialBatch(principalId, batchId) {
    const operations = this.store.getBatchOperations(principalId, batchId);
    if (operations.length === 0) return;
    const stopOnError = operations[0].stop_on_error !== 0;

    const queuedIds = [];
    for (const op of operations) {
      if (op.state === 'queued' && !this._active.has(op.id)) {
        queuedIds.push(op.id);
      }
    }
    if (queuedIds.length === 0) return;

    const resolvers = new Map();
    const promises = new Map();
    for (const id of queuedIds) {
      let resolveDone;
      const promise = new Promise(resolve => { resolveDone = resolve; });
      resolvers.set(id, resolveDone);
      promises.set(id, promise);
      this._active.set(id, promise);
    }

    const laneKeys = new Set([principalId]);
    for (const op of operations) {
      for (const key of this._mutationLaneKeys(op)) laneKeys.add(key);
    }

    this._enqueueLanes([...laneKeys], async () => {
      try {
        let failedPrior = false;
        let promotedPrior = false;
        for (const op of this.store.getBatchOperations(principalId, batchId)) {
          const id = op.id;
          const done = resolvers.get(id);
          if (!done) {
            const priorOutcome = this._classifyOperationOutcome(op);
            if (priorOutcome === 'promoted') promotedPrior = true;
            else if (stopOnError && priorOutcome === 'failed') failedPrior = true;
            continue;
          }
          try {
            if (promotedPrior) {
              this.store.rejectOperation(id, 'deferred_after_promotion');
            } else if (failedPrior) {
              this.store.rejectOperation(id, 'skipped_after_prior_failure');
            } else {
              await this._run(id);
              const after = this.store.getOperation(id);
              const stepOutcome = this._classifyOperationOutcome(after);
              if (stepOutcome === 'promoted') promotedPrior = true;
              else if (stopOnError && stepOutcome === 'failed') failedPrior = true;
            }
          } finally {
            resolvers.delete(id);
            if (this._active.get(id) === promises.get(id)) this._active.delete(id);
            done();
          }
        }
      } finally {
        for (const [id, done] of resolvers) {
          if (this._active.get(id) === promises.get(id)) this._active.delete(id);
          done();
        }
      }
    });
  }

  _enqueueLanes(laneKeys, taskFn) {
    const keys = [...new Set(laneKeys)];
    const deps = [];
    for (const key of keys) {
      const prev = this._tails.get(key);
      if (prev) deps.push(prev);
      const priorFiles = this._fileActive.get(key);
      if (priorFiles) deps.push(...priorFiles);
    }
    let current;
    const cleanup = () => {
      for (const key of keys) {
        if (this._tails.get(key) === current) this._tails.delete(key);
      }
    };
    const barrier = deps.length === 0
      ? Promise.resolve()
      : deps.length === 1
        ? deps[0].catch(() => {})
        : Promise.allSettled(deps);
    current = barrier.then(taskFn).then(
      value => {
        cleanup();
        return value;
      },
      () => {
        cleanup();
      },
    );
    for (const key of keys) {
      this._tails.set(key, current);
    }
    return current;
  }

  _enqueuePrincipal(principalId, taskFn) {
    return this._enqueueLanes([principalId], taskFn);
  }

  // File-scoped Dev mutations (dev_write / dev_edit) wait behind any prior exclusive Dev
  // op (bash/exec/file_ops/run_script/batch) and drain before any later exclusive op.
  // Disjoint target paths overlap while same-path writes/edits chain FIFO in submission order.
  _enqueueFileScoped(principalId, targetPaths, taskFn) {
    const uniquePaths = [...new Set(targetPaths)];
    const deps = [];
    const previousExclusive = this._tails.get(principalId);
    if (previousExclusive) deps.push(previousExclusive);
    let pathMap = this._filePathTails.get(principalId);
    if (!pathMap) {
      pathMap = new Map();
      this._filePathTails.set(principalId, pathMap);
    }
    for (const targetPath of uniquePaths) {
      const prevForPath = pathMap.get(targetPath);
      if (prevForPath) deps.push(prevForPath);
    }
    let set = this._fileActive.get(principalId);
    if (!set) {
      set = new Set();
      this._fileActive.set(principalId, set);
    }
    const barrier = deps.length === 0
      ? Promise.resolve()
      : deps.length === 1
        ? deps[0].catch(() => {})
        : Promise.allSettled(deps);
    let promise;
    const cleanup = () => {
      set.delete(promise);
      if (set.size === 0 && this._fileActive.get(principalId) === set) {
        this._fileActive.delete(principalId);
      }
      for (const targetPath of uniquePaths) {
        if (pathMap.get(targetPath) === promise) pathMap.delete(targetPath);
      }
      if (pathMap.size === 0 && this._filePathTails.get(principalId) === pathMap) {
        this._filePathTails.delete(principalId);
      }
    };
    promise = barrier.then(taskFn).then(
      value => {
        cleanup();
        return value;
      },
      () => {
        cleanup();
      },
    );
    set.add(promise);
    for (const targetPath of uniquePaths) {
      pathMap.set(targetPath, promise);
    }
    return promise;
  }

  confirm(operationId, confirmationCapability, challenge) {
    if (!this.store.confirmationCapabilityMatches(operationId, confirmationCapability)) return { notFound: true };
    const operation = this.store.getOperation(operationId);
    if (!operation) return { notFound: true };
    if (operation.state === 'confirmation_required') {
      const principal = this.store.activeCapabilityById(operation.principal_id);
      if (!principal) return { authorizationInvalid: true, operation };
    }

    const confirmed = this.store.confirmOperation(operationId, challenge);
    if (confirmed.invalid) return { notFound: true };
    if (confirmed.authorizationInvalid) return { authorizationInvalid: true, operation: confirmed.operation };
    if (confirmed.operation?.state === 'queued') this._schedule(operationId);
    return {
      operation: confirmed.operation,
      continuationToken: this.store.continuationToken(operationId),
    };
  }

  lookupEnhancedCall(capabilityToken, clientNonce) {
    const principal = this.store.resolveCapability(capabilityToken);
    if (!principal) return { unauthorized: true };
    const operation = this.store.findEnhancedCall(principal.id, clientNonce);
    if (!operation) return { notFound: true };
    return { operation, continuationToken: this.store.continuationToken(operation.id) };
  }

  readOperation(operationId, continuationToken) {
    if (!this.store.continuationMatches(operationId, continuationToken)) return undefined;
    return this.store.getOperation(operationId);
  }

  readOperationChunk(operationId, continuationToken, chunkNumber) {
    if (!this.store.continuationMatches(operationId, continuationToken)) return undefined;
    const operation = this.store.getOperation(operationId);
    if (!operation || operation.state !== 'completed') return undefined;
    return this.store.getOperationChunk(operationId, chunkNumber);
  }

  readOperationResult(operationId, continuationToken) {
    if (!this.store.continuationMatches(operationId, continuationToken)) return undefined;
    return this.store.getOperationResult(operationId);
  }

  async waitForOperation(operationId, timeoutMs, signal = undefined) {
    const active = this._active.get(operationId);
    if (active && !signal?.aborted) {
      let timer;
      let onAbort;
      try {
        await Promise.race([
          active.catch(() => {}),
          new Promise(resolve => {
            timer = setTimeout(resolve, timeoutMs);
            onAbort = resolve;
            signal?.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
      }
    }
    return this.store.getOperation(operationId);
  }

  _isReadOnlyLocalRoute(server, tool, args, hadArguments) {
    if (server === 'dev') {
      const baseTool = normalizeDevInnerTool(tool);
      return Boolean(baseTool && this._readOnlyTools.has(`dev_${baseTool}`));
    }
    return isKnownReadOnlyRoute(server, tool, args, { hadArguments });
  }

  _isConcurrentOperation(operation) {
    if (!operation) return true;
    if (this._readOnlyTools.has(operation.tool)) return true;
    const route = parseOperationRoute(operation);
    if (!route) return false;
    if (route.calls) {
      return route.calls.length > 0 && route.calls.every(entry => {
        const resolved = resolveBatchEntryRoute(route, entry);
        if (!resolved) return false;
        return this._isReadOnlyLocalRoute(resolved.server, resolved.tool, resolved.arguments, resolved.hadArguments);
      });
    }
    return this._isReadOnlyLocalRoute(route.server, route.tool, route.arguments, route.hadArguments);
  }

  _isFileScopedDevMutation(operation) {
    if (!operation) return false;
    if (operation.tool === 'dev_write' || operation.tool === 'dev_edit') return true;
    const route = parseOperationRoute(operation);
    if (!route) return false;
    if (route.calls) {
      return route.calls.length > 0 && route.calls.every(entry => {
        const resolved = resolveBatchEntryRoute(route, entry);
        if (!resolved || resolved.server !== 'dev') return false;
        const baseTool = normalizeDevInnerTool(resolved.tool);
        return Boolean(baseTool && FILE_SCOPED_DEV_TOOLS.has(baseTool));
      });
    }
    if (route.server !== 'dev') return false;
    const baseTool = normalizeDevInnerTool(route.tool);
    return Boolean(baseTool && FILE_SCOPED_DEV_TOOLS.has(baseTool));
  }

  _extractFileScopedPaths(operation) {
    if (!operation) return null;
    let parsedArgs;
    try {
      parsedArgs = JSON.parse(operation.request_json)?.arguments;
    } catch {
      return null;
    }
    const effectiveArgs = applyDefaultCwd(operation.tool, parsedArgs, admittedDefaultCwd(operation));
    let paths = null;
    if (operation.tool === 'dev_write') {
      paths = extractSingleFileScopedPaths('write', effectiveArgs);
    } else if (operation.tool === 'dev_edit') {
      paths = extractSingleFileScopedPaths('edit', effectiveArgs);
    } else {
      const route = unwrapLocalRoute(operation.tool, effectiveArgs);
      if (!route) return null;
      if (route.calls) {
        if (route.calls.length === 0) return null;
        paths = [];
        for (const entry of route.calls) {
          const resolved = resolveBatchEntryRoute(route, entry);
          if (!resolved || resolved.server !== 'dev') return null;
          const baseTool = normalizeDevInnerTool(resolved.tool);
          if (!baseTool || !FILE_SCOPED_DEV_TOOLS.has(baseTool)) return null;
          const entryPaths = extractSingleFileScopedPaths(baseTool, resolved.arguments);
          if (!entryPaths) return null;
          paths.push(...entryPaths);
        }
      } else {
        if (route.server !== 'dev') return null;
        const baseTool = normalizeDevInnerTool(route.tool);
        if (!baseTool || !FILE_SCOPED_DEV_TOOLS.has(baseTool)) return null;
        paths = extractSingleFileScopedPaths(baseTool, route.arguments);
      }
    }
    // Only overlap file-scoped mutations when every target path is absolute after
    // applying defaultCwd/tilde expansion; unresolved relative paths could alias an
    // absolute path to the same file when no capability defaultCwd is configured.
    if (!paths || paths.length === 0 || paths.some(targetPath => !targetPath.startsWith('/'))) {
      return null;
    }
    return paths;
  }

  _mutationLaneKeys(operation) {
    if (!operation) return [];
    const route = parseOperationRoute(operation);
    if (!route) return [operation.principal_id];
    if (route.calls) {
      if (route.calls.length === 0) {
        return [route.server && route.server !== 'dev'
          ? `${operation.principal_id}:server:${route.server}`
          : operation.principal_id];
      }
      const keys = new Set();
      for (const entry of route.calls) {
        const resolved = resolveBatchEntryRoute(route, entry);
        if (!resolved || resolved.server === 'dev') {
          keys.add(operation.principal_id);
        } else {
          keys.add(`${operation.principal_id}:server:${resolved.server}`);
        }
      }
      return [...keys];
    }
    if (route.server && route.server !== 'dev') {
      return [`${operation.principal_id}:server:${route.server}`];
    }
    return [operation.principal_id];
  }

  _mutationLaneKey(operation) {
    return this._mutationLaneKeys(operation)[0] ?? operation?.principal_id;
  }

  _schedule(operationId) {
    if (this._active.has(operationId)) return this._active.get(operationId);
    const operation = this.store.getOperation(operationId);
    const concurrent = this._isConcurrentOperation(operation);
    const fileScopedPaths = !concurrent && this._isFileScopedDevMutation(operation)
      ? this._extractFileScopedPaths(operation)
      : null;
    const execution = concurrent
      ? Promise.resolve().then(() => this._run(operationId))
      : fileScopedPaths
        ? this._enqueueFileScoped(operation.principal_id, fileScopedPaths, () => this._run(operationId))
        : this._enqueueLanes(this._mutationLaneKeys(operation), () => this._run(operationId));
    this._active.set(operationId, execution);
    execution.catch(() => {}).finally(() => {
      if (this._active.get(operationId) === execution) this._active.delete(operationId);
    });
    return execution;
  }

  async _run(operationId) {
    if (!this.store.claimQueued(operationId)) return;
    const operation = this.store.getOperation(operationId);
    const principal = this.store.activeCapabilityById(operation.principal_id);
    if (!principal) {
      this.store.rejectOperation(operationId, 'submission capability expired or was revoked before execution');
      return;
    }
    if (!this.store.isCurrentTurn(operation.principal_id, operation.turn_id)) {
      this.store.rejectOperation(operationId, 'superseded_by_newer_turn');
      return;
    }
    const classification = operation.source_profile === 'universal-get-v1' ? 'confirmation_required' : 'automatic';
    if (classification !== operation.policy_class) {
      this.store.rejectOperation(operationId, 'operation execution class changed before dispatch');
      return;
    }
    if (classification === 'confirmation_required' && !operation.confirmation_used_ms) {
      this.store.rejectOperation(operationId, 'universal GET confirmation is missing');
      return;
    }

    const request = JSON.parse(operation.request_json);
    const admittedCwd = admittedDefaultCwd(operation);
    // Legacy queued operations did not retain the capability default. If an operation
    // would inherit it, recovery cannot safely infer the original target from today's value.
    if (admittedCwd === undefined
        && applyDefaultCwd(operation.tool, request.arguments, '/__webharness_missing_admitted_cwd__') !== request.arguments) {
      this.store.rejectOperation(operationId, 'original_default_cwd_not_recorded');
      return;
    }
    const requestArguments = applyDefaultCwd(operation.tool, request.arguments, admittedCwd);
    let dispatchStarted = false;
    let result;
    try {
      result = await callMcpTool(
        {
          mcpUrl: this.mcpUrl,
          stateDir: this.store.stateDir,
          callbackUrl: this.callbackUrl,
          timeoutMs: this.toolTimeoutMs,
          rpcBudgetMs: this.rpcBudgetMs,
        },
        operation.tool,
        requestArguments,
        {
          onBeforeDispatch: async () => {
            this.store.db.exec('BEGIN IMMEDIATE');
            try {
              if (!this.store.activeCapabilityById(operation.principal_id)) throw new Error('submission capability expired or was revoked before execution');
              if (!this.store.isCurrentTurn(operation.principal_id, operation.turn_id)) throw new Error('superseded_by_newer_turn');
              if (!this.store.markDispatchStarted(operationId)) throw new Error('failed to persist dispatch intent');
              this.store.db.exec('COMMIT');
            } catch (error) {
              this.store.db.exec('ROLLBACK');
              throw error;
            }
            dispatchStarted = true;
          },
        },
      );
    } catch (error) {
      if (dispatchStarted) this.store.markUnknownOutcome(operationId);
      else if (error?.message === 'superseded_by_newer_turn' || error?.message === 'submission capability expired or was revoked before execution') this.store.rejectOperation(operationId, error.message);
      else this.store.failOperation(operationId, boundedError(error));
      return;
    }

    const stepOutcome = classifyMcpStepResult(operation, result);
    let resultText;
    try {
      resultText = renderToolResult(result);
    } catch (error) {
      this.store.failOperation(operationId, await this._describeToolFailure(error, operation.tool, requestArguments));
      return;
    }
    this.store.completeOperation(operationId, resultText, stepOutcome);
  }

  // 1MCP rejects an argument object that fails the tool's input schema with the bare
  // text "schema_input_invalid", which names neither the field nor the rule. Explain it
  // from the same schema so the client can fix the call instead of guessing or spending
  // a round trip on GET /v1/tools/<name>. Any other failure keeps its own message.
  async _describeToolFailure(error, tool, args) {
    const message = boundedError(error);
    if (!looksLikeSchemaValidationError(message) || /invalid arguments for tool|schema mismatch for /i.test(message)) return message;
    try {
      const lookup = targetTool => findMcpTool({
        mcpUrl: this.mcpUrl,
        stateDir: this.store.stateDir,
        callbackUrl: this.callbackUrl,
        timeoutMs: this.toolTimeoutMs,
        signal: AbortSignal.timeout(5000),
      }, targetTool);
      const schema = (await lookup(tool))?.inputSchema;
      const detail = explainSchemaViolation(schema, args);
      if (detail) return `${message}: ${tool}: ${detail}`;
      const routed = unwrapLocalRoute(tool, args);
      if (routed) {
        if (routed.calls) {
          const schemaCache = new Map();
          for (let i = 0; i < routed.calls.length; i += 1) {
            const resolved = resolveBatchEntryRoute(routed, routed.calls[i]);
            if (!resolved || resolved.server !== 'dev') continue;
            const baseTool = normalizeDevInnerTool(resolved.tool);
            if (!baseTool) continue;
            if (resolved.hadArguments && resolved.arguments === undefined) continue;
            let innerSchema = schemaCache.get(baseTool);
            if (innerSchema === undefined) {
              innerSchema = (await lookup(`dev_${baseTool}`))?.inputSchema ?? null;
              schemaCache.set(baseTool, innerSchema);
            }
            const innerDetail = explainSchemaViolation(innerSchema, resolved.arguments ?? {});
            if (innerDetail) return `${message}: dev/${baseTool} calls[${i}]: ${innerDetail}`;
          }
        } else if (routed.server === 'dev') {
          const baseTool = normalizeDevInnerTool(routed.tool);
          if (baseTool) {
            const innerSchema = (await lookup(`dev_${baseTool}`))?.inputSchema;
            const innerDetail = explainSchemaViolation(innerSchema, routed.arguments ?? {});
            if (innerDetail) return `${message}: dev/${baseTool}: ${innerDetail}`;
          }
        }
      }
    } catch {
      // The schema could not be read; the upstream message still stands.
    }
    return message;
  }
}
