import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createUploadLink, publishUploadOrigin, receiveUpload } from '../upload.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'upload-test-')));
  const stateDir = path.join(root, 'state'), home = path.join(root, 'home');
  await fs.mkdir(home);
  await publishUploadOrigin(stateDir, 'https://bridge.example.com/mcp');
  const server = http.createServer(async (req, res) => {
    if (!await receiveUpload(req, res, stateDir)) { res.writeHead(418); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });
  const link = (name, body, extra = {}) => createUploadLink({
    stateDir, defaultCwd: home, path: name, bytes: body.length, sha256: digest(body), maxBytes: 5_000_000, ...extra,
  });
  const send = (url, body, options = {}) => fetch(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`,
    { method: 'PUT', body, ...options });
  return { stateDir, home, link, send };
}

test('a link saves one exact file once', async t => {
  const { stateDir, home, link, send } = await fixture(t);
  const body = Buffer.alloc(3_000_000, 'storyloom');
  const { url } = await link('a.bin', body, { sha256: `sha256:${digest(body).toUpperCase()}` });
  assert.match(url, /^https:\/\/bridge\.example\.com\/upload\/[a-f0-9]{64}$/);
  const token = url.split('/').at(-1);
  for (const name of await fs.readdir(path.join(stateDir, 'uploads'))) {
    assert.doesNotMatch(name + await fs.readFile(path.join(stateDir, 'uploads', name), 'utf8'), new RegExp(token));
  }
  const replies = await Promise.all([send(url, body), send(url, body)]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [201, 404]);
  assert.equal(digest(await fs.readFile(path.join(home, 'a.bin'))), digest(body));
  assert.equal((await send(url, body)).status, 404);
  assert.deepEqual(await fs.readdir(home), ['a.bin']);
});

test('any other content is refused and leaves nothing behind', async t => {
  const { home, link, send } = await fixture(t);
  const body = Buffer.from('expected');
  for (const wrong of ['Expected', 'short', 'much longer than expected']) {
    const { url } = await link('b.txt', body);
    const reply = await send(url, wrong);
    assert.equal(reply.status, 400);
    assert.doesNotMatch(await reply.text(), new RegExp(home));
  }
  assert.deepEqual(await fs.readdir(home), []);
});

test('expired, malformed and non-PUT requests are refused', async t => {
  const { stateDir, link, send } = await fixture(t);
  const { url } = await link('c.txt', Buffer.from('x'));
  assert.equal((await send(url, undefined, { method: 'GET' })).status, 404);
  assert.equal((await send('https://x/upload/../../etc', 'x')).status, 418);
  assert.equal((await send('https://x/upload/abc', 'x')).status, 404);
  const [ticket] = (await fs.readdir(path.join(stateDir, 'uploads'))).filter(name => name.endsWith('.json'));
  const file = path.join(stateDir, 'uploads', ticket);
  await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), expiresAt: Date.now() - 1 }));
  assert.equal((await send(url, 'x')).status, 404);
});

test('existing files and moved folders are never written', async t => {
  const { home, link, send } = await fixture(t);
  const body = Buffer.from('new');
  await fs.mkdir(path.join(home, 'in'));
  await fs.mkdir(path.join(home, 'other'));
  const late = await link('d.txt', body), moved = await link('in/e.txt', body);
  await fs.writeFile(path.join(home, 'd.txt'), 'old');
  await fs.rmdir(path.join(home, 'in'));
  await fs.symlink(path.join(home, 'other'), path.join(home, 'in'));
  assert.equal((await send(late.url, body)).status, 409);
  assert.equal(await fs.readFile(path.join(home, 'd.txt'), 'utf8'), 'old');
  assert.equal((await send(moved.url, body)).status, 409);
  assert.deepEqual(await fs.readdir(path.join(home, 'other')), []);
  await assert.rejects(link('d.txt', body), /already exists/);
});

test('a link needs the exact file, a size within the limit and a public bridge', async t => {
  const { stateDir, link } = await fixture(t);
  const body = Buffer.from('x');
  await assert.rejects(link('f', body, { sha256: undefined }), /write needs content/);
  await assert.rejects(link('f', body, { bytes: 5_000_001 }), /limit/);
  await publishUploadOrigin(stateDir, '');
  await assert.rejects(link('f', body), /public bridge/);
});
