import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachBrowserLifecycle,
  createPhysloopController,
} from '../src/js/physloop/index.js';
import {
  CHUNK_BYTES,
  NO_AUDIO_TRACK_GUIDANCE,
  createCastAudioSender,
} from '../src/js/cast-audio/index.js';
import {
  FakeClock,
  createMockAudioAdapter,
} from './physloop/helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REEL_HTML_PATH = path.join(__dirname, '..', 'src', 'reel.html');
const REEL_HTML = fs.readFileSync(REEL_HTML_PATH, 'utf8');
const SCRIPT_MATCH = REEL_HTML.match(/<script>([\s\S]*?)<\/script>/);
if (!SCRIPT_MATCH) throw new Error('Could not extract <script> from reel.html');
const REEL_SCRIPT = SCRIPT_MATCH[1];

class MockClassList {
  constructor(el) {
    this.el = el;
    this._set = new Set();
  }
  _syncFromClassName(str) {
    this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
  }
  _syncToClassName() {
    this.el._className = [...this._set].join(' ');
  }
  add(...names) { names.forEach(n => this._set.add(n)); this._syncToClassName(); }
  remove(...names) { names.forEach(n => this._set.delete(n)); this._syncToClassName(); }
  contains(name) { return this._set.has(name); }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) { this._set.delete(name); this._syncToClassName(); return false; }
      this._set.add(name); this._syncToClassName(); return true;
    }
    if (force) this._set.add(name); else this._set.delete(name);
    this._syncToClassName();
    return Boolean(force);
  }
}

class MockElement {
  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this._className = '';
    this.classList = new MockClassList(this);
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.listeners = {};
    this.value = '';
    this.disabled = false;
    this.src = '';
    this.title = '';
    this.scrollHeight = 40;
    this._textContent = '';
    this.onclick = null;
  }
  get className() { return this._className; }
  set className(v) {
    this._className = String(v || '');
    this.classList._syncFromClassName(this._className);
  }
  get textContent() {
    if (this.children.length) {
      return this._textContent + this.children.map(c => c.textContent).join('');
    }
    return this._textContent;
  }
  set textContent(v) {
    this._textContent = String(v ?? '');
    this.children = [];
  }
  get innerHTML() { return this._innerHTML || this.textContent; }
  set innerHTML(v) {
    this._innerHTML = String(v ?? '');
    if (v === '') { this.children = []; this._textContent = ''; }
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  removeAttribute(k) { delete this.attributes[k]; if (k === 'src') this.src = ''; }
  addEventListener(type, fn) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  dispatchEvent(type, ev = {}) {
    for (const fn of (this.listeners[type] || [])) fn(ev);
  }
  scrollIntoView() {}
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const parts = sel.split(',').map(s => s.trim()).filter(Boolean);
    const matches = (el) => parts.some(p => {
      if (p.startsWith('.')) return el.classList.contains(p.slice(1));
      if (p.startsWith('#')) return el.id === p.slice(1);
      return el.tagName.toLowerCase() === p.toLowerCase();
    });
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (matches(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

function createStorage(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    _store: store,
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    clear() { store.clear(); }
  };
}

function makeJsonResponse(body, { status = 200, headers = {} } = {}) {
  const hdrs = new Map(Object.entries({ 'content-type': 'application/json', ...headers }).map(([k, v]) => [k.toLowerCase(), v]));
  const raw = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get(k) { return hdrs.get(String(k).toLowerCase()) || null; } },
    async json() { return JSON.parse(raw); },
    async text() { return raw; }
  };
}

function makeBlobResponse(content = 'fake-jpeg-bytes', { status = 200, type = 'image/jpeg' } = {}) {
  const hdrs = new Map([['content-type', type]]);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get(k) { return hdrs.get(String(k).toLowerCase()) || null; } },
    async blob() { return { type, _data: content }; },
    async json() { return {}; }
  };
}

function makeControlledNdjsonResponse({ status = 200, contentType = 'application/vnd.vintos.reelroom-turn; charset=utf-8' } = {}) {
  const queue = [];
  let waiting = null;
  let closed = false;
  let streamError = null;
  const pushBytes = (bytes) => {
    const chunk = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
    if (waiting) {
      const { resolve } = waiting;
      waiting = null;
      resolve({ value: chunk, done: false });
    } else {
      queue.push({ value: chunk, done: false });
    }
  };
  const close = () => {
    closed = true;
    if (waiting) {
      const { resolve } = waiting;
      waiting = null;
      resolve({ value: undefined, done: true });
    }
  };
  const fail = (err) => {
    streamError = err;
    if (waiting) {
      const { reject } = waiting;
      waiting = null;
      reject(err);
    }
  };
  const reader = {
    read() {
      if (queue.length) return Promise.resolve(queue.shift());
      if (streamError) return Promise.reject(streamError);
      if (closed) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve, reject) => { waiting = { resolve, reject }; });
    }
  };
  const hdrs = new Map([['content-type', contentType]]);
  return {
    pushBytes,
    close,
    fail,
    response: {
      ok: status >= 200 && status < 300,
      status,
      headers: { get(k) { return hdrs.get(String(k).toLowerCase()) || null; } },
      body: { getReader() { return reader; } }
    }
  };
}

function createReelEnv({ storage, fetchHandler, startNowMs = 1_700_000_000_000, confirmResult = true } = {}) {
  let nowMs = startNowMs;
  const localStorage = storage || createStorage({ 'reel.who': 'vintos', 'reel.vintosSecret': 'test-secret' });
  const elements = new Map();
  const root = new MockElement('div', 'root');

  const reg = (tag, id, cls = '', extra = {}) => {
    const el = new MockElement(tag, id);
    if (cls) el.className = cls;
    Object.assign(el, extra);
    if (id) elements.set(id, el);
    root.appendChild(el);
    return el;
  };

  reg('div', 'lmStatus', 'lm-status');
  reg('div', 'edgeFlash', 'edge-flash');
  reg('div', 'setupScreen', 'screen active');
  reg('div', 'loadingScreen', 'screen');
  reg('div', 'roomScreen', 'screen');
  reg('div', 'summaryScreen', 'screen');
  reg('div', 'reelSub', 'reel-sub');
  reg('button', 'resumeBanner', 'resume-banner');
  reg('button', 'whoVelaris', 'who-btn');
  reg('button', 'whoVintos', 'who-btn');
  reg('input', 'filmInput', 'film-input');
  reg('input', 'aegisUrl', 's-input', { value: 'http://127.0.0.1:8500' });
  reg('div', 'vintosSecretRow');
  reg('input', 'vintosSecret', 's-input');
  reg('button', 'findBtn', 'find-btn');
  reg('div', 'filmPreview', 'film-preview');
  reg('div', 'fpTitle');
  reg('div', 'fpMeta');
  reg('div', 'fpSummary');
  reg('button', 'lightsBtn', 'lights-btn');
  reg('div', 'loadingText');
  reg('div', 'loadingStep');
  reg('div', 'modelDrawer', 'model-drawer hidden');
  reg('span', 'modelHandleLabel');
  for (const brain of ['claude', 'sonnet', 'fable', 'grok', 'sol', 'local']) {
    const b = reg('button', `brain-${brain}`, 'brain-btn');
    b.dataset.brain = brain;
  }
  reg('div', 'nowPlaying');
  reg('button', 'physloopSwitch', 'physloop-switch hidden');
  reg('button', 'pauseBtn', 'pause-btn');
  reg('button', 'endBtn', 'end-btn');
  reg('div', 'toneBadge', 'tone-badge');
  reg('div', 'filmTransport', 'film-transport hidden');
  reg('span', 'filmClockState', 'ft-state');
  reg('input', 'filmPosInput', 'ft-pos');
  reg('button', 'filmPlayBtn', 'ft-btn');
  reg('button', 'filmPauseBtn', 'ft-btn');
  reg('button', 'filmSeekBtn', 'ft-btn');
  reg('div', 'roomDeviceSigns', 'dev-signs dev-signs-room hidden');
  reg('div', 'plannedStrip', 'planned-strip');
  reg('div', 'chatLog', 'chat-log');
  reg('div', 'screenshotPanel', 'screenshot-panel');
  reg('div', 'ssWaiting', 'ss-waiting');
  reg('img', 'ssImg', 'ss-img');
  reg('div', 'ssStamp', 'ss-stamp');
  reg('textarea', 'chatInput', 'chat-input');
  reg('button', 'castBtn', 'cast-btn');
  reg('button', 'captureBtn', 'capture-btn');
  reg('button', 'micBtn', 'mic-btn');
  reg('div', 'sumTitle');
  reg('div', 'sumMemory');
  reg('div', 'summaryMemoryLabel', 'summary-memory-label');

  const docListeners = {};
  const document = {
    activeElement: null,
    hidden: false,
    visibilityState: 'visible',
    readyState: 'complete',
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return new MockElement(tag); },
    querySelector(sel) { return root.querySelector(sel); },
    querySelectorAll(sel) { return root.querySelectorAll(sel); },
    addEventListener(type, fn) {
      if (!docListeners[type]) docListeners[type] = [];
      docListeners[type].push(fn);
    },
    dispatchEvent(type, ev = {}) {
      for (const fn of (docListeners[type] || [])) fn(ev);
    }
  };

  const winListeners = {};
  const windowObj = {
    location: { href: '' },
    addEventListener(type, fn) {
      if (!winListeners[type]) winListeners[type] = [];
      winListeners[type].push(fn);
    },
    dispatchEvent(type, ev = {}) {
      for (const fn of (winListeners[type] || [])) fn(ev);
    }
  };

  const intervals = [];
  const timeouts = [];
  let nextTimerId = 1;
  const setIntervalMock = (fn, ms) => {
    const id = nextTimerId++;
    intervals.push({ id, fn, ms, cleared: false });
    return id;
  };
  const clearIntervalMock = (id) => {
    const entry = intervals.find(i => i.id === id);
    if (entry) entry.cleared = true;
  };
  const setTimeoutMock = (fn, ms) => {
    const id = nextTimerId++;
    timeouts.push({ id, fn, ms, cleared: false });
    return id;
  };
  const clearTimeoutMock = (id) => {
    const entry = timeouts.find(t => t.id === id);
    if (entry) entry.cleared = true;
  };

  const fetchCalls = [];
  const audioPlays = [];

  class MockAudio {
    constructor() { this.src = ''; }
    async play() {
      audioPlays.push(this.src);
    }
  }

  class MockFileReader {
    readAsDataURL(blob) {
      const b64 = Buffer.from(String(blob?._data || 'data')).toString('base64');
      this.result = `data:${blob?.type || 'application/octet-stream'};base64,${b64}`;
      queueMicrotask(() => { if (this.onload) this.onload(); });
    }
  }

  const CustomDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  };

  let confirmVal = confirmResult;
  const sandbox = {
    console,
    Date: CustomDate,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    WeakMap,
    RegExp,
    Error,
    Promise,
    Uint8Array,
    TextDecoder,
    TextEncoder,
    encodeURIComponent,
    decodeURIComponent,
    AbortController,
    AbortSignal: { timeout: () => undefined },
    URL: {
      createObjectURL: () => 'blob:mock-frame',
      revokeObjectURL: () => {}
    },
    Audio: MockAudio,
    FileReader: MockFileReader,
    localStorage,
    document,
    window: windowObj,
    navigator: {},
    confirm: () => confirmVal,
    setInterval: setIntervalMock,
    clearInterval: clearIntervalMock,
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
    fetch: async (url, init = {}) => {
      const rec = {
        url: String(url),
        method: (init.method || 'GET').toUpperCase(),
        headers: { ...(init.headers || {}) },
        cache: init.cache,
        keepalive: Boolean(init.keepalive),
        signal: init.signal || null,
        body: init.body !== undefined ? init.body : null
      };
      fetchCalls.push(rec);
      if (fetchHandler) {
        const res = await fetchHandler(rec, fetchCalls);
        if (res !== undefined) return res;
      }
      // Default offline mock endpoints so init calls (refreshBrain, checkResume, pollLMStatus) never touch network
      if (rec.url.includes('/api/avatar/brain')) return makeJsonResponse({ mode: 'claude' });
      if (rec.url.includes('/api/game/reelroom/resume')) return makeJsonResponse({ resumable: false });
      if (rec.url.includes('/api/game/reelroom/sessions')) return makeJsonResponse({ ok: true });
      if (rec.url.includes('/api/devices/felt')) return makeJsonResponse({});
      if (rec.url.includes('/api/avatar/speak')) {
        const parsed = JSON.parse(rec.body || '{}');
        return makeJsonResponse({ audio_url: `data:audio/wav;base64,${Buffer.from(parsed.text || '').toString('base64')}` });
      }
      if (rec.url.includes('/api/game/reelroom/cast/frame')) return makeJsonResponse({ detail: 'no cast' }, { status: 404 });
      if (rec.url.includes('/api/game/screenshot')) return makeJsonResponse({ detail: 'no tv' }, { status: 404 });
      return makeJsonResponse({ ok: true });
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(REEL_SCRIPT, sandbox, { filename: 'reel.html' });
  vm.runInContext('this.S = S; this._DEV_SIGN_DEFS = _DEV_SIGN_DEFS;', sandbox);

  return {
    ctx: sandbox,
    document,
    window: windowObj,
    localStorage,
    fetchCalls,
    audioPlays,
    intervals,
    timeouts,
    setNow(ms) { nowMs = ms; },
    advanceMs(delta) { nowMs += delta; },
    setConfirm(val) { confirmVal = val; },
    clearCalls() { fetchCalls.length = 0; audioPlays.length = 0; }
  };
}

function getSpeakTexts(fetchCalls) {
  return fetchCalls
    .filter(c => c.url.includes('/api/avatar/speak'))
    .map(c => JSON.parse(c.body).text);
}

function getChatCalls(fetchCalls) {
  return fetchCalls.filter(c => c.url.includes('/api/game/reelroom/chat'));
}

function getClockCalls(fetchCalls) {
  return fetchCalls.filter(c => /\/api\/game\/reelroom\/clock(\?|$)/.test(c.url));
}

function getObserveCalls(fetchCalls) {
  return fetchCalls.filter(c => c.url.includes('/api/game/reelroom/observe'));
}

function getDeviceSignCalls(fetchCalls) {
  return fetchCalls.filter(c => c.url.includes('/api/devices/felt'));
}

function readSignElements(env) {
  const row = env.document.getElementById('roomDeviceSigns');
  const map = {};
  for (const child of row.children) {
    const key = child.getAttribute('data-sign');
    if (key) {
      map[key] = {
        state: child.getAttribute('data-state'),
        label: child.getAttribute('aria-label'),
        title: child.getAttribute('title'),
        role: child.getAttribute('role'),
        innerHTML: child.innerHTML
      };
    }
  }
  return map;
}

function flushMicrotasks() {
  return new Promise(r => setTimeout(r, 10));
}

// ── TESTS ───────────────────────────────────────────────────────────────────

test('HTML contains manual movie transport in room header separate from companion pause and never sends X-Client-Turn-Id', () => {
  const headerMatch = REEL_HTML.match(/<div class="room-header">([\s\S]*?)<div class="planned-strip"/);
  assert.ok(headerMatch, 'room-header section exists');
  const headerHtml = headerMatch[1];
  assert.ok(headerHtml.includes('id="pauseBtn"'), 'companion pause button present');
  assert.ok(headerHtml.includes('id="filmTransport"'), 'movie transport container in room header');
  assert.ok(headerHtml.includes('id="filmPosInput"'), 'mm:ss position input present');
  assert.ok(headerHtml.includes('id="filmPlayBtn"'), 'movie play button present');
  assert.ok(headerHtml.includes('id="filmPauseBtn"'), 'movie pause button present');
  assert.ok(headerHtml.includes('id="filmSeekBtn"'), 'movie seek button present');
  assert.equal(REEL_HTML.includes('X-Client-Turn-Id'), false, 'must never send X-Client-Turn-Id header');
});

test('Early text: streaming split chunks (with split UTF-8), immediate preview display & speak once, final correction without re-speaking, clear pending only on journaled:true', async () => {
  const stream = makeControlledNdjsonResponse();
  const env = createReelEnv({
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/chat')) return stream.response;
    }
  });
  await flushMicrotasks();
  env.clearCalls();

  env.ctx.S.film = { title: 'Alien (1979)', year: '1979' };
  env.ctx.S.sessionStart = Date.now() - 60000;
  env.document.getElementById('chatInput').value = 'look at the airlock';

  const sendPromise = env.ctx.sendMessage();
  await flushMicrotasks();

  // Verify request headers & body contract
  const chats = getChatCalls(env.fetchCalls);
  assert.equal(chats.length, 1);
  assert.equal(chats[0].headers['Accept'], 'application/vnd.vintos.reelroom-turn');
  assert.equal(chats[0].headers['X-Client-Turn-Id'], undefined);
  const sentBody = JSON.parse(chats[0].body);
  assert.equal(sentBody.mode, 'speak');
  assert.match(sentBody.client_turn_id, /^[A-Za-z0-9._:-]{1,80}$/);
  const turnId = sentBody.client_turn_id;

  // Pending item exists before any frames arrive
  assert.equal(env.ctx.readUnsent().length, 1);
  assert.equal(env.ctx.readUnsent()[0].id, turnId);

  // Split Frame 1 across 3 chunks, including splitting multi-byte UTF-8 em-dash (E2 80 94)
  const line1Bytes = new TextEncoder().encode(JSON.stringify({ reply_preview: 'Stay back — do not open it.' }) + '\n');
  const dashIdx = line1Bytes.indexOf(0xe2);
  assert.ok(dashIdx > 0, 'em-dash present in UTF-8 bytes');
  stream.pushBytes(line1Bytes.slice(0, dashIdx + 1)); // split mid-character!
  await flushMicrotasks();
  assert.equal(getSpeakTexts(env.fetchCalls).length, 0, 'no preview yet on incomplete line');

  stream.pushBytes(line1Bytes.slice(dashIdx + 1, dashIdx + 8));
  await flushMicrotasks();
  assert.equal(getSpeakTexts(env.fetchCalls).length, 0, 'still incomplete line');

  stream.pushBytes(line1Bytes.slice(dashIdx + 8));
  await flushMicrotasks();

  // Immediately after Frame 1 completes (BEFORE Frame 2 arrives!):
  // 1) preview is displayed
  const previewBubble = env.ctx.findTurnBubble(turnId, 'assistant');
  assert.ok(previewBubble, 'preview bubble displayed immediately');
  assert.equal(previewBubble.querySelector('.msg-body').textContent, 'Stay back — do not open it.');
  // 2) preview is spoken immediately once
  assert.deepEqual(getSpeakTexts(env.fetchCalls), ['Stay back — do not open it.']);
  // 3) pending send is NOT cleared yet (not journaled!)
  assert.equal(env.ctx.readUnsent().length, 1);

  // Now send Frame 2 split across 2 chunks (without trailing newline) with preview_matches: false
  const line2 = JSON.stringify({
    final: {
      reply: 'Stay back — seal the hatch now.',
      mode: 'speak',
      model: 'claude',
      error: null,
      client_turn_id: turnId,
      journaled: true
    },
    client_turn_id: turnId,
    preview_matches: false
  });
  stream.pushBytes(line2.slice(0, 35));
  await flushMicrotasks();
  stream.pushBytes(line2.slice(35));
  stream.close();

  await sendPromise;

  // Preview bubble updated in place, no duplicate assistant bubble
  const assistantBubbles = env.document.getElementById('chatLog').children
    .filter(el => el.dataset.turnId === turnId && el.dataset.msgRole === 'assistant');
  assert.equal(assistantBubbles.length, 1);
  assert.equal(assistantBubbles[0].querySelector('.msg-body').textContent, 'Stay back — seal the hatch now.');

  // Spoken count MUST remain 1 (do NOT speak final correction again)
  assert.deepEqual(getSpeakTexts(env.fetchCalls), ['Stay back — do not open it.']);

  // Chat history preserves client_turn_id on both user and assistant rows with corrected text
  const turnRows = env.ctx.S.chatHistory.filter(m => m.client_turn_id === turnId);
  assert.equal(turnRows.length, 2);
  assert.equal(turnRows[0].role, 'user');
  assert.equal(turnRows[1].role, 'assistant');
  assert.equal(turnRows[1].content, 'Stay back — seal the hatch now.');

  // Pending send cleared ONLY after journaled: true
  assert.equal(env.ctx.readUnsent().length, 0);
});

