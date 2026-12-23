import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';

import { NOT_SET_UP, browserSettings } from './resident-browser.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_RESIDENT_PORT = process.env.WEBSESSION_ADAPTER_PORT || '3051';
export const DEFAULT_RESIDENT_URL = (process.env.WH_RESIDENT_URL || `http://127.0.0.1:${DEFAULT_RESIDENT_PORT}`).replace(/\/+$/, '');
export const MODEL_ID = 'websession/resident';
export const MODES = Object.freeze({
  workspace: 'Workspace (Full Access)',
  readonly: 'Read-only (Inspect / Plan)',
});
export const CONTEXT_LEVELS = Object.freeze({
  full: 'CWD + Git + Terminals',
  minimal: 'CWD + Git only',
  off: 'Prompt only',
});

const CMD_TIMEOUT_MS = 1_200;
const SSE_CONNECT_TIMEOUT_MS = 5_000;
const QUEUE_RETRY_MS = 2_000;
const DRIVER_CHECK_MS = 15_000;
const DRIVER_LOST_MS = 180_000;
const MAX_DIRTY_FILES = 12;
const MAX_TERMINALS = 8;
const HISTORY_TURNS = 20;
const HISTORY_MAX_CHARS = 24_000;
const DEDUPE_T3_TAGS = ['t3_code_instructions', 'runtime_info', 'pull_request_linking'];

function sha256Text(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

export function deduplicatePromptBoilerplate(rawText, knownHashes) {
  if (typeof rawText !== 'string' || !rawText) {
    return { text: '', nextHashes: new Map(knownHashes || []) };
  }
  const prev = knownHashes instanceof Map ? knownHashes : new Map();
  const next = new Map(prev);
  let out = rawText;
  let strippedAny = false;

  for (const tag of DEDUPE_T3_TAGS) {
    const re = new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, 'g');
    out = out.replace(re, (match) => {
      const digest = sha256Text(match.trim());
      if (prev.get(tag) === digest) {
        strippedAny = true;
        return '';
      }
      next.set(tag, digest);
      return match;
    });
  }

  out = out.replace(/\n{3,}/g, '\n\n').trim();
  if (strippedAny) {
    const unwrapped = out.match(/^<user_request>\s*([\s\S]*?)\s*<\/user_request>$/);
    if (unwrapped) {
      out = unwrapped[1].trim();
    }
  }
  return { text: out, nextHashes: next };
}

