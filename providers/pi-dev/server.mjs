import { constants as fsConstants } from 'node:fs';
import { CALL_ID_META, RPC_BUDGET_META, WAIT_OUTCOME_META, traceCall, markMutation, diagnosticErrorCode, parseRpcBudgetMs } from './call-diagnostics.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
// Kept local so providers/pi-dev stays self-contained in smaller-profile exports.
import { createStdioErrorReporter } from './stdio-diagnostics.mjs';
import { z } from 'zod';
import { viewMedia } from './media-view.mjs';
import { canonicalDefaultCwd, canonicalWorkspaceRoot, resolveUserCwd, resolveWorkspaceCwd } from './boundary.mjs';
import { detectHostCliAccelerators, formatCliAcceleratorsInstruction } from './cli-accelerators.mjs';
import { fileURLToPath } from 'node:url';
import { IdleExecutionWorker, serveExecutionWorker } from './idle-worker.mjs';
import { pruneBashSpools } from './spool-gc.mjs';
import { DEFAULT_LIST_LIMIT, MAX_LIST_DEPTH, MAX_LIST_LIMIT, runListDirectory } from './list-directory.mjs';
import { DEFAULT_MAX_OUTPUT_BYTES } from './output-limits.mjs';
import {
  DEFAULT_SEARCH_MAX_PER_FILE,
  DEFAULT_SEARCH_MAX_RESULTS,
  MAX_SEARCH_MAX_PER_FILE,
  MAX_SEARCH_MAX_RESULTS,
  runSearch,
} from './search.mjs';

const executionWorker = process.argv.includes('--dev-execution-worker');
const { runRead, runEdit, runWrite } = executionWorker ? await import('./files.mjs') : {};
const { runFileOps } = executionWorker ? await import('./file-ops.mjs') : {};
const { runImportFile } = executionWorker ? await import('./import-file.mjs') : {};
const { createUploadLink } = executionWorker ? await import('./upload.mjs') : {};
const { runReviewChanges } = executionWorker ? await import('./review-changes.mjs') : {};
const { runBash, runExec } = executionWorker ? await import('./shell.mjs') : {};
const { runScript, scriptErrorCode } = executionWorker ? await import('./run-script.mjs') : {};
import {
  renderBashText,
  renderCompactEditText,
  renderDetachedText,
  renderEditPartial,
  renderEditSummary,
  renderEditText,
  renderFileOpsPartial,
  renderFileOpsText,
  renderImportFileText,
  renderListDirectoryText,
  renderReviewChangesText,
  renderSearchText,
  renderWriteText,
} from './render.mjs';
import {
  DEFAULT_SCRIPT_MAX_CALLS,
  DEFAULT_SCRIPT_TIMEOUT_MS,
  MAX_SCRIPT_MAX_CALLS,
  MAX_SCRIPT_TIMEOUT_MS,
  SCRIPT_EXCLUDED_TOOLS,
} from './script-limits.mjs';
import { WaitEngine } from './wait-engine.mjs';
import { PUEUE_SUBMISSION_GUIDANCE } from './pueue-guidance.mjs';
import { OPERATION_KEY_PATTERN, readMutationReceipt, runWithMutationReceipt } from './mutation-receipts.mjs';
import { LocalWaitSources } from './wait-local.mjs';
import { createPushWatchSnapshot, renderPushWatchText, resolvePushHostId } from './push-watch.mjs';
import { waitInputSchema } from './wait-schema.mjs';
import { WaitStore } from './wait-state.mjs';
import { TerminalWaitSource } from './wait-terminal.mjs';

const OWNER_CONTEXT_MAX_BYTES = 32 * 1024;

// Routing rules that must reach every client, independent of any owner context file.
const FILE_ACCESS_INSTRUCTIONS = [
  'Dev file access policy:',
  '- Search text with search, discover names with list_directory, and read known files with read (mode="outline" first for unfamiliar large files) instead of exec or bash.',
  '- If exec or bash fails, do not conclude that filesystem access is unavailable. Retry with read or list_directory.',
  '- Messages start with a code. ENOENT: correct or discover the path. ENOTDIR or EISDIR: call list_directory. EACCES: report the restriction.',
  '- A folder the user names may differ from the directory name. List the parent, then use the exact name.',
  '- Repository and host guidance: before editing a repository, check for and read its AGENTS.md (or CLAUDE.md / GEMINI.md if present). When host-level global guidance is relevant (for example ~/.gemini/GEMINI.md, ~/.codex/AGENTS.md, or ~/.claude/CLAUDE.md), read only the relevant sections.',
  '- Read only, unless the user asks for a change.',
].join('\n');

// Token-cost rules for every client: each tool result stays in context and is re-billed on every later turn.
const PUEUE_ROUTING = `${PUEUE_SUBMISSION_GUIDANCE} When the current prompt tag advertises push for this host, dev/push_watch can observe already-queued Pueue IDs or Claive worker IDs/aliases; end the turn with its short [[AUTO_WAIT_PUSH: <host>/<id>]] marker.`;
const TERMINAL_ROUTING = 'For interactive or human-watched work, use terminal/terminal_open, then dev/wait and terminal/terminal_read. Start persistent dev servers with terminal/terminal_open and check readiness with dev/wait using http_ready.';
const DETACH_FALLBACK = 'Use detach=true only as a fallback when pueued is unavailable. It survives RPC disconnect. A bridge restart ends the job.';

const EXECUTION_EFFICIENCY_INSTRUCTIONS = [
  'Execution efficiency (each result stays in context and is re-billed on every later turn):',
  '- Batch inspection: read several known files in one read call with targets (up to 20) and locate code with search first; avoid one call per file or per Git check. Never use run_script for parallel reads, searches, or git history that native read(targets=[...]), search, and review_changes already do natively.',
  '- Use run_script for short workflows that compute arguments dynamically. Print a summary and use exec(argv=["just", ...]) for recipes.',
  '- Use a direct tool for a single operation. Check command exit results before dependent steps; exec and bash can return failure text without throwing.',
  `- When Local is available, pack 2+ mixed ops/turn into one local_fallback_dispatch(calls:[...]) batch (concurrency for reads, sequential:true for edit->verify), or use tool_batch for independent calls to one downstream server/tool. run_script calls Dev tools only and cannot call wait. Use dev/exec or dev/bash for short known-duration commands (<15s). ${PUEUE_ROUTING} ${TERMINAL_ROUTING} ${DETACH_FALLBACK}`,
  '- For an immediate Pueue status check, use just queue-status <id> in the WebHarness checkout or pueue status --json elsewhere.',
  '- Quiet output: send builds and test runs to a /tmp log and print only the exit status plus the tail or failing lines (normally 25 lines or fewer); never dump schemas, full diffs, or passing-test output. Truncated outputs print a saved remote log path; inspect it with read(path=...). Call review_changes once after the final related edit instead of repeating Git status or diff (pass rev="HEAD~3..HEAD" or a commit SHA to inspect history read-only).',
  '- Localized bugs: when the report names a file, line, and reproduction, read that scope and verify with a targeted test before widening the investigation. Do not skip validation.',
  '- Deployment: after changing a running service, decide whether it needs a restart or reload, then confirm with a harmless readiness check before claiming it is live.',
  '- Long sessions: around 80k-100k tokens of context, write a short non-secret handoff (state, decisions, remaining work, last commits) and continue in a fresh session when practical.',
].join('\n');

