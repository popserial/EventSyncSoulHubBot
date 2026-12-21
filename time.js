const moscowDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
})

export const moscowDay = (date = new Date()) => moscowDate.format(date)
export const dayStart = day => Date.parse(day + 'T00:00:00+03:00')
export const shiftDay = (day, days) => moscowDay(new Date(dayStart(day) + days * 86_400_000))
export const timeLabel = date => new Intl.DateTimeFormat('ru', {
  timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit',
}).format(date)
