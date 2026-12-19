/**
 * physloop-controller.js — Lease-gated numeric telemetry controller for ReelRoom.
 *
 * Server contract:
 * - GET  /api/physloop/listen?app=reelroom&fg=1
 *     Requires strict listen === true AND owner === 'reelroom' to acquire mic.
 *     15 s server lease renewed every 5 s.
 * - POST /api/physloop/audio
 *     { source: 'iphone', app: 'reelroom', fg: 1, samples: [{ t, rms_db, breath_bpm, breath_conf }] }
 *     Batches 5 numeric samples; never stores or transmits raw audio.
 * - POST /api/physloop/release
 *     { app: 'reelroom' } on end / background / leave / cap.
 *
 * Safety guarantees:
 * - No acquisition on legacy server (missing owner), wrong owner, or stale/late response.
 * - Stops mic immediately on lease loss / handover, and at 15 s lease expiry on server outage (<= 60 s).
 * - Continues lease polling while film mic is recording (setFilmMicBusy(true)), with zero telemetry
 *   capture or audio posts during recording.
 * - Enforces hard 4-hour wall-clock night cap even across temporary suspension; never auto-restarts
 *   after cap until an explicit startNewNight() / start({ newNight: true }).
 * - Single-flight poll and POST loops, monotonic generation counters, and serialized teardown/acquire
 *   prevent concurrent requests, races, and leaked MediaStream tracks.
 */

import {
  DEFAULT_BATCH_SIZE,
  buildAudioPayload,
  formatSample,
} from './physloop-features.js';
import { createBrowserAudioAdapter } from './physloop-audio-adapter.js';

export const DEFAULTS = Object.freeze({
  app: 'reelroom',
  source: 'iphone',
  pollIntervalMs: 5_000,
  leaseMs: 15_000,
  maxOutageMs: 60_000,
  pollTimeoutMs: 4_500,
  postTimeoutMs: 10_000,
  batchSize: DEFAULT_BATCH_SIZE,
  maxPendingBatches: 2,
  maxSessionMs: 4 * 60 * 60 * 1000, // 4 hours
});

export function createDefaultClock() {
  return {
    now: () => Date.now(),
    monotonicNow: () =>
      typeof globalThis.performance?.now === 'function'
        ? globalThis.performance.now()
        : Date.now(),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
}

function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return '';
  }
  return rawUrl.trim().replace(/\/+$/, '');
}

export class PhysloopController {
  constructor(options = {}) {
    if (typeof options.getCredentials !== 'function') {
      throw new TypeError('PhysloopController requires a getCredentials() callback');
    }

    this._getCredentials = options.getCredentials;
    this._fetch =
      options.fetch ??
      ((...args) => {
        if (typeof globalThis.fetch !== 'function') {
          return Promise.reject(new Error('fetch is not available'));
        }
        return globalThis.fetch(...args);
      });
    this._clock = options.clock ?? createDefaultClock();
    this._audioAdapter =
      options.audioAdapter ??
      createBrowserAudioAdapter(options.audioAdapterOptions);

    this._app = options.app ?? DEFAULTS.app;
    this._source = options.source ?? DEFAULTS.source;
    this._pollIntervalMs = options.pollIntervalMs ?? DEFAULTS.pollIntervalMs;
    this._leaseMs = options.leaseMs ?? DEFAULTS.leaseMs;
    this._maxOutageMs = options.maxOutageMs ?? DEFAULTS.maxOutageMs;
    this._effectiveLeaseMs = Math.min(this._leaseMs, this._maxOutageMs);
    this._pollTimeoutMs = options.pollTimeoutMs ?? DEFAULTS.pollTimeoutMs;
    this._postTimeoutMs = options.postTimeoutMs ?? DEFAULTS.postTimeoutMs;
    this._batchSize = options.batchSize ?? DEFAULTS.batchSize;
    this._maxPendingBatches = options.maxPendingBatches ?? DEFAULTS.maxPendingBatches;
    this._maxSessionMs = options.maxSessionMs ?? DEFAULTS.maxSessionMs;

    this._onStateChange = options.onStateChange ?? null;
    this._onError = options.onError ?? null;
    this._onTelemetrySent = options.onTelemetrySent ?? null;

    // Lifecycle & mode flags
    this._destroyed = false;
    this._enabled = options.enabled ?? true;
    this._active = false;
    this._suspended = false;
    this._foreground = options.initialForeground ?? true;
    this._filmMicBusy = false;
    this._capped = false;
    this._micPermissionDenied = false;

    // Session & lease timestamps
    this._nightStartedAt = null;
    this._leased = false;
    this._leaseExpiresAt = null;
    this._leaseExpiresAtMono = null;
    this._outageStartedAt = null;
    this._outageStartedAtMono = null;
    this._capTimerMonoDeadline = null;
    this._needsRelease = false;
    this._lastStopReason = null;

    // Concurrency & generation guards
    this._sessionGen = 0;
    this._pollSeq = 0;
    this._pollInFlight = false;
    this._activePollAbort = null;

    this._captureGen = 0;
    this._captureState = 'idle'; // 'idle' | 'acquiring' | 'capturing'
    this._captureHandle = null;
    this._activeAcquireAbort = null;
    this._stoppingPromise = null;

    // Telemetry batching (numeric features only, never raw audio)
    this._sampleBuffer = [];
    this._pendingBatches = [];
    this._postSeq = 0;
    this._postInFlight = false;
    this._activePostAbort = null;

    // Timers
    this._pollTimer = null;
    this._leaseTimer = null;
    this._capTimer = null;
  }