function serverInstructions(ownerContext, cliAcceleratorsLine = null) {
  const parts = [FILE_ACCESS_INSTRUCTIONS, EXECUTION_EFFICIENCY_INSTRUCTIONS];
  if (cliAcceleratorsLine) parts.push(cliAcceleratorsLine);
  if (ownerContext) parts.push(ownerContext);
  return parts.join('\n\n');
}

async function loadOwnerContext(file) {
  if (!file) return undefined;
  if (!path.isAbsolute(file)) throw new Error('MCP_OWNER_CONTEXT_FILE must be an absolute path');
  const stat = await fs.lstat(file);
  if (!stat.isFile()) throw new Error('MCP_OWNER_CONTEXT_FILE must reference a regular file');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error('MCP_OWNER_CONTEXT_FILE must be owned by the current user');
  }
  if (stat.size > OWNER_CONTEXT_MAX_BYTES) {
    throw new Error(`MCP_OWNER_CONTEXT_FILE exceeds the ${OWNER_CONTEXT_MAX_BYTES}-byte limit`);
  }
  await fs.access(file, fsConstants.R_OK);
  const text = await fs.readFile(file, 'utf8');
  return text.trim() || undefined;
}

const mode = process.env.MCP_DEV_SHELL_MODE;
if (!['allowlist', 'unrestricted'].includes(mode)) {
  console.error('MCP_DEV_SHELL_MODE must be allowlist or unrestricted');
  process.exit(2);
}

const DETECTED_CLI_ACCELERATORS_LINE = mode === 'unrestricted'
  ? formatCliAcceleratorsInstruction(detectHostCliAccelerators())
  : null;

const pathMode = process.env.MCP_DEV_PATH_MODE ?? 'workspace';
if (!['workspace', 'user'].includes(pathMode)) {
  console.error('MCP_DEV_PATH_MODE must be workspace or user');
  process.exit(2);
}

let workspaceRoot = null;
let defaultCwd = null;
try {
  if (pathMode === 'workspace') workspaceRoot = await canonicalWorkspaceRoot(process.env.MCP_DEV_WORKSPACE_ROOT);
  else defaultCwd = await canonicalDefaultCwd(process.env.MCP_DEV_DEFAULT_CWD);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

const stateDir = process.env.MCP_DEV_STATE_DIR;
if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) {
  console.error('MCP_DEV_STATE_DIR must be an absolute path');
  process.exit(2);
}

const maxOutputBytes = Number(process.env.MCP_DEV_MAX_OUTPUT_BYTES ?? String(DEFAULT_MAX_OUTPUT_BYTES));
if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0 || maxOutputBytes > 16 * 1024 * 1024) {
  console.error('MCP_DEV_MAX_OUTPUT_BYTES must be an integer from 1 to 16777216');
  process.exit(2);
}

const importMaxBytes = Number(process.env.MCP_DEV_IMPORT_MAX_BYTES ?? String(100 * 1024 * 1024));
if (!Number.isInteger(importMaxBytes) || importMaxBytes <= 0 || importMaxBytes > 1024 * 1024 * 1024) {
  console.error('MCP_DEV_IMPORT_MAX_BYTES must be an integer from 1 to 1073741824');
  process.exit(2);
}

const maxSpoolBytes = Number(process.env.MCP_DEV_MAX_SPOOL_BYTES ?? String(64 * 1024 * 1024));
if (!Number.isInteger(maxSpoolBytes) || maxSpoolBytes <= 0 || maxSpoolBytes > 256 * 1024 * 1024) {
  console.error('MCP_DEV_MAX_SPOOL_BYTES must be a positive integer up to 268435456');
  process.exit(2);
}

const spoolTtlSeconds = Number(process.env.MCP_DEV_SPOOL_TTL_SECONDS ?? String(7 * 24 * 60 * 60));
if (!Number.isInteger(spoolTtlSeconds) || spoolTtlSeconds <= 0 || spoolTtlSeconds > 365 * 24 * 60 * 60) {
  console.error('MCP_DEV_SPOOL_TTL_SECONDS must be a positive integer up to 31536000');
  process.exit(2);
}

const maxSpoolTotalBytes = Number(process.env.MCP_DEV_SPOOL_MAX_TOTAL_BYTES ?? String(512 * 1024 * 1024));
if (!Number.isInteger(maxSpoolTotalBytes) || maxSpoolTotalBytes <= 0 || maxSpoolTotalBytes > 8 * 1024 * 1024 * 1024) {
  console.error('MCP_DEV_SPOOL_MAX_TOTAL_BYTES must be a positive integer up to 8589934592');
  process.exit(2);
}
if (maxSpoolTotalBytes < maxSpoolBytes) {
  console.error('MCP_DEV_SPOOL_MAX_TOTAL_BYTES must be >= MCP_DEV_MAX_SPOOL_BYTES');
  process.exit(2);
}

// Lines returned by read when the caller gives no limit. Keeps one stray read of a big
// file from flooding the model's context; 0 restores the tool's own larger bound.
const readDefaultLinesValue = process.env.MCP_DEV_READ_DEFAULT_LINES ?? '160';
const readDefaultLinesNumber = Number(readDefaultLinesValue);
if (!/^\d+$/.test(readDefaultLinesValue) || readDefaultLinesNumber > 100000) {
  console.error('MCP_DEV_READ_DEFAULT_LINES must be an integer from 0 to 100000 (0 disables the default)');
  process.exit(2);
}
const readDefaultLines = readDefaultLinesNumber > 0 ? readDefaultLinesNumber : undefined;

