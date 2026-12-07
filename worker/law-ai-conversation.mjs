/**
 * 대화 계획에서 허용된 조회 조건을 검증하고 기존 자료 조회나 정비 검토로 연결한다.
 * 정형 문맥에는 조회 조건만 보관한다. 순위와 근거는 매번 서버 자료로
 * 재계산하므로 브라우저가 보낸 종목명이나 이전 근거를 추천 사실로 믿지 않는다.
 * 실시간 운영 채팅은 먼저 대화 모델의 계획을 받는다. 저장 자료용 경로는 아래에 별도로 남긴다.
 */
import {analyzeLawAI, filterEvidence, parseLawDate, rankPriorities} from './law-ai-engine.mjs';
import {parseStandardLookup} from './law-ai-catalog-question.mjs';

const CONTEXT_KEYS = new Set(['version', 'as_of_date', 'active_qualification', 'last_recommendation_request', 'last_standard_lookup', 'last_law_lookup', 'last_qualification_law_lookup']);
const REQUEST_KEYS = new Set(['question', 'as_of_date', 'qualification']);
const publicLookupKinds = new Set(['standards','qualification','schedule','requirements','subjects','course_standards','fee']);
const publicLookupSources = new Set(['qnet','cqnet','both']);
export const chatFailureMessages = Object.freeze({
  not_configured:'인턴의 OpenAI 연결 설정이 비어 있어요.',
  provider_auth:'인턴이 OpenAI 연결 인증에 실패했어요.',
  provider_timeout:'OpenAI 응답 시간이 지나 인턴이 답변을 받지 못했어요. 잠시 후 다시 질문해 주세요.',
  provider_unavailable:'지금은 인턴이 OpenAI 서비스에 연결하지 못했어요. 잠시 후 다시 질문해 주세요.',
  provider_rejected:'연결된 OpenAI 모델이 인턴의 요청을 처리하지 못했어요.',
  rate_limit:'OpenAI 요청이 일시적으로 제한됐어요. 잠시 후 다시 질문해 주세요.',
  spend_limit:'OpenAI API 사용 한도에 도달해 지금은 답변을 생성할 수 없어요.',
  incomplete:'OpenAI가 답변을 끝까지 보내지 못했어요. 잠시 후 다시 질문해 주세요.',
  invalid_response:'OpenAI 응답을 인턴의 자료 조회나 답변으로 처리하지 못했어요. 잠시 후 다시 질문해 주세요.',
});
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const unique = values => [...new Set(values)];
const characters = value => [...value].length;
const compact = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
const emptyContext = () => ({version: 1, as_of_date: null, active_qualification: null, last_recommendation_request: null});
const seoulDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
});

function safeText(value, limit = 240) {
  if (typeof value !== 'string') return null;
  return [...value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/[\p{L}\p{N}_.+-]+@[\p{L}\p{N}_.-]+\.[A-Za-z]{2,}/gu, '[redacted-email]')
    .replace(/\b(OC|(?:api|service|access|subscription)[_-]?key|token|password|secret)\s*[=:]\s*[^\s,;&]+/gi, '$1=[redacted]')]
    .slice(0, limit).join('').trim() || null;
}

function knownQualifications(evidence, metadata) {
  const savedNames = evidence.filter(plain).map(item => item.qualification);
  const catalogNames = metadata.live_official_only && Array.isArray(metadata.catalog_qualifications)
    ? metadata.catalog_qualifications : [];
  return unique([...catalogNames, ...savedNames].filter(value => typeof value === 'string' && value.trim()));
}

function mentionedQualifications(message, qualifications) {
  const compactMessage = compact(message);
  const namesByKey = new Map(qualifications.slice().reverse().map(name => [compact(name), name]));
  const mentions = [];
  for (const [key, name] of namesByKey) {
    for (let start = compactMessage.indexOf(key); start >= 0; start = compactMessage.indexOf(key, start + key.length)) {
      mentions.push({name, start, end: start + key.length});
    }
  }
  // A shorter qualification that occurs within the longer name is the same mention.
  return unique(mentions.filter(({start, end}) => !mentions.some(item => item.start <= start && item.end >= end &&
    item.end - item.start > end - start)).map(item => item.name));
}