  // ── Public API ────────────────────────────────────────────────

  setEnabled(enabled, { keepalive = false } = {}) {
    if (this._destroyed) {
      return Promise.resolve();
    }
    const next = Boolean(enabled);
    if (next === this._enabled) {
      if (!next && (this._active || this._captureState !== 'idle' || this._needsRelease)) {
        return this.stop({ keepalive });
      }
      return Promise.resolve();
    }
    this._enabled = next;
    if (!next) {
      return this.stop({ keepalive });
    }
    this._emitState();
    return Promise.resolve();
  }

  resetNight() {
    if (this._destroyed) {
      return;
    }
    this._clearCapTimer();
    this._nightStartedAt = null;
    this._capped = false;
    this._micPermissionDenied = false;
  }

  start(opts = {}) {
    if (this._destroyed || !this._enabled) {
      return false;
    }
    if (opts && opts.newNight === true) {
      return this.startNewNight();
    }
    if (this._capped || this._checkCap()) {
      return false;
    }
    if (this._nightStartedAt === null) {
      this._nightStartedAt = this._clock.now()-Math.max(0,Number(opts.elapsedMs)||0);
      if(this._checkCap())return false;
    }
    if (this._active && !this._suspended) {
      return true;
    }
    this._active = true;
    this._suspended = false;
    this._lastStopReason = null;
    this._armCapTimer();
    if (this._foreground) {
      this._startPolling();
    }
    this._emitState();
    return true;
  }

  startNewNight() {
    if (this._destroyed || !this._enabled) {
      return false;
    }
    this._sessionGen++;
    this._clearPollTimer();
    this._clearLeaseTimer();
    this._clearCapTimer();
    this._abortActivePoll();
    this._stopCapture('new_night');

    this._capped = false;
    this._micPermissionDenied = false;
    this._leased = false;
    this._leaseExpiresAt = null;
    this._leaseExpiresAtMono = null;
    this._outageStartedAt = null;
    this._outageStartedAtMono = null;
    this._lastStopReason = null;
    this._nightStartedAt = this._clock.now();
    this._active = true;
    this._suspended = false;

    this._armCapTimer();
    if (this._foreground) {
      this._startPolling();
    }
    this._emitState();
    return true;
  }

  stop({ keepalive = false } = {}) {
    if (this._destroyed) {
      return Promise.resolve();
    }
    this._sessionGen++;
    this._clearPollTimer();
    this._clearLeaseTimer();
    this._clearCapTimer();
    this._abortActivePoll();

    this._active = false;
    this._suspended = false;
    this._leased = false;
    this._leaseExpiresAt = null;
    this._leaseExpiresAtMono = null;
    this._outageStartedAt = null;
    this._outageStartedAtMono = null;
    this._lastStopReason = this._enabled ? 'stopped' : 'disabled';

    const stopCapPromise = this._stopCapture(this._enabled ? 'stop' : 'disabled');
    const releasePromise = this._sendRelease({ keepalive });
    this._emitState();
    return Promise.all([stopCapPromise, releasePromise]).then(() => undefined);
  }

