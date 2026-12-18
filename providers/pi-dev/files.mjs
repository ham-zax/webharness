import fs from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { currentCall, markMutation } from './call-diagnostics.mjs';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import {
  generateDiffString,
  truncateHead
} from '@earendil-works/pi-coding-agent';
import {
  canonicalDefaultCwd,
  canonicalWorkspaceRoot,
  createParents,
  isWithin,
  resolveExistingWorkspacePath,
  resolveNewWorkspacePath,
  resolveWorkspaceEntry,
  resolveUserPath
} from './boundary.mjs';
import { suggestNearestSibling } from './path-hints.mjs';
import { withMutationPath, withMutationPaths } from './mutation-coordinator.mjs';
import { readGitFileAtRev, readSymbol, validateSingleRev, validateSymbolName } from './git-symbol-read.mjs';

function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function normalizedLineEndingView(text) {
  const sourceOffsets = [];
  let normalized = '';
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\r' && text[index + 1] === '\n') {
      normalized += '\n';
      sourceOffsets.push(index);
      index += 1;
    } else if (text[index] === '\r') {
      normalized += '\n';
      sourceOffsets.push(index);
    } else {
      normalized += text[index];
      sourceOffsets.push(index);
    }
  }
  sourceOffsets.push(text.length);
  return { content: normalized, sourceOffsets };
}

function normalizeExactText(text) {
  return normalizeLineEndings(text.startsWith('\uFEFF') ? text.slice(1) : text);
}

function normalizeTolerantCharacters(text) {
  return text
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');
}

function normalizeTolerantText(text) {
  return text
    .split('\n')
    .map(line => normalizeTolerantCharacters(line.trimEnd()))
    .join('\n');
}

function tolerantMatchView(text) {
  const sourceOffsets = [];
  let sourceLineStart = 0;
  const lines = text.split('\n');
  const normalizedLines = lines.map((line, lineIndex) => {
    const trimmedLine = line.trimEnd();
    for (let index = 0; index < trimmedLine.length; index += 1) {
      sourceOffsets.push(sourceLineStart + index);
    }
    sourceLineStart += line.length;
    if (lineIndex < lines.length - 1) {
      sourceOffsets.push(sourceLineStart);
      sourceLineStart += 1;
    }
    return normalizeTolerantCharacters(trimmedLine);
  });
  return { content: normalizedLines.join('\n'), sourceOffsets };
}

function occurrenceMatch(content, needle) {
  if (!needle) return { count: 0, index: -1 };
  let count = 0;
  let firstIndex = -1;
  let from = 0;
  while (true) {
    const index = content.indexOf(needle, from);
    if (index === -1) return { count, index: firstIndex };
    if (count === 0) firstIndex = index;
    count += 1;
    from = index + 1;
  }
}

function exactOccurrenceCount(content, needle) {
  return occurrenceMatch(content, needle).count;
}

function decodeValidUtf8(buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw new Error('edit target must be valid UTF-8 text');
  }
}

function validateExactEdits(buffer, edits) {
  const content = normalizeExactText(decodeValidUtf8(buffer));
  for (let i = 0; i < edits.length; i += 1) {
    const oldText = normalizeExactText(edits[i].oldText);
    if (!oldText) throw new Error(`edits[${i}].oldText must not be empty`);
    const count = exactOccurrenceCount(content, oldText);
    if (count === 0) throw new Error(`edits[${i}] exact text was not found; fuzzy matching is disabled`);
    if (count > 1) throw new Error(`edits[${i}] exact text is not unique (${count} occurrences)`);
  }
}

function matchedLineRange(content, index, length) {
  const start = content.slice(0, index).split('\n').length - 1;
  const end = content.slice(0, index + length - 1).split('\n').length;
  return { start, end };
}

const ANCHOR_MAX_CONTENT_BYTES = 512 * 1024;
const ANCHOR_MIN_SCORE = 0.35;
const ANCHOR_SNIPPET_MAX_LINES = 10;
const ANCHOR_SNIPPET_MAX_CHARS = 800;
const ANCHOR_CANDIDATE_LIMIT = 200;

function bigramSet(text) {
  const compact = text.replace(/\s+/g, ' ').trim().toLowerCase();
  const grams = new Set();
  if (compact.length === 1) grams.add(compact);
  for (let index = 0; index < compact.length - 1; index += 1) {
    grams.add(compact.slice(index, index + 2));
  }
  return grams;
}

function bigramSimilarity(left, right) {
  if (left.size === 0 && right.size === 0) return 1;
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const gram of left) {
    if (right.has(gram)) shared += 1;
  }
  return (2 * shared) / (left.size + right.size);
}

function anchorWords(text) {
  return new Set(text.toLowerCase().match(/[A-Za-z0-9_$]{3,}/g) ?? []);
}

// Recovery hint for a missed anchor: the closest numbered window of the file, or null when
// no window is similar enough to be useful.
function findClosestAnchorSnippet(content, oldText) {
  if (Buffer.byteLength(content, 'utf8') > ANCHOR_MAX_CONTENT_BYTES) return null;
  const oldLines = normalizeLineEndings(oldText).split('\n');
  const needleLines = oldLines.map(line => line.trim()).filter(Boolean);
  if (needleLines.length === 0) return null;
  const anchorLine = needleLines.reduce(
    (longest, line) => (line.length > longest.length ? line : longest),
    ''
  );
  const anchorIndex = Math.max(0, oldLines.findIndex(line => line.trim() === anchorLine));
  const needleGrams = bigramSet(needleLines.join('\n').slice(0, ANCHOR_SNIPPET_MAX_CHARS * 2));
  const needleWords = anchorWords(anchorLine);
  const contentLines = content.split('\n');
  const windowSize = oldLines.length;

  const candidates = [];
  for (let index = 0; index < contentLines.length; index += 1) {
    const line = contentLines[index].trim();
    if (!line) continue;
    let related = false;
    for (const word of anchorWords(line)) {
      if (needleWords.has(word)) {
        related = true;
        break;
      }
    }
    if (!related && anchorLine.length >= 8) {
      const probe = anchorLine.slice(0, Math.min(anchorLine.length, 40));
      related = line.includes(probe) || probe.includes(line.slice(0, 40));
    }
    if (related) candidates.push(index);
    if (candidates.length >= ANCHOR_CANDIDATE_LIMIT) break;
  }
  if (candidates.length === 0) {
    const anchorGrams = bigramSet(anchorLine.slice(0, 200));
    for (let index = 0; index < contentLines.length; index += 1) {
      if (candidates.length >= ANCHOR_CANDIDATE_LIMIT) break;
      const line = contentLines[index].trim();
      if (!line) continue;
      if (bigramSimilarity(bigramSet(line.slice(0, 200)), anchorGrams) >= 0.5) candidates.push(index);
    }
  }
  if (candidates.length === 0) return null;

  let best = null;
  for (const candidate of candidates) {
    const start = Math.max(0, candidate - anchorIndex);
    const windowText = contentLines
      .slice(start, start + windowSize)
      .map(line => line.trim())
      .join('\n')
      .slice(0, ANCHOR_SNIPPET_MAX_CHARS * 2);
    const score = bigramSimilarity(bigramSet(windowText), needleGrams);
    if (best === null || score > best.score) best = { start, score };
  }
  if (best === null || best.score < ANCHOR_MIN_SCORE) return null;

  const snippetLines = [];
  let chars = 0;
  for (
    let index = best.start;
    index < contentLines.length && snippetLines.length < ANCHOR_SNIPPET_MAX_LINES;
    index += 1
  ) {
    const prefix = `  L${index + 1}: `;
    const room = ANCHOR_SNIPPET_MAX_CHARS - chars - prefix.length;
    if (room <= 0) break;
    const line = contentLines[index];
    const text = line.length > room ? line.slice(0, room) : line;
    snippetLines.push(`${prefix}${text}`);
    chars += prefix.length + text.length + 1;
  }
  if (snippetLines.length === 0) return null;
  const startLine = best.start + 1;
  const endLine = best.start + snippetLines.length;
  return `\nClosest match in file (lines ${startLine}-${endLine}):\n${snippetLines.join('\n')}`;
}

