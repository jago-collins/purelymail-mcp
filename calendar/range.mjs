import ICAL from 'ical.js'
import {instant,requireThat} from './ical.mjs'

// Purelymail can omit freshly created series from time-range REPORTs.
// Compare London wall times, keeping date-only values at local midnight.
const wall=s=>Date.parse(s.slice(0,10)+'T'+(s.slice(11,19)||'00:00:00')+'Z')
const london=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/London',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'})
export function rangeFilter({from,until,kind}){
  if(!from&&!until)return ()=>true
  if(from)instant(from)
  if(until)instant(until)
  const lower=from?wall(from):-Infinity,upper=until?wall(until):Infinity
  requireThat(lower<upper,'Invalid time range')
  return (info,raw)=>{
    const start=info.start||info.end
    if(!start)return false
    const base=wall(start)
    let duration=info.end?wall(info.end)-base:kind==='event'&&start.length===10?86400000:0
    const match=t=>t<upper&&(t>=lower||t+duration>lower)
    if(!info.recurrence&&!/^RDATE[;:]/mi.test(raw)&&!/^DURATION:/mi.test(raw))return match(base)
    const root=new ICAL.Component(ICAL.parse(raw))
    const component=root.getFirstSubcomponent(kind==='event'?'vevent':'vtodo')
    const length=component.getFirstPropertyValue('duration')
    if(length)duration=length.toSeconds()*1000
    if(!component.hasProperty('rrule')&&!component.hasProperty('rdate'))return match(base)
    if(base>=upper)return false
    const dtstart=component.getFirstPropertyValue('dtstart')||component.getFirstPropertyValue('due')
    const iter=new ICAL.RecurExpansion({component,dtstart})
    for(let i=0;i<4096;i++){
      const next=iter.next()
      if(!next)return false
      const iso=next.toString()
      const t=wall(iso.endsWith('Z')?london.format(new Date(iso)):iso)
      if(t>=upper)return false
      if(match(t))return true
    }
    throw Error('Recurrence limit')
  }
}