/** 한국어의 짧은 월·일은 직전 기준일의 연도만 이어받는다. */
function readDates(message, priorDate = null) {
  const tokens = [];
  const push = (match, year, month, day) => tokens.push({start: match.index, end: match.index + match[0].length, year, month, day});
  for (const match of message.matchAll(/\b(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})\b/g)) push(match, match[1], match[2], match[3]);
  for (const match of message.matchAll(/(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/g)) push(match, match[1], match[2], match[3]);
  for (const match of message.matchAll(/\b(\d{4})(\d{2})(\d{2})\b/g)) push(match, match[1], match[2], match[3]);
  const fullYears = unique(tokens.map(token => token.year));
  for (const match of message.matchAll(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/g)) {
    if (tokens.some(token => match.index >= token.start && match.index < token.end)) continue;
    const year = fullYears.length === 1 ? fullYears[0] : priorDate?.slice(0, 4);
    push(match, year || null, match[1], match[2]);
  }
  if (tokens.some(token => !token.year)) return {error: 'missing_year', date: null, tokens};
  const values = [];
  try {
    for (const token of tokens) values.push(parseLawDate(`${token.year}-${token.month.padStart(2, '0')}-${token.day.padStart(2, '0')}`, 'message_date'));
  } catch { return {error: 'invalid_date', date: null, tokens}; }
  const dates = unique(values);
  if (dates.length > 1) return {error: 'multiple_dates', date: null, tokens};
  if (!tokens.length && /\d{4}\s*년|\d{1,2}\s*월|\b\d{4}[-./]\d{1,2}\b/u.test(message)) return {error: 'incomplete_date', date: null, tokens};
  return {error: null, date: dates[0] || null, tokens};
}

function validateContext(value, qualifications, catalogUnavailable = false) {
  if (value === null || value === undefined) return emptyContext();
  if (!plain(value)) throw new TypeError('대화 문맥 형식을 확인해 주세요.');
  let bytes;
  try { bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength; } catch { throw new TypeError('대화 문맥 형식을 확인해 주세요.'); }
  if (bytes > 8000 || Object.keys(value).some(key => !CONTEXT_KEYS.has(key)) || value.version !== undefined && value.version !== 1) throw new TypeError('대화 문맥이 너무 크거나 허용하지 않은 필드가 있습니다.');
  const result = emptyContext();
  if (value.as_of_date != null) {
    result.as_of_date = parseLawDate(value.as_of_date, 'context.as_of_date');
    if (result.as_of_date !== value.as_of_date) throw new TypeError('문맥 날짜는 ISO 형식이어야 합니다.');
  }
  if (value.active_qualification != null) {
    if (typeof value.active_qualification !== 'string') throw new TypeError('문맥의 종목을 확인해 주세요.');
    if (qualifications.includes(value.active_qualification)) result.active_qualification = value.active_qualification;
    else if (!catalogUnavailable) throw new TypeError('문맥의 종목을 확인해 주세요.');
  }
  const request = value.last_recommendation_request;
  if (request != null) {
    if (!plain(request) || Object.keys(request).length !== 3 || Object.keys(request).some(key => !REQUEST_KEYS.has(key))
      || typeof request.question !== 'string' || !request.question.trim() || characters(request.question) > 1800
      || request.qualification !== null && typeof request.qualification !== 'string') throw new TypeError('이전 추천 조건을 확인해 주세요.');
    const date = parseLawDate(request.as_of_date, 'last_recommendation_request.as_of_date');
    if (date !== request.as_of_date) throw new TypeError('이전 추천 날짜를 확인해 주세요.');
    const mentioned = readDates(request.question, date);
    if (mentioned.error || mentioned.date && mentioned.date !== date) throw new TypeError('이전 질문과 기준일이 다릅니다.');
    if (request.qualification === null || qualifications.includes(request.qualification)) {
      result.last_recommendation_request = {question: safeText(request.question, 1800), as_of_date: date, qualification: request.qualification};
    } else if (!catalogUnavailable) throw new TypeError('이전 추천 조건을 확인해 주세요.');
    if (!result.as_of_date) result.as_of_date = date;
  }
  const lookup = value.last_standard_lookup;
  if (lookup != null) {
    if (!plain(lookup) || Object.keys(lookup).some(key=>!['qualification','mode','as_of_date','kind','source'].includes(key)) ||
        typeof lookup.qualification !== 'string' || !/^[\p{L}\p{N} ()·ㆍ.\-]{1,80}$/u.test(lookup.qualification) ||
        !['latest','active'].includes(lookup.mode) || lookup.as_of_date != null && parseLawDate(lookup.as_of_date) !== lookup.as_of_date ||
        lookup.kind != null && !publicLookupKinds.has(lookup.kind) || lookup.source != null && !publicLookupSources.has(lookup.source)) {
      throw new TypeError('이전 종목 정보 조회 조건을 확인해 주세요.');
    }
    result.last_standard_lookup={...lookup};
  }
  const law=value.last_law_lookup;
  if(law!=null){
    if(!plain(law)||Object.keys(law).some(key=>!['query','as_of_date'].includes(key))||!safeText(law.query,160)||
      characters(law.query)>160||typeof law.as_of_date!=='string'||parseLawDate(law.as_of_date)!==law.as_of_date){
      throw new TypeError('이전 법령 조회 조건을 확인해 주세요.');
    }
    result.last_law_lookup={query:safeText(law.query,160),as_of_date:law.as_of_date};
  }
  const related=value.last_qualification_law_lookup;
  if(related!=null){
    if(!plain(related)||Object.keys(related).length!==1||typeof related.qualification!=='string'||
      !/^[\p{L}\p{N}][\p{L}\p{N} ().·ㆍ＆&+\-/]{1,99}$/u.test(related.qualification)){
      throw new TypeError('이전 관련 법령 조회 조건을 확인해 주세요.');
    }
    result.last_qualification_law_lookup={qualification:related.qualification};
  }
  return result;
}

