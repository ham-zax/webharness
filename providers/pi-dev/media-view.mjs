import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolveUserPath } from './boundary.mjs';

const maxBytes = 1024 * 1024;
const localInput = ['-protocol_whitelist', 'file', '-format_whitelist',
  'png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,tiff_pipe,gif,apng,mov,matroska,webm,avi,mpeg,mpegts,flv,ogg'];

function run(command, args, signal, input) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      signal, encoding: 'buffer', maxBuffer: maxBytes, timeout: 15000, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return reject(Object.assign(new Error('Media too large. Reduce width or count.'), { code: error.code }));
      }
      if (error.code === 'ENOENT') return reject(new Error(command + ' is required for media viewing'));
      if (error.killed || signal?.aborted) return reject(new Error('Media decoding cancelled or timed out'));
      reject(new Error(command + ' failed: ' + (stderr.toString().trim() || error.message).slice(0, 400)));
    });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.stdin.end(input);
  });
}

async function renderFrame(source, filter, signal, input, codec = 'mjpeg') {
  const bytes = await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-filter_threads', '1', '-threads', '1', ...source,
    '-map', '0:v:0', '-frames:v', '1', '-vf', filter, '-threads', '1',
    '-c:v', codec, '-q:v', '3', '-f', 'image2pipe', 'pipe:1',
  ], signal, input);
  if (!bytes.length) throw new Error('No frame at the requested time. Try an earlier timestamp.');
  return bytes;
}

function image(bytes, mimeType = 'image/jpeg') {
  return { type: 'image', mimeType, data: bytes.toString('base64') };
}

// Pick the strongest change per time bin so one cut cannot crowd out the rest.
async function highlights(file, start, span, count, signal) {
  if (span > 120) throw new Error('Limit highlights to a window of 120 seconds with start and end.');
  const data = await run('ffmpeg', [
    '-v', 'error', '-threads', '1', '-filter_threads', '1', ...localInput,
    '-ss', String(start), '-i', file, '-t', String(span), '-an', '-vf',
    "fps=8,scale=160:90,select='gte(scene,0)',metadata=mode=print:key=lavfi.scene_score:file=-",
    '-f', 'null', '-',
  ], signal);
  const best = new Map();
  for (const m of data.toString().matchAll(/pts_time:([\d.]+)\s+lavfi.scene_score=([\d.]+)/g)) {
    const t = Number(m[1]);
    const bin = Math.floor(t * count / span);
    if (bin < count && Number(m[2]) > (best.get(bin)?.score ?? 0)) {
      best.set(bin, { score: Number(m[2]), time: start + t });
    }
  }
  return best;
}

async function samples(file, args, signal) {
  const { timestamps, frames, count = 4, start = 0, end, sampling } = args;
  if (timestamps || frames) {
    if ((timestamps && frames) || args.count !== undefined || args.start !== undefined || end !== undefined || sampling) {
      throw new Error('Choose timestamps, frames, or window sampling exclusively.');
    }
    return timestamps ?? frames;
  }
  const duration = end ?? Number(await run('ffprobe', [
    '-v', 'error', ...localInput, '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
  ], signal));
  const span = duration - start;
  if (!Number.isFinite(span) || span <= 0) throw new Error('Supply an end after start, or explicit timestamps.');
  const best = sampling === 'highlights' ? await highlights(file, start, span, count, signal) : null;
  return Array.from({ length: count }, (_, i) =>
    Number((best?.get(i)?.time ?? start + (i + 0.5) * span / count).toFixed(6)));
}

async function localMediaPath(defaultCwd, path) {
  const file = await resolveUserPath(defaultCwd, path);
  if (!(await stat(file)).isFile()) throw new Error('Expected a regular local media file');
  return file;
}

function filters(args, width, index, label) {
  const steps = [];
  if (index !== undefined) steps.push('select=eq(n\\,' + index + ')');
  if (args.crop) {
    const { x, y, width: w, height: h } = args.crop;
    steps.push('crop=' + w + ':' + h + ':' + x + ':' + y + ':exact=1');
  }
  const zoom = args.zoom ?? 1;
  steps.push('scale=min(iw*' + zoom + '\\,' + width + '):min(ih*' + zoom + '\\,' + width + '):force_original_aspect_ratio=decrease', 'setsar=1');
  if (label) {
    const size = Math.max(10, Math.min(20, Math.floor(width / 20)));
    steps.push("drawtext=text='" + label + "':fontsize=" + size + ':x=4:y=4:fontcolor=white:box=1:boxcolor=black@0.75:boxborderw=2');
  }
  return steps.join(',');
}

export async function viewMedia(name, args, defaultCwd, parentSignal) {
  const file = await localMediaPath(defaultCwd, args.path);
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(25000)]);
  const sheet = name === 'view_contact_sheet';
  const still = name === 'view_image';
  const width = args.width ?? (sheet ? 320 : still ? 1280 : 640);
  const points = still ? [0] : await samples(file, args, signal);
  const indexed = Boolean(args.frames);
  const cols = Math.min(args.columns ?? Math.ceil(Math.sqrt(points.length)), points.length);
  const grid = cols + 'x' + Math.ceil(points.length / cols);
  let edge = width;
  for (;;) {
    const content = [];
    const tiles = [];
    let total = 0;
    try {
      for (const point of points) {
        const seek = indexed || still ? [] : ['-ss', String(point)];
        const source = [...localInput, ...seek, '-i', file];
        const label = indexed ? 'Frame ' + point : point.toFixed(3) + ' s';
        const filter = filters(args, edge, indexed ? point : undefined, sheet && args.labels !== false && label);
        if (still && edge === width) {
          try {
            return { content: [image(await renderFrame(source, filter, signal, undefined, 'png'), 'image/png')] };
          } catch (error) {
            if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
          }
        }
        const frame = await renderFrame(source, filter, signal);
        total += frame.length;
        if (total > maxBytes) break;
        if (sheet) tiles.push(frame);
        else {
          if (!still) content.push({ type: 'text', text: indexed ? label : 'Requested ' + point + ' s' });
          content.push(image(frame));
        }
      }
      if (total <= maxBytes) {
        if (sheet) {
          const bytes = await renderFrame(['-f', 'mjpeg', '-i', 'pipe:0'],
            'tile=' + grid + ':nb_frames=' + points.length + ':padding=4', signal, Buffer.concat(tiles));
          const unit = indexed ? 'Frame numbers' : 'Requested seconds';
          content.push({ type: 'text', text: unit + ' in row order (' + grid + '): ' + points.join(', ') }, image(bytes));
        }
        if (edge !== width) content.unshift({ type: 'text', text: 'Reduced long edge to ' + edge + ' px for response size.' });
        return { content };
      }
    } catch (error) {
      if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    }
    if (edge <= 64) throw new Error('Media exceeds response budget. Reduce sample count.');
    edge = Math.max(64, Math.floor(edge * 0.65));
  }
}