const DUPLICATE_MAX_OCCURRENCES = 5;
const DUPLICATE_LINE_MAX_CHARS = 100;
const DUPLICATE_TOTAL_MAX_CHARS = 600;

function formatDuplicateLocations(content, needle) {
  const ranges = [];
  const contextLines = [];
  const contentLines = content.split('\n');
  let offset = 0;
  let totalChars = 0;
  while (ranges.length < DUPLICATE_MAX_OCCURRENCES) {
    const idx = content.indexOf(needle, offset);
    if (idx === -1) break;
    const range = matchedLineRange(content, idx, needle.length);
    const startLine = range.start + 1;
    const endLine = range.end;
    ranges.push(`L${startLine}-L${endLine}`);
    const ctxIdx = range.start > 0 ? range.start - 1 : range.start;
    const rawLine = (contentLines[ctxIdx] ?? '').trim();
    const trimmed = rawLine.length > DUPLICATE_LINE_MAX_CHARS
      ? `${rawLine.slice(0, DUPLICATE_LINE_MAX_CHARS - 1)}…`
      : rawLine;
    const formatted = `  L${ctxIdx + 1}: ${trimmed}`;
    if (totalChars + formatted.length + 1 <= DUPLICATE_TOTAL_MAX_CHARS) {
      contextLines.push(formatted);
      totalChars += formatted.length + 1;
    }
    offset = idx + Math.max(1, needle.length);
  }
  if (ranges.length === 0) return '';
  const suffix = contextLines.length > 0
    ? `. Include surrounding lines to disambiguate:\n${contextLines.join('\n')}`
    : '';
  return { rangesText: ranges.join(', '), suffix };
}

function computeLineStarts(content) {
  const starts = [0];
  let idx = content.indexOf('\n');
  while (idx !== -1) {
    starts.push(idx + 1);
    idx = content.indexOf('\n', idx + 1);
  }
  return starts;
}

function resolveLineWindow(content, lineStarts, startLine, endLine, editIndex) {
  const lineCount = lineStarts.length;
  if (startLine === undefined && endLine === undefined) {
    return { start: 0, end: content.length, scoped: false, label: '' };
  }
  const first = startLine ?? 1;
  const last = endLine ?? lineCount;
  if (!Number.isInteger(first) || first < 1) {
    throw new Error(`edits[${editIndex}].start_line must be a positive integer`);
  }
  if (!Number.isInteger(last) || last < 1) {
    throw new Error(`edits[${editIndex}].end_line must be a positive integer`);
  }
  if (first > last) {
    throw new Error(`edits[${editIndex}] start_line (${first}) must be <= end_line (${last})`);
  }
  if (first > lineCount) {
    throw new Error(`edits[${editIndex}] start_line (${first}) exceeds file length (${lineCount} lines)`);
  }
  const clampedLast = Math.min(last, lineCount);
  const start = lineStarts[first - 1];
  const end = clampedLast < lineCount ? lineStarts[clampedLast] : content.length;
  return { start, end, scoped: true, label: ` in L${first}-L${clampedLast}` };
}

function findOccurrencesInWindow(content, needle, rangeStart, rangeEnd, nonOverlapping) {
  if (!needle) return [];
  const indices = [];
  let from = rangeStart;
  while (from <= rangeEnd - needle.length) {
    const index = content.indexOf(needle, from);
    if (index === -1 || index + needle.length > rangeEnd) break;
    indices.push(index);
    from = nonOverlapping ? index + needle.length : index + 1;
  }
  return indices;
}

const EDIT_PREFLIGHT_MAX_ERRORS = 16;
const EDIT_PREFLIGHT_MAX_CHARS = 8192;

