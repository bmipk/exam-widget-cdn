(function () {
"use strict";
const modules = Object.create(null);
modules["core"] = (() => {
// The path aliases are reserved by ADR-030. Body and journal IDs stay untouched.
function questionPath(id) {
  return id === '.' || id === '..' ? `~${id}` : encodeURIComponent(id)
}

class ApiError extends Error {
  constructor(status, code, retryAfter) {
    super(`Ошибка запроса (${status || 'сеть'})`)
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
  }
}

// A gateway may reject one operation without invalidating the session.
// Transport owns retries for network errors, 429 and 503.
function rejectedCommand(error) {
  return error && ((error.status >= 500 && error.status < 600 && error.status !== 503) ||
    (error.status >= 200 && error.status < 300 && error.code === 'invalid_response'))
}

function retryDelay(index, retryAfter, random = Math.random, now = Date.now) {
  const jitter = random() * Math.min(10000, 500 * 2 ** Math.min(index, 5))
  if (retryAfter == null || String(retryAfter).trim() === '') return jitter
  const seconds = Number(retryAfter)
  const minimum = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - now()
  return Math.max(jitter, Number.isFinite(minimum) ? minimum : 0)
}

class ServerClock {
  constructor(now = Date.now) {
    this.localNow = now
    this.offset = 0
  }

  observe(serverTime) {
    const time = Date.parse(serverTime)
    if (Number.isFinite(time)) this.offset = time - this.localNow()
  }

  now() { return this.localNow() + this.offset }
  remaining(deadline) { return Math.max(0, Date.parse(deadline) - this.now()) }
}

// Answer and journal records use only the JSON types of the participant API.
const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
const sequence = record => record ? record.client_seq : 0
const isLocked = record => Boolean(record && record.locked)
const hasAnswer = answer => Boolean(answer && (!answer.option_ids || answer.option_ids.length))

class AnswerJournal {
  constructor(storage, attemptId, {revision = 0, onStorageError = () => {}} = {}) {
    this.storage = storage
    this.onStorageError = onStorageError
    this.prefix = `exam-widget:v1:${encodeURIComponent(attemptId)}:`
    this.ownerKey = this.prefix + 'owner'
    this.records = new Map()
    this.progress = new Map()
    this.epoch = 0
    this.published = false
    this.closed = false
    this.writable = Boolean(storage)
    if (storage) this.load()
    else onStorageError()
    if (revision > 0) this.revision = revision
  }

  access(action) {
    if (!this.storage) return undefined
    try { return action(this.storage) }
    catch (error) {
      if (this.writable) this.onStorageError()
      this.writable = false
      return undefined
    }
  }

  keys(storage) {
    const matches = []
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key && key.startsWith(this.prefix)) matches.push(key)
    }
    return matches
  }

  load() {
    this.access(storage => {
      for (const key of this.keys(storage)) {
        if (key === this.ownerKey) continue
        let record
        try { record = JSON.parse(storage.getItem(key)) } catch (error) { continue }
        if (!record || typeof record.id !== 'string' || !Number.isSafeInteger(record.client_seq) ||
            !Number.isSafeInteger(record.epoch) || record.client_seq <= 0 || !record.answer) continue
        const previous = this.records.get(record.id)
        if (!previous || record.epoch > previous.epoch || (record.epoch === previous.epoch &&
            (record.client_seq > previous.client_seq || (record.client_seq === previous.client_seq && record.acknowledged)))) {
          this.records.set(record.id, record)
        }
      }
    })
  }

  get revision() { return this.epoch }
  set revision(value) {
    if (!Number.isSafeInteger(value) || value <= 0 || value < this.epoch || this.closed) return
    this.load()
    this.epoch = value
    this.published = false
    this.access(storage => {
      const owner = Number(storage.getItem(this.ownerKey))
      if (value >= owner) {
        storage.setItem(this.ownerKey, String(value))
        this.published = true
      }
    })
  }

  currentWriter() {
    if (this.closed) return false
    if (!this.epoch || !this.storage) return true
    const owner = this.access(storage => storage.getItem(this.ownerKey))
    if (owner === undefined) return true
    return this.published ? Number(owner) === this.epoch : Number(owner) <= this.epoch
  }

  persist(record) {
    if (!this.currentWriter()) return
    // Each session writes its own keys. A late response can never overwrite a
    // value stored concurrently by a newer session, even during takeover.
    record.epoch = this.epoch
    this.records.set(record.id, record)
    if (!this.epoch || this.published) this.access(storage => storage.setItem(`${this.prefix}${this.epoch}:${record.id}`, JSON.stringify(record)))
  }

  edit(id, answer) {
    if (!this.currentWriter()) throw Object.assign(new Error('Попытка открыта в другом окне'), {status: 409, code: 'session_conflict'})
    const current = this.records.get(id)
    const saved = this.progress.get(id)
    if (isLocked(current) || isLocked(saved)) throw Object.assign(new Error('Ответ уже подтверждён'), {status: 409, code: 'answer_locked'})
    const seq = Math.max(sequence(current), sequence(saved)) + 1
    if (!Number.isSafeInteger(seq)) throw new RangeError('Достигнут предел номера изменения ответа')
    this.persist({id, answer: copy(answer), client_seq: seq, acknowledged: false, locked: false})
    return this.get(id)
  }

  get(id) {
    const record = this.records.get(id)
    if (!record) return undefined
    const result = copy(record)
    delete result.epoch
    return result
  }

  isAnswered(id, includeDraft = true) {
    const saved = this.progress.get(id)
    if (saved && saved.answered) return true
    const draft = this.records.get(id)
    return Boolean(includeDraft && draft && !draft.acknowledged && hasAnswer(draft.answer))
  }

  progressSnapshot() { return new Map(this.progress) }

  reconcile(progressAnswers = [], {before, partial = false} = {}) {
    const rows = new Map(progressAnswers.map(row => [row.question_id, row]))
    const ids = partial ? rows.keys() : new Set([...this.progress.keys(), ...this.records.keys(), ...rows.keys()])
    for (const id of ids) {
      const previous = this.progress.get(id)
      // Rows are immutable. A different reference marks a receipt observed
      // after this GET began, including one for a previously missing question.
      if (before && before.get(id) !== previous) continue
      const row = rows.get(id)
      const locked = isLocked(row)
      if (row) this.progress.set(id, {client_seq: row.client_seq, locked, answered: locked || row.answered === true})
      else this.progress.delete(id)
      const record = this.records.get(id)
      if (record) {
        const acknowledged = record.client_seq === sequence(row)
        if (record.locked !== locked || record.acknowledged !== acknowledged) {
          this.persist(Object.assign({}, record, {locked, acknowledged}))
        }
      }
    }
    return new Set([...this.progress].filter(([, row]) => row.locked).map(([id]) => id))
  }

  hydrate(question) {
    const id = question.id
    const seq = question.client_seq
    if (!question.answer || !Number.isSafeInteger(seq) || seq < 1) return this.get(id)
    const record = this.records.get(id)
    const saved = this.progress.get(id)
    if (sequence(saved) > seq || (sequence(record) > seq && !isLocked(saved))) return this.get(id)
    this.progress.set(id, {client_seq: seq, locked: isLocked(saved), answered: hasAnswer(question.answer)})
    if (sequence(record) === seq && record.acknowledged && record.locked === isLocked(saved) &&
        JSON.stringify(record.answer) === JSON.stringify(question.answer)) return this.get(id)
    this.persist({id, answer: copy(question.answer), client_seq: seq, acknowledged: true, locked: isLocked(saved)})
    return this.get(id)
  }

  acknowledge(id, sentSeq, response = {client_seq: sentSeq, accepted: true}) {
    if (!this.currentWriter()) return
    const seq = response.client_seq == null ? sentSeq : response.client_seq
    const prior = this.progress.get(id)
    if (!prior || seq >= prior.client_seq) this.progress.set(id, {client_seq: seq, locked: isLocked(prior), answered: response.answered !== false})
    const record = this.records.get(id)
    if (record && record.client_seq === sentSeq && seq === sentSeq && !record.acknowledged) {
      this.persist(Object.assign({}, record, {acknowledged: true}))
    }
  }

  pending() {
    const result = []
    for (const record of this.records.values()) {
      const saved = this.progress.get(record.id)
      if (record.locked || isLocked(saved) || record.acknowledged || record.client_seq <= sequence(saved)) continue
      if (!hasAnswer(record.answer)) continue
      result.push({id: record.id, answer: copy(record.answer), client_seq: record.client_seq})
    }
    return result
  }

  clear() {
    this.closed = true
    this.records.clear()
    this.progress.clear()
    this.access(storage => { for (const key of this.keys(storage)) storage.removeItem(key) })
  }
}

return { questionPath, ApiError, rejectedCommand, retryDelay, ServerClock, AnswerJournal };
})();

modules["platform"] = (() => {
// Keep compatibility local to the widget. The embedding page owns its globals.
const runtime = typeof window === 'undefined' ? globalThis : window;

function randomUUID() {
  const crypto = runtime.crypto;
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, n => ('0' + n.toString(16)).slice(-2)).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function abortError() {
  return new DOMException('Запрос отменён', 'AbortError');
}

function checkAbort(signal) {
  if (signal && signal.aborted) throw signal.reason || abortError();
}

function createLifetime() {
  if (typeof runtime.AbortController === 'function') return new runtime.AbortController();
  const signal = document.createDocumentFragment();
  signal.aborted = false;
  return {
    signal,
    abort() {
      if (signal.aborted) return;
      signal.aborted = true;
      signal.dispatchEvent(new Event('abort'));
    }
  };
}

function listen(target, type, listener, signal) {
  if (!target || typeof target.addEventListener !== 'function' || (signal && signal.aborted)) return;
  target.addEventListener(type, listener);
  if (signal) {
    const remove = () => {
      target.removeEventListener(type, listener);
      signal.removeEventListener('abort', remove);
    };
    signal.addEventListener('abort', remove);
  }
}

function replaceChildren(parent, ...nodes) {
  if (parent.replaceChildren) parent.replaceChildren(...nodes);
  else {
    parent.textContent = '';
    parent.append(...nodes);
  }
}

return { runtime, randomUUID, abortError, checkAbort, createLifetime, listen, replaceChildren };
})();

modules["http"] = (() => {
const { ApiError, questionPath, retryDelay } = modules["core"];
const { abortError, checkAbort, createLifetime, runtime } = modules["platform"];



function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      reject(signal.reason || abortError())
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    if (signal && signal.aborted) abort()
    else if (signal) signal.addEventListener('abort', abort)
  })
}

async function readResponse(fetchImpl, url, init) {
  const response = await fetchImpl(url, init)
  let data
  if (response.status !== 204) {
    // Parse in the widget's realm so long-lived question data cannot retain
    // a detached legacy request document through its object prototypes.
    try { data = JSON.parse(await response.text()) }
    catch (error) { if (error.name !== 'SyntaxError') throw error }
  }
  return {ok: response.ok, status: response.status, retryAfter: response.headers.get('Retry-After'), data}
}

function send(fetchImpl, url, init) {
  const signal = init.signal
  checkAbort(signal)
  if (fetchImpl || !signal || typeof runtime.AbortController === 'function') {
    return readResponse(fetchImpl || runtime.fetch.bind(runtime), url, init)
  }
  // Firefox 52 implements Fetch's credential and redirect policies but lacks
  // AbortController. Discarding the request's browsing context cancels its I/O.
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe')
    frame.hidden = true
    frame.title = 'Запрос к серверу'
    frame.style.display = 'none'
    const release = () => {
      signal.removeEventListener('abort', abort)
      frame.remove()
    }
    const abort = () => { release(); reject(abortError()) }
    document.body.appendChild(frame)
    signal.addEventListener('abort', abort)
    try {
      const client = frame.contentWindow
      readResponse(client.fetch.bind(client), url, init).then(
        value => { release(); resolve(value) },
        error => { release(); reject(error) })
    } catch (error) { release(); reject(error) }
  })
}

function operationName(method, path) {
  if (method === 'PUT' && path.startsWith('/answers/')) return 'save'
  if (method === 'POST' && path.endsWith('/submit')) return 'submit'
  return method + path
}

function createApi({baseUrl, token, signal, onTime, onRetry, fetchImpl,
  random = Math.random, sleep = delay, now = Date.now} = {}) {
  const origin = new URL(baseUrl || runtime.location.origin)
  if ((origin.protocol !== 'https:' && !(origin.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))) || origin.username || origin.password ||
      origin.search || origin.hash || !['/', '/v1/attempt', '/v1/attempt/'].includes(origin.pathname)) {
    throw new TypeError('Укажите HTTPS-адрес участницкого API')
  }
  const endpoint = origin.origin + '/v1/attempt'
  const lanes = new Map()
  let session
  let credentialsVersion = 0

  function request(method, path = '', body, options = {}) {
    if (path && (!path.startsWith('/') || path.includes('?') || path.includes('#'))) {
      throw new TypeError('Некорректный маршрут API')
    }
    const command = body === undefined ? undefined : JSON.stringify(body)
    // Keep a single retry lane and never accept arbitrary query strings.
    const include = options.includeCurrent === true && method === 'POST' && path === '/start' && body === undefined
    const url = endpoint + path + (include ? '?include=current' : '')
    const launch = path === '/launch'
    const headers = {Accept: 'application/json'}
    if (token && !launch) headers.Authorization = `Bearer ${token}`
    if (session && !launch) headers['X-Session-Id'] = session
    if (command !== undefined) headers['Content-Type'] = 'application/json'
    const lane = options.operation == null ? operationName(method, path) : options.operation
    const version = credentialsVersion
    const signals = [signal, options.signal].filter(Boolean)
    const group = signals.length > 1 ? createLifetime() : null
    const abort = () => group.abort()
    if (group) {
      for (const source of signals) {
        if (source.aborted) group.abort()
        else source.addEventListener('abort', abort)
      }
    }
    const operationSignal = group ? group.signal : signals[0]
    const valid = () => {
      checkAbort(operationSignal)
      if (version !== credentialsVersion) throw new DOMException('Сессия сменилась', 'AbortError')
    }
    const execute = async () => {
      for (let attempt = 0;; attempt++) {
        valid()
        if (options.beforeSend) options.beforeSend()
        let response
        try {
          response = await send(fetchImpl, url, {
            method, headers, body: command, signal: operationSignal, credentials: 'omit',
            cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer'
          })
        } catch (error) {
          valid()
          if (error && error.name === 'AbortError') throw error
          // An exchange may have committed. Only an explicit pre-admission
          // 429/503 is safe to repeat for a one-time launch code.
          if (launch || options.retry === false) throw new ApiError(0, launch ? 'launch_lost' : 'network')
          const ms = retryDelay(attempt, undefined, random, now)
          if (onRetry) onRetry({status: 0, operation: lane, delay: ms})
          await sleep(ms, operationSignal)
          continue
        }
        valid()
        const data = response.data
        if (!response.ok) {
          const status = response.status
          if (options.retry === false || (status !== 429 && status !== 503)) throw new ApiError(status, data && data.code || 'http_error', response.retryAfter)
          const ms = retryDelay(attempt, response.retryAfter, random, now)
          if (onRetry) onRetry({status, operation: lane, delay: ms})
          await sleep(ms, operationSignal)
          continue
        }
        if (response.status !== 204 && data == null) throw new ApiError(response.status, 'invalid_response')
        if (data && data.server_time && onTime) onTime(data.server_time)
        return data
      }
    }
    const previous = lanes.get(lane)
    const running = previous ? previous.then(execute, execute) : execute()
    lanes.set(lane, running)
    const release = () => {
      if (group) for (const source of signals) source.removeEventListener('abort', abort)
      if (lanes.get(lane) === running) lanes.delete(lane)
    }
    running.then(release, release)
    return running
  }

  return {
    request,
    preconnect(doc) {
      if (!doc || origin.protocol !== 'https:') return
      try {
        const link = doc.createElement('link')
        link.rel = 'preconnect'
        link.crossOrigin = 'anonymous'
        link.href = origin.origin
        doc.head.appendChild(link)
        return link
      } catch (_) {
        // A host can restrict DOM changes. Normal fetch still owns the start.
      }
    },
    setToken(value) { if (token !== value) credentialsVersion++; token = value },
    setSession(value) { if (session !== value) credentialsVersion++; session = value }
  }
}

return { delay, createApi, ApiError, retryDelay, questionSegment: questionPath };
})();