  suspend() {
    if (this._destroyed || !this._active || this._suspended) {
      return Promise.resolve();
    }
    this._sessionGen++;
    this._clearPollTimer();
    this._clearLeaseTimer();
    this._clearCapTimer();
    this._abortActivePoll();

    this._suspended = true;
    this._leased = false;
    this._leaseExpiresAt = null;
    this._leaseExpiresAtMono = null;
    this._outageStartedAt = null;
    this._outageStartedAtMono = null;
    this._lastStopReason = 'suspended';

    const stopCapPromise = this._stopCapture('suspend');
    const releasePromise = this._sendRelease({ keepalive: false });
    this._emitState();
    return Promise.all([stopCapPromise, releasePromise]).then(() => undefined);
  }

  resume() {
    if (this._destroyed || !this._enabled || !this._active) {
      return false;
    }
    if (this._capped || this._checkCap()) {
      return false;
    }
    if (!this._suspended) {
      return true;
    }
    this._suspended = false;
    this._micPermissionDenied = false;
    this._lastStopReason = null;
    this._armCapTimer();
    if (this._foreground) {
      this._startPolling();
    }
    this._emitState();
    return true;
  }

  setActive(active) {
    if (active) {
      if (!this._enabled || this._capped || this._checkCap()) {
        return false;
      }
      if (this._active && this._suspended) {
        return this.resume();
      }
      return this.start();
    }
    if (this._active && !this._suspended) {
      this.suspend();
    }
    return false;
  }

  setForeground(isForeground) {
    if (this._destroyed) {
      return;
    }
    const fg = Boolean(isForeground);
    if (fg === this._foreground) {
      return;
    }
    this._foreground = fg;

    if (!fg) {
      this._sessionGen++;
      this._clearPollTimer();
      this._clearLeaseTimer();
      this._clearCapTimer();
      this._abortActivePoll();

      this._leased = false;
      this._leaseExpiresAt = null;
      this._leaseExpiresAtMono = null;
      this._outageStartedAt = null;
      this._outageStartedAtMono = null;
      this._lastStopReason = 'background';

      this._stopCapture('background');
      this._sendRelease({ keepalive: true });
      this._emitState();
      return;
    }

    if (this._capped || this._checkCap()) {
      this._emitState();
      return;
    }

    if (this._canPoll()) {
      this._lastStopReason = null;
      this._armCapTimer();
      this._startPolling();
    }
    this._emitState();
  }

  handlePageLeave() {
    if (this._destroyed) {
      return;
    }
    this._foreground = false;
    this._sessionGen++;
    this._clearPollTimer();
    this._clearLeaseTimer();
    this._clearCapTimer();
    this._abortActivePoll();

    this._leased = false;
    this._leaseExpiresAt = null;
    this._leaseExpiresAtMono = null;
    this._outageStartedAt = null;
    this._outageStartedAtMono = null;
    this._lastStopReason = 'page_leave';

    this._stopCapture('page_leave');
    this._sendRelease({ keepalive: true });
    this._emitState();
  }

  setFilmMicBusy(busy) {
    if (this._destroyed) {
      return;
    }
    const isBusy = Boolean(busy);
    if (isBusy === this._filmMicBusy) {
      return;
    }
    this._filmMicBusy = isBusy;

    if (isBusy) {
      // Stop physloop capture and drop partial telemetry, but KEEP lease polling!
      const stopped=this._stopCapture('film_mic_busy');
      this._emitState();
      return stopped;
    }

    if (this._capped || this._checkCap()) {
      this._emitState();
      return;
    }

    // Resume capture immediately if we still hold a valid unexpired lease.
    if (this._shouldCapture()) {
      this._ensureCapturing();
    }
    this._emitState();
  }

  getState() {
    this._checkCap();
    const nowWall = this._clock.now();
    const nowMono = this._monotonicNow();
    const leased = this._hasValidLease(nowWall, nowMono);
    let status = 'idle';
    if (this._destroyed) {
      status = 'destroyed';
    } else if (this._capped) {
      status = 'capped';
    } else if (!this._enabled) {
      status = 'disabled';
    } else if (!this._active) {
      status = 'stopped';
    } else if (this._suspended) {
      status = 'suspended';
    } else if (!this._foreground) {
      status = 'background';
    } else if (this._filmMicBusy) {
      status = leased ? 'film_mic_busy_leased' : 'film_mic_busy';
    } else if (this._captureState === 'capturing') {
      status = 'capturing';
    } else if (this._captureState === 'acquiring') {
      status = 'acquiring';
    } else if (leased) {
      status = 'leased';
    } else {
      status = 'polling';
    }

    return {
      status,
      enabled: this._enabled,
      active: this._active,
      suspended: this._suspended,
      foreground: this._foreground,
      filmMicBusy: this._filmMicBusy,
      capped: this._capped,
      micPermissionDenied: this._micPermissionDenied,
      leased,
      capturing: this._captureState === 'capturing',
      acquiring: this._captureState === 'acquiring',
      nightStartedAt: this._nightStartedAt,
      leaseExpiresAt: this._leaseExpiresAt,
      bufferedSamples: this._sampleBuffer.length,
      pendingBatches: this._pendingBatches.length,
      lastStopReason: this._lastStopReason,
    };
  }