function clarify(context, code, prompt, field = 'as_of_date') {
  return {summary: prompt, as_of_date: context.as_of_date, qualification: context.active_qualification,
    intent: 'clarify', analysis: null, explanation: null, context: structuredClone(context),
    clarification: {code, field, prompt}};
}

function dateClarification(context, error) {
  const prompts = {
    missing_year: '몇 년 기준인가요? 예: 2026년 3월 2일 기준으로 추천해줘.',
    invalid_date: '존재하지 않는 날짜입니다. 분석 기준일을 다시 입력해 주세요.',
    multiple_dates: '질문에 서로 다른 날짜가 있습니다. 분석 기준일을 하나로 지정해 주세요.',
    incomplete_date: '연·월·일을 함께 알려 주세요. 예: 2026.02.11 기준으로 추천해줘.',
  };
  return clarify(context, error, prompts[error]);
}

// 저장된 추천 질문의 날짜도 새 기준일로 바꿔 옛 날짜가 검색 문맥에 남지 않게 한다.
function requestQuestion(question, asOf) {
  return (safeText(question, 1600) || '출제기준 정비 우선순위를 추천해줘')
    .replace(/\b\d{4}\s*[-./]\s*\d{1,2}\s*[-./]\s*\d{1,2}\b/g, asOf)
    .replace(/\d{4}\s*년\s*\d{1,2}\s*월\s*\d{1,2}\s*일/g, asOf)
    .replace(/\b\d{8}\b/g, asOf)
    .replace(/\d{1,2}\s*월\s*\d{1,2}\s*일/g, asOf);
}

function assistantAnswer(summary, context) {
  return {summary, as_of_date:null, qualification:null, intent:'answer', analysis:null, explanation:null, context};
}

async function officialQualificationAnswer(request, context, today, lookupOfficial, qualifications) {
  const {qualification,mode,as_of_date,kind,source,requested_year,error}=request;
  if (error || !qualification) {
    const subjectError=['missing_qualification','unknown_qualification','ambiguous_qualification'].includes(error) || !qualification;
    const prompt=subjectError?'어느 종목의 정보를 찾아볼까요? 종목 이름을 알려 주세요.':
      error==='conflicting_mode'?'최신 공개판과 특정 날짜에 적용되는 판본 중 어느 쪽을 볼까요?':
        '어느 날짜에 적용되는 출제기준을 볼까요? 연·월·일을 함께 알려 주세요.';
    return clarify(context,error??'missing_qualification',prompt,subjectError?'qualification':'as_of_date');
  }
  const lookup=await Promise.resolve().then(()=>lookupOfficial({qualification,mode,asOf:as_of_date,today,kind,source,
    ...(requested_year?{requested_year}:{})})).catch(()=>null);
  const catalog_lookup=lookup?.catalog_lookup;
  const official_lookup=lookup?.official_lookup;
  const found=catalog_lookup?.status==='found'||official_lookup?.status==='found';
  const ambiguous=catalog_lookup?.status==='ambiguous'||official_lookup?.status==='ambiguous';
  const unavailable=!lookup||catalog_lookup?.status==='unavailable'||official_lookup?.status==='unavailable';
  const verifiedName=catalog_lookup?.qualification||official_lookup?.qualification||qualification;
  const site=source==='both'?'큐넷과 씨큐넷':source==='cqnet'?'씨큐넷':'큐넷';
  const edition=catalog_lookup?.status==='found';
  const label=mode==='active'?'기준일에 적용되는 출제기준':'최신 공개 출제기준';
  const summary=found?`${verifiedName}의 ${edition?label+'을':'관련 공식 자료를'} 찾았어요.`:
    ambiguous?`${site}에서 ${qualification}의 자료가 여러 건으로 확인됐어요. 판본을 하나로 확정할 수 없어 확인 가능한 자료를 표시했어요.`:
      unavailable?`지금 ${site}의 공식 자료를 열지 못했어요. 잠시 후 다시 조회해 주세요.`:
        `${site}의 공개 검색에서 ${qualification}의 요청하신 자료를 찾지 못했어요.`;
  const active_qualification=qualifications.find(name=>compact(name)===compact(verifiedName))??null;
  const nextContext=found?{...context,active_qualification,...(as_of_date?{as_of_date}:{}),
    last_standard_lookup:{qualification:verifiedName,mode,as_of_date:as_of_date??null,kind,source}}:context;
  return {summary,as_of_date:as_of_date??null,qualification:verifiedName,intent:'standard_lookup',analysis:null,explanation:null,context:nextContext,
    ...(catalog_lookup?{catalog_lookup}:{}),...(official_lookup?{official_lookup}:{})};
}