modules["video"] = (() => {
// FileReader lets eviction and teardown abort the in-flight browser read.
function readFile(file) {
  const blob = file.blob;
  if (typeof FileReader !== 'function') {
    return blob.arrayBuffer ? blob.arrayBuffer() : new Response(blob).arrayBuffer();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    file.reader = reader;
    reader.onload = () => resolve(reader.result);
    reader.onabort = reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

// Chromium can emit only an EBML header before the first frame. A Cluster
// rules out that case without imposing a byte threshold or host playback.
function hasCluster(buffer) {
  const bytes = new Uint8Array(buffer);
  for (let i = bytes.indexOf(0x1f); i !== -1; i = bytes.indexOf(0x1f, i + 1)) {
    if (bytes[i + 1] === 0x43 && bytes[i + 2] === 0xb6 && bytes[i + 3] === 0x75) return true;
  }
  return false;
}

// Reserve in stop order, before asynchronous dataavailable and Blob reads.
// The upload queue shares this buffer across replacement camera tracks.
function createVideoIntake(enqueue, makeRoom = () => 10, onDrop = () => {}) {
  const pending = [];
  let closed = false, reading = false, drained;
  function remove(valid = false) {
    const file = pending.shift();
    if (!valid) onDrop();
    if (file.reader && file.reader.readyState === FileReader.LOADING) file.reader.abort();
    file.blob = null;
    file.complete();
    if (!pending.length && drained) drained();
  }
  async function flush() {
    if (reading) return;
    reading = true;
    try {
      while (pending.length && pending[0].ready) {
        const file = pending[0];
        let valid = false;
        try {
          valid = file.blob && hasCluster(await readFile(file));
        } catch (error) {
          // An aborted or unreadable file leaves a gap.
        }
        if (pending[0] !== file) continue;
        const {blob, recording} = file;
        remove(valid);
        if (valid) enqueue(blob, recording);
      }
    } finally { reading = false; }
  }
  function reserve(complete) {
    if (closed) { complete(); return () => {}; }
    const file = {complete};
    pending.push(file);
    const capacity = makeRoom(pending.length);
    while (pending.length > capacity) remove();
    void flush();
    return (blob, recording) => {
      if (!pending.includes(file)) return;
      Object.assign(file, {blob, recording, ready: true});
      void flush();
    };
  }
  function stop() {
    closed = true;
    while (pending.length) remove();
  }
  // On a normal unmount finish reading already reserved files, including
  // the final dataavailable. Never wait indefinitely for a browser callback.
  function seal() {
    closed = true;
    if (!pending.length) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(stop, 5000);
      drained = () => { clearTimeout(timer); resolve(); };
    });
  }
  return { reserve, stop, seal, get pending() { return pending.length; } };
}

// Each recorder owns one autonomous WebM. A timeslice alone need not be playable.
function createVideoRecorder({ stream, startedAt, serverTime, enqueue,
  intake = createVideoIntake(enqueue), segmentMs = 30000, videoBitsPerSecond = 200000,
  Recorder = MediaRecorder, now = () => performance.now(), onError = () => {} }) {
  const input = new MediaStream(stream.getVideoTracks());
  const origin = now();
  const offset = Date.parse(serverTime) - Date.parse(startedAt);
  const options = { mimeType: 'video/webm', videoBitsPerSecond };
  let running = false, current, timer;
  let lastFile = Promise.resolve();
  function finishFile() {
    clearTimeout(timer);
    if (!current || current.end !== undefined) return;
    current.end = now();
    current.submit = intake.reserve(current.complete);
    if (current.recorder.state !== 'inactive') current.recorder.stop();
  }
  function begin() {
    const recorder = new Recorder(input, options);
    const parts = [];
    let complete;
    const done = new Promise(resolve => { complete = resolve; });
    const file = { recorder, done, complete, start: now() };
    current = file;
    recorder.ondataavailable = event => {
      if (event.data && event.data.size) parts.push(event.data);
    };
    recorder.onerror = () => {
      running = false;
      file.failed = true;
      clearTimeout(timer);
      onError();
    };
    recorder.onstop = () => {
      clearTimeout(timer);
      const end = file.end === undefined ? now() : file.end;
      const duration = Math.min(30000, Math.round(end - file.start));
      const start = Math.max(0, Math.round(offset + file.start - origin));
      current = undefined;
      const submit = file.submit || intake.reserve(complete);
      lastFile = done;
      // Start the next segment before reading the previous Blob.
      try {
        if (running && file.end !== undefined) begin();
        else if (running) { running = false; onError(); }
      } catch (error) {
        running = false;
        onError(error);
      }
      let blob;
      if (!file.failed && parts.length && duration > 0 && start <= 2592000000) {
        blob = parts.length === 1 ? parts[0] : new Blob(parts, { type: options.mimeType });
      }
      parts.length = 0;
      void submit(blob && blob.size <= 2097152 ? blob : null, { start_ms: start, duration_ms: duration });
    };
    try { recorder.start(); }
    catch (error) { running = false; current = undefined; complete(); throw error; }
    timer = setTimeout(finishFile, segmentMs);
  }
  return {
    start() {
      if (running || current) return;
      running = true;
      begin();
    },
    checkpoint() {
      // A hidden document may soon be suspended. Rotate only once there,
      // and avoid a storm of tiny files when rapidly switching tabs.
      if (running && current && now() - current.start >= 1000) finishFile();
    },
    stop() {
      running = false;
      if (!current) return lastFile;
      const done = current.done;
      finishFile();
      return done;
    },
  };
}

return { createVideoIntake, createVideoRecorder };
})();

modules["video-queue"] = (() => {
const { ApiError, rejectedCommand, retryDelay } = modules["core"];
const { createVideoIntake } = modules["video"];
const { randomUUID, runtime } = modules["platform"];

const maxBytes = 2097152;

function validTarget(target) {
  if (!target || typeof target.url !== 'string' || target.method !== 'PUT' || target.max_bytes !== maxBytes ||
      !target.headers || target.headers['Content-Type'] !== 'video/webm' ||
      !Number.isFinite(Date.parse(target.expires_at))) return false;
  try {
    const url = new URL(target.url);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
  } catch (error) { return false; }
}

function createVideoQueue({ issue, fetchImpl = runtime.fetch.bind(runtime),
  now = Date.now, uuid = randomUUID, random = Math.random, timeoutMs = 30000,
  spreadMs = 30000, onError = () => {}, onDelivery = () => {},
  store = null, expiresAt, onStorageError = () => {} }) {
  const files = [];
  let restoring = !!store, savingTail = false;
  const saves = new Set();
  let incomplete = false, delivered = 0;
  function report() {
    if (cutoff === Infinity) return;
    const pending = files.length + intake.pending + Number(restoring && !stopped);
    onDelivery(pending ? 'pending' : incomplete || !delivered ? 'incomplete' : 'sent');
  }
  function dropped() {
    incomplete = true;
    report();
  }
  function makeRoom(pending) {
    // Durable files have only metadata in RAM. Keep the legacy limit for
    // unfinished recordings, memory fallback and the current upload.
    const waiting = files.filter(file => file !== active && file.blob && !file.saving);
    const capacity = Math.max(0, 10 - Number(!!active) - saves.size);
    while (waiting.length && waiting.length + pending > capacity) discard(waiting.shift());
    return capacity;
  }
  const intake = createVideoIntake(enqueue, makeRoom, dropped);
  let batch, active, request, timer, cutoffTimer;
  let cutoff = Infinity, stopped = false, running = false;
  let wake, waitingForPhase;

  // A batch keeps slots and the original command, never a second copy of a Blob.
  function discard(file, success = false) {
    files.splice(files.indexOf(file), 1);
    file.blob = null;
    if (success) delivered++;
    else incomplete = true;
    report();
  }

  function stop(purge = false, keepTail = false) {
    if (stopped) return;
    stopped = true;
    // An interrupted restore may be the only outstanding work. No file
    // exists yet whose removal could publish a terminal delivery status.
    if (restoring && !files.length && !intake.pending) dropped();
    savingTail = !!store && keepTail && !purge && intake.pending > 0;
    const drained = savingTail ? intake.seal() : Promise.resolve();
    if (!savingTail) intake.stop();
    clearTimeout(cutoffTimer);
    clearTimeout(timer);
    if (request) request.abort();
    if (wake) wake();
    while (files.length) discard(files[0]);
    batch = null;
    if (store) {
      const closing = drained.then(() => {
        savingTail = false;
        return Promise.all(Array.from(saves));
      }).then(() => purge === true ? store.clear() : null);
      closing.catch(onStorageError).then(() => store.close());
    }
  }

  function finish(finishedAt) {
    if (stopped) {
      if (cutoff === Infinity) onDelivery('incomplete');
      return;
    }
    const timestamp = typeof finishedAt === 'number' ? finishedAt : Date.parse(finishedAt);
    cutoff = Math.min(cutoff, timestamp + 300000);
    if (store && Number.isFinite(cutoff)) void store.shortenExpiry(cutoff).catch(onStorageError);
    report();
    const remaining = cutoff - now();
    if (!(remaining > 0)) return stop(true);
    clearTimeout(cutoffTimer);
    cutoffTimer = setTimeout(() => stop(true), remaining);
    if (waitingForPhase) wake();
  }

  function enqueue(blob, recording) {
    if ((stopped && !savingTail) || now() >= cutoff || !(blob instanceof Blob) ||
        blob.size < 1 || blob.size > maxBytes || !recording) return dropped();
    const { start_ms, duration_ms } = recording;
    if (!Number.isInteger(start_ms) || start_ms < 0 || start_ms > 2592000000 ||
        !Number.isInteger(duration_ms) || duration_ms < 1 || duration_ms > 30000) return dropped();
    const file = { blob, size: blob.size, recording: { start_ms, duration_ms }, readyAt: now() + random() * spreadMs };
    if (store) {
      file.id = uuid();
      const expiry = Math.min(cutoff, expiresAt || Infinity, now() + 86400000);
      // One immutable command per saved file. A lost response can be retried
      // after a new session without persisting a signed URL or session header.
      const save = store.put({ id: file.id, blob, recording: file.recording, expiresAt: expiry })
        .then(() => { file.blob = null; }, () => { onStorageError(); })
        .then(() => {
          saves.delete(save);
          file.saving = null;
          if (file.blob && !stopped) makeRoom(intake.pending);
        });
      file.saving = save;
      saves.add(save);
    } else makeRoom(1);
    if (stopped) return;
    files.push(file);
    report();
    startDrain();
  }

  function startDrain() {
    if (!running && !restoring && !stopped && files.length) {
      running = true;
      // Collect all files enqueued synchronously before taking the first six.
      Promise.resolve().then(drain).catch(() => stop());
    }
  }

  async function bounded(send) {
    request = new runtime.AbortController();
    const controller = request;
    let abort;
    const aborted = new Promise((resolve, reject) => {
      abort = () => reject(new Error('aborted'));
      controller.signal.addEventListener('abort', abort);
    });
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await Promise.race([send(controller.signal), aborted]);
    } finally {
      controller.signal.removeEventListener('abort', abort);
      clearTimeout(timeout);
      request = null;
    }
  }

  function wait(ms, phase) {
    return new Promise(resolve => {
      function done() {
        clearTimeout(timer);
        wake = null;
        waitingForPhase = false;
        resolve();
      }
      wake = done;
      waitingForPhase = phase;
      timer = setTimeout(done, Math.min(ms, 2147483647));
    });
  }

  // Local reads are idempotent. Recover from a transient IndexedDB failure
  // before giving up on a saved WebM. Stop and the upload cutoff interrupt wait.
  async function readStored(read) {
    for (let attempt = 0;; attempt++) {
      try { return await read(); }
      catch (error) {
        if (stopped || attempt >= 2 || now() >= cutoff) throw error;
        await wait(250 * (attempt + 1));
        if (stopped || now() >= cutoff) throw error;
      }
    }
  }

  async function drain() {
    let failures = 0;
    while (!stopped && files.length && now() < cutoff) {
      const file = files[0];
      if (file.saving) {
        await file.saving;
        continue;
      }
      if (!batch || !batch.slots.includes(file)) {
        const slots = files.slice(0, store ? 1 : 6);
        batch = { slots, body: { request_id: file.id || uuid(), sizes: slots.map(slot => slot.size),
          recordings: slots.map(slot => slot.recording) } };
        failures = 0;
      }
      const position = batch.slots.indexOf(file);
      const target = batch.urls && batch.urls[position];
      const issuing = !target || Date.parse(target.expires_at) <= now();
      let retryAfter;
      try {
        if (issuing) {
          const result = await bounded(signal => issue(batch.body, signal));
          if (stopped) return;
          if (!result || !Array.isArray(result.urls) || result.urls.length !== batch.slots.length ||
              !result.urls.every(validTarget)) throw new ApiError(200, 'invalid_response');
          batch.urls = result.urls;
          if (Date.parse(batch.urls[position].expires_at) <= now()) {
            await wait(retryDelay(failures++, null, random, now));
          }
          continue;
        }
        if (file.readyAt > now() && cutoff === Infinity) {
          await wait(file.readyAt - now(), true);
          continue;
        }
        active = file;
        let blob = file.blob;
        if (!blob) {
          try { blob = await readStored(() => store.get(file.id)); }
          catch (error) { onStorageError(); }
          if (stopped) return;
          if (!(blob instanceof Blob) || blob.size !== file.size) {
            discard(file);
            continue;
          }
          if (now() >= cutoff || Date.parse(target.expires_at) <= now()) continue;
        }
        const response = await bounded(signal => fetchImpl(target.url, {
          method: 'PUT', headers: { 'Content-Type': 'video/webm' }, body: blob,
          credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal
        }));
        if (stopped) return;
        // The signature can expire while a PUT is travelling to storage.
        if (response.status === 403 && Date.parse(target.expires_at) <= now()) continue;
        if (response.status !== 429 && response.status !== 503) {
          if (store && !file.blob) {
            try {
              if (response.ok) await store.remove(file.id);
              else await store.markFailed(file.id);
            }
            catch (error) { onStorageError(); }
            if (stopped) return;
          }
          discard(file, response.ok);
          failures = 0;
          continue;
        }
        retryAfter = response.headers.get('Retry-After');
      } catch (error) {
        if (stopped) return;
        // A terminal reservation failure affects its original slots only.
        // Never assign those bytes a new UUID or reuse their positions.
        if (issuing && rejectedCommand(error)) {
          if (store && !file.blob) {
            await store.markFailed(file.id).catch(onStorageError);
            if (stopped) return;
          }
          for (const slot of batch.slots) {
            if (files.includes(slot)) discard(slot);
          }
          batch = null;
          onError(error);
          continue;
        }
        if (error.status && error.status !== 429 && error.status !== 503) {
          stop(error.code === 'test_cancelled');
          onError(error);
          return;
        }
        retryAfter = error.retryAfter;
      } finally {
        active = null;
      }
      const delay = retryDelay(failures++, retryAfter, random, now);
      const earliest = now() + delay;
      do { await wait(earliest - now()); } while (!stopped && now() < earliest);
    }
    batch = null;
    running = false;
  }

  async function restore() {
    try {
      const saved = await readStored(() => store.list());
      if (stopped) return;
      const known = new Set(files.map(file => file.id));
      const previous = saved.filter(file => !known.has(file.id) && file.expiresAt > now());
      const current = files.splice(0);
      for (const file of previous) {
        if (file.failed) incomplete = true;
        else files.push({ id: file.id, size: file.size, recording: file.recording, readyAt: now() });
      }
      for (const file of current) files.push(file);
    } catch (error) {
      if (stopped) return;
      incomplete = true;
      onStorageError();
    } finally {
      restoring = false;
      if (!stopped) { report(); startDrain(); }
    }
  }
  if (store) void restore();
  return { enqueue, intake, finish, stop };
}

return { createVideoQueue };
})();

