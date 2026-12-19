let job
const live=document.getElementById('live')
live.onclick=()=>{
 if(job){live.dispatchEvent(new Event('scopus-stop'));if(job)finishLive('已停止。');return}
 const st=state,rows=[...chosen()]
 if(!rows.length){st.msg='请先检索学者。';render();return}
 const batch=rows.map(x=>{
  let country=x.country||''
  if(/^[A-Z]{2}$/.test(country))country=new Intl.DisplayNames(['en'],{type:'region'}).of(country)
  return {nameWos:x.name,affiliation:x.affiliation||'',country,scopusId:x.v?.id||x.sid||null}
 })
 job={st,rows,batch,n:0,hits:0}
 st.abort=new AbortController()
 st.msg='正在连接同一窗口的 Scopus…'
 live.dataset.batch=JSON.stringify(batch)
 render()
 const current=job
 setTimeout(()=>{
  if(job===current&&!job.ready)finishLive('未连接本机扩展。首次使用请在已登录 Scopus 的 Chrome 或 Edge 扩展管理页开启开发者模式，加载已解压的 ScopusDesk 文件夹。刷新两个页面后重试。')
 },1500)
}
function finishLive(message){
 const {st,n,hits,rows}=job
 st.msg=message+' 本次核验 '+n+' / '+rows.length+'，回填 '+hits+'，待确认 '+(n-hits)+'。'
 st.abort=null
 delete live.dataset.batch
 job=null
 render()
}
live.addEventListener('scopus-result',()=>{
 if(!job)return
 const r=JSON.parse(live.dataset.reply)
 delete live.dataset.reply
 if(r.end)return finishLive(r.end)
 if(r.ready){job.ready=true;delete live.dataset.batch;return}
 const {st,rows,batch,n}=job
 if(n!==r.i||!rows[n])return
 const x=rows[n],sid=batch[n].scopusId
 if(r.sid&&st.items.some(y=>y!==x&&String(y.v?.id||y.sid)===String(r.sid)))x.reason='本次未确认 · 作者 ID 与其他记录重复'
 else if(Number.isSafeInteger(r.h)&&r.h>=0&&/^[1-9]\d*$/.test(r.sid)&&(!sid||String(sid)===String(r.sid))){
  const now=new Date()
  x.v={id:r.sid,h:r.h,live:true,method:'浏览器核验 '+now.toLocaleString('zh-CN'),checked:now.toISOString()}
  x.sid=r.sid;x.reason='';job.hits++
 }else x.reason='本次未确认 · '+(r.note||'作者 ID 或指标待核')
 job.n++
 st.msg='Scopus 已核验 '+job.n+' / '+rows.length+'，回填 '+job.hits+'。'
 if(state===st)render()
})

