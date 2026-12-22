import { telegram } from './integrations.js'

const groupCommands = [
  { command: 'bind', description: 'Подключить текущую тему' },
  { command: 'unbind', description: 'Отключить текущую тему' },
]
const privateCommands = [
  { command: 'bindings', description: 'Темы с анонсами и статус дайджеста' },
  { command: 'addevent', description: 'Добавить встречу' },
  { command: 'parse', description: 'Разобрать анонс и добавить встречу' },
  { command: 'skip', description: 'Пропустить поле черновика' },
  { command: 'publish', description: 'Опубликовать готовый черновик' },
  { command: 'cancel', description: 'Отменить текущее действие' },
]
const privateScope = id => ({ type: 'chat', chat_id: id })

async function setMenu(db, scope, commands) {
  db.prepare('INSERT OR IGNORE INTO command_menus VALUES (?)').run(JSON.stringify(scope))
  await telegram('setMyCommands', { scope, commands })
}

export function enablePrivateMenu(db, id) {
  return setMenu(db, privateScope(id), privateCommands)
}

export async function syncCommandMenus(db, config) {
  const commonScopes = [
    { type: 'default' }, { type: 'all_private_chats' }, { type: 'all_group_chats' },
    { type: 'all_chat_administrators' }, { type: 'chat', chat_id: config.chat },
    { type: 'chat_administrators', chat_id: config.chat },
  ]
  // Clear the general menu, including common localized lists set through BotFather.
  for (const scope of commonScopes) {
    for (const language_code of ['', 'ru', 'en']) {
      await telegram('deleteMyCommands', { scope, language_code })
    }
  }

  const menus = new Map()
  for (const id of config.manualUsers) {
    const scope = { type: 'chat_member', chat_id: config.chat, user_id: id }
    menus.set(JSON.stringify(scope), groupCommands)
    if (db.prepare('SELECT 1 FROM contacts WHERE id=?').get(id)) {
      menus.set(JSON.stringify(privateScope(id)), privateCommands)
    }
  }
  for (const { scope } of db.prepare('SELECT scope FROM command_menus').all()) {
    if (menus.has(scope)) continue
    await telegram('deleteMyCommands', { scope: JSON.parse(scope) })
    db.prepare('DELETE FROM command_menus WHERE scope=?').run(scope)
  }
  const failures = []
  for (const [scope, commands] of menus) {
    try {
      await setMenu(db, JSON.parse(scope), commands)
    } catch (error) {
      failures.push(error.message)
    }
  }
  if (failures.length) throw new Error(failures.join(', '))
}
