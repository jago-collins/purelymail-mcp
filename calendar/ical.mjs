export class Failure extends Error {}
export function requireThat(ok,message='Invalid input or unsupported calendar format'){
  if(!ok)throw new Failure(message)
}
const escape=s=>s.replace(/[\\;,]/g,'\\$&').replace(/\n/g,'\\n')
const decode=s=>s.replace(/\\([nN\\;,])/g,(_,c)=>/n/i.test(c)?'\n':c)
const key=line=>line.split(/[;:]/,1)[0].toUpperCase()
const value=line=>line.slice(line.indexOf(':')+1)
const compact=s=>s.replace(/[-:]/g,'')
const london='Europe/London'
const fmt=new Intl.DateTimeFormat('sv-SE',{timeZone:london,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'})
export function instant(s){
  requireThat(typeof s==='string' && /^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d)?)?$/.test(s))
  const full=s.length===10?s+'T00:00:00':s.length===16?s+':00':s
  const d=Date.parse(full+'Z')
  requireThat(Number.isFinite(d)&&new Date(d).toISOString().startsWith(full))
  if(s.length===10)return d
  const matches=[d,d-3600000].filter(t=>fmt.format(t).replace(' ','T')===full)
  requireThat(matches.length===1,'Nonexistent or ambiguous London local time')
  return matches[0]
}
const zone=['BEGIN:VTIMEZONE','TZID:'+london,'BEGIN:DAYLIGHT','DTSTART:19960331T010000','TZOFFSETFROM:+0000','TZOFFSETTO:+0100','RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU','END:DAYLIGHT','BEGIN:STANDARD','DTSTART:19961027T020000','TZOFFSETFROM:+0100','TZOFFSETTO:+0000','RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU','END:STANDARD','END:VTIMEZONE']
const stamp=()=>compact(new Date().toISOString().slice(0,19))+'Z'
const encoder=new TextEncoder()
function fold(line){
  let out='',size=0
  for(const c of line){
    const n=encoder.encode(c).length
    if(size+n>75){out+='\r\n ';size=1}
    size+=n;out+=c
  }
  return out
}
function date(line){
  if(!line)return
  const v=value(line)
  const iso=v.replace(/^(\d{4})(\d\d)(\d\d)/,'$1-$2-$3').replace(/T(\d\d)(\d\d)(\d\d)/,'T$1:$2:$3')
  if(v.endsWith('Z'))return fmt.format(new Date(iso)).replace(' ','T')
  const tz=line.match(/;TZID="?([^";:]+)/i)?.[1]
  return tz&&tz!==london?iso+' '+tz:iso
}
export function calendar(kind,raw){
  const type=kind==='task'?'VTODO':'VEVENT'
  const lines=raw?raw.replace(/\r?\n[ \t]/g,'').trimEnd().split(/\r?\n/):
    ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Calendar MCP//EN','BEGIN:'+type,'UID:'+crypto.randomUUID(),'CREATED:'+stamp(),'END:'+type,'END:VCALENDAR']
  requireThat(lines[0]==='BEGIN:VCALENDAR'&&lines.at(-1)==='END:VCALENDAR'&&lines.every(l=>!l.includes('\r')&&l.includes(':')))
  // Reject broken nesting before modifying anything. Keep unknown lines opaque.
  const stack=[]
  for(const line of lines){
    if(key(line)==='BEGIN')stack.push(value(line))
    if(key(line)==='END')requireThat(stack.pop()===value(line))
  }
  requireThat(!stack.length&&lines.filter(l=>l==='BEGIN:VCALENDAR').length===1)
  let begin=-1,end=-1,depth=0,entries=[],alarms=[],alarm
  for(const [i,l] of lines.entries()){
    if(l==='BEGIN:'+type&&begin<0)begin=i
    if(begin<0||end>=0)continue
    if(l==='END:'+type){end=i;break}
    if(l==='BEGIN:VALARM')alarm=i
    if(l==='END:VALARM')alarms.push(lines.slice(alarm,i+1))
    if(key(l)==='BEGIN')depth++
    else if(key(l)==='END')depth--
    else if(depth===1)entries.push(l)
  }
  requireThat(end>begin)
  const get=k=>entries.find(l=>key(l)===k)
  const categories=entries.filter(l=>key(l)==='CATEGORIES').flatMap(l=>(value(l).match(/(?:\\.|[^,\\])+/g)||[]).map(decode))
  const info={title:decode(value(get('SUMMARY')||'')),start:date(get('DTSTART')),end:date(get(kind==='task'?'DUE':'DTEND')),
    categories,status:get('STATUS')&&value(get('STATUS')),recurrence:get('RRULE')&&value(get('RRULE')),
    reminders:alarms.map(a=>a.find(l=>key(l)==='TRIGGER')?.slice(7)),location:decode(value(get('LOCATION')||'')),notes:decode(value(get('DESCRIPTION')||''))}
  function edit(p){
    requireThat(!lines.some(l=>/^\s*(?:[^:;]+\.)?(?:ATTENDEE|ORGANIZER|METHOD|CONFERENCE|CONTACT|RECURRENCE-ID)(?:[;:])/i.test(l)||/^ACTION:(?!DISPLAY$|AUDIO$)/i.test(l))&&
      lines.filter(l=>/^BEGIN:V(?:TODO|EVENT)$/i.test(l)).length===1,'Scheduling, external actions and series with exceptions are read-only')
    const changes=new Map()
    const set=(k,v)=>changes.set(k,v?[k+':'+v]:[])
    for(const [field,k] of Object.entries({title:'SUMMARY',notes:'DESCRIPTION',location:'LOCATION'})){
      if(field in p)set(k,escape(p[field]))
    }
    if(!raw||'title'in p)requireThat(p.title?.trim(),'Title required')
    if('categories'in p){
      const tags=[...new Set(p.categories.map(t=>t.trim().toLowerCase()==='this week'?'This Week':t.trim()))]
      requireThat(tags.every(Boolean))
      set('CATEGORIES',tags.map(escape).join(','))
    }
    const start=p.start??info.start,endDate=p.end??info.end
    if(!raw||'start'in p||'end'in p){
      if(kind==='event')requireThat(start&&endDate,'Events need start and exclusive end')
      if(start&&endDate)requireThat((start.length===10)===(endDate.length===10)&&instant(endDate)>instant(start),'End must follow start with matching date types')
      for(const [field,k] of [['start','DTSTART'],['end',kind==='task'?'DUE':'DTEND']]){
        if(!(field in p))continue
        const s=p[field]
        if(s)instant(s)
        changes.set(k,s?[k+(s.length===10?';VALUE=DATE:':';TZID='+london+':')+compact(s)+(s.length===16?'00':'')]:[])
      }
      if('end'in p)set('DURATION')
    }
    if('recurrence'in p){
      requireThat(!get('EXDATE')&&!get('RDATE'),'Edit series with custom dates in the calendar client')
      const r=p.recurrence
      requireThat(!r||/^(DAILY|WEEKLY|MONTHLY|YEARLY)(;INTERVAL=[1-9]\d{0,2})?(;BYDAY=(MO|TU|WE|TH|FR|SA|SU)(,(MO|TU|WE|TH|FR|SA|SU))*)?(;COUNT=[1-9]\d{0,3})?$/.test(r))
      set('RRULE',r&&'FREQ='+r)
    }
    if(p.recurrence??info.recurrence)requireThat(start,'Recurrence needs start')
    if('completed'in p){
      requireThat(kind==='task'&&!get('RDATE')&&!info.recurrence&&!p.recurrence,'Recurring tasks must be completed in your calendar client')
      set('STATUS',p.completed?'COMPLETED':'NEEDS-ACTION')
      set('PERCENT-COMPLETE',p.completed?'100':'0')
      set('COMPLETED',p.completed?stamp():null)
    }
    let body=lines.slice(begin+1,end)
    if(alarms.length&&!('reminders'in p)&&('start'in p||'end'in p)){
      for(const a of alarms){
        const trigger=a.find(l=>key(l)==='TRIGGER')||''
        if(/^[+-]?P/.test(value(trigger)))requireThat(/RELATED=END/i.test(trigger)?endDate:start,'Replace reminders when removing their reference date')
      }
    }
    if('reminders'in p){
      requireThat(!p.reminders.length||start||endDate)
      let inside=false; body=body.filter(l=>{if(l==='BEGIN:VALARM')inside=true;const keep=!inside;if(l==='END:VALARM')inside=false;return keep})
    }
    set('DTSTAMP',stamp());set('LAST-MODIFIED',stamp())
    const seq=Number(value(get('SEQUENCE')||'0'))
    requireThat(Number.isSafeInteger(seq))
    set('SEQUENCE',String(raw?seq+1:0))
    const first=body.findIndex(l=>key(l)==='BEGIN')
    // Never accidentally duplicate properties that occur after nested components.
    let level=0
    for(const l of body.slice(first<0?body.length:first)){
      if(key(l)==='BEGIN')level++
      requireThat(level>0,'Unsupported nested component layout')
      if(key(l)==='END')level--
    }
    const props=body.slice(0,first<0?body.length:first).filter(l=>!changes.has(key(l)))
    const nested=first<0?[]:body.slice(first)
    for(const m of p.reminders||[]){
      requireThat(Number.isInteger(m)&&m>=0&&m<=525600)
      nested.push('BEGIN:VALARM','ACTION:DISPLAY','DESCRIPTION:Reminder','TRIGGER'+(start?'':';RELATED=END')+':-PT'+m+'M','END:VALARM')
    }
    const prefix=lines.slice(0,begin)
    const updated=[...props,...Array.from(changes.values()).flat()]
    if(updated.some(l=>l.includes(';TZID='+london+':'))&&!lines.includes('TZID:'+london))prefix.push(...zone)
    return [...prefix,lines[begin],...updated,...nested,...lines.slice(end)].map(fold).join('\r\n')+'\r\n'
  }
  return {info,edit}
}
