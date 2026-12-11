import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runRead } from '../files.mjs';
import {
  extractSymbolSpan,
  isSymbolDefinitionLine,
  validateSingleRev,
  validateSymbolName,
} from '../git-symbol-read.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

async function makeTempRepo(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-dev-git-symbol-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q']);
  return dir;
}

test('validateSingleRev and validateSymbolName reject unsafe or range inputs', () => {
  assert.equal(validateSingleRev('12c2eb6'), '12c2eb6');
  assert.equal(validateSingleRev('HEAD~2'), 'HEAD~2');
  assert.equal(validateSingleRev('refs/tags/v0.6.0'), 'refs/tags/v0.6.0');
  for (const bad of ['', '-n', 'HEAD~1..HEAD', 'a...b', 'HEAD:file.mjs', 'a b', 'a\0b']) {
    assert.throws(() => validateSingleRev(bad), /INVALID_ARGUMENT/);
  }

  assert.equal(validateSymbolName('setViewState'), 'setViewState');
  assert.equal(validateSymbolName('$helper_1'), '$helper_1');
  for (const bad of ['', '123abc', 'foo.bar', 'a b', 'foo()', 'a\0b']) {
    assert.throws(() => validateSymbolName(bad), /INVALID_ARGUMENT/);
  }
});

test('isSymbolDefinitionLine and extractSymbolSpan handle JS/TS, regex/templates, Python, Go, Rust, and Shell', () => {
  // JS/TS with regex literal containing braces and template literal interpolation
  const jsLines = [
    '// setViewState comment',
    'export function setViewState(state, patch) {',
    '  const re = /\\{not_a_block\\}/;',
    '  const msg = `state=${JSON.stringify({ a: 1 })}`;',
    '  if (/{/.test(msg)) return { ...state, ...patch };',
    '  return state;',
    '}',
    'export const nextFn = () => 1;',
  ];
  assert.equal(isSymbolDefinitionLine(jsLines[0], 'setViewState', 'view.mjs'), false);
  assert.equal(isSymbolDefinitionLine(jsLines[1], 'setViewState', 'view.mjs'), true);
  assert.deepEqual(extractSymbolSpan(jsLines, 1, 'view.mjs'), { startIndex: 1, endIndex: 6, uncertain: false });

  // Python with triple-quoted docstring, blank line, and next top-level def
  const pyLines = [
    'def compute_score(items):',
    '    """',
    '    Compute score:',
    'not_indented_inside_docstring',
    '    """',
    '    total = 0',
    '',
    '    for x in items:',
    '        total += x',
    '    return total',
    '',
    'def other():',
    '    return 0',
  ];
  assert.equal(isSymbolDefinitionLine(pyLines[0], 'compute_score', 'score.py'), true);
  assert.deepEqual(extractSymbolSpan(pyLines, 0, 'score.py'), { startIndex: 0, endIndex: 9, uncertain: false });

  // Unclosed body flags uncertain: true so caller renders a labeled excerpt instead of a bogus closing line
  const brokenLines = [
    'export function brokenFn() {',
    '  const a = 1;',
    '  if (a) {',
    '    return a;',
    '  // missing closing braces',
  ];
  assert.deepEqual(extractSymbolSpan(brokenLines, 0, 'broken.mjs'), { startIndex: 0, endIndex: 4, uncertain: true });

  // Go receiver method, Rust pub async fn, Shell function
  assert.equal(isSymbolDefinitionLine('func (s *Store) SetViewState(v int) error {', 'SetViewState', 'store.go'), true);
  assert.equal(isSymbolDefinitionLine('pub async fn set_view_state(x: usize) -> bool {', 'set_view_state', 'lib.rs'), true);
  assert.equal(isSymbolDefinitionLine('deploy_release() {', 'deploy_release', 'deploy.sh'), true);

  // Plain call must not be classified as a definition
  assert.equal(isSymbolDefinitionLine('  setViewState(nextState);', 'setViewState', 'view.mjs'), false);
  assert.equal(isSymbolDefinitionLine('  await setViewState(nextState);', 'setViewState', 'view.mjs'), false);
});

