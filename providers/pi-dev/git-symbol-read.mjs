import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { truncateHead } from '@earendil-works/pi-coding-agent';
import {
  canonicalDefaultCwd,
  canonicalWorkspaceRoot,
  isWithin,
  requirePiStablePath,
  resolveUserPath,
  resolveWorkspaceEntry,
} from './boundary.mjs';
import { VENDOR_EXCLUDE_GLOBS } from './search.mjs';

const SINGLE_REV_PATTERN = /^[A-Za-z0-9_@][A-Za-z0-9._/@^~+{}-]*$/;
const SYMBOL_NAME_PATTERN = /^[A-Za-z_$][\w$]*$/;
const WORD_SAFE_SYMBOL_PATTERN = /^[A-Za-z0-9_]+$/;
const MAX_REV_LENGTH = 256;
const MAX_SYMBOL_LENGTH = 128;
const MAX_REV_BLOB_BYTES = 16 * 1024 * 1024;
const MAX_GREP_BYTES = 2 * 1024 * 1024;
const MAX_DISAMBIGUATION_ENTRIES = 20;
const MAX_FALLBACK_OCCURRENCES = 10;
const READ_PAGE_BYTES = 16 * 1024;
const MAX_SYMBOL_SCAN_LINES = 2000;
const UNCERTAIN_EXCERPT_LINES = 60;

const CONTROL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'throw',
  'else', 'do', 'try', 'finally', 'case', 'default', 'new', 'delete',
  'typeof', 'void', 'await', 'yield', 'import', 'export', 'from',
]);