modules["video-store"] = (() => {
const { runtime } = modules["platform"];

const attemptLimit = 512 * 1024 * 1024;
const segmentLimit = 2097152;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function openDatabase(factory) {
  return new Promise((resolve, reject) => {
    const request = factory.open('exam-widget-video', 1);
    let failed = false;
    const timeout = setTimeout(fail, 5000);
    function fail() {
      failed = true;
      clearTimeout(timeout);
      reject(new Error('Локальное хранилище видео недоступно'));
    }
    request.onblocked = request.onerror = fail;
    request.onupgradeneeded = () => {
      const db = request.result;
      const meta = db.createObjectStore('segments', { keyPath: ['scope', 'id'] });
      meta.createIndex('scope', 'scope');
      meta.createIndex('expiresAt', 'expiresAt');
      db.createObjectStore('files');
    };
    request.onsuccess = () => {
      clearTimeout(timeout);
      const db = request.result;
      if (failed) { db.close(); return; }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

// Metadata and bytes commit together. Listing and pruning must never
// materialize the entire offline recording in memory.
function transaction(db, write, work) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['segments', 'files'], write ? 'readwrite' : 'readonly',
      { durability: write ? 'strict' : 'default' });
    const timeout = setTimeout(() => {
      try { tx.abort(); } catch (error) { /* The browser is completing the transaction. */ }
    }, 10000);
    let result, failure;
    tx.oncomplete = () => { clearTimeout(timeout); resolve(result); };
    tx.onabort = () => { clearTimeout(timeout); reject(failure || tx.error || new Error('Запись видео отменена')); };
    function abort(error) {
      failure = error;
      tx.abort();
    }
    try {
      work(tx.objectStore('segments'), tx.objectStore('files'), value => { result = value; }, abort);
    } catch (error) { abort(error); }
  });
}

function prune(meta, files, at, done) {
  const expired = meta.index('expiresAt').openKeyCursor(runtime.IDBKeyRange.upperBound(at));
  expired.onsuccess = () => {
    const cursor = expired.result;
    if (!cursor) { done(); return; }
    files.delete(cursor.primaryKey);
    meta.delete(cursor.primaryKey);
    cursor.continue();
  };
}

function validRecording(recording) {
  return recording && Number.isInteger(recording.start_ms) && recording.start_ms >= 0 &&
    recording.start_ms <= 2592000000 && Number.isInteger(recording.duration_ms) &&
    recording.duration_ms > 0 && recording.duration_ms <= 30000;
}

function createVideoStore({ origin, attemptId, now = Date.now, onWarning = () => {} }) {
  let factory, scope;
  try {
    factory = runtime.indexedDB;
    if (!factory || !runtime.IDBKeyRange || !uuid.test(attemptId)) return null;
    scope = new URL(origin).origin + '/' + attemptId;
  } catch (error) { return null; }

  let connection, closed = false, pending = 0;
  function closeIfIdle() {
    if (closed && !pending && connection) connection.then(db => db.close(), () => {});
  }
  async function run(write, work) {
    if (closed) throw new Error('Хранилище видео закрыто');
    pending++;
    if (!connection) connection = openDatabase(factory);
    const opened = connection;
    let db;
    try {
      db = await opened;
      return await transaction(db, write, work);
    } catch (error) {
      // A failed open or a closed connection must not poison every later read.
      if (connection === opened && (!db || error.name === 'InvalidStateError')) {
        connection = null;
        if (db) db.close();
      }
      throw error;
    } finally {
      pending--;
      closeIfIdle();
    }
  }

  function list() {
    return run(true, (meta, files, done, abort) => {
      prune(meta, files, now(), () => {
        const query = meta.index('scope').getAll(scope);
        query.onsuccess = () => {
          const rows = [];
          for (const { id, recording, size, expiresAt, failed } of query.result) {
            if (!uuid.test(id) || !validRecording(recording) || !Number.isInteger(size) ||
                size < 1 || size > segmentLimit || !Number.isFinite(expiresAt)) {
              abort(new Error('Повреждены метки видео'));
              return;
            }
            const { start_ms, duration_ms } = recording;
            const row = { id, recording: { start_ms, duration_ms }, size, expiresAt };
            if (failed === true) row.failed = true;
            rows.push(row);
          }
          done(rows.sort((a, b) => a.recording.start_ms - b.recording.start_ms));
        };
      });
    });
  }

  // Estimates are advisory and may be unavailable or imprecise. Only the
  // transaction can decide whether a file actually fits the device quota.
  async function checkSpace() {
    try {
      const storage = runtime.navigator.storage;
      if (storage && storage.estimate) {
        const { quota, usage } = await storage.estimate();
        if (!closed && quota - usage < segmentLimit * 2) onWarning();
      }
    } catch (error) { /* Private browsing can deny estimates. */ }
  }

  async function put({ id, recording, blob, expiresAt }) {
    if (!uuid.test(id) || !validRecording(recording) || !(blob instanceof Blob) ||
        !blob.size || blob.size > segmentLimit || !Number.isFinite(expiresAt) || expiresAt <= now()) {
      throw new Error('Недопустимый видеофрагмент');
    }
    const { start_ms, duration_ms } = recording;
    void checkSpace();
    try {
      await run(true, (meta, files, done, abort) => {
        prune(meta, files, now(), () => {
          // The exclusive write transaction also serializes quota checks
          // between overlapping tabs of the same participant.
          const query = meta.index('scope').getAll(scope);
          query.onsuccess = () => {
            const used = query.result.reduce((sum, row) => sum + row.size, 0);
            if (used + blob.size > attemptLimit) {
              abort(new DOMException('Лимит локального видео исчерпан', 'QuotaExceededError'));
              return;
            }
            meta.add({ scope, id, recording: { start_ms, duration_ms }, expiresAt, size: blob.size });
            files.add(blob, [scope, id]);
          };
        });
      });
    } catch (error) {
      if (error && error.name === 'QuotaExceededError') onWarning();
      throw error;
    }
  }

  function get(id) {
    return run(false, (meta, files, done) => {
      const key = [scope, id];
      const query = meta.get(key);
      query.onsuccess = () => {
        const row = query.result;
        if (!row || !(row.expiresAt > now())) { done(null); return; }
        const read = files.get(key);
        read.onsuccess = () => {
          const blob = read.result;
          done(blob instanceof Blob && blob.size === row.size ? blob : null);
        };
      };
    });
  }
  // Keep unconfirmed bytes until expiry without replaying a terminal error.
  function markFailed(id) {
    return run(true, meta => {
      const query = meta.get([scope, id]);
      query.onsuccess = () => {
        if (query.result) meta.put(Object.assign(query.result, { failed: true }));
      };
    });
  }
  function remove(id) {
    return run(true, (meta, files) => {
      meta.delete([scope, id]);
      files.delete([scope, id]);
    });
  }
  function clear() {
    return run(true, (meta, files) => {
      const query = meta.index('scope').getAllKeys(scope);
      query.onsuccess = () => {
        for (const key of query.result) {
          meta.delete(key);
          files.delete(key);
        }
      };
    });
  }
  async function shortenExpiry(expiresAt) {
    if (!Number.isFinite(expiresAt)) throw new Error('Недопустимый срок хранения видео');
    if (expiresAt <= now()) return clear();
    return run(true, (meta, files) => {
      const query = meta.index('scope').openCursor(scope);
      query.onsuccess = () => {
        const cursor = query.result;
        if (!cursor) return;
        const row = cursor.value;
        if (row.expiresAt > expiresAt) {
          row.expiresAt = expiresAt;
          cursor.update(row);
        }
        cursor.continue();
      };
    });
  }
  function close() { closed = true; closeIfIdle(); }
  return { list, put, get, remove, markFailed, clear, shortenExpiry, close };
}

return { createVideoStore };
})();

modules["tab-capture"] = (() => {
const { randomUUID, runtime, checkAbort } = modules["platform"];

// Capture Handle belongs to the top-level page. Only one widget may own it.
let owner;

function tabSupported() {
  const devices = runtime.navigator && runtime.navigator.mediaDevices;
  return runtime.isSecureContext && runtime.top === runtime && !!devices &&
    typeof devices.getDisplayMedia === 'function' && typeof devices.setCaptureHandleConfig === 'function' &&
    typeof runtime.HTMLCanvasElement === 'function' && typeof runtime.HTMLCanvasElement.prototype.captureStream === 'function' &&
    typeof runtime.MediaStreamTrack === 'function' && typeof runtime.MediaStreamTrack.prototype.getCaptureHandle === 'function';
}

async function captureTab(signal, onLost) {
  checkAbort(signal);
  if (!tabSupported() || owner) throw new Error('tab unavailable');
  const devices = runtime.navigator.mediaDevices;
  const handle = randomUUID();
  let stream, track;
  const events = ['ended', 'mute', 'capturehandlechange'];
  function valid() {
    if (owner !== handle || !track || track.readyState !== 'live' || track.muted || !track.enabled) return false;
    try {
      const identity = track.getCaptureHandle();
      return track.getSettings().displaySurface === 'browser' && !!identity && identity.handle === handle;
    } catch (error) { return false; }
  }
  function stop() {
    signal.removeEventListener('abort', stop);
    if (track) for (const event of events) track.removeEventListener(event, check);
    if (stream) {
      stream.removeEventListener('inactive', check);
      for (const input of stream.getTracks()) input.stop();
      stream = null;
    }
    if (owner !== handle) return;
    owner = null;
    try { devices.setCaptureHandleConfig({}); } catch (error) { /* Document already detached. */ }
  }
  function check() {
    if (valid() && stream.active !== false) return;
    stop();
    onLost();
  }
  owner = handle;
  signal.addEventListener('abort', stop);
  try {
    devices.setCaptureHandleConfig({ handle, permittedOrigins: [runtime.location.origin], exposeOrigin: false });
    stream = await devices.getDisplayMedia({
      video: { frameRate: { ideal: 12, max: 15 } }, audio: false,
      preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude', monitorTypeSurfaces: 'exclude'
    });
    checkAbort(signal);
    track = stream.getVideoTracks()[0];
    if (stream.getTracks().length !== 1 || !valid()) throw new Error('wrong tab');
    for (const event of events) track.addEventListener(event, check);
    stream.addEventListener('inactive', check);
    return { stream, stop, valid };
  } catch (error) {
    stop();
    throw error;
  }
}

return { tabSupported, captureTab };
})();

modules["video-composite"] = (() => {
const fps = 12;
const width = 1280, height = 720, split = 1024;
const blankAfter = 2000, failAfter = 8000;
const inset = 8, cameraWidth = width - split - 2 * inset, cameraHeight = cameraWidth * 3 / 4;
const areas = {
  screen: { left: 0, top: 0, w: split, h: height, label: 'Показ вкладки остановлен' },
  camera: { left: split + inset, top: height - inset - cameraHeight, w: cameraWidth, h: cameraHeight, label: 'Камера отключена' }
};

// Keep all three elements detached. A captured exam tab must never contain
// a preview of its own output. Input tracks belong to the controller.
function createVideoComposite({ screen, camera, onError = () => {} }) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Canvas недоступен');
  const stream = canvas.captureStream(fps);
  const output = stream.getVideoTracks()[0];
  const sources = { screen: null, camera: null };
  let timer, stopped = false, failed = false;

  function detach(name) {
    const source = sources[name];
    if (!source) return;
    sources[name] = null;
    const video = source.video;
    video.onerror = null;
    if (source.callback != null) video.cancelVideoFrameCallback(source.callback);
    video.pause();
    video.srcObject = null;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', visibility);
    detach('screen');
    detach('camera');
    for (const track of stream.getTracks()) track.stop();
    canvas.width = 0;
  }

  function fail(source) {
    if (failed || stopped || (source && (source.failed || sources[source.name] !== source))) return;
    if (source) source.failed = true;
    else failed = true;
    // Late playback errors from a detached input must not interrupt its replacement.
    Promise.resolve().then(() => {
      if (stopped) return;
      if (source) {
        if (!failed && sources[source.name] === source) onError(source.name);
        return;
      }
      try { onError('composite'); } finally { stop(); }
    });
  }

  function replace(name, input) {
    const track = input && input.getVideoTracks()[0];
    if (sources[name] && sources[name].track === track) return;
    detach(name);
    if (!track) return;
    const video = document.createElement('video');
    const source = { name, track, video, last: performance.now(), count: 0 };
    sources[name] = source;
    video.muted = true;
    video.playsInline = true;
    video.onerror = () => fail(source);
    try {
      // Chromium sends captured tabs only when their pixels change. After
      // the first frame, track state and Capture Handle guard that source.
      source.tab = name === 'screen' && track.getSettings && track.getSettings().displaySurface === 'browser';
      video.srcObject = new MediaStream([track]);
      if (video.requestVideoFrameCallback) {
        const frame = () => {
          if (stopped || sources[name] !== source || source.failed) return;
          source.fresh = true;
          source.callback = video.requestVideoFrameCallback(frame);
        };
        source.callback = video.requestVideoFrameCallback(frame);
      }
      Promise.resolve(video.play()).catch(() => fail(source));
    } catch (error) { fail(source); }
  }

  function placeholder(name, loading) {
    const area = areas[name];
    context.fillStyle = '#202d3e';
    context.fillRect(area.left, area.top, area.w, area.h);
    context.fillStyle = '#d5e0ec';
    context.font = name === 'camera' ? '18px sans-serif' : '28px sans-serif';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(loading ? 'Подключение…' : area.label, area.left + area.w / 2, area.top + area.h / 2, area.w - 16);
  }

  function draw(name, now) {
    const source = sources[name];
    if (!source || source.failed) return placeholder(name);
    const { video, track } = source;
    // currentTime advances even for a stalled MediaStream. Count actual frames
    // as well as callbacks, which the browser can suspend in a background tab.
    if (video.getVideoPlaybackQuality) {
      const count = video.getVideoPlaybackQuality().totalVideoFrames;
      if (count > source.count) source.fresh = true;
      source.count = count;
    }
    const ready = track.readyState === 'live' && !track.muted && track.enabled !== false && !video.paused && !video.ended &&
      video.readyState >= 2 && video.videoWidth && video.videoHeight;
    if (!ready) source.available = false;
    else if (source.fresh) {
      source.last = now;
      source.available = true;
    }
    source.fresh = false;
    if (!source.available || (!source.tab && now - source.last > blankAfter)) {
      if (!document.hidden && now - Math.max(source.last, visibleSince) >= failAfter) fail(source);
      return placeholder(name, track.readyState === 'live' && !track.muted && !source.available &&
        now - source.last < blankAfter);
    }
    const area = areas[name];
    const scale = Math.min(area.w / video.videoWidth, area.h / video.videoHeight);
    const w = video.videoWidth * scale, h = video.videoHeight * scale;
    const x = area.left + (area.w - w) / 2;
    const y = name === 'camera' ? height - inset - h : (height - h) / 2;
    context.drawImage(video, x, y, w, h);
  }

  function paint() {
    if (stopped || failed) return;
    try {
      if (!output || output.readyState !== 'live') return fail();
      context.fillStyle = '#121923';
      context.fillRect(0, 0, width, height);
      const now = performance.now();
      draw('screen', now);
      draw('camera', now);
    } catch (error) { fail(); }
  }

  // Leave the canvas track and the recorder intact across input changes.
  function setSources(inputs) {
    if (stopped || failed) return;
    if ('screen' in inputs) replace('screen', inputs.screen);
    if ('camera' in inputs) replace('camera', inputs.camera);
    paint();
  }

  let visibleSince = performance.now();
  function visibility() {
    if (!document.hidden) visibleSince = performance.now();
    paint();
  }

  try {
    setSources({ screen, camera });
    document.addEventListener('visibilitychange', visibility);
    // requestAnimationFrame is suspended when the tab is hidden.
    timer = setInterval(paint, 1000 / fps);
    return { stream, stop, setSources };
  } catch (error) {
    stop();
    throw error;
  }
}

return { createVideoComposite };
})();

