const lessons = ['学习路线','首次运行','决策循环','上下文','记忆','工具与权限','恢复与评测']
const routes = ['runs','runs','debug','context','memory','runtime','traces']
const titles = ['开始对话','开始对话','打开三维调试','查看上下文窗口','查看记忆','设置权限','查看 Trace']
const escape = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
function inline(text) {
  return escape(text).replace(/\[([^\]]+)\]\(([^)]+)\)/g,(_,title,path)=>{
    const lesson = /^0([1-6])-/.exec(path)
    return lesson ? '<a class="link" href="#learn/'+lesson[1]+'">'+title+'</a>' : title
  }).replace(/`([^`]+)`/g,'<code>$1</code>').replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>')
}

export async function guidePanel(view,api,id) {
  const docs = await api('/guide')
  const index = /^[0-6]$/.test(id) ? Number(id) : 0
  const [title,...lines] = docs[index].split('\n')
  const nav = lessons.map((label,i)=>'<a aria-current="'+(i===index)+'" href="#learn/'+i+'">'+(i?i+' · ':'')+label+'</a>').join('')
  let html='',code=null
  for (const line of lines) {
    if (line.startsWith('```mermaid')) {
      code = []
      html+='<p>用户提交 → API Server 保存任务 → Worker 准备上下文 → 模型决策</p><p>需要工具时，宿主检查权限、执行并提交回执，随后回到模型决策。模型回答后，系统保存结果并更新会话。</p>'
      continue
    }
    if (line.startsWith('```')) {
      if (code) {if (!code[0]?.startsWith('flowchart')) html+='<pre>'+escape(code.join('\n'))+'</pre>';code=null}
      else code=[]
      continue
    }
    if (code) {code.push(line);continue}
    if (!line || line.startsWith('| ---')) continue
    if (line.startsWith('|') && lines[lines.indexOf(line)+1]?.startsWith('| ---')) continue
    const tag=line.startsWith('## ')?'h2':line.startsWith('> ')?'blockquote':'p'
    const body=line.startsWith('|') ? line.split('|').slice(1,3).join(' · ') : line.replace(/^(## |> )/,'')
    html+='<'+tag+'>'+inline(body)+'</'+tag+'>'
  }
  view.innerHTML='<div class="beginner"><div class="row"><h1>'+escape(title.replace(/^# /,''))+'</h1><a class="link" href="#'+routes[index]+'">'+titles[index]+' ↗</a></div><div class="chapters">'+nav+'</div><article>'+html+'</article></div>'
}
