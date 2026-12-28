import { createServer } from 'node:http'
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { openCalendar, getEvent, hideEvent, listEvents, poll, runJobs } from './calendar.js'
import { checkMembership, formatLabels, safeLink, telegramUser } from './integrations.js'
import { dayStart, moscowDay, shiftDay } from './time.js'
import { manualReply, sendManualReply } from './manual.js'
import { enablePrivateMenu, syncCommandMenus } from './command-menu.js'
import { initializeBindings, calendarAccess } from './bindings.js'
import { paymentDetails, publicEvent } from './event-contacts.js'

// Give the first TCP address time for a retransmission before trying the next
// family. On BotHost the IPv6 fallback can fail immediately with ENETUNREACH.
if (getDefaultAutoSelectFamilyAttemptTimeout() === 250) {
  setDefaultAutoSelectFamilyAttemptTimeout(2000)
}
console.info('Node TCP · время попытки до смены адреса:', getDefaultAutoSelectFamilyAttemptTimeout(), 'мс')

const port = Number(process.env.PORT || 3000)
const env = process.env
const userIds = value => new Set((value || '').split(',').map(id => id.trim()).filter(Boolean).map(Number))
const config = {
  chat: Number(env.TELEGRAM_CHAT_ID),
  announcements: userIds(env.ANNOUNCEMENT_THREAD_ID?.trim() === '0' ? '' : env.ANNOUNCEMENT_THREAD_ID),
  digest: Number(env.DIGEST_THREAD_ID || 0),
  digestHour: Number(env.DIGEST_HOUR_MSK ?? 9),
  mini: safeLink(env.MINI_APP_LINK) ? new URL(env.MINI_APP_LINK) : null,
  miniAppUsers: userIds(env.MINI_APP_USER_IDS),
  manualUsers: userIds(env.MANUAL_EVENT_USER_IDS),
}
config.botUsername = config.mini?.pathname.split('/')[1]?.toLowerCase()
const missing = ['TELEGRAM_BOT_TOKEN', 'GROQ_API_KEY', 'TELEGRAM_CHAT_ID', 'MINI_APP_LINK']
  .filter(key => !env[key]?.trim() || (key === 'MINI_APP_LINK' && env[key] === 'https://t.me/your_bot/your_app'))
if (missing.length) throw new Error('Заполните в .env: ' + missing.join(', '))
if (!/^\-100\d+$/.test(env.TELEGRAM_CHAT_ID) || !Number.isSafeInteger(config.chat)
    || !Number.isInteger(config.digest) || config.digest < 0 || config.announcements.has(config.digest)
    || !Number.isInteger(config.digestHour) || config.digestHour < 0 || config.digestHour > 23
    || [...config.announcements, ...config.miniAppUsers, ...config.manualUsers].some(id => !Number.isSafeInteger(id) || id < 1)
    || config.mini?.origin !== 'https://t.me' || config.mini.search || config.mini.hash
    || !/^\/[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)?$/.test(config.mini.pathname)) {
  throw new Error('Проверьте параметры в .env по примеру .env.example')
}

const db = openCalendar(env.CALENDAR_DB_PATH?.trim() || 'data/calendar.sqlite')
initializeBindings(db, config)
db.prepare("INSERT OR IGNORE INTO state VALUES ('announcement_start', ?)").run(Math.floor(Date.now() / 1000))
const downloadSecret = randomBytes(32)
const downloadSignature = (id, expires) => createHmac('sha256', downloadSecret).update(id + '.' + expires).digest()

const files = {
  '/': ['text/html; charset=utf-8', 'index.html'],
  '/mini-app.js': ['text/javascript; charset=utf-8', 'mini-app.js'],
  '/style.css': ['text/css; charset=utf-8', 'style.css'],
  '/175-logo.png': ['image/png', '175-logo.png'],
}
const assets = new Map(Object.entries(files).map(([path, [type, name]]) =>
  [path, [type, readFileSync(new URL('../public/' + name, import.meta.url))]]))

