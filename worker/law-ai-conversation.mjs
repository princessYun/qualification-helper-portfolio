/**
 * 한 줄 질문에서 기준일·종목·후속 의도를 읽고 기존 검증 엔진에 전달한다.
 * 정형 문맥에는 조회 조건만 보관한다. 순위와 근거는 매번 서버 자료로
 * 재계산하므로 브라우저가 보낸 종목명이나 이전 근거를 추천 사실로 믿지 않는다.
 * 파일·DB·환경변수·외부 통신을 사용하지 않는 로컬 대화 처리기다.
 */
import {analyzeLawAI, filterEvidence, parseLawDate, rankPriorities} from './law-ai-engine.mjs';

const CONTEXT_KEYS = new Set(['version', 'as_of_date', 'active_qualification', 'last_recommendation_request']);
const REQUEST_KEYS = new Set(['question', 'as_of_date', 'qualification']);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const unique = values => [...new Set(values)];
const characters = value => [...value].length;
const compact = value => value.replace(/\s+/gu, '');
const emptyContext = () => ({version: 1, as_of_date: null, active_qualification: null, last_recommendation_request: null});

function safeText(value, limit = 240) {
  if (typeof value !== 'string') return null;
  return [...value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/[\p{L}\p{N}_.+-]+@[\p{L}\p{N}_.-]+\.[A-Za-z]{2,}/gu, '[redacted-email]')
    .replace(/\b(OC|api_key|apikey|token|password|secret)\s*[=:]\s*[^\s,;&]+/gi, '$1=[redacted]')]
    .slice(0, limit).join('').trim() || null;
}

function knownQualifications(evidence) {
  return unique(evidence.filter(plain).map(item => item.qualification)
    .filter(value => typeof value === 'string' && value.trim()));
}

/** 한국어의 짧은 월·일은 직전 기준일의 연도만 이어받는다. 오늘은 사용하지 않는다. */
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

