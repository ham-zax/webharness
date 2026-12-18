import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

// The same public wire entry point, inputs, backing spool, and assertions for unchanged
// behavior are used before and after the patch. Baseline mode asserts the two old UX gaps.
const baseline = process.env.WEBHARNESS_OPPI_BASELINE === '1';
const previewBudget = 1800;
const entry = fileURLToPath(new URL('../server.mjs', import.meta.url));

async function fixture(t, { maxSpoolBytes } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-oppi-stdio-'));
  const state = path.join(root, 'state');
  const home = path.join(root, 'home');
  await fs.mkdir(home);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: {
      HOME: home,
      XDG_STATE_HOME: path.join(home, 'state'),
      XDG_CONFIG_HOME: path.join(home, 'config'),
      MCP_DEV_PATH_MODE: 'workspace',
      MCP_DEV_SHELL_MODE: 'unrestricted',
      MCP_DEV_WORKSPACE_ROOT: root,
      MCP_DEV_STATE_DIR: state,
      MCP_DEV_MAX_OUTPUT_BYTES: String(previewBudget),
      ...(maxSpoolBytes === undefined ? {} : { MCP_DEV_MAX_SPOOL_BYTES: String(maxSpoolBytes) }),
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'arm-preview-fixture', version: '1.0.0' });
  t.after(async () => {
    try { await client.close(); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  await client.connect(transport);
  return { client, root, state };
}

const textOf = (result) => result.content.map(block => {
  assert.equal(block.type, 'text');
  return block.text;
}).join('\n');

function exe(raw) {
  return [process.execPath, '-e', 'process.stdout.write(Buffer.from(process.argv[1], "base64"));', raw.toString('base64')];
}

function shellLiteral(word) {
  return "'" + word.replaceAll("'", "'\\''") + "'";
}

const makeProgress = (size = 600) => Buffer.from(
  'ARM_BEGIN λ\r\nkeep:left\rright 雪\r\n' +
  Array.from({ length: size }, (_, i) => 'Downloading fixture ' + String(i + 1).padStart(4, '0') + '/' + String(size).padStart(4, '0') + '\r').join('') +
  '\nARM_END 世界\r\n');

async function recoverBytes(client, logPath) {
  let revision;
  let offset = 0;
  const chunks = [];
  for (let i = 0; i < 20; i += 1) {
    const result = await client.callTool({
      name: 'read',
      arguments: { path: logPath, byte_range: { offset, ...(revision ? { revision } : {}) } },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    const [header, data] = textOf(result).split('\n');
    const current = header.match(/\brevision=(sha256:[0-9a-f]{64})\b/)?.[1];
    assert.ok(current, header);
    if (revision !== undefined) assert.equal(current, revision);
    revision = current;
    chunks.push(Buffer.from(data, 'base64'));
    const next = header.match(/\bnext_offset=(\d+)\b/)?.[1];
    if (!next) {
      const bytes = Buffer.concat(chunks);
      assert.equal(revision, 'sha256:' + createHash('sha256').update(bytes).digest('hex'));
      return bytes;
    }
    assert.ok(Number(next) > offset, header);
    offset = Number(next);
  }
  assert.fail('bounded fixture did not finish byte pagination');
}

function spooled(output, state) {
  const name = output.match(/saved on remote host: ([^\]\n]+)\]/)?.[1];
  assert.ok(name, output);
  assert.equal(path.dirname(name), state);
  const preview = output.split('\n[truncated · ')[0];
  assert.ok(Buffer.byteLength(preview) <= previewBudget, 'the command preview still fits its byte budget');
  return { name, preview };
}

test('native exec and Bash retain all bytes and show a smaller preview of recognized redraws', async (t) => {
  const { client, state } = await fixture(t);
  const raw = makeProgress();
  for (const [name, args] of [
    ['exec', { argv: exe(raw) }],
    ['bash', { command: exe(raw).map(shellLiteral).join(' ') }],
  ]) {
    const reply = await client.callTool({ name, arguments: args });
    assert.notEqual(reply.isError, true, JSON.stringify(reply.content));
    const output = textOf(reply);
    const { name: log, preview } = spooled(output, state);
    assert.match(preview, /ARM_BEGIN λ\r\n/);
    assert.match(preview, /keep:left\rright 雪\r\n/);
    assert.match(preview, /Downloading fixture 0001\/0600/);
    assert.match(preview, /Downloading fixture 0600\/0600/);
    assert.match(preview, /ARM_END 世界\r\n?/);
    assert.doesNotMatch(preview, /\uFFFD/);
    const frames = (preview.match(/Downloading fixture \d+\/0600/g) ?? []).length;
    assert.deepEqual(await recoverBytes(client, path.join('state', path.basename(log))), raw);
    assert.match(output, new RegExp(raw.length + ' bytes total'));
    assert.match(output, /\[exit 0\b.*\]$/);
    t.diagnostic(name + ' visible_frames=' + frames + ' preview_bytes=' + Buffer.byteLength(preview) + ' raw_frames=600 raw_bytes=' + raw.length);
    if (baseline) {
      assert.ok(frames > 4, 'baseline emits routine redraws');
      assert.doesNotMatch(preview, /progress redraws omitted/);
    } else {
      assert.ok(frames >= 2 && frames <= 4, preview);
      assert.match(preview, /progress redraws omitted/);
    }
  }
});

test('literal carriage returns and CRLF remain unchanged; lossless spooling is required for compaction', async (t) => {
  const { client } = await fixture(t);
  const small = makeProgress(9);
  const smallText = textOf(await client.callTool({ name: 'exec', arguments: { argv: exe(small) } }));
  assert.ok(smallText.startsWith(small.toString('utf8')));
  assert.doesNotMatch(smallText, /progress redraws omitted|saved on remote host/);
  const literal = Buffer.from('BEGIN λ\r\n' + Array.from({ length: 300 }, (_, i) => 'record literal ' + (i + 1) + '/300\r').join('') + '\nEND 雪\r\n');
  const large = textOf(await client.callTool({ name: 'exec', arguments: { argv: exe(literal) } }));
  assert.match(large, /record literal 1\/300\rrecord literal 2\/300/);
  assert.match(large, /END 雪/);
  assert.doesNotMatch(large, /progress redraws omitted/);

  const capped = await fixture(t, { maxSpoolBytes: 2600 });
  const raw = makeProgress();
  const output = textOf(await capped.client.callTool({ name: 'exec', arguments: { argv: exe(raw) } }));
  assert.match(output, /retained output capped/);
  assert.doesNotMatch(output, /progress redraws omitted/);
  const { name } = spooled(output, capped.state);
  assert.deepEqual(await recoverBytes(capped.client, path.join('state', path.basename(name))), raw.subarray(0, 2600));
});

function edit(client, entries, extra = {}) {
  return client.callTool({
    name: 'edit',
    arguments: {
      targets: entries.map(([p, oldText, newText]) => ({ path: p, edits: [{ oldText, newText }] })),
      ...extra,
    },
  });
}

test('compact edit gives actual changed lines without adjacent context and leaves receipt/replay semantics intact', async (t) => {
  const { client, root } = await fixture(t);
  const file = path.join(root, 'compact.txt');
  await fs.writeFile(file, 'neighbor marker before\nold λ\nneighbor marker after\n');
  const args = [['compact.txt', 'old λ', 'new 雪']];
  const key = Date.now() + '.' + randomBytes(32).toString('hex');
  const result = await edit(client, args, { diff: 'compact', operation_key: key });
  const text = textOf(result);
  t.diagnostic('compact edit accepted=' + (result.isError !== true) + ' reply_bytes=' + Buffer.byteLength(text));
  if (baseline) {
    assert.equal(result.isError, true, text);
    assert.equal(await fs.readFile(file, 'utf8'), 'neighbor marker before\nold λ\nneighbor marker after\n');
    return;
  }
  assert.notEqual(result.isError, true, text);
  assert.match(text, /^M compact\.txt \(\+1 -1\)/);
  assert.match(text, /^-[^\n]*old λ/m);
  assert.match(text, /^\+[^\n]*new 雪/m);
  assert.doesNotMatch(text, /neighbor marker|\uFFFD/);
  assert.equal(await fs.readFile(file, 'utf8'), 'neighbor marker before\nnew 雪\nneighbor marker after\n');
  assert.equal(result.structuredContent.receipt.state, 'completed');
  const recovered = await client.callTool({ name: 'mutation_status', arguments: { operation_key: key } });
  assert.deepEqual(recovered.structuredContent.receipt, result.structuredContent.receipt);
  const replay = await edit(client, args, { diff: 'compact', operation_key: key });
  assert.match(textOf(replay), /original receipt/);
  assert.doesNotMatch(textOf(replay), /^[-+]/m);
  assert.deepEqual(replay.structuredContent.receipt, result.structuredContent.receipt);
  assert.equal(await fs.readFile(file, 'utf8'), 'neighbor marker before\nnew 雪\nneighbor marker after\n');
});

test('large and multi-file edits remain concise; legacy explicit and default formats still work', async (t) => {
  const { client, root } = await fixture(t);
  const store = (file, text = 'before\nold\nend\n') => fs.writeFile(path.join(root, file), text);
  for (const [p, verbose] of [['default.txt', undefined], ['quiet.txt', false], ['full.txt', true]]) {
    await store(p);
    const result = await edit(client, [[p, 'old', 'new']], verbose === undefined ? {} : { diff: verbose });
    assert.notEqual(result.isError, true, textOf(result));
    if (verbose) assert.match(textOf(result), /^full\.txt\n[\s\S]*before[\s\S]*\+.*new/m);
    else assert.equal(textOf(result), 'M ' + p + ' (+1 -1)');
  }
  await store('large.txt');
  const big = '雪'.repeat(1600);
  const large = await edit(client, [['large.txt', 'old', big]], { diff: 'compact' });
  await store('a.txt');
  await store('b.txt');
  const multiple = await edit(client, [['a.txt', 'old', 'updated a'], ['b.txt', 'old', 'updated b']], { diff: 'compact' });
  if (baseline) {
    assert.equal(large.isError, true);
    assert.equal(multiple.isError, true);
  } else {
    assert.notEqual(large.isError, true, textOf(large));
    assert.match(textOf(large), /M large\.txt \(\+1 -1\)[\s\S]*compact diff omitted/);
    assert.ok(Buffer.byteLength(textOf(large)) < 200, textOf(large));
    assert.doesNotMatch(textOf(large), /雪/);
    assert.equal(await fs.readFile(path.join(root, 'large.txt'), 'utf8'), 'before\n' + big + '\nend\n');
    assert.notEqual(multiple.isError, true, textOf(multiple));
    assert.match(textOf(multiple), /^M a\.txt \(\+1 -1\)\nM b\.txt \(\+1 -1\)[\s\S]*compact diff omitted/);
    assert.doesNotMatch(textOf(multiple), /updated/);
    assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'before\nupdated a\nend\n');
    assert.equal(await fs.readFile(path.join(root, 'b.txt'), 'utf8'), 'before\nupdated b\nend\n');
  }
});

test('native argument diagnostics identify missing fields; present empty content and exact read revisions still work', async (t) => {
  const { client, root } = await fixture(t);
  for (const [name, args, expected] of [
    ['bash', { cmd: 'printf fixture' }, /command/i],
    ['read', { file_path: 'alias.txt' }, /path/i],
    ['edit', {}, /targets/i],
    ['write', { path: 'missing.txt' }, /content/i],
  ]) {
    let thrown;
    let result;
    try { result = await client.callTool({ name, arguments: args }); } catch (err) { thrown = err; }
    assert.ok(thrown || result.isError, JSON.stringify(result));
    assert.match(thrown?.message ?? textOf(result), expected);
  }
  await assert.rejects(fs.stat(path.join(root, 'missing.txt')), { code: 'ENOENT' });
  const empty = await client.callTool({
    name: 'write',
    arguments: { path: 'empty.txt', content: '', expected_bytes: 0 },
  });
  assert.notEqual(empty.isError, true, textOf(empty));
  assert.equal(empty.structuredContent.bytes_written, 0);
  assert.equal(empty.structuredContent.sha256, 'sha256:' + createHash('sha256').update('').digest('hex'));

  const bytes = Buffer.from('λ'.repeat(4500));
  await fs.writeFile(path.join(root, 'revision.txt'), bytes);
  const first = await client.callTool({ name: 'read', arguments: { path: 'revision.txt', byte_range: { offset: 0 } } });
  const head = textOf(first).split('\n')[0];
  const revision = head.match(/revision=(sha256:[0-9a-f]{64})/)?.[1];
  const next = Number(head.match(/next_offset=(\d+)/)?.[1]);
  assert.ok(revision && next > 0, head);
  await fs.writeFile(path.join(root, 'revision.txt'), Buffer.from('π'.repeat(4500)));
  const changed = await client.callTool({ name: 'read', arguments: { path: 'revision.txt', byte_range: { offset: next, revision } } });
  assert.equal(changed.isError, true);
  assert.match(textOf(changed), /READ_REVISION_CHANGED/);
  assert.doesNotMatch(textOf(changed), /encoding=base64/);
});