test('dev_read with rev reads historical and deleted files, supports offset/limit/tail/outline, and rejects symlinks/binaries/dirs', async (t) => {
  const repo = await makeTempRepo(t);
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src/view.mjs'), 'line1\nline2\nline3\nline4\n');
  await fs.writeFile(path.join(repo, 'src/old.mjs'), 'export function legacy() {\n  return 1;\n}\n');
  await fs.writeFile(path.join(repo, 'src/bin.dat'), Buffer.from([0x00, 0x01, 0x02]));
  await fs.symlink('view.mjs', path.join(repo, 'src/link.mjs'));
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'v1']);
  const rev1 = git(repo, ['rev-parse', 'HEAD']);
  const short1 = rev1.slice(0, 7);

  // Modify view.mjs and delete old.mjs in v2
  await fs.writeFile(path.join(repo, 'src/view.mjs'), 'changed1\nchanged2\n');
  await fs.rm(path.join(repo, 'src/old.mjs'));
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'v2']);

  // Read v1 view.mjs with offset/limit: shows full commit SHA and uses it in continuation
  const slice = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: 'src/view.mjs',
    rev: short1,
    offset: 2,
    limit: 2,
  })).content[0].text;
  assert.match(slice, new RegExp(`^\\[rev ${rev1} · src/view\\.mjs\\]\\nline2\\nline3\\n\\n\\[truncated · \\d+ bytes total · lines 2-3 of 5; use offset=4 rev="${rev1}" to continue\\.\\]$`));

  // Read v1 view.mjs with tail
  const tailed = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: 'src/view.mjs',
    rev: short1,
    tail: 2,
  })).content[0].text;
  assert.match(tailed, new RegExp(`^\\[rev ${rev1} · src/view\\.mjs\\]\\nline3\\nline4\\n\\n\\[tail · showing lines 3-4 of 4.*rev="${rev1}"`));

  // Read deleted file that only existed at rev1 (and outline mode)
  const deletedOutline = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: 'src/old.mjs',
    rev: short1,
    mode: 'outline',
  })).content[0].text;
  assert.match(deletedOutline, new RegExp(`^\\[rev ${rev1} · src/old\\.mjs\\]\\n\\[outline · `));
  assert.match(deletedOutline, /L1: export function legacy\(\) \{/);

  // Reject symlink, binary, directory without symbol, missing file, and range rev
  await assert.rejects(
    runRead({ pathMode: 'user', defaultCwd: repo, path: 'src/link.mjs', rev: short1 }),
    /EINVAL: .*symlink/,
  );
  await assert.rejects(
    runRead({ pathMode: 'user', defaultCwd: repo, path: 'src/bin.dat', rev: short1 }),
    /text files only/,
  );
  await assert.rejects(
    runRead({ pathMode: 'user', defaultCwd: repo, path: 'src', rev: short1 }),
    /EISDIR:/,
  );
  await assert.rejects(
    runRead({ pathMode: 'user', defaultCwd: repo, path: 'src/never.mjs', rev: short1 }),
    /ENOENT: .*does not exist at/,
  );
  await assert.rejects(
    runRead({ pathMode: 'user', defaultCwd: repo, path: 'src/view.mjs', rev: `${short1}..HEAD` }),
    /INVALID_ARGUMENT:.*ranges are not supported/,
  );
});