function reply(response, status, data, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  })
  response.end(Buffer.isBuffer(data) ? data : JSON.stringify(data))
}

const fail = (res, status, error) => reply(res, status, { error })

async function member(request) {
  const user = telegramUser(request.headers['x-telegram-init-data'] || '')
  if (!user) return null
  if (config.miniAppUsers.size && !config.miniAppUsers.has(user.id)) return null
  const result = await checkMembership({ chat_id: config.chat, user_id: user.id }, operation(request))
  return calendarAccess(user, result, config)
}

function calendarFile(event) {
  const date = ms => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, '')
  const value = text => text.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/[,;]/g, '\\$&')
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//EventSync SoulHub//Meetings//RU', 'BEGIN:VEVENT',
    'UID:' + event.id + '@' + config.chat + '.eventsync.local',
    'DTSTAMP:' + date(Date.now()), 'DTSTART:' + date(event.startsAt),
    ...(event.durationMinutes ? ['DTEND:' + date(event.startsAt + event.durationMinutes * 60_000)] : []),
    'SUMMARY:' + value(event.title),
    'LOCATION:' + value([formatLabels[event.format], event.where].filter(Boolean).join(' · ')),
    'DESCRIPTION:' + value([
      event.description ?? event.text, event.payment, event.terms, event.host && 'Ведущий: ' + event.host, event.source,
    ].filter(Boolean).join('\n\n')),
    ...(event.link ? ['URL:' + event.link] : []),
    'END:VEVENT', 'END:VCALENDAR',
  ]
  const folded = lines.map(line => {
    const parts = ['']
    for (const character of line) {
      if (Buffer.byteLength(parts.at(-1) + character) > 75) parts.push(' ')
      parts[parts.length - 1] += character
    }
    return parts.join('\r\n')
  })
  return Buffer.from(folded.join('\r\n') + '\r\n')
}

function sendCalendar(response, event, inline = false) {
  return reply(response, 200, calendarFile(publicEvent(event)), {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': (inline ? 'inline' : 'attachment') + '; filename="meeting.ics"',
    'Access-Control-Allow-Origin': 'https://web.telegram.org',
  })
}

function saveReminder(response, user, event, minutes) {
  const runAt = event.startsAt - minutes * 60_000
  if (runAt <= Date.now()) return fail(response, 409, 'Для этого интервала уже поздно.')
  const contact = db.prepare('SELECT 1 FROM contacts WHERE id=?').get(user.id)
  if (!contact && !user.allows_write_to_pm) {
    return reply(response, 409, {
      code: 'write_access', error: 'Разрешите боту писать вам в Telegram.',
      bot: 'https://t.me/' + config.mini.pathname.split('/')[1] + '?start=calendar',
    })
  }
  db.prepare(`INSERT INTO reminders VALUES (?, ?, ?, ?, 0)
    ON CONFLICT(user_id,event_id) DO UPDATE SET minutes=excluded.minutes, run_at=excluded.run_at, sent=0`)
    .run(user.id, event.id, minutes, runAt)
  return reply(response, 200, { minutes })
}