  destroy() {
    if (this._destroyed) {
      return Promise.resolve();
    }
    const p = this.stop();
    this._destroyed = true;
    this._emitState();
    return p;
  }

  // ── Internal eligibility & cap checks ─────────────────────────

  _monotonicNow() {
    return typeof this._clock.monotonicNow === 'function'
      ? this._clock.monotonicNow()
      : this._clock.now();
  }

  _canPoll() {
    if (
      this._destroyed ||
      !this._enabled ||
      !this._active ||
      this._suspended ||
      !this._foreground ||
      this._capped
    ) {
      return false;
    }
    if (
      this._nightStartedAt !== null &&
      this._clock.now() >= this._nightStartedAt + this._maxSessionMs
    ) {
      return false;
    }
    return true;
  }

  _hasValidLease(nowWall = this._clock.now(), nowMono = this._monotonicNow()) {
    if (!this._leased || this._leaseExpiresAt === null || this._leaseExpiresAtMono === null) {
      return false;
    }
    if (nowMono >= this._leaseExpiresAtMono || nowWall >= this._leaseExpiresAt) {
      return false;
    }
    if (
      this._outageStartedAtMono !== null &&
      nowMono - this._outageStartedAtMono >= this._maxOutageMs
    ) {
      return false;
    }
    if (
      this._outageStartedAt !== null &&
      nowWall - this._outageStartedAt >= this._maxOutageMs
    ) {
      return false;
    }
    return true;
  }

  _shouldCapture(nowWall = this._clock.now(), nowMono = this._monotonicNow()) {
    return (
      this._canPoll() &&
      !this._filmMicBusy &&
      !this._micPermissionDenied &&
      this._hasValidLease(nowWall, nowMono)
    );
  }

  _canPostTelemetry(nowWall = this._clock.now(), nowMono = this._monotonicNow()) {
    return this._shouldCapture(nowWall, nowMono) && this._captureState === 'capturing';
  }

  _checkCap() {
    if (this._capped) {
      return true;
    }
    if (
      this._nightStartedAt !== null &&
      this._clock.now() >= this._nightStartedAt + this._maxSessionMs
    ) {
      this._reachCap();
      return true;
    }
    return false;
  }

  _reachCap() {
    if (this._capped) {
      return;
    }
    this._capped = true;
    this._active = false;
    this._suspended = false;
    this._sessionGen++;

    this._clearPollTimer();
    this._clearLeaseTimer();
    this._clearCapTimer();
    this._abortActivePoll();

    this._leased = false;
    this._leaseExpiresAt = null;
    this._leaseExpiresAtMono = null;
    this._outageStartedAt = null;
    this._outageStartedAtMono = null;
    this._lastStopReason = 'session_cap';

    this._stopCapture('session_cap');
    this._sendRelease({ keepalive: false });
    this._emitState();
  }

  _armCapTimer() {
    this._clearCapTimer();
    if (this._nightStartedAt === null || this._capped || !this._active || this._suspended) {
      return;
    }
    const remaining = this._nightStartedAt + this._maxSessionMs - this._clock.now();
    if (remaining <= 0) {
      this._reachCap();
      return;
    }
    this._capTimerMonoDeadline = this._monotonicNow() + remaining;
    this._capTimer = this._clock.setTimeout(() => {
      this._capTimer = null;
      this._capTimerMonoDeadline = null;
      this._checkCap();
    }, remaining);
  }

  _syncCapTimer() {
    if (this._nightStartedAt === null || this._capped || !this._active || this._suspended) {
      return;
    }
    const remainingWall = this._nightStartedAt + this._maxSessionMs - this._clock.now();
    if (remainingWall <= 0) {
      this._reachCap();
      return;
    }
    if (this._capTimer === null || this._capTimerMonoDeadline === null) {
      this._armCapTimer();
      return;
    }
    const remainingMono = this._capTimerMonoDeadline - this._monotonicNow();
    if (Math.abs(remainingMono - remainingWall) > 1_000) {
      this._armCapTimer();
    }
  }