try {
  const gc = await pruneBashSpools({
    stateDir,
    maxSpoolBytes,
    ttlSeconds: spoolTtlSeconds,
    maxTotalBytes: maxSpoolTotalBytes,
  });
  if (gc.deletedFiles > 0 || gc.deletedActiveFiles > 0 || gc.truncatedFiles > 0) {
    console.error(`Pi Dev command spool GC: deleted_files=${gc.deletedFiles} deleted_bytes=${gc.deletedBytes} deleted_active_files=${gc.deletedActiveFiles} deleted_active_bytes=${gc.deletedActiveBytes} truncated_files=${gc.truncatedFiles} truncated_bytes=${gc.truncatedBytes} retained_files=${gc.retainedFiles} retained_bytes=${gc.retainedBytes}`);
  }
} catch (error) {
  console.error(`Pi Dev command spool GC warning: ${error instanceof Error ? error.message : String(error)}`);
}

let waitEngine = null;
if (pathMode === 'user') {
  const terminalSocketPath = process.env.MCP_DEV_TERMINAL_SOCKET;
  if (typeof terminalSocketPath !== 'string' || !path.isAbsolute(terminalSocketPath)) {
    console.error('MCP_DEV_TERMINAL_SOCKET must be an absolute path in user mode');
    process.exit(2);
  }
  const { BrokerClient } = await import('../terminal/broker-client.mjs');
  const terminalSource = new TerminalWaitSource({ client: new BrokerClient({ socketPath: terminalSocketPath }) });
  const localSource = new LocalWaitSources({ defaultCwd });
  waitEngine = new WaitEngine({
    store: new WaitStore({ stateDir }),
    sources: {
      terminal_output: terminalSource,
      terminal_exit: terminalSource,
      process_exit: localSource,
      tcp_listen: localSource,
      file_exists: localSource,
      pueue_task: localSource,
      file_changed: localSource,
      http_ready: localSource,
      systemd_user: localSource,
      timer: localSource,
    },
  });
}