function classifyEdits(content, edits, path, sourceOffsets = null) {
  const tolerantView = tolerantMatchView(content);
  const tolerantContent = tolerantView.content;
  const contentLineStarts = computeLineStarts(content);
  const tolerantLineStarts = computeLineStarts(tolerantContent);
  const mapSourceOffset = index => sourceOffsets ? sourceOffsets[index] : index;
  const matches = [];
  const errors = [];

  for (let editIndex = 0; editIndex < edits.length; editIndex += 1) {
    const edit = edits[editIndex];
    const oldText = normalizeLineEndings(edit.oldText);
    const newText = normalizeLineEndings(edit.newText);
    const replaceAll = edit.replace_all === true;
    if (!oldText) {
      errors.push(`edits[${editIndex}].oldText must not be empty`);
      continue;
    }

    let exactWindow;
    try {
      exactWindow = resolveLineWindow(content, contentLineStarts, edit.start_line, edit.end_line, editIndex);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    const exactIndices = findOccurrencesInWindow(content, oldText, exactWindow.start, exactWindow.end, replaceAll);
    if (!replaceAll && exactIndices.length > 1) {
      const scopedContent = exactWindow.scoped ? content.slice(exactWindow.start, exactWindow.end) : content;
      const dupes = formatDuplicateLocations(scopedContent, oldText);
      const detail = dupes && !exactWindow.scoped ? `: ${dupes.rangesText})${dupes.suffix}` : ')';
      errors.push(`edits[${editIndex}] exact text is not unique${exactWindow.label} (${exactIndices.length} occurrences${detail}`);
      continue;
    }
    if (exactIndices.length >= 1) {
      for (const normalizedIndex of exactIndices) {
        const normalizedEnd = normalizedIndex + oldText.length;
        const index = mapSourceOffset(normalizedIndex);
        const end = mapSourceOffset(normalizedEnd);
        matches.push({
          kind: 'exact', editIndex, index, length: end - index, newText,
          lines: matchedLineRange(content, normalizedIndex, oldText.length)
        });
      }
      continue;
    }

    const tolerantOldText = normalizeTolerantText(oldText);
    let tolerantWindow;
    try {
      tolerantWindow = resolveLineWindow(tolerantContent, tolerantLineStarts, edit.start_line, edit.end_line, editIndex);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    const tolerantIndices = findOccurrencesInWindow(
      tolerantContent,
      tolerantOldText,
      tolerantWindow.start,
      tolerantWindow.end,
      replaceAll
    );
    if (tolerantIndices.length === 0) {
      const hint = findClosestAnchorSnippet(content, oldText);
      errors.push(
        `edits[${editIndex}] text was not found${exactWindow.label}, including tolerant normalization${hint ?? ''}`
      );
      continue;
    }
    if (!replaceAll && tolerantIndices.length > 1) {
      const scopedTolerant = tolerantWindow.scoped ? tolerantContent.slice(tolerantWindow.start, tolerantWindow.end) : tolerantContent;
      const dupes = formatDuplicateLocations(scopedTolerant, tolerantOldText);
      const detail = dupes && !tolerantWindow.scoped ? `: ${dupes.rangesText})${dupes.suffix}` : ')';
      errors.push(`edits[${editIndex}] tolerant text is not unique${tolerantWindow.label} (${tolerantIndices.length} occurrences${detail}`);
      continue;
    }
    for (const normalizedIndex of tolerantIndices) {
      const normalizedEnd = normalizedIndex + tolerantOldText.length;
      const contentIndex = tolerantView.sourceOffsets[normalizedIndex];
      const contentEnd = tolerantView.sourceOffsets[normalizedEnd - 1] + 1;
      const index = mapSourceOffset(contentIndex);
      const end = mapSourceOffset(contentEnd);
      matches.push({
        kind: 'tolerant', editIndex, index, length: end - index, newText,
        lines: matchedLineRange(tolerantContent, normalizedIndex, tolerantOldText.length)
      });
    }
  }

  const reportedPairs = new Set();
  const exact = matches.filter(match => match.kind === 'exact').sort((a, b) => a.index - b.index);
  for (let index = 1; index < exact.length; index += 1) {
    const previous = exact[index - 1];
    const current = exact[index];
    if (previous.index + previous.length > current.index) {
      const pairKey = `e:${previous.editIndex}:${current.editIndex}`;
      if (!reportedPairs.has(pairKey)) {
        reportedPairs.add(pairKey);
        errors.push(`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}`);
      }
    }
  }

  const tolerant = matches.filter(match => match.kind === 'tolerant').sort((a, b) => a.index - b.index);
  for (let index = 1; index < tolerant.length; index += 1) {
    const previous = tolerant[index - 1];
    const current = tolerant[index];
    if (previous.index + previous.length > current.index) {
      const pairKey = `t:${previous.editIndex}:${current.editIndex}`;
      if (!reportedPairs.has(pairKey)) {
        reportedPairs.add(pairKey);
        errors.push(`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}`);
      }
    }
  }
  for (const exactMatch of exact) {
    for (const tolerantMatch of tolerant) {
      if (exactMatch.lines.start < tolerantMatch.lines.end && tolerantMatch.lines.start < exactMatch.lines.end) {
        const pairKey = `s:${exactMatch.editIndex}:${tolerantMatch.editIndex}`;
        if (!reportedPairs.has(pairKey)) {
          reportedPairs.add(pairKey);
          errors.push(
            `edits[${exactMatch.editIndex}] and edits[${tolerantMatch.editIndex}] share lines across exact and tolerant matching; merge them into one edit`
          );
        }
      }
    }
  }
  return { exact, tolerant, errors };
}

function buildEditPreflightError(failures) {
  const ordered = [...failures].sort((a, b) => a.targetIndex - b.targetIndex);
  if (ordered.length === 1) {
    return ordered[0].rawError ?? new Error(ordered[0].message);
  }
  const fileCount = new Set(ordered.map(item => item.path)).size;
  const header = `EDIT_PREFLIGHT_FAILED (${ordered.length} errors across ${fileCount} ${fileCount === 1 ? 'file' : 'files'}; no files modified):`;
  const lines = [header];
  let chars = header.length;
  let included = 0;
  for (const item of ordered) {
    if (included >= EDIT_PREFLIGHT_MAX_ERRORS) break;
    const entry = `- ${item.path}: ${item.message.replace(/\n/g, '\n  ')}`;
    if (included > 0 && chars + entry.length + 1 > EDIT_PREFLIGHT_MAX_CHARS) break;
    lines.push(entry);
    chars += entry.length + 1;
    included += 1;
  }
  const omitted = ordered.length - included;
  if (omitted > 0) {
    lines.push(`... (+${omitted} more preflight ${omitted === 1 ? 'error' : 'errors'} omitted)`);
  }
  const error = new Error(lines.join('\n'));
  error.code = 'EDIT_PREFLIGHT_FAILED';
  return error;
}

function applyMatchedEdits(content, matches) {
  const replacements = [...matches.exact, ...matches.tolerant].map(match => {
    const end = match.index + match.length;
    return {
      start: match.index,
      end,
      newText: restoreReplacementLineEndings(match.newText, content.slice(match.index, end))
    };
  });
  replacements.sort((a, b) => a.start - b.start);
  let result = content;
  for (let index = replacements.length - 1; index >= 0; index -= 1) {
    const replacement = replacements[index];
    result = result.slice(0, replacement.start) + replacement.newText + result.slice(replacement.end);
  }
  return result;
}

function restoreReplacementLineEndings(text, source) {
  const sourceLineEndings = source.match(/\r\n|\r|\n/g) ?? [];
  let index = 0;
  return text.replace(/\n/g, () => sourceLineEndings[index++] ?? sourceLineEndings.at(-1) ?? '\n');
}

function modelFacingPathMessage(error, absolutePath, relativePath) {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(absolutePath).join(relativePath);
}

function modelFacingPathError(error, absolutePath, relativePath) {
  const sanitized = modelFacingPathMessage(error, absolutePath, relativePath);
  const wrapped = new Error(sanitized);
  if (error && typeof error === 'object' && 'code' in error) wrapped.code = error.code;
  return wrapped;
}

export function createStrictEditOperations(edits, signal) {
  let snapshot = null;
  let snapshotPath = null;
  return {
    access: absolutePath => fs.access(absolutePath, constants.R_OK | constants.W_OK),
    readFile: async absolutePath => {
      const buffer = await fs.readFile(absolutePath);
      validateExactEdits(buffer, edits);
      snapshot = Buffer.from(buffer);
      snapshotPath = absolutePath;
      return buffer;
    },
    writeFile: async (absolutePath, content) => {
      if (!snapshot || snapshotPath !== absolutePath) throw new Error('edit snapshot is missing');
      await withMutationPath(absolutePath, async () => {
        const current = await fs.readFile(absolutePath);
        if (!current.equals(snapshot)) throw new Error('file changed during edit; reread and reconcile');
        await fs.writeFile(absolutePath, content, 'utf8');
      }, { signal });
    }
  };
}



async function resolveFilePolicy({ pathMode = 'workspace', workspaceRoot, defaultCwd }) {
  if (pathMode === 'workspace') {
    const root = await canonicalWorkspaceRoot(workspaceRoot);
    return { root, pathMode };
  }
  if (pathMode === 'user') {
    const root = await canonicalDefaultCwd(defaultCwd);
    return { root, pathMode };
  }
  throw new Error('MCP_DEV_PATH_MODE must be workspace or user');
}

const OUTLINE_MAX_BYTES = 16384;
const OUTLINE_ENTRY_MAX_CHARS = 140;
const OUTLINE_FALLBACK_LINES = 30;
const READ_TARGETS_MAX = 20;
const READ_BATCH_MAX_BYTES = 32768;

// Structural landmarks. The read outline has no path, so every language rule applies to
// every file; the patterns are narrow enough that cross-language noise stays low.
const OUTLINE_LANDMARK_PATTERNS = [
  /^\s*export\s+/,
  /^\s*(async\s+)?function\s+/,
  /^\s*class\s+/,
  /^\s*(const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(async\s+)?(function\b|\([^)]*\)\s*=>|[A-Za-z0-9_$]+\s*=>)/,
  /^\s{2,4}(async\s+|static\s+|get\s+|set\s+)*[A-Za-z_$][\w$]*\s*\([^;]*\)\s*\{/,
  /^\s*(async\s+)?def\s+/,
  /^\s*[A-Za-z_][A-Za-z0-9_]*\s*\(\)\s*\{/,
  /^\s*function\s+[A-Za-z_]/,
  /^#{1,4}\s+/,
  /^\s*(pub\s+)?(fn|struct|enum|trait|impl|type|interface)\s+/,
];

function isOutlineLandmark(line) {
  return OUTLINE_LANDMARK_PATTERNS.some(pattern => pattern.test(line));
}

function outlineEntryText(line) {
  const trimmed = line.trim();
  return trimmed.length > OUTLINE_ENTRY_MAX_CHARS
    ? trimmed.slice(0, OUTLINE_ENTRY_MAX_CHARS)
    : trimmed;
}

function outlineEntries(text) {
  const lines = text.split('\n');
  const entries = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!isOutlineLandmark(lines[index])) continue;
    entries.push({ line: index + 1, text: outlineEntryText(lines[index]) });
  }
  return entries;
}

function renderOutlineDetail({ text, totalBytes, offset = 1, limit, commitHash = null }) {
  const lines = text.split('\n');
  const allEntries = outlineEntries(text);
  let output;
  let lastLine;
  if (allEntries.length === 0) {
    const windowLimit = Math.min(limit ?? OUTLINE_FALLBACK_LINES, OUTLINE_FALLBACK_LINES);
    const first = Math.max(0, offset - 1);
    const window = lines.slice(first, first + windowLimit);
    const body = window
      .map((line, index) => `L${first + index + 1}: ${outlineEntryText(line)}`)
      .join('\n');
    output = `[outline · ${lines.length} lines · ${totalBytes} bytes · no structural symbols matched; first ${OUTLINE_FALLBACK_LINES} lines:]${body ? `\n${body}` : ''}`;
    lastLine = first + window.length;
  } else {
    const visible = allEntries.filter(entry => entry.line >= offset);
    const selected = limit === undefined ? visible : visible.slice(0, limit);
    const body = selected.map(entry => `L${entry.line}: ${entry.text}`).join('\n');
    output = `[outline · ${lines.length} lines · ${totalBytes} bytes]${body ? `\n${body}` : ''}`;
    lastLine = selected.length > 0 ? selected[selected.length - 1].line : offset - 1;
  }

  const page = truncateHead(output, { maxBytes: OUTLINE_MAX_BYTES });
  if (page.truncated) {
    return {
      text: `${page.content}\n\n[outline truncated at ${OUTLINE_MAX_BYTES} bytes; request a smaller limit.]`,
      continuation: `${commitHash ? `@ ${commitHash} · ` : ''}outline truncated at ${OUTLINE_MAX_BYTES} bytes · request a smaller limit`,
    };
  }
  const hasMore = allEntries.length === 0
    ? lastLine < lines.length
    : allEntries.some(entry => entry.line > lastLine);
  if (hasMore && limit !== undefined) {
    const nextOffset = lastLine + 1;
    const revHint = commitHash ? ` rev="${commitHash}"` : '';
    return {
      text: `${page.content}\n\n[outline continues; use offset=${nextOffset}${revHint} for more symbols.]`,
      continuation: `${commitHash ? `@ ${commitHash} · ` : ''}outline through line ${lastLine} of ${lines.length} · next offset=${nextOffset}`,
    };
  }
  return { text: page.content, continuation: null };
}

function renderOutline(args) {
  return renderOutlineDetail(args).text;
}

// Compact landmark outline: one 1-based entry per structural line, or a bounded plain
// head of the file when no landmark matches.
export function extractOutline(text, totalBytes = Buffer.byteLength(text, 'utf8')) {
  return renderOutline({ text, totalBytes });
}

async function readFilePage({ pathMode, defaultCwd, workspaceRoot, path, tail, raw = false }, signal) {
  const policy = await resolveFilePolicy({ pathMode, workspaceRoot, defaultCwd });
  let target;
  try {
    target = policy.pathMode === 'user'
      ? await resolveUserPath(policy.root, path)
      : await resolveWorkspaceEntry(policy.root, path);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const suggestion = await suggestNearestSibling({ pathMode: policy.pathMode, baseDir: policy.root, requested: path, expectFile: true });
      if (suggestion) {
        const err = new Error(`ENOENT: ${path} does not exist; did you mean ${suggestion}?`);
        err.code = 'ENOENT';
        throw err;
      }
    }
    throw error;
  }
  try {
    if (tail !== undefined) return { tailText: await readTailPage(target, path, tail, signal) };
    if (raw) return { buffer: await readBoundedExactBytes(target, path, policy, signal) };
    requireRegularReadFile(await fs.stat(target), path);
    const buffer = await fs.readFile(target, { signal });
    return { text: decodeReadText(buffer), totalBytes: buffer.length };
  } catch (error) {
    throw modelFacingPathError(error, target, path);
  }
}

function requireRegularReadFile(stat, path) {
  if (stat.isDirectory()) {
    throw new Error(`EISDIR: ${path} is a directory; use list_directory with that path`);
  }
  if (!stat.isFile()) {
    throw new Error(`EINVAL: ${path} is not a regular file; read supports regular text files only`);
  }
}

function decodeReadText(buffer) {
  if (buffer.includes(0)) throw new Error('dev.read supports text files only');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw new Error('dev.read supports UTF-8 text files only');
  }
}

