import { runtime } from './platform.7164f9a79472b556.js';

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

export function createVideoStore({ origin, attemptId, now = Date.now, onWarning = () => {} }) {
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
