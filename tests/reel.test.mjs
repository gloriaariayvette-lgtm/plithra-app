import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  reg('button', 'pauseBtn', 'pause-btn');
  reg('button', 'endBtn', 'end-btn');
  reg('div', 'toneBadge', 'tone-badge');
  reg('div', 'filmTransport', 'film-transport hidden');
  reg('span', 'filmClockState', 'ft-state');
  reg('input', 'filmPosInput', 'ft-pos');
  reg('button', 'filmPlayBtn', 'ft-btn');
  reg('button', 'filmPauseBtn', 'ft-btn');
  reg('button', 'filmSeekBtn', 'ft-btn');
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

  const document = {
    activeElement: null,
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return new MockElement(tag); },
    querySelector(sel) { return root.querySelector(sel); },
    querySelectorAll(sel) { return root.querySelectorAll(sel); }
  };

  const intervals = [];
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
    RegExp,
    Error,
    Promise,
    Uint8Array,
    TextDecoder,
    TextEncoder,
    encodeURIComponent,
    decodeURIComponent,
    AbortSignal: { timeout: () => undefined },
    URL: {
      createObjectURL: () => 'blob:mock-frame',
      revokeObjectURL: () => {}
    },
    Audio: MockAudio,
    FileReader: MockFileReader,
    localStorage,
    document,
    window: { location: { href: '' } },
    navigator: {},
    confirm: () => confirmVal,
    setInterval: setIntervalMock,
    clearInterval: clearIntervalMock,
    setTimeout: (fn) => nextTimerId++,
    clearTimeout: () => {},
    fetch: async (url, init = {}) => {
      const rec = {
        url: String(url),
        method: (init.method || 'GET').toUpperCase(),
        headers: { ...(init.headers || {}) },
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
  vm.runInContext('this.S = S;', sandbox);

  return {
    ctx: sandbox,
    document,
    localStorage,
    fetchCalls,
    audioPlays,
    intervals,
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
