import test from 'node:test';
import assert from 'node:assert/strict';
import { renderBashText } from '../../providers/pi-dev/render.mjs';
import {
  DEV_COMMAND_PROMOTED_FOOTER,
  classifySequentialRouteResult,
  hasUnsuccessfulDevCommandFooter,
  isArgumentSensitiveReadOnlyRoute,
  isKnownReadOnlyRoute,
  isPromotedDevCommandResult,
  isUnsuccessfulDevWaitResult,
} from '../local-route-policy.mjs';

test('a rendered timeout is detected in text-only command results', () => {
  const text = renderBashText({
    output: 'partial output\n',
    timed_out: true,
    timeout_seconds: 30,
    duration_ms: 30_000,
  });

  assert.equal(hasUnsuccessfulDevCommandFooter(text), true);
});

test('isPromotedDevCommandResult detects promoted command text and structured results without flagging failure', () => {
  const promotedText = [
    'running build...',
    '[still running after 22.0s · promoted to job 1700000000000-abcd1234 (pid 4242, hard cap 120s)]',
    'log: /tmp/jobs/1700000000000-abcd1234.log',
    'exit: /tmp/jobs/1700000000000-abcd1234.exit',
    'Next: wait {"name":"job-1700000000000-abcd1234","condition":{"kind":"file_exists","path":"/tmp/jobs/1700000000000-abcd1234.exit"}}, then read the log.',
  ].join('\n');

  assert.match(promotedText.split('\n')[1], DEV_COMMAND_PROMOTED_FOOTER);
  assert.equal(isPromotedDevCommandResult(promotedText), true);
  assert.equal(isPromotedDevCommandResult({ content: [{ type: 'text', text: promotedText }] }), true);
  assert.equal(isPromotedDevCommandResult(JSON.stringify({ content: [{ type: 'text', text: promotedText }] })), true);
  assert.equal(hasUnsuccessfulDevCommandFooter(promotedText), false);
  assert.equal(hasUnsuccessfulDevCommandFooter({ content: [{ type: 'text', text: promotedText }] }), false);

  assert.equal(isPromotedDevCommandResult('ok\n[exit 0 · 0.1s]'), false);
  assert.equal(hasUnsuccessfulDevCommandFooter('boom\n[exit 1 · 0.1s]'), true);
});

test('ordinary failed output containing prior promoted footer is not misclassified as promoted and _meta takes precedence', () => {
  const mixedStdout = [
    '[still running after 22.0s · promoted to job 1700000000000-abcd1234 (pid 4242, hard cap 120s)]',
    'log: /tmp/jobs/1700000000000-abcd1234.log',
    'exit: /tmp/jobs/1700000000000-abcd1234.exit',
    'Next: wait {"name":"job-1700000000000-abcd1234","condition":{"kind":"file_exists","path":"/tmp/jobs/1700000000000-abcd1234.exit"}}, then read the log.',
    '[exit 1 · 0.1s]',
  ].join('\n');

  assert.equal(isPromotedDevCommandResult(mixedStdout), false);
  assert.equal(hasUnsuccessfulDevCommandFooter(mixedStdout), true);

  assert.equal(
    isPromotedDevCommandResult({ content: [{ type: 'text', text: mixedStdout }], _meta: { 'webharness/command-outcome': 'failed' } }),
    false,
  );
  assert.equal(
    hasUnsuccessfulDevCommandFooter({ content: [{ type: 'text', text: mixedStdout }], _meta: { 'webharness/command-outcome': 'failed' } }),
    true,
  );
  assert.equal(
    isPromotedDevCommandResult({ content: [{ type: 'text', text: 'anything' }], _meta: { 'webharness/command-outcome': 'promoted' } }),
    true,
  );
  assert.equal(
    hasUnsuccessfulDevCommandFooter({ content: [{ type: 'text', text: 'anything' }], _meta: { 'webharness/command-outcome': 'promoted' } }),
    false,
  );
});

test('Local only classifies the legacy Terminal snapshot as read-only across provider versions', () => {
  assert.equal(isKnownReadOnlyRoute('terminal', 'terminal_read', { name: 'example', snapshot: true }), true);
  assert.equal(isKnownReadOnlyRoute('terminal', 'terminal_read', { name: 'example' }), false);
  assert.equal(isKnownReadOnlyRoute('terminal', 'terminal_read', {
    name: 'example', peek: true, cursor: 0, expected_generation: 'fixture',
  }), false);
  assert.equal(isKnownReadOnlyRoute('dev', 'mutation_status', { operation_key: 'fixture' }), true);
  assert.equal(isKnownReadOnlyRoute('dev', 'edit', { operation_key: 'fixture' }), false);
});

test('satori read-only route classification covers all 11 tools', () => {
  const readOnlyTools = [
    'search_codebase', 'architecture_overview', 'continue_search', 'call_graph',
    'trace_path', 'find_references', 'detect_changes', 'file_outline',
    'read_file', 'list_codebases',
  ];
  for (const tool of readOnlyTools) {
    assert.equal(isKnownReadOnlyRoute('satori', tool, {}), true, `expected satori/${tool} to be read-only`);
    assert.equal(isArgumentSensitiveReadOnlyRoute('satori', tool), false);
  }
  assert.equal(isArgumentSensitiveReadOnlyRoute('satori', 'manage_index'), true);
  assert.equal(isKnownReadOnlyRoute('satori', 'manage_index', { action: 'status', path: '/repo' }), true);
  assert.equal(isKnownReadOnlyRoute('satori', 'manage_index', { action: 'create', path: '/repo' }), false);
  assert.equal(isKnownReadOnlyRoute('satori', 'manage_index', { action: 'sync', path: '/repo' }), false);
  assert.equal(isKnownReadOnlyRoute('satori', 'manage_index', {}), false);
  assert.equal(isKnownReadOnlyRoute('satori', 'manage_index', undefined), false);
});

