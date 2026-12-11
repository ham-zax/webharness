import fs from 'node:fs/promises';
import path from 'node:path';

async function endsWithNewline(file, size) {
  if (size <= 0) return true;
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const buf = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(buf, 0, 1, size - 1);
    return bytesRead === 1 && buf[0] === 0x0a;
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

// A bounded queue prevents slow storage from holding up requests or growing
// memory without limit. Dropped records are counted in the next accepted line.
export function createHttpDiagnosticLog(file, { maxBytes = 10 * 1024 * 1024, maxFiles = 3, maxQueued = 128, maxRecordBytes = 4096 } = {}) {
  let tail = Promise.resolve();
  let pending = 0;
  let dropped = 0;
  let bytes;
  let needsLeadingNewline = false;
  return {
    log(record) {
      if (pending >= maxQueued) { dropped++; return; }
      const priorDropped = dropped;
      const line = `${JSON.stringify({ ...record, ...(dropped ? { dropped_records: dropped } : {}) })}\n`;
      const size = Buffer.byteLength(line);
      if (size > Math.min(maxRecordBytes, maxBytes)) { dropped++; return; }
      dropped = 0;
      pending++;
      tail = tail.then(async () => {
        if (bytes === undefined) {
          await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          try {
            bytes = (await fs.stat(file)).size;
            needsLeadingNewline = bytes > 0 && !(await endsWithNewline(file, bytes));
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            bytes = 0;
            needsLeadingNewline = false;
          }
        }
        const prefix = needsLeadingNewline ? '\n' : '';
        const writeSize = size + prefix.length;
        if (bytes + writeSize > maxBytes) {
          if (maxFiles === 1) await fs.rm(file, { force: true });
          for (let index = maxFiles - 1; index >= 1; index--) {
            try { await fs.rename(index === 1 ? file : `${file}.${index - 1}`, `${file}.${index}`); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
          bytes = 0;
          needsLeadingNewline = false;
        }
        const payload = needsLeadingNewline ? `\n${line}` : line;
        await fs.appendFile(file, payload, { mode: 0o600 });
        bytes += Buffer.byteLength(payload);
        needsLeadingNewline = false;
      }).catch(() => { bytes = undefined; needsLeadingNewline = false; dropped += priorDropped + 1; }).finally(() => { pending--; });
    },
    flush: () => tail,
  };
}
