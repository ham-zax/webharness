import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { CALL_ID_META, RPC_BUDGET_META, markMutation, parseRpcBudgetMs, traceCall } from '../pi-dev/call-diagnostics.mjs';
import { hasActiveRuntimeLeases } from '../../lib/runtime-leases.mjs';
import { createStdioErrorReporter } from '../../lib/stdio-diagnostics.mjs';
import { LocalDiagnosticLogger } from './logger.mjs';
import {
  DEFAULT_INNER_IDLE_MS,
  DetachedStdioClientTransport,
  DirectLocalServerPool,
  DirectServerClient,
  LazyIdleSupervisor,
  brokerError,
  parseInnerIdleMs,
  requiredString,
} from './stdio-pool.mjs';
import {
  BROKER_TOOL_NAMES,
  DEFAULT_BATCH_CONCURRENCY,
  DEFAULT_LIST_LIMIT,
  INNER_TOOL_SEPARATOR,
  LocalToolBroker,
  MAX_BATCH_CALLS,
  MAX_BATCH_CONCURRENCY,
  MAX_BATCH_ID_LENGTH,
  MAX_LIST_LIMIT,
  batchResult,
  errorResult,
  isReadOnlyBrokerCall,
  jsonResult,
  logUnknownBrokerTool,
  unknownBrokerToolMessage,
} from './broker.mjs';

export {
  BROKER_TOOL_NAMES,
  DEFAULT_BATCH_CONCURRENCY,
  DEFAULT_INNER_IDLE_MS,
  DEFAULT_LIST_LIMIT,
  DetachedStdioClientTransport,
  DirectLocalServerPool,
  DirectServerClient,
  INNER_TOOL_SEPARATOR,
  LazyIdleSupervisor,
  LocalDiagnosticLogger,
  LocalToolBroker,
  MAX_BATCH_CALLS,
  MAX_BATCH_CONCURRENCY,
  MAX_LIST_LIMIT,
  parseInnerIdleMs,
};

export function createLocalBrokerServer({ broker } = {}) {
  if (!broker || typeof broker.list !== 'function' || typeof broker.schema !== 'function' || typeof broker.call !== 'function') {
    throw new TypeError('broker with list(), schema(), and call() is required');
  }

  const mcp = new McpServer(
    { name: 'local-tools', version: '0.1.0' },
    { instructions: 'Use fallback_dispatch for ordered Dev and Local calls or parallel reads. Discover configured routes through tool_list and inspect schemas as needed. Dev may be fallback-only. Use dev/exec or dev/bash for known commands under 15s. Queue finite jobs of long or uncertain duration with Pueue using literal argv, then wait on the returned ID with dev/wait pueue_task. Use terminal/terminal_open with dev/wait for interactive work and persistent dev servers (http_ready). For optional skill-library guidance, honor the configured workflow and invocation rules. Use find_skills then read_skill. Discovery is offline by default. Jev requires operator enablement and sends supplied context and approved evidence to TypeSafe.' }
  );
  mcp.server.registerCapabilities({ tools: {} });
  mcp.server.setRequestHandler('tools/list', async () => ({ tools: [
    {
      name: 'tool_list',
      description: 'List public servers without waking them, or specify a server to inspect its tools. A known fallback-only server such as dev can be inspected explicitly.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', minLength: 1, description: 'Logical downstream server name, such as terminal, browser-fast, or the known fallback-only dev server. Omit to discover public logical servers rather than individual tools.' },
          query: { type: 'string', minLength: 1, description: 'Case-insensitive filter. Without server it matches logical server names only; with server it matches that server\'s tool name, title, and description.' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT, default: DEFAULT_LIST_LIMIT },
          cursor: { type: 'string', minLength: 1, description: 'Opaque continuation cursor returned by a prior tool_list call with the same server/query filters.' }
        },
        additionalProperties: false
      }
    },
    {
      name: 'tool_schema',
      description: 'Load the current full schema and metadata for one known downstream tool. Exact inspection may target a known fallback-only recovery server such as dev even though that server is omitted from unscoped discovery and rejected by ordinary tool_call/tool_batch.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', minLength: 1 },
          tool: { type: 'string', minLength: 1 }
        },
        required: ['server', 'tool'],
        additionalProperties: false
      }
    },
    {
      name: 'tool_call',
      description: 'Invoke one configured local downstream tool by logical server and tool name.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', minLength: 1 },
          tool: { type: 'string', minLength: 1 },
          arguments: { type: 'object', additionalProperties: true }
        },
        required: ['server', 'tool'],
        additionalProperties: false
      }
    },
    {
      name: 'fallback_dispatch',
      description: 'Route configured Dev and Local tools. Pack 2+ ops/turn into one calls[] batch. Use sequential:true with stop_on_error for dependent steps.'
        + ((await broker.configuredServers?.())?.has('host') ? ' Windows power tools: host/pc_sleep and host/pc_keep_awake.' : ''),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', minLength: 1 },
          tool: { type: 'string', minLength: 1 },
          arguments: { type: 'object', additionalProperties: true },
          calls: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_BATCH_CALLS,
            description: 'Optional batch mode: invoke one route or heterogeneous per-entry {server,tool,arguments} calls with bounded concurrency or sequential:true.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', minLength: 1, maxLength: MAX_BATCH_ID_LENGTH },
                server: { type: 'string', minLength: 1 },
                tool: { type: 'string', minLength: 1 },
                arguments: { type: 'object', additionalProperties: true }
              },
              additionalProperties: false
            }
          },
          concurrency: { type: 'integer', minimum: 1, maximum: MAX_BATCH_CONCURRENCY, description: 'Batch concurrency (1-16, default 4; batch mode only).' },
          sequential: { type: 'boolean', description: 'Run calls[] strictly in order instead of concurrently (default false; batch mode only).' },
          stop_on_error: { type: 'boolean', description: 'When sequential:true, skip remaining calls after a rejected/isError/non-zero Dev command result (default true; requires sequential:true).' }
        },
        additionalProperties: false
      }
    },
    {
      name: 'tool_batch',
      description: 'Call the same downstream tool several times with bounded concurrency. Set server/tool once and pass structured arguments per call. Prefer this over shell or CLI loops for independent repeated MCP calls. All call envelopes are validated before dispatch. Results preserve input order; downstream isError results are fulfilled entries, while broker or transport failures are rejected entries.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', minLength: 1 },
          tool: { type: 'string', minLength: 1 },
          calls: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_BATCH_CALLS,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', minLength: 1, maxLength: MAX_BATCH_ID_LENGTH, description: 'Optional caller label echoed in the corresponding result.' },
                arguments: { type: 'object', additionalProperties: true }
              },
              additionalProperties: false
            }
          },
          concurrency: { type: 'integer', minimum: 1, maximum: MAX_BATCH_CONCURRENCY, default: DEFAULT_BATCH_CONCURRENCY }
        },
        required: ['server', 'tool', 'calls'],
        additionalProperties: false
      }
    }
  ] }));
  mcp.server.setRequestHandler('tools/call', async (request, ctx) => {
    const reqArgs = request.params.arguments ?? {};
    const mutating = !isReadOnlyBrokerCall(request.params.name, reqArgs, broker);
    const rpcBudgetMs = parseRpcBudgetMs(ctx.mcpReq._meta?.[RPC_BUDGET_META] ?? request.params._meta?.[RPC_BUDGET_META]);
    return traceCall({
      id: ctx.mcpReq._meta?.[CALL_ID_META] ?? request.params._meta?.[CALL_ID_META],
      layer: 'local', tool: BROKER_TOOL_NAMES.includes(request.params.name) ? request.params.name : 'unknown',
      mutating,
      rpcBudgetMs,
      log: broker.logger ? record => broker.logger.log('info', record) : undefined,
    }, async () => {
      const signal = ctx.mcpReq.signal;
      if (mutating && !(broker instanceof LocalToolBroker)) markMutation('unknown');
      try {
        if (request.params.name === 'tool_list') return jsonResult(await broker.list(reqArgs));
        if (request.params.name === 'tool_schema') return jsonResult(await broker.schema(reqArgs));
        if (request.params.name === 'tool_call') return await broker.call(reqArgs, signal);
        if (request.params.name === 'fallback_dispatch') {
          if (typeof broker.fallbackDispatch === 'function') return await broker.fallbackDispatch(reqArgs, signal);
          return await broker.call(reqArgs, signal);
        }
        if (request.params.name === 'tool_batch') {
          if (typeof broker.batch !== 'function') throw brokerError('LOCAL_BATCH_UNAVAILABLE', 'local broker does not implement batch dispatch');
          return batchResult(await broker.batch(reqArgs, signal));
        }
        logUnknownBrokerTool(request.params.name);
        return errorResult(brokerError('UNKNOWN_BROKER_TOOL', unknownBrokerToolMessage(request.params.name)));
      } catch (error) {
        return errorResult(error);
      }
    });
  });
  return mcp;
}