function makeSelectOption(id, name, category, currentValue, choices) {
  return {
    id,
    name,
    category,
    type: 'select',
    currentValue,
    options: Object.entries(choices).map(([value, label]) => ({ value, name: label })),
  };
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}\n[... shortened]` : text;
}

// What a Gemini account has not seen of this thread, because another account answered it. Newest turns win.
export function formatMissedTurns(turns) {
  const blocks = [];
  let size = 0;
  for (const turn of [...turns].reverse()) {
    const prompt = DEDUPE_T3_TAGS.reduce((text, tag) => text.replace(new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, 'g'), ''), turn.prompt).trim();
    const block = `User: ${clip(prompt, 2_000)}\n\nYou: ${clip(turn.reply.trim(), 6_000) || '[no reply]'}`;
    size += block.length;
    if (size > HISTORY_MAX_CHARS) break;
    blocks.unshift(block);
  }
  if (!blocks.length) return '';
  return ['<earlier_conversation>', 'This thread moved here from another Gemini chat. These turns are already done; do not repeat them.', ...blocks, '</earlier_conversation>'].join('\n\n');
}

// T3's own command line, which reads and messages threads on this machine.
export function findT3Command(env = process.env) {
  const candidates = [
    path.join(env.HOME || '', '.t3', 'wsl-runtime', 'current', 't3'),
    ...String(env.PATH || '').split(path.delimiter).map((dir) => path.join(dir, 't3')),
  ];
  return candidates.find((file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  }) || null;
}

export function buildConfigOptions(session) {
  return [
    makeSelectOption('model', 'Model', 'model', session.modelId, { [MODEL_ID]: 'WebSession · Resident' }),
    makeSelectOption('mode', 'Workspace access', 'mode', session.mode, MODES),
    makeSelectOption('context', 'Workspace context', 'other', session.contextLevel, CONTEXT_LEVELS),
  ];
}

export function extractT3Context(mcpServers, env = process.env) {
  let hasT3Mcp = false;
  let t3ThreadId = null;

  if (Array.isArray(mcpServers)) {
    for (const srv of mcpServers) {
      if (!srv || typeof srv !== 'object') continue;
      const name = String(srv.name || '').toLowerCase();
      if (name === 't3-code' || name.includes('t3-code') || name === 't3') {
        hasT3Mcp = true;
      }
      const envEntries = srv.env;
      if (Array.isArray(envEntries)) {
        for (const item of envEntries) {
          if (item?.name === 'T3CODE_THREAD_ID' && typeof item.value === 'string' && item.value.trim()) {
            t3ThreadId = item.value.trim();
            hasT3Mcp = true;
          }
        }
      } else if (envEntries && typeof envEntries === 'object') {
        if (typeof envEntries.T3CODE_THREAD_ID === 'string' && envEntries.T3CODE_THREAD_ID.trim()) {
          t3ThreadId = envEntries.T3CODE_THREAD_ID.trim();
          hasT3Mcp = true;
        }
      }
    }
  }

  if (!t3ThreadId && typeof env?.T3CODE_THREAD_ID === 'string' && env.T3CODE_THREAD_ID.trim()) {
    t3ThreadId = env.T3CODE_THREAD_ID.trim();
  }

  return { hasT3Mcp, t3ThreadId };
}

export function formatPromptBlocks(blocks) {
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'resource_link') {
      const uri = String(block.uri || '').trim();
      const name = String(block.name || '').trim();
      const mime = String(block.mimeType || '').trim();
      const desc = [name, uri && uri !== name ? uri : '', mime].filter(Boolean).join(' · ');
      if (desc) parts.push(`[Attached resource: ${desc}]`);
    } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const uri = String(block.resource.uri || 'embedded').trim();
      if (typeof block.resource.text === 'string' && block.resource.text) {
        parts.push(`[Embedded resource: ${uri}]\n${block.resource.text}`);
      } else {
        parts.push(`[Attached resource: ${uri}]`);
      }
    }
  }
  return parts.join('\n').trim();
}

export function mapToolKind(toolName) {
  const lower = String(toolName || '').toLowerCase();
  if (lower.includes('read') || lower.includes('list_directory')) return 'read';
  if (lower.includes('edit') || lower.includes('write') || lower.includes('file_ops')) return 'edit';
  if (lower.includes('search') || lower.includes('find') || lower.includes('call_graph')) return 'search';
  if (lower.includes('bash') || lower.includes('exec') || lower.includes('run_script') || lower.includes('terminal')) return 'execute';
  if (lower.includes('wait') || lower.includes('watch')) return 'think';
  return 'other';
}

export function formatToolTitle(tool, summary, durationMs = null) {
  const head = summary ? `${tool} · ${summary}` : String(tool || 'tool');
  if (Number.isFinite(durationMs)) {
    return `${head} (${durationMs}ms)`;
  }
  return head;
}

async function runCmdSafe(cmd, args, cwd, timeout = CMD_TIMEOUT_MS) {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      cwd,
      timeout,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout: String(stdout || '') };
  } catch {
    return { ok: false, stdout: '' };
  }
}

async function listTmuxPanes(socketName = null) {
  const args = socketName
    ? ['-L', socketName, 'list-panes', '-a', '-F', '#{session_name}|#{pane_current_path}|#{pane_current_command}|#{pane_dead}']
    : ['list-panes', '-a', '-F', '#{session_name}|#{pane_current_path}|#{pane_current_command}|#{pane_dead}'];
  const res = await runCmdSafe('tmux', args, undefined, 900);
  if (!res.ok || !res.stdout.trim()) return [];
  const label = socketName ? `wh:${socketName}` : 'tmux';
  return res.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [session, panePath, command, dead] = line.split('|');
      return {
        source: label,
        session: session || 'unknown',
        path: panePath || '',
        command: command || '',
        dead: dead === '1',
      };
    });
}

export async function captureWorkspaceSnapshot(session, { runGit = true, runTerminals = true } = {}) {
  const level = session.contextLevel || 'full';
  if (level === 'off') return null;

  const tasks = [];
  if (runGit) {
    tasks.push((async () => {
      const [pathsRes, branchRes, shaRes, statusRes] = await Promise.all([
        runCmdSafe('git', ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'], session.cwd),
        runCmdSafe('git', ['rev-parse', '--abbrev-ref', 'HEAD'], session.cwd),
        runCmdSafe('git', ['rev-parse', '--short', 'HEAD'], session.cwd),
        runCmdSafe('git', ['--no-optional-locks', 'status', '--short'], session.cwd),
      ]);
      if (!pathsRes.ok) return null;
      const pathParts = pathsRes.stdout.trim().split('\n').filter(Boolean);
      if (pathParts.length < 3) return null;
      const [repoRoot, gitDir, gitCommonDir] = pathParts;
      const branch = branchRes.ok ? branchRes.stdout.trim() : 'HEAD';
      const headSha = shaRes.ok ? shaRes.stdout.trim() : 'unborn';
      const isWorktree = path.resolve(session.cwd, gitDir) !== path.resolve(session.cwd, gitCommonDir);
      const dirtyLines = statusRes.ok ? statusRes.stdout.trimEnd().split('\n').filter(Boolean) : [];
      return { repoRoot, branch, headSha, isWorktree, dirtyLines };
    })());
  } else {
    tasks.push(Promise.resolve(null));
  }

  if (runTerminals && level === 'full') {
    tasks.push((async () => {
      const [whPanes, userPanes] = await Promise.all([
        listTmuxPanes(process.env.MCP_TERMINAL_TMUX_SOCKET_NAME || 'wsl-agent'),
        listTmuxPanes(null),
      ]);
      const seen = new Set();
      const combined = [];
      for (const pane of [...whPanes, ...userPanes]) {
        const key = `${pane.source}:${pane.session}:${pane.path}:${pane.command}`;
        if (seen.has(key)) continue;
        seen.add(key);
        combined.push(pane);
        if (combined.length >= MAX_TERMINALS) break;
      }
      return combined;
    })());
  } else {
    tasks.push(Promise.resolve([]));
  }

  const [gitInfo, terminals] = await Promise.all(tasks);
  return {
    cwd: session.cwd,
    mode: session.mode,
    contextLevel: level,
    t3ThreadId: session.t3Context?.t3ThreadId || null,
    t3Command: findT3Command(),
    git: gitInfo,
    terminals: Array.isArray(terminals)
      ? terminals.map((t) => `[${t.source}] ${t.session} (${t.dead ? 'dead' : 'live'}) cmd=${t.command} cwd=${t.path}`)
      : [],
  };
}

export function formatWorkspaceContext(snapshot, previous = null) {
  if (!snapshot) return '';

  if (!previous) {
    const lines = [
      '<t3_workspace_context>',
      'You are responding inside a native T3 Code thread bridged via WebHarness Resident Mode.',
      `cwd: ${snapshot.cwd}`,
      'host: wsl_webharness',
      `access_mode: ${snapshot.mode}`,
    ];
    if (snapshot.mode === 'readonly') {
      lines.push('constraint: READ-ONLY mode is selected. Inspect, analyze, and plan only — do not edit files, run mutating commands, or commit.');
    }
    if (snapshot.t3ThreadId) {
      lines.push(`t3_thread_id: ${snapshot.t3ThreadId}`);
    }
    if (snapshot.git) {
      lines.push(`git_repo: ${snapshot.git.repoRoot}${snapshot.git.isWorktree ? ' (git worktree)' : ''}`);
      lines.push(`git_branch: ${snapshot.git.branch} (${snapshot.git.headSha})`);
      if (snapshot.git.dirtyLines.length === 0) {
        lines.push('git_status: clean');
      } else {
        const shown = snapshot.git.dirtyLines.slice(0, MAX_DIRTY_FILES);
        const extra = snapshot.git.dirtyLines.length - shown.length;
        lines.push(`git_status (${snapshot.git.dirtyLines.length} changed):`);
        for (const entry of shown) lines.push(`  ${entry}`);
        if (extra > 0) lines.push(`  ... (+${extra} more)`);
      }
    }
    if (snapshot.terminals.length > 0) {
      lines.push('active_terminals:');
      for (const t of snapshot.terminals) lines.push(`  - ${t}`);
    }
    lines.push('Default to this cwd for wsl_webharness file/search/command operations unless the prompt targets another path.');
    lines.push('Other repositories on this machine are available too: use their absolute paths.');
    if (snapshot.t3Command) {
      lines.push(`T3 threads, from a shell: \`${snapshot.t3Command} thread list --project PATH\` and \`... thread show ID --messages 5\` read them.`);
      if (snapshot.mode !== 'readonly') {
        lines.push('To message one or start one when the task calls for it: `... thread send ID "TEXT"` and `... thread start PATH "TEXT"`. Your final answer already reaches the thread that gave you this task, so do not send it there, and never use --wait on a thread that is waiting for you.');
      }
    }
    lines.push('</t3_workspace_context>');
    return lines.join('\n');
  }

  const deltaLines = [];
  if (snapshot.cwd !== previous.cwd) {
    deltaLines.push(`cwd: ${snapshot.cwd}`);
  }
  if (snapshot.mode !== previous.mode) {
    deltaLines.push(`access_mode: ${snapshot.mode}`);
    if (snapshot.mode === 'readonly') {
      deltaLines.push('constraint: READ-ONLY mode is now active — inspect/plan only, no edits or mutating commands.');
    }
  }
  if (snapshot.t3ThreadId !== previous.t3ThreadId && snapshot.t3ThreadId) {
    deltaLines.push(`t3_thread_id: ${snapshot.t3ThreadId}`);
  }

  const prevGit = previous.git;
  const curGit = snapshot.git;
  if (curGit && (!prevGit || curGit.repoRoot !== prevGit.repoRoot || curGit.isWorktree !== prevGit.isWorktree)) {
    deltaLines.push(`git_repo: ${curGit.repoRoot}${curGit.isWorktree ? ' (git worktree)' : ''}`);
  }
  if (curGit && (!prevGit || curGit.branch !== prevGit.branch || curGit.headSha !== prevGit.headSha)) {
    deltaLines.push(`git_branch: ${curGit.branch} (${curGit.headSha})`);
  }
  if (curGit) {
    const prevDirty = prevGit?.dirtyLines || [];
    const curDirty = curGit.dirtyLines || [];
    if (prevDirty.length !== curDirty.length || prevDirty.some((v, idx) => v !== curDirty[idx])) {
      if (curDirty.length === 0) {
        deltaLines.push('git_status: clean');
      } else {
        const prevSet = new Set(prevDirty);
        const curSet = new Set(curDirty);
        const added = curDirty.filter((x) => !prevSet.has(x));
        const removed = prevDirty.filter((x) => !curSet.has(x));
        deltaLines.push(`git_status_delta (${curDirty.length} total changed):`);
        for (const entry of added.slice(0, MAX_DIRTY_FILES)) deltaLines.push(`  + ${entry}`);
        if (added.length > MAX_DIRTY_FILES) deltaLines.push(`  + ... (+${added.length - MAX_DIRTY_FILES} more)`);
        for (const entry of removed.slice(0, MAX_DIRTY_FILES)) deltaLines.push(`  - ${entry}`);
        if (removed.length > MAX_DIRTY_FILES) deltaLines.push(`  - ... (+${removed.length - MAX_DIRTY_FILES} more)`);
      }
    }
  } else if (prevGit) {
    deltaLines.push('git_repo: none');
  }

  const prevTerms = previous.terminals || [];
  const curTerms = snapshot.terminals || [];
  if (prevTerms.length !== curTerms.length || prevTerms.some((v, idx) => v !== curTerms[idx])) {
    if (curTerms.length === 0) {
      deltaLines.push('active_terminals: none');
    } else {
      deltaLines.push('active_terminals:');
      for (const t of curTerms) deltaLines.push(`  - ${t}`);
    }
  }

  if (deltaLines.length === 0) return '';
  return ['<t3_workspace_delta>', ...deltaLines, '</t3_workspace_delta>'].join('\n');
}

