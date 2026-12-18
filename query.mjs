const flags = new Map([
  ['unread','UNSEEN'], ['read','SEEN'], ['flagged','FLAGGED'],
  ['unflagged','UNFLAGGED'], ['answered','ANSWERED'], ['unanswered','UNANSWERED']
]);
const strings = new Set(['from','to','cc','subject','text','body']);
const dates = new Set(['since','before','on']);
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
function requireValid(ok) {
  if (!ok) throw new Error('Invalid search expression');
}

function term(word) {
  const m = /^(?:([a-z]+):)?("(?:(?:\\["\\])|[^"\\])*"|[^()\s"]+)$/i.exec(word);
  requireValid(m && (m[1] || !word.includes(':') || word.startsWith('"')));
  const field = m[1]?.toLowerCase() || 'text';
  const value = m[2].startsWith('"') ? JSON.parse(m[2]) : m[2];
  requireValid(value.trim().length && value.length <= 160);
  if (strings.has(field)) return {field,value};
  if (field === 'is') {
    requireValid(flags.has(value.toLowerCase()));
    return {field,value:value.toLowerCase()};
  }
  requireValid(dates.has(field) && /^[1-9]\d{3}-\d\d-\d\d$/.test(value));
  const d = new Date(value+'T00:00:00Z');
  requireValid(Number.isFinite(+d) && d.toISOString().startsWith(value));
  return {field,value};
}

export function parseQuery(q) {
  requireValid(typeof q === 'string' && q.length <= 640 && !/[\x00-\x1f\x7f]/.test(q));
  const tokens = [];
  const scanner = /\s+|[()]|(?:[a-z]+:)?"(?:\\["\\]|[^"\\])*"|[^\s()"]+/iy;
  for (let pos=0;pos<q.length;) {
    const match = scanner.exec(q);
    requireValid(match && tokens.length < 96);
    pos = scanner.lastIndex;
    if (match[0].trim()) tokens.push(match[0]);
    if (match[0].endsWith('"')) requireValid(pos===q.length || /[\s)]/.test(q[pos]));
    else requireValid(q[pos] !== '"' || /[\s(]/.test(match[0]));
  }
  let i=0, terms=0;
  const peek=()=>tokens[i]?.toUpperCase();
  function unary(depth) {
    requireValid(depth<=12 && i<tokens.length);
    if(peek()==='NOT'){i++;return {op:'not',a:unary(depth+1)}}
    if(peek()==='('){
      i++;
      const inner=expression(depth+1);
      requireValid(tokens[i++]===')');
      return inner;
    }
    requireValid(!['AND','OR',')'].includes(peek()) && ++terms<=20);
    return term(tokens[i++]);
  }
  function conjunction(depth) {
    let a=unary(depth);
    while(i<tokens.length && peek()!==')' && peek()!=='OR'){
      if(peek()==='AND')i++;
      a={op:'and',a,b:unary(depth)};
    }
    return a;
  }
  function expression(depth) {
    let a=conjunction(depth);
    while(peek()==='OR'){i++;a={op:'or',a,b:conjunction(depth)}}
    return a;
  }
  const result=expression(0);
  requireValid(i===tokens.length);
  return result;
}

// Emit only fixed grammar. Non-ASCII strings use synchronising IMAP literals.
export function compileQuery(tree) {
  const literals=[];
  function emit(t) {
    if(t.op==='and')return '('+emit(t.a)+' '+emit(t.b)+')';
    if(t.op==='or')return 'OR '+emit(t.a)+' '+emit(t.b);
    if(t.op==='not')return 'NOT '+emit(t.a);
    const {field,value}=t;
    if(field==='is')return flags.get(value);
    const prefix=field.toUpperCase()+' ';
    if(dates.has(field)){
      const [y,m,d]=value.split('-');
      return prefix+d+'-'+months[Number(m)-1]+'-'+y;
    }
    if(/^[ -~]+$/.test(value))return prefix+'"'+value.replace(/["\\]/g,'\\$&')+'"';
    literals.push(value);
    return field.toUpperCase()+'\0';
  }
  const pieces=('UID SEARCH CHARSET UTF-8 '+emit(tree)).split('\0');
  return {pieces,literals};
}

export function demoMatches(t,mail){
  if(t.op==='and')return demoMatches(t.a,mail)&&demoMatches(t.b,mail);
  if(t.op==='or')return demoMatches(t.a,mail)||demoMatches(t.b,mail);
  if(t.op==='not')return !demoMatches(t.a,mail);
  if(t.field==='is')return ['unread','unflagged','unanswered'].includes(t.value);
  if(t.field==='since')return mail.date>=t.value;
  if(t.field==='before')return mail.date<t.value;
  if(t.field==='on')return mail.date===t.value;
  return mail[t.field].toLowerCase().includes(t.value.toLowerCase());
}