export async function runLocalBrokerStdio({
  configPath = process.env.MCP_LOCAL_INNER_CONFIG,
  idleMs = parseInnerIdleMs(process.env.MCP_LOCAL_INNER_IDLE_MS),
  logConfigPath
} = {}) {
  requiredString(configPath, 'MCP_LOCAL_INNER_CONFIG');
  const logger = new LocalDiagnosticLogger({
    appConfigPath: logConfigPath ?? path.join(path.dirname(configPath), 'config.toml')
  });
  const inner = new DirectLocalServerPool({
    configPath,
    idleMs,
    isPinned: () => hasActiveRuntimeLeases(process.env.MCP_LIFECYCLE_LEASE_DIR),
    logger
  });
  const fallbackOnlyServers = (process.env.MCP_LOCAL_FALLBACK_ONLY_SERVERS ?? '')
    .split(',')
    .map(server => server.trim())
    .filter(Boolean);
  const broker = new LocalToolBroker({ inner, configPath, fallbackOnlyServers, logger });
  const transport = new StdioServerTransport();
  let server = null;
  let handle;
  try {
    handle = serveStdio(() => {
      server = createLocalBrokerServer({ broker });
      return server;
    }, {
      transport,
      onerror: createStdioErrorReporter('local-tools')
    });
  } catch (error) {
    await broker.shutdown().catch(() => {});
    throw error;
  }
  let shutdownPromise = null;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      await broker.shutdown();
      await handle.close();
    })();
    return shutdownPromise;
  };
  const serverClose = transport.onclose;
  transport.onclose = () => {
    serverClose?.();
    void shutdown();
  };
  return { inner, broker, logger, get server() { return server; }, handle, transport, shutdown };
}

async function main() {
  const runtime = await runLocalBrokerStdio();
  let exitStarted = false;
  process.stdin.once('end', () => { void runtime.shutdown(); });
  const shutdownAndExit = () => {
    if (exitStarted) return;
    exitStarted = true;
    void runtime.shutdown().then(
      () => process.exit(0),
      error => {
        process.stderr.write(`Local tool broker shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
      }
    );
  };
  process.once('SIGTERM', shutdownAndExit);
  process.once('SIGINT', shutdownAndExit);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`Local tool broker failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
