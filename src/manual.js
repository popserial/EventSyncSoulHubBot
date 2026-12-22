import { randomBytes } from 'node:crypto'
import { getEvent, saveEvent } from './calendar.js'
import { bindingSummary, isAdmin, supergroupLink } from './bindings.js'
import { capitalize, extractEvent, formatLabels, messageLinks, safeLink, telegram, telegramProfile } from './integrations.js'
import { dayStart, moscowDay, timeLabel } from './time.js'

const optional = value => value === '/skip'
const limited = (max, fallback) => value => optional(value) && fallback !== undefined
  ? fallback : value && value.length <= max ? value : undefined

const originalQuestions = [
  { key: 'title', prompt: 'Как называется встреча? До 160 символов.', parse: limited(160) },
  {
    key: 'date', prompt: 'Укажите дату в формате ДД.ММ.ГГГГ, например 20.12.2026.',
    parse(value) {
      const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value)
      if (!match) return
      const date = [match[3], match[2], match[1]].join('-')
      const timestamp = dayStart(date)
      if (Number.isFinite(timestamp) && moscowDay(new Date(timestamp)) === date && date >= moscowDay()) return date
    },
  },
  {
    key: 'time', prompt: 'Во сколько начнётся встреча? Укажите ЧЧ:ММ по Москве.',
    parse: value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : undefined,
  },
  { key: 'where', prompt: 'Где пройдёт встреча? Например, Zoom. /skip — оставить «онлайн».', parse: limited(120, 'онлайн') },
  { key: 'terms', prompt: 'Какие условия участия? Например, «Донат по желанию». /skip — пропустить.', parse: limited(200, '') },
  {
    key: 'link', prompt: 'Пришлите ссылку на вход или запись. /skip — пропустить.',
    parse: value => optional(value) ? null : value.length <= 1000 ? safeLink(value) ?? undefined : undefined,
  },
  {
    key: 'durationMinutes', prompt: 'Сколько минут длится встреча? /skip — пропустить.',
    parse: value => optional(value) ? null : /^\d{1,4}$/.test(value) && +value >= 1 && +value <= 1440 ? +value : undefined,
  },
  { key: 'text', prompt: 'Пришлите описание встречи. /skip — пропустить.', parse: limited(1800, '') },
]

const questions = [
  ...originalQuestions.slice(0, 3),
  {
    key: 'format', prompt: 'Какой формат встречи? Онлайн, офлайн или гибрид. /skip — пропустить.',
    parse: value => optional(value) ? null : Object.keys(formatLabels)
      .find(key => formatLabels[key].toLowerCase() === value.toLowerCase()),
  },
  {
    key: 'where', prompt: 'Укажите название площадки или адрес. /skip — пропустить.',
    parse: value => /https?:\/\//i.test(value) ? undefined : limited(120, '')(value),
  },
  { key: 'payment', prompt: 'Какие условия оплаты? Например, «Бесплатно» или «Донат». /skip — пропустить.', parse: limited(200, '') },
  { key: 'terms', prompt: 'Есть ли другие условия участия? Например, нужна запись. /skip — пропустить.', parse: limited(200, '') },
  ...originalQuestions.slice(5, 7),
  { key: 'host', prompt: 'Кто ведёт встречу, если это другой человек? /skip — пропустить.', parse: limited(160, '') },
  { ...originalQuestions[7], key: 'description' },
]

const saveDraft = (db, id, step, detail) => db.prepare('INSERT OR REPLACE INTO drafts VALUES (?, ?, ?)')
  .run(id, step, JSON.stringify(detail))
const clearDraft = (db, id) => db.prepare('DELETE FROM drafts WHERE user_id=?').run(id)
const startAt = draft => Date.parse(draft.date + 'T' + draft.time + ':00+03:00')
const parsePrompt = 'Перешлите один анонс или вставьте его текст. После разбора вы сможете добавить предстоящие встречи в календарь. /cancel — отменить.'
const adminCommand = /^\/(addevent|parse|publish|cancel|skip|bindings)$/
const parseRequested = (db, id) => db.prepare('SELECT source FROM parse_requests WHERE user_id=?').get(id)

function sourceLink(value, chat) {
  if (value.length > 150) return null
  const match = /^https:\/\/t\.me\/(c\/([1-9]\d*)|[a-z][a-z0-9_]{3,31})\/(?:[1-9]\d*\/)?[1-9]\d*(?:\?single)?$/i.exec(value)
  if (!match || (match[2] && '-100' + match[2] !== String(chat))) return null
  return value
}

function findSource(db, origin, text) {
  if (origin?.type !== 'user' || !origin.sender_user?.id) return null
  const rows = db.prepare('SELECT source FROM jobs WHERE author_id=? AND posted_at=? AND text=? LIMIT 2')
    .all(origin.sender_user.id, origin.date * 1000, text)
  return rows.length === 1 ? rows[0].source : null
}
const commandText = message => message.forward_origin ? '' : message.text?.trim() || ''
const profileName = user => [user?.first_name, user?.last_name].filter(Boolean).join(' ')