  // ── Lease polling ─────────────────────────────────────────────

  _startPolling() {
    this._clearPollTimer();
    if (!this._canPoll()) {
      return;
    }
    if (!this._pollInFlight) {
      this._pollOnce();
    }
  }

  _scheduleNextPoll(lastPollStartMono) {
    this._clearPollTimer();
    if (!this._canPoll()) {
      return;
    }
    const elapsed = Math.max(0, this._monotonicNow() - lastPollStartMono);
    const delay =
      elapsed >= this._pollIntervalMs
        ? Math.min(500, this._pollIntervalMs)
        : Math.max(0, this._pollIntervalMs - elapsed);
    const gen = this._sessionGen;
    this._pollTimer = this._clock.setTimeout(() => {
      this._pollTimer = null;
      if (gen !== this._sessionGen || !this._canPoll()) {
        return;
      }
      this._pollOnce();
    }, delay);
  }

  async _pollOnce() {
    if (this._pollInFlight || !this._canPoll()) {
      return;
    }
    if (this._checkCap()) {
      return;
    }
    this._syncCapTimer();

    const creds = this._readCredentials();
    if (!creds) {
      this._revokeLease('missing_credentials');
      this._scheduleNextPoll(this._monotonicNow());
      return;
    }

    const seq = ++this._pollSeq;
    const gen = this._sessionGen;
    const requestStartWall = this._clock.now();
    const requestStartMono = this._monotonicNow();
    this._pollInFlight = true;
    this._needsRelease = true;

    const abortController =
      typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._activePollAbort = abortController;
    let timedOut = false;

    const timeoutId = this._clock.setTimeout(() => {
      if (seq !== this._pollSeq || !this._pollInFlight) {
        return;
      }
      timedOut = true;
      this._pollInFlight = false;
      this._activePollAbort = null;
      // Bump pollSeq so a late-resolving fetch (ignoring signal) is guaranteed stale.
      this._pollSeq++;
      try {
        abortController?.abort();
      } catch {
        // Ignore abort error
      }
      if (this._outageStartedAt === null) {
        this._outageStartedAt = this._clock.now();
        this._outageStartedAtMono = this._monotonicNow();
      }
      this._checkLeaseExpiry();
      if (gen === this._sessionGen && this._canPoll()) {
        this._scheduleNextPoll(requestStartMono);
      }
    }, this._pollTimeoutMs);

    const url = `${creds.baseUrl}/api/physloop/listen?app=${encodeURIComponent(this._app)}&fg=1`;

    try {
      const resp = await this._fetch(url, {
        method: 'GET',
        headers: creds.headers,
        cache: 'no-store',
        signal: abortController?.signal,
      });

      if (timedOut || seq !== this._pollSeq || gen !== this._sessionGen || !this._canPoll()) {
        this._clock.clearTimeout(timeoutId);
        return;
      }
      if (this._checkCap()) {
        this._clock.clearTimeout(timeoutId);
        return;
      }

      if (!resp || !resp.ok) {
        this._clock.clearTimeout(timeoutId);
        this._pollInFlight = false;
        this._activePollAbort = null;
        if (resp && (resp.status === 401 || resp.status === 403)) {
          this._revokeLease('auth_error');
          this._notifyError(new Error(`Physloop listen unauthorized (${resp.status})`), {
            phase: 'poll',
            status: resp.status,
          });
        } else {
          if (this._outageStartedAt === null) {
            this._outageStartedAt = this._clock.now();
            this._outageStartedAtMono = this._monotonicNow();
          }
          this._checkLeaseExpiry();
        }
        this._scheduleNextPoll(requestStartMono);
        return;
      }

      let data = null;
      try {
        data = await resp.json();
      } catch {
        data = null;
      }

      this._clock.clearTimeout(timeoutId);
      if (timedOut || seq !== this._pollSeq || gen !== this._sessionGen || !this._canPoll()) {
        return;
      }
      if (this._checkCap()) {
        return;
      }

      this._pollInFlight = false;
      this._activePollAbort = null;
      this._outageStartedAt = null;
      this._outageStartedAtMono = null;

      const nowWall = this._clock.now();
      const nowMono = this._monotonicNow();
      const granted =
        data !== null &&
        typeof data === 'object' &&
        data.listen === true &&
        data.owner === this._app;

      const expiresAtWall = requestStartWall + this._effectiveLeaseMs;
      const expiresAtMono = requestStartMono + this._effectiveLeaseMs;

      if (!granted) {
        const reason =
          data && data.listen === true ? 'owner_mismatch' : 'listen_denied';
        this._revokeLease(reason);
      } else if (nowMono >= expiresAtMono || nowWall >= expiresAtWall) {
        // Stale response: elapsed longer than lease window.
        this._revokeLease('stale_response');
      } else {
        this._leased = true;
        this._leaseExpiresAt = expiresAtWall;
        this._leaseExpiresAtMono = expiresAtMono;
        this._armLeaseTimer();
        if (this._shouldCapture(nowWall, nowMono)) {
          this._ensureCapturing();
        } else {
          // E.g. filmMicBusy === true: hold lease without capturing.
          this._stopCapture(this._filmMicBusy ? 'film_mic_busy' : 'ineligible');
        }
        this._emitState();
      }

      this._scheduleNextPoll(requestStartMono);
    } catch (err) {
      this._clock.clearTimeout(timeoutId);
      if (timedOut || seq !== this._pollSeq || gen !== this._sessionGen) {
        return;
      }
      this._pollInFlight = false;
      this._activePollAbort = null;

      if (!this._canPoll() || this._checkCap()) {
        return;
      }

      if (this._outageStartedAt === null) {
        this._outageStartedAt = this._clock.now();
        this._outageStartedAtMono = this._monotonicNow();
      }
      this._notifyError(err, { phase: 'poll' });
      this._checkLeaseExpiry();
      this._scheduleNextPoll(requestStartMono);
    }
  }

