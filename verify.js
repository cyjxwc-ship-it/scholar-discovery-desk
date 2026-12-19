const canonical=s=>String(s||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim()
const words=s=>canonical(s).split(' ').filter(Boolean)
const nameKey=s=>words(s).sort().join(' ')
const orcid=x=>String(x.orcid||'').split('/').pop().toUpperCase()
const inst=s=>canonical(s).replace(/^(the|univ of the) /,'').replace(/\buniv\b/g,'university').replace(/\band\b/g,'').replace(/\s+/g,' ').trim()
let remote
async function index(){
 if(!remote)remote=(async()=>{
 const r=await fetch('https://raw.githubusercontent.com/khubaibahmed/top2percent-scientists/HEAD/docs/data/career.json',{signal:AbortSignal.timeout(24000)})
 if(!r.ok)throw Error()
 const d=await r.json(),byName=Object.create(null)
 if(d.list!=='career'||d.sci.cols[7]!=='h'||d.sci.cols[0]!=='name')throw Error()
 for(const row of d.sci.rows){
 const org=d.insts[row[1]]?.[0]
 if(!org||!Number.isInteger(row[7]))continue
 const k=nameKey(row[0]);(byName[k]??=[]).push([row[0],org,row[7],null,2025])
 }
 return byName
 })().catch(e=>{remote=null;throw e})
 return remote
}
export function reference(x,data){
 const k=nameKey(x.name),a=inst(x.affiliation)
 if(!a||a.length<7||words(k).length<2||words(k).some(t=>t.length===1))return null
 const records=(data[k]||[]).filter(r=>inst(r[1])===a&&Number.isInteger(r[2])&&r[2]>=0)
 if(!records.length)return null
 const yr=Math.max(...records.map(r=>r[4]))
 const best=records.filter(r=>r[4]===yr)
 if(best.length!==1)return null
 return {name:best[0][0],affiliation:best[0][1],h:best[0][2],year:yr}
}
export async function batch(rows){
 let data,local=false
 if(location.hostname==='127.0.0.1'||location.hash==='#personal'){
 try{
 const r=await fetch('http://127.0.0.1:18762/h',{method:'POST',headers:{'Content-Type':'application/json','X-Scholar-Desk':'1'},body:JSON.stringify({names:rows.map(x=>nameKey(x.name)),orcids:rows.map(orcid).filter(Boolean)}),signal:AbortSignal.timeout(2500)})
 if(r.ok){data=await r.json();local=true}
 }catch{}
 }
 if(!data)data=await index()
 for(const x of rows){
 const saved=data[orcid(x)]
 if(local&&saved&&/^\d+$/.test(saved[0])&&Number.isInteger(saved[1])&&!x.v)x.v={id:saved[0],h:saved[1],method:'已核记录 '+saved[2]}
 x.ref=reference(x,data)||x.ref
 }
 const exact=rows.filter(x=>x.v).length,refs=rows.filter(x=>x.ref&&!x.v).length
 return (local?'本机核对':'公开快照')+' · '+rows.length+' 条中，已有核验记录 '+exact+' 条，姓名和机构匹配的历史 H '+refs+' 条，待核 '+(rows.length-exact-refs)+' 条。'
}


const known=new Map()
export async function resolveIds(rows,progress,signal){
 let n=0,links=0,halt=''
 const pending=rows.filter(x=>!x.v&&!x.sid&&/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(orcid(x)))
 for(const x of pending){
  if(signal.aborted){halt='已停止';break}
  const o=orcid(x)
  try{
   if(!known.has(o)){
    const r=await fetch('https://pub.orcid.org/v3.0/'+o+'/external-identifiers',{headers:{Accept:'application/json'},signal:AbortSignal.any([signal,AbortSignal.timeout(9000)])})
    if([401,403,429].includes(r.status)||r.status>=500){halt='ORCID 暂不可用，已停止';break}
    if(!r.ok&&r.status!==404){halt='ORCID 返回 '+r.status;break}
    const ids=r.ok?((await r.json())['external-identifier']||[]):[]
    const values=[...new Set(ids.filter(i=>/scopus/i.test(i['external-id-type'])&&(!i['external-id-relationship']||i['external-id-relationship']==='self')).map(i=>String(i['external-id-value'])).filter(v=>/^\d{5,15}$/.test(v)))]
    known.set(o,values)
    await new Promise(r=>setTimeout(r,420))
   }
   const ids=known.get(o)
   if(ids.length===1){x.sid=ids[0];links++}
   else if(ids.length>1)x.reason='多个 Scopus 档案，待核身份'
   n++;progress(n,pending.length,links)
  }catch{halt=signal.aborted?'已停止':'ORCID 请求失败，已停止';break}
 }
 return 'ORCID 已查 '+n+' / '+pending.length+'，新增 '+links+' 个作者主页。'+halt
}
function csv(text){
 text=text.replace(/^\uFEFF/,'')
 const sep=text.split(/\r?\n/)[0].includes('\t')?'\t':text.split(/\r?\n/)[0].includes(';')?';':','
 const records=[];let row=[],word='',quoted=false
 for(let i=0;i<=text.length;i++){
  const c=text[i]??'\n'
  if(c==='"'){if(quoted&&text[i+1]==='"'){word+='"';i++}else quoted=!quoted}
  else if(!quoted&&(c===sep||c==='\n')){row.push(word.trim());word='';if(c==='\n'){if(row.some(Boolean))records.push(row);row=[]}}
  else word+=c
 }
 if(quoted)throw Error('引号未闭合。')
 return records
}
export function parseVerification(text,items){
 const [head,...data]=csv(text)
 if(!head||!data.length)throw Error('没有核验记录。')
 const keys=head.map(k=>k.toLowerCase().replace(/[^a-z0-9]/g,''))
 const pos=(...values)=>keys.findIndex(k=>values.includes(k))
 const a=pos('id'),b=pos('scopusid','authorid','scopusauthorid'),c=pos('h','hindex','scopush','scopushindex'),o=pos('orcid','orcidid')
 if(c<0||b<0)throw Error('需要 Author ID 和 h-index 两列。')
 const matched=[],used=new Set(),ids=new Set()
 for(const row of data){
  const sid=row[b]?.replace(/^AUTHOR_ID:/i,''),h=row[c],oid=row[o]?.split('/').pop().toUpperCase()
  if(!sid&&!h)continue
  if(!/^[1-9]\d{0,15}$/.test(sid)||!/^\d{1,4}$/.test(h))throw Error('作者 ID 或 H 值格式有误，请保留完整整数。')
  const selected=items.filter(x=>x.id===row[a]||(oid&&oid===orcid(x))||(x.v?.id||x.sid)===sid)
  if(selected.length!==1)throw Error('存在未匹配或重复身份，已停止导入。请保留结果表 id 或 ORCID，或先点击批量查 H 匹配作者 ID。')
  const x=selected[0]
  if(used.has(x)||ids.has(sid)||(x.sid&&x.sid!==sid)||(x.v&&x.v.id!==sid)||(oid&&x.orcid&&oid!==orcid(x))||(row[a]&&row[a]!==x.id))throw Error('作者标识冲突，未写入任何记录。')
  used.add(x);ids.add(sid);matched.push({id:x.id,scopusId:sid,h:Number(h)})
 }
 if(!matched.length)throw Error('没有可导入的核验记录。')
 return matched
}

/** Parse only text deliberately pasted by the operator. No network requests. */
export function parseProfileText(text,items){
 const blocks=text.split(/^\s*---+\s*$/m).filter(v=>v.trim())
 if(!blocks.length)throw Error('请粘贴作者页的指标区域。')
 const matched=[],seen=new Set()
 for(const [i,raw] of blocks.entries()){
  const fail=msg=>{throw Error('第 '+(i+1)+' 段：'+msg)}
  const t=raw.normalize('NFKC').replace(/\r/g,'')
  const set=(pattern,fn=m=>m[1])=>[...new Set([...t.matchAll(pattern)].map(fn))]
  const ids=set(/(?:Scopus\s*(?:Author\s*)?ID\s*[:：]?\s*|scopus\.com\/authid\/detail\.uri\?authorId=|scopus\.com\/pages\/author\/)([1-9]\d{4,15})\b/gi)
  const orcids=set(/\b(\d{4}-\d{4}-\d{4}-\d{3}[\dX])\b/gi,m=>m[1].toUpperCase())
  if(ids.length!==1||orcids.length>1)fail('需要唯一的 Scopus Author ID，请移除其他作者的信息。')
  const values=set(/(?:^|[\n\t])\s*(?:h[\s‐‑–-]*(?:index|指数)\s*[:：]?\s*(\d{1,4})|(\d{1,4})\s*h[\s‐‑–-]*(?:index|指数))\s*(?=$|[\n\t])/gi,m=>Number(m[1]??m[2]))
  if(values.length!==1)fail('未找到唯一的 H。请保留 H-index 标签和对应数字，去掉其他指标。')
  const sid=ids[0],oid=orcids[0]
  const possible=items.filter(x=>(x.v?.id||x.sid)===sid||(oid&&orcid(x)===oid))
  if(possible.length!==1)fail('找不到唯一候选。请先批量匹配作者链接，或在原文中保留 ORCID。')
  const x=possible[0]
  if((x.sid&&x.sid!==sid)||(x.v&&x.v.id!==sid)||(oid&&x.orcid&&orcid(x)!==oid)||seen.has(x)||matched.some(r=>r.sid===sid))fail('作者标识存在冲突或重复。')
  seen.add(x);matched.push({x,sid,h:values[0]})
 }
 return matched
}
