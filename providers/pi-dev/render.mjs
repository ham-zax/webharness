import { SCRIPT_READ_ONLY_TOOLS } from './script-limits.mjs';

function appendLines(output, annotations) {
  const base = output ?? '';
  if (annotations.length === 0) return base || 'Command completed.';
  if (!base) return annotations.join('\n');
  return `${base.endsWith('\n') ? base : `${base}\n`}${annotations.join('\n')}`;
}

function jobWaitHint(result) {
  const condition = { kind: 'file_exists', path: result.exit_path, companion_log_path: result.log_path };
  return `Next: wait ${JSON.stringify({ name: `job-${result.job_id}`, condition })}`;
}

// Carriage return is also literal data. Only fold a run of consistently labeled,
// increasing counters with the same unit/total. This is not terminal emulation.
const REDRAW_FRAME = /^((?:progress|downloading|uploading|building|installing)(?:[ \t]+[\p{L}\p{N}_.-]{1,24}){0,3}[ \t:]+)([0-9]{1,9})(?:[ \t]*\/[ \t]*([0-9]{1,9})|%)[ \t]*$/iu;
const MIN_REDRAW_FRAMES = 4;

function countedFrame(frame) {
  const match = REDRAW_FRAME.exec(frame);
  if (!match) return null;
  const count = Number(match[2]);
  const total = match[3] === undefined ? 100 : Number(match[3]);
  if (total < 1 || count > total) return null;
  return { label: match[1], unit: match[3] === undefined ? '%' : '/', count, total };
}

function compactRedrawLine(line) {
  const frames = line.split('\r');
  if (frames.length < MIN_REDRAW_FRAMES) return line;
  const result = [];
  for (let start = 0; start < frames.length;) {
    const first = countedFrame(frames[start]);
    if (!first) {
      result.push(frames[start++]);
      continue;
    }
    let end = start + 1;
    let last = first.count;
    let originalBytes = Buffer.byteLength(frames[start]);
    for (; end < frames.length; end += 1) {
      const next = countedFrame(frames[end]);
      if (!next || next.label !== first.label || next.unit !== first.unit || next.total !== first.total
          || next.count < last) break;
      last = next.count;
      originalBytes += 1 + Buffer.byteLength(frames[end]); // includes the separating CR
    }
    if (end - start >= MIN_REDRAW_FRAMES && last > first.count) {
      const notice = '[' + (end - start - 2) + ' progress redraws omitted from preview]';
      const compact = [frames[start], notice, frames[end - 1]].join('\n');
      if (Buffer.byteLength(compact) < originalBytes) {
        result.push(compact);
        start = end;
        continue;
      }
    }
    while (start < end) result.push(frames[start++]);
  }
  return result.join('\r');
}

function compactRetainedProgress(output) {
  if (typeof output !== 'string' || !output.includes('\r')) return output;
  const lines = output.split('\n');
  return lines.map((line, index) => {
    const crlf = index < lines.length - 1 && line.endsWith('\r');
    return crlf ? compactRedrawLine(line.slice(0, -1)) + '\r' : compactRedrawLine(line);
  }).join('\n');
}

export function renderBashText(result) {
  const annotations = [];
  if (result.promoted) {
    const softLabel = Number.isFinite(result.soft_timeout_seconds)
      ? `${Number(result.soft_timeout_seconds).toFixed(1)}s`
      : `${((result.duration_ms ?? 0) / 1000).toFixed(1)}s`;
    annotations.push(
      `[still running after ${softLabel} · promoted to job ${result.job_id} (pid ${result.pid}, hard cap ${result.hard_timeout_seconds}s)]`,
      `log: ${result.log_path}`,
      `exit: ${result.exit_path}`,
      jobWaitHint(result),
    );
    return appendLines(result.output, annotations);
  }
  if (result.truncated && result.full_output_path) {
    annotations.push(result.spool_truncated
      ? `[truncated · ${result.output_bytes} bytes total · retained output capped · saved on remote host: ${result.full_output_path}]`
      : `[truncated · ${result.output_bytes} bytes total · saved on remote host: ${result.full_output_path}]`);
  }
  let status;
  if (result.timed_out) {
    status = `timed out after ${result.timeout_seconds}s`;
  } else if (result.cancelled) {
    status = 'cancelled';
  } else if (result.exit_code === null) {
    status = 'terminated';
  } else {
    status = `exit ${result.exit_code}`;
  }
  if (Number.isFinite(result.duration_ms)) {
    status += ` · ${(result.duration_ms / 1000).toFixed(1)}s`;
  }
  if (result.timed_out) {
    annotations.push('Hint: keep a fresh label before submitting future finite jobs with just queue-labeled <label> <argv...>. Use terminal_open + dev/wait for interactive work or persistent dev servers (http_ready). Use detach:true + dev/wait if Pueue is unavailable.');
  }
  annotations.push(`[${status}]`);
  // Don't drop data when there is no complete retained spool. In-flight previews
  // use the unchanged promoted path above; raw spools and read/wait are untouched.
  const preview = result.truncated && result.full_output_path && result.spool_truncated === false
    ? compactRetainedProgress(result.output)
    : result.output;
  return appendLines(preview, annotations);
}

