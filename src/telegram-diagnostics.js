import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'
import { isIP } from 'node:net'
import { connect } from 'node:tls'

// Undici may reuse a socket outside the async context that created it.
// Correlate by request identity, never by URL (the path contains the bot token).
const active = new AsyncLocalStorage()
const requests = new WeakMap()
const sockets = new WeakSet()
channel('undici:request:create').subscribe(({ request }) => {
  const trace = active.getStore()
  if (trace) requests.set(request, trace)
})
channel('undici:client:sendHeaders').subscribe(({ request, socket }) => {
  const trace = requests.get(request)
  if (!trace || !socket) return
  trace.sent = Math.round(performance.now() - trace.start)
  trace.socket = sockets.has(socket) ? 'reused' : 'first-seen'
  trace.peer = address(socket.remoteAddress)
  sockets.add(socket)
})
channel('undici:request:bodySent').subscribe(({ request }) => {
  const trace = requests.get(request)
  if (trace) trace.bodySent = true
})

const address = ip => isIP(ip) ? 'IPv' + isIP(ip) + '=' + ip : ''
const code = value => typeof value === 'string' && /^[A-Z][A-Z_0-9]{1,48}$/.test(value) ? value : ''
export const tracedFetch = (trace, url, options) => active.run(trace, () => fetch(url, options))

function reasons(error) {
  const parts = []
  function visit(item, depth) {
    if (!item || depth > 4 || parts.length >= 5) return
    const syscall = ['getaddrinfo', 'connect', 'read', 'write'].includes(item.syscall) ? item.syscall : ''
    const line = [code(item.code), syscall, address(item.address)].filter(Boolean).join(' ')
    if (line && !parts.includes(line)) parts.push(line)
    if (Array.isArray(item.errors)) for (const child of item.errors) visit(child, depth + 1)
    visit(item.cause, depth + 1)
  }
  visit(error, 0)
  return parts.join(', ')
}

export function networkDetails(trace, cause, response, timeout, polling) {
  const reason = reasons(cause)
  let phase = 'до отправки или этап неизвестен'
  if (response) phase = cause instanceof SyntaxError ? 'формат ответа' : 'чтение ответа'
  else if (trace.bodySent) phase = 'ожидание HTTP-ответа'
  else if (trace.sent != null) phase = 'отправка'
  else if (/getaddrinfo|ENOTFOUND|EAI_AGAIN/.test(reason)) phase = 'DNS'
  else if (/TLS|CERT_/.test(reason)) phase = 'TLS'
  else if (/\bconnect\b/.test(reason)) phase = 'TCP'
  const label = cause.name === 'TimeoutError' ? 'таймаут клиента'
    : cause instanceof SyntaxError ? 'неверный формат ответа' : reason || 'сбой сети'
  return [label, 'этап=' + phase, 'прошло=' + Math.round(performance.now() - trace.start) + 'мс',
    'лимит=' + timeout + 'мс', polling && 'long_poll=' + polling + 'с',
    trace.sent != null && 'начало_отправки=' + trace.sent + 'мс', trace.socket, trace.peer,
  ].filter(Boolean).join(' · ')
}

let lastProbe = -Infinity
export function probeTelegram(connectTls = connect) {
  const start = performance.now()
  if (start - lastProbe < 300_000) return
  lastProbe = start
  // Independent handshake only. No HTTP request, credentials or message content.
  const host = 'api.telegram.org'
  const steps = []
  const elapsed = () => Math.round(performance.now() - start) + 'мс'
  let socket, timer, finished = false
  function finish(result) {
    if (finished) return
    finished = true
    clearTimeout(timer)
    socket?.destroy()
    console.info(new Date().toISOString(), 'Проверка api.telegram.org:443 ·',
      [...steps, result + ' ' + elapsed()].join(' · '))
  }
  try {
    socket = connectTls({ host, servername: host, port: 443 })
    timer = setTimeout(() => finish('таймаут'), 6000)
    socket.on('error', error => finish(reasons(error) || 'ошибка подключения'))
    socket.on('lookup', (error, ip) => {
      if (steps.length < 5) steps.push('DNS ' + (error ? code(error.code) : address(ip)) + ' ' + elapsed())
    })
    socket.once('connect', () => steps.push('TCP ' + address(socket.remoteAddress) + ' ' + elapsed()))
    socket.once('secureConnect', () => finish('TLS OK'))
    socket.once('close', () => finish('соединение закрыто'))
  } catch (error) {
    finish(reasons(error) || 'проверка недоступна')
  }
}