test('Early text: non-stream JSON compatibility, journaled:false keeps pending, non-typed/Velaris turns omit early-text Accept', async () => {
  let replyMode = 'unjournaled';
  const env = createReelEnv({
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/chat')) {
        const body = JSON.parse(req.body);
        if (replyMode === 'unjournaled') {
          return makeJsonResponse({ reply: 'Plain JSON unconfirmed.', client_turn_id: body.client_turn_id, journaled: false });
        }
        if (replyMode === 'journaled') {
          return makeJsonResponse({ reply: 'Plain JSON confirmed.', client_turn_id: body.client_turn_id, journaled: true });
        }
        return makeJsonResponse({ reply: '{"intensity":0.5,"clarity":0.7,"stability":0.8,"edge":"none","visual_description":"hallway"}' });
      }
    }
  });
  await flushMicrotasks();
  env.clearCalls();

  env.ctx.S.film = { title: 'Alien (1979)', year: '1979' };
  env.ctx.S.sessionStart = Date.now() - 60000;

  // 1) Plain JSON with journaled: false -> keeps pending + offers retry
  env.document.getElementById('chatInput').value = 'did you hear that';
  await env.ctx.sendMessage();
  assert.equal(env.ctx.readUnsent().length, 1, 'pending kept when journaled is false');
  assert.deepEqual(getSpeakTexts(env.fetchCalls), ['Plain JSON unconfirmed.']);
  const retrySticker = env.document.getElementById('chatLog').children.find(c => c.dataset.retryTurnId);
  assert.ok(retrySticker, 'retry sticker offered when journaled: false');

  // 2) Plain JSON with journaled: true -> clears pending
  replyMode = 'journaled';
  const turnId = env.ctx.readUnsent()[0].id;
  await env.ctx.retryTurn(turnId);
  assert.equal(env.ctx.readUnsent().length, 0, 'pending cleared on journaled: true');
  assert.equal(getSpeakTexts(env.fetchCalls).length, 1, 'not re-spoken on retry of same turn');

  // 3) Look / decide calls do NOT send early-text Accept or client_turn_id
  replyMode = 'look';
  env.clearCalls();
  await env.ctx.velarisChat('check frame', 'Return only JSON.', [], 'abc', 'look');
  await env.ctx.velarisChat('decide', 'Return only JSON.', [], undefined, 'decide');
  const nonTyped = getChatCalls(env.fetchCalls);
  assert.equal(nonTyped.length, 2);
  for (const call of nonTyped) {
    assert.equal(call.headers['Accept'], undefined, 'non-typed turns must not send early-text Accept');
    assert.equal(JSON.parse(call.body).client_turn_id, undefined, 'non-typed turns must not send client_turn_id');
  }

  // 4) Velaris typed turn does NOT send early-text Accept or client_turn_id
  env.ctx.setWho('velaris');
  await flushMicrotasks();
  env.clearCalls();
  replyMode = 'journaled';
  env.document.getElementById('chatInput').value = 'hello velaris';
  await env.ctx.sendMessage();
  const velarisCalls = getChatCalls(env.fetchCalls);
  assert.equal(velarisCalls.length, 1);
  assert.equal(velarisCalls[0].headers['Accept'], undefined);
  assert.equal(JSON.parse(velarisCalls[0].body).client_turn_id, undefined);
});

test('Failure, drop after preview, explicit retry with original id, and replay without duplicate speech or bubbles', async () => {
  let attemptNum = 0;
  const dropStream = makeControlledNdjsonResponse();
  const env = createReelEnv({
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/chat')) {
        attemptNum++;
        const body = JSON.parse(req.body);
        if (attemptNum === 1) return dropStream.response;
        if (attemptNum === 2) {
          // Replay response after drop
          return makeJsonResponse({
            reply: 'Do not look behind you.',
            replayed: true,
            journaled: true,
            client_turn_id: body.client_turn_id
          });
        }
        if (attemptNum === 3) {
          // Failed turn (empty reply + error, journaled: false)
          return makeJsonResponse({
            reply: '',
            error: 'upstream timeout',
            journaled: false,
            client_turn_id: body.client_turn_id
          });
        }
        // Retry after failure succeeds
        return makeJsonResponse({
          reply: 'Back with you now.',
          journaled: true,
          client_turn_id: body.client_turn_id
        });
      }
    }
  });
  await flushMicrotasks();
  env.clearCalls();

  env.ctx.S.film = { title: 'Alien (1979)', year: '1979' };
  env.ctx.S.sessionStart = Date.now() - 60000;

  // Part A: Preview arrives, then connection drops before final frame
  env.document.getElementById('chatInput').value = 'what is in the vent';
  const p1 = env.ctx.sendMessage();
  await flushMicrotasks();

  const firstId = JSON.parse(getChatCalls(env.fetchCalls)[0].body).client_turn_id;
  dropStream.pushBytes(JSON.stringify({ reply_preview: 'Do not look behind you.' }) + '\n');
  await flushMicrotasks();
  dropStream.fail(new Error('network reset'));
  await p1;

  // Verify NO automatic retry occurred
  assert.equal(getChatCalls(env.fetchCalls).length, 1, 'no automatic retry sent');
  assert.equal(env.ctx.readUnsent().length, 1);
  assert.equal(env.ctx.readUnsent()[0].id, firstId);
  assert.deepEqual(getSpeakTexts(env.fetchCalls), ['Do not look behind you.']);

  // Click explicit Retry button in DOM
  const retrySticker1 = env.document.getElementById('chatLog').children.find(c => c.dataset.retryTurnId === firstId);
  assert.ok(retrySticker1, 'explicit retry sticker shown');
  const retryBtn1 = retrySticker1.querySelector('.retry-btn');
  assert.ok(retryBtn1, 'explicit retry button present');

  await retryBtn1.onclick();

  // Verify retry sent the EXACT original client_turn_id and did not duplicate bubble or speech
  const chatsAfterReplay = getChatCalls(env.fetchCalls);
  assert.equal(chatsAfterReplay.length, 2);
  assert.equal(JSON.parse(chatsAfterReplay[1].body).client_turn_id, firstId);
  assert.equal(chatsAfterReplay[1].headers['X-Client-Turn-Id'], undefined);
  assert.deepEqual(getSpeakTexts(env.fetchCalls), ['Do not look behind you.'], 'no duplicate speech on replay');

  const userBubbles1 = env.document.getElementById('chatLog').children
    .filter(el => el.dataset.turnId === firstId && el.dataset.msgRole === 'user');
  const asstBubbles1 = env.document.getElementById('chatLog').children
    .filter(el => el.dataset.turnId === firstId && el.dataset.msgRole === 'assistant');
  assert.equal(userBubbles1.length, 1, 'no duplicate user bubble');
  assert.equal(asstBubbles1.length, 1, 'no duplicate assistant bubble');
  assert.equal(env.ctx.readUnsent().length, 0, 'pending cleared after replayed journaled:true');

  // Part B: Failed turn before preview -> explicit retry -> speaks once & clears
  env.document.getElementById('chatInput').value = 'still there?';
  await env.ctx.sendMessage();
  const secondId = JSON.parse(getChatCalls(env.fetchCalls)[2].body).client_turn_id;
  assert.equal(getChatCalls(env.fetchCalls).length, 3, 'no automatic retry on error');
  assert.equal(env.ctx.readUnsent().length, 1);
  assert.equal(env.ctx.readUnsent()[0].id, secondId);
  assert.equal(getSpeakTexts(env.fetchCalls).length, 1, 'nothing spoken on failed turn');

  const retryBtn2 = env.document.getElementById('chatLog').children
    .find(c => c.dataset.retryTurnId === secondId).querySelector('.retry-btn');
  await retryBtn2.onclick();

  assert.equal(getChatCalls(env.fetchCalls).length, 4);
  assert.equal(JSON.parse(getChatCalls(env.fetchCalls)[3].body).client_turn_id, secondId);
  assert.deepEqual(getSpeakTexts(env.fetchCalls), ['Do not look behind you.', 'Back with you now.']);
  assert.equal(env.ctx.readUnsent().length, 0);
});