let ownerContext;
try {
  ownerContext = await loadOwnerContext(process.env.MCP_OWNER_CONTEXT_FILE);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

const idleValue = process.env.MCP_DEV_WORKER_IDLE_MS ?? '1800000';
const idleMs = Number(idleValue);
if (!/^\d+$/.test(idleValue) || !Number.isSafeInteger(idleMs) || idleMs < 0 || idleMs > 2147483647) {
  console.error('MCP_DEV_WORKER_IDLE_MS must be an integer from 0 to 2147483647');
  process.exit(2);
}
const worker = executionWorker ? null : new IdleExecutionWorker({
  serverPath: fileURLToPath(import.meta.url), idleMs,
});
const executionHandlers = new Map();
const executionToolConfigs = new Map();
const toolRegistrations = [];
const shutdownController = new AbortController();
const READ_ONLY_TOOLS = new Set(['view_image', 'view_video', 'view_contact_sheet', 'read', 'list_directory', 'search', 'review_changes', 'mutation_status', 'wait', 'push_watch']);
function registerTool(name, config, handler) {
  const mutating = !READ_ONLY_TOOLS.has(name);
  if (executionWorker) {
    executionToolConfigs.set(name, config);
    executionHandlers.set(name, (args, extra) => traceCall({
      id: extra.callId, layer: 'dev-worker', tool: name, mutating, allowStep: true, rpcBudgetMs: extra.rpcBudgetMs,
    }, () => {
      if (mutating && name !== 'write') markMutation('unknown');
      return handler(args, extra);
    }));
  } else {
    toolRegistrations.push([name, config, (args, ctx) => traceCall({
      id: ctx.mcpReq._meta?.[CALL_ID_META],
      layer: 'dev',
      tool: name,
      mutating,
      rpcBudgetMs: parseRpcBudgetMs(ctx.mcpReq._meta?.[RPC_BUDGET_META]),
    }, context => {
      if (name === 'wait' || name === 'push_watch' || name === 'mutation_status') {
        const maxHoldSeconds = context.rpcBudgetMs !== undefined
          ? Math.max(1, Math.min(45, Math.floor(context.rpcBudgetMs / 1000) - 5))
          : undefined;
        return handler(args, {
          signal: AbortSignal.any([ctx.mcpReq.signal, shutdownController.signal]),
          maxHoldSeconds,
        });
      }
      if (mutating) markMutation('unknown');
      return worker.call(name, args, ctx.mcpReq.signal, context.id, context.rpcBudgetMs);
    })]);
  }
}
function createPiDevServer() {
  const server = new McpServer(
    { name: 'pi-dev', version: '0.1.0' },
    { instructions: serverInstructions(ownerContext, DETECTED_CLI_ACCELERATORS_LINE) },
  );
  for (const [name, config, handler] of toolRegistrations) {
    server.registerTool(name, config, handler);
  }
  return server;
}
const modelPath = pathMode === 'user'
  ? z.string().min(1).describe('Path; relative paths resolve from the configured default cwd and absolute paths are accepted')
  : z.string().min(1).describe('Path relative to the configured workspace root');
const cwdPath = pathMode === 'user'
  ? z.string().min(1).describe('Optional cwd; relative paths resolve from the configured default cwd and absolute paths are accepted')
  : z.string().min(1).describe('Optional cwd relative to the configured workspace root');
const pathPolicy = { pathMode, workspaceRoot, defaultCwd };

// run_script's cwd is the base for nested calls, so it must be expressed the way the
// nested tools expect it: absolute in user mode, workspace-relative in workspace mode.
// Resolving it here also rejects a missing directory before the script starts.
async function resolveScriptBaseCwd(value) {
  if (value === undefined) return undefined;
  if (pathMode === 'workspace') {
    return path.relative(workspaceRoot, await resolveWorkspaceCwd(workspaceRoot, value)) || undefined;
  }
  return resolveUserCwd(defaultCwd, value);
}
const listPath = pathMode === 'user'
  ? z.string().min(1).describe('Directory to list; relative paths resolve from the configured default cwd and absolute paths are accepted')
  : z.string().min(1).describe('Directory to list, relative to the configured workspace root');

async function invoke(fn) {
  try {
    return await fn();
  } catch (error) {
    const text = error?.code === 'EDIT_PARTIAL' && error?.editPartial
      ? renderEditPartial(error.editPartial)
      : error?.code === 'FILE_OPS_PARTIAL' && error?.fileOpsPartial
        ? renderFileOpsPartial(error.fileOpsPartial)
        : (error instanceof Error ? error.message : String(error));
    return {
      isError: true,
      content: [{ type: 'text', text }],
      _meta: { 'webharness/error-code': diagnosticErrorCode(error?.code) }
    };
  }
}

async function invokeWait(fn) {
  try {
    return await fn();
  } catch (error) {
    const code = typeof error?.code === 'string' ? `${error.code}: ` : '';
    return {
      isError: true,
      content: [{ type: 'text', text: `${code}${error instanceof Error ? error.message : String(error)}` }],
    };
  }
}

function resolveHostIdSafe(env = process.env) {
  try {
    return resolvePushHostId(env);
  } catch {
    const profile = typeof env?.MCP_BRIDGE_PROFILE === 'string'
      ? env.MCP_BRIDGE_PROFILE.trim().toLowerCase()
      : '';
    if (profile === 'server') return 'arm';
    if (profile === 'personal') return 'wsl';
    return process.arch === 'arm64' ? 'arm' : 'wsl';
  }
}

function importDestinationLabel(hostId) {
  if (hostId === 'wsl') return 'WSL host (wsl)';
  if (hostId === 'arm') return 'ARM host (arm)';
  return `${hostId} host`;
}

const hostId = resolveHostIdSafe(process.env);

function renderWaitResult(result) {
  if (result.status === 'pending') {
    const elapsed = Number.isFinite(result.elapsedMs)
      ? ` elapsed=${Math.floor(Math.max(0, result.elapsedMs) / 1000)}s`
      : '';
    const summary = result.progress?.summary ? ` ${result.progress.summary}` : '';
    const header = `pending ${result.name} deadline=${new Date(result.deadlineAtMs).toISOString()}${elapsed}${summary} resume_required=true no_model_push=true poll_again_with=name-only wait`;
    if (result.progress?.tail) {
      const label = result.progress.tailLabel ?? 'progress';
      return `${header}\n--- ${label} ---\n${result.progress.tail}`;
    }
    return header;
  }
  if (result.status === 'matched') {
    const cleanup = result.requireSuccess === false ? ' require_success=false' : '';
    return `matched ${result.name}${cleanup}${result.evidence === undefined ? '' : ` ${String(result.evidence)}`}`;
  }
  const note = result.pueueOutcomeUnverified
    ? ' observation ended; original job outcome unverified. Inspect the original task reference; do not resubmit.'
    : '';
  if (result.status === 'timeout') return `timeout ${result.name}${note}`;
  if (result.status === 'cancelled') return `cancelled ${result.name}${note}`;
  return `${result.code ?? 'WAIT_FAILED'}: ${result.name}${result.evidence === undefined ? '' : ` ${String(result.evidence)}`}${note}`;
}

const readTail = z.number({ error: 'INVALID_ARGUMENT: read tail must be a positive integer' })
  .int({ error: 'INVALID_ARGUMENT: read tail must be a positive integer' })
  .min(1, { error: 'INVALID_ARGUMENT: read tail must be a positive integer' })
  .optional();

const readRev = z.string().min(1).max(256).optional()
  .describe('Optional single Git commit or ref to read read-only instead of the working tree (e.g. "12c2eb6" or "HEAD~1")');
const readSymbol = z.string().min(1).max(128).optional()
  .describe('Optional identifier to locate and read its definition with 1-based line numbers (accepts a file, directory, or repo path; works with or without rev)');

registerTool('read', {
  description: 'Read UTF-8 text in pages of at most 16 KiB. offset is a 1-based line and limit is a line count. tail reads the last N lines and cannot be combined with offset, limit, symbol, or outline mode. Optional rev reads read-only at a pinned Git commit/ref; optional symbol locates and reads a named definition with 1-based line numbers (path may be a file, directory, or repo). Truncated results give offset guidance. For exact recovery, byte_range returns bounded base64 pages with a content revision and next offset for a file up to 4 MiB. mode "outline" returns compact structural landmarks (L<line>: <symbol>) instead of full lines; targets reads up to 20 files in one call and reports runtime errors per file. A directory path without symbol is refused with EISDIR; use list_directory instead.' + (readDefaultLines ? ` In lines mode without limit or tail, at most ${readDefaultLines} lines.` : ''),
  inputSchema: z.object({
    path: modelPath.optional(),
    offset: z.number().int().positive().optional(),
    limit: z.number().int().positive().optional(),
    tail: readTail,
    rev: readRev,
    symbol: readSymbol,
    byte_range: z.object({
      offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      revision: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
    }).optional().describe('Exact base64 byte page: start at offset 0, repeat the returned next_offset and revision. Single working-tree path up to 4 MiB; no line, tail, Git or batch options.'),
    mode: z.enum(['lines', 'outline']).optional().describe('lines (default) returns file text; outline returns structural landmarks only'),
    targets: z.array(z.object({
      path: modelPath,
      offset: z.number().int().positive().optional(),
      limit: z.number().int().positive().optional(),
      tail: readTail,
      rev: readRev,
      symbol: readSymbol,
      mode: z.enum(['lines', 'outline']).optional(),
    })).min(1).max(20).optional().describe('Read several files in one call; give either path or targets, not both')
  }),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }
}, async (args, extra) => invoke(async () => {
  const result = await runRead({
    ...pathPolicy,
    path: args.path,
    offset: args.offset,
    tail: args.tail,
    limit: args.limit,
    rev: args.rev,
    symbol: args.symbol,
    defaultLines: readDefaultLines,
    mode: args.mode,
    targets: args.targets,
    byteRange: args.byte_range
  }, extra.signal);
  if (result.content.some(block => block.type !== 'text')) {
    throw new Error('dev.read supports text files only');
  }
  return { content: result.content };
}));

registerTool('list_directory', {
  description: `List one directory (or bounded tree when depth=2..${MAX_LIST_DEPTH}) as entries: kind (dir, file, link, other) and name, plus bytes for regular files. Sorted by name. Symlinks are listed and never followed; depth>1 skips .git, node_modules, third_party, and skill-library/packs unless include_vendor=true. Use this to map a folder or resolve names before reading, instead of exec or bash. Omit path to list the authority root. limit defaults to ${DEFAULT_LIST_LIMIT} entries, maximum ${MAX_LIST_LIMIT}.`,
  inputSchema: z.object({
    path: listPath.optional(),
    limit: z.number().int().positive().max(MAX_LIST_LIMIT).optional().describe(`Maximum entries to return; default ${DEFAULT_LIST_LIMIT}`),
    depth: z.number().int().min(1).max(MAX_LIST_DEPTH).optional().describe(`Directory tree depth from 1 to ${MAX_LIST_DEPTH}; default 1`),
    include_vendor: z.boolean().optional().describe('Expand .git/vendor subdirectories when depth > 1')
  }),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }
}, async (args, extra) => invoke(async () => {
  const result = await runListDirectory({
    ...pathPolicy,
    path: args.path,
    limit: args.limit,
    depth: args.depth,
    include_vendor: args.include_vendor,
  }, extra.signal);
  return { content: [{ type: 'text', text: renderListDirectoryText(result) }] };
}));