function validDate(value) {
  try {return typeof value==='string'&&parseLawDate(value)===value?value:null;}
  catch {return null;}
}

function semanticReview(plan, message, context, qualifications) {
  const prior=context.last_recommendation_request;
  const proposed=typeof plan.qualification==='string'?plan.qualification.trim():null;
  // Requests reaching this function have already selected the review tool.
  const scope=plan.scope??(plan.action==='explain'?'previous':proposed?'qualification':prior?'previous':'all');
  if(!['qualification','all','previous'].includes(scope)||scope==='all'&&proposed)return null;
  const explicitDate=validDate(plan.as_of_date);
  if(plan.as_of_date&&!explicitDate)return dateClarification(context,'invalid_date');
  const asOf=explicitDate??(scope==='previous'?prior?.as_of_date:null)??context.as_of_date??prior?.as_of_date??null;
  const candidate=scope==='all'?null:scope==='previous'&&prior?prior.qualification:
    proposed||context.active_qualification||context.last_standard_lookup?.qualification||null;
  const name=candidate&&qualifications.find(qualification=>compact(qualification)===compact(candidate));
  const inheritedWhole=scope==='previous'&&prior?.qualification===null;
  if(scope!=='all'&&!inheritedWhole&&!name){
    return clarify({...context,as_of_date:asOf},candidate?'unknown_qualification':'missing_qualification',
      '어느 종목의 출제기준을 검토할까요?', 'qualification');
  }
  const qualification=name||null;
  if(!asOf)return clarify({...context,active_qualification:qualification},'missing_date','어느 날짜를 기준으로 검토할까요?');
  const repeated=scope==='previous'&&prior&&prior.qualification===qualification&&prior.as_of_date===asOf;
  const question=requestQuestion(repeated?prior.question:message,asOf);
  const intent=plan.action==='explain'&&repeated?'explain_first':prior&&asOf!==prior.as_of_date?'change_date':'recommend';
  return {summary:'기준일에 적용되는 공식 원문을 조사합니다.',as_of_date:asOf,qualification,intent,analysis:null,explanation:null,
    context:{...context,as_of_date:asOf,active_qualification:qualification,last_recommendation_request:{question,as_of_date:asOf,qualification}}};
}

async function semanticLawLookup(plan,context,today,lookupLaw) {
  const query=safeText(plan.query,160)||context.last_law_lookup?.query;
  if(!query)return clarify(context,'missing_law','어떤 법령이나 조문을 찾아볼까요?','message');
  const selected=validDate(plan.as_of_date);
  if(plan.as_of_date&&!selected)return dateClarification(context,'invalid_date');
  const asOf=selected??context.as_of_date??context.last_law_lookup?.as_of_date??today;
  const unavailable={status:'unavailable',query,reference_date:asOf,results:[]};
  const law_lookup=await Promise.resolve().then(()=>lookupLaw?.({query,asOf,today})).catch(()=>null)??unavailable;
  const summary=law_lookup.status==='found'?`법제처에서 ‘${law_lookup.query||query}’의 공식 원문을 찾았어요.`:
    law_lookup.status==='not_found'?`법제처 공개 조회에서 ‘${query}’에 해당하는 원문을 찾지 못했어요.`:
      '지금은 법제처 OpenAPI에서 법령 원문을 받아오지 못했어요.';
  const nextContext={...context,as_of_date:asOf,last_law_lookup:{query,as_of_date:asOf}};
  return {summary,as_of_date:asOf,qualification:null,intent:'law_lookup',analysis:null,explanation:null,context:nextContext,law_lookup};
}

async function semanticQualificationLawLookup(plan,context,qualifications,today,lookupRelatedLaws) {
  const qualification=safeText(plan.qualification,100)||context.active_qualification||
    context.last_qualification_law_lookup?.qualification||context.last_standard_lookup?.qualification||context.last_recommendation_request?.qualification;
  if(!qualification)return clarify(context,'missing_qualification','어느 종목의 관련 법령을 찾아볼까요?','qualification');
  const selected=validDate(plan.as_of_date);
  if(plan.as_of_date&&!selected)return dateClarification(context,'invalid_date');
  const asOf=selected??context.as_of_date??today;
  const unavailable={status:'unavailable',qualification,reference_date:asOf,results:[],unverified:[],partial:true};
  const law_lookup=await Promise.resolve().then(()=>lookupRelatedLaws?.({qualification,asOf,today})).catch(()=>null)??unavailable;
  const verifiedName=law_lookup.qualification??qualification;
  const summary=law_lookup.status==='found'?`${verifiedName} 관련 법령 ${law_lookup.results.length}건을 찾았어요.`:
    law_lookup.unverified?.length?`${verifiedName} 관련 공식 자료에서 찾은 법령명을 표시했어요. 원문 링크는 확인하지 못했어요.`:
      law_lookup.status==='not_found'?`확인한 공식 자료에서 ${verifiedName} 관련 법령을 찾지 못했어요.`:
        `지금은 ${verifiedName}의 관련 법령을 공식 자료에서 확인하지 못했어요.`;
  const active_qualification=qualifications.find(name=>compact(name)===compact(verifiedName))??null;
  return {summary,as_of_date:asOf,qualification:verifiedName,intent:'law_lookup',analysis:null,explanation:null,
    context:{...context,as_of_date:asOf,active_qualification,last_qualification_law_lookup:{qualification:verifiedName}},law_lookup};
}

