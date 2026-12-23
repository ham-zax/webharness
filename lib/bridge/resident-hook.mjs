import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const DEFAULT_DRIVER_FRESH_MS = 60_000;
const MAX_STEER_TEXT_CHARS = 1_500;
const MAX_SUMMARY_CHARS = 200;
const TOOL_EVENT_TIMEOUT_MS = 500;

function sanitizeSingleLine(text, maxChars = MAX_STEER_TEXT_CHARS) {
  return String(text || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

function summarizeArgValue(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  if (typeof args.path === 'string' && args.path) return sanitizeSingleLine(args.path, 140);
  if (Array.isArray(args.targets) && args.targets.length > 0) {
    const paths = args.targets
      .map((t) => (typeof t?.path === 'string' ? path.basename(t.path) : ''))
      .filter(Boolean);
    if (paths.length === 1) return sanitizeSingleLine(args.targets[0].path, 140);
    if (paths.length > 1) return sanitizeSingleLine(`${paths.length} files (${paths.slice(0, 3).join(', ')})`, 140);
  }
  if (Array.isArray(args.argv) && args.argv.length > 0) {
    return sanitizeSingleLine(args.argv.slice(0, 5).join(' '), 140);
  }
  if (typeof args.command === 'string' && args.command) {
    return sanitizeSingleLine(args.command.split('\n')[0], 140);
  }
  if (typeof args.pattern === 'string' && args.pattern) {
    const where = typeof args.path === 'string' && args.path ? ` in ${path.basename(args.path)}` : '';
    return sanitizeSingleLine(`/${args.pattern}/${where}`, 140);
  }
  if (typeof args.query === 'string' && args.query) return sanitizeSingleLine(args.query, 140);
  if (typeof args.url === 'string' && args.url) return sanitizeSingleLine(args.url, 140);
  if (typeof args.action === 'string' && args.action) return sanitizeSingleLine(args.action, 100);
  if (typeof args.name === 'string' && args.name) return sanitizeSingleLine(args.name, 100);
  return '';
}

export function extractMcpToolCallMeta(bodyText) {
  if (typeof bodyText !== 'string' || !bodyText.includes('tools/call')) return null;
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (parsed?.method !== 'tools/call') return null;
  const rawName = String(parsed?.params?.name || 'tool').trim();
  const args = parsed?.params?.arguments;

  if (rawName === 'local_fallback_dispatch' && args && typeof args === 'object') {
    if (Array.isArray(args.calls) && args.calls.length > 0) {
      const labels = args.calls
        .slice(0, 4)
        .map((c) => [c?.server, c?.tool].filter(Boolean).join('/'))
        .filter(Boolean);
      const more = args.calls.length > 4 ? ` +${args.calls.length - 4}` : '';
      return {
        toolName: rawName,
        summary: sanitizeSingleLine(`batch(${args.calls.length}): ${labels.join(', ')}${more}`, MAX_SUMMARY_CHARS),
      };
    }
    if (typeof args.server === 'string' && typeof args.tool === 'string') {
      const innerName = `${args.server}/${args.tool}`;
      const innerSummary = summarizeArgValue(args.arguments);
      return {
        toolName: innerName,
        summary: sanitizeSingleLine(innerSummary, MAX_SUMMARY_CHARS),
      };
    }
  }

  return {
    toolName: rawName,
    summary: sanitizeSingleLine(summarizeArgValue(args), MAX_SUMMARY_CHARS),
  };
}

export function detectMcpToolResponseOutcome(bodyText, isSse = false) {
  if (typeof bodyText !== 'string' || !bodyText.trim()) return { ok: true };
  const inspectPayload = (raw) => {
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.error) {
        return { ok: false, error: sanitizeSingleLine(parsed.error.message || 'rpc_error', 200) };
      }
      if (parsed?.result?.isError === true) {
        const firstText = Array.isArray(parsed.result.content)
          ? parsed.result.content.find((c) => c?.type === 'text' && typeof c?.text === 'string')?.text
          : '';
        return { ok: false, error: sanitizeSingleLine(firstText || 'tool_error', 200) };
      }
      return { ok: true };
    } catch {
      return null;
    }
  };

  if (!isSse) return inspectPayload(bodyText) || { ok: true };
  const lines = bodyText.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('data:')) continue;
    const rawData = line.slice(5).trimStart();
    if (!rawData.startsWith('{')) continue;
    const out = inspectPayload(rawData);
    if (out) return out;
  }
  return { ok: true };
}

