import fsSync from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import {
  evaluateWatchRecord,
  isValidWatchId,
  parsePueueTaskOutcome,
  probePueueStatus,
  readPushWatchRecord,
  resolveClaiveStateDir,
  resolvePushHostId,
  resolvePushWatchDir,
} from '../pi-dev/push-watch.mjs';

import { pueueAttemptForTask, pueueAttemptKey } from '../pi-dev/pueue-identity.mjs';

const DEFAULT_FALLBACK_INTERVAL_MS = 15_000;
const DEFAULT_MAX_CACHE_ENTRIES = 256;
const MAX_WAIT_SECONDS = 25;

export class PushHub {
  constructor({
    hostId = resolvePushHostId(),
    socketPath = null,
    watchDir = resolvePushWatchDir(),
    claiveStateDir = resolveClaiveStateDir(),
    pueueBin = 'pueue',
    execFileImpl,
    env = process.env,
    fallbackIntervalMs = DEFAULT_FALLBACK_INTERVAL_MS,
    maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES,
    now = () => Date.now(),
  } = {}) {
    this.hostId = hostId;
    this.socketPath = socketPath;
    this.watchDir = watchDir;
    this.claiveStateDir = claiveStateDir;
    this.pueueBin = pueueBin;
    this.execFileImpl = execFileImpl;
    this.env = env;
    this.fallbackIntervalMs = fallbackIntervalMs;
    this.maxCacheEntries = maxCacheEntries;
    this.now = now;

    this._waiters = new Map();
    this._recentPueueCompletions = new Map();
    this._fallbackTimer = null;
    this._pueueRefreshInFlight = null;
    this._pueueRefreshQueued = false;
    this._lastPueueTasks = null;
    this._lastPueueError = null;
    this._lastCheckedMs = 0;
    this._probeCount = 0;
    this._wakeCount = 0;
    this._socketServer = null;
    this._claiveWatchers = [];
    this._claiveDebounceTimer = null;
    this._closed = false;
  }

  get probeCount() {
    return this._probeCount;
  }

  get wakeCount() {
    return this._wakeCount;
  }

  get activeWaiterCount() {
    return this._waiters.size;
  }