async function route(request, response) {
  const url = new URL(request.url, 'http://localhost')
  const path = url.pathname
  if (request.method === 'GET' && assets.has(path)) {
    const [type, body] = assets.get(path)
    return reply(response, 200, body, {
      'Content-Type': type,
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' https://telegram.org; object-src 'none'; base-uri 'none'",
    })
  }
  const eventRoute = path.match(/^\/api\/events\/(\d+)(?:\/(calendar|reminder|payment)(?:\/(1440|60|10))?)?$/)
  if (path !== '/api/events' && !eventRoute) return fail(response, 404, 'Страница не найдена.')
  if (request.method === 'GET' && eventRoute?.[2] === 'calendar' && url.searchParams.has('ticket')) {
    const ticket = /^(\d{13})\.([a-f0-9]{64})$/.exec(url.searchParams.get('ticket'))
    if (!ticket || Number(ticket[1]) <= Date.now()
        || !timingSafeEqual(downloadSignature(eventRoute[1], ticket[1]), Buffer.from(ticket[2], 'hex'))) {
      return fail(response, 403, 'Срок действия ссылки истёк.')
    }
    const event = getEvent(db, Number(eventRoute[1]))
    return event ? sendCalendar(response, event, url.searchParams.get('open') === '1')
      : fail(response, 404, 'Встреча не найдена.')
  }
  if (!request.headers['x-telegram-init-data']) {
    return fail(response, 403, 'Откройте календарь через профиль бота в Telegram. Для входа нужны данные Telegram Mini App.')
  }
  const access = await member(request)
  if (!access) return fail(response, 403, 'Этот Telegram-аккаунт не имеет доступа к календарю.')
  const { user, canDelete } = access
  if (path === '/api/events' && request.method === 'GET') {
    const today = moscowDay()
    const events = listEvents(db, dayStart(shiftDay(today, -30)), Number.MAX_SAFE_INTEGER).map(publicEvent)
    for (const row of db.prepare('SELECT event_id,minutes FROM reminders WHERE user_id=? AND sent=0').all(user.id)) {
      const event = events.find(item => item.id === row.event_id)
      if (event) event.reminder = row.minutes
    }
    return reply(response, 200, { today, events, isAdmin: canDelete })
  }
  if (!eventRoute) return fail(response, 405, 'Метод недоступен.')
  const [, id, action, minutes] = eventRoute
  const event = getEvent(db, Number(id))
  if (!event) return fail(response, 404, 'Встреча не найдена.')
  if (action === 'payment' && !minutes && request.method === 'GET') {
    if (event.startsAt < dayStart(shiftDay(moscowDay(), -30))) return fail(response, 404, 'Встреча не найдена.')
    return reply(response, 200, paymentDetails(event))
  }
  if (action === 'calendar' && request.method === 'GET') {
    return sendCalendar(response, event)
  }
  if (action === 'calendar' && request.method === 'POST') {
    const expires = Date.now() + 120_000
    const ticket = expires + '.' + downloadSignature(id, expires).toString('hex')
    return reply(response, 200, { path: path + '?ticket=' + ticket })
  }
  if (action === 'reminder' && minutes && request.method === 'PUT') {
    return saveReminder(response, user, event, Number(minutes))
  }
  if (action === 'reminder' && !minutes && request.method === 'DELETE') {
    db.prepare('DELETE FROM reminders WHERE user_id=? AND event_id=?').run(user.id, event.id)
    return reply(response, 200, { minutes: null })
  }
  if (!action && request.method === 'DELETE') {
    if (!canDelete) return fail(response, 403, 'У вас нет права удалять встречи.')
    hideEvent(db, event.id)
    return reply(response, 200, {})
  }
  return fail(response, 405, 'Метод недоступен.')
}

function operation(request) {
  const path = request.url.split('?')[0]
  return 'Mini App ' + request.method + ' ' + (/^\/api\/events(?:\/\d+(?:\/(?:calendar|reminder|payment)(?:\/\d+)?)?)?$/.test(path) ? path : '/')
}

createServer((request, response) => {
  const started = Date.now()
  route(request, response).catch(error => {
    console.error(new Date().toISOString(), operation(request), Date.now() - started + ' мс ·', error.message)
    if (!response.headersSent) fail(response, 503, 'Сервис временно недоступен. Попробуйте ещё раз.')
    else response.end()
  })
}).listen(port, '0.0.0.0', () => {
  console.log('Локальный HTTP-сервер запущен на порту ' + port + '. Календарь открывается из Telegram.')
  const menuSync = syncCommandMenus(db, config).catch(error => console.error('Меню команд: ' + error.message))
  void poll(db, config, {
    onPrivateMessage: (message, featured) => manualReply(db, config, message, featured),
    async sendPrivateReply(message, reply) {
      await sendManualReply(message, reply, config, db)
      if (reply.showCommands) {
        void menuSync.then(() => enablePrivateMenu(db, message.from.id))
          .catch(error => console.error('Меню команд в личке: ' + error.message))
      }
    },
  })
  void runJobs(db, config)
})