function validateReadPage({ mode, offset, limit, tail, rev, symbol }) {
  if (mode !== 'lines' && mode !== 'outline') {
    throw new Error('INVALID_ARGUMENT: read mode must be lines or outline');
  }
  if (rev !== undefined) validateSingleRev(rev);
  if (symbol !== undefined) {
    validateSymbolName(symbol);
    if (tail !== undefined) {
      throw new Error('INVALID_ARGUMENT: read cannot combine symbol and tail');
    }
    if (offset !== undefined) {
      throw new Error('INVALID_ARGUMENT: read cannot combine symbol and offset');
    }
    if (mode === 'outline') {
      throw new Error('INVALID_ARGUMENT: read symbol is only supported in lines mode');
    }
  }
  if (tail === undefined) return;
  if (!Number.isInteger(tail) || tail < 1) {
    throw new Error('INVALID_ARGUMENT: read tail must be a positive integer');
  }
  if (offset !== undefined) {
    throw new Error('INVALID_ARGUMENT: read cannot combine offset and tail');
  }
  if (limit !== undefined) {
    throw new Error('INVALID_ARGUMENT: read cannot combine limit and tail');
  }
  if (mode === 'outline') {
    throw new Error('INVALID_ARGUMENT: read tail is only supported in lines mode');
  }
}

function renderTailFromText(raw, size, tail, commitHash = null) {
  if (size === 0) return { text: '', continuation: null };
  const rawLines = raw.split('\n');
  if (raw.endsWith('\n')) rawLines.pop();
  const first = Math.max(0, rawLines.length - tail);
  let shown = rawLines.length;
  let bytes = 0;
  const lines = [];
  const budget = commitHash ? READ_PAGE_BYTES - 160 : READ_PAGE_BYTES;
  for (let i = rawLines.length - 1; i >= first; i -= 1) {
    const line = i < rawLines.length - 1 || raw.endsWith('\n') ? rawLines[i].replace(/\r$/, '') : rawLines[i];
    const lineBytes = Buffer.byteLength(line) + (lines.length > 0 ? 1 : 0);
    if (bytes + lineBytes > budget) break;
    lines.push(line);
    bytes += lineBytes;
    shown = i;
  }
  if (!lines.length) {
    return {
      text: `[Line ${rawLines.length} exceeds the ${READ_PAGE_BYTES}-byte read limit; ${size} bytes total. Use exec with rg or a structured extractor for this line.]`,
      continuation: `line ${rawLines.length} exceeds ${READ_PAGE_BYTES}-byte limit`,
    };
  }
  const text = lines.reverse().join('\n');
  const shownStartLine = shown + 1;
  const prevStart = Math.max(1, shownStartLine - tail);
  const prevLimit = shownStartLine - prevStart;
  const revHint = commitHash ? `, rev="${commitHash}"` : '';
  const earlier = prevLimit ? `; use offset=${prevStart}, limit=${prevLimit}${revHint} to read earlier lines` : '';
  return {
    text: `${text}\n\n[tail · showing lines ${shownStartLine}-${rawLines.length} of ${rawLines.length} (${size} bytes total)${earlier}.]`,
    continuation: prevLimit
      ? `${commitHash ? `@ ${commitHash} · ` : ''}tail lines ${shownStartLine}-${rawLines.length} of ${rawLines.length} · earlier offset=${prevStart} limit=${prevLimit}`
      : null,
  };
}