async function semanticChat(plan,{rawMessage,context,qualifications,today,lookupOfficial,lookupLaw,lookupRelatedLaws}) {
  if(plan?.action==='answer'){
    const answer=safeText(plan.answer,6500);
    if(answer)return {...assistantAnswer(answer,context),...(Array.isArray(plan.web_sources)&&plan.web_sources.length?{web_sources:plan.web_sources}:{})};
  }else if(plan?.action==='clarify'){
    const prompt=safeText(plan.answer,500);
    if(prompt)return clarify(context,'assistant_clarification',prompt,'message');
  }else if(plan?.action==='review'||plan?.action==='explain'){
    const review=semanticReview(plan,rawMessage,context,qualifications);
    if(review)return review;
  }else if(plan?.action==='qualification_lookup'){
    if(!lookupOfficial)return assistantAnswer('지금은 공식 종목 자료 조회에 연결할 수 없어요.',context);
    const fallback=context.last_standard_lookup?.qualification??context.active_qualification??context.last_recommendation_request?.qualification;
    const qualification=typeof plan.qualification==='string'&&plan.qualification.trim()?plan.qualification.trim():fallback;
    if(!publicLookupKinds.has(plan.kind)||!publicLookupSources.has(plan.source)||!['latest','active'].includes(plan.mode))return null;
    if(qualification&&!/^[\p{L}\p{N} ()·ㆍ.\-]{1,80}$/u.test(qualification))return clarify(context,'unknown_qualification','조회할 종목의 이름을 알려 주세요.','qualification');
    const selected=validDate(plan.as_of_date);
    if(plan.as_of_date&&!selected)return dateClarification(context,'invalid_date');
    const as_of_date=plan.mode==='active'?selected??context.as_of_date??today:null;
    return officialQualificationAnswer({...plan,qualification,as_of_date},context,today,lookupOfficial,qualifications);
  }else if(plan?.action==='law_lookup'){
    return semanticLawLookup(plan,context,today,lookupLaw);
  }else if(plan?.action==='related_law_lookup'){
    return semanticQualificationLawLookup(plan,context,qualifications,today,lookupRelatedLaws);
  }
  const failure=plan?.failure;
  return assistantAnswer(Object.hasOwn(chatFailureMessages,failure)?chatFailureMessages[failure]:
    '지금은 인턴의 답변을 받지 못했어요. 잠시 후 다시 질문해 주세요.',context);
}

function shortageSummary(analysis, prefix = '') {
  const rows = analysis.ranking.insufficient;
  const selected = analysis.review_scope?.qualifications?.find(row => row.qualification === analysis.qualification);
  const resolved = selected?.issues?.find(item => item.outcome === 'no_candidates_in_reviewed_scope');
  if (resolved) return `${prefix}${analysis.as_of_date} 기준, ‘${resolved.item}’ 항목은 적용 판본에서 빠져 이 쟁점은 해당 없어요. ${selected.qualification} 종목 전체는 다른 근거를 더 확인해야 해서 자료 부족입니다.`;
  const reasons = unique(rows.flatMap(row => row.reasons || [])).slice(0, 2);
  return `${prefix}${analysis.as_of_date} 기준으로 정비할 종목의 우선순위를 추천할 근거가 부족합니다.`
    + (rows.length > 1 ? ` ${rows.length}개 종목이 평가에서 제외됐습니다.` : '')
    + (reasons.length ? ` ${reasons.join(' ')}` : ' 해당 시점의 법령·출제기준·항목별 연결 근거가 필요합니다.');
}

function recommendationSummary(analysis) {
  const rows = analysis.ranking.ranked;
  if (!rows.length && analysis.status === 'no_candidates') return `${analysis.as_of_date} 기준, 검토 범위 내 추천 종목이 없습니다.`;
  if (!rows.length) return shortageSummary(analysis);
  const first = rows[0];
  let summary = `${analysis.as_of_date} 기준 첫 검토 후보는 ${first.qualification}입니다 (${first.category_label}).`;
  if (rows[1]) summary += ` 다음 후보는 ${rows[1].qualification}입니다 (${rows[1].category_label}).`;
  if (first.operational_changes?.length) {
    const change = first.operational_changes[0];
    summary += ` ${change.subject}의 ‘${change.item}’: ${change.summary}`;
  }
  if (first.category === 'association_review') summary += ' 종목 영향은 아직 확정되지 않았습니다.';
  else summary += ' 확보된 근거 범위의 조건부 추천입니다.';
  return summary;
}

