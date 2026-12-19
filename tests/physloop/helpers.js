/**
 * test/helpers.js — Deterministic offline test fakes (clock, deferreds,
 * mock fetch, mock audio adapter, mock browser document/window).
 */

export function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function flushMicrotasks(ticks = 8) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

export class FakeClock {
  constructor(startMs = 1_760_000_000_000) {
    this._now = startMs;
    this._nextId = 1;
    this._timers = new Map();
  }

  now() {
    return this._now;
  }

  setTimeout(fn, delayMs) {
    const id = this._nextId++;
    const runAt = this._now + Math.max(0, Number(delayMs) || 0);
    this._timers.set(id, { id, fn, runAt });
    return id;
  }

  clearTimeout(id) {
    this._timers.delete(id);
  }

  pendingCount() {
    return this._timers.size;
  }

  async advance(ms) {
    const target = this._now + ms;
    while (true) {
      let next = null;
      for (const entry of this._timers.values()) {
        if (entry.runAt <= target) {
          if (!next || entry.runAt < next.runAt || (entry.runAt === next.runAt && entry.id < next.id)) {
            next = entry;
          }
        }
      }
      if (!next) {
        break;
      }
      this._timers.delete(next.id);
      this._now = next.runAt;
      next.fn();
      await flushMicrotasks();
    }
    this._now = target;
    await flushMicrotasks();
  }
}

export function jsonResponse(body, { status = 200, ok = status >= 200 && status < 300 } = {}) {
  return {
    ok,
    status,
    async json() {
      return body;
    },
  };
}

export function createMockAudioAdapter() {
  let acquireCalls = 0;
  let activeSessions = 0;
  let maxConcurrentSessions = 0;
  let stopCalls = 0;
  let currentSession = null;
  const sessions = [];
  let customAcquire = null;

  const adapter = {
    async acquire({ onSample, onError, onTrackEnded, signal } = {}) {
      acquireCalls++;
      if (customAcquire) {
        return customAcquire({ onSample, onError, onTrackEnded, signal });
      }
      if (signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      activeSessions++;
      if (activeSessions > maxConcurrentSessions) {
        maxConcurrentSessions = activeSessions;
      }
      let stopped = false;
      const session = {
        id: acquireCalls,
        stopped: false,
        emitSample(sample) {
          if (!stopped && typeof onSample === 'function') {
            onSample(sample);
          }
        },
        emitError(err) {
          if (!stopped && typeof onError === 'function') {
            onError(err);
          }
        },
        emitTrackEnded() {
          if (!stopped && typeof onTrackEnded === 'function') {
            onTrackEnded();
          }
        },
        stop() {
          if (!stopped) {
            stopped = true;
            session.stopped = true;
            stopCalls++;
            activeSessions--;
            if (currentSession === session) {
              currentSession = null;
            }
          }
          return Promise.resolve();
        },
      };
      currentSession = session;
      sessions.push(session);
      return { stop: session.stop };
    },
    setCustomAcquire(fn) {
      customAcquire = fn;
    },
    get acquireCalls() {
      return acquireCalls;
    },
    get activeSessions() {
      return activeSessions;
    },
    get maxConcurrentSessions() {
      return maxConcurrentSessions;
    },
    get stopCalls() {
      return stopCalls;
    },
    get currentSession() {
      return currentSession;
    },
    get sessions() {
      return sessions;
    },
  };

  return adapter;
}

export function createMockEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) {
        listeners.set(type, new Set());
      }
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) {
        fn(event);
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
  };
}