const $=id=>document.getElementById(id), esc=v=>String(v??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';'), link=(url,title)=>/^https?:\/\//i.test(url)?'<a target="_blank" rel="noopener noreferrer" href="'+esc(url)+'">'+esc(title)+' ↗</a>':esc(title), tag=v=>'<span class="tag">'+esc(v)+'</span>'
const zone=c=>'AU AT BE BG CA CN HR CY CZ DK EE FI FR DE GR HK HU IS IE IL IT JP LV LI LT LU MO MT NL NZ NO PL PT RO SG SK SI KR ES SE CH TW GB US'.split(' ').includes(c)?1:'DZ AR BH BY BA BR CL CO CR CU EC EG GF GE GY MY MX MA MK MP OM PE QA SA RS ZA TH TR UA AE UY VN'.split(' ').includes(c)?2:0
const modes=[['REVIEWERS','按论文主题查找审稿人',['graph neural networks','medical imaging','time series forecasting']],['EDITORS','寻找客座编辑与编委',['knowledge extraction','explainable AI','data mining']],['CONFERENCES','查找会议与重要日期',['AI','CVPR','NLP','全部会议']]]
let mode=0,state,visible=[],page=0
const states=modes.map(()=>({items:[],selected:new Set(),msg:'',q:'',filter:'',scope:0,sort:0,busy:false}))
const options=(id,values)=>$(id).innerHTML=values.map(x=>'<option>'+x+'</option>').join('')
const today=()=>new Date().toISOString().slice(0,10)
const year=new Date().getFullYear()
const isEvent=()=>mode===2
function switchMode(i){
 if(state)Object.assign(state,{q:$('q').value,filter:$('filter').value,scope:$('scope').selectedIndex,sort:$('sort').selectedIndex,page})
 mode=i;state=states[i];page=state.page||0
 document.querySelectorAll('nav button').forEach((b,n)=>{b.className=n===i?'on':'';b.onclick=()=>switchMode(n)})
 const [name,title,examples]=modes[i]
 $('label').textContent='0'+(i+1)+'   /   '+name;$('headline').textContent=title
 $('q').placeholder=isEvent()?'会议简称、领域或地点，留空查看全部':'英文研究主题或种子论文 DOI'
 $('examples').replaceChildren(...examples.map(x=>{const b=document.createElement('button');b.textContent=x;b.onclick=()=>{$('q').value=x==='全部会议'?'':x;$('search').requestSubmit()};return b}))
 $('privacy').textContent=isEvent()?'实时查询公开会议日历和 Crossref。论文集用于追溯往届会议，日期以官网为准。':'检索词将发往 OpenAlex、Europe PMC，必要时使用 Crossref。请勿输入未公开稿件全文或个人信息。'
 $('q').value=state.q;$('filter').value=state.filter
 options('scope',isEvent()?['全部日期','尚未结束','仍可投稿','日期待定','只看会议日历','只看论文集']:['全部候选','待核 Scopus','H 符合门槛','排除明显不符','有 Scopus 记录','有历史 H','有 OpenAlex H','按 OpenAlex 初筛','本次原文核对','无可用 H','本次浏览器核验'])
 options('sort',isEvent()?['开会日期','截稿日期','名称']:['检索相关度','相关论文数','最近发文','姓名'])
 $('scope').selectedIndex=state.scope;$('sort').selectedIndex=state.sort
 $('live').hidden=$('profiles').hidden=$('check').hidden=$('import').hidden=isEvent();render()
}
function metric(x){
 if(x.v&&Number.isInteger(x.v.h))return {value:x.v.h,source:'Scopus'}
 if(Number.isInteger(x.h)&&x.h>=0)return {value:x.h,source:'OpenAlex'}
 return {value:null,source:''}
}
function verdict(x){
 const z=zone(x.country),{value:h,source}=metric(x)
 const via=source==='OpenAlex'?'OpenAlex 初筛 · ':'Scopus · '
 if(mode===0){
 if(x.type==='company'||(x.country&&!z)||(x.recentWorks!=null&&x.recentWorks<7))return '初筛不符'
 if(!z)return '分区待核'
 if(h==null)return 'H 待核 ≥ '+(z===1?4:9)
 return via+(h>=(z===1?4:9)?'H 达标':'H 不符')
 }
 if(!x.papers.some(p=>p.year>=year-1))return '近作待核'
 if(x.country&&z!==1&&!['MY','TR','BR','ZA','CL','MX','CO','RS','TH'].includes(x.country))return '初筛不符'
 if(h==null)return 'GE / EB 待核'
 return via+(h>=20?'EB · H 达标':h>=10&&h<=18?'GE · H 达标':'H 不符')
}
function row(x){
 const p=x.papers?.[0]
 return '<article><input aria-label="选择 '+esc(x.name)+'" type="checkbox" data-pick="'+x.idx+'" '+(state.selected.has(x)?'checked':'')+'><div><b>'+esc(x.name||x.acronym)+'</b> '+(isEvent()?tag(x.acronym||x.category||'会议')+'<div>'+esc(x.location||'地点待定')+' · '+esc(x.start||'日期待定')+esc(x.end&&x.end!==x.start?' – '+x.end:'')+'</div>'+(x.source.startsWith('Crossref')?'':tag('截稿 '+(x.deadline||'待核')))+'　'+esc(x.source)+'　'+link(x.url,x.source.startsWith('Crossref')?'论文集 DOI':'会议官网'):
 tag(verdict(x))+'<div>'+esc(x.affiliation||'机构待核')+' · '+esc(x.country||'地区待核')+'</div>'+tag(x.v?'Scopus H '+x.v.h+' · '+x.v.method:x.ref?'Scopus 历史 H '+x.ref.h+' · '+x.ref.year+' 年末，待核':'Scopus H 待核')+tag('OpenAlex H '+(x.h??'—')+(x.oaUpdated?' · 档案更新 '+x.oaUpdated:''))+tag('近五年 '+(x.recentWorks??'—')+' 篇')+'<div class="meta">'+esc(p?.year||'')+'　'+link(p?.url||(p?.doi?'https://doi.org/'+p.doi:''),p?.title||'论文待核')+'</div>'+(x.sid?link('https://www.scopus.com/authid/detail.uri?authorId='+x.sid,'Scopus '+x.sid):'')+' '+esc(x.reason||''))+'</div><button data-view="'+x.idx+'">查看详情</button></article>'
}
function render(){
  $('live').textContent=job?.st===state?'停止 Scopus 核验':'一键核验 Scopus'
 $('live').disabled=job?job.st!==state:!!(state.busy||state.checking||state.abort)
 $('profiles').disabled=$('import').disabled=!!job
 $('check').disabled=job?.st===state||(!state.abort&&!!state.checking)||state.busy;$('check').textContent=state.abort?'停止核对':'刷新 OpenAlex H';$('message').textContent=state.msg;$('connection').textContent=isEvent()?'':(state.connection||'')+(state.items.length?' 已有 H '+state.items.filter(x=>metric(x).value!=null).length+' / '+state.items.length+'。':'');$('go').disabled=state.busy||!!state.abort;$('go').textContent=state.busy?'检索中…':'检索'
 $('workspace').hidden=!state.items.length
 const f=$('filter').value.trim().toLowerCase(),s=$('scope').selectedIndex,t=$('sort').selectedIndex
 visible=state.items.filter(x=>(!f||JSON.stringify(x).toLowerCase().includes(f))&&(isEvent()?[true,(x.end||x.start)>=today(),x.deadline>=today(),!x.start,!x.source.startsWith('Crossref'),x.source.startsWith('Crossref')][s]:[true,!x.v,verdict(x).includes('达标'),!verdict(x).includes('不符'),!!x.v,!!x.ref,x.h!=null,!x.v&&x.h!=null,!!x.v?.pasted,!x.v&&x.h==null,!!x.v?.live][s]))
 const latest=x=>Math.max(0,...x.papers.map(p=>p.year||0))
 if(isEvent()){const k=['start','deadline','name'][t];visible.sort((a,b)=>{const group=x=>t===2?0:x.source.startsWith('Crossref')?3:!x[k]?2:x[k]<today()?1:0;return group(a)-group(b)||(group(a)===3?-1:1)*String(a[k]||'').localeCompare(String(b[k]||''))})}
 else if(t)visible.sort((a,b)=>t===1?b.papers.length-a.papers.length:t===2?latest(b)-latest(a):a.name.localeCompare(b.name))
 const n=Math.ceil(visible.length/15);page=Math.min(page,Math.max(0,n-1))
 $('count').textContent=visible.length+' / '+state.items.length+(isEvent()?' 场会议':' 位候选')
 $('picked').textContent='已选 '+state.selected.size
 $('all').checked=!!visible.length&&visible.every(x=>state.selected.has(x))
 $('results').innerHTML=visible.slice(page*15,page*15+15).map(row).join('')||'<p>　当前筛选没有匹配记录。</p>'
 $('pages').innerHTML=n>1?'<button id="prev">上一页</button> '+(page+1)+' / '+n+' <button id="next">下一页</button>':''
 if(n>1){$('prev').disabled=!page;$('next').disabled=page===n-1;$('prev').onclick=()=>{page--;render();$('workspace').scrollIntoView()};$('next').onclick=()=>{page++;render();$('workspace').scrollIntoView()}}
}
$('search').onsubmit=async e=>{
 e.preventDefault();const st=state,q=$('q').value.trim(),events=isEvent()
 if(st.busy||st.abort)return
 if(!events&&!q){$('q').focus();return}
 st.busy=true;st.msg='正在读取公开数据源…';render()
 try{
 const {items,errors=[],personal}=await (events?meetings(q):discover(q))
 if(!events)for(const x of items)if(Number.isInteger(x.h))x.oaChecked=new Date().toISOString()
 if(!events)st.connection=(personal?'OpenAlex 个人通道':'公开检索')+' · 初筛优先采用 Scopus 核验记录，缺失时采用 OpenAlex H。批量刷新查询 OpenAlex 和 ORCID，历史 H 不参与筛选。'
 st.checking=false;st.items=items.map((x,idx)=>({...x,idx,papers:x.papers||[]}));st.selected.clear()
 st.msg=(items.length?'更新于 '+new Date().toLocaleString()+'　·　'+[...new Set(items.map(x=>x.source))].join(' / '):errors.length?'未能取得结果，请重试或更换检索词。':'没有匹配结果，请尝试更宽泛的关键词。')+(errors.length?'　部分查询未完成。'+[...new Set(errors.map(x=>String(x?.message||x).replace(/OpenAlex.*429.*/,'OpenAlex 匿名额度受限').split(/https?:/)[0].slice(0,85)))].slice(0,2).join(' / '):'')
 if(!events&&st.items.length){
  const before=st.msg,itemsNow=st.items
  st.checking=true
  import('./verify.js?v=5').then(m=>m.batch(itemsNow)).then(summary=>{if(st.items===itemsNow&&st.msg===before)st.msg=before+'\n'+summary}).catch(()=>{if(st.items===itemsNow)st.msg+='　历史快照暂不可用。'}).finally(()=>{if(st.items===itemsNow)st.checking=false;if(st===state)render()})
 }

 st.filter='';st.scope=st.sort=st.page=0
 if(st===state){page=0;$('filter').value='';$('scope').selectedIndex=$('sort').selectedIndex=0}
 }catch{st.msg='检索未完成，可能是网络、访问限制或数据源超时。'+(st.items.length?'保留上次结果。':'')}
 finally{st.busy=false;if(st===state)render()}
}

