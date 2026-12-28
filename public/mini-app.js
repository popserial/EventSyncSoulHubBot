const tg = window.Telegram?.WebApp
// Some iOS WebViews ignore the viewport scale limit.
document.addEventListener('gesturestart', event => event.preventDefault(), { passive: false })
document.addEventListener('touchmove', event => {
  if (event.touches.length > 1 && event.cancelable) event.preventDefault()
}, { passive: false })
if (tg?.isVersionAtLeast?.('6.9')) {
  tg.setHeaderColor('#171629')
  tg.setBackgroundColor('#171629')
}
tg?.ready()
tg?.expand()

const app = document.querySelector('#app')
const status = document.querySelector('#status')
const dayMs = 86_400_000
const moscow = { timeZone: 'Europe/Moscow' }
const dayFormat = new Intl.DateTimeFormat('en-CA', moscow)
const hm = new Intl.DateTimeFormat('ru', { ...moscow, hour: '2-digit', minute: '2-digit' })
const dateLong = new Intl.DateTimeFormat('ru', {
  ...moscow, weekday: 'short', day: 'numeric', month: 'long',
})
const dateShort = new Intl.DateTimeFormat('ru', { ...moscow, day: 'numeric', month: 'short' })
const weekDay = new Intl.DateTimeFormat('ru', { ...moscow, weekday: 'short' })
const month = new Intl.DateTimeFormat('ru', { ...moscow, month: 'long', year: 'numeric' })
const dayLabel = new Intl.DateTimeFormat('ru', { ...moscow, day: 'numeric', month: 'long' })
const dayDate = day => new Date(day + 'T00:00:00+03:00')
const offsetDay = (day, offset) => dayFormat.format(dayDate(day).getTime() + offset * dayMs)
const capital = string => string[0].toUpperCase() + string.slice(1)
const options = [[1440, 'За 1 день'], [60, 'За 1 час'], [10, 'За 10 мин']]
const formatLabels = { online: 'Онлайн', offline: 'Офлайн', hybrid: 'Гибрид' }

let state
let selected
let week
let query = ''
let noticeTimer

function node(tag, classes, content) {
  const el = document.createElement(tag)
  if (classes) el.className = classes
  if (content) el.textContent = content
  return el
}

function button(text, classes, action) {
  const element = node('button', classes, text)
  element.type = 'button'
  element.addEventListener('click', async () => {
    if (element.disabled) return
    element.disabled = true
    try {
      await action()
    } catch (error) {
      notify(error.message)
    } finally {
      element.disabled = false
    }
  })
  return element
}

function link(text, classes, href) {
  const element = node('a', classes, text)
  element.href = href
  element.target = '_blank'
  element.rel = 'noopener noreferrer'
  if (tg?.initData) element.addEventListener('click', event => {
    event.preventDefault()
    if (element.hostname === 't.me') tg.openTelegramLink(element.href)
    else tg.openLink(element.href)
  })
  return element
}

function notify(message) {
  clearTimeout(noticeTimer)
  status.textContent = message
  status.classList.add('visible')
  noticeTimer = setTimeout(() => status.classList.remove('visible'), 5000)
}

async function api(path = '', method = 'GET') {
  const response = await fetch('/api/events' + path, {
    method, headers: { 'X-Telegram-Init-Data': tg?.initData || '' },
  })
  if (!response.ok) {
    const error = await response.json()
    throw Object.assign(new Error(error.error), { code: error.code, bot: error.bot })
  }
  return response
}

function dateStrip(counts, offset = 0) {
  const strip = node('div', 'week')
  for (let i = 0; i < 7; i++) {
    const day = offsetDay(week, i + offset)
    const date = dayDate(day)
    const { count, featured } = counts.get(day) ?? { count: 0, featured: false }
    const tile = button('', 'day', () => {
      selected = day
      query = ''
      renderList()
    })
    tile.classList.toggle('featured', featured)
    tile.classList.toggle('current', day === selected)
    tile.setAttribute('aria-pressed', String(day === selected))
    tile.setAttribute('aria-label', dateLong.format(date) + ', встреч: ' + count)
    tile.append(
      node('span', '', capital(weekDay.format(date))),
      node('strong', '', dateShort.format(date).split(' ')[0]),
      node('span', 'count', count ? (featured ? '★ ' : '• ') + count : '—'),
    )
    strip.append(tile)
  }
  return strip
}