modules["presence"] = (() => {
const { randomUUID } = modules["platform"];
const { rejectedCommand } = modules["core"];

// A failed camera batch stays at the head of the queue with its original UUID,
// times and order. The HTTP transport owns network/429/503 retries.
class Presence {
  constructor({send, signal, now = Date.now, random = Math.random,
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id), uuid = randomUUID,
    onError = () => {}, onCameraChange = () => {}, canReportCamera = () => true}) {
    Object.assign(this, {send, signal, now, random, setTimer, clearTimer, uuid, onError, onCameraChange, canReportCamera})
    this.events = []
    this.lastSave = -Infinity
    this.cameraLost = false
    this.queuedCameraLost = false
    this.queuedScreenLost = false
    this.running = false
    this.stopped = Boolean(signal && signal.aborted)
    this.onAbort = () => this.stop()
    if (signal && !this.stopped) signal.addEventListener('abort', this.onAbort)
  }

  event(type) { return {type, client_time: new Date(this.now()).toISOString()} }
  saved() { this.lastSave = this.now() }

  start() {
    if (this.running || this.stopped) return
    this.running = true
    const beat = () => {
      if (this.stopped) return
      if (this.now() - this.lastSave >= 30000 && !this.flight && !this.batch) {
        this.events.push(this.event('heartbeat'))
        this.dispatch()
      }
      this.timer = this.setTimer(beat, 30000)
    }
    this.timer = this.setTimer(beat, this.random() * 30000)
  }

  dispatch() {
    if (this.flight) return
    this.flush().catch(error => { if (!this.stopped && (!error || error.name !== 'AbortError')) this.onError(error) })
  }

  camera(lost) {
    if (this.stopped) return
    if (this.cameraLost !== lost) {
      this.cameraLost = lost
      this.onCameraChange(lost)
    }
    // A loss can predate /start, and restarting the recorder can fail inside the callback.
    if (this.stopped || !this.canReportCamera() || this.queuedCameraLost === this.cameraLost) return
    this.queuedCameraLost = this.cameraLost
    this.events.push(this.event(this.cameraLost ? 'camera_lost' : 'camera_restored'))
    this.dispatch()
  }

  screen(lost) {
    if (this.stopped || !this.running || this.queuedScreenLost === lost) return
    this.queuedScreenLost = lost
    this.events.push(this.event(lost ? 'screen_lost' : 'screen_restored'))
    this.dispatch()
  }

  flush() {
    if (this.flight) return this.flight
    const drain = async () => {
      while (!this.stopped && (this.batch || this.events.length)) {
        if (!this.batch) {
          const events = this.events.splice(0, 50)
          this.batch = {events}
          if (events.some(event => event.type !== 'heartbeat')) this.batch.request_id = this.uuid()
        }
        await this.send(this.batch)
        this.batch = undefined
      }
    }
    const flight = drain()
    this.flight = flight
    const release = () => { if (this.flight === flight) this.flight = undefined }
    flight.then(release, error => {
      release()
      // A terminally rejected heartbeat has no transition or request_id to
      // preserve. Don't replay it or leave subsequent events behind it.
      if (!this.stopped && rejectedCommand(error) && this.batch && !this.batch.request_id) {
        this.batch = undefined
        if (this.events.length) this.dispatch()
      }
    })
    return flight
  }

  // Takes ownership of the stream so that replacing it or unmounting also
  // releases the camera device. No media is acquired automatically.
  watch(stream) {
    if (this.stopped || this.stream === stream) return
    this.releaseStream()
    this.stream = stream
    const check = () => this.camera(!stream.getVideoTracks().some(track => track.readyState !== 'ended' && !track.muted))
    const tracks = new Set()
    const types = ['mute', 'unmute', 'ended']
    const unsubscribe = track => {
      for (const type of types) track.removeEventListener(type, check)
      tracks.delete(track)
    }
    const subscribe = () => {
      const current = stream.getVideoTracks()
      for (const track of tracks) if (!current.includes(track)) unsubscribe(track)
      for (const track of current) {
        if (tracks.has(track)) continue
        tracks.add(track)
        for (const type of types) track.addEventListener(type, check)
      }
      check()
    }
    stream.addEventListener('addtrack', subscribe)
    stream.addEventListener('removetrack', subscribe)
    this.detachStream = () => {
      stream.removeEventListener('addtrack', subscribe)
      stream.removeEventListener('removetrack', subscribe)
      for (const track of tracks) unsubscribe(track)
    }
    subscribe()
  }

  releaseStream() {
    if (!this.stream) return
    this.detachStream()
    this.detachStream = undefined
    for (const track of this.stream.getTracks()) track.stop()
    this.stream = undefined
  }

  stop() {
    this.stopped = true
    this.clearTimer(this.timer)
    if (this.signal) this.signal.removeEventListener('abort', this.onAbort)
    this.releaseStream()
    this.events.length = 0
    this.batch = undefined
  }
}

return { Presence };
})();

