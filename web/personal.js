const shanghai = 'Asia/Shanghai'
const dateTime = new Intl.DateTimeFormat('zh-CN',{
  timeZone:shanghai, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
})
export const personalTime = value => value ? dateTime.format(new Date(value)) : ''

function nextSaturday(now = new Date()) {
  const date = new Date(now.getTime() + 8*60*60*1000)
  date.setUTCDate(date.getUTCDate() + (6-date.getUTCDay()))
  date.setUTCHours(10,0,0,0)
  if (date.getTime() - 8*60*60*1000 <= now.getTime()) date.setUTCDate(date.getUTCDate()+7)
  return date.toISOString().slice(0,16)
}

const submissions = new Map()
export async function submitPersonalRun(api, task, personal, debug, base) {
  const slot = base?.id ?? personal.kind
  const signature = JSON.stringify([task,personal,debug,base?.revision])
  let attempt = submissions.get(slot)
  if (attempt?.signature !== signature) {
    if (personal.kind==='lesson' && !(Date.parse(personal.start)>Date.now())) throw new Error('请选择未来的上课时间。')
    attempt = {signature,key:crypto.randomUUID(),session:{id:base?.id ?? crypto.randomUUID(),revision:base?.revision ?? 0}}
    submissions.set(slot,attempt)
  }
  const data = await api('/runs',{mode:'personal',task,personal,session:attempt.session,debug},{'Idempotency-Key':attempt.key})
  if (!data?.id) throw new Error('服务端未返回任务 ID，可重试本次提交。')
  if (submissions.get(slot) === attempt) submissions.delete(slot)
  return data.id
}

const kinds = new Map([['lesson','网球课'],['noise','广告静默'],['agenda','查日程'],['chat','对话'],['daily','定时查日程']])
const states = new Map([['queued','排队中'],['running','运行中'],['waiting','待审批'],['paused','已打断'],['done','已结束'],['failed','失败'],['cancelled','已取消']])
const node = (tag,text) => Object.assign(document.createElement(tag),{textContent:text})
export function personalAnswer(kind,answer) {
  if (answer !== 'NO_REPLY') return answer
  if (kind==='noise') return '按广告静默处理。'
  if (kind==='daily') return '未来 7 天暂无安排，本轮保持静默。'
  return answer
}

function calendarRow(event) {
  const item = node('li','')
  item.append(node('strong',event.title),node('small',dateTime.formatRange(new Date(event.start),new Date(event.end))))
  return item
}

function runRow(run) {
  const item = node('li','')
  const link = node('a',run.task)
  link.className='link'
  link.href='#run='+encodeURIComponent(run.id)
  const meta = node('div','')
  meta.className='actions'
  const tag = node('span',states.get(run.status) ?? run.status)
  tag.className='tag'
  tag.dataset.state=run.status
  const time = node('time',personalTime(run.created_at))
  time.dateTime=run.created_at
  meta.append(node('small',kinds.get(run.kind) ?? '个人助手'),tag,time)
  item.append(link,meta)
  const answer = personalAnswer(run.kind,run.answer)
  if (answer) item.append(node('p',answer))
  return item
}

