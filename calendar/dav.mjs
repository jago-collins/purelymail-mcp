import {XMLParser} from 'fast-xml-parser'
import {boundedBody} from '../rpc.mjs'
import {calendar,instant,Failure,requireThat} from './ical.mjs'
const xml=new XMLParser({removeNSPrefix:true,parseTagValue:false,trimValues:false,isArray:k=>['response','propstat'].includes(k)})
export function collection(env,kind){
  const base=new URL(kind==='task'?env.TASK_URL:env.EVENT_URL)
  requireThat(base.origin==='https://purelymail.com'&&!base.username&&!base.password&&!base.search&&!base.hash&&
    /^\/webdav\/[^/\\%]+\/caldav\/[^/\\%]+\/$/.test(decodeURIComponent(base.pathname)))
  return base.href
}
function member(base,id){
  requireThat(typeof id==='string'&&/^(?:[\w.@+~-]|%[0-9a-fA-F]{2})+\.ics$/.test(id)&&!/[\/\\%?#\x00-\x1f]/.test(decodeURIComponent(id))&&new URL(id,base).href===base+id,'Invalid resource id')
  return base+id
}
const strong=s=>typeof s==='string'&&/^"[^"\r\n]+"$/.test(s)
const utc=s=>new Date(instant(s.length===10?s+'T00:00':s)).toISOString().slice(0,19).replace(/[-:]/g,'')+'Z'
export async function run(name,a,env,send=fetch){
  const {kind,id,etag}=a
  const base=collection(env,kind)
  const auth=btoa(String.fromCharCode(...new TextEncoder().encode(env.DAV_USER+':'+env.DAV_PASSWORD)))
  async function call(url,method,headers={},body){
    const r=await send(url,{method,redirect:'manual',headers:{Authorization:'Basic '+auth,...headers},body})
    if(!r.ok)throw new Failure([409,412].includes(r.status)?'Conflict. Read again before editing.':'CalDAV HTTP '+r.status)
    return r
  }
  if(name==='list_items'){
    if(a.from&&a.until)requireThat(utc(a.from)<utc(a.until),'Invalid time range')
    const type=kind==='task'?'VTODO':'VEVENT'
    const range=a.from||a.until?'<c:time-range'+(a.from?' start="'+utc(a.from)+'"':'')+(a.until?' end="'+utc(a.until)+'"':'')+'/>':''
    const body='<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:d="DAV:"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="'+type+'">'+range+'</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>'
    const res=await call(base,'REPORT',{Depth:'1','Content-Type':'application/xml; charset=utf-8'},body)
    requireThat(res.status===207)
    const data=await boundedBody(res,4*1024*1024)
    requireThat(!/<!DOCTYPE/i.test(data))
    const root=xml.parse(data).multistatus
    requireThat(root!==undefined)
    const items=[]
    let skipped=0
    for(const row of root.response||[]){
      try{
        const href=new URL(row.href,base).href
        const id=href.slice(base.length)
        requireThat(member(base,id)===href)
        const props=row.propstat.find(p=>p.status.includes(' 200 ')).prop
        const {notes,...info}=calendar(kind,props['calendar-data']).info
        if(a.query&&![info.title,notes,info.location,...info.categories].some(s=>s.toLowerCase().includes(a.query.toLowerCase())))continue
        if(a.category&&!info.categories.some(t=>t.trim().toLowerCase()===a.category.toLowerCase()))continue
        if(a.openOnly&&['COMPLETED','CANCELLED'].includes(info.status))continue
        items.push({id,etag:props.getetag,...info})
      }catch{skipped++}
    }
    items.sort((x,y)=>x.id.localeCompare(y.id))
    const offset=a.offset||0,next=offset+(a.limit||25)
    return {kind,items:items.slice(offset,next),nextOffset:next<items.length?next:undefined,skipped}
  }
  const create=name==='create_item'
  if(a.requestId)requireThat(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(a.requestId))
  const target=create?(a.requestId||crypto.randomUUID())+'.ics':id
  const url=member(base,target)
  let raw
  if(!create){
    const r=await call(url,'GET')
    requireThat(r.status===200)
    const current=r.headers.get('etag')
    raw=await boundedBody(r,262144)
    if(name==='get_item')return {id,etag:current,...calendar(kind,raw).info}
    requireThat(strong(current)&&etag===current,'Conflict or missing strong ETag. Read again.')
  }
  const body=calendar(kind,raw).edit(a.fields)
  const r=await call(url,'PUT',{'Content-Type':'text/calendar; charset=utf-8',...(create?{'If-None-Match':'*'}:{'If-Match':etag})},body)
  requireThat([200,201,204].includes(r.status),"Unconfirmed save. Read before retrying.")
  return {saved:true,id:target,etag:r.headers.get('etag')}
}