$('results').onclick=e=>{
 const {pick,view}=e.target.dataset
 if(pick!=null){const x=state.items[pick];state.selected[e.target.checked?'add':'delete'](x);render()}
 if(view==null)return
 const x=state.items[view],q=encodeURIComponent(x.name+' '+(x.affiliation||'')),d=$('detail')
 d.innerHTML='<form method="dialog"><button>关闭 ×</button></form><h2>'+esc(x.name)+'</h2>'+(isEvent()?'<p>'+esc(x.acronym)+' · '+esc(x.category)+'</p><p>'+esc(x.location)+'　'+esc(x.start)+' 至 '+esc(x.end)+'</p><p>截稿 '+esc(x.deadline||'待核')+'</p>'+link(x.url,x.source.startsWith('Crossref')?'论文集 DOI':'会议官网')+'　'+esc(x.source):
 '<p>'+esc(x.affiliation||'机构待确认')+' · '+esc(x.country)+'　'+tag(verdict(x))+'</p><p>'+esc(x.email?'论文邮箱线索（待核） '+x.email:'')+'　'+link(x.url,x.source)+'　'+(x.orcid?link('https://orcid.org/'+String(x.orcid).split('/').pop(),'ORCID'):'')+'　'+link('https://scholar.google.com/citations?view_op=search_authors&mauthors='+q,'Scholar')+'　'+link('https://www.google.com/search?q='+q+'+university+faculty+email','机构与邮箱')+'</p><p>'+link((x.v||x.sid)?'https://www.scopus.com/authid/detail.uri?authorId='+(x.v?.id||x.sid):'https://www.scopus.com/freelookup/form/author.uri','Scopus 作者核对')+'　'+esc(x.v?'H '+x.v.h+' · '+x.v.method:x.ref?'截至 '+x.ref.year+' 年末 H '+x.ref.h+' · '+x.ref.name+' · '+x.ref.affiliation+'（姓名、机构匹配，待核）':'尚未核验')+'</p><small>'+esc(mode===0?'审稿初筛按分区核对 H 门槛（一区 4、二区 9）和近五年 ≥7 篇。请核实方法匹配、现职、在读状态、合著与同机构冲突。':'GE 的 H 为 10–18，EB ≥20。请核对最近两年相关成果、地区与任职机构、现任编委身份及工作负荷。')+' 所有角色仍待 SuSy 核对。</small><h3>相关论文</h3>'+x.papers.map(p=>'<p>'+esc(p.year)+'　'+link(p.url||(p.doi?'https://doi.org/'+p.doi:''),p.title)+'</p>').join(''))
 d.showModal()
}
$('settings').onclick=()=>$('config').showModal()
$('clear').onclick=()=>document.querySelectorAll('input[type=password]').forEach(x=>x.value='')
$('all').onchange=()=>{visible.forEach(x=>state.selected[$('all').checked?'add':'delete'](x));render()}
for(const id of ['filter','scope','sort'])$(id).oninput=()=>{page=0;render()}
const chosen=()=>state.selected.size?[...state.selected]:visible
$('export').onclick=()=>{
 const records=chosen().map(x=>isEvent()?[x.name,x.acronym,x.start,x.end,x.deadline,x.location,x.url,x.source,x.category]:[x.id,x.v?.id||x.sid,x.v?.h,x.v?.method,x.v?.checked||'',metric(x).source,metric(x).value,x.oaUpdated,x.oaChecked,x.ref?.h,x.ref?.year,x.name,x.affiliation,x.country,x.orcid,x.email,x.h,x.recentWorks,x.source,x.url,verdict(x),x.papers.map(p=>p.title).join(' | '),x.papers.map(p=>p.doi||p.url).join(' | '),x.reason])
 const header=isEvent()?'name,acronym,start,end,deadline,location,url,source,category':'id,scopusId,h,verification,Scopus_checked_at,screening_source,screening_h,OpenAlex_updated,OpenAlex_retrieved,Scopus_H_historical_unconfirmed,as_of_year,name,affiliation,country,orcid,email_lead_unverified,OpenAlex H,recentWorks,source,url,screening,papers,links,note'
 const csv=records.map(r=>r.map(x=>'"'+String(x??'').replace(/^([\s]*[=+@-])/,"'$1").replaceAll('"','""')+'"').join(',')).join('\r\n')
 const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['\ufeff'+header+'\r\n'+csv],{type:'text/csv'}));a.download=modes[mode][0]+'-'+today()+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000)
}
$('import').onclick=()=>{$('feedback').textContent='';$('file').value='';$('upload').showModal()}
$('file').onchange=async()=>{
 const f=$('file').files[0];if(!f)return
 try{
 const {parseVerification}=await import('./verify.js?v=5')
 const rows=parseVerification(await f.text(),state.items),lookup=new Map(state.items.map(x=>[String(x.id),x]))
 if(!rows.length||rows.some(r=>!lookup.has(r.id)||!r.id||!/^\d+$/.test(r.scopusId))||new Set(rows.map(x=>x.scopusId)).size!==rows.length)throw Error('存在未匹配或重复的作者 ID。')
 for(const r of rows){const x=lookup.get(r.id);x.v={id:r.scopusId,h:r.h,method:'手工导入',checked:new Date().toISOString()};x.reason=''}
 state.msg='已导入 '+rows.length+' 条手工核验记录。';$('upload').close();render()
 }catch(e){$('feedback').textContent=e.message}
}
async function checkRows(st,rows){
 if(!rows.length)return
 st.checking=true
 const old=st.items;st.abort=new AbortController()
 st.msg='正在刷新 OpenAlex H 并匹配作者身份…'
 if(st===state)render()
 try{
 const {batch,resolveIds}=await import('./verify.js?v=5')
 const {refreshMetrics}=await import('./scholars.js?v=5')
 const info=await refreshMetrics(rows,st.abort.signal,(hits,n)=>{st.msg='OpenAlex 更新 '+hits+' 条，已查询 '+n+' 条。';if(st===state)render()})
 const summary='OpenAlex 本次更新 '+info.hits+' / '+rows.length+' 条。'+(info.failed?'部分请求未完成，保留原值。':'')+' '+await batch(rows).catch(()=> '历史数据源暂不可用。')
 if(st.items!==old)return
 const status=await resolveIds(rows,(n,total,k)=>{st.msg=summary+'\nORCID 匹配 '+n+' / '+total+' · 新增 '+k+' 个作者主页';if(st===state)render()},st.abort.signal)
 if(st.items===old)st.msg=summary+'\n'+status+' 可点击一键核验 Scopus 获取当前值。'
 }catch{if(st.items===old)st.msg='未完成全部刷新，保留已有结果。'}
 finally{st.abort=null;st.checking=false;if(st===state)render()}
}
$('check').onclick=()=>state.abort?state.abort.abort():checkRows(state,chosen())
async function meetings(q){
 const hist=async()=>{
 if(!q)return []
 const res=await fetch('https://api.crossref.org/works?filter=type:proceedings,from-pub-date:'+(year-2)+'-01-01&rows=35&query.title='+encodeURIComponent(q),{signal:AbortSignal.timeout(9500)})
 if(!res.ok)throw Error()
 const date=d=>d?.['date-parts']?.[0]?.length===3?d['date-parts'][0].map(n=>String(n).padStart(2,'0')).join('-'):''
 const rows=(await res.json()).message.items.filter(w=>w.event?.name).map(w=>({name:w.event.name,acronym:w.event.acronym,start:date(w.event.start),end:date(w.event.end),location:w.event.location,source:'Crossref · 论文集',url:'https://doi.org/'+w.DOI,category:'论文集线索'}))
 return [...new Map(rows.map(x=>[x.name+x.start,x])).values()]
 }
 const [a,b]=await Promise.allSettled([import('./events.js').then(m=>m.searchConferences(q,{totalTimeoutMs:22000})),hist()])
 return {items:[...(a.value?.items||[]),...(b.value||[])],errors:[...(a.value?.errors||[]),...(a.status==='rejected'?['会议日历未响应']:[]),...(b.status==='rejected'?['Crossref 超时']:[])]}
}
async function discover(q){
 const doi=q.match(/^(?:https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/\S+)$/i)?.[1]
 const [a,b]=await Promise.allSettled([import('./scholars.js?v=5').then(m=>m.searchScholars(q,{doi,limit:120,relatedLimit:35,signal:AbortSignal.timeout(33000)})),doi?[]:import('./europe.js').then(m=>m.europe(q))])
 const errors=a.value?.errors||['论文索引未响应']
 if(b.status==='rejected')errors.push('Europe PMC 未响应')
 const map=new Map()
 for(const x of [...(a.value?.items||[]),...(b.value||[])]){
 if(!x.name||!x.id)continue
 const k=x.orcid?String(x.orcid).split('/').pop().toUpperCase():x.id
 const prev=map.get(k)
 if(!prev)map.set(k,x)
 else{
 for(const p of x.papers)if(!prev.papers.some(t=>t.title===p.title||p.doi&&t.doi===p.doi))prev.papers.push(p)
 for(const f of ['email','country','affiliation'])prev[f]||=x[f]
 if(!prev.source.includes(x.source))prev.source+=' / '+x.source
 }
 }
 const score=x=>Math.min(x.papers.length,5)*3+Number(!!x.orcid)+Number(!!x.affiliation)+Number(!!x.country)+Number(!!x.email)+Number(x.papers.some(p=>p.year>=year-1))
 return {personal:(await import('./scholars.js?v=5')).personal,items:[...map.values()].sort((a,b)=>score(b)-score(a)),errors}
}