const INDENT_SCOPED_EXTS = new Set(['.py', '.pyi', '.pyx']);
const HASH_COMMENT_EXTS = new Set(['.py', '.pyi', '.pyx', '.sh', '.bash', '.zsh', '.rb', '.yaml', '.yml']);
const REGEX_PRECEDING_CHARS = new Set(['(', '[', '{', ',', ';', '=', ':', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>']);
const REGEX_PRECEDING_KEYWORDS = new Set(['return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'await', 'yield']);

const GIT_VENDOR_EXCLUDES = [
  ':!node_modules/**',
  ':!third_party/**',
  ':!skill-library/packs/**',
];

function abortError() {
  const error = new Error('Operation aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  throw abortError();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function validateSingleRev(rev) {
  if (typeof rev !== 'string' || rev.length === 0 || rev.length > MAX_REV_LENGTH) {
    throw new Error('INVALID_ARGUMENT: rev must be a single Git commit or ref (e.g. "12c2eb6" or "HEAD~1")');
  }
  if (rev.includes('\0') || rev.startsWith('-') || rev.includes('..') || !SINGLE_REV_PATTERN.test(rev)) {
    throw new Error(`INVALID_ARGUMENT: rev must be a single Git commit or ref (ranges are not supported): ${rev}`);
  }
  return rev;
}

export function validateSymbolName(symbol) {
  if (typeof symbol !== 'string' || symbol.length === 0 || symbol.length > MAX_SYMBOL_LENGTH || !SYMBOL_NAME_PATTERN.test(symbol)) {
    throw new Error('INVALID_ARGUMENT: read symbol must be a single identifier (e.g. "setViewState")');
  }
  return symbol;
}

function decodeUtf8Text(buffer) {
  if (buffer.includes(0)) throw new Error('dev.read supports text files only');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw new Error('dev.read supports UTF-8 text files only');
  }
}

function runSubprocess(command, args, {
  cwd,
  signal,
  env,
  maxStdoutBytes = MAX_REV_BLOB_BYTES,
  truncate = false,
  okExitCodes = [0],
  asBuffer = false,
  limitErrorMessage,
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      child.kill('SIGTERM');
      finish(reject, abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();

    child.stdout.on('data', chunk => {
      if (truncated) return;
      const remaining = maxStdoutBytes - stdoutBytes;
      if (chunk.length <= remaining) {
        stdout.push(chunk);
        stdoutBytes += chunk.length;
        return;
      }
      if (!truncate) {
        child.kill('SIGTERM');
        finish(reject, new Error(limitErrorMessage ?? `${command} output exceeded the ${maxStdoutBytes}-byte limit`));
        return;
      }
      if (remaining > 0) stdout.push(chunk.subarray(0, remaining));
      stdoutBytes = maxStdoutBytes;
      truncated = true;
      child.kill('SIGTERM');
    });
    child.stderr.on('data', chunk => {
      stderrBytes += chunk.length;
      if (stderrBytes <= 64 * 1024) stderr.push(chunk);
    });
    child.on('error', error => finish(reject, error));
    child.on('close', code => {
      const buffer = Buffer.concat(stdout);
      const output = asBuffer ? buffer : buffer.toString('utf8');
      if (truncated) {
        finish(resolve, { output, code, truncated: true });
        return;
      }
      const err = Buffer.concat(stderr).toString('utf8').trim();
      if (okExitCodes.includes(code)) finish(resolve, { output, code, truncated: false });
      else finish(reject, new Error(err || `${command} ${args[0] ?? ''} failed with exit ${code}`));
    });
  });
}

function runGit(cwd, args, signal, options = {}) {
  return runSubprocess('git', args, {
    cwd,
    signal,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    ...options,
  });
}

async function resolveDeepestExistingPath(unresolved) {
  const missing = [];
  let cursor = unresolved;
  for (;;) {
    try {
      const real = await fs.realpath(cursor);
      const stat = await fs.stat(real);
      return {
        realAncestor: real,
        ancestorIsDir: stat.isDirectory(),
        canonicalTarget: missing.length > 0 ? path.join(real, ...missing) : real,
      };
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      missing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function findGitRoot(probeCwd, signal) {
  const rootRes = await runGit(probeCwd, ['rev-parse', '--show-toplevel'], signal, { okExitCodes: [0, 128] });
  if (rootRes.code !== 0 || !rootRes.output.trim()) return null;
  return fs.realpath(rootRes.output.trim());
}

async function resolveGitTarget({ pathMode, defaultCwd, workspaceRoot, requestedPath }, signal) {
  if (typeof requestedPath !== 'string' || requestedPath.length === 0) {
    throw new Error('INVALID_ARGUMENT: path must be a non-empty string');
  }
  if (requestedPath.includes('\0')) throw new Error('path contains a NUL byte');
  requirePiStablePath(requestedPath, 'path');

  let authorityRoot;
  let unresolved;
  if (pathMode === 'workspace') {
    authorityRoot = await canonicalWorkspaceRoot(workspaceRoot);
    if (path.isAbsolute(requestedPath)) throw new Error('path must be workspace-relative');
    if (requestedPath.split('/').includes('..')) throw new Error('path must not contain .. segments');
    unresolved = path.resolve(authorityRoot, requestedPath);
  } else if (pathMode === 'user') {
    authorityRoot = await canonicalDefaultCwd(defaultCwd);
    unresolved = await resolveUserPath(authorityRoot, requestedPath, { mustExist: false });
  } else {
    throw new Error('MCP_DEV_PATH_MODE must be workspace or user');
  }

  let isFinalSymlink = false;
  try {
    isFinalSymlink = (await fs.lstat(unresolved)).isSymbolicLink();
  } catch {}

  let canonicalTarget;
  let gitRoot = null;
  if (isFinalSymlink) {
    // Prefer preserving final-component symlink names when the parent is already in a Git repo
    // so historical symlink entries (mode 120000) are inspected rather than dereferenced on disk.
    const parentResolved = await resolveDeepestExistingPath(path.dirname(unresolved));
    if (pathMode === 'workspace' && !isWithin(authorityRoot, parentResolved.realAncestor)) {
      throw new Error('path resolves outside workspace');
    }
    const parentProbe = parentResolved.ancestorIsDir
      ? parentResolved.realAncestor
      : path.dirname(parentResolved.realAncestor);
    gitRoot = await findGitRoot(parentProbe, signal);
    if (gitRoot) {
      canonicalTarget = path.join(parentResolved.canonicalTarget, path.basename(unresolved));
    }
  }

  if (!gitRoot) {
    const { realAncestor, ancestorIsDir, canonicalTarget: resolvedTarget } = await resolveDeepestExistingPath(unresolved);
    if (pathMode === 'workspace' && (!isWithin(authorityRoot, realAncestor) || !isWithin(authorityRoot, resolvedTarget))) {
      throw new Error('path resolves outside workspace');
    }
    throwIfAborted(signal);
    const probeCwd = ancestorIsDir ? realAncestor : path.dirname(realAncestor);
    gitRoot = await findGitRoot(probeCwd, signal);
    if (!gitRoot) {
      throw new Error(`INVALID_ARGUMENT: ${requestedPath} is not inside a Git repository`);
    }
    canonicalTarget = resolvedTarget;
  }

  if (pathMode === 'workspace' && !isWithin(authorityRoot, canonicalTarget)) {
    throw new Error('path resolves outside workspace');
  }
  if (!isWithin(gitRoot, canonicalTarget)) {
    throw new Error(`INVALID_ARGUMENT: ${requestedPath} is outside the Git repository`);
  }
  const rawRel = path.relative(gitRoot, canonicalTarget).split(path.sep).join('/');
  const repoRelPath = rawRel === '' ? '.' : rawRel.replace(/\/+$/, '');
  return { gitRoot, repoRelPath, authorityRoot, canonicalTarget };
}

async function resolveCommit(gitRoot, rev, signal) {
  validateSingleRev(rev);
  const commitRes = await runGit(
    gitRoot,
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`],
    signal,
    { okExitCodes: [0, 1] },
  );
  const commitHash = commitRes.output.trim();
  if (!commitHash) {
    throw new Error(`INVALID_ARGUMENT: unknown Git revision: ${rev}`);
  }
  return { commitHash, shortSha: commitHash.slice(0, 7) };
}

async function inspectGitEntry(gitRoot, commitHash, repoRelPath, signal) {
  if (repoRelPath === '.') return { type: 'tree', mode: '040000', object: null, path: '.' };
  const lsRes = await runGit(
    gitRoot,
    ['ls-tree', '-z', commitHash, '--', repoRelPath],
    signal,
  );
  for (const record of lsRes.output.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const [mode, type, object] = record.slice(0, tab).split(' ');
    const entryPath = record.slice(tab + 1);
    if (entryPath === repoRelPath) {
      return { mode, type, object, path: entryPath };
    }
  }
  return null;
}

async function readGitBlob(gitRoot, objectHash, displayPath, shortSha, signal) {
  const sizeRes = await runGit(gitRoot, ['cat-file', '-s', objectHash], signal);
  const size = Number(sizeRes.output.trim());
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`Unable to read Git object size for ${displayPath} at ${shortSha}`);
  }
  if (size > MAX_REV_BLOB_BYTES) {
    throw new Error(`File ${displayPath} at ${shortSha} exceeds the ${MAX_REV_BLOB_BYTES}-byte read limit (${size} bytes)`);
  }
  const blobRes = await runGit(gitRoot, ['cat-file', 'blob', objectHash], signal, {
    asBuffer: true,
    maxStdoutBytes: MAX_REV_BLOB_BYTES + 1,
    limitErrorMessage: `File ${displayPath} at ${shortSha} exceeds the ${MAX_REV_BLOB_BYTES}-byte read limit`,
  });
  const text = decodeUtf8Text(blobRes.output);
  return { text, totalBytes: blobRes.output.length };
}

export async function readGitFileAtRev({ pathMode, defaultCwd, workspaceRoot, path: requestedPath, rev }, signal) {
  const { gitRoot, repoRelPath } = await resolveGitTarget(
    { pathMode, defaultCwd, workspaceRoot, requestedPath },
    signal,
  );
  const { commitHash, shortSha } = await resolveCommit(gitRoot, rev, signal);
  const entry = await inspectGitEntry(gitRoot, commitHash, repoRelPath, signal);
  if (!entry) {
    throw new Error(`ENOENT: ${requestedPath} does not exist at ${shortSha}`);
  }
  if (entry.type === 'tree') {
    throw new Error(`EISDIR: ${requestedPath} is a directory at ${shortSha}; pass a file path or symbol`);
  }
  if (entry.mode === '120000') {
    throw new Error(`EINVAL: ${requestedPath} at ${shortSha} is a symlink; read supports regular text files only`);
  }
  if (entry.type !== 'blob') {
    throw new Error(`EINVAL: ${requestedPath} at ${shortSha} is not a regular file; read supports regular text files only`);
  }
  const { text, totalBytes } = await readGitBlob(gitRoot, entry.object, requestedPath, shortSha, signal);
  return { text, totalBytes, commitHash, shortSha, repoRelPath: entry.path };
}

export function isSymbolDefinitionLine(line, symbol, filePath = '') {
  if (typeof line !== 'string' || !line.includes(symbol)) return false;
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) return false;
  const ext = path.extname(filePath).toLowerCase();
  if (trimmed.startsWith('#') && !trimmed.startsWith('#define ')) return false;

  const S = escapeRegExp(symbol);
  const boundary = '(?![\\w$])';

  // JS / TS function, class, interface, type, enum
  if (new RegExp(`^\\s*(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:async\\s+)?function\\s*\\*?\\s*${S}${boundary}`).test(line)) {
    return true;
  }
  if (new RegExp(`^\\s*(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:abstract\\s+)?(?:class|interface|type|enum)\\s+${S}${boundary}`).test(line)) {
    return true;
  }
  // JS / TS const/let/var binding (e.g. export const setViewState = (...) => ...)
  if (new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${S}${boundary}(?:\\s*:[^=]+)?\\s*=`).test(line)) {
    return true;
  }
  // Python def / class
  if (new RegExp(`^\\s*(?:async\\s+)?def\\s+${S}${boundary}\\s*\\(`).test(line)) {
    return true;
  }
  if (ext === '.py' && new RegExp(`^\\s*class\\s+${S}${boundary}\\s*[:(]`).test(line)) {
    return true;
  }
  // Rust fn / struct / enum / trait / type / mod / const / static
  if (new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:(?:async|unsafe|const)\\s+|extern\\s+(?:"[^"]*"\\s+)?)*(?:fn|struct|enum|trait|type|mod|const|static)\\s+${S}${boundary}`).test(line)) {
    return true;
  }
  // Go func (including method receivers)
  if (new RegExp(`^\\s*func\\s+(?:\\([^)]*\\)\\s*)?${S}${boundary}\\s*[(\\[]`).test(line)) {
    return true;
  }
  // Shell function: name() { or function name {
  if (new RegExp(`^\\s*${S}\\s*\\(\\)\\s*\\{`).test(line)) {
    return true;
  }
  // Object property function: name: (...) => or name: function
  if (new RegExp(`^\\s*${S}\\s*:\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>)`).test(line)) {
    return true;
  }
  // Class / object method with same-line opening brace (excluding control keywords)
  if (!CONTROL_KEYWORDS.has(symbol)) {
    if (new RegExp(`^\\s*(?:(?:public|private|protected|readonly|override|static|abstract|async|get|set)\\s+)*\\*?${S}\\s*(?:<[^>{;]+>)?\\s*\\([^;]*\\)\\s*(?::[^{;]+)?\\{`).test(line)) {
      return true;
    }
    // Multi-line class method with explicit method modifier (avoids matching plain function calls)
    if (new RegExp(`^\\s*(?:(?:public|private|protected|readonly|override|static|abstract|async|get|set)\\s+)+\\*?${S}\\s*(?:<[^>{;]+>)?\\s*\\(`).test(line)) {
      return true;
    }
  }
  return false;
}

function lineIndent(line) {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === ' ') count += 1;
    else if (line[i] === '\t') count += 4;
    else break;
  }
  return count;
}

function extractIndentScopedSpan(lines, startIndex) {
  const baseIndent = lineIndent(lines[startIndex]);
  let inTripleQuote = null;
  let bracketDepth = 0;
  let lastNonBlank = startIndex;
  const maxIndex = Math.min(lines.length - 1, startIndex + MAX_SYMBOL_SCAN_LINES - 1);

  for (let idx = startIndex; idx <= maxIndex; idx += 1) {
    const line = lines[idx];
    const trimmed = line.trim();
    const isCommentOrBlank = trimmed === '' || trimmed.startsWith('#');

    if (idx > startIndex && !inTripleQuote && bracketDepth === 0 && !isCommentOrBlank) {
      if (lineIndent(line) <= baseIndent) {
        return { startIndex, endIndex: lastNonBlank, uncertain: false };
      }
    }
    if (trimmed !== '' && (idx === startIndex || !trimmed.startsWith('#') || lineIndent(line) > baseIndent)) {
      lastNonBlank = idx;
    }

    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inTripleQuote) {
        if (line.startsWith(inTripleQuote, i)) {
          inTripleQuote = null;
          i += 2;
        } else if (ch === '\\') {
          i += 1;
        }
        continue;
      }
      if (ch === '#') break;
      if (ch === '"' || ch === "'") {
        const triple = ch.repeat(3);
        if (line.startsWith(triple, i)) {
          inTripleQuote = triple;
          i += 2;
        } else {
          i += 1;
          while (i < line.length) {
            if (line[i] === '\\') { i += 2; continue; }
            if (line[i] === ch) break;
            i += 1;
          }
        }
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') bracketDepth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') bracketDepth = Math.max(0, bracketDepth - 1);
    }
  }
  const hitScanCap = maxIndex < lines.length - 1;
  const uncertain = Boolean(inTripleQuote || bracketDepth > 0 || hitScanCap);
  return { startIndex, endIndex: lastNonBlank, uncertain };
}

function canPrecedeRegex(prevToken) {
  if (!prevToken) return true;
  if (REGEX_PRECEDING_CHARS.has(prevToken)) return true;
  return REGEX_PRECEDING_KEYWORDS.has(prevToken);
}

function lineLooksIncomplete(trimmed) {
  if (!trimmed) return false;
  return /(?:=>|[=(,[?:+\-*&|])$/.test(trimmed);
}

function extractBraceScopedSpan(lines, startIndex, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const hashComments = HASH_COMMENT_EXTS.has(ext);
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let sawOpenBrace = false;
  let inBlockComment = false;
  let inTemplate = false;
  const templateBraceStack = [];
  const maxIndex = Math.min(lines.length - 1, startIndex + MAX_SYMBOL_SCAN_LINES - 1);

  for (let idx = startIndex; idx <= maxIndex; idx += 1) {
    const line = lines[idx];
    let inString = null;
    let inRegex = false;
    let inRegexClass = false;
    let prevToken = '';
    let wordBuf = '';

    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      const next = line[i + 1];

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          i += 1;
        }
        continue;
      }
      if (inString) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === inString) { inString = null; prevToken = 'str'; }
        continue;
      }
      if (inRegex) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === '[') { inRegexClass = true; continue; }
        if (ch === ']') { inRegexClass = false; continue; }
        if (ch === '/' && !inRegexClass) { inRegex = false; prevToken = 'regex'; }
        continue;
      }
      if (inTemplate) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === '`') { inTemplate = false; prevToken = 'str'; continue; }
        if (ch === '$' && next === '{') {
          templateBraceStack.push(braceDepth);
          braceDepth += 1;
          inTemplate = false;
          i += 1;
          prevToken = '{';
        }
        continue;
      }

      if (ch === '/' && next === '/') break;
      if (hashComments && ch === '#') break;
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inString = ch;
        wordBuf = '';
        continue;
      }
      if (ch === '`') {
        inTemplate = true;
        wordBuf = '';
        continue;
      }
      if (ch === '/' && !hashComments && canPrecedeRegex(prevToken)) {
        inRegex = true;
        inRegexClass = false;
        wordBuf = '';
        continue;
      }

      if (/[A-Za-z0-9_$]/.test(ch)) {
        wordBuf += ch;
        continue;
      }
      if (wordBuf) {
        prevToken = wordBuf;
        wordBuf = '';
      }
      if (!/\s/.test(ch)) prevToken = ch;

      if (ch === '{') {
        braceDepth += 1;
        sawOpenBrace = true;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        if (templateBraceStack.length > 0 && templateBraceStack.at(-1) === braceDepth) {
          templateBraceStack.pop();
          inTemplate = true;
        } else if (sawOpenBrace && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          return { startIndex, endIndex: idx, uncertain: false };
        }
      } else if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === '[') {
        bracketDepth += 1;
      } else if (ch === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
      } else if (ch === ';' && !sawOpenBrace && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        return { startIndex, endIndex: idx, uncertain: false };
      }
    }

    if (wordBuf) prevToken = wordBuf;
    if (sawOpenBrace && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      return { startIndex, endIndex: idx, uncertain: false };
    }
    if (!sawOpenBrace && !inBlockComment && !inTemplate && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      const codeOnly = line.replace(/\/\/.*$/, '').trim();
      if (!lineLooksIncomplete(codeOnly)) {
        return { startIndex, endIndex: idx, uncertain: false };
      }
    }
  }
  return { startIndex, endIndex: maxIndex, uncertain: true };
}