export function manualReply(db, config, message, featured = false) {
  const id = message.from?.id
  const input = commandText(message)
  if (!id) return
  const allowed = config.manualUsers.has(id)
  if (/^\/start(?:\s|$)/.test(input)) {
    return { text: allowed
      ? 'Темы и статус дайджеста — /bindings. Добавить встречу вручную — /addevent. Разобрать и добавить анонс — /parse.'
      : 'Бот может присылать вам напоминания. Выберите время напоминания в календаре.',
    showCommands: allowed }
  }
  if (!allowed) {
    if (adminCommand.test(input)) return { text: 'У вашего аккаунта нет доступа к этой команде.' }
    return
  }
  if (input === '/bindings' || (config.botUsername && input.toLowerCase() === '/bindings@' + config.botUsername)) {
    return { text: bindingSummary(db, config), disablePreview: true }
  }
  if (/^\/parse(?:\s|$)/.test(input)) {
    const url = input.slice(6).trim()
    const source = url ? sourceLink(url, config.chat) : null
    if (url && !source) return { text: 'Скопируйте ссылку на сообщение в группе и отправьте /parse со ссылкой через пробел.' }
    db.prepare('INSERT OR REPLACE INTO parse_requests (user_id,source) VALUES (?,?)').run(id, source)
    return { text: parsePrompt }
  }
  if (input === '/addevent') {
    db.prepare('DELETE FROM parse_requests WHERE user_id=?').run(id)
    saveDraft(db, id, 0, { fieldsVersion: 2 })
    return { text: questions[0].prompt + '\n\n/cancel — отменить добавление.' }
  }
  if (input === '/cancel') {
    const cleared = db.prepare('DELETE FROM parse_requests WHERE user_id=?').run(id)
    if (cleared.changes) return { text: 'Проверка разбора отменена.' }
    clearDraft(db, id)
    return { text: 'Черновик закрыт.' }
  }
  const request = parseRequested(db, id)
  if (request) {
    const text = message.text ?? message.caption ?? ''
    if (!text.trim() || input.startsWith('/')) return { text: parsePrompt }
    const links = messageLinks(text, message.entities ?? message.caption_entities)
    const origin = message.forward_origin
    const profile = origin?.sender_user ?? origin?.sender_chat ?? origin?.chat
    const author = profileName(profile) || profile?.title || origin?.sender_user_name || ''
    db.prepare('DELETE FROM parse_requests WHERE user_id=?').run(id)
    return {
      text: 'Проверяю анонс через Groq.',
      preview: {
        text, links: JSON.stringify(links), posted_at: (origin?.date ?? message.date) * 1000,
        author, username: profile?.username, authorLink: telegramProfile(profile?.username),
        authorId: origin?.sender_user?.id, anonymousAdmin: origin?.sender_chat?.id === config.chat,
        source: request.source ?? findSource(db, origin, text) ?? (origin?.type === 'channel' && origin.chat && origin.message_id
          ? supergroupLink(origin.chat) + '/' + origin.message_id : null),
      },
    }
  }
  if (!input) return
  const row = db.prepare('SELECT * FROM drafts WHERE user_id=?').get(id)
  if (!row) {
    if (input === '/publish') return { text: 'Чтобы начать добавление встречи, отправьте /addevent.' }
    return
  }
  const draft = JSON.parse(row.detail)
  const form = draft.fieldsVersion === 2 ? questions : originalQuestions
  if (row.step === form.length) {
    if (input !== '/publish') return { text: 'Отправьте /publish, чтобы добавить встречу, или /cancel, чтобы отменить.' }
    if (startAt(draft) <= Date.now()) {
      saveDraft(db, id, 1, draft)
      return { text: 'Время начала уже прошло. ' + questions[1].prompt }
    }
    const author = profileName(message.from) || 'Организатор'
    const eventId = saveEvent(db, {
      title: draft.title, startsAt: startAt(draft), format: draft.format ?? null, where: draft.where,
      terms: draft.terms, payment: draft.payment ?? '', link: draft.link, durationMinutes: draft.durationMinutes,
      description: descriptionFor(draft), featured, author,
      host: draft.host?.toLowerCase() === author.toLowerCase() ? '' : draft.host ?? '',
      username: message.from.username, authorLink: telegramProfile(message.from.username),
    })
    clearDraft(db, id)
    return { text: 'Встреча «' + getEvent(db, eventId).title + '» добавлена в календарь.', eventId }
  }
  const question = form[row.step]
  if (input.startsWith('/') && !optional(input)) return { text: question.prompt }
  const parsed = question.parse(input)
  if (parsed === undefined) return { text: 'Проверьте ответ. ' + question.prompt }
  draft[question.key] = parsed
  if (question.key === 'time' && startAt(draft) <= Date.now()) {
    saveDraft(db, id, 1, draft)
    return { text: 'Время начала уже прошло. ' + questions[1].prompt }
  }
  const next = form[row.step + 1]
  saveDraft(db, id, row.step + 1, draft)
  if (next) return { text: next.prompt }
  return { text: [
    ...eventLines({ ...draft, startsAt: startAt(draft), description: descriptionFor(draft) }),
    '\n/publish — добавить в календарь\n/cancel — отменить',
  ].filter(Boolean).join('\n') }
}