test('Resume reconciles by client_turn_id, preserves IDs on history, and avoids duplicate speech across reopen', async () => {
  const sharedStorage = createStorage({ 'reel.who': 'vintos', 'reel.vintosSecret': 'test-secret' });

  // Session 1: user sends two identical-text turns; first drops after preview (spoken), second drops before preview
  const stream1 = makeControlledNdjsonResponse();
  let callIdx = 0;
  const env1 = createReelEnv({
    storage: sharedStorage,
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/chat')) {
        callIdx++;
        if (callIdx === 1) return stream1.response;
        throw new Error('offline');
      }
    }
  });
  await flushMicrotasks();
  env1.clearCalls();
  env1.ctx.S.film = { title: 'Alien (1979)', year: '1979' };
  env1.ctx.S.sessionStart = Date.now() - 120000;

  env1.document.getElementById('chatInput').value = 'wait';
  const p1 = env1.ctx.sendMessage();
  await flushMicrotasks();
  const id1 = JSON.parse(getChatCalls(env1.fetchCalls)[0].body).client_turn_id;
  stream1.pushBytes(JSON.stringify({ reply_preview: 'I see it.' }) + '\n');
  await flushMicrotasks();
  stream1.fail(new Error('socket closed'));
  await p1;

  env1.document.getElementById('chatInput').value = 'wait';
  await env1.ctx.sendMessage();
  const id2 = JSON.parse(getChatCalls(env1.fetchCalls)[1].body).client_turn_id;
  assert.notEqual(id1, id2);
  assert.equal(env1.ctx.readUnsent().length, 2);
  assert.deepEqual(getSpeakTexts(env1.fetchCalls), ['I see it.']);

  // Session 2 (REOPENED page with SAME localStorage):
  // Server journal has id1's user+assistant rows (reordered with an earlier turn) and id2 has no assistant row yet.
  const env2 = createReelEnv({
    storage: sharedStorage,
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/resume')) {
        return makeJsonResponse({
          resumable: true,
          film_title: 'Alien (1979)',
          film_year: '1979',
          elapsed_seconds: 180,
          chat_history: [
            { role: 'user', content: 'wait', client_turn_id: id1 },
            { role: 'assistant', content: 'I see it.', client_turn_id: id1 },
            { role: 'user', content: 'wait', client_turn_id: id2 }
          ],
          planned_actions: [],
          session_map: []
        });
      }
      if (req.url.includes('/api/game/reelroom/clock')) {
        return makeJsonResponse({ night: true, state: 'unknown', position_s: null });
      }
      if (req.url.includes('/api/game/reelroom/chat')) {
        const b = JSON.parse(req.body);
        return makeJsonResponse({ reply: 'Second reply.', journaled: true, client_turn_id: b.client_turn_id });
      }
    }
  });
  await flushMicrotasks();
  env2.clearCalls();

  await env2.ctx.resumeSession();

  // 1) id1 reconciled & removed; id2 kept pending (not falsely matched to id1 despite identical text 'wait'!)
  const remaining = env2.ctx.readUnsent();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, id2);
  // 2) client_turn_id preserved on S.chatHistory
  assert.equal(env2.ctx.S.chatHistory[0].client_turn_id, id1);
  assert.equal(env2.ctx.S.chatHistory[1].client_turn_id, id1);
  assert.equal(env2.ctx.S.chatHistory[2].client_turn_id, id2);
  // 3) Zero speech & zero automatic chat retries on reopen
  assert.equal(getSpeakTexts(env2.fetchCalls).length, 0, 'no speech on resume');
  assert.equal(getChatCalls(env2.fetchCalls).length, 0, 'no auto-retry on resume');

  // 4) Explicitly retrying id2 sends prior history WITH preserved client_turn_id values
  await env2.ctx.retryTurn(id2);
  const retryReq = getChatCalls(env2.fetchCalls)[0];
  const retryBody = JSON.parse(retryReq.body);
  assert.equal(retryBody.client_turn_id, id2);
  assert.equal(retryBody.history[0].client_turn_id, id1);
  assert.equal(retryBody.history[1].client_turn_id, id1);
  assert.deepEqual(getSpeakTexts(env2.fetchCalls), ['Second reply.'], 'speaks id2 once (never spoken before)');
  assert.equal(env2.ctx.readUnsent().length, 0);

  // Session 3 (REOPEN where preview WAS spoken before close, NOT yet in resume, then user retries -> replay must NOT re-speak)
  const storage3 = createStorage({ 'reel.who': 'vintos', 'reel.vintosSecret': 'test-secret' });
  const stream3 = makeControlledNdjsonResponse();
  const env3a = createReelEnv({
    storage: storage3,
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/chat')) return stream3.response;
    }
  });
  await flushMicrotasks();
  env3a.ctx.S.film = { title: 'Blade Runner', year: '1982' };
  env3a.ctx.S.sessionStart = Date.now() - 60000;
  env3a.document.getElementById('chatInput').value = 'rain again';
  const p3 = env3a.ctx.sendMessage();
  await flushMicrotasks();
  const id3 = JSON.parse(getChatCalls(env3a.fetchCalls)[0].body).client_turn_id;
  stream3.pushBytes(JSON.stringify({ reply_preview: 'Always raining in this city.' }) + '\n');
  await flushMicrotasks();
  stream3.fail(new Error('dropped'));
  await p3;
  assert.deepEqual(getSpeakTexts(env3a.fetchCalls), ['Always raining in this city.']);

  const env3b = createReelEnv({
    storage: storage3,
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/resume')) {
        return makeJsonResponse({
          resumable: true,
          film_title: 'Blade Runner',
          film_year: '1982',
          elapsed_seconds: 90,
          chat_history: [{ role: 'user', content: 'rain again', client_turn_id: id3 }],
          planned_actions: [],
          session_map: []
        });
      }
      if (req.url.includes('/api/game/reelroom/clock')) {
        return makeJsonResponse({ night: true, state: 'unknown', position_s: null });
      }
      if (req.url.includes('/api/game/reelroom/chat')) {
        return makeJsonResponse({ reply: 'Always raining in this city.', replayed: true, journaled: true, client_turn_id: id3 });
      }
    }
  });
  await flushMicrotasks();
  env3b.clearCalls();
  await env3b.ctx.resumeSession();
  await env3b.ctx.retryTurn(id3);
  assert.equal(getSpeakTexts(env3b.fetchCalls).length, 0, 'must not duplicate speech across reopen on replay');
  assert.equal(env3b.ctx.readUnsent().length, 0);
});

test('Film map clock controls, new night unknown event, resume/periodic clock poll, action scheduling, companion pause separation, and /clock/end on confirmed end', async () => {
  const startMs = 1_700_000_000_000;
  let clockServerState = { night: true, state: 'unknown', position_s: null, anchor_at: null, anchor_position_s: null, speed: 1, now: startMs / 1000 };
  const clockEndCalls = [];
  const lightCalls = [];

  const env = createReelEnv({
    startNowMs: startMs,
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/clock/end')) {
        clockEndCalls.push(JSON.parse(req.body));
        return makeJsonResponse({ ok: true });
      }
      if (req.url.includes('/api/game/reelroom/clock') && req.method === 'POST') {
        const body = JSON.parse(req.body);
        const ev = body.event;
        const nowSec = env.ctx.Date.now() / 1000;
        if (ev.position_s === undefined) {
          clockServerState = { night: true, state: 'unknown', position_s: null, anchor_at: null, anchor_position_s: null, speed: 1, now: nowSec };
        } else {
          const nextState = ev.kind === 'play' ? 'playing' : ev.kind === 'pause' ? 'paused' : (clockServerState.state === 'playing' ? 'playing' : 'paused');
          clockServerState = {
            night: true,
            state: nextState,
            position_s: ev.position_s,
            anchor_at: nowSec,
            anchor_position_s: ev.position_s,
            speed: nextState === 'playing' ? 1 : 0,
            now: nowSec
          };
        }
        return makeJsonResponse(clockServerState);
      }
      if (req.url.includes('/api/game/reelroom/clock') && req.method === 'GET') {
        return makeJsonResponse(clockServerState);
      }
      if (req.url.includes('/api/game/reelroom/plan')) {
        return makeJsonResponse({ status: 'planned', actions: [] });
      }
      if (req.url.includes('/api/game/reelroom/chat')) {
        return makeJsonResponse({ reply: 'Ready for Alien.' });
      }
      if (req.url.includes('/api/home/lights/flicker')) {
        lightCalls.push(req);
        return makeJsonResponse({ ok: true });
      }
      if (req.url.includes('/api/game/reelroom/summary')) {
        return makeJsonResponse({ summary: 'Good night.' });
      }
    }
  });
  await flushMicrotasks();
  env.clearCalls();

  // 1) New night starts film map with unknown position event (before /plan)
  env.ctx.S.film = { title: 'Alien (1979)', year: '1979', runtime_minutes: 117, genre: 'Sci-Fi', director: 'Ridley Scott', logline: 'In space...' };
  await env.ctx.startRoom();

  const initialClockPosts = getClockCalls(env.fetchCalls).filter(c => c.method === 'POST');
  assert.equal(initialClockPosts.length, 1);
  assert.deepEqual(JSON.parse(initialClockPosts[0].body), {
    title: 'Alien (1979)',
    event: { kind: 'position', source:'page', at:1700000000000 }
  });
  assert.equal(env.ctx.S.filmClock.state, 'unknown');
  assert.equal(env.document.getElementById('filmPosInput').value, '', 'never guesses position from room timer');

  // Verify periodic clock poll interval was registered
  const clockPoller = env.intervals.find(i => !i.cleared && i.fn === env.ctx.syncFilmClock);
  assert.ok(clockPoller, 'periodic GET /clock interval registered');

  // 2) Companion pause sends NO clock event
  env.clearCalls();
  env.ctx.togglePause();
  assert.equal(env.ctx.S.paused, true);
  assert.equal(getClockCalls(env.fetchCalls).length, 0, 'companion pause must not send clock event');
  env.ctx.togglePause(); // unpause companion
  assert.equal(env.ctx.S.paused, false);
  assert.equal(getClockCalls(env.fetchCalls).length, 0, 'companion resume must not send clock event');

  // 3) Manual Play with empty input while unknown sends no guessed position_s
  await env.ctx.filmPlay();
  assert.deepEqual(JSON.parse(getClockCalls(env.fetchCalls)[0].body), {
    title: 'Alien (1979)',
    event: { kind: 'play', source:'page', at:1700000000000 }
  });
  assert.equal(env.ctx.getFilmPositionSeconds(), null);

  // 4) Manual Seek with empty/invalid input sends nothing
  env.clearCalls();
  env.document.getElementById('filmPosInput').value = ''; env.document.getElementById('filmPosInput').dispatchEvent('input');
  await env.ctx.filmSeek();
  env.document.getElementById('filmPosInput').value = '99:99'; env.document.getElementById('filmPosInput').dispatchEvent('input');
  await env.ctx.filmSeek();
  assert.equal(getClockCalls(env.fetchCalls).length, 0, 'invalid/empty seek does not send guessed event');

  // 5) Manual Play at 30:34 -> playing at 1834s; advance 90s -> Pause sends live 1924s (and leaves companion unpaused)
  env.document.getElementById('filmPosInput').value = '30:34'; env.document.getElementById('filmPosInput').dispatchEvent('input');
  await env.ctx.filmPlay();
  assert.deepEqual(JSON.parse(getClockCalls(env.fetchCalls)[0].body), {
    title: 'Alien (1979)',
    event: { kind: 'play', position_s: 1834, source:'page', at:1700000000000 }
  });
  assert.equal(env.ctx.S.filmClock.state, 'playing');

  env.advanceMs(90_000);
  assert.equal(Math.round(env.ctx.getFilmPositionSeconds()), 1924);

  await env.ctx.filmPause();
  assert.equal(JSON.parse(getClockCalls(env.fetchCalls)[1].body).event.kind, 'pause');
  assert.equal(Math.round(JSON.parse(getClockCalls(env.fetchCalls)[1].body).event.position_s), 1924);
  assert.equal(env.ctx.S.filmClock.state, 'paused');
  assert.equal(env.ctx.S.paused, false, 'movie pause is separate from companion pause');

  // 6) Action scheduling:
  // While movie is PAUSED at 32:04, even if wall clock advances 20 minutes, action at minute 33 MUST NOT fire!
  env.ctx.S.plannedActions = [
    { id: 'a1', minute: 10, action_type: 'flicker_lights', payload: '', emoji: '⚡', reason: 'ten', fired: false, firing: false },
    { id: 'a2', minute: 33, action_type: 'flicker_lights', payload: '', emoji: '⚡', reason: 'thirtythree', fired: false, firing: false }
  ];
  env.advanceMs(20 * 60_000);
  await env.ctx.checkPlannedActions();
  assert.equal(lightCalls.length, 0, 'paused movie clock freezes action scheduling');
  assert.equal(env.ctx.S.plannedActions[0].fired, false, 'paused movie clock does not expire actions');

  // Seek to 10:00 and Play -> wall clock is >20m, but film clock is 10m -> fires a1 (minute 10), NOT a2 (minute 33)
  env.document.getElementById('filmPosInput').value = '10:00'; env.document.getElementById('filmPosInput').dispatchEvent('input');
  await env.ctx.filmSeek();
  await env.ctx.filmPlay();
  await env.ctx.checkPlannedActions();
  assert.equal(lightCalls.length, 1, 'known playing position schedules minute-10 action');
  assert.equal(env.ctx.S.plannedActions[0].fired, true);
  assert.equal(env.ctx.S.plannedActions[1].fired, false);

  // Unknown clock preserves old wall-clock behavior
  env.ctx.resetFilmClock();
  env.ctx.S.sessionStart = env.ctx.Date.now() - 33 * 60_000;
  await env.ctx.checkPlannedActions();
  assert.equal(lightCalls.length, 2, 'unknown clock preserves old wall-clock scheduling');
  assert.equal(env.ctx.S.plannedActions[1].fired, true);

  // 7) /clock/end ONLY on confirmed end
  env.setConfirm(false);
  await env.ctx.endSession();
  assert.equal(clockEndCalls.length, 0, 'cancelled end must not call /clock/end');

  env.setConfirm(true);
  await env.ctx.endSession();
  assert.deepEqual(clockEndCalls, [{ title: 'Alien (1979)' }]);
});