modules["controller"] = (() => {
const { AnswerJournal, ServerClock, questionPath, rejectedCommand } = modules["core"];
const { ApiError, createApi } = modules["http"];
const { createVideoQueue } = modules["video-queue"];
const { createVideoStore } = modules["video-store"];
const { createVideoRecorder } = modules["video"];
const { captureTab, tabSupported } = modules["tab-capture"];
const { createVideoComposite } = modules["video-composite"];
const { Presence } = modules["presence"];
const { checkAbort, createLifetime, listen, randomUUID, runtime } = modules["platform"];

const allowedScore = ['grade', 'correct', 'incorrect', 'unanswered', 'total'];
const saveWarning = 'Сервер не подтвердил сохранение ответа. Обновите состояние, чтобы повторить отправку.';

// Only the winning start can provide this snapshot. Never hydrate the journal
// from a partial response, a saved answer or a different position.
function initialQuestion(start, count) {
  const x = start.current;
  if (!x || x.done !== false || x.position !== 1 || !Number.isInteger(count) || count < 1 || x.total !== count ||
      x.server_time !== start.server_time || x.deadline !== start.deadline || x.effective_deadline !== start.effective_deadline ||
      !(Date.parse(start.started_at) <= Date.parse(start.server_time) &&
        Date.parse(start.server_time) < Date.parse(start.effective_deadline))) return null;
  const q = x.question;
  const validID = id => typeof id === 'string' && /^[a-zA-Z0-9._:-]{1,64}$/.test(id);
  if (!q || !validID(q.id) || q.position !== 1 || typeof q.text !== 'string' ||
      q.answer !== undefined || q.client_seq !== undefined || q.correct_answer !== undefined) return null;
  const seen = new Set([q.id]);
  function choices(list) {
    return Array.isArray(list) && list.length >= 2 && list.length <= 20 && list.every(item => {
      if (!item || !validID(item.id) || seen.has(item.id) || item.correct !== undefined ||
          !(typeof item.text === 'string' || typeof item.image === 'string')) return false;
      seen.add(item.id);
      return true;
    });
  }
  const valid = q.type === 'MT'
    ? choices(q.left) && choices(q.right) && q.left.length === q.right.length
    : ['SC', 'MC', 'SO'].includes(q.type) && choices(q.options);
  return valid ? x : null;
}

function projectResult(policy, value) {
  if (!['grade', 'full'].includes(policy)) return { available: false };
  if (!value || value.available !== true) {
    if (policy === 'full' && value && value.available_at) return { available: false, available_at: value.available_at };
    return { available: false };
  }
  const result = { available: true };
  if (value.score) {
    result.score = {};
    for (const key of allowedScore) {
      if (Number.isFinite(value.score[key])) result.score[key] = value.score[key];
    }
  }
  if (policy === 'full' && Array.isArray(value.review)) {
    result.review = value.review.map(({ question_id, correct, user_answer, correct_answer }) => ({ question_id, correct, user_answer, correct_answer }));
  }
  return result;
}

class Controller {
  constructor({ document, token, apiBase, expectedAttemptId, render, storage, fetchImpl, videoEnabled = false, autoStart, now = Date.now, random = Math.random,
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id) }) {
    Object.assign(this, { document, token, apiBase, expectedAttemptId, render, storage, fetchImpl, autoStart, now, random, setTimer, clearTimer });
    this.videoEnabled = videoEnabled === true;
    this.clock = new ServerClock(now);
    this.model = { phase: 'loading', questions: [], index: 0, settings: {}, hasTimeLimit: false,
      notice: '', busy: false, offline: !!runtime.navigator && runtime.navigator.onLine === false };
    this.life = createLifetime();
    this.timers = new Map();
    this.saveTimes = new Map();
    this.failedSaves = new Map();
    this.feedback = new Map();
    this.reviewQuestions = new Map();
    this.locked = new Set();
    this.rotate();
    if (this.videoEnabled) listen(runtime.document, 'visibilitychange', () => {
      if (runtime.document.hidden && this.recorder) this.recorder.checkpoint();
    }, this.life.signal);
    if (this.videoEnabled) listen(runtime, 'beforeunload', event => {
      if (!(this.model.phase === 'in_progress' && this.model.settings.video_fixation) &&
          this.model.delivery !== 'pending') return;
      event.preventDefault();
      event.returnValue = true;
    }, this.life.signal);
    listen(runtime, 'offline', () => { this.model.offline = true; this.notify(); }, this.life.signal);
    listen(runtime, 'online', () => {
      this.model.offline = false;
      if (this.model.phase !== 'in_progress' || this.action) {
        this.notify();
        void this.startIfIdle();
        return;
      }
      void this.command(async () => {
        if (this.saving) await this.saving;
        await this.refresh();
        if (this.model.phase === 'in_progress') await this.flush();
      });
    }, this.life.signal);
  }

  rotate() {
    if (this.network) this.network.abort();
    if (this.presence) this.presence.stop();
    this.network = createLifetime();
    this.cameraId = null;
    this.cameraRetryDelay = 1500;
    if (this.videoEnabled && runtime.navigator) {
      listen(runtime.navigator.mediaDevices, 'devicechange', () => this.retryCamera(350), this.network.signal);
    }
    this.retrying = new Set();
    this.saving = null;
    this.action = null;
    this.model.busy = false;
    this.api = createApi({ token: this.token, baseUrl: this.apiBase, signal: this.network.signal, fetchImpl: this.fetchImpl,
      random: this.random, onTime: time => this.clock.observe(time),
      onRetry: ({operation, status}) => {
        // Never switch to another save to bypass a server-imposed backoff.
        if (operation === 'save' && (status === 429 || status === 503)) this.cancel('graceSave');
        this.retrying.add(operation);
        this.model.reconnecting = true;
        this.notify();
      } });
    if (this.session) this.api.setSession(this.session);
    this.model.reconnecting = false;
    this.presence = new Presence({ send: body => this.request('POST', '/events', body),
      canReportCamera: () => this.model.phase === 'in_progress',
      signal: this.network.signal, now: this.now, onCameraChange: lost => this.cameraChanged(lost),
      random: this.random, onError: error => this.handle(error), setTimer: this.setTimer, clearTimer: this.clearTimer });
  }

  async request(method, path, body, options = {}) {
    const signal = this.network.signal;
    checkAbort(signal);
    const operation = options.operation || (method === 'PUT' ? 'save' : path.endsWith('/submit') ? 'submit' : method + path);
    try {
      const beforeSend = () => {
        if (options.beforeSend) options.beforeSend();
        const timedCommand = method === 'PUT' || path === '/next' || path === '/finish' || path.endsWith('/submit');
        if (!timedCommand) return;
        if (this.model.phase === 'in_progress' && this.remaining() <= 0) this.expire();
        checkAbort(signal);
        if (this.model.phase === 'expired' && this.graceLeft() < 0) throw new DOMException('Время вышло', 'AbortError');
      };
      const data = await this.api.request(method, path, body, Object.assign({}, options, { operation, beforeSend }));
      checkAbort(signal);
      return data;
    } finally {
      if (!signal.aborted && this.retrying.delete(operation)) {
        this.model.reconnecting = this.retrying.size > 0;
        this.notify();
      }
    }
  }

  notify() {
    if (this.life.signal.aborted) return;
    // Navigation and edits clear transient notices. Keep manual recovery
    // visible while the journal still holds the rejected version.
    if (this.model.notice === saveWarning) this.model.notice = '';
    if (!this.model.notice && this.model.phase === 'in_progress' && this.failedSaves.size &&
        this.pendingAnswers().some(item => this.failedSaves.get(item.id) === item.client_seq)) {
      this.model.notice = saveWarning;
    }
    this.render(this.model);
  }
  timer(key, ms, work) {
    this.cancel(key);
    const id = this.setTimer(() => {
      this.timers.delete(key);
      if (!this.life.signal.aborted) this.run(work);
    }, Math.max(0, Math.min(2147483000, ms)));
    this.timers.set(key, id);
  }
  cancel(key) { this.clearTimer(this.timers.get(key)); this.timers.delete(key); }
  resetTimers() {
    this.cancelStart();
    for (const key of this.timers.keys()) this.cancel(key);
  }
  async run(work) {
    const channel = this.network;
    try { return await work(); }
    catch (e) { if (channel === this.network && !this.life.signal.aborted) await this.handle(e); }
  }
  async command(work) {
    if (this.action || this.life.signal.aborted) return;
    const owner = {};
    this.action = owner;
    this.model.busy = true;
    this.model.notice = '';
    this.notify();
    try { return await this.run(work); }
    finally {
      if (this.action === owner) {
        this.action = null;
        this.model.busy = false;
        this.notify();
        await this.startIfIdle();
      }
    }
  }

  open() {
    return this.command(() => {
      // An explicit refresh can reconcile and retry a rejected draft.
      this.failedSaves.clear();
      return this.refresh();
    });
  }
  take() { return this.command(() => this.claim()); }

  async refresh(requireConsent = false) {
    let before;
    const state = await this.request('GET', '', undefined, { beforeSend: () => { if (this.journal) before = this.journal.progressSnapshot(); } });
    if ((this.expectedAttemptId && this.expectedAttemptId !== state.attempt_id) || (this.id && this.id !== state.attempt_id)) {
      this.endSession('Адрес ссылки не соответствует попытке. Вернитесь на площадку за новой ссылкой.');
      return;
    }
    this.id = state.attempt_id;
    this.state = state;
    this.model.settings = state.settings;
    this.model.hasTimeLimit = state.settings.time_limit_seconds > 0 || Boolean(state.ends_at || state.deadline);
    if (!this.immediate) this.feedback.clear();
    if (state.phase === 'finished') return this.completed(state);
    if (state.session.active_elsewhere || requireConsent) {
      this.stopActivity('conflict');
      return;
    }
    if (!this.session) return this.claim();
    await this.applyState(state, before);
  }
  async applyState(state, before) {
    this.locked = this.journal.reconcile(state.progress && state.progress.answers || [], { before });
    for (const id of this.feedback.keys()) if (!this.locked.has(id)) this.feedback.delete(id);
    this.model.phase = state.phase;
    this.model.deadline = state.effective_deadline;
    this.model.startsAt = state.starts_at;
    if (state.phase === 'on_hold') return this.hold();
    if (state.phase === 'in_progress') await this.beginAttempt(state);
    this.scheduleStart();
    this.notify();
  }

  async claim() {
    const revision = this.state.session.revision;
    const payload = { request_id: randomUUID(), expected_revision: revision };
    if (this.tabMode) {
      if (!this.model.settings.video_fixation || !this.videoEnabled) return this.endSession('Запись вкладки и камеры недоступна. Обратитесь к организатору экзамена.');
      if (!this.cameraSupported) return this.endSession('Для записи вкладки и камеры откройте экзамен в отдельной вкладке современного Chrome или Edge.');
      payload.screen_fixation_supported = true;
    }
    const reply = await this.request('POST', '/session', payload);
    this.session = reply.session_id;
    this.api.setSession(this.session);
    if (this.journal) this.journal.revision = revision + 1;
    else this.journal = new AnswerJournal(this.storage, this.id, { revision: revision + 1,
      onStorageError: () => { this.model.storageProblem = true; this.notify(); } });
    this.model.storageProblem = !this.journal.writable;
    if (this.state.phase === 'waiting' || this.state.phase === 'ready') await this.applyState(this.state);
    else await this.refresh();
  }

  get tabMode() { return this.model.settings.screen_fixation === true; }
  get tabReady() { return !!this.tab && this.tab.valid(); }

  get cameraSupported() {
    const devices = runtime.navigator && runtime.navigator.mediaDevices;
    const recorder = runtime.MediaRecorder;
    return this.videoEnabled && typeof runtime.AbortController === 'function' &&
      typeof runtime.MediaStream === 'function' && typeof recorder === 'function' &&
      typeof recorder.isTypeSupported === 'function' && recorder.isTypeSupported('video/webm') &&
      !!devices && typeof devices.getUserMedia === 'function' && (!this.tabMode || tabSupported());
  }

  get cameraReady() {
    return !this.model.settings.video_fixation || (this.cameraLive && (!this.tabMode || this.tabReady));
  }

  get cameraLive() {
    const stream = this.presence.stream;
    return this.cameraSupported && !!stream && !this.presence.cameraLost &&
      stream.getVideoTracks().some(track => track.readyState === 'live' && !track.muted && track.enabled !== false);
  }

  get videoReady() {
    return !this.model.settings.video_fixation ||
      (this.cameraReady && (this.model.phase !== 'in_progress' || !!this.recorder));
  }

  get recoveringCamera() {
    return !!this.cameraId && !!this.session && this.model.phase === 'in_progress' &&
      this.model.settings.video_fixation && this.presence.cameraLost && !this.presence.stopped;
  }

  retryCamera(delay = this.cameraRetryDelay) {
    if (!this.recoveringCamera) return;
    this.timer('camera', delay, () => {
      if (!this.recoveringCamera || this.remaining() <= 0) return;
      if (this.action) return this.retryCamera();
      this.cameraRetryDelay = Math.min(5000, this.cameraRetryDelay * 2);
      return this.enableCamera(true);
    });
  }

  enableCamera(automatic = false) {
    if (!this.session || !this.model.settings.video_fixation || !this.cameraSupported || this.videoReady ||
        !['waiting', 'ready', 'in_progress'].includes(this.model.phase)) return;
    return this.command(async () => {
      const presence = this.presence;
      if (this.tabMode && !automatic && !this.tabReady) {
        this.releaseTab();
        try {
          const tab = await captureTab(this.network.signal, () => this.tabLost());
          if (presence.stopped || !tab.valid() || (this.model.phase === 'in_progress' && this.remaining() <= 0)) {
            tab.stop();
            return;
          }
          this.tab = tab;
          this.reportTab();
          if (!this.cameraLive) this.syncSources();
        } catch (error) {
          if (!presence.stopped) this.model.notice = 'Вкладка экзамена не подключена. Повторите выбор и разрешите показ именно этой вкладки.';
          return;
        }
      }
      if (this.tabMode && this.cameraReady) {
        this.scheduleStart();
        if (this.model.phase === 'in_progress') {
          if (!this.question && !this.model.done) await this.beginAttempt(this.state);
          else this.record();
        }
        return;
      }
      this.cancel('camera');
      const video = { width: 320, height: 240, frameRate: { ideal: 12, max: 15 } };
      // Never silently switch to another camera when a USB device disappears.
      if (automatic) video.deviceId = { exact: this.cameraId };
      let stream;
      try {
        stream = await runtime.navigator.mediaDevices.getUserMedia({ audio: false, video });
      } catch (error) {
        if (presence.stopped || this.videoReady) return;
        if (error && ['NotAllowedError', 'SecurityError'].includes(error.name)) this.cameraId = null;
        if (this.recoveringCamera) this.retryCamera();
        else this.model.notice = 'Не удалось включить камеру. Проверьте разрешение и повторите попытку.';
        return;
      }
      // A permission prompt may outlive the session that opened it.
      if (presence.stopped || this.videoReady || (this.tabMode && !automatic && !this.tabReady) ||
          (this.model.phase === 'in_progress' && this.remaining() <= 0)) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      const track = stream.getVideoTracks()[0];
      if (!automatic) this.cameraId = track && track.getSettings && track.getSettings().deviceId;
      presence.watch(stream);
      if (!this.cameraReady) return this.retryCamera();
      this.scheduleStart();
      if (this.model.phase === 'in_progress' && !this.question && !this.model.done) await this.beginAttempt(this.state);
    });
  }

  scheduleStart() {
    if (this.model.phase !== 'waiting') {
      this.cancelStart();
      if (this.model.phase === 'ready' && this.autoStart === true && this.cameraReady) {
        this.pendingStart = true;
        return this.startIfIdle();
      }
      return;
    }
    if (!this.cameraReady && this.autoStart !== false) return this.cancelStart();
    const start = Date.parse(this.model.startsAt);
    if (this.scheduledStart === start) return;
    this.cancelStart();
    this.scheduledStart = start;
    this.at('start', start, () => {
      this.cancelStart();
      if (this.autoStart !== undefined) {
        this.model.phase = 'ready';
        this.notify();
      }
      if (this.autoStart === false) return;
      this.pendingStart = true;
      return this.startIfIdle();
    });
    if (this.document && start > this.clock.now()) {
      // Spread TLS handshakes before the common start time.
      this.at('preconnect', start - 5000 - this.random() * 5000, () => {
        if (this.model.phase === 'waiting' && this.cameraReady && this.clock.now() < start) {
          this.startLink = this.api.preconnect(this.document);
        }
      });
    }
  }

  cancelStart() {
    this.cancel('start');
    this.cancel('preconnect');
    this.scheduledStart = undefined;
    this.pendingStart = false;
    if (this.startLink) this.startLink.remove();
    this.startLink = null;
  }

  startIfIdle() {
    // Claiming the session or granting camera access can still own the current command.
    if (this.pendingStart && !this.action && !this.model.offline) {
      this.pendingStart = false;
      return this.start();
    }
  }

  releaseTab() {
    if (this.tab) this.tab.stop();
    this.tab = null;
  }

  reportTab() {
    if (this.tabMode && this.model.settings.screen_events_supported === true &&
        this.model.phase === 'in_progress') this.presence.screen(!this.tabReady);
  }

  tabLost() {
    this.releaseTab();
    this.reportTab();
    this.syncSources();
    this.model.notice = 'Показ вкладки остановлен. Снова разрешите показ вкладки экзамена.';
    this.notify();
  }

  cameraChanged(lost) {
    if (lost) {
      if (this.tabMode) this.syncSources();
      else this.stopRecording();
      this.retryCamera();
      this.notify();
      return;
    }
    this.cancel('camera');
    this.cameraRetryDelay = 1500;
    if (!this.cameraReady) { this.syncSources(); this.notify(); return; }
    if (this.model.phase === 'waiting' || this.model.phase === 'ready') this.scheduleStart();
    else if (this.model.phase === 'in_progress' && this.remaining() > 0) {
      // The first live frame may arrive after the permission dialog has closed.
      if (!this.question && !this.model.done && !this.action) void this.command(() => this.beginAttempt(this.state));
      else this.record();
    }
    this.notify();
  }

  async beginAttempt(state, initial) {
    if (this.model.settings.video_fixation) {
      if (!this.videoEnabled) return;
      this.startedAt = state.started_at;
      this.scheduleDeadline();
      if (this.model.phase !== 'in_progress') return;
      this.presence.start();
      this.reportTab();
      // A successful claim authorizes recovery even while the participant
      // is still granting camera and tab permissions on this device.
      if (!this.uploads && this.session && this.cameraSupported) this.uploads = this.createUploads();
      if (!this.cameraReady) {
        if (!this.cameraLive) this.presence.camera(true);
        this.retryCamera();
        return;
      }
      this.record();
      if (!this.videoReady) return;
    }
    await this.loadQuestions(initial);
  }

  videoStore() {
    return createVideoStore({ origin: this.apiBase || runtime.location.origin, attemptId: this.id,
      now: () => this.clock.now(), onWarning: () => this.warnVideoStorage() });
  }

  warnVideoStorage() {
    if (this.model.videoStorageProblem || this.life.signal.aborted) return;
    this.model.videoStorageProblem = true;
    this.notify();
  }

  createUploads() {
    // The final dataavailable can arrive after the exam HTTP channel has closed.
    const api = createApi({ baseUrl: this.apiBase, token: this.token, fetchImpl: this.fetchImpl,
      signal: this.life.signal, onTime: time => this.clock.observe(time) });
    api.setSession(this.session);
    const store = this.videoStore();
    if (!store) this.warnVideoStorage();
    const queue = createVideoQueue({
      store, onStorageError: () => this.warnVideoStorage(),
      expiresAt: Date.parse(this.model.deadline) + 300000,
      spreadMs: this.tabMode ? 1000 : 30000,
      onDelivery: status => {
        if (this.uploads !== queue || this.model.delivery === status) return;
        this.model.delivery = status;
        if (this.model.phase === 'finished') this.notify();
      },
      fetchImpl: this.fetchImpl, random: this.random, now: () => this.clock.now(),
      issue: (body, signal) => api.request('POST', '/video/urls', body, { signal, retry: false }),
      onError: error => {
        if (this.uploads !== queue) return;
        if (error.status === 401 || error.code === 'session_conflict' || error.code === 'attempt_on_hold' ||
            error.code === 'test_cancelled' ||
            (error.code === 'attempt_closed' && this.model.phase === 'in_progress')) void this.handle(error);
      }
    });
    return queue;
  }

  // Never start a new session with just one source. Once both have been
  // granted, keep recording the remaining source while answers are locked.
  syncSources() {
    if (!this.combinedStarted || this.model.phase !== 'in_progress') return;
    if (this.remaining() <= 0 || (!this.cameraLive && !this.tabReady)) this.stopRecording();
    else this.record();
  }

  record() {
    if (!this.model.settings.video_fixation || (!this.cameraReady && !this.combinedStarted)) return;
    const camera = this.cameraLive ? this.presence.stream : null;
    const screen = this.tabReady ? this.tab.stream : null;
    if (!camera && !screen) return;
    if (this.recorder) {
      if (this.composite) this.composite.setSources({ screen, camera });
      return;
    }
    if (!this.uploads) this.uploads = this.createUploads();
    const failed = source => {
      if (this.tabMode && source === 'screen') return this.tabLost();
      if (this.tabMode && source !== 'camera') {
        this.stopRecording();
        this.model.notice = 'Браузер прервал запись. Попробуйте возобновить её. Если ошибка повторится, сообщите организатору.';
        this.notify();
        return;
      }
      this.presence.releaseStream();
      this.presence.camera(true);
      if (!this.recoveringCamera) this.model.notice = 'Видеозапись прервана. Включите камеру снова.';
      this.notify();
    };
    try {
      if (this.tabMode) {
        const composite = createVideoComposite({ screen, camera,
          onError: source => { if (this.composite === composite) failed(source); } });
        this.composite = composite;
      }
      const recorder = createVideoRecorder({ stream: this.composite ? this.composite.stream : this.presence.stream,
        segmentMs: this.tabMode ? 10000 : 30000, videoBitsPerSecond: this.tabMode ? 900000 : 200000,
        startedAt: this.startedAt,
        serverTime: new Date(this.clock.now()).toISOString(), intake: this.uploads.intake,
        onError: () => { if (this.recorder === recorder) failed(); } });
      this.recorder = recorder;
      recorder.start();
      if (this.tabMode) this.combinedStarted = true;
    } catch (error) { failed(); }
  }

  stopRecording() {
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder) void recorder.stop();
    if (this.composite) this.composite.stop();
    this.composite = null;
  }

  stopVideo(finishedAt, purge = false) {
    this.combinedStarted = false;
    this.stopRecording();
    this.releaseTab();
    if (!this.uploads) {
      if (purge && this.videoEnabled && this.id && this.model.settings.video_fixation) {
        const store = this.videoStore();
        if (store) void store.clear().catch(() => this.warnVideoStorage()).then(() => store.close());
      }
      return;
    }
    if (finishedAt != null) this.uploads.finish(finishedAt);
    else {
      this.uploads.stop(purge, !purge);
      this.uploads = null;
      this.model.delivery = null;
    }
  }

  start() {
    if (!this.session || !['ready', 'waiting'].includes(this.model.phase) || !this.cameraReady) return;
    if (this.model.phase === 'waiting' && this.remaining() > 0) return;
    return this.command(async () => {
      this.cancelStart();
      const channel = this.network, session = this.session;
      const includeCurrent = this.forward && this.model.settings.video_fixation === false && !this.tabMode;
      const result = await this.request('POST', '/start', undefined, { includeCurrent, beforeSend: () => {
        if (!this.cameraReady) throw new DOMException('Камера недоступна', 'AbortError');
      } });
      if (channel !== this.network || channel.signal.aborted || session !== this.session ||
          !['ready', 'waiting'].includes(this.model.phase)) return;
      this.model.phase = 'in_progress';
      this.model.deadline = result.effective_deadline;
      this.state.started_at = result.started_at;
      if (includeCurrent && this.remaining() <= 0) return this.expire();
      await this.beginAttempt(result, includeCurrent && initialQuestion(result, this.model.settings.question_count));
    });
  }

  get forward() { return this.model.settings.navigation === 'forward_only'; }
  get immediate() { return this.model.settings.feedback === 'immediate'; }
  get question() { return this.model.questions[this.model.index]; }
  get entry() { return this.question && this.journal && this.journal.get(this.question.id); }
  get selectedAnswer() {
    const entry = this.entry;
    const answer = entry && entry.answer;
    return answer && answer.option_ids && answer.option_ids.length === 0 ? undefined : answer;
  }
  isAnswered(id) {
    return !!this.journal && this.journal.isAnswered(id, !this.forward || !!this.question && this.question.id === id);
  }
  get answeredCount() {
    if (!this.journal) return 0;
    if (!this.forward) return this.model.questions.filter(q => this.isAnswered(q.id)).length;
    // Only the current question is served. Count earlier answers from GET /attempt
    // and receipts, even when the participant reopens on a different device.
    let count = 0;
    for (const [id] of this.journal.progress) {
      if (this.isAnswered(id)) count++;
    }
    const q = this.question;
    if (q && !this.journal.progress.has(q.id) && this.isAnswered(q.id)) count++;
    return count;
  }
  get canFinish() {
    if (this.model.phase !== 'in_progress') return false;
    if (this.model.settings.allow_skip) return true;
    if (this.forward) return this.model.done;
    return this.model.index === this.model.questions.length - 1 && !!this.selectedAnswer;
  }
  remaining() { return this.clock.remaining(this.model.phase === 'waiting' ? this.model.startsAt : this.model.deadline); }
  active() {
    if (this.model.phase !== 'in_progress' || !this.session || !this.videoReady) return false;
    if (this.remaining() <= 0) { this.expire(); return false; }
    return !this.model.offline && !this.model.reconnecting;
  }

  async loadQuestions(initial) {
    const result = initial || await this.request('GET', this.forward ? '/questions/current' : '/questions');
    this.applyQuestions(result);
    this.presence.start();
    this.scheduleDeadline();
    if (this.model.phase === 'in_progress') this.scheduleSave();
  }
  applyQuestions(data) {
    this.model.deadline = data.effective_deadline;
    this.model.done = data.done === true;
    this.model.questions = this.forward ? (data.question ? [data.question] : []) : data.questions;
    if (this.forward) this.model.index = 0;
    else if (!this.restoredPosition) {
      this.restoredPosition = true;
      try {
        const index = Number(this.storage && this.storage.getItem('exam-position:' + this.id));
        if (Number.isInteger(index) && index >= 0 && index < this.model.questions.length) this.model.index = index;
      } catch (error) { this.model.storageProblem = true; }
    }
    for (const question of this.model.questions) {
      this.journal.hydrate(question);
      if (this.model.settings.show_result === 'full') {
        const { id, position, text, options, left, right } = question;
        this.reviewQuestions.set(id, { position, text, options, left, right });
      }
    }
    this.notify();
  }
  scheduleDeadline() {
    if (this.remaining() <= 0) return this.expire();
    this.timer('deadline', this.remaining(), () => this.scheduleDeadline());
  }
  at(key, time, work) {
    const remaining = time - this.clock.now();
    this.timer(key, Math.max(0, remaining), () => this.clock.now() < time ? this.at(key, time, work) : work());
  }
  scheduleSave() {
    const pending = this.sendableAnswers();
    if (!pending.length) return;
    for (const { id } of pending) {
      if (!this.saveTimes.has(id)) this.saveTimes.set(id, this.now() + 1000 + this.random() * 1000);
    }
    const earliest = Math.min(...pending.map(({ id }) => this.saveTimes.get(id)));
    this.timer('save', earliest - this.now(), () => this.flush(true));
  }
  pendingAnswers() {
    if (!this.journal) return [];
    return this.journal.pending().filter(item => !this.locked.has(item.id) && (!this.forward || this.question && this.question.id === item.id));
  }
  sendableAnswers() {
    return this.pendingAnswers().filter(item => this.failedSaves.get(item.id) !== item.client_seq);
  }
  nextPending() {
    return this.pendingAnswers()[0];
  }
  edit(answer) {
    if (!this.active() || this.action || !this.question || this.locked.has(this.question.id)) return;
    if (!answer || answer.option_ids && answer.option_ids.length === 0) return;
    try {
      this.journal.edit(this.question.id, answer);
      this.saveTimes.set(this.question.id, this.now() + 1000 + this.random() * 1000);
      this.model.notice = '';
      this.scheduleSave();
      this.notify();
    } catch (error) { void this.handle(error); }
  }
  select(index) {
    if (!this.active() || this.action || this.forward || !this.model.questions[index]) return;
    this.model.index = index;
    try { if (this.storage) this.storage.setItem('exam-position:' + this.id, String(index)); } catch (error) { this.model.storageProblem = true; }
    this.model.notice = '';
    this.notify();
  }
  async flush(onlyDue = false) {
    const signal = this.network.signal;
    if (this.saving) {
      if (onlyDue) return this.saving;
      return this.saving.then(() => { if (!signal.aborted && this.sendableAnswers().length) return this.flush(); });
    }
    const task = this.drain(signal, onlyDue);
    this.saving = task;
    try { return await task; }
    finally { if (this.saving === task) this.saving = null; }
  }
  async drain(signal, onlyDue) {
    this.cancel('save');
    while (!signal.aborted && ['in_progress', 'expired'].includes(this.model.phase)) {
      if (this.model.phase === 'in_progress' && this.remaining() <= 0) { this.expire(); return; }
      if (this.model.phase === 'expired' && this.graceLeft() < 0) return;
      const pending = this.sendableAnswers();
      const item = onlyDue ? pending.find(({ id }) => this.saveTimes.get(id) <= this.now()) : pending[0];
      if (!item) {
        if (pending.length) this.scheduleSave();
        return;
      }
      const { id, answer, client_seq } = item;
      // A single stalled request must not consume the entire final window.
      // The last draft retains all remaining time. Never overlap two PUTs.
      const budget = this.model.phase === 'expired' && pending.length > 1 ? createLifetime() : null;
      const beforeSend = () => {
        // After a server-directed wait, divide only the time still available.
        if (!this.timers.has('graceSave')) {
          this.timer('graceSave', this.graceLeft() / pending.length, () => budget.abort());
        }
      };
      let result;
      try {
        result = await this.request('PUT', '/answers/' + questionPath(id), { client_seq, answer },
          budget ? {signal: budget.signal, beforeSend} : {});
        if (!result || typeof result.accepted !== 'boolean' || typeof result.answered !== 'boolean' ||
            !Number.isSafeInteger(result.client_seq) || result.client_seq < client_seq ||
            (result.accepted && result.client_seq !== client_seq)) throw new ApiError(200, 'invalid_response');
      } catch (error) {
        if (signal.aborted || !(rejectedCommand(error) ||
            (budget && budget.signal.aborted && error.name === 'AbortError'))) throw error;
        // Keep the rejected version pending for manual recovery. Other drafts,
        // including a newer edit of this answer, must still get their turn.
        const current = this.journal.get(id);
        if (current && current.client_seq === client_seq) {
          this.failedSaves.set(id, client_seq);
          this.notify();
        }
        continue;
      } finally {
        if (budget && !signal.aborted) this.cancel('graceSave');
      }
      this.journal.acknowledge(id, client_seq, result);
      const saved = this.journal.get(id);
      if (saved && saved.client_seq === client_seq) this.saveTimes.delete(id);
      this.presence.saved();
      if (!result.accepted && this.model.phase === 'in_progress') {
        const questions = await this.request('GET', this.forward ? '/questions/current' : '/questions');
        this.applyQuestions(questions);
      }
      this.notify();
    }
  }

  next() {
    if (!this.active() || !this.forward || !this.question) return;
    const id = this.question.id;
    const entry = this.entry;
    if (!this.model.settings.allow_skip && !this.selectedAnswer && !this.locked.has(id)) {
      this.model.notice = 'Для продолжения нужен ответ.';
      this.notify();
      return;
    }
    const body = { from_question_id:id };
    if (this.selectedAnswer && !this.locked.has(id)) Object.assign(body, { answer:entry.answer, client_seq:entry.client_seq });
    return this.command(async () => {
      this.cancel('save');
      if (this.saving) await this.saving;
      if (!this.active()) return;
      const next = await this.request('POST', '/next', body);
      if (body.answer) this.journal.acknowledge(id, body.client_seq);
      this.applyQuestions(next);
      this.scheduleDeadline();
      if (this.model.phase === 'in_progress') this.scheduleSave();
    });
  }

  submit() {
    if (!this.active() || !this.immediate || !this.selectedAnswer || this.feedback.has(this.question.id)) return;
    const id = this.question.id;
    const { answer, client_seq } = this.entry;
    return this.command(async () => {
      this.cancel('save');
      if (this.saving) await this.saving;
      if (!this.active()) return;
      const reply = await this.request('POST', '/answers/' + questionPath(id) + '/submit', { answer, client_seq });
      this.locked.add(id);
      this.journal.acknowledge(id, client_seq);
      this.journal.reconcile([{ question_id:id, client_seq, answered:true, locked:true }], { partial:true });
      if (this.immediate && typeof reply.correct === 'boolean' && reply.correct_answer) {
        this.feedback.set(id, { correct: reply.correct, correct_answer: reply.correct_answer });
      }
      this.scheduleSave();
      this.notify();
    });
  }

  finish() {
    if (!this.active() || !this.canFinish) return;
    return this.command(async () => {
      this.failedSaves.clear();
      await this.flush();
      if (!this.active() || this.nextPending()) return;
      const reply = await this.request('POST', '/finish');
      await this.completed(reply, reply.result);
    });
  }
  async completed({ finish_reason, finished_at }, result) {
    // On cancellation, abort even PUTs that already have a signed URL.
    if (finish_reason === 'cancelled') this.stopVideo(null, true);
    else {
      this.stopVideo(finished_at || this.clock.now());
      // A fresh page cannot claim an already finished attempt. Never restart
      // the five-minute window or try to upload without the original session.
      if (!this.uploads && this.videoEnabled && this.model.settings.video_fixation) {
        void this.inspectClosedVideo(finished_at);
      }
    }
    this.stopActivity('finished', true);
    const journal = this.journal || new AnswerJournal(this.storage, this.id);
    journal.clear();
    try { if (this.storage) this.storage.removeItem('exam-position:' + this.id); } catch (error) { this.model.storageProblem = true; }
    this.feedback.clear();
    this.model.questions = [];
    this.model.notice = '';
    this.journal = null;
    await this.run(() => this.showResult(result));
  }

  async inspectClosedVideo(finishedAt) {
    const store = this.videoStore();
    if (!store) return;
    try {
      const cutoff = Date.parse(finishedAt) + 300000;
      const files = await store.list();
      if (Number.isFinite(cutoff)) await store.shortenExpiry(cutoff);
      if (files.length && !this.life.signal.aborted && this.model.phase === 'finished' && !this.uploads) {
        this.model.delivery = 'unconfirmed';
        this.notify();
      }
    } catch (error) { this.warnVideoStorage(); }
    finally { store.close(); }
  }
  async showResult(value) {
    const result = value == null ? await this.request('GET', '/result') : value;
    this.model.result = projectResult(this.model.settings.show_result, result);
    const at = this.model.result.available_at;
    if (at && this.clock.remaining(at) > 0) this.at('review', Date.parse(at) + 20, () => this.showResult());
    this.notify();
  }

  get graceMs() { return (this.state && this.state.grace_seconds != null ? this.state.grace_seconds : 10) * 1000; }
  graceLeft() { return Date.parse(this.model.deadline) + this.graceMs - this.clock.now(); }
  expire() {
    if (this.model.phase !== 'in_progress') return;
    this.stopVideo(this.model.deadline);
    this.stopActivity('expired', true);
    const left = this.graceLeft();
    if (left >= 0) this.timer('grace', this.random() * Math.min(5000, left), () => {
      // The final journal flush includes drafts rejected during autosave.
      // A second rejection still excludes that version for the rest of the drain.
      this.failedSaves.clear();
      return this.flush();
    });
    this.timer('afterGrace', Math.max(0, left) + 1, () => {
      this.rotate();
      return this.run(() => this.refresh());
    });
  }
  hold() {
    this.stopActivity('on_hold', true);
    this.timer('hold', 15000 + this.random() * 15000, () => this.refresh());
  }
  stopActivity(phase, keepSession = false) {
    if (!keepSession || phase === 'on_hold') this.stopVideo();
    else if (phase === 'checking') this.stopVideo(this.clock.now());
    this.resetTimers();
    if (!keepSession) this.session = null;
    this.rotate();
    this.model.phase = phase;
    this.notify();
  }
  endSession(text) {
    this.token = null;
    this.stopActivity('invalid');
    this.model.notice = text;
    this.notify();
  }
  async handle(error) {
    if (this.life.signal.aborted || (error && error.name === 'AbortError')) return;
    if (error && error.status === 401) return this.endSession('Сессия недействительна. Вернитесь на площадку за новой ссылкой.');
    const code = error && error.code;
    if (code === 'session_conflict') {
      this.stopActivity('checking');
      return this.run(() => this.refresh(true));
    }
    if (code === 'attempt_on_hold') return this.hold();
    if (code === 'test_cancelled') {
      this.stopVideo(null, true);
      if (this.model.phase === 'finished') return;
    }
    if (code === 'attempt_closed' || code === 'window_closed' ||
        (code === 'test_cancelled' && this.model.phase !== 'checking')) {
      this.stopActivity('checking', true);
      return this.run(() => this.refresh());
    }
    if (code === 'not_started_yet' || code === 'question_not_current' || code === 'answer_locked') return this.run(() => this.refresh());
    this.model.notice = code === 'answer_required' ? 'Для продолжения нужен ответ.' : 'Не удалось выполнить запрос. Повторите действие.';
    this.model.reconnecting = this.retrying.size > 0;
    this.notify();
  }
  destroy() {
    this.stopVideo();
    this.life.abort();
    this.network.abort();
    this.presence.stop();
    this.resetTimers();
    this.token = null;
    this.api.setToken(null);
    this.api.setSession(null);
    this.session = null;
    this.journal = null;
    this.model.questions = [];
    this.model.result = undefined;
    this.state = null;
    this.locked.clear();
    this.saveTimes.clear();
    this.failedSaves.clear();
    this.feedback.clear();
    this.reviewQuestions.clear();
  }
}

