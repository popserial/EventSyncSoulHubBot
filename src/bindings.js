export const supergroupLink = chat => 'https://t.me/' + (chat.username || 'c/' + String(chat.id).slice(4))
export const groupThread = message => message.is_topic_message && Number.isInteger(message.message_thread_id)
  ? message.message_thread_id : 1
export const groupTarget = (chatId, thread) => ({
  chat_id: chatId,
  ...(thread > 1 ? { message_thread_id: thread } : {}),
})
export const isAdmin = status => ['creator', 'administrator'].includes(status)

export function calendarAccess(user, member, config) {
  const administrator = isAdmin(member.status)
  if (!administrator && member.status !== 'member' && !member.is_member) return null
  return { user, canDelete: administrator || config.manualUsers.has(user.id) }
}

function disconnect(db, thread) {
  const removed = db.prepare('DELETE FROM bindings WHERE thread_id=?').run(thread)
  db.prepare('UPDATE jobs SET run_at=NULL WHERE thread_id=? AND run_at IS NOT NULL').run(thread)
  return removed.changes
}

export function initializeBindings(db, config) {
  // Track changes to the env list so /unbind survives a restart and /bind stays independent.
  db.transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS env_topics (thread_id INTEGER PRIMARY KEY, manual INTEGER NOT NULL)')
    const previous = new Map(db.prepare('SELECT * FROM env_topics').all().map(row => [row.thread_id, row.manual]))
    for (const [thread, manual] of previous) {
      if (config.announcements.has(thread)) continue
      if (!manual) disconnect(db, thread)
      db.prepare('DELETE FROM env_topics WHERE thread_id=?').run(thread)
    }
    for (const thread of config.announcements) {
      if (previous.has(thread)) continue
      const added = db.prepare('INSERT OR IGNORE INTO bindings VALUES (?, ?)').run(thread, '')
      db.prepare('INSERT INTO env_topics VALUES (?, ?)').run(thread, Number(!added.changes))
    }
    if (config.digest) disconnect(db, config.digest)
  })()
}

export function bindingCommand(message, config) {
  if (message?.chat.id !== config.chat || !message.chat.is_forum || message.forward_origin) return
  const match = /^\/(bind|unbind)(?:@([\w]+))?(?:\s+([^\r\n]*))?$/i.exec(message.text?.trim() || '')
  if (!match || (match[2] && match[2].toLowerCase() !== config.botUsername)) return
  return { command: match[1].toLowerCase(), label: (match[3] || '').trim().slice(0, 80) }
}

export function bindingSummary(db, config) {
  const rows = db.prepare(`SELECT thread_id, COALESCE(NULLIF(label,''), name) AS label
    FROM bindings LEFT JOIN topic_names USING (thread_id) ORDER BY thread_id`).all()
  const base = supergroupLink({ id: config.chat })
  const digest = config.digest
    ? 'включён · тема ' + config.digest + ' · ' + String(config.digestHour).padStart(2, '0') + ':00 МСК'
    : 'выключен'
  return ['📋 Мониторинг анонсов', 'Подключено тем: ' + rows.length, '',
    ...rows.map(({ thread_id: id, label }) => {
      const name = label || (id === 1 ? 'Общая тема' : 'Тема')
      return '🟢 ' + name + ' · ID ' + id + (id === 1 ? '' : '\n' + base + '/' + id)
    }), '', '📢 Автоматический дайджест — ' + digest].join('\n')
}

export function bindingReply(db, config, message, command) {
  if (message.sender_chat || !config.manualUsers.has(message.from?.id)) return
  const thread = groupThread(message)
  if (command.command === 'unbind') {
    if (!disconnect(db, thread)) return 'Эта тема не была привязана.'
    return 'Тема отключена. Уже добавленные встречи остаются в календаре.'
  }
  if (command.command !== 'bind') return
  if (thread === config.digest) return 'Эта тема настроена для дайджеста. Привяжите тему с анонсами.'
  db.prepare(`INSERT INTO bindings VALUES (?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET label=excluded.label WHERE excluded.label!=''`)
    .run(thread, command.label)
  db.prepare('UPDATE env_topics SET manual=1 WHERE thread_id=?').run(thread)
  return 'Тема подключена. Бот будет собирать в ней новые анонсы.'
}

export async function deliverBindingReply(message, text, telegram) {
  const thread = groupThread(message)
  let notice = ''
  try {
    await telegram('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id })
  } catch {
    notice = '\n\nНе удалось удалить команду из группы. Она может быть видна участникам.'
  }
  await telegram('sendMessage', {
    chat_id: message.from.id,
    text: 'Тема · ID ' + thread + '\n' + text + notice,
    link_preview_options: { is_disabled: true },
  })
}