test('Capture-time position on screenshot (cast/tv) and mic observe, no scene_change from tone edge, replan respects companion pause', async () => {
  const startMs = 1_700_000_000_000;
  let castAvailable = true;
  let lookReply = { intensity: 0.95, clarity: 0.35, stability: 0.15, edge: 'surge', visual_description: 'red corridor with flashing strobe' };
  let observeReply = { ok: true, replan: false };
  let planCalls = 0;

  const env = createReelEnv({
    startNowMs: startMs,
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/cast/frame')) {
        if (castAvailable) return makeBlobResponse('cast-jpg-bytes');
        return makeJsonResponse({ detail: 'no cast' }, { status: 404 });
      }
      if (req.url.includes('/api/game/screenshot')) {
        return makeBlobResponse('tv-jpg-bytes');
      }
      if (req.url.includes('/api/game/reelroom/chat')) {
        const body = JSON.parse(req.body);
        if (body.mode === 'decide') {
          return makeJsonResponse({ reply: '{"speak":false,"message":"","reason":"hold"}' });
        }
        // Simulate 25 seconds elapsing while vision model analyzes screenshot!
        env.advanceMs(25_000);
        return makeJsonResponse({ reply: JSON.stringify(lookReply) });
      }
      if (req.url.includes('/api/game/reelroom/audio')) {
        // Simulate 12 seconds elapsing while audio is analyzed!
        env.advanceMs(12_000);
        return makeJsonResponse({
          audio_signature: { rms_energy: 0.72, speech_density: 0.35, spectral_flux: 0.24 },
          edge: 'surge',
          confidence: 0.88,
          timestamp: '15:00',
          transcript_snippet: 'invented dialogue that must never go to observe'
        });
      }
      if (req.url.includes('/api/game/reelroom/observe')) {
        return makeJsonResponse(observeReply);
      }
      if (req.url.includes('/api/game/reelroom/plan')) {
        planCalls++;
        return makeJsonResponse({ status: 'planned', actions: [] });
      }
    }
  });
  await flushMicrotasks();
  env.clearCalls();

  env.ctx.S.film = { title: 'Alien (1979)', year: '1979' };
  env.ctx.S.sessionStart = startMs - 300_000;

  // Set playing clock anchored at 600s (10:00) at startMs
  env.ctx.applyFilmClock({
    night: true,
    state: 'playing',
    position_s: 600,
    anchor_at: startMs / 1000,
    anchor_position_s: 600,
    speed: 1,
    now: startMs / 1000
  });

  // 1) Cast screenshot: clock advances 600 -> 625 during look, but /observe MUST report capture-time 600s and scene_change: false despite edge:"surge"
  await env.ctx.takeScreenshot();
  assert.equal(Math.round(env.ctx.getFilmPositionSeconds()), 625);
  let obs = getObserveCalls(env.fetchCalls);
  assert.equal(obs.length, 1);
  const castObs = JSON.parse(obs[0].body);
  assert.equal(castObs.title, 'Alien (1979)');
  assert.equal(castObs.source, 'cast');
  assert.equal(castObs.position_s, 600, 'must report film position at CAPTURE time, not finish time');
  assert.equal(castObs.seen, 'red corridor with flashing strobe');
  assert.equal(castObs.scene_change, false, 'must not claim scene_change merely from tone edge');

  // 2) TV fallback screenshot with placeholder description -> must NOT send /observe
  castAvailable = false;
  lookReply = { intensity: 0.5, clarity: 0.7, stability: 0.8, edge: 'none', visual_description: 'none' };
  await env.ctx.takeScreenshot();
  assert.equal(getObserveCalls(env.fetchCalls).length, 1, 'placeholder visual_description skipped');

  // 3) TV fallback screenshot with established scene_change: true and replan: true
  const tvCapturePos = env.ctx.getFilmPositionSeconds(); // 650s
  lookReply = { intensity: 0.6, clarity: 0.8, stability: 0.7, edge: 'reveal', visual_description: 'exterior view of spacecraft in orbit', scene_change: true };
  observeReply = { ok: true, replan: true };
  await env.ctx.takeScreenshot();
  obs = getObserveCalls(env.fetchCalls);
  assert.equal(obs.length, 2);
  const tvObs = JSON.parse(obs[1].body);
  assert.equal(tvObs.source, 'tv');
  assert.equal(tvObs.position_s, tvCapturePos);
  assert.equal(tvObs.scene_change, true);
  const lookCalls=getChatCalls(env.fetchCalls).filter(c=>JSON.parse(c.body).mode==='look');
  assert.match(JSON.parse(lookCalls.at(-1).body).message,/scene_change true only/);
  assert.match(JSON.parse(lookCalls.at(-1).body).message,/Previous observed frame: /);
  assert.equal(planCalls, 1, 'replan triggered when allowed and not paused');

  // 4) When companion is paused (her stop), replan: true must NOT call /plan
  env.ctx.S.paused = true;
  await env.ctx.takeScreenshot();
  assert.equal(planCalls, 1, 'her pause/stop on the page wins over replan');
  env.ctx.S.paused = false;

  // 5) Mic audio analysis: capture-time position, measured facts only, channel: 'unsure', scene_change: false, NO transcript_snippet
  const micCapturePos = env.ctx.getFilmPositionSeconds();
  observeReply = { ok: true, replan: false };
  await env.ctx.analyzeAudio({ type: 'audio/webm', _data: 'audio-bytes' });
  obs = getObserveCalls(env.fetchCalls);
  assert.equal(obs.length, 4);
  const micObs = JSON.parse(obs[3].body);
  assert.equal(micObs.channel, 'unsure');
  assert.equal(micObs.position_s, micCapturePos, 'mic observe uses capture-time position');
  assert.equal(micObs.scene_change, false);
  assert.equal(micObs.heard,'The sound suddenly swelled.');
  assert.equal(micObs.heard.includes('invented dialogue'), false, 'must never forward unverified/invented dialogue');
  assert.equal(micObs.seen, undefined);

  // 6) Unknown clock skips /observe (avoids 400)
  env.ctx.resetFilmClock();
  await env.ctx.takeScreenshot();
  await env.ctx.analyzeAudio({ type: 'audio/webm', _data: 'audio-bytes' });
  assert.equal(getObserveCalls(env.fetchCalls).length, 4, 'no /observe sent while film clock is unknown');
});

test('Resume reads GET /clock with server time offset and interpolates anchored position between polls', async () => {
  const clientStartMs = 1_700_000_010_000; // client clock is +10s ahead of server clock
  const serverNowSec = 1_700_000_000;
  const env = createReelEnv({
    startNowMs: clientStartMs,
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/resume')) {
        return makeJsonResponse({
          resumable: true,
          film_title: 'Alien (1979)',
          film_year: '1979',
          elapsed_seconds: 600,
          chat_history: [],
          planned_actions: [],
          session_map: []
        });
      }
      if (req.url.includes('/api/game/reelroom/clock') && req.method === 'GET') {
        return makeJsonResponse({
          night: true,
          title: 'Alien (1979)',
          key: 'alien',
          state: 'playing',
          position_s: 1220,
          source: 'manual',
          anchor_at: serverNowSec - 20,
          anchor_position_s: 1200,
          speed: 1,
          now: serverNowSec
        });
      }
    }
  });
  await flushMicrotasks();
  env.clearCalls();

  await env.ctx.resumeSession();

  const clockGets = getClockCalls(env.fetchCalls).filter(c => c.method === 'GET');
  assert.equal(clockGets.length, 1);
  assert.ok(clockGets[0].url.includes('title=Alien%20(1979)'));
  assert.equal(env.ctx.S.filmClock.state, 'playing');
  // Immediately upon receipt, anchor_position_s + (serverNow - anchor_at) * speed = 1200 + 20 = 1220
  assert.equal(Math.round(env.ctx.getFilmPositionSeconds()), 1220);
  // 15 seconds later on client clock -> 1235
  env.advanceMs(15_000);
  assert.equal(Math.round(env.ctx.getFilmPositionSeconds()), 1235);
  assert.equal(env.ctx.formatFilmPosition(env.ctx.getFilmPositionSeconds()), '20:35');
});

test('Early text: failure in final frame after preview removes unjournaled preview, preserves pending & original id for explicit retry', async () => {
  let callCount = 0;
  const stream = makeControlledNdjsonResponse();
  const env = createReelEnv({
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/chat')) {
        callCount++;
        const body = JSON.parse(req.body);
        if (callCount === 1) return stream.response;
        return makeJsonResponse({
          reply: 'Watch the corridor.',
          replayed: true,
          journaled: true,
          client_turn_id: body.client_turn_id
        });
      }
    }
  });
  await flushMicrotasks();
  env.clearCalls();
  env.ctx.S.film = { title: 'Alien (1979)', year: '1979' };
  env.ctx.S.sessionStart = Date.now() - 60_000;

  env.document.getElementById('chatInput').value = 'what now?';
  const p = env.ctx.sendMessage();
  await flushMicrotasks();
  const turnId = JSON.parse(getChatCalls(env.fetchCalls)[0].body).client_turn_id;

  stream.pushBytes(JSON.stringify({ reply_preview: 'Watch the corridor.' }) + '\n');
  await flushMicrotasks();
  assert.ok(env.ctx.findTurnBubble(turnId, 'assistant'));
  assert.deepEqual(getSpeakTexts(env.fetchCalls), ['Watch the corridor.']);

  stream.pushBytes(JSON.stringify({
    final: { reply: '', error: 'journal write failed', client_turn_id: turnId, journaled: false },
    client_turn_id: turnId,
    preview_matches: false
  }) + '\n');
  stream.close();
  await p;

  assert.equal(env.ctx.findTurnBubble(turnId, 'assistant'), null, 'unjournaled failed preview removed');
  assert.equal(env.ctx.readUnsent().length, 1, 'pending preserved');
  assert.equal(env.ctx.readUnsent()[0].id, turnId, 'original client_turn_id preserved');

  // Explicit retry succeeds with original id, restores bubble, does NOT re-speak
  await env.ctx.retryTurn(turnId);
  assert.equal(JSON.parse(getChatCalls(env.fetchCalls)[1].body).client_turn_id, turnId);
  assert.equal(env.ctx.findTurnBubble(turnId, 'assistant').querySelector('.msg-body').textContent, 'Watch the corridor.');
  assert.deepEqual(getSpeakTexts(env.fetchCalls), ['Watch the corridor.'], 'not spoken twice');
  assert.equal(env.ctx.readUnsent().length, 0);
});


test('DB review: stale focused position pauses at current film time', async()=>{
 const env=createReelEnv({fetchHandler:async(q)=>{if(q.url.includes('/clock')&&q.method==='POST'){const e=JSON.parse(q.body).event;return makeJsonResponse({ok:true,applied:true,state:e.kind==='play'?'playing':'paused',position_s:e.position_s??null,source:'page'});}}});
 await flushMicrotasks(); env.ctx.S.film={title:'Alien'};env.ctx.S.sessionStart=env.ctx.Date.now();
 const inp=env.document.getElementById('filmPosInput');env.document.activeElement=inp;inp.value='10:00';inp.dispatchEvent('input');
 await env.ctx.filmPlay();env.advanceMs(300000);env.ctx.renderFilmClock();await env.ctx.filmPause();
 assert.deepEqual(getClockCalls(env.fetchCalls).filter(c=>c.method==='POST').map(c=>JSON.parse(c.body).event.position_s),[600,900]);
});
for(const ok of [true,false])test('DB review: replan preserves fired actions and prior plan on failure '+ok,async()=>{
 const env=createReelEnv({fetchHandler:async(q)=>{if(q.url.includes('/observe'))return makeJsonResponse({ok:true,replan:true});if(q.url.includes('/plan'))return ok?makeJsonResponse({status:'planned',actions:[{id:'n',minute:50,action_type:'line',emoji:'x'}]}):makeJsonResponse({detail:'busy'},{status:502});}});
 await flushMicrotasks();env.ctx.S.film={title:'Alien'};env.ctx.S.planStatus='planned';env.ctx.S.plannedActions=[{id:'a',minute:5,fired:true},{id:'b',minute:40,fired:false}];
 await env.ctx.observeFilm({seen:'ship',position_s:600,source:'tv',scene_change:true});
 assert.equal(JSON.stringify(env.ctx.S.plannedActions.map(a=>[a.id,!!a.fired])),JSON.stringify([['a',true],[ok?'n':'b',false]]));
});
test('DB review: mistaken forward seek does not consume unfired action',async()=>{
 const env=createReelEnv();await flushMicrotasks();env.ctx.S.film={title:'Alien'};env.ctx.S.sessionStart=env.ctx.Date.now();env.ctx.S.plannedActions=[{id:'a',minute:10,action_type:'message_gloria',payload:'fixture',fired:false}];
 env.ctx.applyFilmClock({night:true,state:'playing',position_s:2400});await env.ctx.checkPlannedActions();assert.equal(env.ctx.S.plannedActions[0].fired,false);assert.equal(env.ctx.S.plannedActions[0].expired,true);
 env.ctx.applyFilmClock({night:true,state:'playing',position_s:600});await env.ctx.checkPlannedActions();assert.equal(env.ctx.S.plannedActions[0].fired,true);
});