const READ_PAGE_BYTES = 16 * 1024;
const TAIL_SCAN_BYTES = 256 * 1024;
const TAIL_CHUNK_BYTES = 64 * 1024;

async function readTailPage(target, path, tail, signal) {
  const handle = await fs.open(target, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    requireRegularReadFile(stat, path);
    const { size } = stat;
    if (size === 0) return { text: '', continuation: null };
    const scan = Buffer.alloc(Math.min(size, TAIL_SCAN_BYTES));
    let start = scan.length;
    let newlines = 0;
    while (start > 0) {
      throwIfAborted(signal);
      const length = Math.min(start, TAIL_CHUNK_BYTES);
      start -= length;
      const position = size - scan.length + start;
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(scan, start + read, length - read, position + read);
        if (bytesRead === 0) throw new Error('File shrank during tail read; retry');
        read += bytesRead;
      }
      for (const byte of scan.subarray(start, start + length)) {
        if (byte === 10) newlines += 1;
      }
      if (size > scan.length && newlines > tail && scan.length - start >= READ_PAGE_BYTES) break;
    }

    const readOffset = size - scan.length + start;
    if (readOffset > 0) {
      const limit = Math.min(scan.length, start + 3);
      while (start < limit && (scan[start] & 0xc0) === 0x80) start += 1;
      const firstNewline = scan.indexOf(10, start);
      if (firstNewline >= 0 && firstNewline < scan.length - 1) start = firstNewline + 1;
    }
    const raw = decodeReadText(scan.subarray(start));
    const rawLines = raw.split('\n');
    if (raw.endsWith('\n')) rawLines.pop();
    const first = Math.max(0, rawLines.length - tail);
    let shown = rawLines.length;
    let bytes = 0;
    const lines = [];
    for (let i = rawLines.length - 1; i >= first; i -= 1) {
      const line = i < rawLines.length - 1 || raw.endsWith('\n') ? rawLines[i].replace(/\r$/, '') : rawLines[i];
      const lineBytes = Buffer.byteLength(line) + (lines.length > 0 ? 1 : 0);
      if (bytes + lineBytes > READ_PAGE_BYTES) break;
      lines.push(line);
      bytes += lineBytes;
      shown = i;
    }
    const text = lines.reverse().join('\n');
    if (readOffset > 0) {
      const byteStart = size - scan.length + start
        + (shown ? Buffer.byteLength(rawLines.slice(0, shown).join('\n')) + 1 : 0);
      const footer = `[tail · showing last ${lines.length} lines (bytes ${Math.min(byteStart, size)}-${size} of ${size}); file exceeds tail scan window]`;
      return {
        text: lines.length ? `${text}

${footer}` : `[Final line exceeds the ${READ_PAGE_BYTES}-byte read limit.]

${footer}`,
        continuation: `tail last ${lines.length} lines (exceeds scan window)`,
      };
    }
    if (!lines.length) {
      return {
        text: `[Line ${rawLines.length} exceeds the ${READ_PAGE_BYTES}-byte read limit; ${size} bytes total. Use exec with rg or a structured extractor for this line.]`,
        continuation: `line ${rawLines.length} exceeds ${READ_PAGE_BYTES}-byte limit`,
      };
    }
    const shownStartLine = shown + 1;
    const prevStart = Math.max(1, shownStartLine - tail);
    const prevLimit = shownStartLine - prevStart;
    const earlier = prevLimit ? `; use offset=${prevStart}, limit=${prevLimit} to read earlier lines` : '';
    return {
      text: `${text}

[tail · showing lines ${shownStartLine}-${rawLines.length} of ${rawLines.length} (${size} bytes total)${earlier}.]`,
      continuation: prevLimit
        ? `tail lines ${shownStartLine}-${rawLines.length} of ${rawLines.length} · earlier offset=${prevStart} limit=${prevLimit}`
        : null,
    };
  } finally {
    await handle.close();
  }
}

async function readOneDetail({ pathMode, defaultCwd, workspaceRoot, path, offset, limit, mode, tail, rev, symbol }, signal) {
  throwIfAborted(signal);
  if (symbol !== undefined) {
    return readSymbol({ pathMode, defaultCwd, workspaceRoot, path, rev, symbol, limit }, signal);
  }
  if (rev !== undefined) {
    const { text, totalBytes, commitHash, repoRelPath } = await readGitFileAtRev({ pathMode, defaultCwd, workspaceRoot, path, rev }, signal);
    const revHeader = `[rev ${commitHash} · ${repoRelPath}]`;
    if (tail !== undefined) {
      const tailed = renderTailFromText(text, totalBytes, tail, commitHash);
      return {
        text: tailed.text ? `${revHeader}\n${tailed.text}` : revHeader,
        continuation: tailed.continuation,
        commitHash,
        continuationPath: repoRelPath,
      };
    }
    if (mode === 'outline') {
      const outlined = renderOutlineDetail({ text, totalBytes, offset: offset ?? 1, limit, commitHash });
      return {
        text: `${revHeader}\n${outlined.text}`,
        continuation: outlined.continuation,
        commitHash,
        continuationPath: repoRelPath,
      };
    }
    const lines = text.split('\n');
    const start = (offset ?? 1) - 1;
    if (start >= lines.length) {
      throw new Error(`Offset ${offset} is beyond end of file (${lines.length} lines total)`);
    }
    const selected = lines.slice(start, limit === undefined ? undefined : start + limit);
    const page = truncateHead(selected.join('\n'), { maxBytes: READ_PAGE_BYTES - Buffer.byteLength(revHeader) - 128 });
    let output = page.content;
    let continuation = null;
    if (page.firstLineExceedsLimit) {
      output = `[Line ${start + 1} exceeds the 16384-byte read limit; ${totalBytes} bytes total. Use exec with rg or a structured extractor for this line.]`;
      continuation = `line ${start + 1} exceeds ${READ_PAGE_BYTES}-byte limit`;
    } else if (page.truncated || (limit !== undefined && start + limit < lines.length)) {
      const shownCount = page.truncated ? page.outputLines : selected.length;
      const shownStart = start + 1;
      const shownEnd = Math.max(shownStart, start + shownCount);
      const nextOffset = start + shownCount + 1;
      output += `\n\n[truncated · ${totalBytes} bytes total · lines ${shownStart}-${shownEnd} of ${lines.length}; use offset=${nextOffset} rev="${commitHash}" to continue.]`;
      continuation = `@ ${commitHash} · lines ${shownStart}-${shownEnd} of ${lines.length} · next offset=${nextOffset}`;
    }
    return {
      text: output ? `${revHeader}\n${output}` : revHeader,
      continuation,
      commitHash,
      continuationPath: repoRelPath,
    };
  }
  const { text, totalBytes, tailText } = await readFilePage({ pathMode, defaultCwd, workspaceRoot, path, tail }, signal);
  if (tail !== undefined) return tailText;
  if (mode === 'outline') {
    return renderOutlineDetail({ text, totalBytes, offset: offset ?? 1, limit });
  }
  const lines = text.split('\n');
  const start = (offset ?? 1) - 1;
  if (start >= lines.length) {
    throw new Error(`Offset ${offset} is beyond end of file (${lines.length} lines total)`);
  }
  const selected = lines.slice(start, limit === undefined ? undefined : start + limit);
  const page = truncateHead(selected.join('\n'), { maxBytes: 16384 });
  let output = page.content;
  let continuation = null;
  if (page.firstLineExceedsLimit) {
    output = `[Line ${start + 1} exceeds the 16384-byte read limit; ${totalBytes} bytes total. For exact continuation, start a single-file read with byte_range={offset:0}.]`;
    continuation = `line ${start + 1} exceeds ${READ_PAGE_BYTES}-byte limit`;
  } else if (page.truncated || (limit !== undefined && start + limit < lines.length)) {
    const shownCount = page.truncated ? page.outputLines : selected.length;
    const shownStart = start + 1;
    const shownEnd = Math.max(shownStart, start + shownCount);
    const nextOffset = start + shownCount + 1;
    output += `\n\n[truncated · ${totalBytes} bytes total · lines ${shownStart}-${shownEnd} of ${lines.length}; use offset=${nextOffset} to continue.]`;
    continuation = `lines ${shownStart}-${shownEnd} of ${lines.length} · next offset=${nextOffset}`;
  }
  return { text: output, continuation };
}