function shiftDates(days) {
  selected = offsetDay(selected, days)
  week = offsetDay(week, days)
  renderList()
}

function weekSlider() {
  const viewport = node('div', 'week-viewport')
  const track = node('div', 'week-track')
  const counts = new Map()
  for (const event of state.events) {
    const day = dayFormat.format(event.startsAt)
    const entry = counts.get(day) ?? { count: 0, featured: false }
    entry.count++
    entry.featured ||= Boolean(event.featured)
    counts.set(day, entry)
  }
  const strip = dateStrip(counts)
  const rows = new Map([[0, strip]])
  track.append(strip)
  viewport.append(track)
  let start, step, shift = 0, moving = false
  let highlighted = strip.querySelector('.current')
  const anchor = Array.from(strip.children).indexOf(highlighted)
  const translate = x => 'translateX(' + x + 'px)'
  const nearest = () => -Math.sign(shift) * Math.round(Math.abs(shift) / step)

  function ensureRow(index) {
    if (rows.has(index)) return
    const row = dateStrip(counts, index * 7)
    row.inert = true
    row.classList.add('week-neighbour')
    row.style.transform = 'translateX(' + index * 7 * step + 'px)'
    track.append(row)
    rows.set(index, row)
  }

  function highlight(days) {
    const index = anchor + days
    const row = rows.get(Math.floor(index / 7))
    const next = row.children[((index % 7) + 7) % 7]
    if (highlighted === next) return
    highlighted.classList.remove('current')
    next.classList.add('current')
    highlighted = next
  }

  function finish(cancelled) {
    start = null
    if (!shift) return
    const days = cancelled ? 0 : nearest()
    highlight(days)
    moving = true
    const animation = track.animate([
      { transform: translate(shift) }, { transform: translate(-days * step) },
    ], {
      duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 155,
      easing: 'ease-out', fill: 'forwards',
    })
    shift = 0
    animation.onfinish = () => {
      if (!viewport.isConnected) return
      if (days) shiftDates(days)
      else {
        track.style.transform = ''
        animation.cancel()
        for (const [index, row] of rows) {
          if (index) {
            row.remove()
            rows.delete(index)
          }
        }
        moving = false
      }
    }
  }

  viewport.addEventListener('touchstart', event => {
    if (moving) return
    if (event.touches.length !== 1) return finish(true)
    start = event.touches[0]
    step = strip.children[1].getBoundingClientRect().left - strip.children[0].getBoundingClientRect().left
  }, { passive: true })
  viewport.addEventListener('touchmove', event => {
    if (!start) return
    if (event.touches.length !== 1) return finish(true)
    const dx = event.touches[0].clientX - start.clientX
    const dy = event.touches[0].clientY - start.clientY
    if (!shift) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return
      if (Math.abs(dx) < Math.abs(dy) * 1.4) {
        start = null
        return
      }
    }
    if (event.cancelable) event.preventDefault()
    // Follow the finger 1:1, independent of velocity. Only render rows entering view.
    shift = dx
    const position = -shift / (step * 7)
    ensureRow(Math.floor(position))
    ensureRow(Math.ceil(position))
    track.style.transform = translate(shift)
    highlight(nearest())
  }, { passive: false })
  viewport.addEventListener('touchend', event => {
    if (shift && event.cancelable) event.preventDefault()
    finish(false)
  })
  viewport.addEventListener('touchcancel', () => finish(true))
  viewport.addEventListener('click', event => {
    if (moving) event.stopPropagation()
  }, true)
  return viewport
}

function eventCard(event, searching) {
  const card = node('article', event.featured ? 'event highlighted' : 'event')
  const row = node('div', 'summary')
  const label = node('div')
  label.append(node('h2', '', event.title))
  const subtitle = [formatLabels[event.format], event.payment, event.registration ? 'Нужна запись' : event.terms]
    .filter(Boolean).join(' · ')
  if (subtitle) label.append(node('p', 'muted', subtitle))
  const time = node('div', 'time', hm.format(event.startsAt))
  if (searching) time.append(node('small', '', dateShort.format(event.startsAt)))
  if (event.durationMinutes) time.append(node('small', '', event.durationMinutes + ' мин'))
  if (event.featured) time.append(node('span', 'featured-label', '★ Встреча админа'))
  row.append(time, label)
  const actions = node('div', 'actions')
  if (event.startsAt > Date.now()) {
    actions.append(button(event.reminder ? '✓ Напоминание' : 'Напомнить', 'button remind',
      () => openEvent(event, true)))
  }
  actions.append(button('Подробнее →', 'button more', () => openEvent(event)))
  card.append(row, actions)
  return card
}

