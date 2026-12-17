#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { createStdioErrorReporter } from '../../lib/stdio-diagnostics.mjs';
import { z } from 'zod';

import { BrokerClient } from './broker-client.mjs';
import { createFrontendController } from './frontend.mjs';
import { TerminalError } from './protocol.mjs';

const PUBLIC_KEYS = {
  ENTER: 'Enter',
  CTRL_C: 'C-c',
  CTRL_D: 'C-d',
  CTRL_Z: 'C-z',
  ESC: 'Escape',
  TAB: 'Tab',
  BACKSPACE: 'BSpace',
  UP: 'Up',
  DOWN: 'Down',
  LEFT: 'Left',
  RIGHT: 'Right',
};

function defaultSocketPath() {
  if (process.env.MCP_TERMINAL_SOCKET) return process.env.MCP_TERMINAL_SOCKET;
  if (process.env.XDG_RUNTIME_DIR) return `${process.env.XDG_RUNTIME_DIR}/wsl-agent-terminal.sock`;
  if (typeof process.getuid === 'function') return `/run/user/${process.getuid()}/wsl-agent-terminal.sock`;
  throw new Error('MCP_TERMINAL_SOCKET or XDG_RUNTIME_DIR is required');
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

// The broker owns cursor advancement and the configured ceiling.
const DEFAULT_MODEL_READ_MAX_BYTES = 16384;

function formatBoundedTranscriptRead(result) {
  const text = typeof result?.text === 'string' ? result.text : '';
  const { nextCursor, endOffset } = result ?? {};
  if (!Number.isSafeInteger(nextCursor) || !Number.isSafeInteger(endOffset)) return text;
  if (nextCursor >= endOffset) return text;
  const prefix = text.length > 0 ? `${text}\n` : '';
  if (text.length === 0) {
    return `${prefix}[no progress: the next character is larger than this read's byte budget; retry with a larger max_bytes (nextCursor=${nextCursor} endOffset=${endOffset})]`;
  }
  const remaining = endOffset - nextCursor;
  return `${prefix}[more output: nextCursor=${nextCursor} endOffset=${endOffset} (${remaining} bytes remain); repeat terminal_read to continue]`;
}

// Snapshots are bounded locally and never advance the transcript cursor.
function formatBoundedSnapshot(text, budgetBytes) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= budgetBytes) return text;
  let end = budgetBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  const shown = bytes.subarray(0, end).toString('utf8');
  return `${shown}\n[snapshot truncated: showing ${end} of ${bytes.length} bytes (max_bytes=${budgetBytes}); does not advance the transcript cursor]`;
}

function errorText(error) {
  const code = typeof error?.code === 'string' ? error.code : 'TERMINAL_ERROR';
  let text = `${code}: ${error instanceof Error ? error.message : String(error)}`;
  const recovery = error?.details?.recovery;
  if (code === 'CURSOR_EXPIRED' && recovery) {
    text += `\nrecovery cursor=${recovery.cursor} nextCursor=${recovery.nextCursor}`;
    if (typeof recovery.text === 'string' && recovery.text.length > 0) text += `\n${recovery.text}`;
  }
  return text;
}

async function invoke(fn) {
  try {
    return await fn();
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text', text: errorText(error) }],
    };
  }
}