function buildExplanation(evidence, analysis, row) {
  const allowed = new Map(filterEvidence(evidence, analysis.as_of_date).items.map(item => [item.id, item]));
  const cards = new Map(analysis.evidence.map(card => [card.id, card]));
  const rowIds = new Set(row.evidence_ids), standardIds = new Set(), lawIds = new Set(), connections = [];
  for (const id of row.evidence_ids) {
    const item = allowed.get(id), metadata = item?.metadata || {};
    if (item?.kind !== 'mapping') continue;
    const values = key => typeof metadata[key] === 'string' ? [metadata[key]] : Array.isArray(metadata[key]) ? metadata[key] : [];
    const standards = values('standard_evidence_ids').filter(id => rowIds.has(id) && allowed.get(id)?.kind === 'standard');
    const laws = values('law_evidence_ids').filter(id => rowIds.has(id) && allowed.get(id)?.kind === 'law');
    if (!standards.length || !laws.length) continue;
    for (const id of standards) standardIds.add(id);
    for (const id of laws) lawIds.add(id);
    connections.push({mapping_id: id, confirmation: safeText(metadata.confirmation, 40) || 'unknown',
      relation: safeText(metadata.relation, 40) || 'unknown', standard_evidence_ids: standards, law_evidence_ids: laws});
  }
  // 항목 만료가 추천 사유인 경우에도 실제 target만 설명한다. 모든 과목과
  // 모든 조문을 한꺼번에 서로 영향을 주는 쌍으로 묶지 않는다.
  for (const event of row.deadline_events || []) {
    const targets = allowed.get(event.id)?.metadata?.target_evidence_ids || [];
    for (const id of typeof targets === 'string' ? [targets] : targets) {
      if (!rowIds.has(id)) continue;
      if (allowed.get(id)?.kind === 'standard') standardIds.add(id);
      if (allowed.get(id)?.kind === 'law') lawIds.add(id);
    }
  }
  const operations = [], subjects = [], articles = [], links = [], missing = [];
  for (const change of row.operational_changes || []) {
    for (const id of change.standard_evidence_ids) standardIds.add(id);
    for (const id of change.operation_evidence_ids) {
      const card = cards.get(id);
      if (!card) continue;
      operations.push({evidence_id: id, title: card.title, summary: change.summary, source: card.source});
      if (card.source?.official_url) links.push({evidence_id: id, label: '실무 운영 공식 근거', url: card.source.official_url});
    }
  }
  for (const id of standardIds) {
    const raw = allowed.get(id), card = cards.get(id), metadata = raw.metadata || {};
    if (!card) continue;
    const subject = {evidence_id: id, title: card.title,
      subject: safeText(metadata.subject), main_item: safeText(metadata.main_item),
      sub_item: safeText(metadata.sub_item), detail_item: safeText(metadata.detail_item), source: card.source};
    subjects.push(subject);
    if (!subject.subject) missing.push('과목 필드가 현재 저장 근거에 없어 과목명을 추측하지 않았습니다.');
    if (!subject.main_item && !subject.sub_item && !subject.detail_item) missing.push('세부항목 필드가 현재 저장 근거에 없습니다.');
    if (card.source?.official_url) links.push({evidence_id: id, label: '출제기준 원문', url: card.source.official_url});
    else missing.push('출제기준 PDF의 공식 원문 링크가 없어 새 링크를 만들지 않았습니다.');
  }
  for (const id of lawIds) {
    const raw = allowed.get(id), card = cards.get(id);
    if (!card) continue;
    articles.push({evidence_id: id, title: card.title, article_name: safeText(raw.metadata?.article_name),
      article_identifier: safeText(String(card.source?.article_number ?? raw.metadata?.article_id ?? ''), 100), source: card.source});
    if (card.source?.official_url) links.push({evidence_id: id, label: '법령 버전 원문', url: card.source.official_url});
    else missing.push('관련 법령의 공식 버전 원문 링크가 현재 근거에 없습니다.');
  }
  if (!subjects.length) missing.push('추천 사유에 연결된 출제기준 과목·항목 근거가 없습니다.');
  if (!articles.length && !operations.length) missing.push('추천 사유에 직접 연결된 법령 조문 근거가 없습니다.');
  return {qualification: row.qualification, as_of_date: analysis.as_of_date, reasons: [...row.reasons],
    connections, subjects, articles, ...(operations.length ? {operations} : {}), links, evidence_ids: [...row.evidence_ids],
    missing_fields: unique(missing), events: structuredClone(row.deadline_events || [])};
}