function renderResults(list) {
  const search = query.trim().toLocaleLowerCase('ru')
  const results = state.events.filter(event => {
    if (search) return [
      event.title, event.description ?? event.text, event.terms, event.payment, event.author, event.host,
      formatLabels[event.format], event.where,
    ]
      .some(value => value?.toLocaleLowerCase('ru').includes(search))
    return dayFormat.format(event.startsAt) === selected
  })
  const heading = node('div', 'heading')
  const date = dayDate(selected)
  const prefix = selected === state.today ? 'Сегодня' : capital(weekDay.format(date))
  heading.append(node('strong', '', search ? 'Результаты поиска' : prefix + ', ' + dayLabel.format(date)),
    node('span', 'muted', 'Встреч · ' + results.length))
  list.replaceChildren(heading, ...results.map(event => eventCard(event, Boolean(search))))
  if (!results.length) list.append(node('p', 'empty', search ? 'Ничего не найдено.' : 'В этот день встреч нет.'))
}

function renderList() {
  tg?.BackButton?.hide()
  const top = node('header', 'top')
  const title = node('div', 'heading')
  title.append(node('span', 'brand', 'SoulHub'), node('h1', '', 'Встречи'))
  const search = node('input', 'search')
  search.type = 'search'
  search.placeholder = 'Поиск по всем встречам'
  search.setAttribute('aria-label', search.placeholder)
  search.value = query
  const calendar = node('nav', 'calendar')
  calendar.setAttribute('aria-label', 'Выбрать день')
  const navigation = node('div', 'navigation')
  const previous = button('‹', 'arrow', () => shiftDates(-7))
  previous.setAttribute('aria-label', 'Предыдущая неделя')
  const next = button('›', 'arrow', () => shiftDates(7))
  next.setAttribute('aria-label', 'Следующая неделя')
  navigation.append(node('strong', '', capital(month.format(dayDate(selected))).replace(/\s*г\.$/, '')),
    previous, button('Сегодня', 'today', () => {
    selected = state.today
    week = offsetDay(selected, -1)
    query = ''
    renderList()
  }), next)
  calendar.append(navigation, weekSlider())
  const searchBox = node('div', 'search-box')
  searchBox.append(search)
  title.append(node('span', 'muted', 'Время МСК'))
  top.append(title, searchBox, calendar)
  const list = node('section', 'events')
  list.setAttribute('aria-label', 'Список встреч')
  search.addEventListener('input', () => {
    query = search.value
    renderResults(list)
  })
  app.replaceChildren(top, list)
  renderResults(list)
}

function field(label, content) {
  const row = node('p')
  row.append(node('strong', '', label + ' '), document.createTextNode(content))
  return row
}