export function extractSymbolSpan(lines, startIndex, filePath = '') {
  const ext = path.extname(filePath).toLowerCase();
  if (INDENT_SCOPED_EXTS.has(ext)) {
    return extractIndentScopedSpan(lines, startIndex);
  }
  return extractBraceScopedSpan(lines, startIndex, filePath);
}

function collapseAdjacentOverloads(definitions) {
  if (definitions.length <= 1) return definitions;
  const firstFile = definitions[0].filePath;
  if (!definitions.every(item => item.filePath === firstFile)) return definitions;
  // TypeScript function/method overloads: consecutive declaration lines ending in ';'
  // immediately preceding the implementation line.
  for (let i = 0; i < definitions.length - 1; i += 1) {
    const cur = definitions[i];
    const next = definitions[i + 1];
    if (next.line - cur.line > 2 || !cur.text.trim().endsWith(';')) {
      return definitions;
    }
  }
  return [definitions[definitions.length - 1]];
}

function scanLinesForSymbol(text, filePath, symbol) {
  const lines = text.split('\n');
  const definitions = [];
  const occurrences = [];
  const wordRe = new RegExp(`(?<![\\w$])${escapeRegExp(symbol)}(?![\\w$])`);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.includes(symbol) || !wordRe.test(line)) continue;
    const entry = { filePath, line: i + 1, text: line };
    if (isSymbolDefinitionLine(line, symbol, filePath)) {
      definitions.push(entry);
    }
    if (occurrences.length < MAX_FALLBACK_OCCURRENCES) {
      occurrences.push(entry);
    }
  }
  return { lines, definitions: collapseAdjacentOverloads(definitions), occurrences };
}

