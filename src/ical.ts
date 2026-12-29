import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

export function calendar(events: {
  id: string
  title: string
  start: number
  end: number
  created: number
}[]): string {
  if (events.length === 0) {
    throw new RangeError('An iCalendar export requires at least one event')
  }

  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Tiny Personal Agent//Calendar//EN']

  for (const event of events) {
    const start = utcDateTime(event.start)
    const end = utcDateTime(event.end)
    // DATE-TIME has whole-second precision, so both values may format to the same second.
    if (end <= start) {
      throw new RangeError('DTEND must be later than DTSTART at whole-second precision')
    }

    const uid = createHash('sha256').update('tiny-personal-agent:').update(JSON.stringify(event.id)).digest('hex')
    lines.push(
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${utcDateTime(event.created)}`,
      `DTSTART:${start}`,
      `DTEND:${end}`,
      `SUMMARY:${escapeText(event.title)}`,
      'END:VEVENT',
    )
  }

  lines.push('END:VCALENDAR')
  return lines.map(foldLine).join('\r\n') + '\r\n'
}

function utcDateTime(timestamp: number): string {
  const iso = new Date(timestamp).toISOString()
  if (iso.length !== 24) {
    throw new RangeError('iCalendar timestamps require a four-digit UTC year')
  }
  return iso.slice(0, 19).replace(/[-:]/g, '') + 'Z'
}

function escapeText(value: string): string {
  return value.toWellFormed()
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replaceAll('\\', '\\\\')
    .replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, '\\n')
    .replaceAll(',', '\\,')
    .replaceAll(';', '\\;')
}

function foldLine(line: string): string {
  let folded = ''
  let octets = 0

  for (const character of line) {
    const size = Buffer.byteLength(character, 'utf8')
    if (octets + size > 75) {
      folded += '\r\n '
      octets = 1
    }
    folded += character
    octets += size
  }

  return folded
}