async function downloadCalendar(event, ticketUrl) {
  if (tg?.initData && tg.isVersionAtLeast?.('8.0') && tg.downloadFile && location.protocol === 'https:') {
    tg.downloadFile({ url: ticketUrl, file_name: 'meeting.ics' })
    return
  }
  const response = await api('/' + event.id + '/calendar')
  const url = URL.createObjectURL(await response.blob())
  const file = node('a')
  file.href = url
  file.download = 'meeting.ics'
  document.body.append(file)
  file.click()
  file.remove()
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

function calendarMenu(event) {
  const box = node('div', 'calendar-export')
  const panel = node('div', 'export-options')
  panel.hidden = true
  panel.id = 'export-options'
  const toggle = button('Добавить в мой календарь', 'button soft', async () => {
    if (!panel.hidden) return close()
    toggle.textContent = 'Готовим событие…'
    try {
      await prepare()
      panel.hidden = false
      toggle.setAttribute('aria-expanded', 'true')
      panel.scrollIntoView({ block: 'nearest' })
    } finally {
      toggle.textContent = 'Добавить в мой календарь'
    }
  })
  toggle.setAttribute('aria-controls', panel.id)
  toggle.setAttribute('aria-expanded', 'false')
  function close() {
    panel.hidden = true
    panel.replaceChildren()
    toggle.setAttribute('aria-expanded', 'false')
    toggle.focus()
  }
  async function prepare() {
    // Prepare before the next tap so openLink/share run directly from a user gesture.
    const issued = Date.now()
    const { path } = await (await api('/' + event.id + '/calendar', 'POST')).json()
    const url = new URL(path, location.origin)
    const open = new URL(url)
    open.searchParams.set('open', '1')
    const fresh = action => async () => {
      if (Date.now() - issued < 110_000) return action()
      await prepare()
      notify('Ссылка обновлена. Нажмите ещё раз.')
    }
    const preview = button('Открыть событие', 'button primary', fresh(() => {
      if (tg?.initData && tg.openLink) tg.openLink(open.href)
      else window.open(open.href, '_blank', 'noopener,noreferrer')
    }))
    const download = button('Скачать файл .ics', 'button soft', fresh(() => downloadCalendar(event, url.href)))
    panel.replaceChildren(preview, download)
    if (tg?.platform === 'ios') {
      panel.append(node('p', 'muted', 'Если виден только просмотр, отправьте файл себе и откройте вложение в приложении «Почта».'))
    }
    panel.append(button('Отмена', 'button', close))
    if (navigator.share && navigator.canShare) void addShare(url, download)
  }
  async function addShare(url, download) {
    try {
      const response = await fetch(url)
      if (!response.ok) return
      const file = new File([await response.blob()], 'meeting.ics', { type: 'text/calendar' })
      const data = { files: [file] }
      if (!navigator.canShare(data)) return
      download.before(button('Поделиться файлом…', 'button outline', async () => {
        try {
          await navigator.share(data)
        } catch (error) {
          if (error.name !== 'AbortError') notify('Не удалось передать файл. Попробуйте скачать его.')
        }
      }))
    } catch {
      // Some WebViews expose Web Share but do not support calendar files.
    }
  }
  box.append(toggle, panel)
  return box
}

async function setReminder(event, minutes, box) {
  try {
    await api('/' + event.id + '/reminder' + (minutes ? '/' + minutes : ''), minutes ? 'PUT' : 'DELETE')
  } catch (error) {
    if (error.code !== 'write_access') throw error
    if (tg?.isVersionAtLeast?.('6.9') && tg.requestWriteAccess) {
      const allowed = await new Promise(resolve => tg.requestWriteAccess(resolve))
      if (allowed) {
        for (let attempt = 0; attempt < 3; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 800))
          try {
            await api('/' + event.id + '/reminder/' + minutes, 'PUT')
            event.reminder = minutes
            openEvent(event)
            notify('Напоминание сохранено.')
            return
          } catch (retryError) {
            if (retryError.code !== 'write_access') throw retryError
          }
        }
      }
    }
    box.querySelector('.start-bot')?.remove()
    box.append(link('Открыть чат с ботом и нажать «Старт»', 'start-bot text-link', error.bot))
    notify('После запуска бота выберите время напоминания ещё раз.')
    return
  }
  event.reminder = minutes
  openEvent(event)
  notify(minutes ? 'Напоминание сохранено.' : 'Напоминание отменено.')
}

function paymentBox(event) {
  const box = node('div', 'transfer')
  const hint = 'Сверьте реквизиты с исходным анонсом перед переводом.'
  async function load() {
    box.replaceChildren(node('p', 'muted', 'Загружаем реквизиты…'))
    try {
      const details = await (await api('/' + event.id + '/payment')).json()
      if (!details?.phone) {
        box.replaceChildren(node('p', 'muted', 'Уточните реквизиты в исходном анонсе.'))
        return
      }
      const number = node('strong', 'transfer-number', details.phone)
      const copy = button('Скопировать', 'button outline', async () => {
        try {
          await navigator.clipboard.writeText(details.phone)
          notify('Номер скопирован')
        } catch {
          const selection = window.getSelection()
          selection.selectAllChildren(number)
          if (!document.execCommand?.('copy')) notify('Удерживайте номер, чтобы скопировать его.')
          else notify('Номер скопирован')
        }
      })
      const row = node('div', 'transfer-row')
      row.append(number, copy)
      box.replaceChildren(node('p', '', 'Перевод по номеру телефона'), row)
      if (details.bank) box.append(field('Банк:', details.bank))
      if (details.recipient) box.append(field('Получатель:', details.recipient))
      box.append(node('p', 'muted', hint))
    } catch {
      box.replaceChildren(button('Повторить загрузку реквизитов', 'text-link', load))
    }
  }
  void load()
  return box
}