registerTool('search', {
  description: `Search text across files with ripgrep and return compact path:line:match results without shell quoting. Excludes vendored trees (skill-library/packs, third_party, node_modules, .git) unless include_vendor=true. Defaults to smart-case, ${DEFAULT_SEARCH_MAX_RESULTS} total matches (max ${MAX_SEARCH_MAX_RESULTS}), and ${DEFAULT_SEARCH_MAX_PER_FILE} matches per file (max ${MAX_SEARCH_MAX_PER_FILE}).`,
  inputSchema: z.object({
    pattern: z.string().min(1).max(4096).describe('Regex pattern (or exact string when literal=true)'),
    path: listPath.optional().describe('Optional directory or file to search; omit to search the authority root'),
    globs: z.array(z.string().min(1).max(256)).max(32).optional().describe('Optional ripgrep file globs, e.g. ["*.mjs", "!test/**"]'),
    literal: z.boolean().optional().describe('Match pattern literally (-F) instead of as a regex'),
    case_sensitive: z.boolean().optional().describe('Force case-sensitive (true) or case-insensitive (false); omit for smart-case'),
    max_results: z.number().int().positive().max(MAX_SEARCH_MAX_RESULTS).optional().describe(`Maximum matches to return; default ${DEFAULT_SEARCH_MAX_RESULTS}`),
    max_per_file: z.number().int().positive().max(MAX_SEARCH_MAX_PER_FILE).optional().describe(`Maximum matches per file; default ${DEFAULT_SEARCH_MAX_PER_FILE}`),
    include_vendor: z.boolean().optional().describe('Include vendored directories (skill-library/packs, third_party, node_modules)'),
  }),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }
}, async (args, extra) => invoke(async () => {
  const result = await runSearch({
    ...pathPolicy,
    ...args,
  }, extra.signal);
  return { content: [{ type: 'text', text: renderSearchText(result) }] };
}));

const operationKey = z.string().regex(OPERATION_KEY_PATTERN)
  .describe('Private operation key: retain a 13-digit Unix millisecond timestamp, then a dot and 32 random bytes as lowercase hex before submission. Use the same key for status; do not resubmit an uncertain mutation with a fresh key.');
function renderMutationReceipt(receipt) {
  const id = receipt.receipt_id ? ` receipt_id=${receipt.receipt_id}` : '';
  const details = receipt.details ? ` ${JSON.stringify(receipt.details)}` : '';
  return `mutation_state=${receipt.state}${id}${details}`;
}
function replyWithExistingReceipt(receipt) {
  return {
    ...(receipt.state === 'completed' ? {} : { isError: true }),
    content: [{ type: 'text', text: `${renderMutationReceipt(receipt)} (original receipt; no new mutation)` }],
    structuredContent: { receipt },
  };
}