test('dev_read with symbol + rev locates definition in one call, disambiguates duplicates, and falls back to occurrences', async (t) => {
  const repo = await makeTempRepo(t);
  await fs.mkdir(path.join(repo, 'src/client'), { recursive: true });
  await fs.mkdir(path.join(repo, 'src/server'), { recursive: true });
  await fs.mkdir(path.join(repo, 'node_modules/pkg'), { recursive: true });

  await fs.writeFile(path.join(repo, 'src/client/view-state.mjs'), [
    'const INITIAL = { mode: "idle" };',
    '',
    'export function setViewState(state, patch) {',
    '  const next = { ...state, ...patch };',
    '  return next;',
    '}',
    '',
    'export function dupHelper() {',
    '  return "client";',
    '}',
    '',
    'export function useOnlyRef() {',
    '  return magicOnlyRef(INITIAL);',
    '}',
    '',
  ].join('\n'));
  await fs.writeFile(path.join(repo, 'src/server/dup.mjs'), [
    'export function dupHelper() {',
    '  return "server";',
    '}',
    '',
  ].join('\n'));
  await fs.writeFile(path.join(repo, 'src/client/overloads.ts'), [
    'export function parseValue(x: string): string;',
    'export function parseValue(x: number): number;',
    'export function parseValue(x: string | number) {',
    '  return x;',
    '}',
    '',
  ].join('\n'));
  await fs.writeFile(path.join(repo, 'node_modules/pkg/index.mjs'), 'export function setViewState() { return "vendor"; }\n');

  git(repo, ['add', '-f', '.']);
  git(repo, ['commit', '-q', '-m', 'pinned commit']);
  const rev1 = git(repo, ['rev-parse', 'HEAD']);
  const short1 = rev1.slice(0, 7);

  // Change setViewState in HEAD so rev1 differs visibly
  await fs.writeFile(path.join(repo, 'src/client/view-state.mjs'), [
    'export function setViewState(state) {',
    '  return { ...state, v: 2 };',
    '}',
    '',
  ].join('\n'));
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'v2']);

  const rev2 = git(repo, ['rev-parse', 'HEAD']);

  // 1) One-call lookup from repo root at rev1 ignores vendored node_modules copy and reports full commit SHA
  const found = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: repo,
    rev: short1,
    symbol: 'setViewState',
  })).content[0].text;
  assert.equal(found, [
    `[symbol setViewState · src/client/view-state.mjs @ ${rev1} · lines 3-6 of 15]`,
    'L3: export function setViewState(state, patch) {',
    'L4:   const next = { ...state, ...patch };',
    'L5:   return next;',
    'L6: }',
  ].join('\n'));

  // Follow-up at reported full SHA and line reproduces the exact source
  const reproduced = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: 'src/client/view-state.mjs',
    rev: rev1,
    offset: 3,
    limit: 4,
  })).content[0].text;
  assert.match(reproduced, /export function setViewState\(state, patch\) \{\n  const next = \{ \.\.\.state, \.\.\.patch \};\n  return next;\n\}/);

  // 2) Truncating symbol body with limit emits continuation with full rev SHA
  const capped = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: repo,
    rev: short1,
    symbol: 'setViewState',
    limit: 2,
  })).content[0].text;
  assert.match(capped, new RegExp(`^\\[symbol setViewState · src/client/view-state\\.mjs @ ${rev1} · lines 3-4 of 15\\]`));
  assert.match(capped, new RegExp(`\\[truncated · \\d+ bytes total · lines 3-4 of 15 \\(symbol ends at line 6\\); use offset=5 rev="${rev1}" to continue\\.\\]$`));

  // 3) TypeScript overloads collapse to the implementation
  const overload = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: repo,
    rev: short1,
    symbol: 'parseValue',
  })).content[0].text;
  assert.match(overload, /L3: export function parseValue\(x: string \| number\) \{/);
  assert.match(overload, /L5: \}/);

  // 4) Multiple definitions return a clean disambiguation list with full SHA
  const dup = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: repo,
    rev: short1,
    symbol: 'dupHelper',
  })).content[0].text;
  assert.match(dup, new RegExp(`^\\[symbol dupHelper · 2 definitions @ ${rev1}; narrow path or read at offset:\\]`));
  assert.match(dup, /src\/client\/view-state\.mjs:8: export function dupHelper\(\) \{/);
  assert.match(dup, /src\/server\/dup\.mjs:1: export function dupHelper\(\) \{/);

  // 5) Narrowing path to subdirectory resolves ambiguity in one call
  const narrowed = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: 'src/server',
    rev: short1,
    symbol: 'dupHelper',
  })).content[0].text;
  assert.match(narrowed, /L1: export function dupHelper\(\) \{\nL2:   return "server";\nL3: \}/);

  // 6) Zero definitions falls back to bounded identifier occurrences
  const fallback = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: repo,
    rev: short1,
    symbol: 'magicOnlyRef',
  })).content[0].text;
  assert.match(fallback, new RegExp(`^\\[symbol magicOnlyRef · 0 definitions, 1 occurrences @ ${rev1}; inspect with path \\+ offset:\\]`));
  assert.match(fallback, /src\/client\/view-state\.mjs:13: return magicOnlyRef\(INITIAL\);/);

  // 7) Missing symbol throws ENOENT
  await assert.rejects(
    runRead({ pathMode: 'user', defaultCwd: repo, path: repo, rev: short1, symbol: 'definitelyAbsent' }),
    new RegExp(`ENOENT: symbol definitelyAbsent not found in .* at ${rev1}`),
  );

  // 8) Working-tree symbol lookup (rev omitted) reads v2
  const live = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: 'src',
    symbol: 'setViewState',
  })).content[0].text;
  assert.equal(live, [
    '[symbol setViewState · src/client/view-state.mjs · lines 1-3 of 4]',
    'L1: export function setViewState(state) {',
    'L2:   return { ...state, v: 2 };',
    'L3: }',
  ].join('\n'));

  // 9) Batch targets can mix pinned rev and symbol reads and carry resolved full SHA into [continue]
  const batch = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    targets: [
      { path: repo, rev: short1, symbol: 'setViewState' },
      { path: 'src/client/view-state.mjs', rev: 'HEAD', limit: 2 },
    ],
  })).content[0].text;
  assert.match(batch, /L3: export function setViewState\(state, patch\) \{/);
  assert.match(batch, new RegExp(`=== src/client/view-state\\.mjs @ HEAD ===\\n\\[rev ${rev2} · src/client/view-state\\.mjs\\]\\nexport function setViewState\\(state\\) \\{`));
  assert.match(batch, new RegExp(`\\[continue\\]\\nsrc/client/view-state\\.mjs · @ ${rev2} · lines 1-2 of 4 · next offset=3$`));
});

