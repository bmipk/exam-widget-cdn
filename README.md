# Exam Widget · 1.2.0-rc.4

Готовая браузерная сборка для пробной интеграции. Выберите один способ подключения.

## Обновление без пересборки сайта

Добавьте на страницу контейнер и загрузчик.

```html
<div id="exam"></div>
<script src="https://cdn.jsdelivr.net/gh/bmipk/exam-widget-cdn@main/loader.js"></script>
```

В модуле страницы после получения данных от сервера площадки запустите попытку.

```js
const host = document.getElementById('exam');
const exam = await window.ExamWidget.mount(host, {
  token, expectedAttemptId: attempt_id, apiBase: apiOrigin, channel: 'preview'
});
// При удалении компонента вызовите exam.unmount().
```

С версии 1.2.0-rc.4 в параметры `mount` можно передать `autoStart: true` для старта сразу после открытия окна и обязательных проверок или `autoStart: false` для старта по кнопке. Без флага виджет начинает автоматически при переходе из ожидания, а при входе в уже открытое окно показывает «Начать».

Канал `preview` предназначен для тестирования. По умолчанию используется `stable`, который станет доступен после первого стабильного выпуска. В рамках одного профиля браузера и origin площадки повторный вход с тем же UUID попытки сохраняет выбранную версию, пока доступны данные сайта. При строгой CSP разрешите `https://cdn.jsdelivr.net` в `script-src`, а в `connect-src` добавьте `https://raw.githubusercontent.com`, `https://cdn.jsdelivr.net` и origin API.

## npm из GitHub

```sh
npm install "git+https://github.com/bmipk/exam-widget-cdn.git#v1.2.0-rc.4"
```

В модуле своего приложения со сборщиком используйте `import { ExamWidget } from '@bmipk/exam-widget';`. Сохраните package-lock.json и используйте npm ci в CI. Пакет распространяется через GitHub.

## jsDelivr без сборщика

В модуле страницы используйте следующий импорт.

```js
import { ExamWidget } from 'https://cdn.jsdelivr.net/gh/bmipk/exam-widget-cdn@v1.2.0-rc.4/v1.2.0-rc.4/widget.787ddc7250ae317e.js';
```

## Запуск при прямом импорте без загрузчика

Добавьте на страницу `<div id="exam"></div>`. В том же модуле определите функцию и вызовите её после получения данных с сервера площадки.

```js
export function startExam({ token, attempt_id }, apiOrigin) {
  if (!token || !attempt_id) throw new Error('Нет данных попытки');
  return ExamWidget.mount(document.getElementById('exam'), {
    token, expectedAttemptId: attempt_id, apiBase: apiOrigin, videoEnabled: false
  });
}
```

Сервер площадки проверяет права участника и выдаёт краткоживущий токен для его попытки с Cache-Control: no-store. Храните токен в памяти. Не помещайте его в ссылку, логи и статику. apiOrigin задаётся доверенной конфигурацией сайта. При разных origin разрешите доступ сайта в CORS API. Перед удалением компонента вызовите `unmount()` у возвращённого объекта. Для проверки используйте синтетическую попытку без обязательного видео.