export async function sendManualReply(message, reply, config, db) {
  const params = { chat_id: message.chat.id, text: reply.text }
  if (reply.disablePreview) params.link_preview_options = { is_disabled: true }
  if (reply.eventId) {
    params.reply_markup = { inline_keyboard: [[{
      text: 'Открыть встречу', url: config.mini.href + '?startapp=event_' + reply.eventId,
    }]] }
  }
  await telegram('sendMessage', params)
  if (reply.preview) await sendParseResults(db, config, message.chat.id, reply.preview)
}

async function sendParseResults(db, config, chatId, preview) {
  const send = (text, reply_markup) => telegram('sendMessage', {
    chat_id: chatId, text, reply_markup, link_preview_options: { is_disabled: true },
  })
  let events
  try {
    events = await extractEvent(preview)
  } catch (error) {
    if (error.status === 429) {
      const wait = error.retryAfter ? ' Повторите /parse через ' + Math.ceil(error.retryAfter) + ' с.'
        : ' Повторите /parse позже.'
      await send('Groq ограничил запросы.' + wait)
    } else {
      await send(error.status ? 'Groq вернул ошибку HTTP ' + error.status + '.'
        : 'Не удалось разобрать анонс через Groq. Повторите /parse.')
    }
    return
  }

  let text = 'Найдено встреч: ' + events.length + '\nДата сообщения для разбора: ' + dateLabel(preview.posted_at)
  if (events.length) text += preview.source ? '\nОригинал: ' + preview.source
    : '\nНет ссылки на оригинал. Чтобы добавить её, повторите /parse со ссылкой на пост через пробел и перешлите анонс.'
  if (preview.author || preview.authorLink) {
    text += '\nАвтор анонса: ' + [preview.author, preview.authorLink].filter(Boolean).join(' · ')
  }
  for (const event of events) {
    for (const [index, line] of eventLines(event).entries()) {
      if (text.length + line.length > 3900) {
        await send(text)
        text = line
      } else {
        text += (index === 0 ? '\n\n' : '\n') + line
      }
    }
  }
  const now = Date.now()
  db.prepare('DELETE FROM parse_previews WHERE expires_at<=?').run(now)
  const upcoming = events.filter(event => event.startsAt > now)
  if (!upcoming.length) {
    await send(text + (events.length ? '\n\nВсе встречи уже начались.' : '\n\nПроверьте, указаны ли дата и время.'))
    return
  }
  let featured = preview.anonymousAdmin
  if (preview.authorId) {
    try {
      const author = await telegram('getChatMember', { chat_id: config.chat, user_id: preview.authorId })
      featured = isAdmin(author.status)
    } catch (error) {
      console.error('Проверка автора анонса: ' + error.message)
    }
  }
  const original = {
    text: preview.text, author: preview.author || 'Автор не указан', username: preview.username,
    authorLink: preview.authorLink, source: preview.source, featured,
  }
  const token = randomBytes(16).toString('hex')
  db.prepare('INSERT INTO parse_previews VALUES (?, ?, ?, ?)')
    .run(token, chatId, now + 86_400_000, JSON.stringify({ events: upcoming, original }))
  const prompt = '\n\nПредстоящих встреч для добавления: ' + upcoming.length + '. Подтвердите в течение суток.'
  if (text.length + prompt.length > 4096) {
    await send(text)
    text = ''
  }
  await send((text + prompt).trim(), { inline_keyboard: [
    [{ text: 'Добавить в календарь', callback_data: 'parse:add:' + token }],
    [{ text: 'Отмена', callback_data: 'parse:cancel:' + token }],
  ] })
}

const dateLabel = timestamp => moscowDay(new Date(timestamp)) + ' ' + timeLabel(timestamp) + ' МСК'
const descriptionFor = draft => (draft.description ?? draft.text ?? '').replace(/https?:\/\/[^\s]+/gi, '').trim()

function eventLines(event) {
  return [
    capitalize(event.title),
    'Когда: ' + dateLabel(event.startsAt),
    event.description && 'Описание: ' + capitalize(event.description),
    event.format && 'Формат: ' + formatLabels[event.format],
    event.where && 'Площадка: ' + event.where,
    event.payment && 'Оплата: ' + event.payment,
    event.terms && 'Условия: ' + event.terms,
    event.durationMinutes && 'Длительность: ' + event.durationMinutes + ' мин.',
    event.host && 'Ведущий: ' + event.host,
    event.link && 'Ссылка: ' + event.link.slice(0, 1000),
  ].filter(Boolean)
}