function parseGitGrepZero(output, commitPrefix) {
  const matches = [];
  if (!output) return matches;
  const rawLines = output.split('\n');
  for (const rawLine of rawLines) {
    if (!rawLine) continue;
    const firstNul = rawLine.indexOf('\0');
    if (firstNul === -1) continue;
    const secondNul = rawLine.indexOf('\0', firstNul + 1);
    if (secondNul === -1) continue;
    let filePart = rawLine.slice(0, firstNul);
    if (filePart.startsWith(commitPrefix)) {
      filePart = filePart.slice(commitPrefix.length);
    }
    const lineNo = Number(rawLine.slice(firstNul + 1, secondNul));
    const text = rawLine.slice(secondNul + 1).replace(/\r$/, '');
    if (filePart && Number.isSafeInteger(lineNo) && lineNo > 0) {
      matches.push({ filePath: filePart, line: lineNo, text });
    }
  }
  return matches;
}

function parseRgNull(output) {
  const matches = [];
  if (!output) return matches;
  const rawLines = output.split('\n');
  for (const rawLine of rawLines) {
    if (!rawLine) continue;
    const nul = rawLine.indexOf('\0');
    if (nul === -1) continue;
    let filePart = rawLine.slice(0, nul);
    if (filePart.startsWith('./')) filePart = filePart.slice(2);
    const rest = rawLine.slice(nul + 1);
    const colon = rest.indexOf(':');
    if (colon === -1) continue;
    const lineNo = Number(rest.slice(0, colon));
    const text = rest.slice(colon + 1).replace(/\r$/, '');
    if (filePart && Number.isSafeInteger(lineNo) && lineNo > 0) {
      matches.push({ filePath: filePart, line: lineNo, text });
    }
  }
  return matches;
}