test('DB review: repeated planner IDs retain all acts', async()=>{
  const env=createReelEnv({fetchHandler:async(q)=>{ if(q.url.includes('/observe'))return makeJsonResponse({ok:true,replan:true}); if(q.url.includes('/plan'))return makeJsonResponse({status:'planned',actions:[{id:'1',minute:50,action_type:'flicker_lights',emoji:'x'},{id:'2',minute:70,action_type:'speak_phone',emoji:'x'}]}); }});
  await flushMicrotasks(); env.ctx.S.film={title:'Alien'}; env.ctx.S.planStatus='planned';
  env.ctx.S.plannedActions=[{id:'1',minute:5,action_type:'flicker_lights',fired:true,emoji:'x'},{id:'2',minute:40,action_type:'speak_phone',fired:false,emoji:'x'}];
  await env.ctx.observeFilm({seen:'ship',position_s:600,source:'tv',scene_change:true});
  const a=env.ctx.S.plannedActions;
  assert.equal(a.length,3);
  assert.equal(new Set(a.map(x=>x.id)).size,3);
  assert.equal(JSON.stringify(a.map(x=>[x.minute,!!x.fired])),JSON.stringify([[5,true],[50,false],[70,false]]));
});

// ── READ-ONLY CONNECTION & DEVICE SIGNS TESTS ───────────────────────────────

test('Device signs HTML, CSS reduced motion, ReelRoom colors, accessible markup, no stored values, no mic numeric sender', () => {
  const headerMatch = REEL_HTML.match(/<div class="room-header">([\s\S]*?)<div class="planned-strip"/);
  assert.ok(headerMatch, 'room-header exists');
  const headerHtml = headerMatch[1];
  assert.ok(headerHtml.includes('id="roomDeviceSigns"'), 'device signs row lives inside room header');
  assert.ok(headerHtml.includes('class="dev-signs dev-signs-room hidden"'), 'device signs row starts hidden with dev-signs classes');
  assert.ok(headerHtml.includes('aria-label="Connection and device signs"'), 'device signs container has accessible label');

  // CSS rules: reduced motion & ReelRoom palette tokens
  assert.match(REEL_HTML, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.dev-sign\[data-state="playing"\][\s\S]*?animation:\s*none;\s*transition:\s*none/);
  assert.match(REEL_HTML, /\.dev-sign\[data-state="lit"\],\s*\.dev-sign\[data-state="connected"\],\s*\.dev-sign\[data-state="held"\]\{[^}]*var\(--gold\)/);
  assert.match(REEL_HTML, /\.dev-sign\[data-state="trouble"\]\{[^}]*var\(--coral\)/);
  assert.match(REEL_HTML, /\.dev-signs\.hidden\{display:none\}/);

  // No microphone numeric sender endpoints/payloads added
  assert.equal(REEL_HTML.includes('/api/devices/mic'), false, 'must not implement microphone numeric sender');
  assert.equal(REEL_HTML.includes('/api/mic/'), false, 'must not implement microphone numeric sender');

  const env = createReelEnv();
  const row = env.document.getElementById('roomDeviceSigns');
  // 9 signs + 1 separator = 10 children
  assert.equal(row.children.length, 10);
  assert.equal(row.children[3].className, 'dev-signs-sep');
  assert.equal(row.children[3].getAttribute('aria-hidden'), 'true');

  const signs = readSignElements(env);
  const expectedKeys = ['bridge', 'watch', 'mic', 'mission', 'fizz', 'ridge', 'hips', 'ferri', 'shirt'];
  assert.deepEqual(Object.keys(signs), expectedKeys);
  for (const key of expectedKeys) {
    assert.equal(signs[key].state, 'unknown');
    assert.equal(signs[key].role, 'img');
    assert.ok(signs[key].label.endsWith(': unknown'), `${key} initial aria-label is unknown`);
    assert.equal(signs[key].title, signs[key].label);
    assert.ok(signs[key].innerHTML.includes('aria-hidden="true"'), `${key} svg is aria-hidden`);
  }

  // No device-sign keys stored in localStorage
  for (const k of env.localStorage._store.keys()) {
    assert.equal(/sign|felt|device/i.test(k), false, `must not store sign state in localStorage (${k})`);
  }
});