function compactParams(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function renderSession(session) {
  const state = session.paneDead
    ? `dead exit=${session.paneDeadStatus ?? 'unknown'}`
    : 'live';
  return [
    session.name,
    state,
    `pid=${session.panePid}`,
    `${session.cols}x${session.rows}`,
    `human=${session.identityUnavailable ? 'unknown' : (session.humanLease ? 'yes' : 'no')}`,
    ...(session.generation ? [`generation=${session.generation}`] : []),
  ].join(' ');
}

export function createTerminalMcpServer({ client, frontend } = {}) {
  if (!client || typeof client.request !== 'function') {
    throw new TypeError('client with request() is required');
  }
  const frontendController = frontend ?? createFrontendController({ client });

  const server = new McpServer({ name: 'terminal', version: '0.1.0' });
  const name = z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/);
  const dimension = z.number().int().positive().max(1000);
  const generation = z.string().min(1).max(64);

  server.registerTool('terminal_open', {
    description: 'Open one durable model-owned tmux PTY/process in the WebHarness namespace. Sessions survive MCP and broker restarts. This is the required command path when runtime is uncertain, may approach/exceed the model-facing connector request window, must persist, or needs a PTY. After opening long-running work, observe it with Dev wait using terminal_exit or terminal_output across short RPCs; use terminal_read for incremental/final output. Prefer direct Dev exec for bounded work expected comfortably inside the short-RPC window; use Dev bash when that bounded work needs shell syntax. Omit command for an interactive shell. Headless is the default; set present=true only when the human should see the PTY from the start.',
    inputSchema: z.object({
      name,
      command: z.string().optional(),
      cwd: z.string().min(1).optional(),
      cols: dimension.optional(),
      rows: dimension.optional(),
      present: z.boolean().optional(),
    }),
  }, async (args) => invoke(async () => {
    const { present = false, ...openArgs } = args;
    const result = await client.request('session.open', compactParams(openArgs));
    const opened = `opened ${result.name} pid=${result.panePid} ${result.cols}x${result.rows}`
      + (result.generation ? ` generation=${result.generation}` : '');
    if (!present) return textResult(opened);
    try {
      await frontendController.ensurePresented(result.name);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TerminalError(
        'TERMINAL_FRONTEND_PARTIAL',
        `session ${result.name} is already live headless, but frontend presentation failed: ${message}`,
      );
    }
    return textResult(`${opened} presented`);
  }));

  server.registerTool('terminal_read', {
    description: 'Read from the persisted unread cursor, advancing past returned bytes. Explicit cursor replays or repositions in legacy mode. For reconnect-safe replay, use peek=true with cursor and expected_generation from terminal_open/list, then advance your cursor only after receiving nextCursor. snapshot=true captures a screen without advancing the cursor. max_bytes defaults to 16384 (max 65536).',
    inputSchema: z.object({
      name,
      cursor: z.number().int().nonnegative().optional(),
      snapshot: z.boolean().optional(),
      peek: z.boolean().optional(),
      expected_generation: generation.optional(),
      max_bytes: z.number().int().positive().max(65536).optional(),
    }).superRefine((args, ctx) => {
      if (args.peek === true && (args.snapshot === true
          || args.cursor === undefined || args.expected_generation === undefined)) {
        ctx.addIssue({ code: 'custom', message: 'peek requires cursor and expected_generation, without snapshot' });
      } else if (args.peek !== true && args.expected_generation !== undefined) {
        ctx.addIssue({ code: 'custom', message: 'expected_generation on reads requires peek=true' });
      }
    }),
  }, async (args) => invoke(async () => {
    if (args.peek === true) {
      const result = await client.request('session.read', {
        name: args.name,
        cursor: args.cursor,
        expectedGeneration: args.expected_generation,
        maxBytes: args.max_bytes ?? DEFAULT_MODEL_READ_MAX_BYTES,
      });
      const { text = '', cursor, nextCursor, endOffset } = result;
      return textResult(`${text}${text ? '\n' : ''}[peek generation=${args.expected_generation} cursor=${cursor} nextCursor=${nextCursor} endOffset=${endOffset}]`);
    }
    if (args.snapshot === true) {
      const result = await client.request('model.read', { name: args.name, snapshot: true });
      return textResult(formatBoundedSnapshot(
        typeof result?.text === 'string' ? result.text : '',
        args.max_bytes ?? DEFAULT_MODEL_READ_MAX_BYTES,
      ));
    }
    const result = await client.request('model.read', compactParams({
      name: args.name,
      cursor: args.cursor,
      maxBytes: args.max_bytes ?? DEFAULT_MODEL_READ_MAX_BYTES,
    }));
    return textResult(formatBoundedTranscriptRead(result));
  }));

  const sendSchema = z.object({
    name,
    text: z.string().optional(),
    key: z.enum(Object.keys(PUBLIC_KEYS)).optional(),
    expected_generation: generation.optional(),
  }).superRefine((value, ctx) => {
    const hasText = value.text !== undefined;
    const hasKey = value.key !== undefined;
    if (hasText === hasKey) {
      ctx.addIssue({
        code: 'custom',
        message: 'terminal_send requires exactly one of text or key',
      });
    }
  });

  server.registerTool('terminal_send', {
    description: 'Send exactly one of literal text or one control/navigation key to a WebHarness Terminal session. text does not append Enter, so running a command normally sends text followed by key=ENTER. Writable human ownership returns HUMAN_HAS_CONTROL; do not bypass via other tools.',
    inputSchema: sendSchema,
  }, async (args) => invoke(async () => {
    const params = args.key === undefined
      ? { name: args.name, text: args.text }
      : { name: args.name, key: PUBLIC_KEYS[args.key] };
    await client.request('session.send', compactParams({ ...params, expectedGeneration: args.expected_generation }));
    return textResult(`sent to ${args.name}`);
  }));

  server.registerTool('terminal_resize', {
    description: 'Resize an existing WebHarness PTY while the model owns it; changing dimensions may cause terminal applications to observe resize/SIGWINCH behavior. Writable human control blocks model resize.',
    inputSchema: z.object({ name, cols: dimension, rows: dimension, expected_generation: generation.optional() }),
  }, async (args) => invoke(async () => {
    const { expected_generation, ...params } = args;
    const result = await client.request('session.resize', compactParams({ ...params, expectedGeneration: expected_generation }));
    return textResult(`resized ${result.name} ${result.cols}x${result.rows}`);
  }));

  server.registerTool('terminal_list', {
    description: 'List durable sessions in the WebHarness tmux namespace, including exit status, dimensions, and current human/model ownership state; use this to resolve session identity and state before acting.',
    inputSchema: z.object({}),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, async () => invoke(async () => {
    const result = await client.request('session.list', {});
    return textResult(result.sessions.map(renderSession).join('\n'));
  }));

  server.registerTool('terminal_yield', {
    description: 'Yield a model-owned collaborative Terminal session to human control. Reuse an already attached designated human frontend when present; if none is attached, ensure the configured personal frontend for the exact tmux PTY and then yield. After success, model send/resize/ordinary close is blocked until the human gives control back.',
    inputSchema: z.object({ name, expected_generation: generation.optional() }),
  }, async (args) => invoke(async () => {
    const params = compactParams({ name: args.name, expectedGeneration: args.expected_generation });
    let result;
    try {
      result = await client.request('control.take_human', params);
    } catch (error) {
      if (error?.code !== 'HUMAN_CLIENT_NOT_FOUND' || args.expected_generation !== undefined) throw error;
      await frontendController.ensurePresented(args.name);
      result = await client.request('control.take_human', params);
    }
    return textResult(`yielded ${result.name} to human control`);
  }));

  server.registerTool('terminal_close', {
    description: 'Close a WebHarness Terminal session and end its tmux session and PTY process. Ordinary close requires model ownership; force=true overrides human ownership when closing.',
    inputSchema: z.object({ name, force: z.boolean().optional(), expected_generation: generation.optional() }),
  }, async (args) => invoke(async () => {
    const { expected_generation, ...params } = args;
    const result = await client.request('session.close', compactParams({ ...params, expectedGeneration: expected_generation }));
    return textResult(`closed ${result.name}`);
  }));

  return server;
}

export async function runTerminalMcpStdio({ socketPath = defaultSocketPath() } = {}) {
  const client = new BrokerClient({ socketPath });
  const transport = new StdioServerTransport();
  let server = null;
  const handle = serveStdio(() => {
    server = createTerminalMcpServer({ client });
    return server;
  }, {
    transport,
    onerror: createStdioErrorReporter('terminal'),
  });
  return { get server() { return server; }, handle, transport };
}

async function main() {
  const runtime = await runTerminalMcpStdio();
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await runtime.handle.close();
  };
  process.stdin.once('end', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown().finally(() => process.exit(0)); });
  process.once('SIGINT', () => { void shutdown().finally(() => process.exit(0)); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`terminal MCP failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
