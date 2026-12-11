// Classic entry point for modern browsers. Only immutable, versioned URLs supply modules.
(() => {
  'use strict';
  const channels = 'https://raw.githubusercontent.com/bmipk/exam-widget-cdn/channels-v1/';
  const cdn = 'https://cdn.jsdelivr.net/gh/bmipk/exam-widget-cdn@';
  const hosts = new WeakMap();

  function validate(version, channel) {
    if (typeof version !== 'string' || !/^1\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-rc\.[1-9]\d*)?$/.test(version) ||
        (channel === 'stable' && version.includes('-'))) {
      throw new Error('Недопустимая версия виджета для этого канала');
    }
    return version;
  }

  async function json(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, {
        cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        signal: controller.signal
      });
      if (!response.ok) throw new Error('Не удалось получить версию виджета (HTTP ' + response.status + ')');
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function load(version) {
    const base = cdn + 'v' + version + '/v' + version + '/';
    const manifest = await json(base + 'manifest.json');
    if (manifest.version !== version || typeof manifest.widget !== 'string' ||
        !/^\.\/widget\.[a-f0-9]{16}\.js$/.test(manifest.widget) ||
        !/^[a-f0-9]{64}$/.test(manifest.revision)) throw new Error('Повреждён манифест виджета');
    const { ExamWidget } = await import(base + manifest.widget.slice(2));
    if (typeof ExamWidget?.mount !== 'function') throw new Error('Модуль виджета недоступен');
    return ExamWidget;
  }

  async function mount(host, options = {}) {
    const { token, expectedAttemptId, apiBase = location.origin, channel = 'stable',
      version: requested, videoEnabled = false, autoStart } = options;
    if (!(host instanceof HTMLElement) || typeof token !== 'string' || !token ||
        typeof expectedAttemptId !== 'string' ||
        !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(expectedAttemptId)) {
      throw new TypeError('Для запуска нужны элемент, токен и UUID попытки');
    }
    if (!['stable', 'preview'].includes(channel)) throw new TypeError('Неизвестный канал виджета');
    if (autoStart !== undefined && typeof autoStart !== 'boolean') {
      throw new TypeError('Параметр autoStart должен быть логическим значением');
    }
    if (requested !== undefined) validate(requested, channel);
    const api = new URL(apiBase);
    if ((api.protocol !== 'https:' && !(api.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(api.hostname))) || api.username || api.password ||
        api.search || api.hash || !['/', '/v1/attempt', '/v1/attempt/'].includes(api.pathname)) {
      throw new TypeError('Укажите HTTPS-адрес участницкого API');
    }
    if (!navigator.locks || !crypto.subtle) throw new Error('Для закрепления версии нужны HTTPS и Web Locks');
    const previous = hosts.get(host);
    const state = { active: previous?.active };
    hosts.set(host, state);
    const scope = new TextEncoder().encode(api.origin + '/' + expectedAttemptId.toLowerCase());
    const digest = await crypto.subtle.digest('SHA-256', scope);
    const key = 'exam-widget:release:v1:' + btoa(String.fromCharCode(...new Uint8Array(digest)));

    // Serialize the first successful mount across tabs. A failed load must not create a pin.
    return navigator.locks.request(key, async () => {
      const pinned = localStorage.getItem(key);
      if (pinned !== null && requested !== undefined && pinned !== requested) {
        throw new Error('Попытка уже закреплена за другой версией виджета');
      }
      // Use a shared per-minute URL so a cached response cannot mask a rollback indefinitely.
      const url = channels + channel + '.json?minute=' + Math.floor(Date.now() / 60000);
      const version = validate(pinned ?? requested ?? (await json(url)).version, channel);
      const widget = await load(version);
      if (hosts.get(host) !== state) throw new DOMException('Запуск заменён', 'AbortError');
      if (pinned === null) localStorage.setItem(key, version);
      let instance;
      try {
        state.active?.unmount();
        const mountOptions = { token, expectedAttemptId, apiBase: api.origin, videoEnabled };
        if (autoStart !== undefined) mountOptions.autoStart = autoStart;
        instance = widget.mount(host, mountOptions);
      } catch (error) {
        if (pinned === null) localStorage.removeItem(key);
        throw error;
      }
      const handle = Object.freeze({ version, unmount() {
        instance.unmount();
        if (hosts.get(host) === state) hosts.delete(host);
      } });
      state.active = handle;
      return handle;
    });
  }

  if (window.ExamWidget) throw new Error('Виджет уже подключён');
  window.ExamWidget = Object.freeze({ mount });
})();