test('dev wait outcome and sequential route classification align broker and HTTP batch semantics', () => {
  assert.equal(isUnsuccessfulDevWaitResult({ content: [{ type: 'text', text: 'pending job-1 deadline=2026-01-01T00:00:00Z' }] }), true);
  assert.equal(isUnsuccessfulDevWaitResult({ content: [{ type: 'text', text: 'timeout job-1' }] }), true);
  assert.equal(isUnsuccessfulDevWaitResult({ content: [{ type: 'text', text: 'cancelled job-1' }] }), true);
  assert.equal(isUnsuccessfulDevWaitResult({ content: [{ type: 'text', text: 'failed job-1' }] }), true);
  assert.equal(isUnsuccessfulDevWaitResult({ content: [{ type: 'text', text: 'matched build pueue_task=4 result=Failed(2)\n--- tail ---\nboom' }] }), true);
  assert.equal(isUnsuccessfulDevWaitResult({ content: [{ type: 'text', text: 'matched build pueue_task=4 result=Success\n--- tail ---\nok' }] }), false);
  assert.equal(isUnsuccessfulDevWaitResult({ content: [{ type: 'text', text: 'matched ready file_exists=/tmp/done' }] }), false);
  assert.equal(isUnsuccessfulDevWaitResult('matched build exit=7'), true);
  assert.equal(isUnsuccessfulDevWaitResult('matched build exit=0'), false);
  assert.equal(isUnsuccessfulDevWaitResult('matched build exit=unknown'), true);
  assert.equal(isUnsuccessfulDevWaitResult('matched build require_success=false exit=7'), false);
  assert.equal(isUnsuccessfulDevWaitResult('matched build require_success=false pueue_task=4 result=Failed(7)'), false);
  // Matching text inside a Pueue label is not a cleanup request.
  assert.equal(isUnsuccessfulDevWaitResult('matched build pueue_task=4 result=Failed(7) label=require_success=false'), true);

  // Process evidence is authoritative when present, including a verified exit
  // whose number is unavailable. A matched-only old provider still has the PTY header.
  for (const [status, fields, failed] of [
    ['matched', { exitStatus: 7 }, true],
    ['matched', { exitStatus: 0 }, false],
    ['matched', { exitStatus: null }, true],
    ['matched', { exitStatus: 7, requireSuccess: false }, false],
    ['pending', { requireSuccess: false }, true],
  ]) {
    assert.equal(isUnsuccessfulDevWaitResult({
      content: [{ type: 'text', text: 'no status footer' }],
      _meta: { 'webharness/wait-outcome': { status, ...fields } },
    }), failed);
  }
  assert.equal(isUnsuccessfulDevWaitResult({
    content: [{ type: 'text', text: 'matched build exit=7' }],
    _meta: { 'webharness/wait-outcome': { status: 'matched' } },
  }), true);

  // _meta wait-outcome takes precedence over text.
  assert.equal(isUnsuccessfulDevWaitResult({
    content: [{ type: 'text', text: 'matched innocuous' }],
    _meta: { 'webharness/wait-outcome': { status: 'pending' } },
  }), true);
  assert.equal(isUnsuccessfulDevWaitResult({
    content: [{ type: 'text', text: 'matched innocuous' }],
    _meta: { 'webharness/wait-outcome': { status: 'matched', pueueResult: 'Killed' } },
  }), true);
  assert.equal(isUnsuccessfulDevWaitResult({
    content: [{ type: 'text', text: 'pending text ignored when meta matched' }],
    _meta: { 'webharness/wait-outcome': { status: 'matched', pueueResult: 'Success' } },
  }), false);

  assert.equal(classifySequentialRouteResult('dev', 'exec', {
    content: [{ type: 'text', text: 'running' }],
    _meta: { 'webharness/command-outcome': 'promoted' },
  }), 'promoted');
  assert.equal(classifySequentialRouteResult('dev', 'bash', {
    content: [{ type: 'text', text: 'err\n[exit 1 · 0.1s]' }],
  }), 'failed');
  assert.equal(classifySequentialRouteResult('dev', 'wait', {
    content: [{ type: 'text', text: 'matched build pueue_task=1 result=Failed(1)' }],
  }), 'failed');
  assert.equal(classifySequentialRouteResult('dev', 'wait', {
    content: [{ type: 'text', text: 'matched build pueue_task=1 result=Success' }],
  }), 'succeeded');
  assert.equal(classifySequentialRouteResult('dev', 'read', { isError: true, content: [{ type: 'text', text: 'ENOENT' }] }), 'failed');
});

test('Fast watches and health probes are read-only, general inspection is not', () => {
  assert.equal(isKnownReadOnlyRoute('browser-fast', 'watch'), true);
  assert.equal(isArgumentSensitiveReadOnlyRoute('browser-fast', 'inspect'), true);
  assert.equal(isKnownReadOnlyRoute('browser-fast', 'inspect', { kind: 'health' }), true);
  for (const args of [undefined, null, [], {}, { kind: 'eval' }, { kind: 'console', clear: true }]) {
    assert.equal(isKnownReadOnlyRoute('browser-fast', 'inspect', args), false);
  }
});