return { projectResult, Controller };
})();

modules["style"] = (() => {
const styles = `
:host { all:initial; display:block; min-width:0; color-scheme:light; }
.widget {
  --ink:#162a3b; --muted:#526577; --blue:#1868a8; --deep:#115488; --line:#cbd7e1;
  --good:#206a3c; --bad:#a63135; --focus:#287fb8;
  width:100%; min-width:0; overflow-wrap:break-word; word-wrap:break-word;
  color:var(--ink); font:400 16px/1.5 "Segoe UI",Roboto,Arial,sans-serif;
  text-align:left; letter-spacing:normal; direction:ltr;
}
*,*::before,*::after { box-sizing:border-box; }
h1,h2,p,fieldset,figure { margin:0; }
h1 { font-size:22px; line-height:1.44; font-weight:600; }
h2 { font-size:19px; line-height:1.4; }
.card { background:white; border:1px solid #d5dfe8; border-radius:15px; box-shadow:0 2px 5px rgba(21,45,66,.055); }
.state,.question { padding:18px; padding:clamp(16px,3.25%,30px); }
.state > p,.state > button,.state > .clock { margin-top:16px; }
.state h1 { font-size:26px; line-height:1.25; }
.summary { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; }
.summary.timed { padding:16px 20px; padding:clamp(16px,2.8%,26px); margin-bottom:16px; }
.summary:not(.timed) { padding:4px 0; }
.progress-info { min-width:0; }
.progress-info > *,.clock > * { display:block; }
.position { font-size:18px; font-weight:600; }
.count,.mode-label,.eyebrow,.saved { color:var(--muted); }
.timed .progress-info { margin-left:auto; padding-left:12px; text-align:right; }
.count,.mode-label { font-size:14px; }
.mode-label { margin-bottom:2px; }
.eyebrow,.kicker { font-size:13px; line-height:1.45; font-weight:700; letter-spacing:.065em; text-transform:uppercase; }
.time { font-weight:700; font-variant-numeric:tabular-nums; line-height:1.18; font-size:34px; }
.time.urgent,.negative { color:var(--bad); }
.positive { color:var(--good); }
.tallies { display:flex; flex-wrap:wrap; align-items:center; font-size:16px; font-weight:600; }
.tallies > span { margin:3px 12px 3px 0; }
.timed .tallies { flex-basis:100%; }
progress { display:block; width:100%; height:8px; margin:8px 0 16px; overflow:hidden; border:0; border-radius:10px; background:#dbe4eb; color:var(--blue); }
progress::-moz-progress-bar { background:var(--blue); border-radius:10px; }
progress::-webkit-progress-bar { background:#dbe4eb; border-radius:10px; }
progress::-webkit-progress-value { background:var(--blue); border-radius:10px; }
button,select,input { font:inherit; }
button,select { color:var(--ink); border:1px solid var(--line); border-radius:9px; background:white; min-height:44px; padding:8px 16px; max-width:100%; }
button { font-weight:600; cursor:pointer; line-height:1.3; }
button:hover:not(:disabled),select:hover:not(:disabled) { border-color:#7997af; background:#f1f6fa; }
button.primary { background:var(--blue); border-color:var(--blue); color:white; }
button.primary:hover:not(:disabled) { background:var(--deep); border-color:var(--deep); }
button.quiet { background:transparent; border-color:transparent; font-size:14px; color:var(--muted); }
button:disabled { cursor:default; background:#f5f7f9; border-color:#d7dfe6; color:#657788; }
button.primary:disabled { background:#e8f0f6; border-color:#dae5ed; color:#526c82; }
button:focus,select:focus { outline:3px solid var(--focus); outline-offset:2px; }
h1:focus { outline:none; }
.nav { display:flex; flex-wrap:wrap; max-height:204px; overflow:auto; padding:4px 0; margin:8px 0 14px; }
.nav button { min-width:44px; padding:7px; margin:3px; font-weight:500; font-variant-numeric:tabular-nums; }
.nav [aria-current] { box-shadow:0 0 0 3px var(--focus); }
.jump { display:flex; flex-wrap:wrap; align-items:center; margin:12px 0 0; }
.jump strong { margin-right:auto; padding:4px 10px 4px 0; }
.jump label { font-size:14px; margin:2px 6px 2px 0; }
.jump input { width:5.5em; max-width:100%; min-height:44px; border:1px solid var(--line); border-radius:8px; padding:6px; }
.selected,.nav .selected { background:#eaf2f9; border-color:#8bafc9; }
.right,.nav .right { background:#e9f5ec; border-color:#a3d1ad; color:var(--good); }
.wrong,.nav .wrong { background:#fbebeb; border-color:#e8b2b4; color:var(--bad); }
.question { min-width:0; }
.kicker { margin:0 0 12px; color:var(--blue); }
fieldset { min-width:0; padding:0; border:0; margin-top:16px; }
legend { max-width:100%; padding:0; margin-bottom:8px; color:var(--muted); font-size:15px; }
.choice,.item { display:flex; align-items:center; position:relative; min-height:50px; min-width:0; padding:10px 14px; border:1.5px solid var(--line); border-radius:10px; }
.choice + .choice,.item + .item,.item + button { margin-top:8px; }
.choice { cursor:pointer; }
.choice:not(.right):not(.wrong):not(.selected):hover { border-color:#88a2b7; }
fieldset:disabled .choice { cursor:default; }
.choice input { position:absolute; margin:0; width:25px; height:25px; opacity:0; }
.marker { display:flex; align-items:center; justify-content:center; flex:0 0 25px; width:25px; height:25px; margin-right:13px;
  border:2px solid #bdccd9; border-radius:50%; background:white; font:700 19px/1 Arial,sans-serif; }
input[type=checkbox] + .marker { border-radius:6px; }
.choice input:focus + .marker { outline:3px solid var(--focus); outline-offset:3px; }
.choice.selected { background:#eaf2f9; border-color:#8bafc9; }
.choice.selected .marker { border-color:var(--blue); color:white; background:var(--blue); }
.choice.selected input[type=radio] + .marker { box-shadow:inset 0 0 0 4px white; }
.choice.right { background:#e9f5ec; border-color:#a3d1ad; }
.choice.wrong { background:#fbebeb; border-color:#e8b2b4; }
.choice.right .marker { background:var(--good); border-color:var(--good); color:white; }
.choice.wrong .marker { background:var(--bad); border-color:var(--bad); color:white; }
.option-content { min-width:0; color:var(--ink); font-size:18px; }
.item { flex-wrap:wrap; }
.item > span:first-child { min-width:0; margin:4px 8px 4px 0; }
.arrows,.dialog-actions,.controls,.action-group { display:flex; align-items:center; flex-wrap:wrap; }
.arrows,.item select { margin-left:auto; }
.arrows button { min-width:44px; padding:4px; margin:2px; }
.gallery { display:flex; flex-wrap:wrap; margin:4px -4px 12px; }
.gallery figure { flex:1 1 120px; padding:8px; margin:4px; border:1px solid var(--line); border-radius:8px; min-width:0; }
figcaption,.saved { font-size:14px; }
.picture { display:block; min-width:0; max-width:100%; }
.picture img { display:block; max-width:100%; max-height:240px; object-fit:contain; margin:6px 0; }
.saved,.feedback { margin-top:14px; }
.feedback,.notice { border-width:1px; border-style:solid; border-radius:9px; padding:12px 14px; }
.feedback strong { display:block; font-weight:700; }
.feedback p { margin-top:2px; }
.notice { background:#fff5de; border-color:#ddc995; color:#644a12; margin:14px 0; }
.controls { justify-content:space-between; margin-top:6px; }
.action-group { max-width:100%; }
.action-group:last-child { margin-left:auto; justify-content:flex-end; }
.action-group button,.dialog-actions button { margin:4px 3px; }
.overlay { position:fixed; z-index:2147483647; top:0; right:0; bottom:0; left:0; display:flex; align-items:center; justify-content:center; padding:12px; background:rgba(23,38,51,.52); }
.dialog { width:100%; max-width:500px; max-height:100%; overflow:auto; padding:22px; box-shadow:0 12px 48px rgba(18,33,49,.22); }
.dialog h2 { font-size:22px; }
.dialog p { margin-top:14px; }
.dialog-actions { justify-content:flex-end; margin:18px -3px -4px; }
.review { border-top:1px solid var(--line); padding:16px 0; margin-top:14px; }
.review p { margin-top:6px; }
.score { color:var(--blue); font-size:30px; font-weight:700; }
.sr { position:absolute; width:1px; height:1px; margin:-1px; padding:0; border:0; overflow:hidden; clip:rect(0,0,0,0); clip-path:inset(50%); white-space:nowrap; }
@media (forced-colors:active) {
  .marker,.nav [aria-current] { border:2px solid ButtonText; }
  .choice.selected input[type=radio] + .marker::after { content:'●'; color:ButtonText; }
  .choice.selected input[type=checkbox] + .marker { color:ButtonText; }
}
`;

return { styles };
})();

