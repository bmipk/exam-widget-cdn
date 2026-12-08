// The path aliases are reserved by ADR-030. Body and journal IDs stay untouched.
export function questionPath(id) {
  return id === '.' || id === '..' ? `~${id}` : encodeURIComponent(id)
}

export class ApiError extends Error {
  constructor(status, code, retryAfter) {
    super(`Ошибка запроса (${status || 'сеть'})`)
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
  }
}

// A gateway may reject one operation without invalidating the session.
// Transport owns retries for network errors, 429 and 503.
export function rejectedCommand(error) {
  return error && ((error.status >= 500 && error.status < 600 && error.status !== 503) ||
    (error.status >= 200 && error.status < 300 && error.code === 'invalid_response'))
}

export function retryDelay(index, retryAfter, random = Math.random, now = Date.now) {
  const jitter = random() * Math.min(10000, 500 * 2 ** Math.min(index, 5))
  if (retryAfter == null || String(retryAfter).trim() === '') return jitter
  const seconds = Number(retryAfter)
  const minimum = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - now()
  return Math.max(jitter, Number.isFinite(minimum) ? minimum : 0)
}

export class ServerClock {
  constructor(now = Date.now) {
    this.localNow = now
    this.offset = 0
  }

  observe(serverTime) {
    const time = Date.parse(serverTime)
    if (Number.isFinite(time)) this.offset = time - this.localNow()
  }

  now() { return this.localNow() + this.offset }
  remaining(deadline) { return Math.max(0, Date.parse(deadline) - this.now()) }
}

// Answer and journal records use only the JSON types of the participant API.
const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
const sequence = record => record ? record.client_seq : 0
const isLocked = record => Boolean(record && record.locked)
const hasAnswer = answer => Boolean(answer && (!answer.option_ids || answer.option_ids.length))

export class AnswerJournal {
  constructor(storage, attemptId, {revision = 0, onStorageError = () => {}} = {}) {
    this.storage = storage
    this.onStorageError = onStorageError
    this.prefix = `exam-widget:v1:${encodeURIComponent(attemptId)}:`
    this.ownerKey = this.prefix + 'owner'
    this.records = new Map()
    this.progress = new Map()
    this.epoch = 0
    this.published = false
    this.closed = false
    this.writable = Boolean(storage)
    if (storage) this.load()
    else onStorageError()
    if (revision > 0) this.revision = revision
  }

  access(action) {
    if (!this.storage) return undefined
    try { return action(this.storage) }
    catch (error) {
      if (this.writable) this.onStorageError()
      this.writable = false
      return undefined
    }
  }