export async function collectWorkspaceContext(session, opts = {}) {
  const snapshot = await captureWorkspaceSnapshot(session, opts);
  return formatWorkspaceContext(snapshot, opts.previousSnapshot || null);
}

export class ResidentAcpAgent {
  constructor({
    baseUrl = DEFAULT_RESIDENT_URL,
    defaultMode = 'workspace',
    defaultContext = 'full',
    input = process.stdin,
    output = process.stdout,
    stderr = process.stderr,
    fetchImpl = globalThis.fetch,
    captureSnapshot = captureWorkspaceSnapshot,
    collectContext = null,
    ensureDriver = null,
    queueRetryMs = QUEUE_RETRY_MS,
    driverCheckMs = DRIVER_CHECK_MS,
    driverLostMs = DRIVER_LOST_MS,
  } = {}) {
    this.baseUrl = String(baseUrl || DEFAULT_RESIDENT_URL).replace(/\/+$/, '');
    this.defaultMode = MODES[defaultMode] ? defaultMode : 'workspace';
    this.defaultContext = CONTEXT_LEVELS[defaultContext] ? defaultContext : 'full';
    this.input = input;
    this.output = output;
    this.stderr = stderr;
    this.fetchImpl = fetchImpl;
    this.captureSnapshot = captureSnapshot;
    this.collectContext = collectContext;
    this.ensureDriver = ensureDriver;
    this.queueRetryMs = queueRetryMs;
    this.driverCheckMs = driverCheckMs;
    this.driverLostMs = driverLostMs;

    this.sessions = new Map();
    this.activePrompts = new Map();
    this.tabBoilerplateHashes = new Map();
    this._closed = false;
  }

