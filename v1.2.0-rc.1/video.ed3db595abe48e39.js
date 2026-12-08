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
export function createVideoIntake(enqueue, makeRoom = () => 10, onDrop = () => {}) {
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
export function createVideoRecorder({ stream, startedAt, serverTime, enqueue,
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
