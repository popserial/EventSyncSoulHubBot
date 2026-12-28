import { readFileSync } from 'node:fs'
import { groqJson } from './integrations.js'

const calendar = JSON.parse(readFileSync(new URL('./holidays.json', import.meta.url), 'utf8'))
const channel = 'https://t.me/s/p_r_a_z_d_n_i_k'
const dateFormat = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
})
const key = name => name.toLowerCase().replaceAll('ё', 'е').replace(/[«»"“”]/g, '')
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export function channelNames(html, day) {
  const date = dateFormat.format(Date.parse(day)).split(' ').slice(0, 3).join(' ')
  for (const [, body] of html.matchAll(/<div class="tgme_widget_message_text\b[^>]*>([\s\S]*?)<\/div>/g)) {
    const lines = body.split(/<br\s*\/?>/i).map(line => line.replace(/<[^>]*>/g, '')
      .replaceAll('&nbsp;', ' ').replace(/\s+/g, ' ').trim())
    if (!lines[0].startsWith(date + ' ') && lines[0] !== date) continue
    return lines.filter(line => /^[▪▫]\uFE0F?\s/.test(line)).map(line => line.slice(1).replace('\uFE0F', '').trim())
  }
  return []
}

export function selectNames(day, names) {
  const local = calendar[day.slice(5)]
  const approved = new Map(local.map(name => [key(name), name]))
  // Only use known titles or a small set of harmless subjects from the public feed.
  const light = /^день (?:рождественского пряника|горячего какао|имбирного чая|шоколада|варежки|улыбки|подарков|кино|мороженого|объятий|кошек|печенья|пиццы|кофе|снеговика|медведя|шиворот-навыворот)$/u
  const picks = new Map()
  for (const name of names) {
    const id = key(name)
    if (approved.has(id) || light.test(id)) picks.set(id, approved.get(id) || name)
  }
  const fromChannel = picks.size
  for (const [id, name] of approved) {
    if (picks.size >= (fromChannel ? 2 : local.length)) break
    picks.set(id, name)
  }
  return { titles: [...picks.values()].slice(0, 3), fromChannel: Math.min(3, fromChannel) }
}

export const liveHolidays = {
  async feed() {
    const response = await fetch(channel, { signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    return response.text()
  },
  joke: (prompt, titles) => groqJson(prompt, titles, 650, 12_000),
}

export async function holidayBlock(db, day, sources) {
  const cached = db.prepare('SELECT html FROM digest_holidays WHERE day=?').get(day)
  if (cached) return cached.html
  let names = []
  try {
    if (sources.feed) names = channelNames(await sources.feed(), day)
  } catch {
    console.warn('Праздники · лента недоступна, используем календарь')
  }
  const { titles, fromChannel } = selectNames(day, names)
  const style = Date.parse(day) / 86_400_000 % 2
    ? 'Добрая самоирония о психологии и личных границах, без диагнозов.'
    : 'Бытовой юмор, смешная житейская сценка без психологических терминов.'
  const prompt = `Верни JSON {"joke":"..."} с одной шуткой на русском до 160 знаков.
Выбери один праздник из входного списка. Если два легко связать, можно обыграть оба.
Пиши тепло и просто, как друзьям за чаем. Шутка должна быть понятна с первого прочтения.
Избегай натянутых метафор, выдуманных терминов и псевдопсихологических советов.
Не перечисляй праздники, не добавляй новые праздники, даты, ссылки или пояснения.

Образец интонации для двух праздников:
«Если вы не нашли северного оленя, попробуйте принять его отсутствие. А пряник можно просто съесть без чувства вины.»
Пример про один праздник:
«Планировал провести День лени с пользой. Хорошо, что вовремя одумался.»

Придумай свою шутку только про сегодняшние праздники. Не копируй примеры и их персонажей.
Стиль на сегодня: ${style}`
  let joke = ''
  try {
    if (sources.joke) {
      const result = await sources.joke(prompt, titles)
      const line = typeof result?.joke === 'string' ? result.joke.replace(/\s+/g, ' ').trim() : ''
      if (line && line.length <= 180 && !/[@<>]|https?:|www\.|t\.me|[\p{L}\d]\.[\p{L}]{2}/iu.test(line)) joke = line
      else console.warn('Праздники · комментарий не прошёл проверку')
    }
  } catch {
    console.warn('Праздники · Groq недоступен, публикуем без шутки')
  }
  const html = ['🎉 <b>А ещё сегодня</b>', ...titles.map(title => '• ' + escape(title)),
    joke && '\n<i>' + escape(joke) + '</i>'].filter(Boolean).join('\n')
  db.prepare('INSERT INTO digest_holidays(day,html) VALUES (?,?)').run(day, html)
  console.log('Праздники · ' + day + ' · из канала ' + fromChannel + ' из ' + titles.length)
  return html
}
