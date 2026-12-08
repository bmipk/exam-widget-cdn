import { ExamWidget } from './widget.291e6e151412e160.js';
import { createApi } from './http.a066eab4d7a755e5.js';
import { createLifetime, replaceChildren } from './platform.7164f9a79472b556.js';

export async function launch() {
  const host = document.getElementById('exam');
  const locationUrl = new URL(location.href);
  const match = /^\/testing\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/?$/i.exec(locationUrl.pathname);
  const attempt = match && match[1].toLowerCase();
  const code = locationUrl.searchParams.get('code');
  locationUrl.searchParams.delete('code');
  history.replaceState(history.state, '', locationUrl.pathname + locationUrl.search + locationUrl.hash);
  const failure = () => {
    const title = document.createElement('h1');
    title.textContent = 'Вернитесь на площадку';
    const text = document.createElement('p');
    text.textContent = 'Для входа нужна новая ссылка на эту же попытку. Сохранённые на устройстве ответы восстановятся после входа.';
    replaceChildren(host, title, text);
  };
  if (!attempt || !code) return failure();
  const meta = document.querySelector('meta[name="exam-api"]');
  const apiBase = (meta && meta.content) || location.origin;
  let instance;
  const life = createLifetime();
  window.addEventListener('pagehide', function hide() {
    window.removeEventListener('pagehide', hide);
    life.abort();
    if (instance) instance.unmount();
    window.addEventListener('pageshow', function restore(event) {
      window.removeEventListener('pageshow', restore);
      if (event.persisted) failure();
    });
  });
  try {
    const api = createApi({ baseUrl:apiBase, signal:life.signal });
    const { token } = await api.request('POST', '/launch', { launch_code:code });
    if (!life.signal.aborted) instance = ExamWidget.mount(host, { token, apiBase, expectedAttemptId:attempt });
  } catch (error) { if (!life.signal.aborted) failure(); }
}
