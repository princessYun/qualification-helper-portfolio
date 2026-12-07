/** 화면과 분석 API 사이의 대화 전달 계층. 대화는 페이지 메모리에만 보관한다. */
const maxHistoryMessages = 8;
const maxHistoryText = 1200;
const maxHistoryTotal = 6000;
const defaultReviewBatchSize = 6;
const sourceFields = {law_change:'legal_sources',agency_change:'agency_sources'};
const sourceHistory = [
  ['law_change','legal_sources','관련 법령'],
  ['law_change','legal_changes','법령 변경사항'],
  ['agency_change','agency_sources','소관부처 자료'],
];

function historyText(value, limit = maxHistoryText) {
  return typeof value === 'string' ? value.trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() : '';
}

function lookupHistoryText(result) {
  const editionList = Array.isArray(result.catalog_lookup?.current_editions) && result.catalog_lookup.current_editions.length
    ? [...array(result.catalog_lookup.editions).slice(0,1),...result.catalog_lookup.current_editions.slice(0,2)]
    : array(result.catalog_lookup?.editions).slice(0,3);
  const rows = [
    ...editionList.map(row=>[row.title,row.period||[row.start,row.end].filter(Boolean).join(' ~ '),
      row.status==='upcoming'?'시행 예정':row.status==='active'?'기준일에 적용':'']),
    ...array(result.law_lookup?.results).slice(0,2).map(row=>[row.title,row.effective_on?`시행 ${row.effective_on}`:'',row.excerpt]),
    ...array(result.official_lookup?.results).slice(0,2).map(row=>[row.title,row.excerpt]),
  ];
  return historyText(rows.map(fields=>fields.map(field=>historyText(field,150)).filter(Boolean).join(' · ')).join('\n'),650);
}

function assistantHistoryText(result) {
  const review = result.model_review;
  const candidates = review?.mode === 'live_official' && Array.isArray(review.recommendations)
    ? review.recommendations.filter(row => !array(row?.legal_sources).length && !array(row?.legal_changes).length && !array(row?.agency_sources).length &&
      (!array(row?.review_reasons).length || row.review_reasons.includes('standard_expiry'))).slice(0, 3) : [];
  const facts = candidates.flatMap(row => {
    const name = historyText(row?.qualification, 120);
    const reason = historyText(row?.reason, 220);
    return name ? [[name, reason].filter(Boolean).join(' · ')] : [];
  });
  const sources = sourceHistory.flatMap(([key,field,label]) => {
    const rows = array(review?.groups).find(group => group.key === key)?.recommendations;
    return array(rows).flatMap(row => {
      const name = historyText(row?.qualification,35);
      return array(row?.[field]).flatMap(source => {
        const title = historyText(source?.title,55);
        const date = field === 'legal_changes' && /^\d{4}-\d{2}-\d{2}$/u.test(source?.effective_on ?? '')
          ? ' · ' + (source.timing === 'upcoming' ? '시행 예정 ' : '시행 ') + source.effective_on : '';
        return title && name ? [label + ' · ' + name + ' · ' + title + date] : [];
      });
    }).slice(0,2);
  }).join('\n');
  const maintenance = historyText(facts.join('\n'),Math.max(0,840 - sources.length));
  const factText = historyText([maintenance,sources,lookupHistoryText(result)].filter(Boolean).join('\n'),840);
  const summary = historyText(result.summary,maxHistoryText - (factText ? factText.length + 1 : 0));
  return [summary,factText].filter(Boolean).join('\n');
}

function recentHistory(history, message, result) {
  const next = [...history, {role:'user', text:historyText(message)}, {role:'assistant', text:assistantHistoryText(result)}]
    .filter(entry => entry.text).slice(-maxHistoryMessages);
  let total = next.reduce((count, entry) => count + entry.text.length, 0);
  while (total > maxHistoryTotal) total -= next.shift().text.length;
  return next;
}

const reviewCounts = ['agency_sources_read', 'law_sources_read', 'law_api_requests_ok', 'law_api_errors', 'agency_catalog_editions_read'];
const reviewCountMaps = ['law_api_failure_types', 'model_failures', 'evidence_rejections'];
const reviewNames = ['standards_with_active_source', 'missing_active_source', 'law_query_qualifications'];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const array = value => Array.isArray(value) ? value : [];
const nameKey = name => typeof name === 'string' ? name.normalize('NFKC').toLowerCase().replace(/[\s·ㆍ]/gu,'') : '';