  _armLeaseTimer() {
    this._clearLeaseTimer();
    if (!this._leased || this._leaseExpiresAt === null || this._leaseExpiresAtMono === null) {
      return;
    }
    const remainingMono = this._leaseExpiresAtMono - this._monotonicNow();
    const remainingWall = this._leaseExpiresAt - this._clock.now();
    const remaining = Math.min(remainingMono, remainingWall);
    if (remaining <= 0) {
      this._revokeLease('lease_expired');
      return;
    }
    const gen = this._sessionGen;
    this._leaseTimer = this._clock.setTimeout(() => {
      this._leaseTimer = null;
      if (gen !== this._sessionGen) {
        return;
      }
      this._checkLeaseExpiry();
    }, remaining);
  }

  _checkLeaseExpiry() {
    if (!this._leased) {
      return;
    }
    if (!this._hasValidLease()) {
      this._revokeLease('lease_expired');
    }
  }

  _revokeLease(reason) {
    const hadLease = this._leased;
    this._leased = false;
    this._leaseExpiresAt = null;
    this._leaseExpiresAtMono = null;
    this._clearLeaseTimer();
    this._lastStopReason = reason;

    const wasCapturing = this._captureState !== 'idle';
    if (wasCapturing) {
      this._stopCapture(reason);
    } else {
      this._sampleBuffer.length = 0;
      this._pendingBatches.length = 0;
    }
    if (hadLease || wasCapturing) {
      this._emitState();
    }
  }

  // ── Audio capture management ──────────────────────────────────

