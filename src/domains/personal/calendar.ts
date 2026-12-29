import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { agendaArgs, bookArgs, formatBooking, localTime, validRange, type PersonalContext, type PersonalInput } from './agent.ts'
import type { Call, Result } from '../../core/runtime.ts'
import { Conflict } from '../../control/sessions.ts'

const settings = z.strictObject({
  revision:z.int().nonnegative(), travelMinutes:z.int().min(0).max(180),
  daily:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable(),
})
const columns = 'revision,travel_minutes AS "travelMinutes",daily'

// All recurrences use Asia/Shanghai, regardless of the server's timezone.
function nextDaily(daily:string, now:number) {
  const due = Date.parse(localTime(now).slice(0,10)+'T'+daily+':00+08:00')
  return new Date(due > now ? due : due+86400_000)
}

export async function saveProfile(db:Pool, input:unknown, now=Date.now()) {
  const {revision,travelMinutes,daily} = settings.parse(input)
  const {rows:[profile]} = await db.query(`UPDATE tiny_personal_profile SET
    travel_minutes=$1, next_at=CASE WHEN daily IS NOT DISTINCT FROM $2 THEN next_at ELSE $3 END,
    daily=$2, revision=revision+1 WHERE singleton AND revision=$4 RETURNING ${columns}`,
    [travelMinutes,daily,daily ? nextDaily(daily,now) : null,revision])
  if (!profile) throw new Conflict('偏好已更新，请刷新后再保存')
  return profile
}

export async function freezePersonal(tx:PoolClient, input:PersonalInput, now:number):Promise<PersonalContext> {
  const {rows:[profile]} = await tx.query(`SELECT ${columns},next_at FROM tiny_personal_profile WHERE singleton FOR UPDATE`)
  if (input.kind === 'daily') {
    if (!profile.daily || profile.next_at?.toISOString() !== input.due || profile.next_at.getTime() > now) {
      throw new Conflict('定时检查已变更')
    }
    // Advancing the clock and enqueuing the Run must succeed or roll back together.
    await tx.query('UPDATE tiny_personal_profile SET next_at=$1 WHERE singleton',[nextDaily(profile.daily,now)])
  }
  if (input.kind === 'lesson' && Date.parse(input.start)-profile.travelMinutes*60_000 <= now) {
    throw new Conflict('扣除路程后，出发时间必须在未来')
  }
  return {input, now:localTime(now), travelMinutes:profile.travelMinutes, revision:profile.revision}
}

export async function personalView(db:Pool) {
  const {rows:[profile]} = await db.query(`SELECT ${columns} FROM tiny_personal_profile WHERE singleton`)
  const {rows:calendar} = await db.query(`SELECT id,title,starts_at AS start,ends_at AS "end"
    FROM tiny_personal_calendar WHERE ends_at>now() ORDER BY starts_at LIMIT 100`)
  const {rows:runs} = await db.query(`SELECT id,LEFT(task,500) AS task,status,LEFT(answer,1500) AS answer,
    created_at,context#>>'{personal,input,kind}' AS kind FROM tiny_runs
    WHERE context->>'mode'='personal' ORDER BY created_at DESC LIMIT 40`)
  return {profile,calendar,runs}
}

export async function exportCalendar(db:Pool) {
  const {rows} = await db.query<{id:string,title:string,starts_at:Date,ends_at:Date,created_at:Date}>(
    'SELECT * FROM tiny_personal_calendar ORDER BY starts_at')
  return rows.map(r=>({id:r.id,title:r.title,start:r.starts_at.getTime(),end:r.ends_at.getTime(),created:r.created_at.getTime()}))
}

export function bookingProposal(call:Call, id:string) {
  const parsed = bookArgs.safeParse(call.args)
  if (!parsed.success || !validRange(parsed.data)) return
  return {id,tool:'book',path:'个人日历',before:'仅添加一条本地日程，不发送邀请',
    after:formatBooking(parsed.data)+'\n'+JSON.stringify(parsed.data,null,2)}
}

export async function isOccupied(tx:PoolClient, {start,end}:z.infer<typeof agendaArgs>) {
  const {rows:[row]}=await tx.query(`SELECT $1::timestamptz<=clock_timestamp() OR EXISTS (
    SELECT 1 FROM tiny_personal_calendar WHERE starts_at<$2 AND ends_at>$1) AS occupied`,[start,end])
  return row.occupied as boolean
}

// Called inside owned(). The Run lock fences stale workers. The profile row serializes
// overlapping calendar writes across different Runs, even when no event exists yet.
export async function calendarTool(tx:PoolClient, call:Call, id:string, runId:string, approved:boolean):Promise<Result> {
  if (call.name === 'agenda') {
    const range = agendaArgs.safeParse(call.args)
    if (!range.success || !validRange(range.data)) return {status:'error',text:'请更正起止时间后重试，起止都用 YYYY-MM-DDTHH:mm:ss+08:00，结束须晚于开始。'}
    const {rows} = await tx.query(`SELECT title, starts_at, ends_at FROM tiny_personal_calendar
      WHERE starts_at<$2 AND ends_at>$1 ORDER BY starts_at LIMIT 30`,[range.data.start,range.data.end])
    return {status:'ok',text:JSON.stringify(rows.map(r=>({
      title:r.title,start:localTime(r.starts_at.getTime()),end:localTime(r.ends_at.getTime()),
    })))}
  }
  if (call.name !== 'book' || !approved) return {status:'denied',text:'未获批准'}
  const args = bookArgs.parse(call.args)
  const {title,start,end} = args
  await tx.query('SELECT 1 FROM tiny_personal_profile WHERE singleton FOR UPDATE')
  const {rows:[previous]} = await tx.query(`SELECT run_id=$2 AND title=$3 AND starts_at=$4 AND ends_at=$5 AS matches
    FROM tiny_personal_calendar WHERE id=$1`,[id,runId,title,start,end])
  if (previous && !previous.matches) throw new Error('Personal receipt mismatch')
  if (!previous) {
    if (await isOccupied(tx,args)) return {status:'error',text:'时间冲突或出发时间已过，未写入日历。'}
    await tx.query('INSERT INTO tiny_personal_calendar(id,run_id,title,starts_at,ends_at) VALUES ($1,$2,$3,$4,$5)',
      [id,runId,title,start,end])
  }
  return {status:'ok',text:'已写入本地日历。'+formatBooking(args)}
}