function openEvent(event, focusReminder = false) {
  tg?.BackButton?.show()
  const details = node('article', event.featured ? 'details featured-details' : 'details')
  details.append(button('← Все встречи', 'text-link back', renderList), node('h1', '', event.title))
  const meta = node('div', 'meta')
  if (event.featured) meta.append(node('p', 'featured-label', '★ Встреча админа'))
  meta.append(field('Когда:', dateLong.format(event.startsAt) + ', ' + hm.format(event.startsAt) + ' МСК'))
  if (formatLabels[event.format]) meta.append(field('Формат:', formatLabels[event.format]))
  const place = event.where?.replace(/https?:\/\/[^\s]+/gi, '').trim()
  if (place) meta.append(field('Где:', place))
  if (event.payment) meta.append(field('Оплата:', event.payment))
  if (event.durationMinutes) meta.append(field('Длительность:', event.durationMinutes + ' мин.'))
  if (event.terms) meta.append(field('Условия:', event.terms))
  if (event.registration) meta.append(field('Запись:', 'В личные сообщения @' + event.registration))
  if (event.host) meta.append(field('Ведущий:', event.host))
  if (event.hasPaymentDetails) meta.append(paymentBox(event))
  const description = event.description ?? event.text?.replace(/https?:\/\/[^\s]+/gi, '')
  details.append(meta, node('p', 'description', description))
  if (event.username && /^[\w]{1,32}$/.test(event.username)) {
    details.append(link('Автор анонса: @' + event.username, 'text-link source', event.authorLink ?? 'https://t.me/' + event.username))
  } else {
    details.append(node('p', 'muted source', 'Автор анонса: ' + event.author))
  }
  if (event.source) details.append(link('Открыть исходное сообщение в группе', 'text-link source', event.source))
  const controls = node('div', 'controls')
  if (event.startsAt > Date.now()) {
    const reminder = node('div', 'reminder')
    reminder.append(node('p', 'muted', 'Напомнить в личные сообщения'))
    const choices = node('div', 'actions')
    for (const [minutes, text] of options) {
      const active = event.reminder === minutes
      const choice = button(text, 'button ' + (active ? 'primary' : 'outline'),
        () => setReminder(event, active ? null : minutes, reminder))
      choice.setAttribute('aria-pressed', String(active))
      choice.disabled = !active && event.startsAt - minutes * 60_000 <= Date.now()
      choices.append(choice)
    }
    reminder.append(choices)
    controls.append(reminder)
  }
  if (event.registration && event.startsAt > Date.now()) {
    const url = new URL('https://t.me/' + event.registration)
    url.searchParams.set('text', 'Здравствуйте! Хочу записаться на встречу «' + event.title + '» ' +
      dayLabel.format(event.startsAt) + ' в ' + hm.format(event.startsAt) + ' МСК.')
    controls.append(link('Написать для записи', 'button primary', url.href))
  }
  if (event.link) controls.append(link('Открыть ссылку встречи', 'button primary', event.link))
  controls.append(calendarMenu(event))
  if (state.isAdmin) {
    controls.append(button('Удалить встречу', 'button danger', async () => {
      if (!window.confirm('Удалить эту встречу из календаря?')) return
      await api('/' + event.id, 'DELETE')
      state.events = state.events.filter(item => item.id !== event.id)
      renderList()
      notify('Встреча удалена.')
    }))
  }
  details.append(controls)
  app.replaceChildren(details)
  if (focusReminder) {
    controls.querySelector('button:not(:disabled)')?.focus()
    controls.scrollIntoView({ block: 'end', behavior: 'smooth' })
  } else {
    window.scrollTo(0, 0)
  }
}

const footer = node('footer', 'contact-footer')
const contact = link('', 'contact-logo', 'https://t.me/Contact175bot')
const logo = node('img')
logo.src = '/175-logo.png'
logo.alt = '175 — связаться с разработчиком в Telegram'
logo.width = 1335
logo.height = 187
contact.append(logo)
footer.append(contact)
app.after(footer)

tg?.BackButton?.onClick(renderList)
try {
  state = await (await api()).json()
  selected = state.today
  week = offsetDay(selected, -1)
  const id = /^event_(\d+)$/.exec(tg?.initDataUnsafe?.start_param || '')?.[1]
  const event = id && state.events.find(item => item.id === Number(id))
  if (event) openEvent(event)
  else renderList()
} catch (error) {
  app.replaceChildren(node('p', 'empty', error.message), button('Повторить', 'button soft retry', () => location.reload()))
} finally {
  app.setAttribute('aria-busy', 'false')
}