registerTool('mutation_status', {
  description: 'Read the private receipt for the original edit/write key without repeating the mutation. not_started confirms no write began; the key remains bound to the original operation. A missing receipt does not prove nothing ran.',
  inputSchema: z.object({ operation_key: operationKey }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async args => invoke(async () => {
  const receipt = readMutationReceipt(stateDir, pathPolicy, args.operation_key);
  return { content: [{ type: 'text', text: renderMutationReceipt(receipt) }], structuredContent: { receipt } };
}));

registerTool('edit', {
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  description: 'Apply disjoint oldText replacements in existing files (unique match by default; pass replace_all=true to replace all occurrences, or start_line/end_line for 1-based inclusive line scoping). Exact oldText always wins; fallback tolerates line endings, trailing whitespace and common Unicode punctuation/spaces. Merge edits sharing a line. Multi-file batches may partially apply; failures report affected paths. Returns +/- counts by default; diff=true returns diffs; diff="compact" adds a bounded changed-lines-only preview for one small change.',
  inputSchema: z.object({
    targets: z.array(z.object({
      path: modelPath,
      edits: z.array(z.object({
        oldText: z.string().min(1),
        newText: z.string(),
        replace_all: z.boolean().optional().describe('Replace all non-overlapping occurrences of oldText within scope instead of requiring a unique match'),
        start_line: z.number().int().positive().optional().describe('Optional 1-based inclusive start line scoping where oldText is matched'),
        end_line: z.number().int().positive().optional().describe('Optional 1-based inclusive end line scoping where oldText is matched'),
      })).min(1)
    })).min(1),
    diff: z.union([z.boolean(), z.literal('compact')]).optional().describe('true: full diffs; compact: add bounded changed lines for one file; false or omitted: counts only'),
    operation_key: operationKey.optional(),
  })
}, async (args, extra) => invoke(async () => {
  const outcome = await runWithMutationReceipt({
    stateDir, pathPolicy, key: args.operation_key, kind: 'edit', intent: args.targets, signal: extra.signal,
  }, confirmNoEffect => runEdit({ ...pathPolicy, targets: args.targets }, extra.signal, { confirmNoEffect }),
  result => ({ targets_applied: result.targets.length }));
  if (outcome.reused) return replyWithExistingReceipt(outcome.receipt);
  const { result, receipt } = outcome;
  const text = args.diff === true
    ? result.targets.map(target => renderEditText(target.path, target.diff)).join('\n\n')
    : (args.diff === 'compact'
      ? renderCompactEditText(result.targets)
      : result.targets.map(target => renderEditSummary(target.path, target.diff)).join('\n'));
  return {
    content: [{ type: 'text', text: receipt ? `${text}\n${renderMutationReceipt(receipt)}` : text }],
    ...(receipt ? { structuredContent: { receipt } } : {}),
  };
}));

registerTool('write', {
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  description: 'Create-only write; parent must exist unless mkdir_parents=true. overwrite=true atomically replaces an existing regular file. Symlinks and directories are refused. encoding=base64 writes binary content; for many files, write one base64 tar archive and extract it with exec. Content passes through model context, so keep it to small files.'
    + (pathMode === 'user' ? ' If the file already exists where you run code (your own sandbox), omit content and give expected_bytes and expected_sha256: the reply is a one-time curl upload command for a new file.' : ''),
  inputSchema: z.object({
    path: modelPath,
    content: pathMode === 'user' ? z.string().optional().describe('File content. Omit only to get an upload command') : z.string(),
    overwrite: z.boolean().optional().describe('Atomically replace an existing regular file'),
    encoding: z.enum(['utf8', 'base64']).optional().describe('Content encoding: utf8 (default) or base64 for binary'),
    mode: z.string().regex(/^0?[0-7]{3}$/).optional().describe('Octal permissions such as "755"; default keeps the replaced file mode or uses the umask'),
    mkdir_parents: z.boolean().optional().describe('Create missing parent directories'),
    expected_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('Expected decoded content size in bytes; checked before saving'),
    expected_sha256: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/i).optional().describe('Expected decoded content SHA-256; optional sha256: prefix'),
    operation_key: operationKey.optional(),
  })
}, async (args, extra) => invoke(async () => {
  const { operation_key: key, ...intent } = args;
  if (args.content === undefined) {
    const extras = ['overwrite', 'encoding', 'mode', 'mkdir_parents', 'operation_key'].filter(name => args[name] !== undefined);
    if (extras.length) throw new Error(`UPLOAD_ARGUMENTS: an upload link creates a new file and does not take ${extras.join(', ')}`);
    const link = await createUploadLink({
      stateDir, defaultCwd, path: args.path, bytes: args.expected_bytes, sha256: args.expected_sha256, maxBytes: importMaxBytes,
    });
    return {
      content: [{ type: 'text', text: `Nothing is saved yet. Run this once where the file is, before ${link.expires_at}:\ncurl -sS --fail-with-body -T LOCAL_FILE '${link.url}'\nIt replies with bytes and sha256 when saved. If your sandbox blocks the host, the user must allow it; do not look for another route.` }],
      structuredContent: link,
    };
  }
  const outcome = await runWithMutationReceipt({
    stateDir, pathPolicy, key, kind: 'write', intent, signal: extra.signal,
  }, confirmNoEffect => runWrite({ ...pathPolicy, ...intent }, extra.signal, { confirmNoEffect }),
  result => ({ bytes_written: result.bytes_written, sha256: result.sha256, outcome: result.outcome }));
  if (outcome.reused) return replyWithExistingReceipt(outcome.receipt);
  const { result, receipt } = outcome;
  const text = renderWriteText(args.path, result);
  return {
    content: [{ type: 'text', text: receipt ? `${text}\n${renderMutationReceipt(receipt)}` : text }],
    structuredContent: { ...result, ...(receipt ? { receipt } : {}) },
  };
}));

if (pathMode === 'user') {
  const sampling = {
    frames: z.array(z.number().int().min(0).max(1000000)).min(1).max(12).optional()
      .describe('Exact zero-based decoded frame numbers in output order. Use alone instead of time sampling.'),
    start: z.number().min(0).optional().describe('Sample window start in seconds.'),
    end: z.number().positive().optional().describe('Exclusive sample window end in seconds.'),
    sampling: z.enum(['uniform', 'highlights']).optional().describe('Uniform by default. Highlights selects peak scene change or motion per bin at 8 fps, up to 120 seconds.'),
    timestamps: z.array(z.number().min(0).max(864000)).min(1).max(12).optional()
      .describe('Requested seconds in output order, instead of count.'),
    count: z.number().int().min(1).max(12).optional().describe('Samples across the selected window (default 4).'),
  };
  for (const [name, description, options] of [
    ['view_image', 'View a local image as PNG, or JPEG if PNG exceeds 1 MiB (default 1280 px).', {}],
    ['view_video', 'View timestamped JPEG frames from a local video (default 640 px each). No audio.', sampling],
    ['view_contact_sheet', 'View a local video as one JPEG grid in row order (default 320 px per frame).', {
      ...sampling, labels: z.boolean().optional().describe('Overlay seconds or frame indices (default true).'), columns: z.number().int().min(1).max(6).optional(),
    }],
  ]) {
    registerTool(name, {
      description: description + ' Requires FFmpeg and an image-capable client. Use single calls. Reduce width or sample count for large results.',
      inputSchema: z.strictObject({
        path: modelPath,
        crop: z.strictObject({
          x: z.number().int().min(0), y: z.number().int().min(0),
          width: z.number().int().positive(), height: z.number().int().positive(),
        }).optional().describe('Source pixel rectangle before scaling.'),
        zoom: z.number().min(1).max(4).optional().describe('Magnification before long-edge limit, default 1.'),
        width: z.number().int().min(64).max(name === 'view_contact_sheet' ? 640 : 2048).optional()
          .describe('Maximum long edge in pixels. May reduce automatically to fit.'),
        ...options,
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, (args, extra) => invoke(() => viewMedia(name, args, defaultCwd, extra.signal)));
  }

  registerTool('import_file', {
    description: `ChatGPT only; other clients use write. Import one ChatGPT-native attached or generated file into the ${importDestinationLabel(hostId)} filesystem. This is create-only: the destination parent must already exist and an existing destination is never overwritten. Use this for binary or external file ingress instead of base64, shell downloads, or invented host paths. The source must be a native ChatGPT file value from a trusted OpenAI file host. Relative destinations resolve from the configured default cwd; absolute paths are accepted.`,
    inputSchema: z.object({
      file: z.object({
        download_url: z.string(),
        file_id: z.string().min(1),
        mime_type: z.string().nullable().optional(),
        file_name: z.string().nullable().optional(),
        name: z.string().nullable().optional(),
        size: z.number().int().nonnegative().nullable().optional(),
      }).describe('Native file value supplied by ChatGPT'),
      path: modelPath.describe('Create-only destination path; parent directory must already exist'),
    }),
    _meta: { 'openai/fileParams': ['file'] },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  }, async (args, extra) => invoke(async () => {
    const result = await runImportFile({ defaultCwd, ...args, maxBytes: importMaxBytes, host: hostId }, extra.signal);
    return {
      content: [{ type: 'text', text: renderImportFileText(result) }],
      structuredContent: result,
    };
  }));

  registerTool('review_changes', {
    description: 'Return one bounded aggregate review of Git changes: status, tracked line counts, and a unified patch within the shared patch budget. Omit rev to inspect the current working tree (including untracked files) once after the final related edit; pass rev (e.g. "HEAD~3..HEAD" or a commit SHA) to inspect commit history read-only. cwd selects the repository; optional paths narrow review to literal files or directories. If a compact edit preview was omitted, use paths to scope the review to the affected files. This tool is read-only and creates no Git refs, commits, or temporary index state.',
    inputSchema: z.object({
      cwd: cwdPath.optional(),
      paths: z.array(z.string().min(1)).min(1).max(256).optional().describe('Optional literal paths relative to cwd, or absolute paths inside the selected repository'),
      rev: z.string().min(1).max(256).optional().describe('Optional Git commit or range to inspect read-only instead of the working tree (e.g. "HEAD~3..HEAD" or a commit SHA)'),
      max_patch_bytes: z.number().int().min(1024).max(262144).optional().describe('Optional inline patch byte cap (default 49152, max 262144)'),
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, async (args, extra) => invoke(async () => {
    const result = await runReviewChanges({ defaultCwd, ...args }, extra.signal);
    return {
      content: [{ type: 'text', text: renderReviewChangesText(result) }],
    };
  }));

  registerTool('wait', {
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: 'Arm a durable named wait for a condition or timer with name+condition, resume with name only, or cancel. Resume pending waits on a later active model turn. Use pueue_task with task_id or a unique label retained before submission for the result and bounded log tail. An observation timeout does not prove a job outcome; inspect its original task reference, never resubmit. Use terminal_exit or terminal_output for Terminal sessions. To observe a known session, include condition.expected_generation from terminal_open or terminal_list when first arming; a same-name replacement is not followed. Pending pueue_task and companion-log waits return elapsed time and new bounded log lines since the previous wait. timeout_seconds sets the durable deadline (default 300s, max 24h). hold_seconds bounds this invocation (default 10s, max 45s). Terminal-output waits observe only new output without consuming the read cursor.',
    inputSchema: waitInputSchema,
  }, async (args, extra) => invokeWait(async () => {
    const result = await waitEngine.run(args, extra.signal, { maxHoldSeconds: extra.maxHoldSeconds });
    const { pueueResult, exitStatus } = result.details ?? {};
    return {
      ...(result.status === 'failed' ? { isError: true } : {}),
      content: [{ type: 'text', text: renderWaitResult(result) }],
      _meta: { [WAIT_OUTCOME_META]: {
        status: result.status,
        ...(pueueResult === undefined ? {} : { pueueResult }),
        ...(exitStatus === undefined ? {} : { exitStatus }),
        ...(result.requireSuccess === false ? { requireSuccess: false } : {}),
        ...(result.pueueOutcomeUnverified ? { jobOutcome: 'unverified' } : {}),
      } },
    };
  }));

  registerTool('push_watch', {
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Snapshot already-queued local Pueue task IDs and/or Claive worker IDs/aliases on this host and return a short [[AUTO_WAIT_PUSH: <host>/<id>]] marker for push-based Autopilot resume. Use when the current prompt tag advertises push for this host; otherwise use dev/wait. Read-only: never queues jobs and wakes immediately on batch completion or Claive needs_parent.',
    inputSchema: z.object({
      pueue: z.array(z.number().int().min(0)).min(1).max(32).optional().describe('Already-queued Pueue task IDs on this host'),
      claive: z.array(z.string().min(1).max(64)).min(1).max(32).optional().describe('Already-started Claive worker IDs, prefixes, or @aliases on this host'),
      ttl_seconds: z.number().int().min(60).max(86400).optional().describe('Watch lifetime in seconds (default 3600, max 86400)'),
    }),
  }, async (args, extra) => invokeWait(async () => {
    const snapshot = await createPushWatchSnapshot({
      pueue: args.pueue,
      claive: args.claive,
      ttlSeconds: args.ttl_seconds,
      hostId: resolvePushHostId(process.env),
      signal: extra.signal,
    });
    return {
      content: [{ type: 'text', text: renderPushWatchText(snapshot) }],
      structuredContent: snapshot,
    };
  }));

  registerTool('file_ops', {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    description: 'Move or delete existing regular files without following final-component symlinks. Batches are preflighted together but are not transactional; a later failure may leave earlier operations applied and is reported as partial or uncertain. Moves use same-filesystem hard-link plus guarded source unlink, never overwrite an existing destination, and do not fall back to copying across filesystems.',
    inputSchema: z.object({
      operations: z.array(z.discriminatedUnion('kind', [
        z.object({
          kind: z.literal('move'),
          path: modelPath,
          to: modelPath.describe('Destination path; parent directory must already exist'),
        }),
        z.object({
          kind: z.literal('delete'),
          path: modelPath,
        }),
      ])).min(1),
      cwd: cwdPath.optional(),
    }),
  }, async (args, extra) => invoke(async () => {
    const result = await runFileOps({ ...pathPolicy, ...args }, extra.signal);
    return { content: [{ type: 'text', text: renderFileOpsText(result) }] };
  }));
}

if (mode === 'unrestricted') {
  const commandTimeoutRange = 'timeout_seconds must be greater than 0 and at most 300 (fractions allowed). It does not extend the connector window. Queue long finite work with Pueue; use terminal_open, dev/wait and terminal_read for persistent or interactive work.';
  const commandTimeoutSeconds = z.number()
    .positive({ message: commandTimeoutRange })
    .max(300, { message: commandTimeoutRange })
    .optional()
    .describe('Hard execution deadline in seconds. Default 30s without a connector budget; max 300s, fractions allowed. A connector budget can change the default and promote a running command to a job. Follow its wait hint rather than rerunning it. This deadline does not extend the connector window. Not allowed with detach.');
  registerTool('exec', {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description: 'Run structured argv with no shell parsing. Arguments are passed literally; optional stdin pipes UTF-8 text (up to 1 MiB) without shell quoting. Use for short known-duration commands (<15s). Queue long noninteractive work with Pueue when it has a completion point. Start persistent dev servers with terminal/terminal_open. For detached jobs, wait on the exit file with companion_log_path. Output is bounded and truncated output has a retained-file path.',
  inputSchema: z.object({
      argv: z.array(z.string()).min(1).max(256).describe('Executable name/path followed by literal arguments. Do not add shell quoting around individual elements.'),
      cwd: cwdPath.optional(),
      stdin: z.string().max(1_048_576).optional().describe('Optional UTF-8 text piped to stdin (at most 1 MiB); not allowed with detach.'),
      timeout_seconds: commandTimeoutSeconds,
      detach: z.boolean().optional().describe(`${DETACH_FALLBACK} Starts in the background with stdin closed and returns job_id, pid, log_path and exit_path.`)
    })
  }, async (args, extra) => invoke(async () => {
    if (args.detach) {
      const result = await runExec({ ...pathPolicy, ...args, spoolTtlSeconds, stateDir }, extra.signal);
      return { content: [{ type: 'text', text: renderDetachedText(result) }], structuredContent: result };
    }
    const result = await runExec({
      ...pathPolicy,
      ...args,
      rpcBudgetMs: extra.rpcBudgetMs,
      maxOutputBytes,
      maxSpoolBytes,
      spoolTtlSeconds,
      maxSpoolTotalBytes,
      stateDir
    }, extra.signal);
    const commandOutcome = result.promoted
      ? 'promoted'
      : (result.timed_out || result.cancelled || result.exit_code !== 0 ? 'failed' : 'succeeded');
    return {
      content: [{ type: 'text', text: renderBashText(result) }],
      _meta: { 'webharness/command-outcome': commandOutcome },
    };
  }));

  registerTool('bash', {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description: 'Run a noninteractive Bash program for short known-duration commands (<15s) that need pipes, redirects or other shell syntax. A pipeline reports only its last command, so start with set -eo pipefail when an earlier step must stop the rest. Use dev/exec for literal argv. Queue long noninteractive work with Pueue when it has a completion point. Start persistent dev servers with terminal/terminal_open. For detached jobs, wait on the exit file with companion_log_path. Output is bounded.',
  inputSchema: z.object({
      command: z.string().min(1),
      cwd: cwdPath.optional(),
      timeout_seconds: commandTimeoutSeconds,
      detach: z.boolean().optional().describe(`${DETACH_FALLBACK} Starts in the background with stdin closed and returns job_id, pid, log_path and exit_path.`)
    })
  }, async (args, extra) => invoke(async () => {
    if (args.detach) {
      const result = await runBash({ ...pathPolicy, ...args, spoolTtlSeconds, stateDir }, extra.signal);
      return { content: [{ type: 'text', text: renderDetachedText(result) }], structuredContent: result };
    }
    const result = await runBash({
      ...pathPolicy,
      ...args,
      rpcBudgetMs: extra.rpcBudgetMs,
      maxOutputBytes,
      maxSpoolBytes,
      spoolTtlSeconds,
      maxSpoolTotalBytes,
      stateDir
    }, extra.signal);
    const commandOutcome = result.promoted
      ? 'promoted'
      : (result.timed_out || result.cancelled || result.exit_code !== 0 ? 'failed' : 'succeeded');
    return {
      content: [{ type: 'text', text: renderBashText(result) }],
      _meta: { 'webharness/command-outcome': commandOutcome },
    };
  }));
}

const scriptToolNames = toolRegistrations
  .map(([name]) => name)
  .filter(name => !SCRIPT_EXCLUDED_TOOLS.has(name));

registerTool('run_script', {
  description: `Run one JavaScript program that calls Dev tools directly, so loops, filters and conditional edit/test cycles stay inside one call instead of one model round trip per step. The script runs as an async function body: top-level await and return work. Call tools.<name>({...}) with exactly the arguments of the same-named Dev tool (${scriptToolNames.join(', ')}). text(value) adds output; the returned value is reported too. Nested calls apply directly and are not rolled back if a later step fails. The script has no filesystem, network, timers, imports or process access; its only capability is the listed tools. store() and load() do not persist across calls. timeout_ms does not extend the connector window. cwd is the base directory for nested calls that omit cwd or path, so relative paths inside the script resolve from it. Return types: write, review_changes, and exec({ detach: true }) resolve to structured objects; other tools resolve to strings. exec and bash resolve on non-zero exits with "[exit N ...]" rather than throwing, so check for "[exit 0" when verifying commands.`,
  inputSchema: z.object({
    script: z.string().min(1).max(65536).describe('Raw JavaScript as a JSON string, no code fence. Runs as an async function body.'),
    cwd: cwdPath.optional().describe('Base directory for nested calls that omit cwd or path; relative paths inside the script resolve from it'),
    timeout_ms: z.number().int().min(1000).max(MAX_SCRIPT_TIMEOUT_MS).optional().describe(`Overall deadline including nested calls; default ${DEFAULT_SCRIPT_TIMEOUT_MS / 1000}s, max ${MAX_SCRIPT_TIMEOUT_MS / 1000}s`),
    max_calls: z.number().int().min(1).max(MAX_SCRIPT_MAX_CALLS).optional().describe(`Maximum nested tool calls; default ${DEFAULT_SCRIPT_MAX_CALLS}`),
  }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: mode === 'unrestricted',
  },
}, async (args, extra) => invoke(async () => {
  const result = await runScript({
    ...args,
    cwd: await resolveScriptBaseCwd(args.cwd),
    maxOutputBytes,
    handlers: executionHandlers,
    configs: executionToolConfigs,
    signal: extra.signal,
    callId: extra.callId,
    stateDir,
    spoolTtlSeconds,
    maxSpoolBytes,
    maxSpoolTotalBytes,
  });
  return {
    isError: result.status === 'failed',
    content: [{ type: 'text', text: result.text }],
    ...(result.status === 'failed'
      ? { _meta: { 'webharness/error-code': scriptErrorCode(result.error_kind) } }
      : {}),
  };
}));

if (executionWorker) {
  serveExecutionWorker(executionHandlers);
} else {
  const transport = new StdioServerTransport();
  const handle = serveStdio(createPiDevServer, {
    transport,
    onerror: createStdioErrorReporter('pi-dev'),
  });
  if (process.env.MCP_DEV_PREWARM_WORKER === '1') {
    void worker.start().catch(error => {
      console.error(`Pi Dev worker pre-warm failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  let closing = null;
  const shutdown = () => {
    if (closing) return closing;
    closing = (async () => {
      shutdownController.abort();
      await worker.close();
      await handle.close();
    })();
    return closing;
  };
  let exitStarted = false;
  const shutdownAndExit = () => {
    if (exitStarted) return;
    exitStarted = true;
    void shutdown().finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdownAndExit);
  process.once('SIGINT', shutdownAndExit);
  const wireClose = transport.onclose;
  transport.onclose = () => {
    wireClose?.();
    void shutdown();
  };
  // SDK owns transport.onclose; EOF must independently close the execution child.
  process.stdin.once('end', () => void shutdown());
}