function classifyMatches(rawMatches, symbol) {
  const definitions = [];
  const occurrences = [];
  const wordRe = new RegExp(`(?<![\\w$])${escapeRegExp(symbol)}(?![\\w$])`);
  for (const match of rawMatches) {
    if (!wordRe.test(match.text)) continue;
    if (isSymbolDefinitionLine(match.text, symbol, match.filePath)) {
      definitions.push(match);
    }
    if (occurrences.length < MAX_FALLBACK_OCCURRENCES) {
      occurrences.push(match);
    }
  }
  return { definitions: collapseAdjacentOverloads(definitions), occurrences };
}

function formatSymbolBody({ symbol, displayPath, commitHash, lines, totalBytes, startIndex, endIndex, uncertain = false, limit }) {
  const effectiveEnd = uncertain
    ? Math.min(lines.length - 1, startIndex + (limit ?? UNCERTAIN_EXCERPT_LINES) - 1)
    : endIndex;
  const symLineCount = effectiveEnd - startIndex + 1;
  const maxLines = limit !== undefined ? Math.min(symLineCount, limit) : symLineCount;
  const sliced = lines.slice(startIndex, startIndex + maxLines);
  const numbered = sliced.map((line, i) => `L${startIndex + i + 1}: ${line}`);
  const revTag = commitHash ? ` @ ${commitHash}` : '';
  const bodyPage = truncateHead(numbered.join('\n'), { maxBytes: READ_PAGE_BYTES - 320 });

  if (bodyPage.firstLineExceedsLimit) {
    const lineNo = startIndex + 1;
    return {
      text: `[symbol ${symbol} · ${displayPath}${revTag} · line ${lineNo} of ${lines.length}]\n[Line ${lineNo} exceeds the ${READ_PAGE_BYTES}-byte read limit; ${totalBytes} bytes total. Use exec with rg or a structured extractor for this line.]`,
      continuation: `line ${lineNo} exceeds ${READ_PAGE_BYTES}-byte limit`,
      continuationPath: displayPath,
    };
  }

  const shownCount = bodyPage.truncated ? bodyPage.outputLines : sliced.length;
  const shownStart = startIndex + 1;
  const shownEnd = Math.max(shownStart, startIndex + shownCount);
  const symEnd = endIndex + 1;
  const header = uncertain
    ? `[symbol ${symbol} · ${displayPath}${revTag} · excerpt lines ${shownStart}-${shownEnd} of ${lines.length} (end of body unclear)]`
    : `[symbol ${symbol} · ${displayPath}${revTag} · lines ${shownStart}-${shownEnd} of ${lines.length}]`;
  let output = `${header}\n${bodyPage.content}`;
  let continuation = null;

  const hasMoreInFile = shownEnd < lines.length;
  const shouldContinue = uncertain ? hasMoreInFile : (bodyPage.truncated || shownEnd < symEnd);
  if (shouldContinue) {
    const nextOffset = shownEnd + 1;
    const revHint = commitHash ? ` rev="${commitHash}"` : '';
    const detail = uncertain
      ? `excerpt lines ${shownStart}-${shownEnd} of ${lines.length} (end of body unclear)`
      : `lines ${shownStart}-${shownEnd} of ${lines.length} (symbol ends at line ${symEnd})`;
    output += `\n\n[truncated · ${totalBytes} bytes total · ${detail}; use offset=${nextOffset}${revHint} to continue.]`;
    continuation = `${commitHash ? `@ ${commitHash} · ` : ''}${uncertain ? 'excerpt ' : ''}lines ${shownStart}-${shownEnd} of ${lines.length} · next offset=${nextOffset}`;
  }
  return { text: output, continuation, continuationPath: displayPath, commitHash };
}

