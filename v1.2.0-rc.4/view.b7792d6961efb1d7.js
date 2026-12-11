import { styles } from './style.cddad8acf7a15c3c.js';
import { replaceChildren } from './platform.7164f9a79472b556.js';

const typeNames = { SC:'Одиночный выбор', MC:'Множественный выбор', SO:'Порядок элементов', MT:'Сопоставление' };
const instructions = { SC:'Выберите один ответ', MC:'Выберите один или несколько ответов', SO:'Расставьте варианты по порядку', MT:'Сопоставьте элементы' };
const navGroupSize = 20;

function humanAnswer(value, question) {
  function label(items, id) {
    const index = items ? items.findIndex(item => item.id === id) : -1;
    return index === -1 ? id : items[index].text || 'Вариант ' + (index + 1);
  }
  if (!value) return 'Без ответа';
  if (value.pairs) return value.pairs.map(pair =>
    label(question && question.left, pair.left_id) + ' — ' + label(question && question.right, pair.right_id)).join(', ');
  const ids = value.order || value.option_ids || (value.option_id ? [value.option_id] : []);
  return ids.map(id => label(question && question.options, id)).join(value.order ? ' → ' : ', ') || 'Без ответа';
}

function hasOption(value, id) {
  return !!value && (value.option_id === id || (Array.isArray(value.option_ids) && value.option_ids.indexOf(id) !== -1));
}

function formatTime(ms) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  const pad = value => ('0' + value).slice(-2);
  const minutes = Math.floor(seconds / 60);
  return (minutes >= 60 ? Math.floor(minutes / 60) + ':' + pad(minutes % 60) : String(minutes)) + ':' + pad(seconds % 60);
}

export class View {
  constructor(root) {
    this.root = root;
    this.images = new Map();
    this.frame = this.element('section', null, 'widget');
    this.frame.lang = 'ru';
    this.frame.setAttribute('aria-label', 'Тестирование');
    this.content = this.element('div');
    this.live = this.element('div', '', 'sr');
    this.live.setAttribute('role', 'status');
    this.live.setAttribute('aria-live', 'polite');
    this.live.setAttribute('aria-atomic', 'true');
    this.frame.append(this.content, this.live);
    replaceChildren(root, this.element('style', styles), this.frame);
  }

