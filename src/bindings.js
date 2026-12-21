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

export function initializeBindings(db, config) {
  if (db.prepare("SELECT 1 FROM state WHERE key='topics_initialized'").get()) return
  if (config.announcements) {
    db.prepare('INSERT OR IGNORE INTO bindings VALUES (?, ?)').run(config.announcements, '')
  }
  db.prepare("INSERT INTO state VALUES ('topics_initialized', 1)").run()
}

export function bindingCommand(message, config) {
  if (message?.chat.id !== config.chat || !message.chat.is_forum) return
  const match = /^\/(bind|bindings|unbind)(?:@([\w]+))?(?:\s+([^\r\n]*))?$/i.exec(message.text?.trim() || '')
  if (!match || (match[2] && match[2].toLowerCase() !== config.botUsername)) return
  return { command: match[1].toLowerCase(), label: (match[3] || '').trim().slice(0, 80) }
}

export function bindingReply(db, config, message, command) {
  if (message.sender_chat || !config.manualUsers.has(message.from?.id)) return
  const thread = groupThread(message)
  if (command.command === 'bindings') {
    const rows = db.prepare('SELECT * FROM bindings ORDER BY thread_id').all()
    if (!rows.length) return 'Активных привязок нет.'
    const base = supergroupLink(message.chat)
    return ['Темы, в которых бот собирает анонсы:', ...rows.map(row => {
      const label = row.label || (row.thread_id === 1 ? 'Общая тема' : 'Тема №' + row.thread_id)
      return '• ' + label + ' · ' + base + '/' + row.thread_id
    })].join('\n')
  }
  if (command.command === 'unbind') {
    const removed = db.prepare('DELETE FROM bindings WHERE thread_id=?').run(thread)
    if (!removed.changes) return 'Эта тема не была привязана.'
    db.prepare('UPDATE jobs SET run_at=NULL WHERE thread_id=? AND run_at IS NOT NULL').run(thread)
    return 'Тема отключена. Уже добавленные встречи остаются в календаре.'
  }
  if (thread === config.digest) return 'Эта тема настроена для дайджеста. Привяжите тему с анонсами.'
  db.prepare(`INSERT INTO bindings VALUES (?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET label=excluded.label WHERE excluded.label!=''`)
    .run(thread, command.label)
  return 'Тема подключена. Бот будет собирать новые анонсы отсюда.'
}