function formatDisambiguation({ symbol, definitions, occurrences, commitHash, truncatedSearch, requestedPath }) {
  const revTag = commitHash ? ` @ ${commitHash}` : '';
  if (definitions.length > 1) {
    const shown = definitions.slice(0, MAX_DISAMBIGUATION_ENTRIES);
    const more = definitions.length > shown.length ? `\n[... +${definitions.length - shown.length} more definitions]` : '';
    const rows = shown.map(item => `${item.filePath}:${item.line}: ${item.text.trim().slice(0, 140)}`);
    return {
      text: `[symbol ${symbol} · ${definitions.length} definitions${revTag}; narrow path or read at offset:]\n${rows.join('\n')}${more}`,
      continuation: null,
      commitHash,
    };
  }
  if (occurrences.length > 0) {
    const capped = truncatedSearch ? ' (search output capped)' : '';
    const rows = occurrences.map(item => `${item.filePath}:${item.line}: ${item.text.trim().slice(0, 140)}`);
    return {
      text: `[symbol ${symbol} · 0 definitions, ${occurrences.length}${truncatedSearch ? '+' : ''} occurrences${revTag}${capped}; inspect with path + offset:]\n${rows.join('\n')}`,
      continuation: null,
      commitHash,
    };
  }
  const atRev = commitHash ? ` at ${commitHash}` : '';
  throw new Error(`ENOENT: symbol ${symbol} not found in ${requestedPath}${atRev}`);
}

