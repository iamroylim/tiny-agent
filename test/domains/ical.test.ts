import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { calendar } from '../../src/domains/personal/ical.ts'

const event = {
  id: 'meeting-1',
  title: '周会',
  start: Date.parse('2026-01-02T09:30:00.123+08:00'),
  end: Date.parse('2026-01-02T10:00:00.987+08:00'),
  created: Date.parse('2026-01-01T12:34:56.789Z'),
}

test('exports CRLF-delimited calendar events with UTC timestamps and stable UIDs', () => {
  const first = calendar([event])
  const lines = first.split('\r\n')
  const uid = lines.find(line => line.startsWith('UID:'))
  assert.match(uid ?? '', /^UID:[^\r\n]+$/)
  assert.deepEqual(lines, [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Tiny Personal Agent//Calendar//EN',
    'BEGIN:VEVENT',
    uid,
    'DTSTAMP:20260101T123456Z',
    'DTSTART:20260102T013000Z',
    'DTEND:20260102T020000Z',
    'SUMMARY:周会',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ])

  const second = calendar([
    { ...event, title: '更新后的周会', start: event.start + 60_000 },
    { ...event, id: 'meeting-2\r\nMETHOD:REQUEST' },
  ])
  const uids = second.split('\r\n').filter(line => line.startsWith('UID:'))
  assert.equal(uids.length, 2)
  assert.equal(uids[0], uid)
  assert.notEqual(uids[1], uid)
  assert.doesNotMatch(second, /(?:^|\r\n)(?:METHOD|ORGANIZER|ATTENDEE):/)
  assert.equal(second.match(/\r\nBEGIN:VEVENT\r\n/g)?.length, 2)
})

test('escapes title punctuation and line breaks without injecting calendar properties', () => {
  const title = '中文,计划;反斜杠\\n:议程\r\nATTENDEE:mailto:a@example.com\rEND:VEVENT\n备注\u2028下一行\x00'
  const unfolded = calendar([{ ...event, title }]).replace(/\r\n /g, '')
  assert.ok(unfolded.split('\r\n').includes(
    'SUMMARY:中文\\,计划\\;反斜杠\\\\n:议程\\nATTENDEE:mailto:a@example.com\\nEND:VEVENT\\n备注\\n下一行',
  ))
  assert.doesNotMatch(unfolded, /\r\nATTENDEE:/)
  assert.equal(unfolded.match(/\r\nEND:VEVENT\r\n/g)?.length, 1)
})

test('folds at 75 UTF-8 octets including continuation space and keeps code points intact', () => {
  const title = 'a'.repeat(67) + '😀' + '中文'.repeat(30)
  const result = calendar([{ ...event, title }])
  const lines = result.split('\r\n')
  const summary = lines.findIndex(line => line.startsWith('SUMMARY:'))
  assert.equal(lines[summary], 'SUMMARY:' + 'a'.repeat(67))
  assert.ok(lines[summary + 1].startsWith(' 😀'))
  assert.ok(lines[summary + 2].startsWith(' '))
  for (const line of lines) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75)
    assert.ok(line.isWellFormed())
  }
  assert.ok(result.replace(/\r\n /g, '').split('\r\n').includes(`SUMMARY:${title}`))
})

test('rejects empty calendars, unrepresentable timestamps, and non-increasing end times', () => {
  assert.throws(() => calendar([]), /at least one event/)
  assert.throws(() => calendar([{ ...event, created: Number.NaN }]), RangeError)
  assert.throws(() => calendar([{ ...event, created: Date.UTC(10_000, 0, 1) }]), /four-digit UTC year/)
  assert.throws(() => calendar([{ ...event, end: event.start - 1000 }]), /DTEND must be later/)
  assert.throws(() => calendar([{ ...event, end: event.start + 1 }]), /DTEND must be later/)
})