async function explainFirst(evidence, message, context, metadata) {
  const request = context.last_recommendation_request;
  if (!request) return clarify(context, 'recommendation_required', '먼저 기준일을 정해 종목 추천을 요청해 주세요.', 'message');
  // 브라우저의 active_qualification이나 순위 숫자를 그대로 쓰지 않는다.
  const ranking = rankPriorities(evidence, {as_of_date: request.as_of_date, qualification: request.qualification});
  const first = ranking.ranked[0];
  if (!first) {
    const analysis = await analyzeLawAI(evidence, {question: requestQuestion(request.question, request.as_of_date),
      as_of_date: request.as_of_date, qualification: request.qualification}, metadata);
    return {summary: analysis.status === 'no_candidates' ? recommendationSummary(analysis) : shortageSummary(analysis, '직전 답변에는 추천된 첫 번째 종목이 없습니다. '), as_of_date: request.as_of_date,
      qualification: request.qualification, intent: 'explain_first', analysis, explanation: null,
      context: {...context, as_of_date: request.as_of_date, active_qualification: request.qualification}};
  }
  const analysis = await analyzeLawAI(evidence, {question: `${first.qualification}의 정비 검토 이유와 관련 과목 조문 근거`,
    as_of_date: request.as_of_date, qualification: first.qualification}, metadata);
  const row = analysis.ranking.ranked.find(row => row.qualification === first.qualification);
  if (!row) throw new TypeError('추천 근거를 다시 확인해 주세요.');
  const explanation = buildExplanation(evidence, analysis, row);
  const reason = row.reasons.slice(0, 2).join(' ');
  const summary = `첫 번째 검토 후보는 ${first.qualification}입니다 (${request.as_of_date} 기준). ${reason}`
    + (explanation.subjects.length ? (explanation.operations?.length ? ' 아래에서 해당 과목의 출제기준과 공식 실무 근거를 확인할 수 있습니다.' : ' 아래에서 연결된 과목·항목과 법령 버전 원문을 확인할 수 있습니다.') : ' 현재 자료에 없는 과목·조문은 추측하지 않았습니다.');
  return {summary, as_of_date: request.as_of_date, qualification: first.qualification, intent: 'explain_first',
    analysis, explanation, context: {...context, as_of_date: request.as_of_date, active_qualification: first.qualification}};
}