  _ensureCapturing() {
    if (!this._shouldCapture()) {
      return;
    }
    if (this._captureState === 'capturing' || this._captureState === 'acquiring') {
      return;
    }

    const myGen = ++this._captureGen;
    this._captureState = 'acquiring';
    const abortController =
      typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._activeAcquireAbort = abortController;
    this._emitState();

    (async () => {
      try {
        if (this._stoppingPromise) {
          await this._stoppingPromise;
          if (myGen !== this._captureGen || !this._shouldCapture()) {
            if (myGen === this._captureGen) {
              this._captureState = 'idle';
              this._activeAcquireAbort = null;
              this._emitState();
            }
            return;
          }
        }

        const handle = await this._audioAdapter.acquire({
          onSample: (feat) => this._onSample(feat, myGen),
          onError: (err) => this._onAudioError(err, myGen),
          onTrackEnded: () => this._onTrackEnded(myGen),
          signal: abortController?.signal,
        });

        if (myGen !== this._captureGen || !this._shouldCapture()) {
          // Invalidated while awaiting getUserMedia / AudioWorklet setup — release immediately!
          if (handle && typeof handle.stop === 'function') {
            Promise.resolve()
              .then(() => handle.stop())
              .catch(() => {});
          }
          if (myGen === this._captureGen) {
            this._captureState = 'idle';
            this._activeAcquireAbort = null;
            this._emitState();
          }
          return;
        }

        this._captureHandle = handle;
        this._captureState = 'capturing';
        this._activeAcquireAbort = null;
        this._emitState();
      } catch (err) {
        if (myGen !== this._captureGen) {
          return;
        }
        this._captureState = 'idle';
        this._activeAcquireAbort = null;

        if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
          this._micPermissionDenied = true;
          this._lastStopReason = 'mic_permission_denied';
        }
        if (err?.name !== 'AbortError') {
          this._notifyError(err, { phase: 'acquire' });
        }
        this._emitState();
      }
    })();
  }

  _stopCapture(reason) {
    this._captureGen++;
    if (this._activeAcquireAbort) {
      try {
        this._activeAcquireAbort.abort();
      } catch {
        // Ignore abort error
      }
      this._activeAcquireAbort = null;
    }
    this._postSeq++;
    this._postInFlight = false;
    if (this._activePostAbort) {
      try {
        this._activePostAbort.abort();
      } catch {
        // Ignore abort error
      }
      this._activePostAbort = null;
    }

    this._sampleBuffer.length = 0;
    this._pendingBatches.length = 0;
    this._captureState = 'idle';
    if (reason) {
      this._lastStopReason = reason;
    }

    const handle = this._captureHandle;
    this._captureHandle = null;
    if (!handle || typeof handle.stop !== 'function') {
      return this._stoppingPromise ?? Promise.resolve();
    }

    const p = Promise.resolve()
      .then(() => handle.stop())
      .catch(() => {});
    this._stoppingPromise = p;
    p.finally(() => { if (this._stoppingPromise === p) this._stoppingPromise = null; });
    return p;
  }

  _onAudioError(err, captureGen) {
    if (captureGen !== this._captureGen) {
      return;
    }
    this._notifyError(err, { phase: 'audio' });
    this._stopCapture('audio_error');
    this._emitState();
  }

  _onTrackEnded(captureGen) {
    if (captureGen !== this._captureGen) {
      return;
    }
    this._stopCapture('track_ended');
    this._emitState();
  }

  // ── Numeric sample batching & POST ────────────────────────────

  _onSample(feature, captureGen) {
    if (captureGen !== this._captureGen || this._captureState !== 'capturing') {
      return;
    }
    if (this._checkCap()) {
      return;
    }
    this._syncCapTimer();
    if (!this._hasValidLease()) {
      this._revokeLease('lease_expired');
      return;
    }
    if (!this._shouldCapture()) {
      this._stopCapture('ineligible');
      return;
    }

    const sample = formatSample(feature, this._clock.now());
    if (!sample) {
      return;
    }

    this._sampleBuffer.push(sample);
    if (this._sampleBuffer.length >= this._batchSize) {
      const batch = this._sampleBuffer.splice(0, this._batchSize);
      this._pendingBatches.push(batch);
      while (this._pendingBatches.length > this._maxPendingBatches) {
        this._pendingBatches.shift();
      }
      this._drainPostQueue();
    }
  }

  async _drainPostQueue() {
    if (this._postInFlight) {
      return;
    }

    while (this._pendingBatches.length > 0) {
      if (this._checkCap() || !this._canPostTelemetry()) {
        this._pendingBatches.length = 0;
        return;
      }

      const creds = this._readCredentials();
      if (!creds) {
        this._pendingBatches.length = 0;
        return;
      }

      const batch = this._pendingBatches.shift();
      const payload = buildAudioPayload(batch, {
        source: this._source,
        app: this._app,
        fg: 1,
      });

      const captureGen = this._captureGen;
      const postSeq = ++this._postSeq;
      const abortController =
        typeof AbortController !== 'undefined' ? new AbortController() : null;
      this._postInFlight = true;
      this._activePostAbort = abortController;

      const timeoutId = this._clock.setTimeout(() => {
        try {
          abortController?.abort();
        } catch {
          // Ignore abort error
        }
      }, this._postTimeoutMs);

      const url = `${creds.baseUrl}/api/physloop/audio`;
      try {
        const resp = await this._fetch(url, {
          method: 'POST',
          headers: {
            ...creds.headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: abortController?.signal,
        });

        this._clock.clearTimeout(timeoutId);
        if (postSeq === this._postSeq) {
          this._postInFlight = false;
          this._activePostAbort = null;
        }

        if (captureGen !== this._captureGen || postSeq !== this._postSeq) {
          return;
        }

        if (resp && resp.ok) {
          const result=await resp.json().catch(()=>null);
          if(captureGen!==this._captureGen||postSeq!==this._postSeq)return;
          if(result?.listen!==true){this._revokeLease('post_denied');return;}
          if (typeof this._onTelemetrySent === 'function') {
            try {
              this._onTelemetrySent(payload);
            } catch {
              // Ignore observer error
            }
          }
        } else if (resp && (resp.status === 401 || resp.status === 403)) {
          this._revokeLease('auth_error');
          return;
        }
      } catch (err) {
        this._clock.clearTimeout(timeoutId);
        if (postSeq === this._postSeq) {
          this._postInFlight = false;
          this._activePostAbort = null;
        }
        if (captureGen !== this._captureGen || postSeq !== this._postSeq) {
          return;
        }
        if (err?.name !== 'AbortError') {
          this._notifyError(err, { phase: 'post' });
        }
      }
    }
  }

  // ── Lease release ─────────────────────────────────────────────

  _sendRelease({ keepalive = false } = {}) {
    if (!this._needsRelease) {
      return Promise.resolve();
    }
    this._needsRelease = false;

    const creds = this._readCredentials();
    if (!creds) {
      return Promise.resolve();
    }

    const url = `${creds.baseUrl}/api/physloop/release`;
    const body = JSON.stringify({ app: this._app });
    const fetchOpts = {
      method: 'POST',
      headers: {
        ...creds.headers,
        'Content-Type': 'application/json',
      },
      body,
    };
    if (keepalive) {
      fetchOpts.keepalive = true;
    }

    try {
      return Promise.resolve(this._fetch(url, fetchOpts)).catch((err) => {
        this._notifyError(err, { phase: 'release' });
      });
    } catch (err) {
      this._notifyError(err, { phase: 'release' });
      return Promise.resolve();
    }
  }

  // ── Helpers ───────────────────────────────────────────────────

  _readCredentials() {
    let raw;
    try {
      raw = this._getCredentials();
    } catch (err) {
      this._notifyError(err, { phase: 'credentials' });
      return null;
    }
    if (!raw || typeof raw !== 'object') {
      return null;
    }
    const baseUrl = normalizeBaseUrl(raw.baseUrl);
    if (!baseUrl) {
      return null;
    }
    const headers =
      raw.headers && typeof raw.headers === 'object' ? { ...raw.headers } : {};
    return { baseUrl, headers };
  }

  _abortActivePoll() {
    this._pollSeq++;
    this._pollInFlight = false;
    if (this._activePollAbort) {
      try {
        this._activePollAbort.abort();
      } catch {
        // Ignore abort error
      }
      this._activePollAbort = null;
    }
  }

  _clearPollTimer() {
    if (this._pollTimer !== null) {
      this._clock.clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
  }

  _clearLeaseTimer() {
    if (this._leaseTimer !== null) {
      this._clock.clearTimeout(this._leaseTimer);
      this._leaseTimer = null;
    }
  }

  _clearCapTimer() {
    if (this._capTimer !== null) {
      this._clock.clearTimeout(this._capTimer);
      this._capTimer = null;
    }
    this._capTimerMonoDeadline = null;
  }

  _emitState() {
    if (typeof this._onStateChange === 'function') {
      try {
        this._onStateChange(this.getState());
      } catch {
        // Ignore listener error
      }
    }
  }

  _notifyError(err, context) {
    if (typeof this._onError === 'function') {
      try {
        this._onError(err, context);
      } catch {
        // Ignore error callback failure
      }
    }
  }
}

export function createPhysloopController(options) {
  return new PhysloopController(options);
}

/**
 * Attach browser foreground/background/leave lifecycle events to a controller.
 * Returns a detach() function to remove all listeners.
 */
export function attachBrowserLifecycle(
  controller,
  {
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null,
  } = {},
) {
  const onVisibilityChange = () => {
    if (!doc) {
      return;
    }
    controller.setForeground(!doc.hidden);
  };

  const onPageLeave = () => {
    controller.handlePageLeave();
  };

  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange);
    // Sync initial foreground state with document.hidden
    controller.setForeground(!doc.hidden);
  }
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('pagehide', onPageLeave);
    win.addEventListener('beforeunload', onPageLeave);
  }

  return function detach() {
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('pagehide', onPageLeave);
      win.removeEventListener('beforeunload', onPageLeave);
    }
  };
}