export function canonicalAgencyUrl(value,{sort = true} = {}) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || !['go.kr','korea.kr','hrdkorea.or.kr','kosha.or.kr']
      .some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain)) ||
      url.hostname === 'law.go.kr' || url.hostname.endsWith('.law.go.kr')) return '';
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_[a-z0-9_]+|dclid|fbclid|gbraid|gclid|msclkid|wbraid|_ga|_gl)$/iu.test(key)) url.searchParams.delete(key);
    }
    if (sort) url.searchParams.sort();
    return url.href;
  } catch { return ''; }
}

function mergeRows(previous, next, keyOf) {
  const rows = new Map();
  for (const row of [...array(previous), ...array(next)]) {
    const key = keyOf(row);
    if (key && !rows.has(key)) rows.set(key, row);
  }
  return [...rows.values()];
}

function mergeSources(sources, incoming, kind) {
  for (const source of array(incoming)) {
    const urlKey = kind === 'agency' ? canonicalAgencyUrl(source?.url) : source?.url;
    if (!urlKey || !source.title) continue;
    const known = sources.get(urlKey);
    const merged = {...known,...source,url:known?.url ?? source.url};
    for (const attribute of ['published_on','effective_on','publisher','kind','change_type','timing','change_excerpt']) {
      if (!source[attribute] && known?.[attribute]) merged[attribute] = known[attribute];
    }
    if (kind === 'agency') {
      const excerpt = source.excerpt ? source : known;
      merged.excerpt = excerpt?.excerpt;
      merged.page = excerpt?.page;
    }
    sources.set(urlKey,merged);
  }
}

const criteriaStatusRank = {unconfirmed:0,checked_no_match:1,found:2};

function mergeCriteriaReview(previous,next) {
  const items = new Map();
  for (const item of [...array(previous?.items), ...array(next.items)]) {
    if (typeof item?.id !== 'string' || !item.id || !Object.hasOwn(criteriaStatusRank,item.status)) continue;
    const known = items.get(item.id);
    const sources = new Map();
    mergeSources(sources,known?.sources,'agency');
    mergeSources(sources,item.sources,'agency');
    const status = known && criteriaStatusRank[known.status] > criteriaStatusRank[item.status] ? known.status : item.status;
    items.set(item.id,{...known,...item,status,sources:[...sources.values()]});
  }
  const total = Math.max(count(previous?.total),count(next.total),items.size);
  const checked = [...items.values()].filter(item=>item.status!=='unconfirmed').length;
  const extraction_partial = previous?.extraction_partial === true || next.extraction_partial === true;
  return {total,checked,partial:extraction_partial||checked<total,
    ...(extraction_partial ? {extraction_partial} : {}),items:[...items.values()]};
}

function mergeSourceRows(previous, next, field) {
  const rows = new Map();
  const kind = field === 'legal_sources' ? 'law' : 'agency';
  const defaultTitle = kind === 'law' ? '법제처 원문' : '소관부처 원문';
  const fields = kind === 'law' ? [field,'legal_changes'] : [field];
  for (const row of [...array(previous), ...array(next)]) {
    const name = nameKey(row?.qualification);
    if (!name) continue;
    const current = rows.get(name) ?? {qualification:row.qualification, sources:new Map(fields.map(key=>[key,new Map()]))};
    for (const key of fields) {
      const incoming = key === field && !Array.isArray(row[key]) ? array(row.changes).filter(change=>change?.kind===kind)
        .map(change=>({...change,title:change.title || row.evidence_title || defaultTitle})) : array(row[key]);
      mergeSources(current.sources.get(key),incoming,kind);
    }
    if (kind === 'agency' && row.criteria_review && Array.isArray(row.criteria_review.items)) {
      current.criteria_review = mergeCriteriaReview(current.criteria_review,row.criteria_review);
    }
    if (current.criteria_review || [...current.sources.values()].some(list=>list.size)) rows.set(name,current);
  }
  return [...rows.values()].map(({qualification,sources,criteria_review})=>({qualification,
    ...(criteria_review ? {criteria_review} : {}),
    ...Object.fromEntries([...sources].filter(([,values])=>values.size).map(([key,values])=>[key,[...values.values()]]))}));
}

function hasAgencySources(row) {
  return array(row?.agency_sources).length>0 || array(row?.criteria_review?.items).some(item=>array(item.sources).length>0);
}

