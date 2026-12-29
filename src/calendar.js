import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import { capitalize, extractEvent, formatLabels, messageLinks, telegram, telegramProfile } from './integrations.js'
import { moscowDay, dayStart, shiftDay, timeLabel } from './time.js'
import { bindingCommand, bindingReply, deliverBindingReply, groupTarget, groupThread, isAdmin, supergroupLink } from './bindings.js'
import { isAnnouncementCandidate } from './announcement-filter.js'
import { probeTelegram } from './telegram-diagnostics.js'
import { publicEvent, redactPhones } from './event-contacts.js'
import { holidayBlock, warnJokeStock } from './holidays.js'

export function openCalendar(path = 'data/calendar.sqlite') {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY, thread_id INTEGER NOT NULL, revision INTEGER NOT NULL, posted_at INTEGER NOT NULL,
      text TEXT NOT NULL, links TEXT NOT NULL, author TEXT NOT NULL, username TEXT,
      source TEXT NOT NULL, author_id INTEGER, anonymous_admin INTEGER NOT NULL,
      run_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_id INTEGER, starts_at INTEGER NOT NULL,
      detail TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, withdrawn INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS events_by_source ON events(source_id);
    CREATE TABLE IF NOT EXISTS pending_links (source_id INTEGER PRIMARY KEY, link TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS drafts (user_id INTEGER PRIMARY KEY, step INTEGER NOT NULL, detail TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS parse_requests (user_id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS parse_previews (
      token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL, detail TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reminders (
      user_id INTEGER NOT NULL, event_id INTEGER NOT NULL REFERENCES events(id),
      minutes INTEGER NOT NULL, run_at INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, event_id)
    );
    CREATE TABLE IF NOT EXISTS contacts (id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS bindings (thread_id INTEGER PRIMARY KEY, label TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS topic_names (thread_id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS command_menus (scope TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS digests (day TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS digest_holidays (day TEXT PRIMARY KEY, html TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS joke_alerts (
      recipient INTEGER, marker TEXT, stage INTEGER, PRIMARY KEY(recipient, marker, stage)
    );
    CREATE TABLE IF NOT EXISTS digest_posts (day TEXT PRIMARY KEY, thread INTEGER, message_id INTEGER, body TEXT, published_at INTEGER);
    CREATE TABLE IF NOT EXISTS same_day_notices (
      event_id INTEGER PRIMARY KEY REFERENCES events(id), day TEXT NOT NULL, thread INTEGER NOT NULL,
      message_id INTEGER, body TEXT
    );
    CREATE INDEX IF NOT EXISTS notices_by_day ON same_day_notices(day, thread);
    CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
  `)
  if (!db.pragma('table_info(parse_requests)').some(column => column.name === 'source')) {
    db.exec('ALTER TABLE parse_requests ADD COLUMN source TEXT')
  }
  if (!db.pragma('table_info(digest_posts)').some(column => column.name === 'published_at')) {
    db.exec('ALTER TABLE digest_posts ADD COLUMN published_at INTEGER')
    db.prepare('UPDATE digest_posts SET published_at=? WHERE day=?').run(Date.now(), moscowDay())
  }
  return db
}

function transaction(db, callback) {
  db.exec('BEGIN IMMEDIATE')
  try {
    callback()
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function normalizedEvent(event) {
  return { ...event, title: capitalize(event.title), description: capitalize(event.description) }
}

export function getEvent(db, id) {
  const row = db.prepare('SELECT detail FROM events WHERE id=? AND hidden=0 AND withdrawn=0').get(id)
  return row ? normalizedEvent(JSON.parse(row.detail)) : null
}

export function listEvents(db, from, until) {
  return db.prepare('SELECT detail FROM events WHERE hidden=0 AND withdrawn=0 AND starts_at>=? AND starts_at<? ORDER BY starts_at,id')
    .all(from, until).map(row => normalizedEvent(JSON.parse(row.detail)))
}

export function saveEvent(db, event, sourceId = null) {
  const id = event.id ?? db.prepare('INSERT INTO events (source_id, starts_at, detail) VALUES (?, ?, ?) RETURNING id')
    .get(sourceId, event.startsAt, '').id
  db.prepare('UPDATE events SET starts_at=?, detail=?, withdrawn=0 WHERE id=?')
    .run(event.startsAt, JSON.stringify({ ...normalizedEvent(event), id }), id)
  // Only a new event can enter the queue. An edit or a restart cannot enqueue it again.
  if (event.id == null) {
    db.prepare(`INSERT INTO same_day_notices (event_id, day, thread)
      SELECT ?, day, thread FROM digest_posts WHERE day=? AND published_at IS NOT NULL
      AND (? IS NULL OR EXISTS (SELECT 1 FROM jobs WHERE id=? AND posted_at >= published_at))`)
      .run(id, moscowDay(event.startsAt), sourceId, sourceId)
  }
  return id
}

export function hideEvent(db, id) {
  transaction(db, () => {
    db.prepare('UPDATE events SET hidden=1 WHERE id=?').run(id)
    db.prepare('DELETE FROM reminders WHERE event_id=?').run(id)
  })
}

function handleMeetingReply(db, message, thread, links) {
  const sourceId = message.reply_to_message?.message_id
  if (!sourceId || sourceId === thread || links.length !== 1) return false
  const [link] = links
  const { hostname, pathname, protocol } = new URL(link)
  if (protocol !== 'https:' || !(
    (/^(?:[\w-]+\.)*zoom\.us$/.test(hostname) && /^\/(?:j|my|w|s)\/[^/]+/.test(pathname))
    || (hostname === 'meet.google.com' && /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(pathname))
    || (/^telemost\.yandex\.(ru|com)$/.test(hostname) && /^\/j\/\d+/.test(pathname))
    || (/^(?:[\w-]+\.)+ktalk\.ru$/.test(hostname) && pathname.length > 1)
  )) return false
  const job = db.prepare('SELECT author_id,run_at FROM jobs WHERE id=? AND thread_id=?').get(sourceId, thread)
  if (!job || !job.author_id || message.sender_chat || message.from?.id !== job.author_id) return false
  const rows = db.prepare('SELECT detail,hidden FROM events WHERE source_id=? AND withdrawn=0').all(sourceId)
  if (rows.length === 0 && job.run_at !== null) {
    // The reply may arrive while Groq is processing the original post.
    db.prepare('INSERT OR IGNORE INTO pending_links VALUES (?, ?)').run(sourceId, link)
  } else if (rows.length === 1 && !rows[0].hidden) {
    const event = JSON.parse(rows[0].detail)
    if (!event.link && event.startsAt > Date.now()) {
      saveEvent(db, { ...event, link, linkFromReply: true })
      console.log('Добавлена ссылка из ответа к встрече ' + event.id)
    }
  }
  return true
}

export function ingestUpdate(db, update, config) {
  const message = update.message ?? update.edited_message
  if (!message) return
  if (message.chat.type === 'private' && message.from
      && (message.write_access_allowed || /^\/start(?:\s|$)/.test(message.text || ''))) {
    db.prepare('INSERT OR IGNORE INTO contacts VALUES (?)').run(message.from.id)
    return
  }
  if (message.chat.id !== config.chat || !message.chat.is_forum) return
  const thread = groupThread(message)
  if (!db.prepare('SELECT 1 FROM bindings WHERE thread_id=?').get(thread)) return
  const topicName = message.forum_topic_edited?.name || message.forum_topic_created?.name
  if (topicName) {
    db.prepare('INSERT OR REPLACE INTO topic_names VALUES (?, ?)').run(thread, topicName)
  } else if (message.reply_to_message?.message_id === thread && message.reply_to_message.forum_topic_created?.name) {
    db.prepare('INSERT OR IGNORE INTO topic_names VALUES (?, ?)').run(thread, message.reply_to_message.forum_topic_created.name)
  }
  const content = message.text ?? message.caption ?? ''
  const existing = db.prepare('SELECT 1 FROM jobs WHERE id=?').get(message.message_id)
  if (/^\s*\/[a-z]/i.test(content)) return
  const links = messageLinks(content, message.entities ?? message.caption_entities)
  if (!existing) {
    const cutoff = db.prepare("SELECT value FROM state WHERE key='announcement_start'").get()?.value
    if (cutoff !== undefined && message.date < cutoff) return
    if (!isAnnouncementCandidate(content)) {
      handleMeetingReply(db, message, thread, links)
      return
    }
  }
  const source = supergroupLink(message.chat) + (thread > 1 ? '/' + thread : '') + '/' + message.message_id
  const author = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ')
  db.prepare(`INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, text=excluded.text,
      links=excluded.links, run_at=excluded.run_at, attempts=0
    WHERE excluded.revision != jobs.revision AND (jobs.text != excluded.text OR jobs.links != excluded.links)`)
    .run(message.message_id, thread, update.update_id, message.date * 1000, content, JSON.stringify(links),
      message.sender_chat?.title || author || 'Участник группы',
      (message.sender_chat ? message.sender_chat.username : message.from?.username) ?? null,
      source, message.sender_chat ? null : message.from?.id ?? null,
      Number(message.sender_chat?.id === config.chat), Date.now())
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const report = (task, error) => console.error(new Date().toISOString(), task + ': ' + error.message)

export async function poll(db, config, { onPrivateMessage, sendPrivateReply }) {
  let offset = db.prepare("SELECT value FROM state WHERE key='offset'").get()?.value ?? 0
  let failures = 0, successes = 0
  const started = performance.now()
  console.info(new Date().toISOString(), 'Telegram getUpdates · Node', process.version,
    '· undici', process.versions.undici || 'unknown', '· ожидание 30с · лимит 40с')
  while (true) {
    const attempt = performance.now()
    let received = false
    try {
      const updates = await telegram('getUpdates', {
        offset, timeout: 30, allowed_updates: ['message', 'edited_message', 'callback_query'],
      }, 40_000)
      received = true
      successes++
      if (failures) {
        console.info(new Date().toISOString(), 'Telegram getUpdates · получение сообщений возобновлено',
          '· ошибок подряд:', failures, '· успешный запрос:', Math.round(performance.now() - attempt), 'мс')
        failures = 0
      }
      for (const update of updates) {
        const topicCommand = bindingCommand(update.message, config)
        const privateMessage = update.message?.chat.type === 'private' ? update.message : null
        let featured = false
        if (privateMessage && !privateMessage.forward_origin && privateMessage.text?.trim() === '/publish'
            && config.manualUsers.has(privateMessage.from?.id)) {
          try {
            const author = await telegram('getChatMember', { chat_id: config.chat, user_id: privateMessage.from.id })
            featured = isAdmin(author.status)
          } catch (error) {
            report('Проверка автора', error)
          }
        }
        let reply
        let topicReply
        let decision
        transaction(db, () => {
          if (update.callback_query) decision = decidePreview(db, config, update.callback_query)
          if (topicCommand) topicReply = bindingReply(db, config, update.message, topicCommand)
          else ingestUpdate(db, update, config)
          if (privateMessage) reply = onPrivateMessage(privateMessage, featured)
          db.prepare("INSERT OR REPLACE INTO state VALUES ('offset', ?)").run(update.update_id + 1)
        })
        offset = update.update_id + 1
        if (decision) {
          await showDecision(config, update.callback_query, decision).catch(error => report('Кнопки разбора', error))
        }
        if (reply) {
          const delivery = sendPrivateReply(privateMessage, reply).catch(error => report('Ответ в личке', error))
          // Keep dialog prompts in order, while letting Groq previews run without blocking polling.
          if (!reply.preview) await delivery
        }
        if (topicReply) {
          await deliverBindingReply(update.message, topicReply, telegram)
            .catch(error => report('Не удалось отправить результат привязки в личку', error))
        }
      }
    } catch (error) {
      const delay = Math.max(3000, (error.retryAfter || 0) * 1000)
      if (received) report('Обработка полученного обновления', error)
      else {
        failures++
        console.error(new Date().toISOString(), error.message, '· подряд:', failures,
          '· успешных опросов с запуска:', successes, '· работа:', Math.round((performance.now() - started) / 1000),
          'с · повтор через', delay, 'мс')
        if (error.networkFailure) probeTelegram()
      }
      await pause(delay)
    }
  }
}

// Called in the same transaction as the Telegram offset. A preview is consumed exactly once.
export function decidePreview(db, config, query) {
  const action = /^parse:(add|cancel):([a-f0-9]{32})$/.exec(query.data ?? '')
  if (!action) return
  const userId = query.from.id
  if (!config.manualUsers.has(userId) || query.message?.chat.type !== 'private'
      || query.message.chat.id !== userId) return { alert: 'У вас нет доступа к этой кнопке.' }
  const row = db.prepare('DELETE FROM parse_previews WHERE token=? AND user_id=? RETURNING detail, expires_at')
    .get(action[2], userId)
  if (!row) return { alert: 'Кнопка уже использована или устарела.' }
  if (action[1] === 'cancel') return { text: 'Добавление отменено.' }
  if (row.expires_at <= Date.now()) return { text: 'Время подтверждения истекло. Повторите /parse.' }

  const { events, original } = JSON.parse(row.detail)
  const ids = []
  let duplicates = 0
  let linked = 0
  const now = Date.now()
  for (const event of events) {
    if (event.startsAt <= now) continue
    const existing = listEvents(db, event.startsAt, event.startsAt + 1).find(item =>
      !ids.includes(item.id) && sameAnnouncement(item, original.text, event))
    if (existing) {
      if (!existing.source && original.source && existing.imported && existing.text?.trim() === original.text.trim()) {
        saveEvent(db, { ...existing, source: original.source })
        linked++
      }
      duplicates++
      ids.push(existing.id)
    } else {
      ids.push(saveEvent(db, { ...event, ...original, imported: true }))
    }
  }
  if (!ids.length) return { text: 'Все встречи из анонса уже начались.' }
  const summary = ['Добавлено в календарь: ' + (ids.length - duplicates) + '.']
  if (duplicates) summary.push('Уже в календаре: ' + duplicates + '.')
  if (linked) summary.push('Добавлена ссылка на оригинал: ' + linked + '.')
  if (events.length > ids.length) summary.push('Уже начались: ' + (events.length - ids.length) + '.')
  return { text: summary.join(' '), ids }
}

function sameAnnouncement(item, text, event) {
  return item.text?.trim() === text.trim() || Boolean(event.link && event.link === item.link
    && event.title.toLowerCase() === item.title.toLowerCase())
}

async function showDecision(config, query, decision) {
  await telegram('answerCallbackQuery', {
    callback_query_id: query.id, text: decision.alert ?? decision.text, show_alert: Boolean(decision.alert),
  }).catch(error => report('Ответ на нажатие', error))
  if (decision.alert) return
  const singleId = decision.ids?.length === 1 ? decision.ids[0] : null
  const keyboard = decision.ids ? [[{
    text: singleId ? 'Открыть встречу' : 'Открыть календарь',
    url: config.mini.href + (singleId ? '?startapp=event_' + singleId : ''),
  }]] : []
  await telegram('editMessageText', {
    chat_id: query.message.chat.id, message_id: query.message.message_id,
    text: decision.text, reply_markup: { inline_keyboard: keyboard },
  })
}

async function processAnnouncement(db, config) {
  const job = db.prepare('SELECT * FROM jobs WHERE run_at<=? ORDER BY run_at LIMIT 1').get(Date.now())
  if (!job) return
  try {
    const extracted = job.text.trim() ? await extractEvent(job) : []
    let featured = Boolean(job.anonymous_admin)
    if (extracted.length && !featured && job.author_id) {
      try {
        const author = await telegram('getChatMember', { chat_id: config.chat, user_id: job.author_id })
        featured = isAdmin(author.status)
      } catch (error) {
        report('Проверка автора', error)
      }
    }
    let saved = false
    transaction(db, () => {
      const done = db.prepare('UPDATE jobs SET run_at=NULL WHERE id=? AND revision=? AND run_at IS NOT NULL')
        .run(job.id, job.revision)
      if (!done.changes) return
      applyOccurrences(db, job, extracted, featured)
      saved = true
    })
    if (saved) console.log(`Тема ${job.thread_id}, сообщение ${job.id} · найдено встреч: ${extracted.length}`)
  } catch (error) {
    report('Разбор анонса ' + job.id, error)
    const delay = error.status === 429 ? Math.max(1, error.retryAfter ?? 60)
      : Math.min(60 * 2 ** job.attempts, 3600)
    db.prepare('UPDATE jobs SET attempts=attempts+1, run_at=? WHERE id=? AND revision=? AND run_at IS NOT NULL')
      .run(Date.now() + delay * 1000, job.id, job.revision)
    if (error.status === 429) {
      db.prepare("INSERT OR REPLACE INTO state VALUES ('parse_resume', ?)").run(Date.now() + delay * 1000)
    }
  }
}

export function applyOccurrences(db, job, extracted, featured) {
  const pending = db.prepare('DELETE FROM pending_links WHERE source_id=? RETURNING link').get(job.id)
  const rows = db.prepare('SELECT id, starts_at, withdrawn, detail FROM events WHERE source_id=?')
    .all(job.id).map(row => ({ ...row, title: capitalize(JSON.parse(row.detail).title) }))
  const kept = new Set()
  for (const entry of extracted) {
    const sameTime = rows.filter(row => row.starts_at === entry.startsAt && !kept.has(row.id))
    const previous = sameTime.find(row => row.title === entry.title)
      ?? (sameTime.length === 1 ? sameTime[0] : null)
      ?? (rows.length === 1 && extracted.length === 1 ? rows[0] : null)
    // The automatic queue may finish after a user confirmed the same forwarded post.
    const imported = !previous && listEvents(db, entry.startsAt, entry.startsAt + 1)
      .find(item => item.imported && sameAnnouncement(item, job.text, entry))
    if (imported) db.prepare('UPDATE events SET source_id=? WHERE id=?').run(job.id, imported.id)
    const prior = previous && JSON.parse(previous.detail)
    const replyLink = extracted.length === 1 && !entry.link && entry.startsAt > Date.now()
      && (pending?.link || (prior?.linkFromReply && prior.startsAt === entry.startsAt && prior.link))
    const id = saveEvent(db, {
      ...entry, ...(replyLink ? { link: replyLink, linkFromReply: true } : {}),
      id: previous?.id ?? imported?.id, featured, text: job.text, author: job.author,
      username: job.username, authorLink: telegramProfile(job.username), source: job.source,
    }, job.id)
    kept.add(id)
    if (previous && previous.starts_at !== entry.startsAt) {
      db.prepare('UPDATE reminders SET run_at=?-minutes*60000, sent=0 WHERE event_id=?')
        .run(entry.startsAt, id)
      db.prepare('DELETE FROM reminders WHERE event_id=? AND run_at<=?').run(id, Date.now())
    }
  }
  for (const row of rows) {
    if (kept.has(row.id) || row.withdrawn) continue
    db.prepare('UPDATE events SET withdrawn=1 WHERE id=?').run(row.id)
    db.prepare('DELETE FROM reminders WHERE event_id=?').run(row.id)
  }
}

async function sendReminder(db, config) {
  const row = db.prepare(`SELECT r.*, e.detail FROM reminders r JOIN events e ON e.id=r.event_id
    WHERE r.run_at<=? AND r.sent=0 AND e.hidden=0 AND e.withdrawn=0 AND e.starts_at>? ORDER BY r.run_at LIMIT 1`)
    .get(Date.now(), Date.now())
  if (!row) return
  const event = normalizedEvent(JSON.parse(row.detail))
  try {
    await telegram('sendMessage', {
      chat_id: row.user_id,
      text: redactPhones(event.title) + '\nНачало в ' + timeLabel(event.startsAt) + ' МСК',
      reply_markup: { inline_keyboard: [[{
        text: 'Открыть встречу', url: config.mini.href + '?startapp=event_' + event.id,
      }]] },
    })
    db.prepare('UPDATE reminders SET sent=1 WHERE user_id=? AND event_id=? AND run_at=?')
      .run(row.user_id, row.event_id, row.run_at)
  } catch (error) {
    if (error.status === 403 || error.status === 400) {
      transaction(db, () => {
        db.prepare('DELETE FROM contacts WHERE id=?').run(row.user_id)
        db.prepare('DELETE FROM reminders WHERE user_id=?').run(row.user_id)
      })
      return
    }
    throw error
  }
}

export async function sendDigest(db, config, send = telegram, now = Date.now()) {
  if (!config.digest) return
  const day = moscowDay(now)
  const midnight = dayStart(day)
  if (now < midnight + config.digestHour * 3_600_000) return
  const post = db.prepare('SELECT * FROM digest_posts WHERE day=?').get(day)
  if (post && post.thread !== config.digest) return
  if (!post && db.prepare('SELECT 1 FROM digests WHERE day=?').get(day)) return
  const holidays = holidayBlock(db, day)
  const tomorrow = dayStart(shiftDay(day, 1))
  const today = listEvents(db, now, tomorrow)
  const weekday = (new Date(midnight + 3 * 3_600_000).getUTCDay() + 6) % 7
  const nextMonday = dayStart(shiftDay(day, 7 - weekday))
  const later = db.prepare('SELECT count(*) AS n FROM events WHERE hidden=0 AND withdrawn=0 AND starts_at>=? AND starts_at<?')
    .get(tomorrow, nextMonday).n
  const date = new Intl.DateTimeFormat('ru', {
    timeZone: 'Europe/Moscow', weekday: 'short', day: 'numeric', month: 'long',
  }).format(midnight)
  const upcoming = today.length ? today.slice(0, 8) : db.prepare(
    'SELECT detail FROM events WHERE hidden=0 AND withdrawn=0 AND starts_at>=? ORDER BY starts_at,id LIMIT 2'
  ).all(tomorrow).map(row => normalizedEvent(JSON.parse(row.detail)))
  const shortDate = new Intl.DateTimeFormat('ru', { timeZone:'Europe/Moscow', day:'numeric', month:'long' })
  const escape = value => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  const rows = upcoming.map(publicEvent).map(event => {
    const when = (today.length ? '' : shortDate.format(event.startsAt) + ' · ') + timeLabel(event.startsAt)
    const url = escape(config.mini.href + '?startapp=event_' + event.id)
    const title = '<a href="' + url + '">' + escape(event.title) + '</a>'
    return [when + ' ' + (event.featured ? '★ ' : '') + title, escape(event.summaryTerms.slice(0, 180))].filter(Boolean).join('\n')
  })
  if (!today.length) {
    if (rows.length) rows.unshift('<b>Ближайшие встречи</b>')
    const started = db.prepare(
      'SELECT 1 FROM events WHERE hidden=0 AND withdrawn=0 AND starts_at>=? AND starts_at<? LIMIT 1'
    ).get(midnight, now)
    rows.unshift(started ? 'На сегодня других встреч не запланировано.' : 'На сегодня встреч пока нет.')
  }
  const form = new Intl.PluralRules('ru').select(later)
  const noun = form === 'one' ? 'встреча' : form === 'few' ? 'встречи' : 'встреч'
  const footer = [
    today.length > rows.length ? 'Другие встречи сегодня — в календаре.' : '',
    later ? 'На оставшиеся дни недели — ' + later + ' ' + noun + '.' : '',
    upcoming.length ? 'Время московское.' : '',
  ].filter(Boolean).join('\n')
  const text = ['<b>📅 Встречи SoulHub · ' + date + '</b>', ...rows, footer, holidays].filter(Boolean).join('\n\n')
  const params = {
    text, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[{ text: 'Открыть календарь', url: config.mini.href + '?startapp' }]] },
  }
  const body = JSON.stringify(params)
  if (post?.body === body) return
  if (post) {
    await send('editMessageText', { chat_id: config.chat, message_id: post.message_id, ...params })
    db.prepare('UPDATE digest_posts SET body=? WHERE day=?').run(body, day)
    return
  }
  const message = await send('sendMessage', { ...groupTarget(config.chat, config.digest), ...params })
  db.prepare('INSERT INTO digest_posts (day,thread,message_id,body,published_at) VALUES (?,?,?,?,?)')
    .run(day, config.digest, message.message_id, body, message.date ? message.date * 1000 : now)
}

export async function sendSameDayNotice(db, config, send = telegram, now = Date.now()) {
  if (!config.digest) return
  const day = moscowDay(now)
  const rows = db.prepare(`SELECT n.*, e.hidden, e.withdrawn, e.detail FROM same_day_notices n
    JOIN events e ON e.id=n.event_id WHERE n.day=? AND n.thread=?
    ORDER BY n.message_id IS NOT NULL, e.starts_at, n.event_id`).all(day, config.digest)
  for (const row of rows) {
    const event = publicEvent(normalizedEvent(JSON.parse(row.detail)))
    const removed = row.hidden || row.withdrawn
    const moved = moscowDay(event.startsAt) !== day
    if (!row.message_id && (removed || moved || event.startsAt <= now)) continue
    const title = (event.featured ? '★ ' : '') + event.title
    const info = [timeLabel(event.startsAt) + ' МСК', formatLabels[event.format],
      event.durationMinutes && event.durationMinutes + ' мин'].filter(Boolean).join(' · ')
    const text = removed ? 'Встреча снята с расписания\n\n' + title
      : moved ? 'Дата встречи изменилась\n\n' + title + '\n' + dateLabelForNotice(event.startsAt) + ' · ' + info
      : ['🆕 Новая встреча сегодня!', title, info, event.summaryTerms].filter(Boolean).join('\n\n')
    const params = {
      text, link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[{
        text: removed ? 'Открыть календарь' : 'Подробнее о встрече',
        url: config.mini.href + (removed ? '?startapp' : '?startapp=event_' + event.id),
      }]] },
    }
    const body = JSON.stringify(params)
    if (row.body === body) continue
    let messageId = row.message_id
    if (messageId) {
      try {
        await send('editMessageText', { chat_id: config.chat, message_id: messageId, ...params })
      } catch (error) {
        // A moderator may have removed the post. Never recreate it or block later edits.
        if (error.status !== 400) throw error
        report('Не удалось изменить уведомление ' + messageId, error)
      }
    } else {
      const message = await send('sendMessage', { ...groupTarget(config.chat, row.thread), ...params })
      messageId = message.message_id
    }
    db.prepare('UPDATE same_day_notices SET message_id=?, body=? WHERE event_id=?')
      .run(messageId, body, row.event_id)
    // Pace bursts when several meetings are added together.
    return
  }
}

const dateLabelForNotice = timestamp => new Intl.DateTimeFormat('ru', {
  timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: 'numeric',
}).format(timestamp)

export async function runJobs(db, config) {
  // A slow LLM request must not delay Telegram reminders or the digest.
  async function repeat(label, interval, action) {
    while (true) {
      let wait = interval
      try {
        await action()
      } catch (error) {
        report(label, error)
        wait = Math.max(15_000, (error.retryAfter || 0) * 1000)
      }
      await pause(wait)
    }
  }
  await Promise.all([
    repeat('Очередь анонсов', 6000, () => {
      const resume = db.prepare("SELECT value FROM state WHERE key='parse_resume'").get()?.value ?? 0
      if (resume <= Date.now()) return processAnnouncement(db, config)
    }),
    repeat('Напоминания', 1000, () => sendReminder(db, config)),
    repeat('Дайджест', 30_000, () => sendDigest(db, config)),
    repeat('Запас шуток', 3_600_000, () => warnJokeStock(db, config, telegram)),
    repeat('Анонс на сегодня', 10_000, () => sendSameDayNotice(db, config)),
  ])
}