  send(payload) {
    if (this._closed || this.output.destroyed || this.output.writableEnded) return;
    this.output.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  }

  sendResult(id, result) {
    if (id === undefined || id === null) return;
    this.send({ id, result });
  }

  sendError(id, code, message) {
    this.send({ id: id ?? null, error: { code, message: String(message || 'Internal error') } });
  }

  sendUpdate(sessionId, update) {
    this.send({ method: 'session/update', params: { sessionId, update } });
  }

  async apiJson(pathname, { method = 'GET', body, signal } = {}) {
    const res = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, data, text };
  }

  _requireSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) throw Object.assign(new Error('unknown session'), { rpcCode: -32602 });
    return session;
  }

  _changeOption(session, id, value) {
    const opt = buildConfigOptions(session).find((o) => o.id === id);
    if (!opt || !opt.options.some((c) => c.value === value)) {
      throw Object.assign(new Error(`unsupported ${id}: ${value}`), { rpcCode: -32602 });
    }
    if (id === 'model') session.modelId = value;
    else if (id === 'mode') session.mode = value;
    else if (id === 'context') session.contextLevel = value;
  }

  async _openSseStream(abortController, onEvent) {
    let helloResolved = false;
    let resolveHello;
    let rejectHello;
    const helloPromise = new Promise((resolve, reject) => {
      resolveHello = resolve;
      rejectHello = reject;
    });
    const helloTimer = setTimeout(() => {
      if (!helloResolved) {
        helloResolved = true;
        rejectHello(new Error(`Timed out connecting to Resident Bus SSE at ${this.baseUrl}`));
      }
    }, SSE_CONNECT_TIMEOUT_MS);
    helloTimer.unref?.();

    const pump = (async () => {
      try {
        const res = await this.fetchImpl(`${this.baseUrl}/v1/resident/events`, {
          headers: { accept: 'text/event-stream' },
          signal: abortController.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`Resident Bus SSE HTTP ${res.status}`);
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let evName = 'message';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (line.startsWith(':')) continue;
            if (line.startsWith('event:')) {
              evName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              let parsed = null;
              try {
                parsed = JSON.parse(line.slice(5).trim());
              } catch {}
              if (parsed !== null) {
                if (evName === 'hello' && !helloResolved) {
                  helloResolved = true;
                  clearTimeout(helloTimer);
                  resolveHello(parsed);
                }
                onEvent(evName, parsed);
              }
            } else if (line === '') {
              evName = 'message';
            }
          }
        }
      } catch (err) {
        if (!helloResolved) {
          helloResolved = true;
          clearTimeout(helloTimer);
          rejectHello(err);
        }
        if (abortController.signal.aborted) return;
        throw err;
      } finally {
        clearTimeout(helloTimer);
        if (!helloResolved) {
          helloResolved = true;
          rejectHello(new Error('Resident Bus SSE closed before hello'));
        }
      }
    })();

    const hello = await helloPromise;
    return { hello, pump };
  }

  _runPrompt(session, requestId, rawPromptText) {
    const promptState = {
      requestId,
      sessionId: session.id,
      turnId: null,
      statusToolId: `wh-resident-${randomUUID().slice(0, 12)}`,
      statusEmitted: false,
      statusLog: [],
      openTools: new Set(),
      streamedText: false,
      reply: '',
      driverKey: null,
      cancelled: false,
      settled: false,
      driverLabel: 'WebSession',
      sseAbort: new AbortController(),
    };
    this.activePrompts.set(session.id, promptState);

    const closeOpenTools = (status) => {
      for (const callId of promptState.openTools) {
        this.sendUpdate(session.id, {
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status,
        });
      }
      promptState.openTools.clear();
      if (promptState.statusEmitted) {
        this.sendUpdate(session.id, {
          sessionUpdate: 'tool_call_update',
          toolCallId: promptState.statusToolId,
          status,
        });
      }
    };

    const recordTurn = () => {
      if (!promptState.turnId || !promptState.driverKey) return;
      session.turnSeq += 1;
      session.history.push({ seq: session.turnSeq, prompt: rawPromptText, reply: promptState.reply });
      if (session.history.length > HISTORY_TURNS) session.history.shift();
      session.seenByDriver.set(promptState.driverKey, session.turnSeq);
    };

    const finishOk = (stopReason) => {
      if (promptState.settled) return;
      promptState.settled = true;
      recordTurn();
      this.activePrompts.delete(session.id);
      promptState.sseAbort.abort();
      closeOpenTools(stopReason === 'end_turn' ? 'completed' : 'failed');
      this.sendResult(requestId, { stopReason });
    };

    const finishErr = (code, message) => {
      if (promptState.settled) return;
      promptState.settled = true;
      recordTurn();
      this.activePrompts.delete(session.id);
      promptState.sseAbort.abort();
      closeOpenTools('failed');
      this.sendError(requestId, code, message);
    };

    promptState.cancel = async () => {
      if (promptState.settled) return;
      promptState.cancelled = true;
      const body = promptState.turnId
        ? { turnId: promptState.turnId, sessionId: session.id }
        : { sessionId: session.id };
      try {
        await this.apiJson('/v1/resident/cancel', { method: 'POST', body });
      } catch {}
      finishOk('cancelled');
    };

    const updateStatusCard = (title, logLine = null) => {
      if (logLine) promptState.statusLog.push(logLine);
      const content = promptState.statusLog.length > 0
        ? [{ type: 'content', content: { type: 'text', text: promptState.statusLog.join('\n') } }]
        : undefined;
      if (!promptState.statusEmitted) {
        promptState.statusEmitted = true;
        this.sendUpdate(session.id, {
          sessionUpdate: 'tool_call',
          toolCallId: promptState.statusToolId,
          kind: 'think',
          status: 'in_progress',
          title,
          ...(content ? { content } : {}),
        });
      } else {
        this.sendUpdate(session.id, {
          sessionUpdate: 'tool_call_update',
          toolCallId: promptState.statusToolId,
          status: 'in_progress',
          title,
          ...(content ? { content } : {}),
        });
      }
    };

    // A closed browser sends nothing, so a turn it was running would otherwise never end.
    const watchDriver = () => {
      if (promptState.watching) return;
      promptState.watching = true;
      let offlineSince = null;
      const timer = setInterval(async () => {
        if (promptState.settled) return clearInterval(timer);
        const health = (await this.apiJson('/v1/resident/health').catch(() => null))?.data;
        if (!health || health.driverOnline) {
          offlineSince = null;
          return;
        }
        offlineSince ??= Date.now();
        if (Date.now() - offlineSince < this.driverLostMs || promptState.settled) return;
        clearInterval(timer);
        this.apiJson('/v1/resident/cancel', {
          method: 'POST',
          body: { turnId: promptState.turnId, sessionId: session.id },
        }).catch(() => {});
        finishErr(-32003, 'The Gemini browser disconnected during this turn. Work already done may be incomplete; check the files before retrying.');
      }, this.driverCheckMs);
      timer.unref?.();
    };

    const bufferedEvents = [];
    const dispatchBusEvent = (event, data) => {
      if (promptState.settled || promptState.cancelled) return;
      if (!promptState.turnId) {
        if (event !== 'hello') bufferedEvents.push({ event, data });
        return;
      }
      if (event === 'driver_status') {
        if (data?.driver?.label) promptState.driverLabel = String(data.driver.label);
        if (data?.driverOnline) {
          watchDriver();
          updateStatusCard(`${promptState.driverLabel} · Connected (tab ${data.driver?.tabId ?? '?'})`);
        }
        return;
      }
      if (data?.turnId && data.turnId !== promptState.turnId) return;

      if (event === 'turn_status') {
        const phase = String(data.phase || 'working');
        const detail = data.detail ? `: ${data.detail}` : '';
        updateStatusCard(`${promptState.driverLabel} · ${phase}${detail}`);
        return;
      }
      if (event === 'tool_start') {
        const callId = String(data.callId || `mcp-${randomUUID().slice(0, 8)}`);
        const title = formatToolTitle(data.tool, data.summary);
        promptState.openTools.add(callId);
        this.sendUpdate(session.id, {
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          kind: mapToolKind(data.tool),
          status: 'in_progress',
          title,
        });
        return;
      }
      if (event === 'tool_done') {
        const callId = String(data.callId || '');
        if (!callId) return;
        const ok = data.ok !== false;
        const title = formatToolTitle(data.tool, data.summary, data.durationMs);
        const content = data.error
          ? [{ type: 'content', content: { type: 'text', text: String(data.error) } }]
          : undefined;
        if (!promptState.openTools.has(callId)) {
          this.sendUpdate(session.id, {
            sessionUpdate: 'tool_call',
            toolCallId: callId,
            kind: mapToolKind(data.tool),
            status: ok ? 'completed' : 'failed',
            title,
            ...(content ? { content } : {}),
          });
        } else {
          promptState.openTools.delete(callId);
          this.sendUpdate(session.id, {
            sessionUpdate: 'tool_call_update',
            toolCallId: callId,
            status: ok ? 'completed' : 'failed',
            title,
            ...(content ? { content } : {}),
          });
        }
        return;
      }
      if (event === 'thought_delta') {
        if (data.delta) {
          this.sendUpdate(session.id, {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: String(data.delta) },
          });
        }
        return;
      }
      if (event === 'text_delta') {
        if (data.delta) {
          promptState.streamedText = true;
          promptState.reply += String(data.delta);
          this.sendUpdate(session.id, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: String(data.delta) },
          });
        }
        return;
      }
      if (event === 'stitching') {
        const msg = `Auto-stitch ${data.stitch}/${data.maxStitches} (${data.reason || 'continue'})`;
        updateStatusCard(`${promptState.driverLabel} · ${msg}`, msg);
        return;
      }
      if (event === 'healing') {
        const msg = `Phoenix auto-heal ${data.heal}/${data.maxHeals} (${data.tier || 'retry'})`;
        updateStatusCard(`${promptState.driverLabel} · ${msg}`, msg);
        return;
      }
      if (event === 'turn_done') {
        if (!promptState.streamedText && data.text) {
          promptState.streamedText = true;
          promptState.reply = String(data.text);
          this.sendUpdate(session.id, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: String(data.text) },
          });
        }
        finishOk('end_turn');
        return;
      }
      if (event === 'turn_cancelled') {
        finishOk('cancelled');
        return;
      }
      if (event === 'turn_error') {
        finishErr(-32603, data.error || `${promptState.driverLabel} turn failed`);
      }
    };

    const startBrowser = async () => {
      const problem = await this.ensureDriver(
        { ...browserSettings(), url: this.baseUrl },
        { onStart: (text) => updateStatusCard(`Gemini Web · ${text || 'Starting the browser'}`) },
      );
      return problem === NOT_SET_UP ? null : problem;
    };

    (async () => {
      try {
        const { hello: firstHello, pump } = await this._openSseStream(promptState.sseAbort, dispatchBusEvent);
        pump.catch(() => {});
        let hello = firstHello;
        // Also asked while a dedicated browser is online: its account may have reached the usage limit.
        const readyBrowser = async () => {
          if (!this.ensureDriver || (hello?.driverOnline && !hello.driver?.auto)) return true;
          const problem = await startBrowser();
          if (promptState.cancelled || promptState.settled) return false;
          if (problem) {
            finishErr(-32002, problem);
            return false;
          }
          hello = (await this.apiJson('/v1/resident/health')).data;
          return !(promptState.cancelled || promptState.settled);
        };
        if (!await readyBrowser()) return;

        const chatKey = session.t3Context?.t3ThreadId || session.id;
        // The dedicated browser gives every thread its own chat per account, so what Gemini already saw depends on that chat, not the tab.
        const driverKeyOf = (health) => (health?.driver?.auto
          ? `chat:${health.driver.driverId || ''}:${chatKey}`
          : health?.driver?.tabId != null ? `tab:${health.driver.tabId}` : 'tab:none');
        const compose = async () => {
          const driverTabKey = driverKeyOf(hello);
          const tabChanged = session.lastDriverTabKey !== null && session.lastDriverTabKey !== driverTabKey;
          const previousSnapshot = tabChanged ? null : session.lastWorkspaceSnapshot;
          let currentSnapshot = null;
          let ctxBlock = '';
          if (typeof this.collectContext === 'function') {
            ctxBlock = await this.collectContext(session, { previousSnapshot });
          } else {
            currentSnapshot = await this.captureSnapshot(session);
            ctxBlock = formatWorkspaceContext(currentSnapshot, previousSnapshot);
          }
          const deduped = deduplicatePromptBoilerplate(rawPromptText, this.tabBoilerplateHashes.get(driverTabKey) || new Map());
          const missed = hello?.driver?.auto
            ? formatMissedTurns(session.history.filter((turn) => turn.seq > (session.seenByDriver.get(driverTabKey) || 0)))
            : '';
          return {
            driverTabKey,
            currentSnapshot,
            nextHashes: deduped.nextHashes,
            text: [ctxBlock, missed, deduped.text || rawPromptText].filter(Boolean).join('\n\n'),
          };
        };
        let prompt = await compose();
        if (promptState.cancelled || promptState.settled) return;

        const submit = () => this.apiJson('/v1/resident/prompt', {
          method: 'POST',
          body: {
            text: prompt.text,
            sessionId: session.id,
            chatKey,
            rejectIfBusy: true,
          },
          // Not aborted on cancel: the bus may already have accepted it, and the turn ID is needed to stop it.
        });
        let submitted = await submit();
        while (submitted.status === 409 && submitted.data?.code === 'turn_busy') {
          bufferedEvents.length = 0;
          updateStatusCard('Gemini Web · Queued behind another task');
          await new Promise((resolve) => setTimeout(resolve, this.queueRetryMs));
          if (promptState.cancelled || promptState.settled) return;
          hello = (await this.apiJson('/v1/resident/health')).data;
          if (hello?.activeTurn) continue;
          if (!await readyBrowser()) return;
          if (driverKeyOf(hello) !== prompt.driverTabKey) prompt = await compose();
          if (promptState.cancelled || promptState.settled) return;
          submitted = await submit();
        }
        if (hello?.driver?.label) promptState.driverLabel = String(hello.driver.label);

        if (promptState.cancelled || promptState.settled) {
          if (submitted.data?.turnId) {
            this.apiJson('/v1/resident/cancel', {
              method: 'POST',
              body: { turnId: submitted.data.turnId, sessionId: session.id },
            }).catch(() => {});
          }
          return;
        }

        if (submitted.status < 200 || submitted.status >= 300 || !submitted.data?.ok || !submitted.data?.turnId) {
          finishErr(-32603, `Resident Bus rejected prompt (HTTP ${submitted.status}: ${submitted.data?.code || submitted.data?.error || 'unknown'})`);
          return;
        }

        // Commit context & boilerplate baselines only after the Resident Bus accepts the turn.
        session.lastDriverTabKey = prompt.driverTabKey;
        if (prompt.currentSnapshot) session.lastWorkspaceSnapshot = prompt.currentSnapshot;
        else if (session.contextLevel === 'off') session.lastWorkspaceSnapshot = null;
        this.tabBoilerplateHashes.set(prompt.driverTabKey, prompt.nextHashes);
        promptState.driverKey = prompt.driverTabKey;

        promptState.turnId = submitted.data.turnId;
        session.turnCount += 1;
        updateStatusCard(
          submitted.data.driverOnline
            ? `${promptState.driverLabel} · Resident`
            : `${promptState.driverLabel} · Waiting for browser tab driver (enable Resident ON)`
        );

        if (submitted.data.driverOnline) watchDriver();
        const replay = bufferedEvents.splice(0, bufferedEvents.length);
        for (const item of replay) {
          dispatchBusEvent(item.event, item.data);
          if (promptState.settled) return;
        }

        // The browser may have closed while this task was queued. The prompt waits in the bus for the next one.
        if (!submitted.data.driverOnline && this.ensureDriver) {
          const problem = await startBrowser();
          if (promptState.cancelled || promptState.settled) return;
          if (problem) {
            this.apiJson('/v1/resident/cancel', {
              method: 'POST',
              body: { turnId: promptState.turnId, sessionId: session.id },
            }).catch(() => {});
            finishErr(-32002, problem);
            return;
          }
        }

        // Watch SSE lifecycle; if SSE drops transiently while our turn is still live, reconnect up to 3 times.
        let activePump = pump;
        for (let attempt = 0; attempt <= 3; attempt += 1) {
          try {
            await activePump;
          } catch (err) {
            if (promptState.settled || promptState.cancelled || promptState.sseAbort.signal.aborted) return;
            if (attempt === 3) throw err;
          }
          if (promptState.settled || promptState.cancelled) return;
          const health = await this.apiJson('/v1/resident/health').catch(() => null);
          if (health?.data?.activeTurn?.id !== promptState.turnId) {
            finishErr(-32603, 'Resident Bus SSE stream closed before turn completion');
            return;
          }
          if (attempt === 3) {
            finishErr(-32603, 'Resident Bus SSE stream disconnected repeatedly while turn was still active');
            return;
          }
          await new Promise((r) => setTimeout(r, 400));
          if (promptState.settled || promptState.cancelled) return;
          const reopened = await this._openSseStream(promptState.sseAbort, dispatchBusEvent);
          activePump = reopened.pump;
          if (promptState.settled || promptState.cancelled) return;
          // The turn can end while the stream is down, and that event is never repeated.
          if (reopened.hello?.activeTurn?.id !== promptState.turnId) {
            activePump.catch(() => {});
            finishErr(-32603, 'The connection to Gemini dropped just as this turn ended, so its last reply may be missing. Check the files before retrying.');
            return;
          }
        }
      } catch (err) {
        if (promptState.settled || promptState.cancelled) return;
        finishErr(-32603, `Resident Bus error (${this.baseUrl}): ${err?.message || String(err)}`);
      }
    })();
  }

  async handleMessage(message) {
    const method = message?.method;
    const requestId = message?.id;
    const params = (message?.params && typeof message.params === 'object') ? message.params : {};

    if (!method) return;

    if (method === 'initialize') {
      this.sendResult(requestId, {
        protocolVersion: 1,
        agentInfo: {
          name: 'wh-resident',
          title: 'WebSession (Resident)',
          version: '1.0.0',
        },
        agentCapabilities: {
          loadSession: false,
          sessionCapabilities: { close: {} },
        },
        authMethods: [],
      });
      return;
    }

    if (method === 'session/new') {
      const cwdRaw = String(params.cwd || '');
      if (!cwdRaw || !path.isAbsolute(cwdRaw)) {
        throw Object.assign(new Error('workspace must be an existing absolute directory'), { rpcCode: -32602 });
      }
      let stat;
      try {
        stat = fs.statSync(cwdRaw);
      } catch {
        throw Object.assign(new Error('workspace must be an existing absolute directory'), { rpcCode: -32602 });
      }
      if (!stat.isDirectory()) {
        throw Object.assign(new Error('workspace must be an existing absolute directory'), { rpcCode: -32602 });
      }

      const sessionId = randomUUID().replace(/-/g, '');
      const session = {
        id: sessionId,
        cwd: cwdRaw,
        modelId: MODEL_ID,
        mode: this.defaultMode,
        contextLevel: this.defaultContext,
        t3Context: extractT3Context(params.mcpServers),
        turnCount: 0,
        lastDriverTabKey: null,
        lastWorkspaceSnapshot: null,
        history: [],
        turnSeq: 0,
        seenByDriver: new Map(),
      };
      this.sessions.set(sessionId, session);

      this.sendResult(requestId, {
        sessionId,
        models: {
          currentModelId: MODEL_ID,
          availableModels: [{ modelId: MODEL_ID, name: 'WebSession · Resident' }],
        },
        configOptions: buildConfigOptions(session),
      });
      return;
    }

    if (method === 'session/set_model' || method === 'session/set_mode' || method === 'session/set_config_option') {
      const session = this._requireSession(params.sessionId);
      if (this.activePrompts.has(session.id)) {
        throw Object.assign(new Error('cannot change configuration while a prompt is in progress'), { rpcCode: -32602 });
      }
      if (method === 'session/set_config_option') {
        this._changeOption(session, params.configId, params.value);
        this.sendResult(requestId, { configOptions: buildConfigOptions(session) });
      } else {
        const optName = method === 'session/set_model' ? 'model' : 'mode';
        this._changeOption(session, optName, params[`${optName}Id`]);
        this.sendResult(requestId, {});
      }
      return;
    }

    if (method === 'session/prompt') {
      const session = this._requireSession(params.sessionId);
      if (this.activePrompts.has(session.id)) {
        throw Object.assign(new Error('prompt already in progress for this session'), { rpcCode: -32602 });
      }
      const promptText = formatPromptBlocks(params.prompt);
      if (!promptText) {
        throw Object.assign(new Error('prompt must not be empty'), { rpcCode: -32602 });
      }
      this._runPrompt(session, requestId, promptText);
      return;
    }

    if (method === 'session/cancel' || method === 'session/close') {
      const sessionId = params.sessionId;
      const active = this.activePrompts.get(sessionId);
      if (active) {
        await active.cancel();
      }
      if (method === 'session/close') {
        this.sessions.delete(sessionId);
        this.sendResult(requestId, {});
      } else if (requestId !== undefined && requestId !== null) {
        this.sendResult(requestId, {});
      }
      return;
    }

    if (requestId !== undefined && requestId !== null) {
      this.sendError(requestId, -32601, `Unsupported ACP method: ${method}`);
    }
  }

  async shutdown() {
    if (this._closed) return;
    const active = Array.from(this.activePrompts.values());
    await Promise.allSettled(active.map((p) => p.cancel()));
    this._closed = true;
  }

  serve() {
    const rl = readline.createInterface({ input: this.input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        this.sendError(null, -32700, 'Invalid JSON');
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        this.sendError(null, -32600, 'Expected a JSON-RPC object');
        return;
      }
      Promise.resolve(this.handleMessage(message)).catch((err) => {
        if (message.id !== undefined && message.id !== null) {
          this.sendError(message.id, err?.rpcCode || -32603, err?.message || String(err));
        } else {
          this.stderr.write(`wh-resident-acp: ${err?.message || err}\n`);
        }
      });
    });

    return new Promise((resolve) => {
      rl.once('close', () => {
        this.shutdown().finally(resolve);
      });
    });
  }
}

export function parseAcpCliArgs(argv) {
  const opts = {
    baseUrl: DEFAULT_RESIDENT_URL,
    mode: 'workspace',
    context: 'full',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) {
      opts.baseUrl = argv[i + 1];
      i += 1;
    } else if (a === '--mode' && argv[i + 1]) {
      opts.mode = argv[i + 1];
      i += 1;
    } else if (a === '--context' && argv[i + 1]) {
      opts.context = argv[i + 1];
      i += 1;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    }
  }
  return opts;
}