export function personalPanel(view,api) {
  view.innerHTML=`<div class="intro">
    <h1>个人助手</h1>
    <p class="muted">处理日程和通知，看到执行过程后再批准写入日历。时间均为上海时间。</p>
  </div>
  <p id="personal-load-note" role="status" class="notice muted">正在读取个人助手数据…</p>
  <div class="personal-grid">
    <div class="stack">
      <section class="panel personal-examples" aria-labelledby="personal-examples-title">
        <div class="row">
          <h2 id="personal-examples-title">离线体验</h2>
          <label class="personal-mode">执行方式 <select id="personal-debug"><option value="normal">连续运行</option><option value="step">每个工具后暂停</option></select></label>
        </div>
        <form class="personal-example" id="personal-lesson">
          <div><h3>教练确认网球课</h3><p class="muted" id="personal-travel-help">查日历并预留去程时间，空闲时提交一小时课程安排供你批准。</p></div>
          <div class="personal-example-controls">
            <label for="personal-start">上课时间</label><input id="personal-start" type="datetime-local" required>
            <button class="primary" type="submit" data-run="lesson">模拟收到通知</button>
          </div>
        </form>
        <div class="personal-example row">
          <div><h3>收到一条广告</h3><p class="muted">广告静默处理。你仍可查看处理记录。</p></div>
          <button type="button" data-run="noise">模拟收到广告</button>
        </div>
        <div class="personal-example row">
          <div><h3>查看接下来 7 天</h3><p class="muted">读取日历并列出近期安排。</p></div>
          <button type="button" data-run="agenda">查询日程</button>
        </div>
        <p id="personal-case-note" class="notice" role="status"></p>
      </section>
      <form class="panel personal-chat" id="personal-chat">
        <div class="row"><h2>和助手对话</h2><small id="personal-chat-model" role="status">正在检查模型…</small></div>
        <textarea id="personal-task" aria-label="给个人助手的消息" placeholder="例如，帮我查一下最近有哪些安排" maxlength="32000" required disabled></textarea>
        <div class="row"><p id="personal-chat-note" class="notice" role="status"></p><button class="primary" type="submit" data-run="chat" disabled>发送 ↑</button></div>
      </form>
      <section class="panel" aria-labelledby="personal-history-title">
        <h2 id="personal-history-title">近期记录</h2>
        <p id="personal-history-note" class="notice muted">正在读取…</p>
        <ul class="personal-list personal-history" id="personal-history" hidden></ul>
      </section>
    </div>
    <div class="stack">
      <section class="panel" aria-labelledby="personal-calendar-title">
        <div class="row"><h2 id="personal-calendar-title">本地日历</h2><a id="personal-export" class="link" href="/personal/calendar.ics" download hidden>下载 .ics ↓</a></div>
        <p id="personal-calendar-note" class="notice muted">正在读取…</p>
        <ul class="personal-list" id="personal-calendar" aria-labelledby="personal-calendar-title" tabindex="0" hidden></ul>
      </section>
      <form class="panel" id="personal-profile">
        <h2>个人偏好</h2>
        <fieldset disabled>
          <label class="personal-field" for="personal-travel">去程预留时间
            <span><input id="personal-travel" type="number" min="0" max="180" step="1" required> 分钟</span>
          </label>
          <div class="personal-daily">
            <label><input id="personal-daily-on" type="checkbox"> 每日自动查日程</label>
            <input id="personal-daily" type="time" aria-label="每日查询时间（上海时间）" step="60" hidden disabled>
          </div>
          <small class="muted">服务运行时按上海时间检查未来 7 天，结果保存在近期记录中。</small>
          <div class="row"><button type="submit">保存偏好</button><p id="personal-profile-note" class="notice" role="status"></p></div>
        </fieldset>
      </form>
    </div>
  </div>`
  const $ = id => view.querySelector('#personal-'+id)
  const buttons = view.querySelectorAll('[data-run]')
  const form = $('profile')
  const dailyOn = $('daily-on')
  const daily = $('daily')
  const start = $('start')
  let suggestedStart = nextSaturday()
  start.value = suggestedStart
  let profile, ready, reading, saving, sending

  function notice(id,text,error=false) {
    $(id).textContent=text
    $(id).classList.toggle('error',error)
  }
  function controls() {
    for (const button of buttons) button.disabled=!!sending || (button.dataset.run==='chat' && !ready)
    $('task').disabled=!!sending || !ready
    $('debug').disabled=start.disabled=!!sending
    form.querySelector('fieldset').disabled=!profile || !!reading || !!saving
    daily.hidden=daily.disabled=!dailyOn.checked
    daily.required=dailyOn.checked
  }
  function showProfile(data) {
    profile=data
    if (start.value===suggestedStart) {
      suggestedStart=nextSaturday(new Date(Date.now()+profile.travelMinutes*60000))
      start.value=suggestedStart
    }
    $('travel').value=profile.travelMinutes
    dailyOn.checked=profile.daily !== null
    daily.value=profile.daily ?? ''
    $('travel-help').textContent=`按当前偏好预留 ${profile.travelMinutes} 分钟去程时间。空闲时提交一小时课程安排供你批准。`
  }
  function showList(id,rows,draw,empty) {
    $(id).replaceChildren(...rows.map(draw))
    $(id).hidden=!rows.length
    notice(id+'-note',rows.length ? '' : empty)
  }
  async function refresh(background=false) {
    if (reading || saving) return
    reading=true
    if (!background) {
      controls()
      notice('load-note','正在读取个人助手数据…')
    }
    try {
      const data=await api('/personal')
      if (!view.isConnected) return
      if (!background) showProfile(data.profile)
      $('export').hidden=!data.calendar.length
      showList('calendar',data.calendar,calendarRow,'日历暂无安排。')
      showList('history',data.runs,runRow,'暂无处理记录。')
      if (!background) notice('profile-note','')
      notice('load-note','')
    } catch (error) {
      notice('load-note','读取失败。'+error.message+' 可点页面顶部的「刷新」重试。',true)
      if (!profile) {
        notice('calendar-note','日历暂不可用。')
        notice('history-note','近期记录暂不可用。')
      }
    } finally {
      reading=false
      controls()
    }
  }

  dailyOn.onchange=controls
  form.onsubmit=async event=>{
    event.preventDefault()
    if (!profile || saving || reading) return
    saving=true
    controls()
    notice('profile-note','正在保存…')
    try {
      showProfile(await api('/personal/profile',{
        revision:profile.revision,travelMinutes:$('travel').valueAsNumber,daily:dailyOn.checked ? daily.value : null,
      }))
      notice('profile-note','偏好已保存。')
    } catch (error) {
      notice('profile-note',error.status===409 ? '偏好已更新，请刷新后重新填写。' : error.message,true)
    } finally {
      saving=false
      controls()
    }
  }

  async function send(kind,task,personal={kind}) {
    if (sending || location.hash!=='#personal' || (kind==='chat' && !ready)) return
    const id = kind==='chat' ? 'chat-note' : 'case-note'
    if (!task) { notice(id,'请输入消息。',true); return }
    sending=true
    controls()
    notice(id,'正在提交…')
    try {
      const runId=await submitPersonalRun(api,task,personal,$('debug').value)
      if (view.isConnected && location.hash==='#personal') location.hash='run='+encodeURIComponent(runId)
    } catch (error) {
      notice(id,error.message,true)
    } finally {
      sending=false
      controls()
    }
  }
  $('lesson').onsubmit=event=>{
    event.preventDefault()
    const iso=start.value+':00+08:00'
    void send('lesson',`教练已确认网球课，${start.value.replace('T',' ')}（上海时间）开始，时长一小时。`,{kind:'lesson',start:iso})
  }
  view.querySelector('[data-run="noise"]').onclick=()=>void send('noise','收到一条促销广告，请按偏好处理。')
  view.querySelector('[data-run="agenda"]').onclick=()=>void send('agenda','查看接下来 7 天的日程。')
  $('chat').onsubmit=event=>{event.preventDefault();void send('chat',$('task').value.trim())}
  $('task').onkeydown=event=>{
    if (!event.isComposing && event.key==='Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      $('chat').requestSubmit()
    }
  }
  const timer=setInterval(()=>{
    if (profile?.daily && !document.hidden && view.isConnected && !form.contains(document.activeElement)) void refresh(true)
  },15000)
  return {refresh,dispose:()=>clearInterval(timer),setModelState(state) {
    ready=state?.agentReady
    notice('chat-model',state ? ready ? '模型可用' : '接入模型后即可对话' : '正在检查模型…')
    controls()
  }}
}
