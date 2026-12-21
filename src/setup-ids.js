import { groupThread } from './bindings.js'
import { telegram } from './integrations.js'

async function showIds() {
  if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error('Укажите TELEGRAM_BOT_TOKEN в .env.')
  const bot = await telegram('getMe', {})
  const command = '/ids@' + bot.username
  const updates = await telegram('getUpdates', {
    limit: 100, timeout: 0, allowed_updates: ['message', 'edited_message', 'callback_query'],
  })
  const userIds = new Set()
  const topics = new Map()
  for (const { message } of updates) {
    if (!message?.text) continue
    if (message.chat.type === 'private' && message.from?.id && /^\/start(?:\s|$)/.test(message.text)) {
      userIds.add(message.from.id)
    }
    if (message.chat.is_forum && message.text.trim().toLowerCase() === command.toLowerCase()) {
      const topic = groupThread(message)
      topics.set(message.chat.id + '/' + topic, [message.chat.id, topic])
    }
  }
  for (const id of userIds) {
    console.log('MINI_APP_USER_IDS=' + id)
    console.log('MANUAL_EVENT_USER_IDS=' + id)
  }
  for (const [chat, topic] of topics.values()) {
    console.log('TELEGRAM_CHAT_ID=' + chat)
    console.log('ANNOUNCEMENT_THREAD_ID=' + topic)
  }
  if (!userIds.size) console.log('Отправьте /start в личный чат с @' + bot.username + ' и повторите команду.')
  if (!topics.size) console.log('Отправьте ' + command + ' в теме с анонсами и повторите команду.')
}

try {
  await showIds()
} catch (error) {
  console.error(error.message)
  if (error.status === 409) console.error('Для получения ID остановите другой процесс бота и проверьте, выключен ли вебхук.')
  process.exitCode = 1
}
