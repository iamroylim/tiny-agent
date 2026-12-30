import { fileLimit, fileBytes, projectBytes, isFilePath } from './project-path.js'

const $ = id => document.getElementById(id)
const entries = files => Object.keys(files).sort()
const size = text => new TextEncoder().encode(text).length
let draft = {}, generation = 0, version
export const draftFiles = () => draft

function show(files, editable) {
  const paths = entries(files)
  $('file-count').textContent = paths.length ? paths.length + ' 个' : ''
  $('clear-files').hidden = !paths.length
  $('files').replaceChildren(...paths.map(path=>{
    const item = document.createElement('div')
    const preview = document.createElement('button')
    preview.type = 'button'
    preview.textContent = path
    preview.title = path
    preview.onclick = () => {
      $('file-name').textContent = path
      $('file-body').textContent = files[path]
      $('file-preview').showModal()
    }
    const bytes = document.createElement('small')
    bytes.textContent = size(files[path]).toLocaleString() + ' B'
    item.append(preview,bytes)
    if (editable) {
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.textContent = '×'
      remove.setAttribute('aria-label','移除 '+path)
      remove.onclick = () => { delete draft[path]; show(draft,true) }
      item.append(remove)
    }
    return item
  }))
}
$('file-close').onclick = () => $('file-preview').close()
$('attach').onclick = $('pick').onclick = () => $('upload').click()
$('folder').onclick = () => $('directory').click()
$('clear-files').onclick = () => { draft={}; show(draft,true); $('file-note').textContent='' }

export function workspaceStart(clear = false) {
  ++generation
  version = null
  if (clear) draft = {}
  $('workspace').hidden = false
  $('file-preview').close()
  $('download').hidden = true
  $('import-files').hidden = $('attach').hidden = false
  $('file-note').textContent = ''
  $('file-help').textContent = '选入的文本文件只在发送时复制到会话。最多 200 个、共 2 MiB。请先移除敏感内容。'
  show(draft,true)
}
export async function workspaceRun(view,api) {
  const {run,path} = view
  if (run.workspaceMode !== 'project') { $('workspace').hidden = true; return }
  const active = run.session?.active === run.id
  const head = run.session && !active ? '?head=1' : ''
  const key = [run.id, (run.toolHistory ?? []).length, run.status, run.session?.revision].join('/')
  if (key === version) return
  version = key
  const request = ++generation
  $('workspace').hidden = false
  $('import-files').hidden = $('attach').hidden = $('download').hidden = true
  $('file-note').textContent = ''
  $('file-help').textContent = active ? '本轮工作副本，完成后发布到会话。' :
    head ? '会话当前版本 · v'+run.session.revision+'，下一轮从这里继续。' : '所选运行的工作副本。'
  try {
    const files = await api(path+'/files'+head)
    if (request !== generation) return
    show(files,false)
    $('download').hidden = !entries(files).length
    $('download').href=path+'/download'+head
    if (!entries(files).length) $('file-help').textContent += ' 暂无文件。可要求模型创建，或在新对话导入。'
  } catch(error) {
    if (request !== generation) return
    version=null
    show({},false)
    $('file-note').textContent = error.message
  }
}
export function setupImport(lock) {
  for (const input of [$('upload'),$('directory')]) input.onchange = async () => {
    const request = ++generation
    lock(true)
    const next = {...draft}
    let bytes = Object.values(next).reduce((sum,text)=>sum+size(text),0)
    let skipped = 0
    try {
      const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
      for (const file of input.files) {
        const path = file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(1).join('/') : file.name
        if (!isFilePath(path) || file.size > fileBytes || Object.hasOwn(next,path)) { skipped++; continue }
        if (entries(next).length>=fileLimit || bytes+file.size>projectBytes) throw Error('所选项目超出 200 个文件或 2 MiB，请改选较小的目录。本次未添加文件。')
        let text
        try { text = decoder.decode(await file.arrayBuffer()) } catch { skipped++; continue }
        if (request !== generation) return
        if (text.includes('\0')) { skipped++; continue }
        next[path]=text
        bytes+=file.size
      }
      if (request !== generation) return
      draft=next
      show(draft,true)
      $('file-note').textContent = skipped ? '跳过 '+skipped+' 个隐藏、重复、过大或不支持的文件。发送前请核对列表。' : ''
    } catch(error) {
      if (request===generation) $('file-note').textContent=error.message
    } finally { input.value=''; lock(false) }
  }
}

const editor = $('guidance-editor')
const form = editor.querySelector('form')
const field = key => form.elements.namedItem(key)
const notice = $('guidance-notice')
function chooseKind() {
  const skill = field('kind').value==='skill'
  $('skill-input').hidden = !skill
  field('skill').disabled = field('description').disabled = !skill
  field('skill').required = field('description').required = skill
  field('content').placeholder = skill ? '说明何时使用这项技能，以及执行步骤。' :
    field('kind').value==='MEMORY.md' ? '项目约定，例如日期统一使用 UTC。' : '例如：修改前先读文件，修改后说明验证结果。'
  notice.textContent = skill ? '发消息时可用 /技能名 调用。工具权限仍然生效。' : '每轮从开局文件读取，单个文件最多 8 KiB。'
}
$('add-guidance').onclick=()=>{form.reset();chooseKind();editor.showModal()}
$('guidance-close').onclick=()=>editor.close()
field('kind').onchange=chooseKind
form.onsubmit=event=>{
  event.preventDefault()
  let path=field('kind').value
  let text=field('content').value.trim()
  if (!text) {notice.textContent='请填写正文。'; return}
  if (path==='skill') {
    const name=field('skill').value
    const description=field('description').value.trim()
    if (!description || size(description)>320) {notice.textContent='技能用途需填写，最多 320 字节。'; return}
    path='skills/'+name+'/SKILL.md'
    text='---\nname: '+JSON.stringify(name)+'\ndescription: '+JSON.stringify(description)+'\n---\n'+text
  }
  const canonical=path=>path.toLowerCase().replace(/^agent\.md$/,'agents.md')
  if (!isFilePath(path) || entries(draft).some(key=>canonical(key)===canonical(path) ||
      key.startsWith(path+'/') || path.startsWith(key+'/'))) {
    notice.textContent='文件路径不可用或已存在。可先移除旧文件。';return
  }
  if (size(text)>8192 || entries(draft).length>=fileLimit ||
      Object.values(draft).reduce((sum,value)=>sum+size(value),size(text))>projectBytes) {
    notice.textContent='资料需小于等于 8 KiB，工作区最多 200 个文件、共 2 MiB。';return
  }
  draft[path]=text
  show(draft,true)
  $('file-note').textContent=''
  editor.close()
}