function mergeScope(previous, next, groups, progress) {
  const scope = {...previous};
  if (next?.legal_change_period) scope.legal_change_period = next.legal_change_period;
  for (const key of ['model_configured','law_api_configured','model_spend_limit']) {
    if (typeof next?.[key] === 'boolean') scope[key] = next[key];
  }
  for (const key of reviewCounts) scope[key] = count(previous?.[key]) + count(next?.[key]);
  for (const key of reviewCountMaps) {
    const old = previous?.[key] ?? {}, incoming = next?.[key] ?? {};
    scope[key] = Object.fromEntries([...new Set([...Object.keys(old), ...Object.keys(incoming)])]
      .map(code => [code, count(old[code]) + count(incoming[code])]));
  }
  for (const key of reviewNames) scope[key] = [...new Set([...array(previous?.[key]), ...array(next?.[key])])];
  const available = new Set(scope.standards_with_active_source.map(nameKey));
  scope.missing_active_source = scope.missing_active_source.filter(name => !available.has(nameKey(name)));
  scope.agency_search_completed = Boolean(previous?.agency_search_completed || next?.agency_search_completed);
  scope.group_status = Object.fromEntries(groups.map(group => [group.key, group.status]));
  scope.coverage = Object.fromEntries(groups.map(group => [group.key, group.coverage]));
  const agencyRows = groups.find(group=>group.key==='agency_change')?.recommendations;
  const reviews = array(agencyRows).flatMap(row=>row.criteria_review?[row.criteria_review]:[]);
  if (reviews.length || previous?.agency_criteria_coverage || next?.agency_criteria_coverage) {
    const reviewCoverage = {total:0,checked:0,partial:!progress.done};
    for (const review of reviews) {
      reviewCoverage.total += review.total;
      reviewCoverage.checked += review.checked;
      reviewCoverage.partial ||= review.partial;
    }
    scope.agency_criteria_coverage = reviewCoverage;
  }
  return scope;
}

function mergeReview(previous, batch, progress, incomplete) {
  const updates = new Map(array(batch.groups).map(group => [group.key,group]));
  const groupKeys = new Set([...array(previous.groups).map(group => group.key), ...updates.keys()]);
  const groups = [...groupKeys].map(key => {
    const group = array(previous.groups).find(item => item.key === key), update = updates.get(key);
    if (key === 'standard_expiry') return group ?? update;
    const field = Object.hasOwn(sourceFields,key) ? sourceFields[key] : null;
    const recommendations = field ? mergeSourceRows(group?.recommendations,update?.recommendations,field) :
      mergeRows(group?.recommendations,update?.recommendations,row=>nameKey(row?.qualification));
    const checked = Math.min(progress.total, count(group?.coverage?.checked) + count(update?.coverage?.checked));
    const partial = !progress.done || incomplete.has(key) || update?.coverage?.partial === true || checked < progress.total;
    const availability = update?.status ?? group?.status;
    const found = key === 'agency_change' ? recommendations.some(hasAgencySources) : recommendations.length>0;
    const status = found ? 'found' : availability === 'not_configured' ? availability :
      !partial && availability === 'checked_no_match' ? availability : 'insufficient';
    return {...group, ...update, status, recommendations, coverage:{checked,total:progress.total,partial}};
  });
  const sunsets = array(groups.find(group=>group.key==='standard_expiry')?.recommendations);
  const relatedKey = row => nameKey(row?.qualification) && (row.reason_type ?? '') + '|' + nameKey(row.qualification);
  const related = mergeRows(previous.related,batch.related,relatedKey)
    .filter(row => !Object.hasOwn(sourceFields,row.reason_type));
  const recommendations = sunsets.map((row,index)=>({...row,review_reasons:['standard_expiry'],rank:index+1}));
  return {...previous, recommendations, related, groups, progress, status:recommendations.length ? 'recommended' : 'insufficient',
    scope:mergeScope(previous.scope,batch.scope,groups,progress)};
}

function blockedCriteria(batch) {
  const agency = array(batch.groups).find(group=>group.key==='agency_change');
  const recommendations = array(agency?.recommendations).filter(row=>Array.isArray(row?.criteria_review?.items));
  return recommendations.length ? {groups:[{key:'agency_change',recommendations}]} : {};
}

function acceptedProgress(progress, current) {
  const criteriaOffset = current.next_criteria_offset ?? 0;
  if (progress?.as_of_date !== current.as_of_date || progress.offset !== current.next_offset ||
    (progress.qualification??null) !== (current.qualification??null) || (progress.criteria_offset??0) !== criteriaOffset) {
    throw Error('invalid review progress');
  }
  if (progress.changed || progress.blocked) {
    return {...current, offset:progress.offset, changed:progress.changed === true, blocked:progress.blocked};
  }
  const next = progress.next_offset ?? (progress.done ? current.total : null);
  const nextCriteria = progress.next_criteria_offset ?? 0;
  if (progress.catalog_key !== current.catalog_key || progress.total !== current.total || typeof progress.done !== 'boolean' ||
    !Number.isSafeInteger(next) || next < current.next_offset || next > current.total || progress.done !== (next === current.total) ||
    !Number.isSafeInteger(nextCriteria) || nextCriteria<0 ||
    (next===current.next_offset ? nextCriteria<=criteriaOffset : nextCriteria!==0) ||
    (progress.criteria_total!==undefined && (!Number.isSafeInteger(progress.criteria_total)||progress.criteria_total<nextCriteria))) {
    throw Error('invalid review progress');
  }
  return {...progress,next_offset:next};
}