let preview=[],target
function resetPreview(){preview=[];$('preview').textContent='';$('applyH').disabled=true}
$('profiles').onclick=()=>{target=state.items;resetPreview();$('pasteDialog').showModal()}
$('profileText').oninput=resetPreview
$('pasteDialog').onclose=()=>{$('profileText').value='';resetPreview();target=null}
$('parse').onclick=async()=>{
 resetPreview()
 const text=$('profileText').value
 try{
  const {parseProfileText}=await import('./verify.js?v=5')
  if(!target||text!==$('profileText').value)return
  preview=parseProfileText(text,target)
  $('preview').replaceChildren(...preview.map(r=>{const line=document.createElement('div');line.textContent=r.x.name+' · '+r.sid+' · H '+(r.x.v?r.x.v.h+' → ':'')+r.h;return line}))
  $('applyH').disabled=false
 }catch(e){$('preview').textContent=e.message}
}
$('applyH').onclick=()=>{
 if(!preview.length||target!==state.items){resetPreview();$('preview').textContent='检索结果已变化，请重新匹配。';return}
 const now=new Date()
 for(const {x,sid,h} of preview){x.v={id:sid,h,method:'原文核对 '+now.toLocaleDateString('zh-CN'),checked:now.toISOString(),pasted:true};x.sid=sid;x.reason=''}
 state.msg='已按作者页原文更新 '+preview.length+' 条。核对时间 '+now.toLocaleString()
 $('pasteDialog').close();render()
}
switchMode(0)


window.addEventListener('hashchange',()=>{$('config').close();$('message').textContent=location.hash==='#personal'?'下次查询将优先使用本机个人通道。':'已切换到公开检索。'})
