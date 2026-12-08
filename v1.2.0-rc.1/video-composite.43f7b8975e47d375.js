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
export function createVideoComposite({ screen, camera, onError = () => {} }) {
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