  element(tag, text, cls) {
    const node = this.root.ownerDocument.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  button(text, key, action, disabled, cls) {
    const node = this.element('button', text, cls);
    node.type = 'button';
    node.dataset.focus = key;
    node.disabled = !!disabled;
    node.onclick = action;
    return node;
  }
  activeElement() {
    const active = this.root.activeElement || this.root.ownerDocument.activeElement;
    return this.frame.contains(active) ? active : null;
  }
  timer(parent, label) {
    const block = this.element('div', null, 'clock');
    this.clock = this.element('span', '', 'time');
    this.clock.setAttribute('role', 'timer');
    this.clock.setAttribute('aria-label', label);
    block.append(this.element('span', label, 'eyebrow'), this.clock);
    parent.append(block);
  }
  tick() {
    const ms = this.controller.remaining();
    if (!Number.isFinite(ms)) return;
    const text = formatTime(ms);
    if (this.clock.textContent !== text) this.clock.textContent = text;
    this.clock.classList.toggle('urgent', ms <= 60000);
  }

  draw(controller) {
    this.controller = controller;
    const m = controller.model;
    const active = this.activeElement();
    const oldFocus = active && active.dataset.focus;
    const oldItem = active && active.dataset.orderItem;
    const oldNav = this.content.querySelector('.nav');
    const scroll = oldNav ? oldNav.scrollTop : 0;
    const key = m.phase + '/' + (controller.question ? controller.question.id : '');
    const moved = this.key != null && key !== this.key;
    if (moved) {
      this.clearImages();
      this.jumpDraft = '';
    }
    this.key = key;
    this.clock = null;

    const needsVideo = m.settings.video_fixation && ['ready','waiting','in_progress'].includes(m.phase) && !controller.videoReady;
    const connectionLost = m.settings.video_fixation && (m.offline || m.reconnecting);
    const showingQuestions = m.phase === 'in_progress' && !needsVideo && !connectionLost && (controller.question || m.done);
    const mode = controller.immediate ? 'Тренировка' : '';
    const automatic = controller.autoStart === true;
    const titles = { loading:'Открываем попытку', checking:'Проверяем состояние', waiting:'Ожидание начала',
      ready:automatic ? (m.notice || m.offline || m.reconnecting ? 'Начало попытки' : 'Начинаем попытку') : 'Можно начинать',
      conflict:'Попытка открыта в другом окне', on_hold:'Технические работы', invalid:'Вернитесь на площадку',
      in_progress:connectionLost ? 'Нет связи с сервером' : m.done ? 'Вопросы закончились' : 'Открываем вопросы',
      expired:'Время вышло', finished:controller.immediate ? 'Тренировка завершена' : 'Попытка завершена' };
    const needTab = controller.tabMode && !controller.tabReady;
    const retryRecording = needsVideo && controller.tabMode && controller.cameraReady;
    const videoTitle = needTab ? 'Покажите вкладку экзамена' : retryRecording ? 'Запись прервана' : 'Требуется камера';
    const h = this.element('h1', needsVideo ? (controller.cameraSupported ? videoTitle : 'Видеозапись недоступна') :
      showingQuestions && controller.question ? controller.question.text : titles[m.phase] || 'Вопросы закончились');
    h.tabIndex = -1;
    h.dataset.focus = 'heading';
    const body = this.element('div', null, showingQuestions ? 'session' : 'state card');
    if (showingQuestions) this.exam(body, h, controller, mode);
    else {
      if (mode) body.append(this.element('div', mode, 'kicker'));
      body.append(h);
      if (m.phase === 'waiting' && (!needsVideo || controller.cameraSupported)) this.timer(body, 'До начала');
      if (m.phase === 'conflict') {
        body.append(this.element('p', 'Если вы продолжите здесь, другое окно утратит доступ к прохождению.'));
        body.append(this.button('Продолжить здесь', 'take', () => controller.take(), m.busy, 'primary'));
      }
      if (needsVideo) {
        if (controller.tabMode && controller.recorder && !controller.cameraReady) {
          body.append(this.element('p', needTab ? 'Камера продолжает запись.' : 'Запись вкладки продолжается.'));
        }
        if (controller.cameraSupported) {
          if (needTab) {
            body.append(this.element('p', 'В открывшемся окне выберите «Эта вкладка» и нажмите «Поделиться».' +
              (controller.cameraLive ? '' : ' Затем разрешите доступ к камере.')));
            body.append(this.element('p', 'Записываем вкладку экзамена и камеру без звука. ' +
              (m.phase === 'in_progress' ? 'Время идёт.' : 'Запись начнётся при старте.')));
            body.append(this.button(controller.cameraLive ? 'Вернуть вкладку' : 'Включить вкладку и камеру',
              'enable-camera', () => controller.enableCamera(), m.busy, 'primary'));
          } else if (retryRecording) {
            body.append(this.element('p', 'Вкладка и камера подключены. Время идёт.'));
            body.append(this.button('Возобновить запись', 'enable-camera', () => controller.enableCamera(), m.busy, 'primary'));
          } else {
            body.append(this.element('p', controller.recoveringCamera
              ? 'Камера отключена. Подключите её снова, запись возобновится автоматически. Время идёт.'
              : m.phase === 'in_progress'
              ? 'Для продолжения включите камеру. Время идёт.'
              : 'Для этой попытки нужна видеозапись без звука. Запись начнётся при старте.'));
            body.append(this.button(controller.recoveringCamera ? 'Включить вручную' : 'Включить камеру',
              'enable-camera', () => controller.enableCamera(), m.busy, 'primary'));
          }
        } else {
          body.append(this.element('p', controller.videoEnabled
            ? 'Для записи нужен браузер с поддержкой камеры и WebM. Откройте попытку в совместимом браузере.'
            : 'Для этой попытки обязательна видеозапись. Сервис загрузки видеозаписей пока недоступен.'));
        }
        if (m.phase === 'in_progress' && m.hasTimeLimit) this.timer(body, 'Осталось');
        if (m.phase !== 'in_progress' && !automatic) body.append(this.button('Начать', 'start', null, true));
      } else if (m.phase === 'in_progress' && connectionLost) {
        body.append(this.element('p', 'Видеозапись продолжается. Вопросы вернутся после восстановления связи.'));
        if (m.hasTimeLimit) this.timer(body, 'Осталось');
      } else if (m.phase === 'ready') {
        body.append(this.element('p', 'Вопросов в попытке — ' + m.settings.question_count +
          (m.settings.time_limit_seconds ? '. Время на прохождение — ' + Math.ceil(m.settings.time_limit_seconds / 60) + ' мин.' : '.')));
        if (!automatic) body.append(this.button('Начать', 'start', () => controller.start(), m.busy || m.offline, 'primary'));
      }
      if (m.phase === 'on_hold') body.append(this.element('p', m.storageProblem ? 'Черновики находятся в памяти. Оставьте окно открытым.' : 'Ваши ответы сохранены. Здесь появится продолжение после восстановления сервиса.'));
      if (m.phase === 'expired') body.append(this.element('p', 'Ввод завершён. Ожидаем подтверждения сервера.'));
      if (m.phase === 'finished') {
        if (m.delivery === 'pending') body.append(this.element('p', 'Отправляем видео. Пожалуйста, оставьте вкладку открытой.', 'notice'));
        if (m.delivery === 'sent') body.append(this.element('p', 'Отправка видео завершена.'));
        if (m.delivery === 'incomplete') body.append(this.element('p', 'Не удалось отправить всё видео. Сообщите организатору.', 'notice'));
        if (m.delivery === 'unconfirmed') body.append(this.element('p', 'На устройстве остались фрагменты без подтверждения отправки. Если исходная вкладка ещё открыта, дождитесь отправки в ней. Иначе сообщите организатору.', 'notice'));
        this.result(body, controller);
      }
    }
    if (m.videoStorageProblem && (m.phase === 'in_progress' || m.delivery === 'pending')) {
      body.append(this.element('p', 'На устройстве мало места или браузер ограничил сохранение видео. Оставьте вкладку открытой до окончания отправки.', 'notice'));
    }
    if (m.storageProblem) body.append(this.element('p', 'Сохранение на устройстве недоступно. Оставьте окно открытым до подтверждения сервером.', 'notice'));
    let message = m.notice;
    if (m.offline || m.reconnecting) message = 'Связь прервана. Ожидаем восстановления соединения.';
    if (message) {
      body.append(this.element('p', message, 'notice'));
      if (m.notice && !needsVideo && !['invalid','conflict'].includes(m.phase) && !m.offline && !m.reconnecting) {
        body.append(this.button('Обновить состояние', 'refresh', () => controller.open(), m.busy));
      }
    }
    replaceChildren(this.content, body);
    if (this.clock) {
      this.tick();
      if (this.interval == null) this.interval = setInterval(() => this.tick(), 500);
    } else {
      clearInterval(this.interval);
      this.interval = null;
    }

    const nav = body.querySelector('.nav');
    if (nav) nav.scrollTop = scroll;
    if (this.dialog && (!showingQuestions || !controller.canFinish || m.offline || m.reconnecting)) this.closeDialog(false);
    if (this.dialog) return;
    const status = body.querySelector('.feedback') || body.querySelector('.saved');
    const announcement = message || (status ? status.textContent : h.textContent);
    if (this.live.textContent !== announcement) this.live.textContent = announcement;
    if (active) {
      const nodes = Array.from(body.querySelectorAll('[data-focus]'));
      let target = !moved && nodes.find(node => node.dataset.focus === oldFocus && !node.matches(':disabled'));
      if (!target && !moved && oldItem) target = nodes.find(node => node.dataset.orderItem === oldItem && !node.matches(':disabled'));
      (target || h).focus({ preventScroll:!moved });
    }
  }

  exam(body, h, c, mode) {
    const m = c.model;
    const q = c.question;
    const total = m.settings.question_count;
    const disabled = m.busy || m.offline || m.reconnecting;
    const locked = q && c.locked.has(q.id);
    const feedback = q && c.immediate && c.feedback.get(q.id);
    const summary = this.element('header', null, 'summary' + (m.hasTimeLimit ? ' timed card' : ''));
    const position = q ? 'Вопрос ' + q.position + ' из ' + total : 'Все вопросы пройдены';
    if (m.hasTimeLimit) this.timer(summary, 'Осталось времени');
    const progress = this.element('div', null, 'progress-info');
    if (mode && m.hasTimeLimit) progress.append(this.element('span', mode, 'mode-label'));
    progress.append(this.element('strong', (!m.hasTimeLimit && mode ? mode + ' · ' : '') + position, 'position'));
    if (!c.immediate) progress.append(this.element('span', 'Отвечено: ' + c.answeredCount + ' из ' + total, 'count'));
    summary.append(progress);
    if (c.immediate) {
      const totals = this.element('div', null, 'tallies');
      let correct = 0;
      for (const result of c.feedback.values()) if (result.correct) correct++;
      totals.append(this.element('span', 'Верно: ' + correct, 'positive'), this.element('span', 'Неверно: ' + (c.feedback.size - correct), 'negative'));
      if (c.locked.size > c.feedback.size) totals.append(this.element('span', 'Проверено ранее: ' + (c.locked.size - c.feedback.size), 'count'));
      summary.append(totals);
    }
    body.append(summary);
    if (c.immediate && total > 0) {
      const bar = this.element('progress');
      bar.setAttribute('aria-label', 'Проверенные ответы');
      bar.max = total;
      bar.value = c.locked.size;
      body.append(bar);
    }
    if (!c.forward && m.questions.length) this.navigation(body, c, disabled);
    const card = this.element('section', null, 'card question');
    body.append(card);
    if (q) {
      card.append(this.element('p', typeNames[q.type], 'kicker'), h);
      this.picture(card, q.image, 'Изображение к вопросу');
      const fields = this.element('fieldset', null, locked ? 'locked' : '');
      fields.disabled = !!(disabled || locked);
      fields.append(this.element('legend', instructions[q.type], q.type === 'SC' ? 'sr' : ''));
      card.append(fields);
      const entry = c.entry;
      this.answers(fields, q, c, entry && entry.answer, feedback);
      if (feedback) {
        const response = this.element('div', null, 'feedback ' + (feedback.correct ? 'right' : 'wrong'));
        response.append(this.element('strong', feedback.correct ? 'Верно' : 'Неверно'),
          this.element('p', 'Правильный ответ — ' + humanAnswer(feedback.correct_answer, q)));
        card.append(response);
      } else if ((entry && entry.answer) || locked) {
        const status = locked || entry.acknowledged ? 'Принято сервером' : m.storageProblem ? 'В памяти страницы' : 'Сохранено на устройстве';
        card.append(this.element('p', status, 'saved'));
      }
    } else card.append(h);
    this.controls(body, c, disabled, locked, feedback);
  }

  navigation(body, c, disabled) {
    const m = c.model;
    const nav = this.element('nav', null, 'nav');
    nav.setAttribute('aria-label', 'Перейти к вопросу');
    const grouped = m.questions.length > navGroupSize * 2;
    const start = grouped ? Math.floor(m.index / navGroupSize) * navGroupSize : 0;
    const end = grouped ? Math.min(start + navGroupSize, m.questions.length) : m.questions.length;
    if (grouped) {
      const form = this.element('form', null, 'jump');
      form.append(this.element('strong', 'Вопросы ' + (start + 1) + '–' + end));
      const label = this.element('label', 'К вопросу ');
      const number = this.element('input');
      number.type = 'number';
      number.min = '1';
      number.max = String(m.questions.length);
      number.required = true;
      number.disabled = !!disabled;
      number.dataset.focus = 'jump-number';
      number.value = this.jumpDraft || '';
      number.oninput = () => { this.jumpDraft = number.value; };
      label.append(number);
      const go = this.button('Перейти', 'jump', null, disabled);
      go.type = 'submit';
      form.append(label, go);
      form.onsubmit = event => {
        event.preventDefault();
        c.select(Number(number.value) - 1);
      };
      body.append(form);
    }
    for (let i = start; i < end; i++) {
      const item = m.questions[i];
      const result = c.immediate && c.feedback.get(item.id);
      const answered = c.isAnswered(item.id);
      const label = result ? (result.correct ? 'верно' : 'неверно') : c.locked.has(item.id) ? 'проверено' : answered ? 'есть ответ' : 'без ответа';
      const cls = result ? (result.correct ? 'right' : 'wrong') : answered ? 'selected' : '';
      const b = this.button(String(item.position), 'q' + i, () => c.select(i), disabled, cls);
      b.setAttribute('aria-label', 'Вопрос ' + item.position + ', ' + label);
      if (i === m.index) b.setAttribute('aria-current', 'step');
      nav.append(b);
    }
    body.append(nav);
  }

  controls(body, c, disabled, locked, feedback) {
    const m = c.model;
    const q = c.question;
    const controls = this.element('div', null, 'controls');
    const previous = this.element('div', null, 'action-group');
    const next = this.element('div', null, 'action-group');
    const hasNext = q && (c.forward || m.index < m.questions.length - 1);
    const hasAnswer = c.selectedAnswer;
    const advance = () => c.forward ? c.next() : c.select(m.index + 1);
    if (q && !c.forward && m.questions.length > 1) {
      previous.append(this.button('Назад', 'previous', () => c.select(m.index - 1), disabled || m.index === 0));
    }
    if (c.immediate && q && !feedback) {
      next.append(this.button(locked ? 'Показать проверку' : 'Проверить', 'submit', () => c.submit(), disabled || !hasAnswer, 'primary'));
    }
    if (hasNext) {
      if (c.immediate && locked) next.append(this.button('Далее', 'next', advance, disabled, 'primary'));
      if (!c.immediate) next.append(this.button('Ответить', 'next', advance, disabled || !hasAnswer, 'primary'));
      if (!hasAnswer && !locked && m.settings.allow_skip) next.append(this.button('Пропустить вопрос', 'skip', advance, disabled));
    }
    if (c.canFinish) {
      const primaryFinish = !hasNext && (!c.immediate || !q || locked);
      (primaryFinish ? next : previous).append(this.button('Завершить', 'finish', () => this.confirmFinish(), disabled, primaryFinish ? 'primary' : 'quiet'));
    }
    controls.append(previous, next);
    body.append(controls);
  }

  confirmFinish() {
    if (this.dialog || !this.controller.canFinish) return;
    const m = this.controller.model;
    const overlay = this.element('div', null, 'overlay');
    const panel = this.element('div', null, 'dialog card');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', 'exam-finish-title');
    panel.setAttribute('aria-describedby', 'exam-finish-detail');
    const h = this.element('h2', this.controller.immediate ? 'Завершить тренировку?' : 'Завершить попытку?');
    h.id = 'exam-finish-title';
    const count = m.settings.question_count - this.controller.answeredCount;
    const detail = this.element('p', (count > 0 ? 'Вопросов без ответа — ' + count + '. ' : '') + 'После завершения изменить ответы будет нельзя.');
    detail.id = 'exam-finish-detail';
    const cancel = this.button('Отмена', 'cancelFinish', () => this.closeDialog(true));
    const confirm = this.button('Завершить', 'confirmFinish', () => {
      this.closeDialog(true);
      this.controller.finish();
    }, false, 'primary');
    const actions = this.element('div', null, 'dialog-actions');
    actions.append(cancel, confirm);
    panel.append(h, detail, actions);
    overlay.append(panel);
    overlay.onkeydown = event => {
      if (event.key === 'Escape' || event.key === 'Esc') {
        event.preventDefault();
        event.stopPropagation();
        this.closeDialog(true);
      } else if (event.key === 'Tab') {
        event.preventDefault();
        (this.activeElement() === cancel ? confirm : cancel).focus();
      }
    };
    this.dialog = overlay;
    this.frame.append(overlay);
    cancel.focus();
    this.content.inert = true;
    this.content.setAttribute('aria-hidden', 'true');
  }
  closeDialog(restore) {
    if (!this.dialog) return;
    this.dialog.remove();
    this.dialog = null;
    this.content.inert = false;
    this.content.removeAttribute('aria-hidden');
    const opener = restore && this.content.querySelector('[data-focus=finish]');
    if (opener) opener.focus();
  }

  answers(fields, q, c, value, feedback) {
    if (q.type === 'SC' || q.type === 'MC') {
      q.options.forEach((item, i) => {
        const checked = hasOption(value, item.id);
        const right = feedback && hasOption(feedback.correct_answer, item.id);
        const wrong = feedback && !right && checked;
        const appearance = right ? 'right' : wrong ? 'wrong' : checked ? 'selected' : '';
        const label = this.element('label', null, 'choice ' + appearance);
        const input = this.element('input');
        input.type = q.type === 'SC' ? 'radio' : 'checkbox';
        input.name = 'answer';
        input.dataset.focus = 'option' + i;
        input.checked = checked;
        input.onchange = () => {
          if (q.type === 'SC') return c.edit({ option_id:item.id });
          const ids = new Set(value && value.option_ids);
          if (input.checked) ids.add(item.id); else ids.delete(item.id);
          if (ids.size) c.edit({ option_ids:Array.from(ids) });
          else {
            c.model.notice = 'Нужен хотя бы один вариант. Чтобы заменить выбор, сначала отметьте другой.';
            c.notify();
          }
        };
        const marker = this.element('span', right ? '✓' : wrong ? '×' : checked && q.type === 'MC' ? '✓' : '', 'marker');
        marker.setAttribute('aria-hidden', 'true');
        const content = this.element('span', item.text || 'Вариант ' + (i + 1), 'option-content');
        if (right || wrong) content.append(this.element('span', right ? ', правильный ответ' : ', выбранный неверный ответ', 'sr'));
        this.picture(content, item.image, 'Изображение варианта ' + (i + 1));
        label.append(input, marker, content);
        fields.append(label);
      });
    } else if (q.type === 'SO') {
      const order = value && value.order || q.options.map(o => o.id);
      order.forEach((id, i) => {
        const item = q.options.find(o => o.id === id);
        if (!item) return;
        const row = this.element('div', null, 'item');
        row.append(this.element('span', (i + 1) + '. ' + (item.text || 'Вариант')));
        this.picture(row, item.image, 'Изображение элемента ' + (i + 1));
        const controls = this.element('span', null, 'arrows');
        for (const step of [-1, 1]) {
          const b = this.button(step === -1 ? '↑' : '↓', 'move' + id + step, () => {
            const changed = order.slice();
            [changed[i], changed[i + step]] = [changed[i + step], changed[i]];
            c.edit({ order:changed });
          }, i + step < 0 || i + step >= order.length);
          b.setAttribute('aria-label', (step === -1 ? 'Поднять ' : 'Опустить ') + (item.text || 'элемент ' + (i + 1)));
          b.dataset.orderItem = id;
          controls.append(b);
        }
        row.append(controls);
        fields.append(row);
      });
      fields.append(this.button('Подтвердить порядок', 'order', () => c.edit({ order:order.slice() })));
    } else if (q.type === 'MT') {
      const pairs = value && value.pairs || q.left.map((o, i) => ({ left_id:o.id, right_id:q.right[i].id }));
      const illustrated = q.right.some(item => item.image);
      const rightLabel = (r, j) => illustrated ? 'Вариант ' + (j + 1) + (r.text ? ' — ' + r.text : '') : r.text || 'Вариант ' + (j + 1);
      if (illustrated) {
        const gallery = this.element('div', null, 'gallery');
        fields.append(this.element('h2', 'Варианты для сопоставления'), gallery);
        q.right.forEach((r, j) => {
          const figure = this.element('figure');
          figure.append(this.element('figcaption', rightLabel(r, j)));
          this.picture(figure, r.image, 'Изображение варианта справа ' + (j + 1));
          gallery.append(figure);
        });
      }
      q.left.forEach((item, i) => {
        const row = this.element('div', null, 'item');
        const pair = pairs.find(p => p.left_id === item.id);
        const current = pair && pair.right_id;
        row.append(this.element('span', item.text || 'Элемент ' + (i + 1)));
        this.picture(row, item.image, 'Изображение слева ' + (i + 1));
        const select = this.element('select');
        select.dataset.focus = 'pair' + i;
        select.setAttribute('aria-label', 'Соответствие для ' + (item.text || 'элемента ' + (i + 1)));
        q.right.forEach((r, j) => { const option = this.element('option', rightLabel(r, j)); option.value = r.id; select.append(option); });
        select.value = current;
        select.onchange = () => c.edit({ pairs:pairs.map(p => ({ left_id:p.left_id, right_id:
          p.left_id === item.id ? select.value : p.right_id === select.value ? current : p.right_id })) });
        row.append(select);
        fields.append(row);
      });
      fields.append(this.button('Подтвердить пары', 'pairs', () => c.edit({ pairs })));
    }
  }
  picture(parent, url, name) {
    if (!url) return;
    let href;
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:' || u.username || u.password || u.hash) return;
      href = u.href;
    } catch (error) { return; }
    const key = name + '\n' + href;
    let image = this.images.get(key);
    if (!image) {
      image = {holder:this.element('span', null, 'picture')};
      this.images.set(key, image);
      const load = attempt => {
        const img = this.element('img');
        image.img = img;
        img.alt = name;
        img.referrerPolicy = 'no-referrer';
        img.onerror = () => {
          if (this.images.get(key) !== image) return;
          if (attempt < 3) {
            image.timer = setTimeout(() => { if (this.images.get(key) === image) load(attempt + 1); }, (0.5 + Math.random()) * 500 * Math.pow(2, attempt));
          } else {
            const retry = this.button('Повторить', 'img' + key, () => load(0));
            retry.setAttribute('aria-label', 'Повторить загрузку: ' + name);
            replaceChildren(image.holder, this.element('span', 'Не удалось загрузить изображение. '), retry);
          }
        };
        img.src = href;
        replaceChildren(image.holder, img);
      };
      load(0);
    }
    parent.append(image.holder);
  }
  clearImages() {
    for (const image of this.images.values()) {
      clearTimeout(image.timer);
      image.img.onerror = null;
      image.img.removeAttribute('src');
    }
    this.images.clear();
  }
  result(body, c) {
    const r = c.model.result;
    if (!r) return;
    if (!r.available) {
      const message = c.model.settings.show_result === 'none' ? 'Площадка скрыла результат этой попытки.' : 'Результат пока недоступен для просмотра.';
      body.append(this.element('p', r.available_at ? 'Разбор будет доступен ' + new Date(r.available_at).toLocaleString('ru-RU') + '.' : message));
      if (c.model.settings.show_result === 'full') body.append(this.button('Проверить доступность разбора', 'review', () => c.command(() => c.showResult()), c.model.busy));
      return;
    }
    if (r.score) {
      if (r.score.grade != null) body.append(this.element('p', 'Оценка ' + r.score.grade.toLocaleString('ru-RU') + ' %', 'score'));
      if (r.score.correct != null && r.score.total != null) body.append(this.element('p', 'Верных ответов — ' + r.score.correct + ' из ' + r.score.total + '.'));
      if (r.score.unanswered != null) body.append(this.element('p', 'Без ответа — ' + r.score.unanswered + '.'));
    }
    if (r.review) r.review.forEach((entry, i) => {
      const block = this.element('section', null, 'review');
      const question = c.reviewQuestions.get(entry.question_id);
      block.append(this.element('h2', 'Вопрос ' + (question ? question.position : i + 1) + ' · ' + (question ? question.text : entry.question_id)),
        this.element('p', entry.correct ? 'Верно' : 'Неверно', entry.correct ? 'positive' : 'negative'),
        this.element('p', 'Ваш ответ — ' + humanAnswer(entry.user_answer, question)), this.element('p', 'Правильный ответ — ' + humanAnswer(entry.correct_answer, question)));
      body.append(block);
    });
  }
  destroy() {
    if (!this.root) return;
    clearInterval(this.interval);
    this.clearImages();
    this.closeDialog(false);
    replaceChildren(this.root);
    this.interval = this.clock = this.controller = null;
    this.root = this.frame = this.content = this.live = null;
  }
}