test('same-file duplicate definitions list both locations, and unclear body end returns a labeled excerpt with continuation', async (t) => {
  const repo = await makeTempRepo(t);
  const longUnclosed = [
    'export function unclearBody() {',
    ...Array.from({ length: 75 }, (_, i) => `  const step${i + 1} = ${i + 1};`),
    '  // intentionally unclosed',
  ].join('\n');
  await fs.writeFile(path.join(repo, 'same-file.mjs'), [
    'function twin() { return 1; }',
    'class Box {',
    '  twin() { return 2; }',
    '}',
    '',
  ].join('\n'));
  await fs.writeFile(path.join(repo, 'unclear.mjs'), longUnclosed);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'edge cases']);
  const rev = git(repo, ['rev-parse', 'HEAD']);

  // Two definitions in the same file list both locations
  const twins = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: 'same-file.mjs',
    rev,
    symbol: 'twin',
  })).content[0].text;
  assert.match(twins, new RegExp(`^\\[symbol twin · 2 definitions @ ${rev}; narrow path or read at offset:\\]`));
  assert.match(twins, /same-file\.mjs:1: function twin\(\) \{ return 1; \}/);
  assert.match(twins, /same-file\.mjs:3: twin\(\) \{ return 2; \}/);

  // Unclear end of body returns a labeled 60-line excerpt with continuation offset and full SHA
  const excerpt = (await runRead({
    pathMode: 'user',
    defaultCwd: repo,
    path: 'unclear.mjs',
    rev,
    symbol: 'unclearBody',
  })).content[0].text;
  assert.match(excerpt, new RegExp(`^\\[symbol unclearBody · unclear\\.mjs @ ${rev} · excerpt lines 1-60 of 77 \\(end of body unclear\\)\\]`));
  assert.match(excerpt, /L1: export function unclearBody\(\) \{/);
  assert.match(excerpt, /L60:   const step59 = 59;/);
  assert.match(excerpt, new RegExp(`\\[truncated · \\d+ bytes total · excerpt lines 1-60 of 77 \\(end of body unclear\\); use offset=61 rev="${rev}" to continue\\.\\]$`));
});

test('workspace mode scopes rev + symbol reads strictly inside workspaceRoot', async (t) => {
  const repo = await makeTempRepo(t);
  await fs.mkdir(path.join(repo, 'allowed'), { recursive: true });
  await fs.mkdir(path.join(repo, 'secret'), { recursive: true });
  await fs.writeFile(path.join(repo, 'allowed/a.mjs'), 'export function insideFn() { return 1; }\n');
  await fs.writeFile(path.join(repo, 'secret/s.mjs'), 'export function secretFn() { return 2; }\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const rev = git(repo, ['rev-parse', '--short=7', 'HEAD']);

  const workspaceRoot = path.join(repo, 'allowed');
  const ok = (await runRead({ workspaceRoot, path: '.', rev, symbol: 'insideFn' })).content[0].text;
  assert.match(ok, /L1: export function insideFn\(\) \{ return 1; \}/);

  await assert.rejects(
    runRead({ workspaceRoot, path: '.', rev, symbol: 'secretFn' }),
    /ENOENT: symbol secretFn not found/,
  );
  await assert.rejects(
    runRead({ workspaceRoot, path: '../secret/s.mjs', rev }),
    /must not contain \.\. segments/,
  );

  // Invalid combinations
  await assert.rejects(
    runRead({ workspaceRoot, path: 'a.mjs', symbol: 'insideFn', tail: 5 }),
    /cannot combine symbol and tail/,
  );
  await assert.rejects(
    runRead({ workspaceRoot, path: 'a.mjs', symbol: 'insideFn', offset: 2 }),
    /cannot combine symbol and offset/,
  );
  await assert.rejects(
    runRead({ workspaceRoot, path: 'a.mjs', symbol: 'insideFn', mode: 'outline' }),
    /symbol is only supported in lines mode/,
  );
});