export function renderScriptText(result) {
  const lines = [];
  const parts = [
    result.status === 'completed' ? 'Script completed' : 'Script failed',
    `${(result.duration_ms / 1000).toFixed(1)}s`,
  ];
  // The call list also records attempts the schema rejected before dispatch, so the
  // header counts those records instead of the dispatched-call budget. Otherwise a
  // script whose every call was rejected printed no count above a non-empty list.
  const callCount = Array.isArray(result.calls) ? result.calls.length : (result.call_count ?? 0);
  if (callCount > 0) parts.push(`${callCount} ${callCount === 1 ? 'call' : 'calls'}`);
  lines.push(parts.join(' · '));
  if (result.calls.length > 0) {
    lines.push('Calls:');
    for (const call of result.calls) lines.push(`- ${call.name} ${call.status} ${call.duration_ms}ms`);
  }
  if (result.output) lines.push('Output:', result.output);
  if (result.status === 'failed') {
    const label = result.error_kind === 'script' ? '' : `${result.error_kind}: `;
    lines.push('Script error:', `${label}${result.error_message}`);
  }
  // Only a dispatched mutating call can leave an effect behind; a read-only script
  // has nothing to roll back, so the warning would be noise.
  if (result.calls.some(call => !SCRIPT_READ_ONLY_TOOLS.has(call.name))) {
    lines.push('completed calls are not rolled back');
  }
  return lines.join('\n');
}

export function renderEditText(relativePath, diff) {
  return diff ? `${relativePath}\n${diff}` : `Updated ${relativePath}`;
}

