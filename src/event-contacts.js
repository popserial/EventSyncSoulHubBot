// Only use contact data explicitly present in the post. Never copy digits from the model.
const phone = /(?<![\d/])(?:\+?[78][ \t\u00a0(-]*)?9(?:[ \t\u00a0()–-]*\d){9}(?!\d)/gu
const paymentHint = /(?<!\p{L})(?:донат|оплат[аыу]|перевод|сбп)(?!\p{L})/iu
const registration = /(?<!\p{L})(?:запись|записаться|для записи|регистрация)[ \t:—–\-]*(?:(?:в\s+лс|в\s+личку|через|к|у|пишите)\s*[:—–-]?\s*)?(?:@|https?:\/\/t\.me\/)([a-z][a-z0-9_]{3,31})(?![\w/])/giu

export function redactPhones(value) {
  return value?.replace(phone, '[телефон]')
}

export function paymentDetails(event) {
  const text = event.text ?? [event.payment, event.terms, event.description].filter(Boolean).join('\n')
  const lines = text.replace(/https?:\/\/\S+/gi, '').split(/\r?\n/)
  const candidates = []
  for (const [i, line] of lines.entries()) {
    for (const match of line.matchAll(phone)) {
      const prefix = line.slice(0, match.index).trim() || lines[i - 1] || ''
      if (!paymentHint.test(prefix) || /(?:контакт|запис|вопрос|не перевод|не оплач|не по номеру|не на номер|неверн)/iu.test(prefix)) continue
      if (/\d[ \t-]*$/.test(prefix) || /^[ \t-]*\d/.test(line.slice(match.index + match[0].length))) return { ambiguous:true }
      candidates.push(match[0].replace(/[^\d+]/g, ''))
    }
  }
  if (!candidates.length) return null
  if (new Set(candidates).size !== 1) return { ambiguous: true }
  const bank = text.match(/^[ \t]*банк[ \t]*[:—–-][ \t]*([\p{L} .-]{2,45})[ \t]*$/imu)?.[1]?.trim()
  const recipient = text.match(/^[ \t]*получатель[ \t]*[:—–-][ \t]*([\p{L} .-]{2,60})[ \t]*$/imu)?.[1]?.trim()
  return { phone: candidates[0], bank, recipient }
}

export function publicEvent(event) {
  const { text, ...result } = event
  const original = text ?? [event.terms, event.description].filter(Boolean).join('\n')
  const users = new Set([...original.matchAll(registration)].map(match => match[1].toLowerCase()))
  if (users.size === 1) {
    result.registration = [...users][0]
    if (result.link?.toLowerCase().replace(/\/$/, '') === 'https://t.me/' + result.registration) result.link = null
  }
  result.hasPaymentDetails = Boolean(paymentDetails(event))
  result.description ??= text?.replace(/https?:\/\/\S+/gi, '')
  for (const key of ['title','description','where','payment','terms','host','author']) {
    if (typeof result[key] === 'string') result[key] = redactPhones(result[key])
  }
  if (result.payment?.includes('[телефон]')) {
    result.payment = result.payment.split('[телефон]')[0].replace(/(?:по номеру|на номер|телефон)?[\s:–—-]*$/iu, '').trim() || 'Перевод'
  }
  if (result.hasPaymentDetails && /донат/iu.test(result.payment || '') && !/\d/.test(result.payment)) {
    result.payment = /свободный|добровольный|по желанию/iu.test(result.payment) ? 'Донат по желанию' : 'Донат'
  }
  result.summaryTerms = [result.payment, result.registration ? 'Нужна запись' : result.terms]
    .filter(value => value && !/донат|пожертвован|donation|добровольн\w*[а-яё]* взнос/iu.test(value))
    .join(' · ')
  return result
}
