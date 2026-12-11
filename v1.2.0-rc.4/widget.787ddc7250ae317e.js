import { Controller } from './controller.1eceb48210eaea00.js';
import { View } from './view.b7792d6961efb1d7.js';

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

export const ExamWidget = Object.freeze({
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