  start() {
    if (!this.socketPath || this._socketServer || this._closed) return;
    try {
      fsSync.unlinkSync(this.socketPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const server = createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        if (req.method === 'POST' && (req.url === '/wake' || req.url?.startsWith('/wake?'))) {
          this._wakeCount += 1;
          void this.triggerWake();
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('ok\n');
          return;
        }
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not_found\n');
      });
    });
    server.listen(this.socketPath, () => {
      try {
        fsSync.chmodSync(this.socketPath, 0o600);
      } catch {
        // Ignore if socket disappeared during shutdown.
      }
    });
    server.on('error', (error) => {
      // Never crash the HTTP adapter on a transient wake-socket error, but keep failures visible.
      process.stderr.write(`PushHub wake socket warning (${this.socketPath}): ${error instanceof Error ? error.message : String(error)}\n`);
    });
    this._socketServer = server;
  }

  close() {
    this._closed = true;
    this._stopFallbackTimer();
    this._stopClaiveWatchers();
    for (const waiter of this._waiters.values()) {
      waiter.notify();
    }
    this._waiters.clear();
    if (this._socketServer) {
      try {
        this._socketServer.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      this._socketServer = null;
    }
    if (this.socketPath) {
      try {
        fsSync.unlinkSync(this.socketPath);
      } catch {
        // Ignore missing socket during shutdown.
      }
    }
  }

  _hasPueueWaiters() {
    for (const waiter of this._waiters.values()) {
      if (waiter.needsPueue) return true;
    }
    return false;
  }

  _watchedClaiveIds() {
    const ids = new Set();
    for (const waiter of this._waiters.values()) {
      for (const id of waiter.claiveIds) ids.add(id);
    }
    return ids;
  }

  _syncClaiveWatchers() {
    this._stopClaiveWatchers();
    if (this._closed) return;
    const ids = this._watchedClaiveIds();
    if (ids.size === 0) return;

    const scheduleClaiveWake = () => {
      if (this._closed || this._claiveDebounceTimer) return;
      this._claiveDebounceTimer = setTimeout(() => {
        this._claiveDebounceTimer = null;
        this._lastCheckedMs = this.now();
        this._notifyWaiters();
      }, 40);
      this._claiveDebounceTimer.unref?.();
    };

    const watchPath = (target) => {
      if (!fsSync.existsSync(target)) return;
      try {
        const watcher = fsSync.watch(target, { persistent: false }, scheduleClaiveWake);
        watcher.on('error', () => {});
        this._claiveWatchers.push(watcher);
      } catch {
        // Fallback timer covers systems/dirs where fs.watch is unavailable.
      }
    };

    watchPath(path.join(this.claiveStateDir, 'inbox.jsonl'));
    for (const id of ids) {
      watchPath(path.join(this.claiveStateDir, id));
    }
  }

  _stopClaiveWatchers() {
    if (this._claiveDebounceTimer) {
      clearTimeout(this._claiveDebounceTimer);
      this._claiveDebounceTimer = null;
    }
    for (const watcher of this._claiveWatchers) {
      try { watcher.close(); } catch {}
    }
    this._claiveWatchers = [];
  }

  _recordPueueCompletions(tasksMap) {
    if (!tasksMap || typeof tasksMap !== 'object') return;
    for (const [idStr, task] of Object.entries(tasksMap)) {
      const identity = pueueAttemptForTask(Number(idStr), task);
      const key = pueueAttemptKey(identity);
      if (!key || String(identity.id) !== idStr) continue;
      const outcome = parsePueueTaskOutcome(task);
      if (outcome.state !== 'done') continue;
      if (this._recentPueueCompletions.has(key)) this._recentPueueCompletions.delete(key);
      this._recentPueueCompletions.set(key, outcome);
      while (this._recentPueueCompletions.size > this.maxCacheEntries) {
        const oldest = this._recentPueueCompletions.keys().next().value;
        this._recentPueueCompletions.delete(oldest);
      }
    }
  }

  _ensureFallbackTimer() {
    if (this._closed || this._waiters.size === 0 || this._fallbackTimer) return;
    if (!Number.isFinite(this.fallbackIntervalMs) || this.fallbackIntervalMs <= 0) return;
    this._fallbackTimer = setInterval(() => {
      if (this._waiters.size === 0) {
        this._stopFallbackTimer();
        return;
      }
      void this.triggerWake();
    }, this.fallbackIntervalMs);
    this._fallbackTimer.unref?.();
  }

  _stopFallbackTimer() {
    if (this._fallbackTimer) {
      clearInterval(this._fallbackTimer);
      this._fallbackTimer = null;
    }
  }

  _notifyWaiters() {
    for (const waiter of this._waiters.values()) {
      waiter.notify();
    }
  }

  async triggerWake({ forcePueue = false } = {}) {
    if (this._closed) return;
    if (forcePueue || this._hasPueueWaiters()) {
      await this.triggerPueueRefresh();
      return;
    }
    this._lastCheckedMs = this.now();
    this._notifyWaiters();
  }

  async triggerPueueRefresh() {
    if (this._closed) return;
    if (this._pueueRefreshInFlight) {
      this._pueueRefreshQueued = true;
      return this._pueueRefreshInFlight;
    }
    const runLoop = async () => {
      do {
        this._pueueRefreshQueued = false;
        try {
          this._probeCount += 1;
          const tasks = await probePueueStatus({
            pueueBin: this.pueueBin,
            execFileImpl: this.execFileImpl,
            env: this.env,
          });
          this._lastPueueTasks = tasks;
          this._lastPueueError = null;
          this._lastCheckedMs = this.now();
          this._recordPueueCompletions(tasks);
        } catch (error) {
          this._lastPueueTasks = null;
          this._lastPueueError = error;
          this._lastCheckedMs = this.now();
        }
        this._notifyWaiters();
      } while (this._pueueRefreshQueued && !this._closed);
    };
    this._pueueRefreshInFlight = runLoop().finally(() => {
      this._pueueRefreshInFlight = null;
    });
    return this._pueueRefreshInFlight;
  }

  async waitForWatch(watchId, {
    waitSeconds = MAX_WAIT_SECONDS,
    signal,
    isAuthorized = () => true,
  } = {}) {
    if (this._closed) return { state: 'closed' };
    if (!isValidWatchId(watchId)) return { state: 'invalid_watch' };
    const record = readPushWatchRecord(watchId, this.watchDir);
    if (!record) return { state: 'not_found' };
    if (record.host !== this.hostId) {
      return { state: 'host_mismatch', expectedHost: this.hostId, watchHost: record.host };
    }
    if (this.now() >= record.expiresAtMs) {
      return { state: 'expired' };
    }

    const needsPueue = Boolean(record.pueue?.length);
    const claiveIds = (record.claive || []).map((w) => w.id);
    const clampedWaitMs = Math.max(0, Math.min(MAX_WAIT_SECONDS, Number(waitSeconds) || 0)) * 1000;
    const deadlineMs = Math.min(this.now() + clampedWaitMs, record.expiresAtMs);

    return new Promise((resolve) => {
      let settled = false;
      let initialReady = false;
      let timeoutHandle = null;
      const waiterToken = Symbol('waiter');

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        if (timeoutHandle) clearTimeout(timeoutHandle);
        this._waiters.delete(waiterToken);
        if (this._waiters.size === 0) this._stopFallbackTimer();
        if (claiveIds.length > 0) this._syncClaiveWatchers();
        signal?.removeEventListener('abort', onAbort);
        resolve(payload);
      };

      const evaluateCurrent = (allowPendingReturn) => {
        if (settled) return;
        if (this._closed) {
          finish({ state: 'closed' });
          return;
        }
        if (!initialReady) return;
        if (!isAuthorized()) {
          finish({ state: 'unauthorized' });
          return;
        }
        if (this.now() >= record.expiresAtMs) {
          finish({ state: 'expired' });
          return;
        }
        if (needsPueue && this._lastPueueError) {
          finish({ state: 'source_unavailable', error: this._lastPueueError });
          return;
        }
        if (needsPueue && this._lastPueueTasks === null) return;

        const evaluation = evaluateWatchRecord(record, {
          livePueueTasks: this._lastPueueTasks,
          recentPueueCompletions: this._recentPueueCompletions,
          claiveStateDir: this.claiveStateDir,
        });
        if (evaluation.all_ready) {
          finish({
            state: 'ready',
            host: this.hostId,
            watch_id: record.id,
            checked_at: new Date(this._lastCheckedMs || this.now()).toISOString(),
            ...evaluation,
          });
          return;
        }
        if (allowPendingReturn) {
          finish({
            state: 'pending',
            host: this.hostId,
            watch_id: record.id,
            checked_at: new Date(this._lastCheckedMs || this.now()).toISOString(),
            ...evaluation,
          });
        }
      };

      const onAbort = () => finish({ state: 'aborted' });

      this._waiters.set(waiterToken, {
        needsPueue,
        claiveIds,
        notify: () => evaluateCurrent(false),
      });
      this._ensureFallbackTimer();
      if (claiveIds.length > 0) this._syncClaiveWatchers();
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }

      const initialCheck = needsPueue ? this.triggerPueueRefresh() : Promise.resolve();
      void initialCheck.then(() => {
        if (settled) return;
        initialReady = true;
        evaluateCurrent(false);
        if (settled) return;
        const remainingMs = Math.max(0, deadlineMs - this.now());
        if (remainingMs === 0) {
          evaluateCurrent(true);
          return;
        }
        timeoutHandle = setTimeout(() => {
          evaluateCurrent(true);
        }, remainingMs);
        timeoutHandle.unref?.();
      });
    });
  }
}
