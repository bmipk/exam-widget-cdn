import { ApiError, rejectedCommand, retryDelay } from './core.663ef46800fb05f1.js';
import { createVideoIntake } from './video.ed3db595abe48e39.js';
import { randomUUID, runtime } from './platform.7164f9a79472b556.js';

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

export function createVideoQueue({ issue, fetchImpl = runtime.fetch.bind(runtime),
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