modules["view"] = (() => {
const { styles } = modules["style"];
const { replaceChildren } = modules["platform"];

const typeNames = { SC:'Одиночный выбор', MC:'Множественный выбор', SO:'Порядок элементов', MT:'Сопоставление' };
const instructions = { SC:'Выберите один ответ', MC:'Выберите один или несколько ответов', SO:'Расставьте варианты по порядку', MT:'Сопоставьте элементы' };
const navGroupSize = 20;

function humanAnswer(value, question) {
  function label(items, id) {
    const index = items ? items.findIndex(item => item.id === id) : -1;
    return index === -1 ? id : items[index].text || 'Вариант ' + (index + 1);
  }
  if (!value) return 'Без ответа';
  if (value.pairs) return value.pairs.map(pair =>
    label(question && question.left, pair.left_id) + ' — ' + label(question && question.right, pair.right_id)).join(', ');
  const ids = value.order || value.option_ids || (value.option_id ? [value.option_id] : []);
  return ids.map(id => label(question && question.options, id)).join(value.order ? ' → ' : ', ') || 'Без ответа';
}

function hasOption(value, id) {
  return !!value && (value.option_id === id || (Array.isArray(value.option_ids) && value.option_ids.indexOf(id) !== -1));
}

function formatTime(ms) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  const pad = value => ('0' + value).slice(-2);
  const minutes = Math.floor(seconds / 60);
  return (minutes >= 60 ? Math.floor(minutes / 60) + ':' + pad(minutes % 60) : String(minutes)) + ':' + pad(seconds % 60);
}

class View {
  constructor(root) {
    this.root = root;
    this.images = new Map();
    this.frame = this.element('section', null, 'widget');
    this.frame.lang = 'ru';
    this.frame.setAttribute('aria-label', 'Тестирование');
    this.content = this.element('div');
    this.live = this.element('div', '', 'sr');
    this.live.setAttribute('role', 'status');
    this.live.setAttribute('aria-live', 'polite');
    this.live.setAttribute('aria-atomic', 'true');
    this.frame.append(this.content, this.live);
    replaceChildren(root, this.element('style', styles), this.frame);
  }

  element(tag, text, cls) {
    const node = this.root.ownerDocument.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  button(text, key, action, disabled, cls) {
    const node = this.element('button', text, cls);
    node.type = 'button';
    node.dataset.focus = key;
    node.disabled = !!disabled;
    node.onclick = action;
    return node;
  }
  activeElement() {
    const active = this.root.activeElement || this.root.ownerDocument.activeElement;
    return this.frame.contains(active) ? active : null;
  }
  timer(parent, label) {
    const block = this.element('div', null, 'clock');
    this.clock = this.element('span', '', 'time');
    this.clock.setAttribute('role', 'timer');
    this.clock.setAttribute('aria-label', label);
    block.append(this.element('span', label, 'eyebrow'), this.clock);
    parent.append(block);
  }
  tick() {
    const ms = this.controller.remaining();
    if (!Number.isFinite(ms)) return;
    const text = formatTime(ms);
    if (this.clock.textContent !== text) this.clock.textContent = text;
    this.clock.classList.toggle('urgent', ms <= 60000);
  }

  draw(controller) {
    this.controller = controller;
    const m = controller.model;
    const active = this.activeElement();
    const oldFocus = active && active.dataset.focus;
    const oldItem = active && active.dataset.orderItem;
    const oldNav = this.content.querySelector('.nav');
    const scroll = oldNav ? oldNav.scrollTop : 0;
    const key = m.phase + '/' + (controller.question ? controller.question.id : '');
    const moved = this.key != null && key !== this.key;
    if (moved) {
      this.clearImages();
      this.jumpDraft = '';
    }
    this.key = key;
    this.clock = null;

    const needsVideo = m.settings.video_fixation && ['ready','waiting','in_progress'].includes(m.phase) && !controller.videoReady;
    const connectionLost = m.settings.video_fixation && (m.offline || m.reconnecting);
    const showingQuestions = m.phase === 'in_progress' && !needsVideo && !connectionLost && (controller.question || m.done);
    const mode = controller.immediate ? 'Тренировка' : '';
    const automatic = controller.autoStart === true;
    const titles = { loading:'Открываем попытку', checking:'Проверяем состояние', waiting:'Ожидание начала',
      ready:automatic ? (m.notice || m.offline || m.reconnecting ? 'Начало попытки' : 'Начинаем попытку') : 'Можно начинать',
      conflict:'Попытка открыта в другом окне', on_hold:'Технические работы', invalid:'Вернитесь на площадку',
      in_progress:connectionLost ? 'Нет связи с сервером' : m.done ? 'Вопросы закончились' : 'Открываем вопросы',
      expired:'Время вышло', finished:controller.immediate ? 'Тренировка завершена' : 'Попытка завершена' };
    const needTab = controller.tabMode && !controller.tabReady;
    const retryRecording = needsVideo && controller.tabMode && controller.cameraReady;
    const videoTitle = needTab ? 'Покажите вкладку экзамена' : retryRecording ? 'Запись прервана' : 'Требуется камера';
    const h = this.element('h1', needsVideo ? (controller.cameraSupported ? videoTitle : 'Видеозапись недоступна') :
      showingQuestions && controller.question ? controller.question.text : titles[m.phase] || 'Вопросы закончились');
    h.tabIndex = -1;
    h.dataset.focus = 'heading';
    const body = this.element('div', null, showingQuestions ? 'session' : 'state card');
    if (showingQuestions) this.exam(body, h, controller, mode);
    else {
      if (mode) body.append(this.element('div', mode, 'kicker'));
      body.append(h);
      if (m.phase === 'waiting' && (!needsVideo || controller.cameraSupported)) this.timer(body, 'До начала');
      if (m.phase === 'conflict') {
        body.append(this.element('p', 'Если вы продолжите здесь, другое окно утратит доступ к прохождению.'));
        body.append(this.button('Продолжить здесь', 'take', () => controller.take(), m.busy, 'primary'));
      }
      if (needsVideo) {
        if (controller.tabMode && controller.recorder && !controller.cameraReady) {
          body.append(this.element('p', needTab ? 'Камера продолжает запись.' : 'Запись вкладки продолжается.'));
        }
        if (controller.cameraSupported) {
          if (needTab) {
            body.append(this.element('p', 'В открывшемся окне выберите «Эта вкладка» и нажмите «Поделиться».' +
              (controller.cameraLive ? '' : ' Затем разрешите доступ к камере.')));
            body.append(this.element('p', 'Записываем вкладку экзамена и камеру без звука. ' +
              (m.phase === 'in_progress' ? 'Время идёт.' : 'Запись начнётся при старте.')));
            body.append(this.button(controller.cameraLive ? 'Вернуть вкладку' : 'Включить вкладку и камеру',
              'enable-camera', () => controller.enableCamera(), m.busy, 'primary'));
          } else if (retryRecording) {
            body.append(this.element('p', 'Вкладка и камера подключены. Время идёт.'));
            body.append(this.button('Возобновить запись', 'enable-camera', () => controller.enableCamera(), m.busy, 'primary'));
          } else {
            body.append(this.element('p', controller.recoveringCamera
              ? 'Камера отключена. Подключите её снова, запись возобновится автоматически. Время идёт.'
              : m.phase === 'in_progress'
              ? 'Для продолжения включите камеру. Время идёт.'
              : 'Для этой попытки нужна видеозапись без звука. Запись начнётся при старте.'));
            body.append(this.button(controller.recoveringCamera ? 'Включить вручную' : 'Включить камеру',
              'enable-camera', () => controller.enableCamera(), m.busy, 'primary'));
          }
        } else {
          body.append(this.element('p', controller.videoEnabled
            ? 'Для записи нужен браузер с поддержкой камеры и WebM. Откройте попытку в совместимом браузере.'
            : 'Для этой попытки обязательна видеозапись. Сервис загрузки видеозаписей пока недоступен.'));
        }
        if (m.phase === 'in_progress' && m.hasTimeLimit) this.timer(body, 'Осталось');
        if (m.phase !== 'in_progress' && !automatic) body.append(this.button('Начать', 'start', null, true));
      } else if (m.phase === 'in_progress' && connectionLost) {
        body.append(this.element('p', 'Видеозапись продолжается. Вопросы вернутся после восстановления связи.'));
        if (m.hasTimeLimit) this.timer(body, 'Осталось');
      } else if (m.phase === 'ready') {
        body.append(this.element('p', 'Вопросов в попытке — ' + m.settings.question_count +
          (m.settings.time_limit_seconds ? '. Время на прохождение — ' + Math.ceil(m.settings.time_limit_seconds / 60) + ' мин.' : '.')));
        if (!automatic) body.append(this.button('Начать', 'start', () => controller.start(), m.busy || m.offline, 'primary'));
      }
      if (m.phase === 'on_hold') body.append(this.element('p', m.storageProblem ? 'Черновики находятся в памяти. Оставьте окно открытым.' : 'Ваши ответы сохранены. Здесь появится продолжение после восстановления сервиса.'));
      if (m.phase === 'expired') body.append(this.element('p', 'Ввод завершён. Ожидаем подтверждения сервера.'));
      if (m.phase === 'finished') {
        if (m.delivery === 'pending') body.append(this.element('p', 'Отправляем видео. Пожалуйста, оставьте вкладку открытой.', 'notice'));
        if (m.delivery === 'sent') body.append(this.element('p', 'Отправка видео завершена.'));
        if (m.delivery === 'incomplete') body.append(this.element('p', 'Не удалось отправить всё видео. Сообщите организатору.', 'notice'));
        if (m.delivery === 'unconfirmed') body.append(this.element('p', 'На устройстве остались фрагменты без подтверждения отправки. Если исходная вкладка ещё открыта, дождитесь отправки в ней. Иначе сообщите организатору.', 'notice'));
        this.result(body, controller);
      }
    }
    if (m.videoStorageProblem && (m.phase === 'in_progress' || m.delivery === 'pending')) {
      body.append(this.element('p', 'На устройстве мало места или браузер ограничил сохранение видео. Оставьте вкладку открытой до окончания отправки.', 'notice'));
    }
    if (m.storageProblem) body.append(this.element('p', 'Сохранение на устройстве недоступно. Оставьте окно открытым до подтверждения сервером.', 'notice'));
    let message = m.notice;
    if (m.offline || m.reconnecting) message = 'Связь прервана. Ожидаем восстановления соединения.';
    if (message) {
      body.append(this.element('p', message, 'notice'));
      if (m.notice && !needsVideo && !['invalid','conflict'].includes(m.phase) && !m.offline && !m.reconnecting) {
        body.append(this.button('Обновить состояние', 'refresh', () => controller.open(), m.busy));
      }
    }
    replaceChildren(this.content, body);
    if (this.clock) {
      this.tick();
      if (this.interval == null) this.interval = setInterval(() => this.tick(), 500);
    } else {
      clearInterval(this.interval);
      this.interval = null;
    }

    const nav = body.querySelector('.nav');
    if (nav) nav.scrollTop = scroll;
    if (this.dialog && (!showingQuestions || !controller.canFinish || m.offline || m.reconnecting)) this.closeDialog(false);
    if (this.dialog) return;
    const status = body.querySelector('.feedback') || body.querySelector('.saved');
    const announcement = message || (status ? status.textContent : h.textContent);
    if (this.live.textContent !== announcement) this.live.textContent = announcement;
    if (active) {
      const nodes = Array.from(body.querySelectorAll('[data-focus]'));
      let target = !moved && nodes.find(node => node.dataset.focus === oldFocus && !node.matches(':disabled'));
      if (!target && !moved && oldItem) target = nodes.find(node => node.dataset.orderItem === oldItem && !node.matches(':disabled'));
      (target || h).focus({ preventScroll:!moved });
    }
  }

  exam(body, h, c, mode) {
    const m = c.model;
    const q = c.question;
    const total = m.settings.question_count;
    const disabled = m.busy || m.offline || m.reconnecting;
    const locked = q && c.locked.has(q.id);
    const feedback = q && c.immediate && c.feedback.get(q.id);
    const summary = this.element('header', null, 'summary' + (m.hasTimeLimit ? ' timed card' : ''));
    const position = q ? 'Вопрос ' + q.position + ' из ' + total : 'Все вопросы пройдены';
    if (m.hasTimeLimit) this.timer(summary, 'Осталось времени');
    const progress = this.element('div', null, 'progress-info');
    if (mode && m.hasTimeLimit) progress.append(this.element('span', mode, 'mode-label'));
    progress.append(this.element('strong', (!m.hasTimeLimit && mode ? mode + ' · ' : '') + position, 'position'));
    if (!c.immediate) progress.append(this.element('span', 'Отвечено: ' + c.answeredCount + ' из ' + total, 'count'));
    summary.append(progress);
    if (c.immediate) {
      const totals = this.element('div', null, 'tallies');
      let correct = 0;
      for (const result of c.feedback.values()) if (result.correct) correct++;
      totals.append(this.element('span', 'Верно: ' + correct, 'positive'), this.element('span', 'Неверно: ' + (c.feedback.size - correct), 'negative'));
      if (c.locked.size > c.feedback.size) totals.append(this.element('span', 'Проверено ранее: ' + (c.locked.size - c.feedback.size), 'count'));
      summary.append(totals);
    }
    body.append(summary);
    if (c.immediate && total > 0) {
      const bar = this.element('progress');
      bar.setAttribute('aria-label', 'Проверенные ответы');
      bar.max = total;
      bar.value = c.locked.size;
      body.append(bar);
    }
    if (!c.forward && m.questions.length) this.navigation(body, c, disabled);
    const card = this.element('section', null, 'card question');
    body.append(card);
    if (q) {
      card.append(this.element('p', typeNames[q.type], 'kicker'), h);
      this.picture(card, q.image, 'Изображение к вопросу');
      const fields = this.element('fieldset', null, locked ? 'locked' : '');
      fields.disabled = !!(disabled || locked);
      fields.append(this.element('legend', instructions[q.type], q.type === 'SC' ? 'sr' : ''));
      card.append(fields);
      const entry = c.entry;
      this.answers(fields, q, c, entry && entry.answer, feedback);
      if (feedback) {
        const response = this.element('div', null, 'feedback ' + (feedback.correct ? 'right' : 'wrong'));
        response.append(this.element('strong', feedback.correct ? 'Верно' : 'Неверно'),
          this.element('p', 'Правильный ответ — ' + humanAnswer(feedback.correct_answer, q)));
        card.append(response);
      } else if ((entry && entry.answer) || locked) {
        const status = locked || entry.acknowledged ? 'Принято сервером' : m.storageProblem ? 'В памяти страницы' : 'Сохранено на устройстве';
        card.append(this.element('p', status, 'saved'));
      }
    } else card.append(h);
    this.controls(body, c, disabled, locked, feedback);
  }

  navigation(body, c, disabled) {
    const m = c.model;
    const nav = this.element('nav', null, 'nav');
    nav.setAttribute('aria-label', 'Перейти к вопросу');
    const grouped = m.questions.length > navGroupSize * 2;
    const start = grouped ? Math.floor(m.index / navGroupSize) * navGroupSize : 0;
    const end = grouped ? Math.min(start + navGroupSize, m.questions.length) : m.questions.length;
    if (grouped) {
      const form = this.element('form', null, 'jump');
      form.append(this.element('strong', 'Вопросы ' + (start + 1) + '–' + end));
      const label = this.element('label', 'К вопросу ');
      const number = this.element('input');
      number.type = 'number';
      number.min = '1';
      number.max = String(m.questions.length);
      number.required = true;
      number.disabled = !!disabled;
      number.dataset.focus = 'jump-number';
      number.value = this.jumpDraft || '';
      number.oninput = () => { this.jumpDraft = number.value; };
      label.append(number);
      const go = this.button('Перейти', 'jump', null, disabled);
      go.type = 'submit';
      form.append(label, go);
      form.onsubmit = event => {
        event.preventDefault();
        c.select(Number(number.value) - 1);
      };
      body.append(form);
    }
    for (let i = start; i < end; i++) {
      const item = m.questions[i];
      const result = c.immediate && c.feedback.get(item.id);
      const answered = c.isAnswered(item.id);
      const label = result ? (result.correct ? 'верно' : 'неверно') : c.locked.has(item.id) ? 'проверено' : answered ? 'есть ответ' : 'без ответа';
      const cls = result ? (result.correct ? 'right' : 'wrong') : answered ? 'selected' : '';
      const b = this.button(String(item.position), 'q' + i, () => c.select(i), disabled, cls);
      b.setAttribute('aria-label', 'Вопрос ' + item.position + ', ' + label);
      if (i === m.index) b.setAttribute('aria-current', 'step');
      nav.append(b);
    }
    body.append(nav);
  }

  controls(body, c, disabled, locked, feedback) {
    const m = c.model;
    const q = c.question;
    const controls = this.element('div', null, 'controls');
    const previous = this.element('div', null, 'action-group');
    const next = this.element('div', null, 'action-group');
    const hasNext = q && (c.forward || m.index < m.questions.length - 1);
    const hasAnswer = c.selectedAnswer;
    const advance = () => c.forward ? c.next() : c.select(m.index + 1);
    if (q && !c.forward && m.questions.length > 1) {
      previous.append(this.button('Назад', 'previous', () => c.select(m.index - 1), disabled || m.index === 0));
    }
    if (c.immediate && q && !feedback) {
      next.append(this.button(locked ? 'Показать проверку' : 'Проверить', 'submit', () => c.submit(), disabled || !hasAnswer, 'primary'));
    }
    if (hasNext) {
      if (c.immediate && locked) next.append(this.button('Далее', 'next', advance, disabled, 'primary'));
      if (!c.immediate) next.append(this.button('Ответить', 'next', advance, disabled || !hasAnswer, 'primary'));
      if (!hasAnswer && !locked && m.settings.allow_skip) next.append(this.button('Пропустить вопрос', 'skip', advance, disabled));
    }
    if (c.canFinish) {
      const primaryFinish = !hasNext && (!c.immediate || !q || locked);
      (primaryFinish ? next : previous).append(this.button('Завершить', 'finish', () => this.confirmFinish(), disabled, primaryFinish ? 'primary' : 'quiet'));
    }
    controls.append(previous, next);
    body.append(controls);
  }

  confirmFinish() {
    if (this.dialog || !this.controller.canFinish) return;
    const m = this.controller.model;
    const overlay = this.element('div', null, 'overlay');
    const panel = this.element('div', null, 'dialog card');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', 'exam-finish-title');
    panel.setAttribute('aria-describedby', 'exam-finish-detail');
    const h = this.element('h2', this.controller.immediate ? 'Завершить тренировку?' : 'Завершить попытку?');
    h.id = 'exam-finish-title';
    const count = m.settings.question_count - this.controller.answeredCount;
    const detail = this.element('p', (count > 0 ? 'Вопросов без ответа — ' + count + '. ' : '') + 'После завершения изменить ответы будет нельзя.');
    detail.id = 'exam-finish-detail';
    const cancel = this.button('Отмена', 'cancelFinish', () => this.closeDialog(true));
    const confirm = this.button('Завершить', 'confirmFinish', () => {
      this.closeDialog(true);
      this.controller.finish();
    }, false, 'primary');
    const actions = this.element('div', null, 'dialog-actions');
    actions.append(cancel, confirm);
    panel.append(h, detail, actions);
    overlay.append(panel);
    overlay.onkeydown = event => {
      if (event.key === 'Escape' || event.key === 'Esc') {
        event.preventDefault();
        event.stopPropagation();
        this.closeDialog(true);
      } else if (event.key === 'Tab') {
        event.preventDefault();
        (this.activeElement() === cancel ? confirm : cancel).focus();
      }
    };
    this.dialog = overlay;
    this.frame.append(overlay);
    cancel.focus();
    this.content.inert = true;
    this.content.setAttribute('aria-hidden', 'true');
  }
  closeDialog(restore) {
    if (!this.dialog) return;
    this.dialog.remove();
    this.dialog = null;
    this.content.inert = false;
    this.content.removeAttribute('aria-hidden');
    const opener = restore && this.content.querySelector('[data-focus=finish]');
    if (opener) opener.focus();
  }

  answers(fields, q, c, value, feedback) {
    if (q.type === 'SC' || q.type === 'MC') {
      q.options.forEach((item, i) => {
        const checked = hasOption(value, item.id);
        const right = feedback && hasOption(feedback.correct_answer, item.id);
        const wrong = feedback && !right && checked;
        const appearance = right ? 'right' : wrong ? 'wrong' : checked ? 'selected' : '';
        const label = this.element('label', null, 'choice ' + appearance);
        const input = this.element('input');
        input.type = q.type === 'SC' ? 'radio' : 'checkbox';
        input.name = 'answer';
        input.dataset.focus = 'option' + i;
        input.checked = checked;
        input.onchange = () => {
          if (q.type === 'SC') return c.edit({ option_id:item.id });
          const ids = new Set(value && value.option_ids);
          if (input.checked) ids.add(item.id); else ids.delete(item.id);
          if (ids.size) c.edit({ option_ids:Array.from(ids) });
          else {
            c.model.notice = 'Нужен хотя бы один вариант. Чтобы заменить выбор, сначала отметьте другой.';
            c.notify();
          }
        };
        const marker = this.element('span', right ? '✓' : wrong ? '×' : checked && q.type === 'MC' ? '✓' : '', 'marker');
        marker.setAttribute('aria-hidden', 'true');
        const content = this.element('span', item.text || 'Вариант ' + (i + 1), 'option-content');
        if (right || wrong) content.append(this.element('span', right ? ', правильный ответ' : ', выбранный неверный ответ', 'sr'));
        this.picture(content, item.image, 'Изображение варианта ' + (i + 1));
        label.append(input, marker, content);
        fields.append(label);
      });
    } else if (q.type === 'SO') {
      const order = value && value.order || q.options.map(o => o.id);
      order.forEach((id, i) => {
        const item = q.options.find(o => o.id === id);
        if (!item) return;
        const row = this.element('div', null, 'item');
        row.append(this.element('span', (i + 1) + '. ' + (item.text || 'Вариант')));
        this.picture(row, item.image, 'Изображение элемента ' + (i + 1));
        const controls = this.element('span', null, 'arrows');
        for (const step of [-1, 1]) {
          const b = this.button(step === -1 ? '↑' : '↓', 'move' + id + step, () => {
            const changed = order.slice();
            [changed[i], changed[i + step]] = [changed[i + step], changed[i]];
            c.edit({ order:changed });
          }, i + step < 0 || i + step >= order.length);
          b.setAttribute('aria-label', (step === -1 ? 'Поднять ' : 'Опустить ') + (item.text || 'элемент ' + (i + 1)));
          b.dataset.orderItem = id;
          controls.append(b);
        }
        row.append(controls);
        fields.append(row);
      });
      fields.append(this.button('Подтвердить порядок', 'order', () => c.edit({ order:order.slice() })));
    } else if (q.type === 'MT') {
      const pairs = value && value.pairs || q.left.map((o, i) => ({ left_id:o.id, right_id:q.right[i].id }));
      const illustrated = q.right.some(item => item.image);
      const rightLabel = (r, j) => illustrated ? 'Вариант ' + (j + 1) + (r.text ? ' — ' + r.text : '') : r.text || 'Вариант ' + (j + 1);
      if (illustrated) {
        const gallery = this.element('div', null, 'gallery');
        fields.append(this.element('h2', 'Варианты для сопоставления'), gallery);
        q.right.forEach((r, j) => {
          const figure = this.element('figure');
          figure.append(this.element('figcaption', rightLabel(r, j)));
          this.picture(figure, r.image, 'Изображение варианта справа ' + (j + 1));
          gallery.append(figure);
        });
      }
      q.left.forEach((item, i) => {
        const row = this.element('div', null, 'item');
        const pair = pairs.find(p => p.left_id === item.id);
        const current = pair && pair.right_id;
        row.append(this.element('span', item.text || 'Элемент ' + (i + 1)));
        this.picture(row, item.image, 'Изображение слева ' + (i + 1));
        const select = this.element('select');
        select.dataset.focus = 'pair' + i;
        select.setAttribute('aria-label', 'Соответствие для ' + (item.text || 'элемента ' + (i + 1)));
        q.right.forEach((r, j) => { const option = this.element('option', rightLabel(r, j)); option.value = r.id; select.append(option); });
        select.value = current;
        select.onchange = () => c.edit({ pairs:pairs.map(p => ({ left_id:p.left_id, right_id:
          p.left_id === item.id ? select.value : p.right_id === select.value ? current : p.right_id })) });
        row.append(select);
        fields.append(row);
      });
      fields.append(this.button('Подтвердить пары', 'pairs', () => c.edit({ pairs })));
    }
  }
  picture(parent, url, name) {
    if (!url) return;
    let href;
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:' || u.username || u.password || u.hash) return;
      href = u.href;
    } catch (error) { return; }
    const key = name + '\n' + href;
    let image = this.images.get(key);
    if (!image) {
      image = {holder:this.element('span', null, 'picture')};
      this.images.set(key, image);
      const load = attempt => {
        const img = this.element('img');
        image.img = img;
        img.alt = name;
        img.referrerPolicy = 'no-referrer';
        img.onerror = () => {
          if (this.images.get(key) !== image) return;
          if (attempt < 3) {
            image.timer = setTimeout(() => { if (this.images.get(key) === image) load(attempt + 1); }, (0.5 + Math.random()) * 500 * Math.pow(2, attempt));
          } else {
            const retry = this.button('Повторить', 'img' + key, () => load(0));
            retry.setAttribute('aria-label', 'Повторить загрузку: ' + name);
            replaceChildren(image.holder, this.element('span', 'Не удалось загрузить изображение. '), retry);
          }
        };
        img.src = href;
        replaceChildren(image.holder, img);
      };
      load(0);
    }
    parent.append(image.holder);
  }
  clearImages() {
    for (const image of this.images.values()) {
      clearTimeout(image.timer);
      image.img.onerror = null;
      image.img.removeAttribute('src');
    }
    this.images.clear();
  }
  result(body, c) {
    const r = c.model.result;
    if (!r) return;
    if (!r.available) {
      const message = c.model.settings.show_result === 'none' ? 'Площадка скрыла результат этой попытки.' : 'Результат пока недоступен для просмотра.';
      body.append(this.element('p', r.available_at ? 'Разбор будет доступен ' + new Date(r.available_at).toLocaleString('ru-RU') + '.' : message));
      if (c.model.settings.show_result === 'full') body.append(this.button('Проверить доступность разбора', 'review', () => c.command(() => c.showResult()), c.model.busy));
      return;
    }
    if (r.score) {
      if (r.score.grade != null) body.append(this.element('p', 'Оценка ' + r.score.grade.toLocaleString('ru-RU') + ' %', 'score'));
      if (r.score.correct != null && r.score.total != null) body.append(this.element('p', 'Верных ответов — ' + r.score.correct + ' из ' + r.score.total + '.'));
      if (r.score.unanswered != null) body.append(this.element('p', 'Без ответа — ' + r.score.unanswered + '.'));
    }
    if (r.review) r.review.forEach((entry, i) => {
      const block = this.element('section', null, 'review');
      const question = c.reviewQuestions.get(entry.question_id);
      block.append(this.element('h2', 'Вопрос ' + (question ? question.position : i + 1) + ' · ' + (question ? question.text : entry.question_id)),
        this.element('p', entry.correct ? 'Верно' : 'Неверно', entry.correct ? 'positive' : 'negative'),
        this.element('p', 'Ваш ответ — ' + humanAnswer(entry.user_answer, question)), this.element('p', 'Правильный ответ — ' + humanAnswer(entry.correct_answer, question)));
      body.append(block);
    });
  }
  destroy() {
    if (!this.root) return;
    clearInterval(this.interval);
    this.clearImages();
    this.closeDialog(false);
    replaceChildren(this.root);
    this.interval = this.clock = this.controller = null;
    this.root = this.frame = this.content = this.live = null;
  }
}

return { View };
})();

