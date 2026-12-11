import {ApiError, questionPath, retryDelay} from './core.663ef46800fb05f1.js'
import {abortError, checkAbort, createLifetime, runtime} from './platform.7164f9a79472b556.js'

export {ApiError, retryDelay, questionPath as questionSegment}

export function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      reject(signal.reason || abortError())
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    if (signal && signal.aborted) abort()
    else if (signal) signal.addEventListener('abort', abort)
  })
}

async function readResponse(fetchImpl, url, init) {
  const response = await fetchImpl(url, init)
  let data
  if (response.status !== 204) {
    // Parse in the widget's realm so long-lived question data cannot retain
    // a detached legacy request document through its object prototypes.
    try { data = JSON.parse(await response.text()) }
    catch (error) { if (error.name !== 'SyntaxError') throw error }
  }
  return {ok: response.ok, status: response.status, retryAfter: response.headers.get('Retry-After'), data}
}

function send(fetchImpl, url, init) {
  const signal = init.signal
  checkAbort(signal)
  if (fetchImpl || !signal || typeof runtime.AbortController === 'function') {
    return readResponse(fetchImpl || runtime.fetch.bind(runtime), url, init)
  }
  // Firefox 52 implements Fetch's credential and redirect policies but lacks
  // AbortController. Discarding the request's browsing context cancels its I/O.
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe')
    frame.hidden = true
    frame.title = 'Запрос к серверу'
    frame.style.display = 'none'
    const release = () => {
      signal.removeEventListener('abort', abort)
      frame.remove()
    }
    const abort = () => { release(); reject(abortError()) }
    document.body.appendChild(frame)
    signal.addEventListener('abort', abort)
    try {
      const client = frame.contentWindow
      readResponse(client.fetch.bind(client), url, init).then(
        value => { release(); resolve(value) },
        error => { release(); reject(error) })
    } catch (error) { release(); reject(error) }
  })
}

function operationName(method, path) {
  if (method === 'PUT' && path.startsWith('/answers/')) return 'save'
  if (method === 'POST' && path.endsWith('/submit')) return 'submit'
  return method + path
}

export function createApi({baseUrl, token, signal, onTime, onRetry, fetchImpl,
  random = Math.random, sleep = delay, now = Date.now} = {}) {
  const origin = new URL(baseUrl || runtime.location.origin)
  if ((origin.protocol !== 'https:' && !(origin.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))) || origin.username || origin.password ||
      origin.search || origin.hash || !['/', '/v1/attempt', '/v1/attempt/'].includes(origin.pathname)) {
    throw new TypeError('Укажите HTTPS-адрес участницкого API')
  }
  const endpoint = origin.origin + '/v1/attempt'
  const lanes = new Map()
  let session
  let credentialsVersion = 0

  function request(method, path = '', body, options = {}) {
    if (path && (!path.startsWith('/') || path.includes('?') || path.includes('#'))) {
      throw new TypeError('Некорректный маршрут API')
    }
    const command = body === undefined ? undefined : JSON.stringify(body)
    // Keep a single retry lane and never accept arbitrary query strings.
    const include = options.includeCurrent === true && method === 'POST' && path === '/start' && body === undefined
    const url = endpoint + path + (include ? '?include=current' : '')
    const launch = path === '/launch'
    const headers = {Accept: 'application/json'}
    if (token && !launch) headers.Authorization = `Bearer ${token}`
    if (session && !launch) headers['X-Session-Id'] = session
    if (command !== undefined) headers['Content-Type'] = 'application/json'
    const lane = options.operation == null ? operationName(method, path) : options.operation
    const version = credentialsVersion
    const signals = [signal, options.signal].filter(Boolean)
    const group = signals.length > 1 ? createLifetime() : null
    const abort = () => group.abort()
    if (group) {
      for (const source of signals) {
        if (source.aborted) group.abort()
        else source.addEventListener('abort', abort)
      }
    }
    const operationSignal = group ? group.signal : signals[0]
    const valid = () => {
      checkAbort(operationSignal)
      if (version !== credentialsVersion) throw new DOMException('Сессия сменилась', 'AbortError')
    }
    const execute = async () => {
      for (let attempt = 0;; attempt++) {
        valid()
        if (options.beforeSend) options.beforeSend()
        let response
        try {
          response = await send(fetchImpl, url, {
            method, headers, body: command, signal: operationSignal, credentials: 'omit',
            cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer'
          })
        } catch (error) {
          valid()
          if (error && error.name === 'AbortError') throw error
          // An exchange may have committed. Only an explicit pre-admission
          // 429/503 is safe to repeat for a one-time launch code.
          if (launch || options.retry === false) throw new ApiError(0, launch ? 'launch_lost' : 'network')
          const ms = retryDelay(attempt, undefined, random, now)
          if (onRetry) onRetry({status: 0, operation: lane, delay: ms})
          await sleep(ms, operationSignal)
          continue
        }
        valid()
        const data = response.data
        if (!response.ok) {
          const status = response.status
          if (options.retry === false || (status !== 429 && status !== 503)) throw new ApiError(status, data && data.code || 'http_error', response.retryAfter)
          const ms = retryDelay(attempt, response.retryAfter, random, now)
          if (onRetry) onRetry({status, operation: lane, delay: ms})
          await sleep(ms, operationSignal)
          continue
        }
        if (response.status !== 204 && data == null) throw new ApiError(response.status, 'invalid_response')
        if (data && data.server_time && onTime) onTime(data.server_time)
        return data
      }
    }
    const previous = lanes.get(lane)
    const running = previous ? previous.then(execute, execute) : execute()
    lanes.set(lane, running)
    const release = () => {
      if (group) for (const source of signals) source.removeEventListener('abort', abort)
      if (lanes.get(lane) === running) lanes.delete(lane)
    }
    running.then(release, release)
    return running
  }

  return {
    request,
    preconnect(doc) {
      if (!doc || origin.protocol !== 'https:') return
      try {
        const link = doc.createElement('link')
        link.rel = 'preconnect'
        link.crossOrigin = 'anonymous'
        link.href = origin.origin
        doc.head.appendChild(link)
        return link
      } catch (_) {
        // A host can restrict DOM changes. Normal fetch still owns the start.
      }
    },
    setToken(value) { if (token !== value) credentialsVersion++; token = value },
    setSession(value) { if (session !== value) credentialsVersion++; session = value }
  }
}