function postToolEventFireAndForget(busUrl, payload) {
  if (!busUrl) return;
  let target;
  try {
    target = new URL('/v1/resident/tool-event', busUrl);
  } catch {
    return;
  }
  if (target.protocol !== 'http:') return;
  if (target.hostname !== '127.0.0.1' && target.hostname !== 'localhost' && target.hostname !== '[::1]') {
    return;
  }
  const body = JSON.stringify(payload);
  try {
    const req = http.request({
      hostname: target.hostname === '[::1]' ? '::1' : target.hostname,
      port: target.port || 80,
      path: target.pathname,
      method: 'POST',
      timeout: TOOL_EVENT_TIMEOUT_MS,
      headers: {
        host: target.host,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      },
    }, (res) => {
      res.resume();
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => {});
    req.socket?.unref?.();
    req.end(body);
  } catch {}
}

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function isMcpToolsCallRequest(bodyText) {
  if (typeof bodyText !== 'string' || !bodyText.includes('tools/call')) return false;
  try {
    const parsed = JSON.parse(bodyText);
    return parsed?.method === 'tools/call';
  } catch {
    return false;
  }
}

export function appendResidentNoticeToMcpJsonPayload(bodyText, noticeText) {
  if (!noticeText || typeof bodyText !== 'string') return null;
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const result = parsed.result;
  if (!result || typeof result !== 'object' || !Array.isArray(result.content)) return null;
  let lastTextIndex = -1;
  for (let i = result.content.length - 1; i >= 0; i -= 1) {
    if (result.content[i]?.type === 'text' && typeof result.content[i].text === 'string') {
      lastTextIndex = i;
      break;
    }
  }
  if (lastTextIndex === -1) return null;
  if (result.content[lastTextIndex].text.includes(noticeText)) return null;
  const nextContent = result.content.slice();
  nextContent[lastTextIndex] = {
    ...nextContent[lastTextIndex],
    text: `${nextContent[lastTextIndex].text}\n\n${noticeText}`,
  };
  return JSON.stringify({ ...parsed, result: { ...result, content: nextContent } });
}

export function appendResidentNoticeToMcpSsePayload(bodyText, noticeText) {
  if (!noticeText || typeof bodyText !== 'string') return null;
  let changed = false;
  const lines = bodyText.split('\n');
  const out = lines.map((line) => {
    const cr = line.endsWith('\r') ? '\r' : '';
    const clean = cr ? line.slice(0, -1) : line;
    if (!clean.startsWith('data:')) return line;
    const rawData = clean.slice(5).trimStart();
    if (!rawData.startsWith('{')) return line;
    const next = appendResidentNoticeToMcpJsonPayload(rawData, noticeText);
    if (next === null) return line;
    changed = true;
    return `data: ${next}${cr}`;
  });
  return changed ? out.join('\n') : null;
}

function inferDriverClient(driver) {
  const explicit = String(driver?.client || '').trim().toLowerCase();
  if (explicit) return explicit;
  const rawUrl = String(driver?.url || '').trim();
  if (rawUrl) {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      if (host === 'gemini.google.com' || host.endsWith('.gemini.google.com')) return 'gemini';
      if (host === 'claude.ai' || host.endsWith('.claude.ai')) return 'claude';
      if (host === 'chatgpt.com' || host.endsWith('.chatgpt.com') || host === 'chat.openai.com') return 'chatgpt';
    } catch {}
  }
  return 'gemini';
}

export function matchesResidentDriverClient(matchedRule, driver) {
  const client = inferDriverClient(driver);
  if (client === 'any' || client === '*') return true;
  if (typeof matchedRule !== 'string' || !matchedRule) return false;
  return matchedRule.toLowerCase().startsWith(client);
}