/** 추천→첫 종목 이유→날짜 변경을 같은 정형 상태로 이어간다. 배포나 저장은 하지 않는다. */
export async function respondToLawChat(evidence, input, metadata = {}, {now = new Date(), chatModel, lookupOfficial, lookupLaw, lookupRelatedLaws, history = []} = {}) {
  if (!Array.isArray(evidence) || !plain(input) || Object.keys(input).some(key => !['message', 'context'].includes(key))
    || typeof input.message !== 'string' || !input.message.trim() || characters(input.message) > 2000) throw new TypeError('질문 형식을 확인해 주세요.');
  const rawMessage = input.message.trim();
  const today = metadata.live_official_only ? seoulDate.format(now) : null;
  const qualifications = knownQualifications(evidence, metadata);
  const context = validateContext(input.context, qualifications, metadata.catalog_qualification_lookup_failed);
  if (metadata.live_official_only && chatModel) {
    const plan = await Promise.resolve().then(() =>
      chatModel({message:rawMessage,history,context,qualifications,today})).catch(() => null);
    return await semanticChat(plan,{rawMessage,context,qualifications,today,lookupOfficial,lookupLaw,lookupRelatedLaws})??
      assistantAnswer('이 요청을 처리할 자료 조회나 검토 조건을 확인하지 못했어요.',context);
  }
  // Read-only sessions have no model access. Retain their existing public catalog lookup.
  if (metadata.live_official_only && lookupOfficial) {
    const request=parseStandardLookup(rawMessage,qualifications,{today,context});
    if(request)return officialQualificationAnswer(request,context,today,lookupOfficial,qualifications);
  }
  const message = metadata.live_official_only
    ? rawMessage.replace(/(?<![\p{L}\p{N}])오늘(?=\s|기준|[과와]\s|[?.!,]|$)/gu, today)
    : rawMessage;
  const dates = readDates(message, context.as_of_date || context.last_recommendation_request?.as_of_date);
  const mentioned = mentionedQualifications(message, qualifications);
  const all = /전체\s*종목|모든\s*종목|전\s*종목|전체\s*(?:추천|다시)/u.test(message) || !mentioned.length && /전체/u.test(message);
  const explicitQualification = all ? null : mentioned[0] || undefined;
  const firstReference = /첫\s*(?:번째|번(?:째)?|순위)|(?<!\d)1\s*(?:번째|번|순위|위)/u.test(message);
  const why = /왜|이유|근거|과목|조문|설명|원문|링크/u.test(message);
  const followUp = /^(?:그럼|그러면|그렇다면)(?:\s|,)|기준으로는\s*[?.!]*$/u.test(message);
  const selection = /정비\s*(?:(?:대상|필요)\s*)?종목|정비할(?:\s*만한)?\s*종목|(?:어떤|어느)\s*종목|(?:정비|검토)\s*목록/u.test(message);
  const maintenance = /정비|개편|손봐|손볼|고쳐|수정.{0,12}(?:필요|해야|여부)|검토.{0,8}(?:여부|필요|해야|대상|해\s*줘)/u.test(message);
  const namedFollowUp = metadata.live_official_only && context.last_recommendation_request && explicitQualification && followUp && !why;
  const recommendation = selection || maintenance || namedFollowUp || /추천|우선\s*순위/u.test(message);
  const onlyDate = metadata.live_official_only && dates.tokens.length === 1 && dates.tokens.some(({start, end}) =>
    /^(?:(?:그럼|그러면|그렇다면)[\s,]*)?(?:기준\s*일?\s*[:：]?\s*)?$/u.test(message.slice(0, start)) &&
    /^(?:\.\s*)?(?:\([월화수목금토일](?:요일)?\)\s*)?(?:기준(?:일|으로(?:는|요)?)?)?(?:\s*(?:확인|조회)(?:\s*해\s*(?:줘|주세요))?)?\s*[?.!]*$/u.test(message.slice(end).trim()));
  delete context.last_standard_lookup;
  if (dates.error) return dateClarification(context, dates.error);
  if (mentioned.length > 1 && !all) return clarify({...context, as_of_date: dates.date || context.as_of_date}, 'ambiguous_qualification', '한 종목의 전체 이름을 지정하거나 전체 종목 추천이라고 말씀해 주세요.', 'qualification');
  const wholeScopeDate = onlyDate && !followUp && /^\d{4}/u.test(message.slice(dates.tokens[0].start)) &&
    (context.as_of_date !== null || !context.active_qualification);
  const asOf = dates.date || context.as_of_date;
  if (!all && !mentioned.length && recommendation && /[가-힣A-Za-z0-9]+\s*(?:산업기사|기사|기능사|기능장|기술사|미용장|관리사|지도사|평가사)/u.test(message)) return clarify({...context, as_of_date: asOf}, 'unknown_qualification', '현재 자료에 없는 종목이거나 이름이 모호합니다. 등록된 종목의 전체 이름 또는 전체 종목 추천이라고 말씀해 주세요.', 'qualification');
  if (!asOf) return clarify({...context, active_qualification: explicitQualification === undefined ? context.active_qualification : explicitQualification},
    'missing_date', '언제 기준으로 볼까요? 예: 2026.02.11 기준 정비할 종목 추천해줘.');
  // 날짜가 달라진 질문은 왜 설명으로 좁아진 종목이 아니라 원 추천 범위로 돌아간다.
  const changed = Boolean(dates.date && context.last_recommendation_request && dates.date !== context.last_recommendation_request.as_of_date);
  if (!changed && (firstReference || why && !selection && !dates.date && explicitQualification === undefined && context.last_recommendation_request)) {
    if(metadata.live_official_only && context.last_recommendation_request) return {summary:'직전 기준으로 공식 원문을 다시 조사합니다.',
      as_of_date:asOf,qualification:context.last_recommendation_request.qualification,intent:'explain_first',analysis:null,explanation:null,context};
    return explainFirst(evidence, message, {...context, as_of_date: asOf}, metadata);
  }
  const repeatRequest = !wholeScopeDate && !selection && explicitQualification === undefined && context.last_recommendation_request &&
    (onlyDate || changed && (!recommendation || followUp));
  const shouldRecommend = recommendation || repeatRequest || all || onlyDate;
  let qualification = context.active_qualification;
  if (explicitQualification !== undefined) qualification = explicitQualification;
  else if (wholeScopeDate || selection || dates.date && recommendation && !followUp) qualification = null;
  else if (shouldRecommend && context.last_recommendation_request) qualification = context.last_recommendation_request.qualification;
  const question = requestQuestion(repeatRequest ? context.last_recommendation_request.question : message, asOf);
  const nextContext = {...context, as_of_date: asOf, active_qualification: qualification};
  if (shouldRecommend) nextContext.last_recommendation_request = {question, as_of_date: asOf, qualification};
  const intent = changed && shouldRecommend ? 'change_date' : shouldRecommend ? 'recommend' : 'search';
  if (shouldRecommend && metadata.live_official_only) return {summary:'기준일에 적용되는 공식 원문을 조사합니다.',
    as_of_date:asOf,qualification,intent,analysis:null,explanation:null,context:nextContext};
  const analysis = await analyzeLawAI(evidence, {question, as_of_date: asOf, qualification}, metadata);
  const summary = shouldRecommend ? recommendationSummary(analysis)
    : analysis.evidence.length ? `${asOf} 기준 ${qualification || '전체 범위'}에서 관련 근거 ${analysis.evidence.length}개를 찾았습니다. 검색 관련성과 정비 영향 확정은 구분합니다.`
      : shortageSummary(analysis);
  return {summary, as_of_date: asOf, qualification, intent, analysis, explanation: null, context: nextContext};
}