function validateContext(value, qualifications) {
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
    if (typeof value.active_qualification !== 'string' || !qualifications.includes(value.active_qualification)) throw new TypeError('문맥의 종목을 확인해 주세요.');
    result.active_qualification = value.active_qualification;
  }
  const request = value.last_recommendation_request;
  if (request != null) {
    if (!plain(request) || Object.keys(request).length !== 3 || Object.keys(request).some(key => !REQUEST_KEYS.has(key))
      || typeof request.question !== 'string' || !request.question.trim() || characters(request.question) > 1800
      || request.qualification !== null && (typeof request.qualification !== 'string' || !qualifications.includes(request.qualification))) throw new TypeError('이전 추천 조건을 확인해 주세요.');
    const date = parseLawDate(request.as_of_date, 'last_recommendation_request.as_of_date');
    if (date !== request.as_of_date) throw new TypeError('이전 추천 날짜를 확인해 주세요.');
    const mentioned = readDates(request.question, date);
    if (mentioned.error || mentioned.date && mentioned.date !== date) throw new TypeError('이전 질문과 기준일이 다릅니다.');
    result.last_recommendation_request = {question: safeText(request.question, 1800), as_of_date: date, qualification: request.qualification};
    if (!result.as_of_date) result.as_of_date = date;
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
export async function respondToLawChat(evidence, input, metadata = {}) {
  if (!Array.isArray(evidence) || !plain(input) || Object.keys(input).some(key => !['message', 'context'].includes(key))
    || typeof input.message !== 'string' || !input.message.trim() || characters(input.message) > 2000) throw new TypeError('질문 형식을 확인해 주세요.');
  const message = input.message.trim(), qualifications = knownQualifications(evidence);
  const context = validateContext(input.context, qualifications);
  const dates = readDates(message, context.as_of_date || context.last_recommendation_request?.as_of_date);
  if (dates.error) return dateClarification(context, dates.error);
  const mentioned = qualifications.filter(name => compact(message).includes(compact(name)));
  const all = /전체\s*종목|모든\s*종목|전\s*종목|전체\s*(?:추천|다시)/u.test(message) || !mentioned.length && /전체/u.test(message);
  if (mentioned.length > 1 && !all) return clarify({...context, as_of_date: dates.date || context.as_of_date}, 'ambiguous_qualification', '한 종목의 전체 이름을 지정하거나 전체 종목 추천이라고 말씀해 주세요.', 'qualification');
  const explicitQualification = all ? null : mentioned[0] || undefined;
  const firstReference = /첫\s*(?:번째|번(?:째)?|순위)|(?<!\d)1\s*(?:번째|번|순위|위)/u.test(message);
  const why = /왜|이유|근거|과목|조문|설명|원문|링크/u.test(message);
  const recommendation = /추천|우선\s*순위|정비할|어떤\s*종목|정비.*(?:종목|우선)|실무\s*(?:변경|변화).*?(?:검토|정비)/u.test(message);
  const asOf = dates.date || context.as_of_date;
  if (!all && !mentioned.length && recommendation && /[가-힣A-Za-z0-9]+\s*(?:산업기사|기사|기능사|기능장|기술사|미용장)/u.test(message)) return clarify({...context, as_of_date: asOf}, 'unknown_qualification', '현재 자료에 없는 종목이거나 이름이 모호합니다. 등록된 종목의 전체 이름 또는 전체 종목 추천이라고 말씀해 주세요.', 'qualification');
  if (!asOf) return clarify(context, 'missing_date', '언제 기준으로 볼까요? 예: 2026.02.11 기준 정비할 종목 추천해줘.');
  // 날짜가 달라진 질문은 왜 설명으로 좁아진 종목이 아니라 원 추천 범위로 돌아간다.
  const changed = Boolean(dates.date && context.last_recommendation_request && dates.date !== context.last_recommendation_request.as_of_date);
  if (!changed && (firstReference || why && explicitQualification === undefined && context.last_recommendation_request)) {
    if(metadata.live_official_only && context.last_recommendation_request) return {summary:'직전 기준으로 공식 원문을 다시 조사합니다.',
      as_of_date:asOf,qualification:context.last_recommendation_request.qualification,intent:'explain_first',analysis:null,explanation:null,context};
    return explainFirst(evidence, message, {...context, as_of_date: asOf}, metadata);
  }
  const repeatRequest = changed && context.last_recommendation_request && explicitQualification === undefined;
  const shouldRecommend = recommendation || repeatRequest || all;
  const qualification = explicitQualification !== undefined ? explicitQualification
    : shouldRecommend ? context.last_recommendation_request?.qualification ?? null : context.active_qualification;
  const question = requestQuestion(repeatRequest ? context.last_recommendation_request.question : message, asOf);
  const nextContext = {...context, as_of_date: asOf, active_qualification: qualification};
  if (shouldRecommend) nextContext.last_recommendation_request = {question, as_of_date: asOf, qualification};
  const intent = repeatRequest || changed && shouldRecommend ? 'change_date' : shouldRecommend ? 'recommend' : 'search';
  if (shouldRecommend && metadata.live_official_only) return {summary:'기준일에 적용되는 공식 원문을 조사합니다.',
    as_of_date:asOf,qualification,intent,analysis:null,explanation:null,context:nextContext};
  const analysis = await analyzeLawAI(evidence, {question, as_of_date: asOf, qualification}, metadata);
  const summary = shouldRecommend ? recommendationSummary(analysis)
    : analysis.evidence.length ? `${asOf} 기준 ${qualification || '전체 범위'}에서 관련 근거 ${analysis.evidence.length}개를 찾았습니다. 검색 관련성과 정비 영향 확정은 구분합니다.`
      : shortageSummary(analysis);
  return {summary, as_of_date: asOf, qualification, intent, analysis, explanation: null, context: nextContext};
}

