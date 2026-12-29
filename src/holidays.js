import { readFileSync } from 'node:fs'
import { dayStart, moscowDay, shiftDay } from './time.js'

const calendar = JSON.parse(readFileSync(new URL('./holidays.json', import.meta.url), 'utf8'))
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export function parseJokes(raw) {
  const entries = JSON.parse(raw.replace(/^\uFEFF/, ''))
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw Error('Нужен объект с датами')
  const jokes = new Map()
  const seen = new Set()
  for (const [day, line] of Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(dayStart(day)) || moscowDay(dayStart(day)) !== day)
      throw Error('Неверная дата ' + day)
    const joke = typeof line === 'string' ? line.trim() : ''
    if (!joke || joke.length > 180 || /[\r\n]/.test(joke)) throw Error('Проверьте длину текста за ' + day)
    const key = joke.toLowerCase().replaceAll('ё','е').replace(/[^\p{L}\d]/gu, '')
    if (seen.has(key)) throw Error('Повтор шутки за ' + day)
    seen.add(key)
    jokes.set(day, joke)
  }
  return jokes
}

function loadJokes() {
  try {
    return parseJokes(readFileSync(new URL('./jokes.json', import.meta.url), 'utf8'))
  } catch (error) {
    console.error('Не удалось загрузить src/jokes.json:', error.message)
    return new Map()
  }
}

const jokes = loadJokes()

export function holidayBlock(db, day, stock = jokes) {
  const cached = db.prepare('SELECT html FROM digest_holidays WHERE day=?').get(day)
  if (cached) return cached.html
  const titles = calendar[day.slice(5)]
  const joke = stock.get(day)
  const html = ['🎉 <b>А ещё сегодня</b>', ...titles.map(title => '• ' + escape(title)),
    joke && '\n<i>' + escape(joke) + '</i>'].filter(Boolean).join('\n')
  db.prepare('INSERT INTO digest_holidays(day,html) VALUES (?,?)').run(day, html)
  return html
}

// Check the next 30 days, including holes inside a partially updated file.
export async function warnJokeStock(db, config, send, now = Date.now(), stock = jokes) {
  if (!config.digest || !config.manualUsers?.size) return
  const day = moscowDay(now)
  if (now < dayStart(day) + config.digestHour * 3600000) return
  let left = 0
  while (left <= 30 && stock.has(shiftDay(day, left))) left++
  if (left > 30) return
  // Today's digest may have been posted by an earlier version before the first dated joke.
  if (!left && stock.has(shiftDay(day, 1)) &&
      db.prepare('SELECT 1 FROM digest_holidays WHERE day=? AND html LIKE ?').get(day, '%<i>%')) return
  const gap = shiftDay(day, left)
  const stage = left > 7 ? 30 : left > 1 ? 7 : left
  // An exhausted collection stays in the same alert state until new dates are added.
  const marker = left ? gap : [...stock.keys()].filter(date => date < day).sort().pop() || 'empty'
  const text = (left ? '📅 Запас шуток для дайджеста заканчивается. Дней с шутками, включая сегодня — ' + left +
    '. Первая дата без шутки — ' + gap.split('-').reverse().join('.') + '.' :
    '📅 На сегодня нет шутки. Проверьте файл и логи запуска. Дайджест продолжит выходить с праздниками.') +
    '\n\nОбновите src/jokes.json в GitHub и обновите бота на BotHost.'
  for (const id of config.manualUsers) {
    if (db.prepare('SELECT 1 FROM joke_alerts WHERE recipient=? AND marker=? AND stage=?').get(id, marker, stage)) continue
    try {
      await send('sendMessage', { chat_id: id, text })
      db.prepare('INSERT INTO joke_alerts VALUES (?,?,?)').run(id, marker, stage)
    } catch (error) {
      console.warn('Не удалось отправить предупреждение о шутках. Повтор через час.', error.message)
    }
  }
}
