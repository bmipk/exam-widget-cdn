# Exam Widget · 1.2.0-rc.1

Готовая браузерная сборка для пробной интеграции. Выберите один способ подключения.

## npm из GitHub

```sh
npm install "git+https://github.com/bmipk/exam-widget-cdn.git#v1.2.0-rc.1"
```

В модуле своего приложения со сборщиком используйте `import { ExamWidget } from '@bmipk/exam-widget';`. Сохраните package-lock.json и используйте npm ci в CI. Пакет распространяется через GitHub.

## jsDelivr без сборщика

В модуле страницы используйте следующий импорт.

```js
import { ExamWidget } from 'https://cdn.jsdelivr.net/gh/bmipk/exam-widget-cdn@v1.2.0-rc.1/v1.2.0-rc.1/widget.291e6e151412e160.js';
```

## Запуск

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