modules["widget"] = (() => {
const { Controller } = modules["controller"];
const { View } = modules["view"];

const mounted = new WeakMap();

// An about:blank document inherits the host origin, while keeping the widget's
// styles and the platform's styles in separate documents on pre-Shadow-DOM hosts.
function mountFrame(host, show) {
  const frame = host.ownerDocument.createElement('iframe');
  frame.title = 'Мероприятие участника';
  frame.style.cssText = 'display:block;width:100%;max-width:100%;height:1px;border:0;padding:0;margin:0';
  let observedBody;
  let release;
  function connect() {
    const doc = frame.contentDocument;
    if (!doc || !doc.body || doc.body === observedBody) return;
    if (release) release();
    observedBody = doc.body;
    doc.documentElement.lang = 'ru';
    doc.body.style.cssText = 'display:block;overflow:hidden;margin:0;padding:0';
    const win = doc.defaultView;
    let pending = 0;
    const measure = () => {
      pending = 0;
      const height = Math.ceil(doc.body.getBoundingClientRect().height) + 'px';
      if (frame.style.height !== height) frame.style.height = height;
    };
    const schedule = () => { if (!pending) pending = win.requestAnimationFrame(measure); };
    const observer = new MutationObserver(schedule);
    observer.observe(doc.body, {childList:true, subtree:true, characterData:true, attributes:true});
    win.addEventListener('resize', schedule);
    doc.addEventListener('load', schedule, true);
    release = () => {
      observer.disconnect();
      win.cancelAnimationFrame(pending);
      win.removeEventListener('resize', schedule);
      doc.removeEventListener('load', schedule, true);
    };
    show(doc.body);
    measure();
  }
  frame.addEventListener('load', connect);
  host.appendChild(frame);
  const remove = () => {
    frame.removeEventListener('load', connect);
    if (release) release();
    frame.remove();
  };
  try { connect(); } catch (error) { remove(); throw error; }
  return remove;
}

const ExamWidget = Object.freeze({
  mount(host, { token, apiBase = location.origin, expectedAttemptId, videoEnabled = false, autoStart } = {}) {
    if (!(host instanceof HTMLElement) || typeof token !== 'string' || !token) throw new TypeError('Для запуска нужны элемент и токен участника.');
    if (autoStart !== undefined && typeof autoStart !== 'boolean') throw new TypeError('Параметр autoStart должен быть логическим значением');
    const previous = mounted.get(host);
    if (previous) previous.unmount();
    let view, controller, remove;
    let closed = false;
    const handle = Object.freeze({
      unmount() {
        if (closed) return;
        closed = true;
        if (controller) controller.destroy();
        if (view) view.destroy();
        if (remove) remove();
        mounted.delete(host);
        controller = view = remove = host = null;
      }
    });
    try {
      let storage;
      try { storage = window.localStorage; } catch (error) { storage = null; }
      controller = new Controller({ document: host.ownerDocument, token, apiBase, expectedAttemptId, videoEnabled, autoStart, storage,
        render: () => { if (view) view.draw(controller); } });
      token = null;
      const show = root => {
        if (view) view.destroy();
        view = new View(root);
        view.draw(controller);
      };
      const shell = host.ownerDocument.createElement('div');
      if (typeof shell.attachShadow === 'function') {
        const root = shell.attachShadow({mode:'open'});
        host.appendChild(shell);
        remove = () => shell.remove();
        show(root);
      } else remove = mountFrame(host, show);
      mounted.set(host, handle);
      void controller.open();
    } catch (error) {
      handle.unmount();
      throw error;
    }
    return handle;
  }
});

return { ExamWidget };
})();

modules["launch"] = (() => {
const { ExamWidget } = modules["widget"];
const { createApi } = modules["http"];
const { createLifetime, replaceChildren } = modules["platform"];

async function launch() {
  const host = document.getElementById('exam');
  const locationUrl = new URL(location.href);
  const match = /^\/testing\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/?$/i.exec(locationUrl.pathname);
  const attempt = match && match[1].toLowerCase();
  const code = locationUrl.searchParams.get('code');
  locationUrl.searchParams.delete('code');
  history.replaceState(history.state, '', locationUrl.pathname + locationUrl.search + locationUrl.hash);
  const failure = () => {
    const title = document.createElement('h1');
    title.textContent = 'Вернитесь на площадку';
    const text = document.createElement('p');
    text.textContent = 'Для входа нужна новая ссылка на эту же попытку. Сохранённые на устройстве ответы восстановятся после входа.';
    replaceChildren(host, title, text);
  };
  if (!attempt || !code) return failure();
  const meta = document.querySelector('meta[name="exam-api"]');
  const apiBase = (meta && meta.content) || location.origin;
  let instance;
  const life = createLifetime();
  window.addEventListener('pagehide', function hide() {
    window.removeEventListener('pagehide', hide);
    life.abort();
    if (instance) instance.unmount();
    window.addEventListener('pageshow', function restore(event) {
      window.removeEventListener('pageshow', restore);
      if (event.persisted) failure();
    });
  });
  try {
    const api = createApi({ baseUrl:apiBase, signal:life.signal });
    const { token } = await api.request('POST', '/launch', { launch_code:code });
    if (!life.signal.aborted) instance = ExamWidget.mount(host, { token, apiBase, expectedAttemptId:attempt });
  } catch (error) { if (!life.signal.aborted) failure(); }
}

return { launch };
})();

if (document.currentScript && document.currentScript.hasAttribute("data-exam-launch")) {
  void modules.launch.launch();
} else {
  window.ExamWidget = modules.widget.ExamWidget;
}
})();