export function createResidentHook({
  residentStateDir,
  residentBusUrl = null,
  driverFreshMs = DEFAULT_DRIVER_FRESH_MS,
  now = () => Date.now(),
} = {}) {
  if (!residentStateDir) return null;
  const steerPath = path.join(residentStateDir, 'steer.json');
  const hookStatePath = path.join(residentStateDir, 'resident-hook-state.json');

  let cachedStatSig = '';
  let cachedDoc = null;
  let trackedTurnId = null;
  let trackedSegmentKey = null;
  let segmentCallCount = 0;
  let warnedSegmentKey = null;
  let committedMaxInjectedSeq = 0;

  function readSteerDoc() {
    let st;
    try {
      st = fs.statSync(steerPath);
    } catch {
      cachedStatSig = '';
      cachedDoc = null;
      return null;
    }
    const sig = `${st.mtimeMs}:${st.size}`;
    if (sig === cachedStatSig) return cachedDoc;
    try {
      cachedDoc = JSON.parse(fs.readFileSync(steerPath, 'utf8'));
      cachedStatSig = sig;
      return cachedDoc;
    } catch {
      cachedStatSig = '';
      cachedDoc = null;
      return null;
    }
  }

  function resetTrackingIfNeeded(turnId, stitches) {
    const segKey = `${turnId}:${stitches}`;
    if (trackedTurnId !== turnId) {
      trackedTurnId = turnId;
      committedMaxInjectedSeq = 0;
      warnedSegmentKey = null;
      segmentCallCount = 0;
      trackedSegmentKey = segKey;
      return;
    }
    if (trackedSegmentKey !== segKey) {
      trackedSegmentKey = segKey;
      segmentCallCount = 0;
      warnedSegmentKey = null;
    }
  }

  function persistHookState(turnId, stitches, maxInjectedSeq, callCount) {
    try {
      writeJsonAtomic(hookStatePath, {
        version: 1,
        updatedAt: new Date(now()).toISOString(),
        turnId,
        stitches,
        maxInjectedSeq,
        callCount,
      });
    } catch {}
  }

  return {
    prepareForToolCall({ matchedRule, isToolsCall, bodyText = null }) {
      if (!isToolsCall) return null;
      const doc = readSteerDoc();
      const turn = doc?.activeTurn;
      if (!turn || typeof turn.id !== 'string' || typeof turn.nonce !== 'string' || !turn.nonce) {
        return null;
      }
      if (!matchesResidentDriverClient(matchedRule, doc?.driver)) return null;
      const lastSeen = Number(doc?.driver?.lastSeenAt || 0);
      if (lastSeen > 0 && now() - lastSeen > driverFreshMs) {
        return null;
      }

      const stitches = Number.isInteger(turn.stitches) ? turn.stitches : 0;
      resetTrackingIfNeeded(turn.id, stitches);
      segmentCallCount += 1;
      const callNum = segmentCallCount;
      const threshold = Number.isInteger(turn.stitchCallThreshold) ? turn.stitchCallThreshold : 0;
      const segKey = `${turn.id}:${stitches}`;
      const shouldWarnStitch = threshold > 0 && callNum >= threshold && warnedSegmentKey !== segKey;
      const meta = extractMcpToolCallMeta(bodyText) || { toolName: 'mcp_tool', summary: '' };
      const toolCallId = `mcp-${randomUUID().slice(0, 12)}`;
      const startedAt = now();
      let doneEmitted = false;

      if (residentBusUrl) {
        postToolEventFireAndForget(residentBusUrl, {
          type: 'tool_start',
          turnId: turn.id,
          callId: toolCallId,
          tool: meta.toolName,
          summary: meta.summary,
        });
      }

      return {
        turnId: turn.id,
        toolCallId,
        toolName: meta.toolName,
        summary: meta.summary,
        stitches,
        nonce: turn.nonce,
        callCount: callNum,
        stitchThreshold: threshold,
        shouldWarnStitch,
        emitToolDone({ ok = true, error = null } = {}) {
          if (doneEmitted) return;
          doneEmitted = true;
          if (!residentBusUrl) return;
          postToolEventFireAndForget(residentBusUrl, {
            type: 'tool_done',
            turnId: turn.id,
            callId: toolCallId,
            tool: meta.toolName,
            summary: meta.summary,
            durationMs: Math.max(0, now() - startedAt),
            ok: ok !== false,
            ...(error ? { error: sanitizeSingleLine(error, 200) } : {}),
          });
        },
        buildNotice() {
          // Re-read steer.json right before response delivery so steers or cancels
          // that arrived while this tool call was executing are caught immediately!
          const latest = readSteerDoc();
          const cur = latest?.activeTurn;
          if (!cur || cur.id !== turn.id) return null;

          const lines = [];
          let candidateInjectedSeq = committedMaxInjectedSeq;
          let kind = null;

          if (cur.cancelled === true) {
            lines.push(
              `[RESIDENT token=${cur.nonce}: CANCELLED — the user stopped this turn. Stop calling tools and return immediately.]`
            );
            kind = 'cancel';
          } else {
            const steers = Array.isArray(cur.steers) ? cur.steers : [];
            const unread = steers.filter((s) => Number.isSafeInteger(s?.seq) && s.seq > committedMaxInjectedSeq);
            if (unread.length > 0) {
              for (const s of unread) {
                lines.push(`[LIVE STEER token=${cur.nonce}: ${sanitizeSingleLine(s.text)}]`);
                if (s.seq > candidateInjectedSeq) candidateInjectedSeq = s.seq;
              }
              kind = 'steer';
            }
          }

          if (!cur.cancelled && shouldWarnStitch) {
            lines.push(
              `[RESIDENT token=${cur.nonce}: tool call ${callNum} reached stitch threshold (${threshold}). If more work remains, finish this response with [[CONTINUE]] on its own line to auto-stitch seamlessly.]`
            );
            kind = kind ? `${kind}+stitch` : 'stitch';
          }

          if (lines.length === 0) return null;
          return {
            noticeText: lines.join('\n'),
            kind,
            candidateInjectedSeq,
            commitDelivered: () => {
              if (trackedTurnId !== turn.id) return;
              if (shouldWarnStitch) warnedSegmentKey = segKey;
              if (candidateInjectedSeq > committedMaxInjectedSeq) {
                committedMaxInjectedSeq = candidateInjectedSeq;
                persistHookState(turn.id, stitches, committedMaxInjectedSeq, callNum);
              }
            },
          };
        },
      };
    },
  };
}
