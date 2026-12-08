// Keep compatibility local to the widget. The embedding page owns its globals.
export const runtime = typeof window === 'undefined' ? globalThis : window;

export function randomUUID() {
  const crypto = runtime.crypto;
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, n => ('0' + n.toString(16)).slice(-2)).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function abortError() {
  return new DOMException('Запрос отменён', 'AbortError');
}

export function checkAbort(signal) {
  if (signal && signal.aborted) throw signal.reason || abortError();
}

export function createLifetime() {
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

export function listen(target, type, listener, signal) {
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

export function replaceChildren(parent, ...nodes) {
  if (parent.replaceChildren) parent.replaceChildren(...nodes);
  else {
    parent.textContent = '';
    parent.append(...nodes);
  }
}