export async function readSymbol({
  pathMode = 'workspace',
  defaultCwd,
  workspaceRoot,
  path: requestedPath,
  rev,
  symbol,
  limit,
}, signal) {
  validateSymbolName(symbol);
  throwIfAborted(signal);

  if (rev !== undefined) {
    const { gitRoot, repoRelPath } = await resolveGitTarget(
      { pathMode, defaultCwd, workspaceRoot, requestedPath },
      signal,
    );
    const { commitHash, shortSha } = await resolveCommit(gitRoot, rev, signal);
    const entry = await inspectGitEntry(gitRoot, commitHash, repoRelPath, signal);
    if (!entry) {
      throw new Error(`ENOENT: ${requestedPath} does not exist at ${shortSha}`);
    }
    if (entry.type === 'blob') {
      if (entry.mode === '120000') {
        throw new Error(`EINVAL: ${requestedPath} at ${shortSha} is a symlink; read supports regular text files only`);
      }
      const { text, totalBytes } = await readGitBlob(gitRoot, entry.object, requestedPath, shortSha, signal);
      const { lines, definitions, occurrences } = scanLinesForSymbol(text, entry.path, symbol);
      if (definitions.length === 1) {
        const { startIndex, endIndex, uncertain } = extractSymbolSpan(lines, definitions[0].line - 1, entry.path);
        return formatSymbolBody({
          symbol,
          displayPath: entry.path,
          commitHash,
          lines,
          totalBytes,
          startIndex,
          endIndex,
          uncertain,
          limit,
        });
      }
      return formatDisambiguation({
        symbol,
        definitions,
        occurrences,
        commitHash,
        truncatedSearch: false,
        requestedPath,
      });
    }
    if (entry.type !== 'tree') {
      throw new Error(`EINVAL: ${requestedPath} at ${shortSha} is not a file or directory`);
    }

    const grepArgs = ['grep', '-n', '-I', '-F'];
    if (WORD_SAFE_SYMBOL_PATTERN.test(symbol)) grepArgs.push('-w');
    grepArgs.push('-z', '-e', symbol, commitHash, '--', repoRelPath, ...GIT_VENDOR_EXCLUDES);
    const grepRes = await runGit(gitRoot, grepArgs, signal, {
      maxStdoutBytes: MAX_GREP_BYTES,
      truncate: true,
      okExitCodes: [0, 1],
    });
    const rawMatches = parseGitGrepZero(grepRes.output, `${commitHash}:`);
    const { definitions, occurrences } = classifyMatches(rawMatches, symbol);
    if (definitions.length === 1) {
      const targetPath = definitions[0].filePath;
      const targetEntry = await inspectGitEntry(gitRoot, commitHash, targetPath, signal);
      if (!targetEntry || targetEntry.type !== 'blob') {
        throw new Error(`ENOENT: ${targetPath} could not be read at ${shortSha}`);
      }
      const { text, totalBytes } = await readGitBlob(gitRoot, targetEntry.object, targetPath, shortSha, signal);
      const lines = text.split('\n');
      const startIndex = Math.max(0, Math.min(lines.length - 1, definitions[0].line - 1));
      const { endIndex, uncertain } = extractSymbolSpan(lines, startIndex, targetPath);
      return formatSymbolBody({
        symbol,
        displayPath: targetPath,
        commitHash,
        lines,
        totalBytes,
        startIndex,
        endIndex,
        uncertain,
        limit,
      });
    }
    return formatDisambiguation({
      symbol,
      definitions,
      occurrences,
      commitHash,
      truncatedSearch: grepRes.truncated,
      requestedPath,
    });
  }

  // Working-tree symbol read (rev omitted)
  const authorityRoot = pathMode === 'user'
    ? await canonicalDefaultCwd(defaultCwd)
    : await canonicalWorkspaceRoot(workspaceRoot);
  const target = pathMode === 'user'
    ? await resolveUserPath(authorityRoot, requestedPath)
    : await resolveWorkspaceEntry(authorityRoot, requestedPath);
  const stat = await fs.stat(target);

  if (stat.isFile()) {
    const buffer = await fs.readFile(target, { signal });
    const text = decodeUtf8Text(buffer);
    const { lines, definitions, occurrences } = scanLinesForSymbol(text, requestedPath, symbol);
    if (definitions.length === 1) {
      const { startIndex, endIndex, uncertain } = extractSymbolSpan(lines, definitions[0].line - 1, requestedPath);
      return formatSymbolBody({
        symbol,
        displayPath: requestedPath,
        commitHash: null,
        lines,
        totalBytes: buffer.length,
        startIndex,
        endIndex,
        uncertain,
        limit,
      });
    }
    return formatDisambiguation({
      symbol,
      definitions,
      occurrences,
      commitHash: null,
      truncatedSearch: false,
      requestedPath,
    });
  }

  if (!stat.isDirectory()) {
    throw new Error(`EINVAL: ${requestedPath} is not a file or directory`);
  }

  const rgArgs = [
    '--no-heading',
    '--with-filename',
    '--line-number',
    '--null',
    '--color', 'never',
    '--fixed-strings',
  ];
  if (WORD_SAFE_SYMBOL_PATTERN.test(symbol)) rgArgs.push('--word-regexp');
  for (const glob of VENDOR_EXCLUDE_GLOBS) rgArgs.push('--glob', glob);
  rgArgs.push('--', symbol, '.');

  const rgRes = await runSubprocess('rg', rgArgs, {
    cwd: target,
    signal,
    env: process.env,
    maxStdoutBytes: MAX_GREP_BYTES,
    truncate: true,
    okExitCodes: [0, 1],
  });

  const prefix = requestedPath === '.' ? '' : requestedPath.replace(/\/+$/, '');
  const rawMatches = parseRgNull(rgRes.output).map(item => ({
    ...item,
    filePath: prefix ? `${prefix}/${item.filePath}` : item.filePath,
    relToTarget: item.filePath,
  }));
  const { definitions, occurrences } = classifyMatches(rawMatches, symbol);

  if (definitions.length === 1) {
    const chosen = definitions[0];
    const absFile = path.resolve(target, chosen.relToTarget);
    if (pathMode === 'workspace' && !isWithin(authorityRoot, await fs.realpath(absFile))) {
      throw new Error('path resolves outside workspace');
    }
    const buffer = await fs.readFile(absFile, { signal });
    const text = decodeUtf8Text(buffer);
    const lines = text.split('\n');
    const startIndex = Math.max(0, Math.min(lines.length - 1, chosen.line - 1));
    const { endIndex, uncertain } = extractSymbolSpan(lines, startIndex, chosen.filePath);
    return formatSymbolBody({
      symbol,
      displayPath: chosen.filePath,
      commitHash: null,
      lines,
      totalBytes: buffer.length,
      startIndex,
      endIndex,
      uncertain,
      limit,
    });
  }

  return formatDisambiguation({
    symbol,
    definitions,
    occurrences,
    commitHash: null,
    truncatedSearch: rgRes.truncated,
    requestedPath,
  });
}