test('Device signs normalization matches approved build25 semantics exactly', () => {
  const env = createReelEnv();
  const normalize = env.ctx._devSignsNormalize;
  const labelFor = (key, state) => {
    const def = env.ctx._DEV_SIGN_DEFS.find(d => d.key === key);
    return env.ctx._devSignLabel(def, state);
  };

  // 1) Rejected / invalid payloads -> null
  for (const bad of [
    null,
    undefined,
    'str',
    42,
    [],
    {},
    { unrelated: true },
    { error: 'boom', bridge: { up: true, ago_s: 1 } },
    { ok: false, bridge: { up: true, ago_s: 1 } },
    { success: false, felt: ['mission'], felt_ago_s: 2 }
  ]) {
    assert.equal(normalize(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }

  // 2) Signal strict-less-than freshness boundaries (bridge < 15, watch < 180, mic < 15)
  const freshSignals = normalize({
    bridge: { up: true, ago_s: 14.9 },
    watch: { arriving: true, ago_s: 179.9 },
    mic: { arriving: true, ago_s: 0 }
  });
  assert.equal(freshSignals.bridge, 'lit');
  assert.equal(freshSignals.watch, 'lit');
  assert.equal(freshSignals.mic, 'lit');

  const boundaryStaleSignals = normalize({
    bridge: { up: true, ago_s: 15 },
    watch: { arriving: true, ago_s: 180 },
    mic: { arriving: true, ago_s: 15 }
  });
  assert.equal(boundaryStaleSignals.bridge, 'unknown');
  assert.equal(boundaryStaleSignals.watch, 'unknown');
  assert.equal(boundaryStaleSignals.mic, 'unknown');

  const downAndBadSignals = normalize({
    bridge: { up: false },
    watch: { arriving: false, ago_s: 9999 },
    mic: { arriving: 'yes', ago_s: 1 }
  });
  assert.equal(downAndBadSignals.bridge, 'dim');
  assert.equal(downAndBadSignals.watch, 'dim');
  assert.equal(downAndBadSignals.mic, 'unknown');

  const negativeAndNaNSignals = normalize({
    bridge: { up: true, ago_s: -1 },
    watch: { arriving: true, ago_s: Number.NaN },
    mic: { arriving: true, ago_s: Number.POSITIVE_INFINITY }
  });
  assert.equal(negativeAndNaNSignals.bridge, 'unknown');
  assert.equal(negativeAndNaNSignals.watch, 'unknown');
  assert.equal(negativeAndNaNSignals.mic, 'unknown');

  // 3) Connected contract (connected_ago_s <= 40), playing validation, and shirt exception
  const connectedOk = normalize({
    connected_ago_s: 40,
    connected: {
      mission: true,
      fizz: true,
      ridge: false,
      ferri: null,
      thruster: true,
      shirt: false // shirt ignores connected contract
    },
    felt_ago_s: 180,
    felt: ['  Shirt ', 'ridge', 123],
    playing: {
      mission: { pattern: 'pulse', intensity: 0.4 },
      fizz: { pattern: 'still', intensity: 0.9 }, // still ignored
      ridge: { pattern: 'wave', intensity: 0.8 }, // disconnected beats playing when connected present
      ferri: { pattern: 'wave', intensity: 0 } // zero intensity ignored
    }
  });
  assert.equal(connectedOk.mission, 'playing');
  assert.equal(connectedOk.fizz, 'connected');
  assert.equal(connectedOk.ridge, 'disconnected');
  assert.equal(connectedOk.ferri, 'unknown');
  assert.equal(connectedOk.hips, 'connected');
  assert.equal(connectedOk.shirt, 'felt');

  // Stale connected_ago_s (> 40) makes connected devices + hips unknown, while shirt still uses felt/playing
  const connectedStale = normalize({
    connected_ago_s: 40.1,
    connected: { mission: true, fizz: false, ridge: true, ferri: true, thruster: true },
    felt_ago_s: 10,
    felt: ['mission', 'shirt'],
    playing: { shirt: { pattern: 'hug', intensity: 0.5 }, mission: { pattern: 'wave', intensity: 0.5 } }
  });
  assert.equal(connectedStale.mission, 'unknown');
  assert.equal(connectedStale.fizz, 'unknown');
  assert.equal(connectedStale.ridge, 'unknown');
  assert.equal(connectedStale.ferri, 'unknown');
  assert.equal(connectedStale.hips, 'unknown');
  assert.equal(connectedStale.shirt, 'playing');

  // 4) Legacy / no-connected server: felt + playing fallback & aliases
  const legacyOk = normalize({
    felt_ago_s: 12,
    felt: ['Thruster', 'MISSION', 'ferri'],
    playing: {
      fizz: { pattern: 'buzz', intensity: 0.3 },
      ridge: { pattern: 'wave', intensity: -1 }
    }
  });
  assert.equal(legacyOk.hips, 'felt');
  assert.equal(legacyOk.mission, 'felt');
  assert.equal(legacyOk.ferri, 'felt');
  assert.equal(legacyOk.fizz, 'playing');
  assert.equal(legacyOk.ridge, 'dim');
  assert.equal(legacyOk.shirt, 'dim');

  const legacyStale = normalize({
    felt_ago_s: 180.1,
    felt: ['thruster', 'mission', 'shirt']
  });
  assert.equal(legacyStale.hips, 'unknown');
  assert.equal(legacyStale.mission, 'unknown');
  assert.equal(legacyStale.shirt, 'unknown');

  // 5) Hips precedence: trouble > held+playing > held > held:false > connected.thruster > felt
  assert.equal(
    normalize({ hips: { trouble: true, held: true }, playing: { thruster: { pattern: 'thrust', intensity: 1 } } }).hips,
    'trouble'
  );
  assert.equal(
    normalize({ hips: { trouble: false, held: true }, playing: { thruster: { pattern: 'thrust', intensity: 0.6 } } }).hips,
    'playing'
  );
  assert.equal(
    normalize({ hips: { held: true }, playing: { hips: { pattern: 'still', intensity: 0.6 } } }).hips,
    'held'
  );
  assert.equal(
    normalize({ hips: { held: false }, connected_ago_s: 1, connected: { thruster: true }, felt_ago_s: 1, felt: ['hips'] }).hips,
    'dim'
  );
  assert.equal(
    normalize({ connected_ago_s: 5, connected: { thruster: false }, felt_ago_s: 1, felt: ['thruster'] }).hips,
    'dim'
  );

  // 6) Accessible labels match approved build25 wording
  assert.equal(labelFor('bridge', 'lit'), 'Bridge: up');
  assert.equal(labelFor('bridge', 'dim'), 'Bridge: down');
  assert.equal(labelFor('bridge', 'unknown'), 'Bridge: unknown');
  assert.equal(labelFor('watch', 'lit'), 'Watch: arriving');
  assert.equal(labelFor('watch', 'dim'), 'Watch: not arriving');
  assert.equal(labelFor('mic', 'lit'), 'Microphone: arriving');
  assert.equal(labelFor('mic', 'dim'), 'Microphone: not arriving');
  assert.equal(labelFor('hips', 'trouble'), 'Thruster / Hips: trouble');
  assert.equal(labelFor('hips', 'playing'), 'Thruster / Hips: playing');
  assert.equal(labelFor('hips', 'held'), 'Thruster / Hips: held');
  assert.equal(labelFor('hips', 'connected'), 'Thruster / Hips: connected');
  assert.equal(labelFor('hips', 'felt'), 'Thruster / Hips: last known to him');
  assert.equal(labelFor('hips', 'dim'), 'Thruster / Hips: not held');
  assert.equal(labelFor('mission', 'playing'), 'Mission: playing (last known to him)');
  assert.equal(labelFor('mission', 'connected'), 'Mission: connected');
  assert.equal(labelFor('mission', 'disconnected'), 'Mission: disconnected');
  assert.equal(labelFor('mission', 'felt'), 'Mission: last known to him');
  assert.equal(labelFor('mission', 'dim'), 'Mission: not last known to him');
});

test('Device signs lifecycle: Vintos roomScreen active & visible only, 12s poll, current base/auth, no overlap, abort on leave/hide/pagehide', async () => {
  let feltHandler = async () => makeJsonResponse({
    bridge: { up: true, ago_s: 2 },
    watch: { arriving: true, ago_s: 10 },
    mic: { arriving: false, ago_s: 3 },
    connected_ago_s: 4,
    connected: { mission: true, fizz: false, ridge: true, ferri: true, thruster: true },
    hips: { held: true, trouble: false },
    playing: { mission: { pattern: 'pulse', intensity: 0.7 } },
    felt_ago_s: 5,
    felt: ['shirt']
  });

  const env = createReelEnv({
    fetchHandler: async (req) => {
      if (req.url.includes('/api/devices/felt')) return feltHandler(req);
      if (req.url.includes('/api/game/reelroom/plan')) return makeJsonResponse({ status: 'planned', actions: [] });
      if (req.url.includes('/api/game/reelroom/chat')) return makeJsonResponse({ reply: 'Ready.' });
      if (req.url.includes('/api/game/reelroom/clock')) return makeJsonResponse({ night: true, state: 'unknown', position_s: null });
      if (req.url.includes('/api/game/reelroom/summary')) return makeJsonResponse({ summary: 'Saved.' });
    }
  });
  await flushMicrotasks();

  // 1) On setupScreen as Vintos: must NOT poll /api/devices/felt and no 12s poll interval active
  assert.equal(getDeviceSignCalls(env.fetchCalls).length, 0, 'must not poll on setupScreen');
  assert.equal(env.intervals.some(i => !i.cleared && i.ms === 12000), false, 'no 12s interval on setupScreen');
  assert.equal(env.document.getElementById('roomDeviceSigns').classList.contains('hidden'), false, 'shown for vintos');

  // 2) On loadingScreen as Vintos: still must NOT poll
  env.ctx.showScreen('loadingScreen');
  await flushMicrotasks();
  assert.equal(getDeviceSignCalls(env.fetchCalls).length, 0, 'must not poll on loadingScreen');

  // 3) Velaris on roomScreen: must NOT poll and row must be hidden
  env.ctx.setWho('velaris');
  env.ctx.showScreen('roomScreen');
  await flushMicrotasks();
  assert.equal(getDeviceSignCalls(env.fetchCalls).length, 0, 'must not poll for velaris');
  assert.equal(env.document.getElementById('roomDeviceSigns').classList.contains('hidden'), true, 'hidden for velaris');

  // 4) Switch back to Vintos while on roomScreen -> starts immediately with current base() & auth() & 12s interval
  env.document.getElementById('aegisUrl').value = 'http://127.0.0.1:8500/';
  env.document.getElementById('vintosSecret').value = 'secret-alpha';
  env.clearCalls();
  env.ctx.setWho('vintos');
  await flushMicrotasks();

  assert.equal(env.document.getElementById('roomDeviceSigns').classList.contains('hidden'), false);
  let calls = getDeviceSignCalls(env.fetchCalls);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:8500/api/devices/felt');
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].cache, 'no-store');
  assert.equal(calls[0].headers['X-Vintos-Secret'], 'secret-alpha');

  const pollInterval = env.intervals.find(i => !i.cleared && i.ms === 12000);
  assert.ok(pollInterval, '12s polling interval registered');

  let signs = readSignElements(env);
  assert.equal(signs.bridge.state, 'lit');
  assert.equal(signs.bridge.label, 'Bridge: up');
  assert.equal(signs.watch.state, 'lit');
  assert.equal(signs.mic.state, 'dim');
  assert.equal(signs.mission.state, 'playing');
  assert.equal(signs.fizz.state, 'disconnected');
  assert.equal(signs.ridge.state, 'connected');
  assert.equal(signs.hips.state, 'held');
  assert.equal(signs.ferri.state, 'connected');
  assert.equal(signs.shirt.state, 'felt');

  // 5) Changing base()/auth() is picked up on next 12s poll; no overlap while in-flight
  env.document.getElementById('aegisUrl').value = 'http://10.0.0.9:8500';
  env.document.getElementById('vintosSecret').value = 'secret-beta';
  let releaseInflight = null;
  let capturedSignal = null;
  feltHandler = (req) => new Promise((resolve, reject) => {
    capturedSignal = req.signal;
    req.signal.addEventListener('abort', () => reject(new Error('aborted')));
    releaseInflight = resolve;
  });

  const pInflight = pollInterval.fn();
  await flushMicrotasks();
  calls = getDeviceSignCalls(env.fetchCalls);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'http://10.0.0.9:8500/api/devices/felt');
  assert.equal(calls[1].headers['X-Vintos-Secret'], 'secret-beta');

  // Firing 12s poll again while still in-flight MUST NOT overlap
  await pollInterval.fn();
  assert.equal(getDeviceSignCalls(env.fetchCalls).length, 2, 'must not overlap in-flight poll');

  // 6) Leaving roomScreen aborts in-flight fetch, clears 12s interval, resets all signs to unknown
  env.ctx.showScreen('summaryScreen');
  await pInflight;
  await flushMicrotasks();
  assert.equal(capturedSignal.aborted, true, 'leaving roomScreen aborts in-flight fetch');
  assert.equal(pollInterval.cleared, true, 'leaving roomScreen clears 12s interval');
  signs = readSignElements(env);
  for (const key of Object.keys(signs)) {
    assert.equal(signs[key].state, 'unknown', `${key} reset to unknown on leave`);
  }

  // 7) Re-enter roomScreen via startRoom, then hide tab (visibilitychange) -> abort & unknown, then show -> resume
  env.clearCalls();
  feltHandler = async () => makeJsonResponse({ bridge: { up: true, ago_s: 1 } });
  env.ctx.S.film = { title: 'Solaris', year: '1972', runtime_minutes: 167, genre: 'Sci-Fi', director: 'Tarkovsky', logline: '...' };
  await env.ctx.startRoom();
  await flushMicrotasks();
  assert.equal(getDeviceSignCalls(env.fetchCalls).length, 1);
  assert.equal(readSignElements(env).bridge.state, 'lit');

  const activeInterval2 = env.intervals.find(i => !i.cleared && i.ms === 12000);
  assert.ok(activeInterval2);

  // Start a slow fetch that rejects only after manual release (simulates rapid hide->show resumePending)
  let finishAborted = null;
  let hideSignal = null;
  feltHandler = (req) => new Promise((resolve) => {
    hideSignal = req.signal;
    finishAborted = () => resolve(makeJsonResponse({ bridge: { up: true, ago_s: 1 }, watch: { arriving: true, ago_s: 1 } }));
  });
  const pSlow = activeInterval2.fn();
  await flushMicrotasks();

  // Hide document -> aborts, clears interval, renders unknown
  env.document.hidden = true;
  env.document.visibilityState = 'hidden';
  env.document.dispatchEvent('visibilitychange');
  assert.equal(hideSignal.aborted, true, 'visibility hidden aborts in-flight poll');
  assert.equal(activeInterval2.cleared, true, 'visibility hidden clears 12s interval');
  assert.equal(readSignElements(env).bridge.state, 'unknown', 'visibility hidden resets to unknown');

  // Show document BEFORE old aborted promise unwinds -> queues _devSignsResumePending, no overlap
  feltHandler = async () => makeJsonResponse({ bridge: { up: true, ago_s: 2 }, mic: { arriving: true, ago_s: 3 } });
  env.document.hidden = false;
  env.document.visibilityState = 'visible';
  env.document.dispatchEvent('visibilitychange');
  const countBeforeSettle = getDeviceSignCalls(env.fetchCalls).length;

  // Now old promise resolves with stale payload -> ignored because generation incremented, then resumePending fires fresh poll!
  finishAborted();
  await pSlow;
  await flushMicrotasks();
  assert.equal(getDeviceSignCalls(env.fetchCalls).length, countBeforeSettle + 1, 'resumePending triggers fresh poll after unwind');
  signs = readSignElements(env);
  assert.equal(signs.bridge.state, 'lit');
  assert.equal(signs.mic.state, 'lit');
  assert.equal(signs.watch.state, 'unknown', 'stale aborted response was ignored');

  // 8) pagehide aborts/stops/unknown; pageshow resumes
  const activeInterval3 = env.intervals.find(i => !i.cleared && i.ms === 12000);
  let pagehideSignal = null;
  feltHandler = (req) => new Promise((resolve, reject) => {
    pagehideSignal = req.signal;
    req.signal.addEventListener('abort', () => reject(new Error('pagehide abort')));
  });
  const pHide = activeInterval3.fn();
  await flushMicrotasks();
  env.window.dispatchEvent('pagehide');
  await pHide;
  await flushMicrotasks();
  assert.equal(pagehideSignal.aborted, true, 'pagehide aborts in-flight poll');
  assert.equal(activeInterval3.cleared, true, 'pagehide clears 12s interval');
  assert.equal(readSignElements(env).bridge.state, 'unknown', 'pagehide resets signs to unknown');

  feltHandler = async () => makeJsonResponse({ bridge: { up: true, ago_s: 1 } });
  const beforePageshow = getDeviceSignCalls(env.fetchCalls).length;
  env.window.dispatchEvent('pageshow');
  await flushMicrotasks();
  assert.equal(getDeviceSignCalls(env.fetchCalls).length, beforePageshow + 1, 'pageshow restarts polling on active roomScreen');
  assert.equal(readSignElements(env).bridge.state, 'lit');

  // 9) Confirmed endSession stops polling and resets to unknown
  env.setConfirm(true);
  await env.ctx.endSession();
  await flushMicrotasks();
  assert.equal(env.intervals.some(i => !i.cleared && i.ms === 12000), false, 'endSession clears 12s interval');
  assert.equal(readSignElements(env).bridge.state, 'unknown', 'endSession resets signs to unknown');
});

test('Device signs failures & timeout always fall back to unknown and recover cleanly', async () => {
  let mode = 'ok';
  let hungSignal = null;
  const env = createReelEnv({
    fetchHandler: async (req) => {
      if (!req.url.includes('/api/devices/felt')) return;
      if (mode === 'ok') {
        return makeJsonResponse({
          bridge: { up: true, ago_s: 1 },
          connected_ago_s: 2,
          connected: { mission: true, fizz: true, ridge: true, ferri: true, thruster: true }
        });
      }
      if (mode === 'http500') return makeJsonResponse({ detail: 'server error' }, { status: 500 });
      if (mode === 'network') throw new Error('ECONNREFUSED');
      if (mode === 'badjson') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          async json() { throw new SyntaxError('Unexpected token'); }
        };
      }
      if (mode === 'errorpayload') return makeJsonResponse({ error: 'bridge offline', bridge: { up: true, ago_s: 1 } });
      if (mode === 'empty') return makeJsonResponse({});
      if (mode === 'hang') {
        hungSignal = req.signal;
        return new Promise((resolve, reject) => {
          req.signal.addEventListener('abort', () => reject(new Error('timeout abort')));
        });
      }
    }
  });
  await flushMicrotasks();
  env.ctx.showScreen('roomScreen');
  await flushMicrotasks();

  const pollInterval = env.intervals.find(i => !i.cleared && i.ms === 12000);
  assert.ok(pollInterval);

  const assertAllUnknown = (label) => {
    const signs = readSignElements(env);
    for (const [k, v] of Object.entries(signs)) {
      assert.equal(v.state, 'unknown', `${label}: ${k} must be unknown`);
    }
  };

  // Start lit/connected
  assert.equal(readSignElements(env).bridge.state, 'lit');
  assert.equal(readSignElements(env).mission.state, 'connected');

  // Test each failure mode transitions from lit -> unknown, then recovers on ok
  for (const failMode of ['http500', 'network', 'badjson', 'errorpayload', 'empty']) {
    mode = 'ok';
    await pollInterval.fn();
    assert.equal(readSignElements(env).bridge.state, 'lit', `recovered before ${failMode}`);

    mode = failMode;
    await pollInterval.fn();
    assertAllUnknown(failMode);
  }

  // Test 8s timeout aborts hung request, resets to unknown, and clears in-flight so next poll recovers
  mode = 'ok';
  await pollInterval.fn();
  assert.equal(readSignElements(env).bridge.state, 'lit');

  mode = 'hang';
  const beforeTimeoutCount = env.timeouts.length;
  const pHung = pollInterval.fn();
  await flushMicrotasks();

  const timeoutEntry = env.timeouts.slice(beforeTimeoutCount).find(t => t.ms === 8000 && !t.cleared);
  assert.ok(timeoutEntry, '8000ms timeout timer registered for poll');
  assert.equal(hungSignal.aborted, false);

  // Trigger the 8000ms timeout
  timeoutEntry.fn();
  await pHung;
  await flushMicrotasks();

  assert.equal(hungSignal.aborted, true, '8s timeout aborts fetch signal');
  assert.equal(timeoutEntry.cleared, true, 'timeout cleared in finally');
  assertAllUnknown('timeout');

  // Subsequent poll recovers cleanly (in-flight was cleared)
  mode = 'ok';
  await pollInterval.fn();
  assert.equal(readSignElements(env).bridge.state, 'lit');
  assert.equal(readSignElements(env).mission.state, 'connected');
});

// ── NUMERIC ROOM LISTENER SWITCH & OPT-IN GUARD TESTS ───────────────────────

