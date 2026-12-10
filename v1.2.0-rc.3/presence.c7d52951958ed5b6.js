import { randomUUID } from './platform.7164f9a79472b556.js'
import { rejectedCommand } from './core.663ef46800fb05f1.js'

// A failed camera batch stays at the head of the queue with its original UUID,
// times and order. The HTTP transport owns network/429/503 retries.
export class Presence {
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
