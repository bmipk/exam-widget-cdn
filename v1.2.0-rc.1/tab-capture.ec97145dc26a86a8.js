import { randomUUID, runtime, checkAbort } from './platform.7164f9a79472b556.js';

// Capture Handle belongs to the top-level page. Only one widget may own it.
let owner;

export function tabSupported() {
  const devices = runtime.navigator && runtime.navigator.mediaDevices;
  return runtime.isSecureContext && runtime.top === runtime && !!devices &&
    typeof devices.getDisplayMedia === 'function' && typeof devices.setCaptureHandleConfig === 'function' &&
    typeof runtime.HTMLCanvasElement === 'function' && typeof runtime.HTMLCanvasElement.prototype.captureStream === 'function' &&
    typeof runtime.MediaStreamTrack === 'function' && typeof runtime.MediaStreamTrack.prototype.getCaptureHandle === 'function';
}

export async function captureTab(signal, onLost) {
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