async function readOne(args, signal) {
  const { text } = await readOneDetail(args, signal);
  return { content: [{ type: 'text', text }] };
}

function clipReadBytes(text, maxBytes) {
  const buffer = Buffer.from(text);
  if (buffer.length <= maxBytes) return text;
  let end = maxBytes - 3;
  while ((buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.toString('utf8', 0, end) + '...';
}

function buildBatchFooter(continuations, nextIndex, totalTargets, omittedPaths) {
  const parts = [];
  if (continuations.length > 0) {
    const lines = continuations.map(item => `${clipReadBytes(item.path, 160)} · ${item.summary}`);
    parts.push(`[continue]\n${lines.join('\n')}`);
  }
  if (nextIndex < totalTargets) {
    const preview = omittedPaths.slice(0, 5).map(p => clipReadBytes(p, 80)).join(', ');
    const more = omittedPaths.length > 5 ? `, +${omittedPaths.length - 5} more` : '';
    const suffix = preview ? ` · ${preview}${more}` : '';
    parts.push(`[batch read truncated at ${READ_BATCH_MAX_BYTES} bytes; next targets index: ${nextIndex} (0-based)${suffix}]`);
  }
  return parts.length > 0 ? `\n\n${parts.join('\n\n')}` : '';
}

async function readTargets({ pathMode, defaultCwd, workspaceRoot, targets, offset, limit, defaultLines, mode, tail, rev, symbol }, signal) {
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > READ_TARGETS_MAX) {
    throw new Error(`INVALID_ARGUMENT: read targets must contain from 1 to ${READ_TARGETS_MAX} entries`);
  }
  const requests = Array.from(targets, (item, index) => {
    if (!item || typeof item.path !== 'string' || item.path.length === 0) {
      throw new Error(`INVALID_ARGUMENT: read targets[${index}].path must be a non-empty string`);
    }
    const {
      path,
      offset: itemOffset = offset,
      mode: itemMode = mode,
      tail: itemTail = tail,
      rev: itemRev = rev,
      symbol: itemSymbol = symbol,
    } = item;
    const itemLimit = item.limit ?? limit;
    validateReadPage({ mode: itemMode, offset: itemOffset, limit: itemLimit, tail: itemTail, rev: itemRev, symbol: itemSymbol });
    return {
      pathMode, defaultCwd, workspaceRoot, path, offset: itemOffset, mode: itemMode, tail: itemTail,
      rev: itemRev, symbol: itemSymbol,
      limit: itemLimit ?? (itemMode === 'lines' && itemTail === undefined ? defaultLines : undefined),
    };
  });
  const sections = [];
  const continuations = [];
  let bytes = 0;
  let includedSuccessCount = 0;
  let index = 0;
  for (; index < requests.length; index += 1) {
    const request = requests[index];
    const headerLabel = request.rev && !request.symbol
      ? `${clipReadBytes(request.path, 160)} @ ${clipReadBytes(request.rev, 24)}`
      : clipReadBytes(request.path, 192);
    const header = `=== ${headerLabel} ===\n`;
    let section;
    let continuation = null;
    let continuationPath = request.path;
    let succeeded = false;
    try {
      const result = await readOneDetail(request, signal);
      section = header + result.text;
      continuation = result.continuation;
      if (result.continuationPath) continuationPath = result.continuationPath;
      succeeded = true;
    } catch (error) {
      if (signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      section = `${header}[error: ${clipReadBytes(message, 512 - Buffer.byteLength(header) - 9)}]`;
    }
    const sectionBytes = Buffer.byteLength(section) + (sections.length > 0 ? 1 : 0);
    const nextContinuations = continuation
      ? [...continuations, { path: continuationPath, summary: continuation }]
      : continuations;
    const nextFooter = buildBatchFooter(
      nextContinuations,
      index + 1,
      requests.length,
      requests.slice(index + 1).map(r => r.path),
    );
    if (bytes + sectionBytes + Buffer.byteLength(nextFooter) > READ_BATCH_MAX_BYTES) break;
    sections.push(section);
    if (continuation) continuations.push({ path: continuationPath, summary: continuation });
    bytes += sectionBytes;
    if (succeeded) includedSuccessCount += 1;
  }
  const footer = buildBatchFooter(
    continuations,
    index,
    requests.length,
    requests.slice(index).map(r => r.path),
  );
  const output = sections.join('\n') + footer;
  if (includedSuccessCount === 0) throw new Error(output);
  return { content: [{ type: 'text', text: output }] };
}

const READ_BYTE_RANGE_BYTES = 8192;
const MAX_BYTE_RANGE_SOURCE_BYTES = 4 * 1024 * 1024;

function exactReadError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

async function readBoundedExactBytes(target, displayPath, policy, signal) {
  const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const tooLarge = () => exactReadError('READ_SOURCE_TOO_LARGE', 'byte_range supports files up to 4 MiB');
  try {
    const stat = await handle.stat({ bigint: true });
    requireRegularReadFile(stat, displayPath);
    const verifyOpenedPath = async () => {
      if (policy.pathMode === 'workspace' && process.platform === 'linux') {
        const opened = await fs.realpath(`/proc/self/fd/${handle.fd}`);
        if (!isWithin(policy.root, opened)) throw exactReadError('READ_SOURCE_CHANGED', 'opened file is no longer in the workspace');
      }
    };
    await verifyOpenedPath();
    if (stat.size > BigInt(MAX_BYTE_RANGE_SOURCE_BYTES)) throw tooLarge();
    const parts = [];
    let total = 0;
    while (true) {
      throwIfAborted(signal);
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_BYTE_RANGE_SOURCE_BYTES + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_BYTE_RANGE_SOURCE_BYTES) throw tooLarge();
      parts.push(chunk.subarray(0, bytesRead));
    }
    const after = await handle.stat({ bigint: true });
    if (after.size !== BigInt(total) || after.size !== stat.size
        || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) {
      throw exactReadError('READ_SOURCE_CHANGED', 'file changed while the byte-range revision was read; restart at offset 0');
    }
    await verifyOpenedPath();
    throwIfAborted(signal);
    return Buffer.concat(parts, total);
  } finally {
    await handle.close();
  }
}

async function readByteRange(args, { offset, revision }, signal) {
  if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && revision === undefined)
      || (revision !== undefined && (typeof revision !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(revision)))) {
    throw new Error('INVALID_ARGUMENT: byte_range needs a nonnegative offset and the original revision for continuation');
  }
  const { buffer } = await readFilePage({ ...args, raw: true }, signal);
  throwIfAborted(signal);
  const currentRevision = `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
  if (revision !== undefined && revision !== currentRevision) {
    throw exactReadError('READ_REVISION_CHANGED', 'file differs from the original byte_range revision; restart at offset 0');
  }
  decodeReadText(buffer);
  if (offset > buffer.length) {
    throw new Error('INVALID_ARGUMENT: byte_range offset is beyond the end of the file');
  }
  const end = Math.min(offset + READ_BYTE_RANGE_BYTES, buffer.length);
  const partial = end < buffer.length;
  const next = partial ? ` next_offset=${end}` : '';
  const data = buffer.subarray(offset, end).toString('base64');
  const text = `[byte_range encoding=base64 offset=${offset} end=${end} total_bytes=${buffer.length} revision=${currentRevision} partial=${partial}${next}]\n${data}`;
  return { content: [{ type: 'text', text }] };
}

export async function runRead({
  pathMode = 'workspace', defaultCwd, workspaceRoot, path, offset, limit, defaultLines,
  mode = 'lines', tail, rev, symbol, targets, byteRange
}, signal) {
  if ((path === undefined) === (targets === undefined)) {
    throw new Error('INVALID_ARGUMENT: read requires either path or targets, not both');
  }
  if (byteRange !== undefined) {
    if (!byteRange || typeof byteRange !== 'object' || Array.isArray(byteRange)
        || targets !== undefined || mode !== 'lines' || [offset, limit, tail, rev, symbol].some(value => value !== undefined)) {
      throw new Error('INVALID_ARGUMENT: byte_range requires a single working-tree path and cannot be combined with line options');
    }
    return readByteRange({ pathMode, defaultCwd, workspaceRoot, path }, byteRange, signal);
  }
  validateReadPage({ mode, offset, limit, tail, rev, symbol });
  if (targets !== undefined) {
    return readTargets({ pathMode, defaultCwd, workspaceRoot, targets, offset, limit, defaultLines, mode, tail, rev, symbol }, signal);
  }
  const singleLimit = limit ?? (mode === 'lines' && tail === undefined ? defaultLines : undefined);
  return readOne({ pathMode, defaultCwd, workspaceRoot, path, offset, limit: singleLimit, mode, tail, rev, symbol }, signal);
}


function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  const error = new Error('Operation aborted');
  error.name = 'AbortError';
  throw error;
}

async function readHandleBytes(handle) {
  const chunks = [];
  let position = 0;
  while (true) {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    chunks.push(buffer.subarray(0, bytesRead));
    position += bytesRead;
    if (bytesRead < buffer.length) break;
  }
  return Buffer.concat(chunks);
}

async function writeHandleBytes(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, offset);
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
      throw new Error('edit write made no progress');
    }
    offset += bytesWritten;
  }
}

function editPartialError(details) {
  const error = new Error('EDIT_PARTIAL');
  error.code = 'EDIT_PARTIAL';
  error.editPartial = details;
  return error;
}

async function mutatePlannedTarget(plan, signal, operations, noteWriteAttempt) {
  await operations.beforeGuard?.(plan);
  throwIfAborted(signal);
  let handle;
  let mutationStarted = false;
  let mutationCompleted = false;
  let primaryError = null;
  let closeErrorToThrow = null;
  try {
    handle = await operations.openFile(
      plan.canonicalPath,
      constants.O_RDWR | (constants.O_NOFOLLOW ?? 0)
    );
    const stat = await handle.stat();
    if (stat.dev !== plan.identity.dev || stat.ino !== plan.identity.ino) {
      const error = new Error('file identity changed since preflight; reread and reconcile');
      error.mutationStarted = false;
      throw error;
    }
    const current = await readHandleBytes(handle);
    if (!current.equals(plan.snapshot)) {
      const error = new Error('file changed since preflight; reread and reconcile');
      error.mutationStarted = false;
      throw error;
    }
    throwIfAborted(signal);
    const proposed = Buffer.from(plan.proposed, 'utf8');
    // Once a write or truncate is attempted, a rejected syscall is not proof of no effect.
    mutationStarted = true;
    noteWriteAttempt();
    if (proposed.length === 0) {
      await handle.truncate(0);
    } else {
      await writeHandleBytes(handle, proposed);
      await handle.truncate(proposed.length);
    }
    mutationCompleted = true;
  } catch (error) {
    primaryError = error;
    if (error && typeof error === 'object' && !('mutationStarted' in error)) {
      error.mutationStarted = mutationStarted;
    }
    throw error;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch (closeError) {
        if (!primaryError && !mutationCompleted) closeErrorToThrow = closeError;
        // A close failure must not overwrite the real mutation error, and once the
        // complete write/truncate sequence succeeded the target is already APPLIED.
      }
    }
  }
  if (closeErrorToThrow) throw closeErrorToThrow;
  return { state: 'APPLIED' };
}

export async function runEdit(args, signal, { confirmNoEffect, ...operationOverrides } = {}) {
  let writeAttempted = false;
  try {
    return await editTargets(args, signal, operationOverrides, () => { writeAttempted = true; });
  } catch (error) {
    // Only the effect owner knows whether this invocation reached a write boundary.
    if (!writeAttempted) confirmNoEffect?.();
    throw error;
  }
}

async function editTargets({ pathMode = 'workspace', defaultCwd, workspaceRoot, targets }, signal, operationOverrides, noteWriteAttempt) {
  const policy = await resolveFilePolicy({ pathMode, workspaceRoot, defaultCwd });
  const operations = {
    openFile: (target, flags) => fs.open(target, flags),
    beforeGuard: null,
    ...operationOverrides
  };
  const requestedTargets = Array.isArray(targets) ? targets : [];
  if (requestedTargets.length === 0) throw new Error('edit targets must contain at least one file');

  const preflightFailures = [];
  const resolved = [];
  const seen = new Set();
  for (let targetIndex = 0; targetIndex < requestedTargets.length; targetIndex += 1) {
    throwIfAborted(signal);
    const request = requestedTargets[targetIndex];
    let canonicalPath;
    try {
      canonicalPath = policy.pathMode === 'user'
        ? await resolveUserPath(policy.root, request.path)
        : await resolveExistingWorkspacePath(policy.root, request.path);
    } catch (error) {
      const candidateAbs = resolve(policy.root, request.path);
      let message = modelFacingPathMessage(error, candidateAbs, request.path);
      if (policy.pathMode === 'workspace' && message.includes(policy.root)) {
        message = message.split(`${policy.root}${sep}`).join('').split(policy.root).join('.');
      }
      preflightFailures.push({ targetIndex, path: request.path, message, rawError: error });
      continue;
    }
    if (seen.has(canonicalPath)) {
      const message = `duplicate edit target resolves to the same file: ${request.path}`;
      preflightFailures.push({ targetIndex, path: request.path, message, rawError: new Error(message) });
      continue;
    }
    seen.add(canonicalPath);
    resolved.push({ targetIndex, requestedPath: request.path, canonicalPath, edits: request.edits });
  }

  if (resolved.length === 0) {
    throw buildEditPreflightError(preflightFailures);
  }

  return withMutationPaths(resolved.map(target => target.canonicalPath), async () => {
    const plans = [];
    for (const target of resolved) {
      throwIfAborted(signal);
      let stat;
      let snapshot;
      let rawContent;
      try {
        stat = await fs.stat(target.canonicalPath);
        if (!stat.isFile()) throw new Error(`${target.requestedPath} must resolve to a regular file`);
        snapshot = await fs.readFile(target.canonicalPath);
        rawContent = decodeValidUtf8(snapshot);
        await fs.access(target.canonicalPath, constants.R_OK | constants.W_OK);
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        preflightFailures.push({
          targetIndex: target.targetIndex,
          path: target.requestedPath,
          message: modelFacingPathMessage(error, target.canonicalPath, target.requestedPath),
          rawError: modelFacingPathError(error, target.canonicalPath, target.requestedPath),
        });
        continue;
      }
      throwIfAborted(signal);

      const bom = rawContent.startsWith('\uFEFF') ? '\uFEFF' : '';
      const content = bom ? rawContent.slice(1) : rawContent;
      const lineEndingView = normalizedLineEndingView(content);
      const baseContent = lineEndingView.content;
      const matches = classifyEdits(baseContent, target.edits, target.canonicalPath, lineEndingView.sourceOffsets);
      if (matches.errors.length > 0) {
        for (const rawMessage of matches.errors) {
          preflightFailures.push({
            targetIndex: target.targetIndex,
            path: target.requestedPath,
            message: modelFacingPathMessage(rawMessage, target.canonicalPath, target.requestedPath),
            rawError: null,
          });
        }
        continue;
      }

      const newContent = applyMatchedEdits(content, matches);

      if (newContent === content) {
        preflightFailures.push({
          targetIndex: target.targetIndex,
          path: target.requestedPath,
          message: `edit produced no changes for ${target.requestedPath}`,
          rawError: null,
        });
        continue;
      }
      const proposed = bom + newContent;
      const diff = generateDiffString(baseContent, normalizeLineEndings(newContent)).diff;
      plans.push({ ...target, identity: { dev: stat.dev, ino: stat.ino }, snapshot, proposed, diff });
    }

    if (preflightFailures.length > 0) {
      throw buildEditPreflightError(preflightFailures);
    }

    const applied = [];
    for (let index = 0; index < plans.length; index += 1) {
      const plan = plans[index];
      if (applied.length > 0 && signal?.aborted) {
        throw editPartialError({
          applied,
          failed: [],
          uncertain: [],
          unattempted: plans.slice(index).map(item => item.requestedPath),
          reason: 'cancelled'
        });
      }
      try {
        await mutatePlannedTarget(plan, signal, operations, noteWriteAttempt);
        applied.push(plan.requestedPath);
      } catch (error) {
        const message = modelFacingPathMessage(error, plan.canonicalPath, plan.requestedPath);
        const unattempted = plans.slice(index + 1).map(item => item.requestedPath);
        if (applied.length === 0 && !error?.mutationStarted) {
          throw modelFacingPathError(error, plan.canonicalPath, plan.requestedPath);
        }
        if (error?.mutationStarted) {
          throw editPartialError({
            applied,
            failed: [],
            uncertain: [{ path: plan.requestedPath, message: `${message}; write state unknown; reread target before retrying` }],
            unattempted
          });
        }
        throw editPartialError({
          applied,
          failed: [{ path: plan.requestedPath, message }],
          uncertain: [],
          unattempted
        });
      }
    }

    const results = plans.map(plan => ({ path: plan.requestedPath, diff: plan.diff }));
    return {
      targets: results,
      details: results.length === 1 ? { diff: results[0].diff } : undefined
    };
  }, { signal });
}

function decodeWriteContent(content, encoding) {
  if (encoding === undefined || encoding === 'utf8') return content;
  if (encoding !== 'base64') throw new Error('encoding must be utf8 or base64');
  const compact = content.replace(/\s+/g, '');
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new Error('content is not valid base64');
  }
  return Buffer.from(compact, 'base64');
}

function parseWriteMode(mode) {
  if (mode === undefined) return undefined;
  if (typeof mode !== 'string' || !/^0?[0-7]{3}$/.test(mode)) {
    throw new Error('mode must be an octal permission string such as "644" or "0755"');
  }
  return Number.parseInt(mode, 8);
}

function writeError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

async function verifyWrittenBytes(handle, expectedBytes, expectedHash) {
  const stat = await handle.stat();
  if (!stat.isFile() || stat.size !== expectedBytes) {
    throw writeError('WRITE_VERIFICATION_FAILED', 'staged file size differs from the received content');
  }
  const hash = createHash('sha256');
  const chunk = Buffer.alloc(64 * 1024);
  let offset = 0;
  while (offset < expectedBytes) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, expectedBytes - offset), offset);
    if (bytesRead === 0) throw writeError('WRITE_VERIFICATION_FAILED', 'staged file ended early');
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (hash.digest('hex') !== expectedHash) {
    throw writeError('WRITE_VERIFICATION_FAILED', 'staged file hash differs from the received content');
  }
}

export async function runWrite(args, signal, { confirmNoEffect } = {}) {
  let writeAttempted = false;
  try {
    return await writeTarget(args, signal, () => { writeAttempted = true; });
  } catch (error) {
    // Only the effect owner knows whether this invocation reached a filesystem mutation boundary.
    if (!writeAttempted) confirmNoEffect?.();
    throw error;
  }
}

async function writeTarget({
  pathMode = 'workspace', defaultCwd, workspaceRoot, path, content, overwrite = false,
  encoding, mode, mkdir_parents: mkdirParents = false, expected_bytes: expectedBytes,
  expected_sha256: expectedHash, operation_id: operationId = currentCall()?.id ?? randomUUID()
}, signal, noteWriteAttempt) {
  const data = Buffer.from(decodeWriteContent(content, encoding));
  const fileMode = parseWriteMode(mode);
  const digest = createHash('sha256').update(data).digest('hex');
  if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0 || expectedBytes !== data.length)) {
    throw writeError('WRITE_EXPECTATION_MISMATCH', 'expected_bytes does not match decoded content');
  }
  if (expectedHash !== undefined && (typeof expectedHash !== 'string'
    || !/^(?:sha256:)?[a-f0-9]{64}$/i.test(expectedHash)
    || expectedHash.toLowerCase().replace(/^sha256:/, '') !== digest)) {
    throw writeError('WRITE_EXPECTATION_MISMATCH', 'expected_sha256 does not match decoded content');
  }
  throwIfAborted(signal);
  const policy = await resolveFilePolicy({ pathMode, workspaceRoot, defaultCwd });
  if (mkdirParents) {
    await createParents({
      pathMode: policy.pathMode,
      root: policy.root,
      value: path,
      onMutate: () => {
        noteWriteAttempt();
        markMutation('started');
      },
    });
  }
  const target = policy.pathMode === 'user'
    ? await resolveUserPath(policy.root, path, { mustExist: false })
    : await resolveNewWorkspacePath(policy.root, path);
  return withMutationPath(target, async () => {
    throwIfAborted(signal);
    let existing = null;
    try {
      existing = await fs.lstat(target);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw modelFacingPathError(error, target, path);
    }
    if (existing && !overwrite) {
      throw new Error('file already exists; use edit for existing files, or pass overwrite: true to replace it');
    }
    if (existing && !existing.isFile()) {
      throw new Error('overwrite target must be a regular file, not a symlink or directory');
    }
    const temp = join(dirname(target), `.webharness-write-${randomUUID()}.tmp`);
    let handle;
    try {
      noteWriteAttempt();
      markMutation('started');
      handle = await fs.open(temp, 'wx+', existing ? 0o600 : 0o666);
      await handle.writeFile(data);
      await verifyWrittenBytes(handle, data.length, digest);
      if (fileMode !== undefined) await handle.chmod(fileMode);
      else if (existing) await handle.chmod(existing.mode & 0o7777);
      await handle.sync();
      throwIfAborted(signal);
      // The open handle verifies the bytes we publish. A hard link preserves
      // create-only semantics even against writers outside our mutation lease.
      if (overwrite) await fs.rename(temp, target);
      else await fs.link(temp, target);
      markMutation('published');
      return {
        path, replaced: existing !== null, outcome: existing ? 'replaced' : 'created',
        bytes_written: data.length, sha256: `sha256:${digest}`, operation_id: operationId,
      };
    } catch (error) {
      if (error?.code === 'EEXIST') {
        throw new Error('file already exists; use edit for existing files, or pass overwrite: true to replace it');
      }
      throw modelFacingPathError(error, target, path);
    } finally {
      await handle?.close().catch(() => {});
      await fs.rm(temp, { force: true }).catch(() => {});
    }
  }, { signal });
}
