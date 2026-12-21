const tag = /(?:^|[^\p{L}\p{N}_])#анонс(?![\p{L}\p{N}_])/iu
const dateHint = /(?<![\p{L}\d])(?:сегодня|завтра|послезавтра|понедельник|вторник|сред[ау]|четверг|пятниц[ау]|суббот[ау]|воскресенье|пн|вт|ср|чт|пт|сб|вс|\d{4}-\d{2}-\d{2}|(?:0?[1-9]|[12]\d|3[01])(?:[./-](?:0?[1-9]|1[0-2])(?:[./-]\d{2,4})?|\s+(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)))(?:(?![\p{L}\d])|(?=T\d{2}:))/giu
const timeHint = /(?<!\d)(?:[01]?\d|2[0-3])[:.][0-5]\d(?!\d|[./]\d)|(?<!\p{L})в\s*(?:[01]?\d|2[0-3]|час|два|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать)(?![\p{L}\d./:])|(?<!\d)(?:[01]?\d|2[0-3])\s*(?:мск|час(?:а|ов)?)(?!\p{L})/giu
const question = /^(?:подскажите|скажите|уточните|кто знает|когда|где|во сколько|а\s+(?:когда|где|во сколько|будет ли))(?!\p{L})/iu

export function isAnnouncementCandidate(message) {
  const text = message.trim()
  if (tag.test(text)) return true
  if (text.length <= 160 && text.endsWith('?') && question.test(text)) return false
  const dates = [...text.matchAll(dateHint)]
  if (!dates.length) return false
  // A dotted token such as 12.05 may be a date or a time. Require two distinct hints.
  return [...text.matchAll(timeHint)].some(time => dates.some(date =>
    time.index + time[0].length <= date.index || date.index + date[0].length <= time.index,
  ))
}