function attachPhysloopToReelEnv(env, { listenHandler } = {}) {
  const clock = new FakeClock(env.ctx.Date.now());
  const audioAdapter = createMockAudioAdapter();
  const physloopFetch = async (url, init = {}) => {
    const rec = {
      url: String(url),
      method: (init.method || 'GET').toUpperCase(),
      headers: { ...(init.headers || {}) },
      cache: init.cache,
      keepalive: Boolean(init.keepalive),
      signal: init.signal || null,
      body: init.body !== undefined ? init.body : null,
    };
    env.fetchCalls.push(rec);
    if (rec.url.includes('/api/physloop/listen')) {
      if (listenHandler) return listenHandler(rec);
      return makeJsonResponse({ listen: true, owner: 'reelroom' });
    }
    if (rec.url.includes('/api/physloop/audio')) {
      return makeJsonResponse({ listen: true, stored: 5 });
    }
    if (rec.url.includes('/api/physloop/release')) {
      return makeJsonResponse({ ok: true });
    }
    return makeJsonResponse({ ok: true });
  };

  const listener = createPhysloopController({
    getCredentials: () => ({ baseUrl: env.ctx.base(), headers: env.ctx.auth() }),
    fetch: physloopFetch,
    clock,
    audioAdapter,
    initialForeground: !env.document.hidden,
    enabled: false,
    onStateChange: (state) => env.window.syncPhysloopFromState?.(state),
  });
  env.window.reelPhysloop = listener;
  const detach = attachBrowserLifecycle(listener, { doc: env.document, win: env.window });
  const onPageshow = () => {
    if (env.document.hidden) env.window.disablePhysloopListener?.({ keepalive: true });
    else listener.setForeground(true);
  };
  env.window.addEventListener('pageshow', onPageshow);
  env.window.renderPhysloopSwitch?.();

  return {
    clock,
    audioAdapter,
    listener,
    detach,
    listens: () => env.fetchCalls.filter(c => c.url.includes('/api/physloop/listen')),
    releases: () => env.fetchCalls.filter(c => c.url.includes('/api/physloop/release')),
  };
}

test('Numeric listener switch HTML/CSS/default state, no localStorage persistence, and explicit film mic untouched', () => {
  const switchMatches = REEL_HTML.match(/id="physloopSwitch"/g) || [];
  assert.equal(switchMatches.length, 1, 'exactly one numeric listener switch exists');

  const headerMatch = REEL_HTML.match(/<div class="room-header">([\s\S]*?)<div class="planned-strip"/);
  assert.ok(headerMatch, 'room-header exists');
  const headerHtml = headerMatch[1];
  assert.ok(headerHtml.includes('id="physloopSwitch"'), 'switch is visibly located in active room header');
  assert.ok(headerHtml.includes('role="switch"'), 'switch uses accessible role="switch"');
  assert.ok(headerHtml.includes('aria-checked="false"'), 'switch is off by default');
  assert.ok(headerHtml.includes('onclick="togglePhysloopListener()"'), 'switch invokes togglePhysloopListener');

  // Module script initializes controller disabled (enabled:false) and never auto-starts
  const moduleMatch = REEL_HTML.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(moduleMatch, 'module script exists');
  assert.match(moduleMatch[1], /enabled\s*:\s*false/);
  assert.equal(moduleMatch[1].includes('listener.start('), false, 'module script must never auto-start');
  assert.equal(moduleMatch[1].includes('listener.startNewNight('), false, 'module script must never auto-start');

  // Explicit film mic remains untouched ({audio:true})
  assert.match(REEL_HTML, /navigator\.mediaDevices\.getUserMedia\(\{audio:true\}\)/);

  const env = createReelEnv();
  const sw = env.document.getElementById('physloopSwitch');
  assert.equal(sw.classList.contains('hidden'), false, 'visible in room for vintos');
  assert.equal(sw.getAttribute('aria-checked'), 'false', 'off by default');
  assert.equal(sw.textContent, 'listen: off');

  // Velaris hides switch
  env.ctx.setWho('velaris');
  assert.equal(sw.classList.contains('hidden'), true, 'hidden for velaris');
  assert.equal(sw.getAttribute('aria-checked'), 'false');

  // Never persisted in localStorage
  for (const k of env.localStorage._store.keys()) {
    assert.equal(/physloop|listener/i.test(k), false, `must not persist listener state (${k})`);
  }
});

test('Numeric listener never claims ownership on open, startRoom, resumeSession, background/reopen, or film mic while off', async () => {
  const gumCalls = [];
  const env = createReelEnv({
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/plan')) return makeJsonResponse({ status: 'planned', actions: [] });
      if (req.url.includes('/api/game/reelroom/chat')) return makeJsonResponse({ reply: 'Ready.' });
      if (req.url.includes('/api/game/reelroom/clock')) return makeJsonResponse({ night: true, state: 'unknown', position_s: null });
      if (req.url.includes('/api/game/reelroom/resume')) {
        return makeJsonResponse({
          resumable: true,
          film_title: 'Solaris',
          film_year: '1972',
          elapsed_seconds: 300,
          chat_history: [{ role: 'assistant', content: 'Welcome back.' }],
          session_map: [],
          planned_actions: [],
        });
      }
      if (req.url.includes('/api/game/reelroom/audio')) {
        return makeJsonResponse({ edge: 'none', timestamp: '05:00', confidence: 0.5, audio_signature: {} });
      }
    },
  });
  const phys = attachPhysloopToReelEnv(env);
  await flushMicrotasks();

  // Mock explicit film mic (MediaRecorder + getUserMedia) to verify it stays untouched and never starts numeric listener
  let lastRecorder = null;
  const mockTrack = { stopped: false, stop() { this.stopped = true; } };
  env.ctx.navigator.mediaDevices = {
    async getUserMedia(constraints) {
      gumCalls.push(constraints);
      return { getTracks: () => [mockTrack] };
    },
  };
  env.ctx.MediaRecorder = class {
    constructor(stream) { this.stream = stream; lastRecorder = this; }
    start() {}
    stop() { if (this.onstop) this.onstop(); }
  };
  env.ctx.Blob = class { constructor(parts, opts) { this.parts = parts; this.type = opts?.type || ''; } };

  // 1) Cannot enable before entering active room
  assert.equal(env.ctx.togglePhysloopListener(), false);
  assert.equal(env.document.getElementById('physloopSwitch').getAttribute('aria-checked'), 'false');

  // 2) startRoom enters active room -> switch remains OFF, zero /api/physloop/listen calls
  env.ctx.S.film = { title: 'Solaris', year: '1972', runtime_minutes: 167, genre: 'Sci-Fi', director: 'Tarkovsky', logline: '...' };
  await env.ctx.startRoom();
  await flushMicrotasks();
  assert.equal(env.document.getElementById('physloopSwitch').getAttribute('aria-checked'), 'false');
  assert.equal(phys.listens().length, 0, 'startRoom must not claim ownership while switch is off');

  // 3) resumeSession enters active room -> switch remains OFF, zero /api/physloop/listen calls
  await env.ctx.resumeSession();
  await flushMicrotasks();
  assert.equal(env.document.getElementById('physloopSwitch').getAttribute('aria-checked'), 'false');
  assert.equal(phys.listens().length, 0, 'resumeSession must not claim ownership while switch is off');

  // 4) Background -> foreground and pagehide -> pageshow while OFF -> zero /api/physloop/listen calls
  env.document.hidden = true;
  env.document.visibilityState = 'hidden';
  env.document.dispatchEvent('visibilitychange');
  env.window.dispatchEvent('pagehide');
  env.document.hidden = false;
  env.document.visibilityState = 'visible';
  env.document.dispatchEvent('visibilitychange');
  env.window.dispatchEvent('pageshow');
  await phys.clock.advance(15_000);
  assert.equal(phys.listens().length, 0, 'visibilitychange/pageshow must not claim ownership while off');
  assert.equal(phys.audioAdapter.acquireCalls, 0);

  // 5) Explicit film mic still requests {audio:true} and does not activate numeric listener on stop
  await env.ctx.startMic();
  assert.deepEqual(JSON.parse(JSON.stringify(gumCalls)), [{ audio: true }], 'explicit film mic constraints remain untouched');
  env.ctx.stopMic();
  await flushMicrotasks();
  assert.equal(phys.listens().length, 0, 'explicit film mic stop must not start disabled numeric listener');
  assert.equal(phys.audioAdapter.acquireCalls, 0);

  // 6) Cannot enable while backgrounded or as Velaris
  env.document.hidden = true;
  env.document.visibilityState = 'hidden';
  assert.equal(env.ctx.togglePhysloopListener(), false, 'must not enable while backgrounded');
  env.document.hidden = false;
  env.document.visibilityState = 'visible';

  env.ctx.setWho('velaris');
  assert.equal(env.ctx.togglePhysloopListener(), false, 'must not enable for velaris');
  assert.equal(phys.listens().length, 0);

  await phys.listener.destroy();
});

test('Numeric listener switch enables deliberately, stops/releases immediately on off, and cannot restart on background/reopen/leave', async () => {
  const env = createReelEnv({
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/plan')) return makeJsonResponse({ status: 'planned', actions: [] });
      if (req.url.includes('/api/game/reelroom/chat')) return makeJsonResponse({ reply: 'Ready.' });
      if (req.url.includes('/api/game/reelroom/clock')) return makeJsonResponse({ night: true, state: 'unknown', position_s: null });
      if (req.url.includes('/api/game/reelroom/summary')) return makeJsonResponse({ summary: 'Saved.' });
    },
  });
  const phys = attachPhysloopToReelEnv(env);
  await flushMicrotasks();

  env.ctx.S.film = { title: 'Alien', year: '1979', runtime_minutes: 117, genre: 'Sci-Fi', director: 'Scott', logline: '...' };
  await env.ctx.startRoom();
  await flushMicrotasks();

  const sw = env.document.getElementById('physloopSwitch');
  assert.equal(sw.classList.contains('hidden'), false);
  assert.equal(sw.getAttribute('aria-checked'), 'false');
  assert.equal(phys.listens().length, 0);

  // 1) Deliberate user toggle ON -> polls listen and acquires numeric mic
  assert.equal(env.ctx.togglePhysloopListener(), true);
  await flushMicrotasks();
  assert.equal(sw.getAttribute('aria-checked'), 'true');
  assert.equal(sw.textContent, 'listen: on');
  assert.equal(phys.listens().length, 1);
  assert.equal(phys.audioAdapter.activeSessions, 1);

  // Buffer 2 partial samples then deliberately toggle OFF -> immediate stop, drop partial, release
  phys.audioAdapter.currentSession.emitSample({ rms_db: -42, breath_bpm: null, breath_conf: 0 });
  phys.audioAdapter.currentSession.emitSample({ rms_db: -41, breath_bpm: null, breath_conf: 0 });
  assert.equal(phys.listener.getState().bufferedSamples, 2);

  assert.equal(env.ctx.togglePhysloopListener(), false);
  await flushMicrotasks();
  assert.equal(sw.getAttribute('aria-checked'), 'false');
  assert.equal(sw.textContent, 'listen: off');
  assert.equal(phys.audioAdapter.activeSessions, 0);
  assert.equal(phys.listener.getState().bufferedSamples, 0);
  assert.equal(phys.releases().length, 1);

  // 2) Re-enable, then background (visibilitychange hidden) -> immediately stops/releases and flips OFF; returning visible does NOT restart
  assert.equal(env.ctx.togglePhysloopListener(), true);
  await flushMicrotasks();
  assert.equal(phys.audioAdapter.activeSessions, 1);

  env.document.hidden = true;
  env.document.visibilityState = 'hidden';
  env.document.dispatchEvent('visibilitychange');
  await flushMicrotasks();
  assert.equal(sw.getAttribute('aria-checked'), 'false');
  assert.equal(phys.audioAdapter.activeSessions, 0);
  assert.equal(phys.releases().length, 2);
  assert.equal(phys.releases().at(-1).keepalive, true);

  const listensAfterBg = phys.listens().length;
  env.document.hidden = false;
  env.document.visibilityState = 'visible';
  env.document.dispatchEvent('visibilitychange');
  await phys.clock.advance(10_000);
  assert.equal(sw.getAttribute('aria-checked'), 'false');
  assert.equal(phys.listens().length, listensAfterBg, 'returning from background must not unexpectedly restart');
  assert.equal(phys.audioAdapter.activeSessions, 0);

  // 3) Re-enable, then pagehide -> stops/releases and flips OFF; pageshow reopen does NOT restart
  assert.equal(env.ctx.togglePhysloopListener(), true);
  await flushMicrotasks();
  assert.equal(phys.audioAdapter.activeSessions, 1);

  env.window.dispatchEvent('pagehide');
  await flushMicrotasks();
  assert.equal(sw.getAttribute('aria-checked'), 'false');
  assert.equal(phys.audioAdapter.activeSessions, 0);
  assert.equal(phys.releases().length, 3);
  assert.equal(phys.releases().at(-1).keepalive, true);

  const listensAfterHide = phys.listens().length;
  env.window.dispatchEvent('pageshow');
  await phys.clock.advance(10_000);
  assert.equal(sw.getAttribute('aria-checked'), 'false');
  assert.equal(phys.listens().length, listensAfterHide, 'bfcache pageshow reopen must not unexpectedly restart');
  assert.equal(phys.audioAdapter.activeSessions, 0);

  // 4) Re-enable, then leaving room (endSession) -> immediately stops/releases and flips OFF
  assert.equal(env.ctx.togglePhysloopListener(), true);
  await flushMicrotasks();
  assert.equal(phys.audioAdapter.activeSessions, 1);

  env.setConfirm(true);
  await env.ctx.endSession();
  await flushMicrotasks();
  assert.equal(sw.getAttribute('aria-checked'), 'false');
  assert.equal(phys.audioAdapter.activeSessions, 0);
  assert.equal(phys.releases().length, 4);

  await phys.listener.destroy();
});

// ── DIGITAL FILM AUDIO CAST TESTS ────────────────────────────────────────────