function runningProgress({blocked, changed, interrupted, paused, retrying, ...progress}) {
  return progress;
}

export function createLawChatClient({fetchImpl = globalThis.fetch} = {}) {
  let context = null, history = [], generation = 0, pending = null, reviewJob = null;

  const checkActive = (started,signal) => {
    if (started !== generation || signal?.aborted) throw new DOMException('대화가 종료되었습니다.','AbortError');
  };
  const options = signal => ({cache:'no-store',credentials:'same-origin',signal});
  const post = (path,body,signal) => fetchImpl(path,{...options(signal),method:'POST',
    headers:{Accept:'application/json','Content-Type':'application/json'},body:JSON.stringify(body)});
  const saveReply = (job,result) => {
    context = structuredClone(result.context);
    history = recentHistory(job.history, job.question, result);
    return result;
  };

  async function run(work) {
    if (pending !== null) throw Error('앞 질문의 답변을 기다려 주세요.');
    const token = {}, started = generation;
    pending = token;
    try { return await work(started); }
    catch (error) {
      if (error?.name === 'AbortError') throw error;
      const messages = new Set(['입장 상태를 확인한 뒤 다시 시도해 주세요.',
        '대화 응답을 받지 못했습니다. 다시 시도해 주세요.', '대화 응답을 확인하지 못했습니다. 다시 시도해 주세요.']);
      throw new Error(messages.has(error?.message) ? error.message : '대화 응답을 받지 못했습니다. 다시 시도해 주세요.');
    } finally { if (pending === token) pending = null; }
  }

  function publish(job,result,onProgress) {
    job.display = saveReply(job,result);
    onProgress?.(result);
    return result;
  }

  async function advance(job,{signal,onProgress,shouldPause},started) {
    while (!job.result.model_review.progress.done) {
      checkActive(started,signal);
      const current = runningProgress(job.result.model_review.progress);
      if (shouldPause?.()) {
        const existing = job.result;
        return publish(job,{...existing,model_review:{...existing.model_review,progress:{...current,paused:true}}},onProgress);
      }
      const {as_of_date,catalog_key,next_offset:offset,qualification,next_criteria_offset:criteria_offset} = current;
      let batch, progress;
      try {
        const response = await post('/api/law-ai/review-batch',
          {as_of_date,catalog_key,offset,...(qualification ? {qualification} : {}),
            ...(criteria_offset!==undefined ? {criteria_offset} : {}),...(job.batchLimit ? {limit:job.batchLimit} : {})},signal);
        if (!response.ok) throw Error('review batch unavailable');
        batch = (await response.json()).model_review;
        checkActive(started,signal);
        progress = acceptedProgress(batch?.progress,current);
        if (!progress.changed && !progress.blocked && !Array.isArray(batch.groups)) throw Error('invalid review groups');
      } catch {
        checkActive(started,signal);
        const existing = job.display;
        return publish(job,{...existing,model_review:{...existing.model_review,
          progress:{...current,interrupted:true}}},onProgress);
      }
      const paused = progress.changed || progress.blocked;
      const accepted = progress.changed ? {} : progress.blocked ?
        (batch.progress.catalog_key===catalog_key ? blockedCriteria(batch) : {}) : batch;
      const model_review = mergeReview(job.result.model_review, accepted, progress, job.incomplete);
      const maintenanceCount = model_review.recommendations.length;
      const laws = array(model_review.groups.find(group=>group.key==='law_change')?.recommendations);
      const lawCount = laws.filter(row=>array(row.legal_sources).length).length;
      const changeCount = laws.filter(row=>array(row.legal_changes).length).length;
      const agencyCount = array(model_review.groups.find(group=>group.key==='agency_change')?.recommendations)
        .filter(hasAgencySources).length;
      const outcomes = [maintenanceCount && '정비 검토 후보 ' + maintenanceCount + '개를 확인했어요.',
        lawCount && '관련 법령·행정규칙을 ' + lawCount + '개 종목에서 찾았어요.',
        changeCount && '관련 법령의 변경사항을 ' + changeCount + '개 종목에서 찾았어요.',
        agencyCount && '소관부처 관련 자료를 ' + agencyCount + '개 종목에서 찾았어요.'].filter(Boolean);
      const summary = as_of_date + ' 기준 ' + (outcomes.join(' ') || '확인 범위를 아래에 표시했어요.');
      const result = {...job.result, summary, model_review};
      const reducedLimit = batch.progress.next_limit;
      if (!progress.changed) job.result = result;
      if (progress.blocked === 'batch_timeout' && !progress.changed && !criteria_offset &&
        Number.isSafeInteger(reducedLimit) && reducedLimit >= 1 && reducedLimit < (job.batchLimit ?? defaultReviewBatchSize)) {
        job.batchLimit = reducedLimit;
        if (!shouldPause?.()) {
          model_review.progress = {...runningProgress(progress),retrying:true};
          publish(job,result,onProgress);
          continue;
        }
      }
      if (!paused) {
        for (const group of array(batch.groups)) if (group.coverage?.partial) job.incomplete.add(group.key);
      }
      publish(job,result,onProgress);
      if (paused) return result;
    }
    reviewJob = null;
    return job.result;
  }

  async function start(job,{signal,onProgress,shouldPause},started) {
    checkActive(started,signal);
    const {question,context,history} = job;
    let progressive = typeof onProgress === 'function' || Boolean(job.result?.model_review?.progress);
    let response = await post('/api/law-ai/chat',{message:question,context,
      ...(history.length ? {history} : {}),...(progressive ? {progressive:true} : {})},signal);
    checkActive(started,signal);
    // 읽기 전용 조회로 전환할 때는 현재 질문과 정형 문맥만 보낸다.
    if (response.status === 403 || response.status === 405) {
      progressive = false;
      const parameters = new URLSearchParams({message:question});
      if (context) parameters.set('context',JSON.stringify(context));
      response = await fetchImpl('/api/law-ai/chat?' + parameters,{...options(signal),method:'GET',headers:{Accept:'application/json'}});
    }
    if (!response.ok) throw Error([401,403].includes(response.status) ? '입장 상태를 확인한 뒤 다시 시도해 주세요.' :
      '대화 응답을 받지 못했습니다. 다시 시도해 주세요.');
    const result = await response.json();
    checkActive(started,signal);
    if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.summary !== 'string' ||
      !result.context || typeof result.context !== 'object' || Array.isArray(result.context) ||
      !Object.hasOwn(result,'analysis')) throw Error('대화 응답을 확인하지 못했습니다. 다시 시도해 주세요.');
    const progress = progressive ? result.model_review?.progress : null;
    if (!progress) {
      reviewJob = null;
      return saveReply(job,result);
    }
    if (!progress.done && !progress.changed && !progress.blocked &&
      (!/^\d{4}-\d{2}-\d{2}$/u.test(progress.as_of_date ?? '') || !progress.catalog_key || progress.offset !== 0 ||
        progress.next_offset !== 0 || (progress.criteria_offset??0)!==0 || (progress.next_criteria_offset??0)!==0 ||
        (progress.qualification!=null && (typeof progress.qualification!=='string'||!progress.qualification.trim())) ||
        !Number.isSafeInteger(progress.total) || progress.total <= 0)) {
      throw Error('대화 응답을 확인하지 못했습니다. 다시 시도해 주세요.');
    }
    job.result = result;
    job.batchLimit = null;
    job.incomplete = new Set();
    reviewJob = progress.done ? null : job;
    publish(job,result,onProgress);
    return progress.done || progress.changed || progress.blocked ? result : advance(job,{signal,onProgress,shouldPause},started);
  }

  return {
    getContext() { return context ? structuredClone(context) : null; },
    clear() { context = null; history = []; pending = null; reviewJob = null; generation++; },
    async send(message, opts = {}) {
      if (typeof message !== 'string' || !message.trim() || message.length > 2000) throw Error('질문을 1~2,000자로 입력해 주세요.');
      return run(started => {
        reviewJob = null;
        return start({question:message.trim(),context,history},opts,started);
      });
    },
    async resume(opts = {}) {
      return run(started => {
        const job = reviewJob;
        if (!job) throw Error('대화 응답을 확인하지 못했습니다. 다시 시도해 주세요.');
        checkActive(started,opts.signal);
        const progress = job.display.model_review.progress;
        if (progress.changed || !progress.catalog_key) return start(job,opts,started);
        const existing = job.display;
        publish(job,{...existing,model_review:{...existing.model_review,progress:runningProgress(progress)}},opts.onProgress);
        return advance(job,opts,started);
      });
    },
  };
}
