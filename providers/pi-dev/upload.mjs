// One-time upload links. Dev writes a ticket for one exact file, and the public
// bridge accepts that file once. Large files then skip the model's context.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveDestination, writeAll } from './import-file.mjs';
import { withMutationPath } from './mutation-coordinator.mjs';

const TTL_MS = 10 * 60 * 1000;
const MAX_TICKETS = 64;
const UPLOAD_PATH = /^\/upload\/([a-f0-9]{64})$/u;
const TICKET_NAME = /^[a-f0-9]{64}\.json$/u;

const sha256 = value => createHash('sha256').update(value).digest('hex');
const folder = stateDir => path.join(stateDir, 'uploads');

function uploadError(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

/** The bridge records its public origin here, because Dev does not receive deployment settings. */
export async function publishUploadOrigin(stateDir, publicUrl) {
  const file = path.join(folder(stateDir), 'origin');
  let url;
  try { url = new URL(publicUrl); } catch {}
  if (url?.protocol !== 'https:') {
    await fs.rm(file, { force: true });
    return;
  }
  await fs.mkdir(folder(stateDir), { recursive: true, mode: 0o700 });
  const partial = `${file}.${randomUUID()}`;
  await fs.writeFile(partial, url.origin, { mode: 0o600, flag: 'wx' });
  await fs.rename(partial, file);
}

export async function createUploadLink({ stateDir, defaultCwd, path: requested, bytes, sha256: digest, maxBytes }) {
  if (bytes === undefined || !digest) {
    throw uploadError('UPLOAD_ARGUMENTS', 'write needs content. To get an upload link instead, give expected_bytes and expected_sha256');
  }
  if (bytes > maxBytes) throw uploadError('UPLOAD_TOO_LARGE', `File exceeds the ${maxBytes}-byte import limit`);
  let origin;
  try {
    origin = await fs.readFile(path.join(folder(stateDir), 'origin'), 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    throw uploadError('UPLOAD_UNAVAILABLE', 'Upload links need the public bridge, which is not running here. Send content instead');
  }
  const destination = await resolveDestination(defaultCwd, requested);
  if (await fs.lstat(destination).catch(() => null)) throw uploadError('UPLOAD_DESTINATION_EXISTS', 'destination already exists');

  let open = 0;
  for (const name of await fs.readdir(folder(stateDir))) {
    if (!TICKET_NAME.test(name)) continue;
    const file = path.join(folder(stateDir), name);
    const stat = await fs.stat(file).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > TTL_MS) await fs.rm(file, { force: true });
    else if (stat) open += 1;
  }
  if (open >= MAX_TICKETS) throw uploadError('UPLOAD_TOO_MANY', 'Too many unused upload links. Wait ten minutes');

  const token = randomBytes(32).toString('hex');
  const expiresAt = Date.now() + TTL_MS;
  // Only the token's hash is stored, so reading the state folder does not reveal a usable link.
  await fs.writeFile(path.join(folder(stateDir), `${sha256(token)}.json`), JSON.stringify({
    destination, bytes, sha256: digest.toLowerCase().replace(/^sha256:/u, ''), expiresAt,
  }), { mode: 0o600, flag: 'wx' });
  return { url: `${origin}/upload/${token}`, expires_at: new Date(expiresAt).toISOString() };
}

async function claimTicket(stateDir, token) {
  const file = path.join(folder(stateDir), `${sha256(token)}.json`);
  const claimed = `${file}.${randomUUID()}.used`;
  try {
    await fs.rename(file, claimed); // Only one request can win the rename.
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const ticket = JSON.parse(await fs.readFile(claimed, 'utf8'));
    return ticket.expiresAt > Date.now() ? ticket : null;
  } finally {
    await fs.rm(claimed, { force: true });
  }
}

async function save(req, { destination, bytes, sha256: expected }) {
  const parent = path.dirname(destination);
  if (await fs.realpath(parent).catch(() => null) !== parent) {
    throw uploadError('UPLOAD_DESTINATION_CHANGED', 'destination folder changed after the link was made', 409);
  }
  const partial = path.join(parent, `.webharness-upload-${randomUUID()}.partial`);
  const handle = await fs.open(partial,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of req) {
      if (size + chunk.length > bytes) throw uploadError('UPLOAD_MISMATCH', 'file is larger than expected_bytes');
      await writeAll(handle, chunk, size);
      hash.update(chunk);
      size += chunk.length;
    }
    if (size !== bytes || hash.digest('hex') !== expected) {
      throw uploadError('UPLOAD_MISMATCH', 'file does not match expected_bytes and expected_sha256');
    }
    await handle.chmod(0o666 & ~process.umask());
    await handle.sync();
    await withMutationPath(destination, async () => {
      try {
        await fs.link(partial, destination);
      } catch (error) {
        if (error?.code === 'EEXIST') throw uploadError('UPLOAD_DESTINATION_EXISTS', 'destination already exists', 409);
        throw error;
      }
    });
  } finally {
    await handle.close().catch(() => undefined);
    await fs.rm(partial, { force: true });
  }
}

/** Answer an upload request. Returns false when the request is for something else. */
export async function receiveUpload(req, res, stateDir) {
  const pathname = req.url?.split('?')[0] ?? '';
  if (!pathname.startsWith('/upload/')) return false;
  const reply = (status, body) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
    res.end(`${JSON.stringify(body)}\n`);
  };
  try {
    const token = req.method === 'PUT' ? UPLOAD_PATH.exec(pathname)?.[1] : undefined;
    const ticket = token && await claimTicket(stateDir, token);
    if (!ticket) {
      reply(404, { error: 'UPLOAD_LINK_INVALID', message: 'This link is unknown, used or expired. Ask for a new one' });
      return true;
    }
    await save(req, ticket);
    reply(201, { bytes: ticket.bytes, sha256: `sha256:${ticket.sha256}` });
  } catch (error) {
    // Unexpected errors can name private paths, so only our own messages leave the host.
    if (error?.status) reply(error.status, { error: error.code, message: `${error.message}. The link is used up; ask for a new one` });
    else reply(500, { error: 'UPLOAD_FAILED', message: 'The file was not saved. Ask for a new link' });
  }
  return true;
}