function createCastMockTrack(kind) {
  const listeners = new Map();
  return {
    kind,
    readyState: 'live',
    stopped: false,
    stop() {
      this.stopped = true;
      this.readyState = 'ended';
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    triggerEnded() {
      this.readyState = 'ended';
      for (const fn of [...(listeners.get('ended') || [])]) fn();
    },
  };
}

function createCastDisplayStream({ withAudio = true } = {}) {
  const videoTrack = createCastMockTrack('video');
  const audioTrack = withAudio ? createCastMockTrack('audio') : null;
  const listeners = new Map();
  return {
    videoTrack,
    audioTrack,
    getVideoTracks: () => [videoTrack],
    getAudioTracks: () => (audioTrack ? [audioTrack] : []),
    getTracks: () => (audioTrack ? [videoTrack, audioTrack] : [videoTrack]),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    triggerInactive() {
      for (const fn of [...(listeners.get('inactive') || [])]) fn();
    },
  };
}

function attachCastEnv(env, { sampleRate = 48000, failAddModule = null } = {}) {
  const displayMediaCalls = [];
  const gumCalls = [];
  const contexts = [];
  const worklets = [];
  const gains = [];
  const sourceStreams = [];

  // Extend document.createElement for video & canvas elements used in toggleCast
  const origCreate = env.document.createElement.bind(env.document);
  env.document.createElement = (tag) => {
    const el = origCreate(tag);
    if (String(tag).toLowerCase() === 'video') {
      el.videoWidth = 640;
      el.videoHeight = 360;
      el.play = async () => {};
    } else if (String(tag).toLowerCase() === 'canvas') {
      el.getContext = () => ({ drawImage() {} });
      el.toBlob = (cb) => cb({ type: 'image/jpeg', _data: 'frame' });
    }
    return el;
  };

  class MockMediaStream {
    constructor(tracks = []) { this._tracks = [...tracks]; }
    getTracks() { return [...this._tracks]; }
    getAudioTracks() { return this._tracks.filter(t => t.kind === 'audio'); }
    getVideoTracks() { return this._tracks.filter(t => t.kind === 'video'); }
  }

  class MockAudioContext {
    constructor() {
      this.sampleRate = sampleRate;
      this.state = 'suspended';
      this.destination = { kind: 'destination' };
      this.audioWorklet = {
        addModule: async () => {
          if (failAddModule) throw failAddModule;
        },
      };
      contexts.push(this);
    }
    async resume() { this.state = 'running'; }
    createMediaStreamSource(stream) {
      sourceStreams.push(stream);
      return { kind: 'source', connect() {}, disconnect() {} };
    }
    createGain() {
      const g = { kind: 'gain', gain: { value: 1 }, connect() {}, disconnect() {} };
      gains.push(g);
      return g;
    }
    async close() { this.state = 'closed'; }
  }

  class MockAudioWorkletNode {
    constructor(ctx, name, opts) {
      this.ctx = ctx;
      this.name = name;
      this.opts = opts;
      this.postedMessages = [];
      this.port = {
        onmessage: null,
        postMessage: (msg) => this.postedMessages.push(msg),
      };
      worklets.push(this);
    }
    connect() {}
    disconnect() {}
    emitChunk(byteLength = CHUNK_BYTES) {
      const buf = new ArrayBuffer(byteLength);
      new Uint8Array(buf).fill(0x1f);
      this.port.onmessage?.({
        data: { type: 'chunk', pcm: buf, sampleRate: 16000, samples: byteLength / 2, bytes: byteLength },
      });
    }
  }

  let nextStreamFactory = () => createCastDisplayStream({ withAudio: true });
  env.ctx.navigator.mediaDevices = {
    async getDisplayMedia(constraints) {
      displayMediaCalls.push(JSON.parse(JSON.stringify(constraints)));
      return nextStreamFactory();
    },
    async getUserMedia(constraints) {
      gumCalls.push(constraints);
      throw new Error('getUserMedia must not be called by cast audio');
    },
  };

  env.window.reelCastAudio = createCastAudioSender({
    getCredentials: () => ({ baseUrl: env.ctx.base(), headers: env.ctx.auth() }),
    isPaused: () => Boolean(env.ctx.S.paused),
    fetch: env.ctx.fetch,
    now: () => env.ctx.Date.now(),
    AudioContext: MockAudioContext,
    AudioWorkletNode: MockAudioWorkletNode,
    MediaStream: MockMediaStream,
  });

  return {
    displayMediaCalls,
    gumCalls,
    contexts,
    worklets,
    gains,
    sourceStreams,
    setNextStream(streamOrFactory) {
      nextStreamFactory = typeof streamOrFactory === 'function' ? streamOrFactory : () => streamOrFactory;
    },
    framePosts: () => env.fetchCalls.filter(c => /\/api\/game\/reelroom\/cast$/.test(c.url) && c.method === 'POST'),
    audioPosts: () => env.fetchCalls.filter(c => c.url.includes('/api/game/reelroom/cast/audio') && c.method === 'POST'),
    stickers: () => env.document.getElementById('chatLog').children.filter(c => c.classList.contains('action-sticker')).map(c => c.innerHTML),
  };
}

test('Digital film cast: getDisplayMedia constraints, no suppressLocalAudioPlayback, exact Chrome no-audio guidance while retaining picture', async () => {
  assert.equal(REEL_HTML.includes('suppressLocalAudioPlayback'), false, 'must never set suppressLocalAudioPlayback');
  assert.ok(REEL_HTML.includes(NO_AUDIO_TRACK_GUIDANCE), 'exact no-audio guidance line present');

  const env = createReelEnv();
  await flushMicrotasks();
  env.ctx.showScreen('roomScreen');
  const cast = attachCastEnv(env);
  env.clearCalls();

  // Stream with video only (no audio track)
  const noAudioStream = createCastDisplayStream({ withAudio: false });
  cast.setNextStream(noAudioStream);

  await env.ctx.toggleCast();
  await flushMicrotasks();

  assert.deepEqual(cast.displayMediaCalls, [{
    video: { frameRate: 2 },
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  }]);
  assert.equal(cast.gumCalls.length, 0, 'never touches microphone getUserMedia');
  assert.equal(env.ctx.S.casting, true, 'picture cast remains active without audio track');
  assert.ok(cast.framePosts().length >= 1, 'picture frames still POST to /api/game/reelroom/cast');
  assert.equal(cast.audioPosts().length, 0, 'no audio POSTs when audio track absent');
  assert.equal(cast.contexts.length, 0, 'no AudioContext opened when audio track absent');
  assert.ok(
    cast.stickers().some(s => s.includes("No sound shared: tick 'Also share tab audio' to let him hear the film.")),
    'exact short guidance line shown when no audio track'
  );

  env.ctx.stopCast();
});

test('Digital film cast: route headers, epoch X-Seq across casts, pause skip, audio error retention, and full lifecycle stop/cleanup', async () => {
  let audioStatus = 200;
  const env = createReelEnv({
    startNowMs: 1_797_868_908_000,
    fetchHandler: async (req) => {
      if (req.url.includes('/api/game/reelroom/cast/audio')) {
        return makeJsonResponse({ ok: audioStatus < 400 }, { status: audioStatus });
      }
      if (req.url.includes('/api/game/reelroom/summary')) {
        return makeJsonResponse({ summary: 'Saved.' });
      }
    },
  });
  await flushMicrotasks();
  env.ctx.showScreen('roomScreen');
  env.ctx.S.film = { title: 'Alien', year: '1979' };
  env.ctx.S.sessionStart = env.ctx.Date.now() - 10_000;

  const cast = attachCastEnv(env);
  env.clearCalls();

  // 1) Start cast with audio track -> picture + 160000-byte raw PCM audio with X-Vintos-Secret, X-Rate:16000, epoch X-Seq
  const stream1 = createCastDisplayStream({ withAudio: true });
  cast.setNextStream(stream1);
  await env.ctx.toggleCast();
  await flushMicrotasks();

  assert.equal(env.ctx.S.casting, true);
  assert.equal(cast.sourceStreams.length, 1);
  assert.deepEqual(cast.sourceStreams[0].getTracks(), [stream1.audioTrack], 'worklet receives ONLY provided audio track');
  assert.equal(cast.gains[0].gain.value, 0, 'silent audio graph with zero audible output');

  cast.worklets[0].emitChunk(160000);
  await flushMicrotasks();
  assert.equal(cast.audioPosts().length, 1);
  const firstAudio = cast.audioPosts()[0];
  assert.equal(firstAudio.url, 'http://127.0.0.1:8500/api/game/reelroom/cast/audio');
  assert.equal(firstAudio.headers['X-Vintos-Secret'], 'test-secret');
  assert.equal(firstAudio.headers['Content-Type'], 'application/octet-stream');
  assert.equal(firstAudio.headers['X-Rate'], '16000');
  assert.equal(firstAudio.body.byteLength, 160000);
  const seq1 = Number(firstAudio.headers['X-Seq']);
  assert.equal(Number.isSafeInteger(seq1), true);
  assert.ok(seq1 >= 1_797_868_908_000);

  // 2) Pause skips both picture and audio; unpause resumes
  env.ctx.togglePause();
  const framesBeforePause = cast.framePosts().length;
  const audioBeforePause = cast.audioPosts().length;
  cast.worklets[0].emitChunk(160000);
  const castPushInterval = env.intervals.find(i => !i.cleared && i.ms === 650);
  await castPushInterval.fn();
  await flushMicrotasks();
  assert.equal(cast.framePosts().length, framesBeforePause, 'picture pauses');
  assert.equal(cast.audioPosts().length, audioBeforePause, 'audio skips when paused');

  env.ctx.togglePause();
  env.advanceMs(5000);
  cast.worklets[0].emitChunk(160000);
  await flushMicrotasks();
  assert.equal(cast.audioPosts().length, audioBeforePause + 1);

  // 3) Audio upload error retains picture cast
  audioStatus = 500;
  cast.worklets[0].emitChunk(160000);
  await flushMicrotasks();
  assert.equal(env.ctx.S.casting, true, 'picture cast retained after audio HTTP error');
  audioStatus = 200;

  // 4) Audio track ended stops audio & cleans up AudioContext, while picture remains active
  stream1.audioTrack.triggerEnded();
  await flushMicrotasks();
  assert.equal(cast.contexts[0].state, 'closed');
  assert.equal(env.ctx.S.casting, true, 'picture remains when only audio track ends');

  // 5) Video track ended stops picture cast and cleans up
  stream1.videoTrack.triggerEnded();
  await flushMicrotasks();
  assert.equal(env.ctx.S.casting, false);

  // 6) Cast toggle off stops both and X-Seq continues increasing across casts (no reset!)
  env.advanceMs(5000);
  const stream2 = createCastDisplayStream({ withAudio: true });
  cast.setNextStream(stream2);
  await env.ctx.toggleCast();
  await flushMicrotasks();
  const worklet2 = cast.worklets[1];
  const savedOnMsg2 = worklet2.port.onmessage;
  worklet2.emitChunk(160000);
  await flushMicrotasks();
  const seqAfterRestart = Number(cast.audioPosts().at(-1).headers['X-Seq']);
  assert.ok(seqAfterRestart > seq1, 'X-Seq must increase across casts without resetting');

  // Toggle cast OFF -> stops audio, closes context, prevents late uploads from previous generation
  await env.ctx.toggleCast();
  await flushMicrotasks();
  assert.equal(env.ctx.S.casting, false);
  assert.equal(cast.contexts[1].state, 'closed');
  const audioCountAtStop = cast.audioPosts().length;
  savedOnMsg2({ data: { type: 'chunk', pcm: new ArrayBuffer(160000), sampleRate: 16000, samples: 80000, bytes: 160000 } });
  await flushMicrotasks();
  assert.equal(cast.audioPosts().length, audioCountAtStop, 'no late upload from stopped cast generation');

  // 7) Stream inactive stops cast & cleans up
  const stream3 = createCastDisplayStream({ withAudio: true });
  cast.setNextStream(stream3);
  await env.ctx.toggleCast();
  await flushMicrotasks();
  stream3.triggerInactive();
  await flushMicrotasks();
  assert.equal(env.ctx.S.casting, false);
  assert.equal(cast.contexts[2].state, 'closed');

  // 8) Room exit (showScreen('setupScreen')) stops cast & cleans up
  const stream4 = createCastDisplayStream({ withAudio: true });
  cast.setNextStream(stream4);
  await env.ctx.toggleCast();
  await flushMicrotasks();
  env.ctx.showScreen('setupScreen');
  await flushMicrotasks();
  assert.equal(env.ctx.S.casting, false);
  assert.equal(cast.contexts[3].state, 'closed');

  // 9) pagehide stops cast & cleans up
  env.ctx.showScreen('roomScreen');
  const stream5 = createCastDisplayStream({ withAudio: true });
  cast.setNextStream(stream5);
  await env.ctx.toggleCast();
  await flushMicrotasks();
  env.window.dispatchEvent('pagehide');
  await flushMicrotasks();
  assert.equal(env.ctx.S.casting, false);
  assert.equal(cast.contexts[4].state, 'closed');

  // 10) Room end (endSession) stops cast & cleans up
  const stream6 = createCastDisplayStream({ withAudio: true });
  cast.setNextStream(stream6);
  await env.ctx.toggleCast();
  await flushMicrotasks();
  env.setConfirm(true);
  await env.ctx.endSession();
  await flushMicrotasks();
  assert.equal(env.ctx.S.casting, false);
  assert.equal(cast.contexts[5].state, 'closed');

  // 11) Audio setup failure (addModule rejects) retains picture cast cleanly
  const envErr = createReelEnv();
  await flushMicrotasks();
  envErr.ctx.showScreen('roomScreen');
  const castErr = attachCastEnv(envErr, { failAddModule: new Error('worklet load failed') });
  castErr.setNextStream(createCastDisplayStream({ withAudio: true }));
  await envErr.ctx.toggleCast();
  await flushMicrotasks();
  assert.equal(envErr.ctx.S.casting, true, 'picture cast retained when audio worklet setup fails');
  assert.ok(castErr.framePosts().length >= 1, 'picture frames still sent after audio setup failure');
  assert.equal(castErr.contexts[0].state, 'closed', 'failed AudioContext closed cleanly');
  envErr.ctx.stopCast();
});
