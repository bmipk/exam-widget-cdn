import { AnswerJournal, ServerClock, questionPath, rejectedCommand } from './core.663ef46800fb05f1.js';
import { ApiError, createApi } from './http.c723a44c57211dec.js';
import { createVideoQueue } from './video-queue.d7e8f91c8307cacc.js';
import { createVideoStore } from './video-store.3ee314a6d93ee853.js';
import { createVideoRecorder } from './video.ed3db595abe48e39.js';
import { captureTab, tabSupported } from './tab-capture.ec97145dc26a86a8.js';
import { createVideoComposite } from './video-composite.43f7b8975e47d375.js';
import { Presence } from './presence.c7d52951958ed5b6.js';
import { checkAbort, createLifetime, listen, randomUUID, runtime } from './platform.7164f9a79472b556.js';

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

export function projectResult(policy, value) {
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

export class Controller {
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