/** Added and removed line counts from a Pi unified diff (+/- prefixed lines). */
export function countDiffLines(diff) {
  let added = 0;
  let removed = 0;
  for (const line of String(diff ?? '').split('\n')) {
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

/** Quiet default for edit: confirms what changed and how much, without echoing the diff. */
export function renderEditSummary(relativePath, diff) {
  const { added, removed } = countDiffLines(diff);
  return `M ${relativePath} (+${added} -${removed})`;
}


const COMPACT_EDIT_MAX_BYTES = 1024;
const COMPACT_EDIT_MAX_CHANGED_LINES = 12;
const COMPACT_EDIT_HEADING = '\nChanged lines:\n';

/** Opt-in, changed-lines-only preview. Never store this in the operation receipt. */
export function renderCompactEditText(targets) {
  const summary = targets.map(target => renderEditSummary(target.path, target.diff)).join('\n');
  const omitted = reason => summary + '\n[compact diff omitted: ' + reason + '; use read on the affected paths, limited to relevant lines if known]';
  if (targets.length !== 1) return omitted('multiple files');
  const diff = targets[0].diff ?? '';
  const changed = [];
  let bytes = Buffer.byteLength(COMPACT_EDIT_HEADING);
  for (let start = 0; start < diff.length;) {
    const newline = diff.indexOf('\n', start);
    const end = newline === -1 ? diff.length : newline;
    if (diff[start] === '+' || diff[start] === '-') {
      const separatorBytes = changed.length === 0 ? 0 : 1;
      if (changed.length >= COMPACT_EDIT_MAX_CHANGED_LINES
          || end - start + separatorBytes > COMPACT_EDIT_MAX_BYTES - bytes) return omitted('preview limit');
      const line = diff.slice(start, end);
      bytes += Buffer.byteLength(line) + separatorBytes;
      if (bytes > COMPACT_EDIT_MAX_BYTES) return omitted('preview limit');
      changed.push(line);
    }
    start = end + 1;
  }
  return changed.length ? summary + COMPACT_EDIT_HEADING + changed.join('\n') : summary;
}

export function renderEditPartial({ applied = [], failed = [], uncertain = [], unattempted = [], reason } = {}) {
  const lines = ['EDIT_PARTIAL'];
  if (applied.length) lines.push(`applied: ${applied.join(', ')}`);
  if (reason) lines.push(`reason: ${reason}`);
  for (const item of failed) lines.push(`failed: ${item.path}: ${item.message}`);
  for (const item of uncertain) lines.push(`uncertain: ${item.path}: ${item.message}`);
  if (unattempted.length) lines.push(`unattempted: ${unattempted.join(', ')}`);
  return lines.join('\n');
}

export function renderDetachedText(result) {
  return [
    `Started job ${result.job_id} (pid ${result.pid}) in ${result.cwd}`,
    `log: ${result.log_path}`,
    `exit: ${result.exit_path} (appears with the exit code when the job ends)`,
    jobWaitHint(result),
  ].join('\n');
}

export function renderWriteText(relativePath, { replaced = false, bytes_written, sha256, operation_id } = {}) {
  const lines = [`${replaced ? 'Replaced' : 'Created'} ${relativePath}`];
  if (bytes_written !== undefined) lines.push(`bytes_written: ${bytes_written}`, `sha256: ${sha256}`, `operation_id: ${operation_id}`);
  return lines.join('\n');
}

export function renderImportFileText(result) {
  const lines = [`Imported ${result.path}`];
  if (result.host) lines.push(`host: ${result.host}`);
  lines.push(`size: ${result.size} bytes`, `sha256: ${result.sha256}`);
  return lines.join('\n');
}

export function renderReviewChangesText(result) {
  const { summary } = result;
  const revLabel = result.rev ? ` [${result.rev}]` : '';
  const lines = [
    `${summary.files} changed ${summary.files === 1 ? 'file' : 'files'}${revLabel} (+${summary.trackedAdditions} -${summary.trackedRemovals} tracked lines${summary.untracked ? `, ${summary.untracked} untracked` : ''})`,
  ];
  for (const file of result.files) {
    const rename = file.previousPath ? ` <- ${file.previousPath}` : '';
    const stats = file.status === '??' ? '' : ` +${file.additions} -${file.removals}`;
    lines.push(`${file.status} ${file.path}${rename}${stats}`);
  }
  if (result.patch) lines.push('', '--- patch ---', result.patch);
  if (result.patchTruncated) lines.push('', '[patch truncated; narrow with paths=[...]]');
  return lines.join('\n');
}

function fileOpLabel(operation) {
  return operation.kind === 'move'
    ? `move ${operation.path} -> ${operation.to}`
    : `delete ${operation.path}`;
}

export function renderFileOpsText(result) {
  return result.operations.map(operation => operation.kind === 'move'
    ? `R ${operation.path} -> ${operation.to}`
    : `D ${operation.path}`
  ).join('\n');
}

export function renderFileOpsPartial({ completed = [], failed = [], uncertain = [], unattempted = [], reason } = {}) {
  const lines = ['FILE_OPS_PARTIAL'];
  if (completed.length) lines.push(`completed: ${completed.map(fileOpLabel).join(', ')}`);
  if (reason) lines.push(`reason: ${reason}`);
  for (const item of failed) lines.push(`failed: ${fileOpLabel(item)}: ${item.message}`);
  for (const item of uncertain) {
    const sideEffects = item.sideEffects && Object.keys(item.sideEffects).length
      ? ` [${Object.entries(item.sideEffects).map(([key, value]) => `${key}=${value}`).join(', ')}]`
      : '';
    lines.push(`uncertain: ${fileOpLabel(item)}: ${item.message}${sideEffects}`);
  }
  if (unattempted.length) lines.push(`unattempted: ${unattempted.map(fileOpLabel).join(', ')}`);
  return lines.join('\n');
}

function listEntryLine(entry) {
  const name = entry.name.replace(/[\u0000-\u001f\u007f]/g, '?');
  if (entry.kind === 'file' && Number.isFinite(entry.bytes)) {
    return `file ${name} ${entry.bytes}B`;
  }
  return `${entry.kind} ${name}`;
}

export function renderListDirectoryText(result) {
  const unknownTotal = result.truncated && result.totalKnown === false;
  const lines = [
    `dir: ${result.path}`,
    `entries: ${unknownTotal ? `${result.entries.length}+` : result.total}`,
  ];
  if (result.entries.length > 0) lines.push(...result.entries.map(listEntryLine));
  else lines.push('[empty directory]');
  if (result.entries.some(entry => entry.kind === 'link')) {
    lines.push('[symlinks are listed and not followed]');
  }
  if (result.skippedVendor) {
    lines.push('[vendor/.git directories not expanded; set include_vendor=true or list directly]');
  }
  if (result.truncated) {
    lines.push(unknownTotal
      ? `[truncated · more than ${result.limit} entries · raise limit above ${result.limit} or list a subdirectory]`
      : `[truncated · ${result.total} entries total · raise limit above ${result.limit} or list a subdirectory]`);
  }
  return lines.join('\n');
}

export function renderSearchText(result) {
  if (!result.matches || result.matches.length === 0) {
    return 'No matches.';
  }
  const footer = result.truncated
    ? `[showing ${result.matches.length} matches (capped at ${result.maxResults}) · narrow pattern, path, or globs]`
    : `[${result.matches.length} ${result.matches.length === 1 ? 'match' : 'matches'}]`;
  return `${result.matches.join('\n')}\n${footer}`;
}
