import {parseLawDate} from './law-ai-engine.mjs';

const normalize = value => typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase() : '';
const compact = value => normalize(value).replace(/\s+/gu,'');
const escape = value => value.replace(/[.*+?^$\x7b\x7d()|[\]\\]/gu,'\\$&');
const wordEnd = /[\p{L}\p{N}]$/u;
const subjectEnd = /^(?:$|[^\p{L}\p{N}]|(?:에서는|에서|에게|에|하고|이랑|랑|이나|과|와|의|은|는|이|가|도|을|를)(?=$|[^\p{L}\p{N}]|제일|가장|최근|최신|현재|지금|출제|시험|정보)|제일|가장|최근|최신|현재|지금|출제|시험|정보|응시|필기|실기|편성|과정|자격|일정|과목)/u;
const qualificationEnding = /산업\s*기사|기사|기능사|기능장|기술사|미용장|관리사|지도사|평가사/gu;
const qualificationWord = /[가-힣a-z0-9().·ㆍ-]{1,80}\s*(?:산업\s*기사|기사|기능사|기능장|기술사|미용장|관리사|지도사|평가사)/gu;
const document = /출제\s*기준(?:서|표)?/u;
const courseDocument = /편성\s*기준|(?:교육\s*훈련|과정평가형)\s*(?:과정\s*)?(?:편성|교육|출제|평가)\s*기준/u;
const cqnetSite = /씨\s*큐\s*넷|\bc\s*[- ]?\s*q\s*[- ]?\s*net\b/giu;
const qnetSite = /큐\s*넷|\bq\s*[- ]?\s*net\b|검정\s*형/u;
const sourcePrefix = /(?:씨\s*큐\s*넷|\bc\s*[- ]?\s*q\s*[- ]?\s*net\b|큐\s*넷|\bq\s*[- ]?\s*net\b|과정\s*평가형|검정\s*형)(?:에서는|에서|의|으로|하고|과|와)?/giu;
const courseSource = /과정\s*평가형|편성\s*기준/u;
const schedule = /시험\s*(?:일정|날짜|접수\s*기간)|원서\s*접수\s*(?:일정|날짜|기간|는?\s*언제)?|시험(?:일|은)\s*언제/u;
const requirements = /응시\s*(?:자격|요건|조건)|응시\s*가능\s*(?:여부|조건)|응시\s*제한/u;
const fee = /응시\s*(?:료|수수료|비용)|(?:검정|시험)\s*수수료/u;
const subjects = /시험\s*과목|(?:필기|실기|평가)\s*과목/u;
const qualificationInfo = /(?:종목|자격(?:증)?|시험)\s*정보|(?:자격|시험)\s*개요/u;
const generalInfo = /(?:기본|상세)\s*정보|(?<![\p{L}\p{N}])정보(?![\p{L}\p{N}])|공식\s*(?:페이지|사이트)/u;
const latest = /(?:(?:제일|가장)\s*)?최근|최신|새(?:로운)?\s*판본/u;
const current = /(?:현재|지금|오늘)\s*(?:기준\s*)?(?:적용|시행)\s*(?:중|되|하는|인)/u;
const otherTask = /정비|개편|우선\s*순위|개정|(?:변경|바뀐)\s*(?:사항|내역|내용|점)|(?:차이|비교|변경|수정)\s*(?:점|여부|해|있)|무엇이\s*(?:바뀌|달라)|법령|행정\s*규칙|소관\s*부처|(?:영향|반영)\s*(?:여부|있는|받|됐|되었)|(?:출제\s*기준\s*(?:의\s*)?(?:뜻|정의|의미)|출제\s*기준(?:이란|이\s*뭐|은\s*뭐|이\s*무엇|은\s*무엇))|(?:공부|준비|합격)\s*(?:방법|팁|전략)|(?:글|에세이|보고서|칼럼|소설)\s*(?:써|작성)|역사|주가|취업\s*전망/u;
const absolute = /\b(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})\b|(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일|\b(\d{4})(\d{2})(\d{2})\b/gu;
const shortDate = /(\d{1,2})\s*월\s*(\d{1,2})\s*일/gu;
const incomplete = /\d{4}\s*년|\d{1,2}\s*월|\b\d{4}[-./]\d{1,2}\b|\b\d{4}(?=\s*기준)/u;
const sameDate = /(?:그|같은|이전)\s*(?:날짜|기준일)|그날/u;
const relative = /(?<![\p{L}\p{N}])(그저께|그제|어제|오늘|내일|모레)(?=$|[^\p{L}\p{N}]|기준|적용)/gu;
const dayOffset = {그저께:-2,그제:-2,어제:-1,오늘:0,내일:1,모레:2};
const relativeYear = /(?<![\p{L}\p{N}])(작년|올해|내년)(?=$|[^\p{L}\p{N}]|\d|기준|적용)/u;
const yearOffset = {작년:-1,올해:0,내년:1};
const yearOnly = /\b(\d{4})\s*년(?!\s*\d{1,2}\s*월)/gu;
const iso = date => {
  try { return parseLawDate(date); } catch { return null; }
};

function temporalOnly(message) {
  return !message.replace(absolute,'').replace(shortDate,'').replace(relative,'').replace(relativeYear,'')
    .replace(/(?:\d{4}\s*년|\d{1,2}\s*월|\b\d{4}[-./]\d{1,2}\b)/gu,'').replace(sameDate,'').replace(sourcePrefix,'')
    .replace(/(?:그렇다면|그러면|그럼|그냥|그대로|같은|이거|그거|것|거|건|해당|그|종목|판본|버전|기준일|기준|적용\s*(?:되는지|되는|하는|중인|된|중)?|시행\s*(?:되는|하는|중인|된|중)?|제일|가장|최근|최신(?:판|본)?|현재|지금|보여\s*(?:주세요|줘)?|알려\s*(?:주세요|줘)?|찾아\s*(?:주세요|줘)?|열어\s*(?:주세요|줘)?|조회|확인|원문|pdf|파일|문서|다운로드|링크|자료|좀|혹시|부탁(?:해|드립니다|합니다)?|에서는|에서|으로는|으로|부터|은요|는요|은|는|을|를|요|로)/gu,'')
    .replace(/[\p{P}\s]/gu,'');
}

function lookupKind(text,context) {
  const withoutName = text.replace(qualificationWord,' ');
  if (!text || otherTask.test(withoutName) || /출제\s*기준\s*목록(?:을|이|은)?\s*(?:어디|전체|메뉴)/u.test(text)) return null;
  if (courseDocument.test(text)) return 'course_standards';
  if (document.test(text)) return 'standards';
  if (schedule.test(text)) return 'schedule';
  if (fee.test(text)) return 'fee';
  if (requirements.test(text)) return 'requirements';
  if (subjects.test(text)) return 'subjects';
  if (qualificationInfo.test(text) || generalInfo.test(withoutName) &&
    (withoutName!==text || courseSource.test(text) || qnetSite.test(text))) return 'qualification';
  if (withoutName!==text && (qnetSite.test(text)||courseSource.test(text)) &&
    /보여|알려|찾아|확인|조회/u.test(withoutName)) return 'qualification';
  const temporal = latest.test(text)||current.test(text)||sameDate.test(text)||/현재|지금|오늘|어제|내일|모레|기준/u.test(text)
    || [...text.matchAll(absolute)].length>0;
  if (context?.last_standard_lookup?.qualification && temporal && temporalOnly(text)) {
    return context.last_standard_lookup.kind==='course_standards'?'course_standards':'standards';
  }
  return null;
}

export function recognizeQualificationLookup(message,{context}={}) {
  return Boolean(lookupKind(normalize(message),context));
}

export function recognizeStandardLookup(message,{context}={}) {
  return ['standards','course_standards'].includes(lookupKind(normalize(message),context));
}

function lookupSource(message,kind,context) {
  const withoutCQNet = message.replace(cqnetSite,'');
  const qnet = qnetSite.test(withoutCQNet);
  const cqnet = withoutCQNet!==message || courseSource.test(message) || kind==='course_standards';
  if (qnet && cqnet) return 'both';
  if (cqnet) return 'cqnet';
  if (qnet) return 'qnet';
  if (['qnet','cqnet','both'].includes(context?.last_standard_lookup?.source)) return context.last_standard_lookup.source;
  return kind==='qualification'?'both':'qnet';
}

function catalogMatches(message,qualifications) {
  const byKey = new Map();
  for (const name of qualifications) {
    const key = compact(name);
    if (key) byKey.set(key,[...new Set([...(byKey.get(key)??[]),name])]);
  }
  const matches = [];
  const query = compact(message);
  for (const [key,names] of byKey) {
    if (!query.includes(key)) continue;
    const pattern = new RegExp([...key].map(escape).join('\\s*'),'gu');
    for (const match of message.matchAll(pattern)) {
      const start = match.index, end = start+match[0].length;
      const prefix = message.slice(0,start);
      if (wordEnd.test(prefix) && !/^(?:그럼|그러면|그렇다면)$/u.test(prefix)) continue;
      if (!subjectEnd.test(message.slice(end))) continue;
      const spaced = match[0].replace(/\s+/gu,' ');
      const exact = names.filter(name=>normalize(name).replace(/\s+/gu,' ')===spaced);
      matches.push({start,end,names:exact.length?exact:names});
    }
  }
  const longest = matches.filter(match=>!matches.some(other=>other.start<=match.start&&other.end>=match.end&&
    other.end-other.start>match.end-match.start));
  return {byKey,ranges:longest,names:[...new Set(longest.flatMap(match=>match.names))]};
}

function explicitUnlistedNames(message,ranges) {
  const names = [];
  for (const {index,0:suffix} of message.matchAll(qualificationEnding)) {
    const end = index+suffix.length;
    if (!subjectEnd.test(message.slice(end)) || ranges.some(range=>range.start<=index&&range.end>=end)) continue;
    const prefix = message.slice(0,index).replace(sourcePrefix,' ').replace(absolute,' ').replace(shortDate,' ')
      .replace(yearOnly,' ').replace(relativeYear,' ').replace(relative,' ')
      .replace(/(?<![\p{L}\p{N}])(?:그렇다면|그러면|그럼|혹시|가장|제일|최신|현재|최근|원문|기준(?:일|으로(?:는)?)?|(?:에\s+)?적용\s*(?:되던|되었던|되는|중인)|(?:시험|종목|자격)\s*정보)(?=\s|$)/gu,' ')
      .split(/[,，:;!?]|\s+(?:또는|또|및|그리고|하고)\s+|(?:산업\s*기사|기사|기능사|기능장|기술사|관리사|지도사|평가사)(?:이랑|랑|이나|와|과|하고)\s*/u).at(-1).trim();
    const words = [];
    for (const part of prefix.split(/\s+/u).slice(-5).reverse()) {
      if (!/^[가-힣a-z0-9][가-힣a-z0-9().·ㆍ-]*$/u.test(part)) break;
      words.unshift(part);
    }
    const label = words.join(' ');
    if (!label || /^(?:이|그|해당|어떤|다른|최신|최근|현재|우리|종목)$/u.test(label)) continue;
    const name = compact(label+suffix);
    if (name.length<=80) names.push(name);
  }
  return [...new Set(names)];
}

function lookupDate(message,today,priorDate) {
  const full = [...message.matchAll(absolute)];
  const dates = full.map(match=>{
    const parts = match[1] ? match.slice(1,4) : match[4] ? match.slice(4,7) : match.slice(7,10);
    return iso(parts.map((value,index)=>index?value.padStart(2,'0'):value).join('-'));
  });
  const short = [...message.matchAll(shortDate)].filter(match=>!full.some(({index,0:token})=>
    match.index>=index&&match.index<index+token.length));
  const yearCue = relativeYear.exec(message)?.[1];
  const currentYear = today && Number(today.slice(0,4));
  const year = yearCue && currentYear ? String(currentYear+yearOffset[yearCue]).padStart(4,'0') :
    dates.length===1?dates[0]?.slice(0,4):priorDate?.slice(0,4);
  if (short.length && !year) return {error:'missing_year'};
  for (const [,month,day] of short) dates.push(iso(year+'-'+month.padStart(2,'0')+'-'+day.padStart(2,'0')));
  for (const [,reference] of message.matchAll(relative)) {
    if (!today) return {error:'missing_date'};
    const date = new Date(today+'T00:00:00Z');
    date.setUTCDate(date.getUTCDate()+dayOffset[reference]);
    dates.push(iso(date.toISOString().slice(0,10)));
  }
  if (sameDate.test(message)) {
    if (!priorDate) return {error:'missing_date'};
    dates.push(priorDate);
  }
  if (dates.includes(null)) return {error:'invalid_date'};
  if (new Set(dates).size>1) return {error:'multiple_dates'};
  if (!dates.length && (incomplete.test(message)||yearCue)) return {error:'incomplete_date'};
  return {date:dates[0]??null};
}

function scheduleDate(message,today,priorDate) {
  const years = [...message.matchAll(yearOnly)].map(match=>Number(match[1]));
  const relative = relativeYear.exec(message)?.[1];
  if (relative && !today) return {error:'missing_date'};
  if (relative) years.push(Number(today.slice(0,4))+yearOffset[relative]);
  const dates = lookupDate(message.replace(yearOnly,'').replace(relativeYear,''),today,priorDate);
  if (dates.error) return dates;
  if (years.some(year=>year<1||year>9999)) return {error:'invalid_date'};
  if (!years.length) return dates;
  if (dates.date) years.push(Number(dates.date.slice(0,4)));
  if (new Set(years).size>1) return {error:'multiple_dates'};
  return {...dates,requested_year:years[0]};
}

export function parseStandardLookup(message,qualifications,{today,context}={}) {
  const text = normalize(message);
  const kind = lookupKind(text,context);
  if (!kind) return null;
  const isLatest = latest.test(text);
  const last = context?.last_standard_lookup;
  const reference = last?.qualification??context?.active_qualification;
  const priorDate = iso(last?last.as_of_date:context?.as_of_date);
  const day = iso(today);
  const dates = kind==='schedule'?scheduleDate(text,day,priorDate):lookupDate(text,day,priorDate);
  const {byKey,names,ranges} = catalogMatches(text,Array.isArray(qualifications)?qualifications:[]);
  const unlisted = explicitUnlistedNames(text,ranges);
  const cue = {standards:document,course_standards:courseDocument,qualification:qualificationInfo,schedule,requirements,subjects,fee}[kind];
  const remainder = text.replace(cue,'');
  const eligibleContext = !unlisted.length && temporalOnly(kind==='qualification'?remainder.replace(generalInfo,''):remainder);
  const previousName = typeof last?.qualification==='string'&&/^[가-힣a-zA-Z0-9 .()·ㆍ-]{1,80}$/u.test(last.qualification)&&last.qualification.trim()
    ? last.qualification : null;
  const contextual = eligibleContext ? byKey.get(compact(reference))??(previousName?[previousName]:[]) : [];
  const explicit = [...names,...unlisted];
  const matches = explicit.length ? explicit : contextual.includes(reference) ? [reference] : contextual;
  const qualification = matches.length===1 ? matches[0] : null;
  const source = lookupSource(text,kind,!explicit.length&&eligibleContext?context:null);
  const mode = isLatest ? 'latest' : 'active';
  const result = {intent:'standard_lookup',kind,source,qualification,mode,as_of_date:mode==='active'&&!dates.error?dates.date??day:null,
    ...(qualification?{catalog_match:byKey.has(compact(qualification))}:{}),
    ...(dates.requested_year?{requested_year:dates.requested_year}:{})};
  const error = dates.error || (isLatest && (dates.date||current.test(text))?'conflicting_mode':null)
    || (matches.length>1?'ambiguous_qualification':null)
    || (!qualification?(!eligibleContext?'unknown_qualification':'missing_qualification'):null)
    || (mode==='active'&&!result.as_of_date?'missing_date':null);
  return error?{...result,error}:result;
}