  keys(storage) {
    const matches = []
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key && key.startsWith(this.prefix)) matches.push(key)
    }
    return matches
  }

  load() {
    this.access(storage => {
      for (const key of this.keys(storage)) {
        if (key === this.ownerKey) continue
        let record
        try { record = JSON.parse(storage.getItem(key)) } catch (error) { continue }
        if (!record || typeof record.id !== 'string' || !Number.isSafeInteger(record.client_seq) ||
            !Number.isSafeInteger(record.epoch) || record.client_seq <= 0 || !record.answer) continue
        const previous = this.records.get(record.id)
        if (!previous || record.epoch > previous.epoch || (record.epoch === previous.epoch &&
            (record.client_seq > previous.client_seq || (record.client_seq === previous.client_seq && record.acknowledged)))) {
          this.records.set(record.id, record)
        }
      }
    })
  }

  get revision() { return this.epoch }
  set revision(value) {
    if (!Number.isSafeInteger(value) || value <= 0 || value < this.epoch || this.closed) return
    this.load()
    this.epoch = value
    this.published = false
    this.access(storage => {
      const owner = Number(storage.getItem(this.ownerKey))
      if (value >= owner) {
        storage.setItem(this.ownerKey, String(value))
        this.published = true
      }
    })
  }

  currentWriter() {
    if (this.closed) return false
    if (!this.epoch || !this.storage) return true
    const owner = this.access(storage => storage.getItem(this.ownerKey))
    if (owner === undefined) return true
    return this.published ? Number(owner) === this.epoch : Number(owner) <= this.epoch
  }

  persist(record) {
    if (!this.currentWriter()) return
    // Each session writes its own keys. A late response can never overwrite a
    // value stored concurrently by a newer session, even during takeover.
    record.epoch = this.epoch
    this.records.set(record.id, record)
    if (!this.epoch || this.published) this.access(storage => storage.setItem(`${this.prefix}${this.epoch}:${record.id}`, JSON.stringify(record)))
  }

  edit(id, answer) {
    if (!this.currentWriter()) throw Object.assign(new Error('Попытка открыта в другом окне'), {status: 409, code: 'session_conflict'})
    const current = this.records.get(id)
    const saved = this.progress.get(id)
    if (isLocked(current) || isLocked(saved)) throw Object.assign(new Error('Ответ уже подтверждён'), {status: 409, code: 'answer_locked'})
    const seq = Math.max(sequence(current), sequence(saved)) + 1
    if (!Number.isSafeInteger(seq)) throw new RangeError('Достигнут предел номера изменения ответа')
    this.persist({id, answer: copy(answer), client_seq: seq, acknowledged: false, locked: false})
    return this.get(id)
  }

  get(id) {
    const record = this.records.get(id)
    if (!record) return undefined
    const result = copy(record)
    delete result.epoch
    return result
  }

  isAnswered(id, includeDraft = true) {
    const saved = this.progress.get(id)
    if (saved && saved.answered) return true
    const draft = this.records.get(id)
    return Boolean(includeDraft && draft && !draft.acknowledged && hasAnswer(draft.answer))
  }

  progressSnapshot() { return new Map(this.progress) }

  reconcile(progressAnswers = [], {before, partial = false} = {}) {
    const rows = new Map(progressAnswers.map(row => [row.question_id, row]))
    const ids = partial ? rows.keys() : new Set([...this.progress.keys(), ...this.records.keys(), ...rows.keys()])
    for (const id of ids) {
      const previous = this.progress.get(id)
      // Rows are immutable. A different reference marks a receipt observed
      // after this GET began, including one for a previously missing question.
      if (before && before.get(id) !== previous) continue
      const row = rows.get(id)
      const locked = isLocked(row)
      if (row) this.progress.set(id, {client_seq: row.client_seq, locked, answered: locked || row.answered === true})
      else this.progress.delete(id)
      const record = this.records.get(id)
      if (record) {
        const acknowledged = record.client_seq === sequence(row)
        if (record.locked !== locked || record.acknowledged !== acknowledged) {
          this.persist(Object.assign({}, record, {locked, acknowledged}))
        }
      }
    }
    return new Set([...this.progress].filter(([, row]) => row.locked).map(([id]) => id))
  }

  hydrate(question) {
    const id = question.id
    const seq = question.client_seq
    if (!question.answer || !Number.isSafeInteger(seq) || seq < 1) return this.get(id)
    const record = this.records.get(id)
    const saved = this.progress.get(id)
    if (sequence(saved) > seq || (sequence(record) > seq && !isLocked(saved))) return this.get(id)
    this.progress.set(id, {client_seq: seq, locked: isLocked(saved), answered: hasAnswer(question.answer)})
    if (sequence(record) === seq && record.acknowledged && record.locked === isLocked(saved) &&
        JSON.stringify(record.answer) === JSON.stringify(question.answer)) return this.get(id)
    this.persist({id, answer: copy(question.answer), client_seq: seq, acknowledged: true, locked: isLocked(saved)})
    return this.get(id)
  }

  acknowledge(id, sentSeq, response = {client_seq: sentSeq, accepted: true}) {
    if (!this.currentWriter()) return
    const seq = response.client_seq == null ? sentSeq : response.client_seq
    const prior = this.progress.get(id)
    if (!prior || seq >= prior.client_seq) this.progress.set(id, {client_seq: seq, locked: isLocked(prior), answered: response.answered !== false})
    const record = this.records.get(id)
    if (record && record.client_seq === sentSeq && seq === sentSeq && !record.acknowledged) {
      this.persist(Object.assign({}, record, {acknowledged: true}))
    }
  }

  pending() {
    const result = []
    for (const record of this.records.values()) {
      const saved = this.progress.get(record.id)
      if (record.locked || isLocked(saved) || record.acknowledged || record.client_seq <= sequence(saved)) continue
      if (!hasAnswer(record.answer)) continue
      result.push({id: record.id, answer: copy(record.answer), client_seq: record.client_seq})
    }
    return result
  }

  clear() {
    this.closed = true
    this.records.clear()
    this.progress.clear()
    this.access(storage => { for (const key of this.keys(storage)) storage.removeItem(key) })
  }
}
