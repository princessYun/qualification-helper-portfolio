/**
 * 로컬 Python의 기준일·검색·정비 검토 규칙을 Cloudflare Worker에서 실행한다.
 * 파일·환경변수·SQL·외부 API에 접근하지 않는 순수 분석 모듈이다.
 * 공개일 미상과 미래 자료는 제외하며, 자료 부족을 낮은 위험으로 바꾸지 않는다.
 * 검색 유사도와 확인된 영향은 구분하고 LLM의 자유 생성 문장은 사용하지 않는다.
 */

import {matchOperationalIssues} from "./law-ai-operations.mjs";
import {buildReviewScope} from "./law-ai-review-scope.mjs";

const TEMPORAL_VERSION = "temporal-1.0";
const SEARCH_VERSION = "keyword-1.0";
const PRIORITY_VERSION = "priority-1.0";
const KINDS = new Set(["standard", "law", "sunset", "mapping", "operation"]);
const EVENT_MEANINGS = Object.freeze({
  law_expiry: "법령 효력 종료 기한의 근거와 연장 여부 확인",
  law_review: "법령 재검토기한 확인; 기한만으로 실효를 단정하지 않음",
  standard_expiry: "출제기준 적용기간 만료와 후속 기준 확인",
  qualification_change: "자격 종목 변경 근거 확인; 자동 폐지로 해석하지 않음",
});
const CATEGORY_LABELS = Object.freeze({
  urgent_review: "우선 정비 검토", proactive_review: "선제 검토",
  operational_review: "실무 변경으로 정비 검토", association_review: "연관성 검토", insufficient: "자료 부족",
});
const RANK_LIMITATIONS = [
  "확보된 근거 범위의 조건부 검토 순서이며 전체 종목의 위험도 순위가 아닙니다.",
  "자료 부족 종목은 평가에서 제외하며 낮은 위험으로 해석하지 않습니다.",
  "기한 경과만으로 법령 실효·자격 폐지를 단정하지 않습니다.",
];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const clone = value => structuredClone(value);
const truthy = value => Boolean(value) && (!Array.isArray(value) || value.length > 0) && (!object(value) || Object.keys(value).length > 0);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const sorted = values => [...values].sort(compare);
const unique = values => [...new Set(values)];
const meta = item => object(item?.metadata) ? item.metadata : {};
const ids = (metadata, name) => typeof metadata[name] === "string" ? [metadata[name]] : Array.isArray(metadata[name]) ? metadata[name].filter(value => typeof value === "string") : [];
const intersection = (values, other) => new Set([...values].filter(value => other.has(value)));
const confirmed = item => meta(item).confirmation === "confirmed" && !truthy(item.review_required);

/** 오늘 날짜나 수집일로 보완하지 않고 명시된 날짜만 검증한다. */
export function parseLawDate(value, field = "date") {
  if (typeof value !== "string") throw new TypeError(`${field}: YYYY-MM-DD 날짜가 필요합니다.`);
  const cleaned = value.trim();
  const match = /^(\d{4})[-.](\d{2})[-.](\d{2})$/.exec(cleaned) || /^(\d{4})(\d{2})(\d{2})$/.exec(cleaned);
  if (!match) throw new TypeError(`${field}: YYYY-MM-DD 날짜가 필요합니다.`);
  const [year, month, day] = match.slice(1).map(Number);
  const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) throw new TypeError(`${field}: 존재하지 않는 날짜입니다.`);
  return `${match[1]}-${match[2]}-${match[3]}`;
}

const optionalDate = (value, field) => value === null || value === undefined || value === "" ? null : parseLawDate(value, field);
const dayNumber = iso => { const value = new Date(`${iso}T00:00:00.000Z`); return value.getTime() / 86400000; };

/** 종료일은 기본적으로 당일 포함. 일몰 날짜가 지났다는 이유로 실효를 단정하지 않는다. */
export function temporalStatus(item, asOfDate) {
  const asOf = parseLawDate(asOfDate, "as_of_date");
  const state = {eligible: false, status: "unknown", reasons: [], as_of_date: asOf,
    policy_version: TEMPORAL_VERSION, published_date: null, effective_start: null,
    effective_end: null, end_inclusive: true};
  if (!object(item)) return {...state, status: "invalid", reasons: ["invalid_evidence"]};
  if (!KINDS.has(item.kind) || truthy(item.metadata) && !object(item.metadata)) return {...state, status: "invalid", reasons: ["invalid_kind_or_metadata"]};
  const metadata = meta(item);
  let published, start, end, eventDate;
  try {
    published = optionalDate(item.published_date, "published_date");
    start = optionalDate(item.effective_start, "effective_start");
    end = optionalDate(item.effective_end, "effective_end");
    eventDate = optionalDate(metadata.event_date, "event_date");
  } catch {
    return {...state, status: "invalid", reasons: ["invalid_date"]};
  }
  Object.assign(state, {published_date: published, effective_start: start, effective_end: end, end_inclusive: !truthy(metadata.effective_end_exclusive)});
  if (!published) return {...state, reasons: ["missing_publication_date"]};
  if (published > asOf) return {...state, status: "future", reasons: ["published_after_as_of"]};
  if (end && start && end < start) return {...state, status: "invalid", reasons: ["inverted_effective_period"]};
  if (truthy(metadata.temporal_uncertainty) || truthy(metadata.partial_effective_unknown)) return {...state, reasons: ["unresolved_temporal_scope"]};
  if (["standard", "law", "operation"].includes(item.kind) && !start) return {...state, reasons: ["missing_effective_start"]};
  if (item.kind === "sunset") {
    Object.assign(state, {event_type: metadata.event_type ?? null, event_date: eventDate});
    if (!Object.hasOwn(EVENT_MEANINGS, metadata.event_type) || !eventDate) return {...state, reasons: ["missing_or_unknown_event_scope"]};
  }
  if (end && (asOf > end || truthy(metadata.effective_end_exclusive) && asOf === end)) return {...state, status: "expired", reasons: ["outside_effective_period"]};
  const upcoming = Boolean(start && start > asOf || item.kind === "sunset" && eventDate && eventDate > asOf);
  return {...state, eligible: true, status: upcoming ? "upcoming" : "current", reasons: []};
}

function references(item) {
  if (!["mapping", "sunset"].includes(item.kind)) return [];
  const keys = item.kind === "mapping" ? ["standard_evidence_ids", "law_evidence_ids"] : ["target_evidence_ids", "resolves_event_ids"];
  return unique(keys.flatMap(key => ids(meta(item), key)).filter(Boolean));
}

function validReferences(value) {
  const values = typeof value === "string" ? [value] : Array.isArray(value) ? value : null;
  return values?.length && values.every(item => typeof item === "string" && item) ? values : null;
}

/** 검색 통계와 순위 계산 전에 공개일·버전·참조 끝점을 함께 필터링한다. */
export function filterEvidence(evidence, asOfDate, {includeUpcoming = true, includeExpired = false} = {}) {
  const asOf = parseLawDate(asOfDate, "as_of_date");
  if (!Array.isArray(evidence)) throw new TypeError("근거 목록이 필요합니다.");
  const byId = new Map(), states = new Map(), duplicates = new Set();
  for (const original of evidence) {
    if (!object(original) || typeof original.id !== "string" || !original.id) continue;
    // 제외될 대용량 원문을 복제하지 않는다. 판정 중 입력은 읽기만 하고
    // 실제 반환되는 적격 자료만 마지막에 복제해 원본 변경을 막는다.
    const item = original;
    if (byId.has(item.id)) duplicates.add(item.id);
    byId.set(item.id, item);
    states.set(item.id, temporalStatus(item, asOf));
  }
  const reject = (id, status, reason) => Object.assign(states.get(id), {eligible: false, status, reasons: [reason]});
  for (const id of duplicates) reject(id, "invalid", "duplicate_evidence_id");
  // 판본 전체를 먼저 선택한다. 행 단위 이름이 바뀌거나 삭제되어도 구판의 항목이 섞이지 않는다.
  const editions = new Map();
  for (const [id, item] of byId) {
    const state = states.get(id), data = meta(item);
    if (item.kind !== "standard" || state.status !== "current" || !state.eligible ||
        !item.qualification || typeof data.version_id !== "string" || !data.version_id) continue;
    const bucket = JSON.stringify([item.qualification, data.exam_type || ""]);
    if (!editions.has(bucket)) editions.set(bucket, []);
    editions.get(bucket).push(id);
  }
  for (const group of editions.values()) {
    const key = id => JSON.stringify([states.get(id).effective_start, states.get(id).published_date]);
    const latest = sorted(group.map(key)).at(-1);
    const newest = group.filter(id => key(id) === latest);
    const conflict = new Set(newest.map(id => meta(byId.get(id)).version_id)).size > 1;
    for (const id of group) {
      if (key(id) < latest) reject(id, "superseded", "newer_known_standard_edition");
      else if (conflict) reject(id, "unknown", "conflicting_standard_editions");
    }
  }
  const groups = new Map();
  for (const [id, item] of byId) {
    const state = states.get(id), group = meta(item).version_group;
    if (truthy(group) && state.eligible && state.status === "current") {
      const key = JSON.stringify([item.kind, String(group)]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(id);
    }
  }
  for (const group of groups.values()) {
    const key = id => `${states.get(id).effective_start || ""}\u0000${states.get(id).published_date || ""}`;
    const latest = sorted(group.map(key)).at(-1);
    const newest = group.filter(id => key(id) === latest);
    const conflict = new Set(newest.map(id => byId.get(id).text || byId.get(id).display_text || "")).size > 1;
    for (const id of group) {
      if (key(id) < latest) reject(id, "superseded", "newer_known_effective_version");
      else if (conflict) reject(id, "unknown", "conflicting_current_versions");
    }
  }
  // 상호 인용만 하는 매핑을 독립적인 사실 근거로 취급하지 않는다.
  function cyclic(id, trail = new Set()) {
    if (trail.has(id)) return true;
    if (!byId.has(id) || !states.get(id).eligible) return false;
    const next = new Set(trail); next.add(id);
    return references(byId.get(id)).some(ref => cyclic(ref, next));
  }
  for (const [id, item] of byId) if (states.get(id).eligible && ["mapping", "sunset"].includes(item.kind) && cyclic(id)) reject(id, "unknown", "cyclic_evidence_reference");
  for (let pass = 0; pass <= byId.size; pass++) {
    let changed = false;
    for (const [id, item] of byId) {
      const state = states.get(id), metadata = meta(item), refs = references(item);
      if (!state.eligible) continue;
      if (item.kind === "mapping") {
        if (!truthy(metadata.standard_evidence_ids) || !truthy(metadata.law_evidence_ids)) {
          reject(id, "unknown", "missing_mapping_endpoints"); changed = true; continue;
        }
        const standard = validReferences(metadata.standard_evidence_ids), laws = validReferences(metadata.law_evidence_ids);
        if (!standard || !laws) { reject(id, "invalid", "invalid_mapping_endpoints"); changed = true; continue; }
        if (standard.some(ref => byId.has(ref) && byId.get(ref).kind !== "standard") || laws.some(ref => byId.has(ref) && byId.get(ref).kind !== "law")) {
          reject(id, "invalid", "invalid_mapping_endpoint_kind"); changed = true; continue;
        }
      }
      if (refs.some(ref => ref === id || !states.has(ref) || !states.get(ref).eligible)) {
        reject(id, "unknown", "ineligible_or_missing_reference"); changed = true;
      } else if (refs.length && item.kind === "mapping" && refs.some(ref => states.get(ref).status === "upcoming") && state.status !== "upcoming") {
        state.status = "upcoming"; changed = true;
      }
    }
    if (!changed) break;
  }
  const items = [], excluded = [];
  for (const id of sorted(byId.keys())) {
    const state = states.get(id), item = byId.get(id);
    const allowed = state.eligible && (includeUpcoming || state.status !== "upcoming") || includeExpired && state.status === "expired";
    if (allowed) items.push({...clone(item), temporal_status: clone(state)});
    else excluded.push({id, status: state.status, reasons: state.reasons.length ? [...state.reasons] : state.status === "upcoming" ? ["upcoming_disabled"] : []});
  }
  return {items, excluded, as_of_date: asOf, policy_version: TEMPORAL_VERSION};
}

// Python casefold 중 ASCII 검색 토큰으로 바뀌는 대표 문자를 동일하게 다룬다.
const fold = value => String(value).toLowerCase().replace(/[ßſﬀﬁﬂﬃﬄﬅﬆ]/g, char => ({"ß":"ss","ſ":"s","ﬀ":"ff","ﬁ":"fi","ﬂ":"fl","ﬃ":"ffi","ﬄ":"ffl","ﬅ":"st","ﬆ":"st"})[char]);
const tokens = value => fold(value).match(/[a-z0-9가-힣]+/g) || [];
const textOf = item => ["title", "search_text", "display_text", "text"].map(key => String(item[key] || "")).join(" ");
const counts = values => { const result = {}; for (const value of values) result[value] = (result[value] || 0) + 1; return result; };

// Python json.dumps(sort_keys=True, ensure_ascii=False)의 공백도 맞춰 스냅샷을 재현한다.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(", ")}]`;
  if (object(value)) return `{${Object.keys(value).sort(compare).map(key => `${JSON.stringify(key)}: ${canonical(value[key])}`).join(", ")}}`;
  return JSON.stringify(value === undefined ? null : value);
}
async function fingerprint(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)));
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
}

/** 시간 필터가 먼저 실행되므로 미래 문서가 IDF·검색 순서에도 관여하지 않는다. */
export async function searchEvidence(evidence, input) {
  return searchPrepared(evidence, input);
}

async function searchPrepared(evidence, input, prepared = null) {
  const {query, as_of_date, qualification = null, kind = null, limit = 10, include_upcoming = true} = input || {};
  const asOf = parseLawDate(as_of_date, "as_of_date");
  if (typeof query !== "string" || !query.trim() || [...query].length > 2000) throw new TypeError("query: 1~2000자의 검색어가 필요합니다.");
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new TypeError("limit: 1~50의 정수가 필요합니다.");
  if (qualification !== null && (typeof qualification !== "string" || !qualification.trim())) throw new TypeError("qualification: 정확한 종목명이 필요합니다.");
  if (kind !== null && !KINDS.has(kind)) throw new TypeError("kind: standard/law/sunset/mapping/operation 중 하나여야 합니다.");
  if (typeof include_upcoming !== "boolean") throw new TypeError("include_upcoming: 참/거짓 값이 필요합니다.");
  const filtered = prepared || filterEvidence(evidence, asOf, {includeUpcoming: include_upcoming});
  let corpus = filtered.items;
  const relationContext = new Map();
  if (qualification !== null) {
    const scoped = new Set(corpus.filter(item => item.qualification === qualification.trim()).map(item => item.id));
    for (const item of corpus) {
      if (item.kind !== "mapping" || item.qualification !== qualification.trim()) continue;
      const metadata = meta(item);
      for (const key of ["standard_evidence_ids", "law_evidence_ids"]) for (const ref of ids(metadata, key)) {
        scoped.add(ref);
        if (!relationContext.has(ref)) relationContext.set(ref, []);
        relationContext.get(ref).push({mapping_id: item.id, qualification: qualification.trim(),
          confirmation: metadata.confirmation ?? "unknown", relation: metadata.relation ?? "unknown", review_required: truthy(item.review_required)});
      }
    }
    corpus = corpus.filter(item => scoped.has(item.id));
  }
  if (kind !== null) corpus = corpus.filter(item => item.kind === kind);
  const terms = unique(tokens(query));
  if (!terms.length) throw new TypeError("query: 한글·영문·숫자 검색어가 필요합니다.");
  const normalized = new Map(corpus.map(item => [item.id, fold(textOf(item))]));
  const frequencies = new Map(terms.map(term => [term, corpus.filter(item => normalized.get(item.id).includes(term)).length]));
  const phrase = fold(query).replace(/\s+/gu, "");
  const hits = [];
  for (const item of corpus) {
    const document = normalized.get(item.id), title = fold(item.title || "");
    const matched = terms.filter(term => document.includes(term));
    if (!matched.length) continue;
    let score = 0;
    for (const term of matched) {
      const inverseFrequency = Math.log((corpus.length + 1) / (frequencies.get(term) + 1)) + 1;
      score += inverseFrequency * (1 + Math.log1p(Math.min(document.split(term).length - 1, 5)));
      if (title.includes(term)) score += 2 * inverseFrequency;
    }
    if ([...phrase].length >= 2 && document.replace(/\s+/gu, "").includes(phrase)) score += 3;
    hits.push({id: item.id, score: Math.round(score * 1e8) / 1e8, matched_terms: matched,
      evidence: clone(item), temporal_status: clone(item.temporal_status),
      qualification_context: [...(relationContext.get(item.id) || [])].sort((a, b) => compare(a.mapping_id, b.mapping_id))});
  }
  hits.sort((a, b) => b.score - a.score || compare(a.id, b.id));
  const context = Object.fromEntries(sorted(relationContext.keys()).map(id => [id, [...relationContext.get(id)].sort((a, b) => compare(a.mapping_id, b.mapping_id))]));
  return {as_of_date: asOf, query: query.trim(), qualification, kind, status: hits.length ? "ok" : "insufficient",
    hits: hits.slice(0, limit), total_hits: hits.length, eligible_count: corpus.length,
    excluded_counts: counts(filtered.excluded.map(item => item.status)), policy_version: TEMPORAL_VERSION,
    search_version: SEARCH_VERSION, eligible_snapshot: await fingerprint({items: [...corpus].sort((a, b) => compare(a.id, b.id)), qualification_context: context, as_of_date: asOf, search_version: SEARCH_VERSION}),
    limitations: ["키워드 유사도는 영향 확정 근거가 아닙니다."]};
}

function activeResolution(item, asOf) {
  const value = meta(item).resolution_effective_date || item.effective_start;
  if (!value) return false;
  try { return parseLawDate(value, "resolution_effective_date") <= asOf; } catch { return false; }
}

/** 확인된 직접 연결·변경·기한만 우선/선제 분류하고 나머지는 후보 또는 부족으로 남긴다. */
export function rankPriorities(evidence, input = {}) {
  return rankPrepared(evidence, input);
}

// '추천 없음'에는 서버에서 제공한 명시적 검토 기록이 필요하다. 단순히 검색 결과가 비어 있으면 자료 부족이다.
function reviewedNoMatch(rows, name, asOf, horizon, standards, filtered) {
  const versions = sorted(unique(standards.map(item => meta(item).version_id)));
  if (!versions.length || versions.some(id => typeof id !== "string" || !id) ||
      standards.some(item => truthy(item.review_required) || !item.source?.official_url)) return null;
  if (filtered.excluded.some(entry => entry.reasons.includes("conflicting_standard_editions") &&
      rows.recordsById.get(entry.id)?.qualification === name)) return null;
  const matches = rows.coverage.filter(row => row?.qualification === name && row.as_of_date === asOf &&
    row.horizon_days === horizon);
  if (matches.length !== 1) return null;
  const [row] = matches;
  if (row.outcome !== "no_candidates" || row.standard_reviewed !== true || row.law_reviewed !== true ||
      row.sunset_reviewed !== true || row.mapping_reviewed !== true || row.operations_reviewed !== true || typeof row.review_reference !== "string" ||
      !row.review_reference.trim() || !Array.isArray(row.standard_version_ids) ||
      JSON.stringify(sorted(row.standard_version_ids)) !== JSON.stringify(versions)) return null;
  return row.review_reference;
}

function rankPrepared(evidence, {as_of_date, qualification = null, qualifications = null, horizon_days = 90} = {}, prepared = null, reviewedCoverage = []) {
  const asOf = parseLawDate(as_of_date, "as_of_date");
  if (qualification !== null && (typeof qualification !== "string" || !qualification.trim())) throw new TypeError("qualification: 정확한 종목명이 필요합니다.");
  if (!Number.isInteger(horizon_days) || horizon_days < 0 || horizon_days > 3660) throw new TypeError("horizon_days: 0~3660의 정수가 필요합니다.");
  const records = evidence.filter(object), filtered = prepared || filterEvidence(records, asOf), allowed = filtered.items;
  const byId = new Map(allowed.map(item => [item.id, item]));
  const names = new Set();
  if (qualification !== null) names.add(qualification.trim());
  else if (qualifications !== null) {
    if (!Array.isArray(qualifications)) throw new TypeError("qualifications: 종목 목록이 필요합니다.");
    for (const name of qualifications) if (typeof name === "string" && name.trim()) names.add(name.trim());
  } else for (const item of records) {
    if (typeof item.qualification !== "string" || !item.qualification.trim()) continue;
    let published = null;
    try { published = item.published_date ? parseLawDate(item.published_date) : null; } catch {}
    if (!published || published <= asOf) names.add(item.qualification.trim());
  }
  const ranked = [], insufficient = [], noCandidates = [];
  const coverage = Array.isArray(reviewedCoverage) ? reviewedCoverage : [];
  const recordsById = new Map(records.map(item => [item.id, item]));
  for (const name of sorted(names)) {
    const standards = allowed.filter(item => item.kind === "standard" && item.qualification === name);
    const standardIds = new Set(standards.map(item => item.id));
    const currentStandards = new Set(standards.filter(item => item.temporal_status.status === "current").map(item => item.id));
    const operationalChanges = matchOperationalIssues(allowed, standards.filter(item => currentStandards.has(item.id)), name);
    const laws = allowed.filter(item => item.kind === "law" && item.qualification === name);
    const mappings = allowed.filter(item => item.kind === "mapping" && item.qualification === name);
    const used = new Set(), changes = new Set(), upcomingChanges = new Set(), associations = new Set();
    const reasons = [], limitations = [], deadlines = [];
    for (const mapping of mappings) {
      const metadata = meta(mapping), mappedStandards = intersection(new Set(ids(metadata, "standard_evidence_ids")), standardIds);
      const mappedLaws = new Set(ids(metadata, "law_evidence_ids").filter(id => byId.get(id)?.kind === "law"));
      if (!mappedStandards.size || !mappedLaws.size) continue;
      for (const id of [...mappedStandards, ...mappedLaws, mapping.id]) used.add(id);
      const direct = confirmed(mapping) && metadata.relation === "direct";
      for (const id of sorted(mappedLaws)) {
        const law = byId.get(id), isChange = meta(law).change_confirmed === true;
        const clean = !truthy(law.review_required) && ![...mappedStandards].some(id => truthy(byId.get(id).review_required));
        const current = law.temporal_status.status === "current" && intersection(mappedStandards, currentStandards).size > 0;
        if (direct && clean && isChange && current) changes.add(id);
        else if (direct && clean && isChange && (law.temporal_status.status === "upcoming" || !currentStandards.size)) upcomingChanges.add(id);
        else associations.add(mapping.id);
      }
    }
    for (const law of laws) if (standards.length && !changes.has(law.id) && !upcomingChanges.has(law.id)) {
      associations.add(law.id); used.add(law.id); for (const id of standardIds) used.add(id);
    }
    const events = allowed.filter(item => item.kind === "sunset" && item.qualification === name);
    for (const event of events) {
      const metadata = meta(event), targets = new Set(ids(metadata, "target_evidence_ids"));
      const relevantIds = new Set([...standardIds, ...laws.map(item => item.id), ...changes, ...upcomingChanges]);
      const related = intersection(targets, relevantIds);
      if (!related.size && standardIds.size && !targets.size) { associations.add(event.id); used.add(event.id); continue; }
      if (!related.size) continue;
      const resolutions = events.filter(item => confirmed(item) && activeResolution(item, asOf) && ids(meta(item), "resolves_event_ids").includes(event.id));
      if (resolutions.length) { for (const item of resolutions) used.add(item.id); used.add(event.id); continue; }
      const eventDate = parseLawDate(metadata.event_date), remaining = dayNumber(eventDate) - dayNumber(asOf);
      for (const id of [...related, event.id]) used.add(id);
      const isConfirmed = confirmed(event) && ![...related].some(id => truthy(byId.get(id).review_required));
      deadlines.push({id: event.id, event_type: metadata.event_type, event_date: eventDate, days_remaining: remaining,
        confirmed: isConfirmed, meaning: EVENT_MEANINGS[metadata.event_type], within_horizon: remaining >= 0 && remaining <= horizon_days, overdue: remaining < 0});
      if (!isConfirmed) associations.add(event.id);
    }
    if (!standards.length) {
      const missing = ["기준일에 공개·적용기간을 확인할 수 있는 출제기준이 없습니다."];
      if (records.some(item => item.qualification === name && item.kind === "standard" && !truthy(item.published_date))) missing.push("출제기준 공개일이 미상이라 당시 자료로 사용할 수 없습니다.");
      insufficient.push({qualification: name, category: "insufficient", category_label: CATEGORY_LABELS.insufficient, reasons: missing, evidence_ids: [], recommended_action: "해당 기준일의 공식 출제기준·공개일·버전을 확보합니다."});
      continue;
    }
    if (!currentStandards.size) limitations.push("현행 출제기준은 부족하며 공개된 차기 기준에 대한 조건부 검토입니다.");
    const near = deadlines.filter(event => event.confirmed && (event.within_horizon || event.overdue));
    const later = deadlines.filter(event => event.confirmed && !event.within_horizon && !event.overdue);
    for (const entry of operationalChanges) {
      reasons.push(`실무 변경: ${entry.subject} · ${entry.item}. ${entry.summary}`);
      for (const id of [...entry.standard_evidence_ids, ...entry.operation_evidence_ids]) used.add(id);
    }
    let category;
    if (changes.size || near.length && currentStandards.size) {
      category = "urgent_review";
      if (changes.size) reasons.push(`현행 기준 항목과 직접 연결된 확인된 시행 중 변경 ${changes.size}건이 있습니다.`);
      for (const event of near) reasons.push(`${event.event_date}: ${event.meaning} (${event.overdue ? "기한 경과" : event.days_remaining + "일 남음"}).`);
    } else if (operationalChanges.length) {
      category = "operational_review";
    } else if (upcomingChanges.size || later.length || near.length && !currentStandards.size) {
      category = "proactive_review";
      if (upcomingChanges.size) reasons.push(`기준일까지 공개된 시행 예정 변경과의 확인된 연결 ${upcomingChanges.size}건이 있습니다.`);
      for (const event of [...later, ...(!currentStandards.size ? near : [])]) reasons.push(`${event.event_date}: ${event.meaning}.`);
    } else if (associations.size) {
      category = "association_review";
      reasons.push("연결 후보 또는 검토 중인 근거가 있으나 직접 영향·변경·기한의 확정 근거가 부족합니다.");
    } else {
      const activeRows = standards.filter(item => currentStandards.has(item.id));
      const review = reviewedNoMatch({coverage, recordsById}, name, asOf, horizon_days, activeRows, filtered);
      if (review) {
        noCandidates.push({qualification: name, category: "no_candidates", category_label: "검토 범위 내 추천 종목 없음",
          reasons: ["기준일의 출제기준·법령 변경·기한·항목 연결을 확인한 범위에서 정비 후보가 발견되지 않았습니다."],
          review_reference: review, evidence_ids: sorted(currentStandards)});
        continue;
      }
      insufficient.push({qualification: name, category: "insufficient", category_label: CATEGORY_LABELS.insufficient,
        reasons: ["종목별 법령 변경·기한과 출제기준 항목의 검증된 연결 근거가 없습니다."], evidence_ids: sorted(standardIds), recommended_action: "법령·일몰 자료와 항목별 영향 연결을 확보·검토합니다."});
      continue;
    }
    if (!used.size) for (const id of standardIds) used.add(id);
    ranked.push({qualification: name, category, category_label: CATEGORY_LABELS[category], reasons, evidence_ids: sorted(used),
      current_evidence_ids: sorted([...used].filter(id => byId.get(id).temporal_status.status === "current")),
      upcoming_evidence_ids: sorted([...used].filter(id => byId.get(id).temporal_status.status === "upcoming")),
      confirmed_change_count: changes.size, upcoming_change_count: upcomingChanges.size,
      ...(operationalChanges.length ? {operational_changes: operationalChanges} : {}),
      deadline_events: deadlines.sort((a, b) => compare(a.event_date, b.event_date) || compare(a.id, b.id)), limitations,
      recommended_action: operationalChanges.length
        ? "현행 출제기준과 실제 시스템·업무 운영 근거를 대조하고 정비 여부를 검토합니다."
        : "표시된 조문·출제기준 항목·기한 근거를 대조하고 정비 여부를 확인합니다.",
      _order: [{urgent_review: 0, operational_review: 1, proactive_review: 2, association_review: 3}[category], near.length ? Math.min(...near.map(event => event.days_remaining)) : 1000000, -changes.size, name]});
  }
  ranked.sort((a, b) => { for (let i = 0; i < a._order.length; i++) { const result = compare(a._order[i], b._order[i]); if (result) return result; } return 0; });
  for (const [index, row] of ranked.entries()) { row.rank = index + 1; delete row._order; }
  return {as_of_date: asOf, status: ranked.length ? "conditional" : !insufficient.length && noCandidates.length ? "no_candidates" : "insufficient", ranked, insufficient,
    no_candidates: noCandidates, evidence_ids: sorted(new Set([...ranked, ...insufficient, ...noCandidates].flatMap(item => item.evidence_ids))), scope: sorted(names), horizon_days,
    policy_version: PRIORITY_VERSION, temporal_policy_version: TEMPORAL_VERSION,
    ranking_policy: "우선 정비 검토→실무 변경 정비 검토→선제 검토→연관성 검토; 같은 분류는 가까운 확인 기한→시행 중 변경 건수→종목명 순",
    limitations: [...RANK_LIMITATIONS]};
}

/** 응답에 인증값·개인 이메일·인증 URL 쿼리를 남기지 않는다. */
function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, ["oc", "api_key", "apikey", "token", "authorization", "password", "secret"].includes(key.toLowerCase()) ? "[redacted]" : redact(item)]));
  if (typeof value !== "string") return value;
  return value.replace(/https?:\/\/[^\s<>"']+/g, raw => {
    try {
      const url = new URL(raw), allowed = new Set(["ID", "MST", "lsId", "lsNm", "efYd", "ancYd", "joNo", "lsiSeq"]);
      url.username = ""; url.password = ""; url.hash = "";
      for (const key of unique([...url.searchParams.keys()])) {
        const value = url.searchParams.get(key);
        const qnet = ["q-net.or.kr", "www.q-net.or.kr"].includes(url.hostname) && url.pathname === "/pageLink.do" &&
          (key === "link" && value === "cst/cstReport" || ["jmCd", "mcrtrNo"].includes(key) && /^\d{1,10}$/.test(value));
        const lawArticle = ["law.go.kr", "www.law.go.kr"].includes(url.hostname) && /\/lsLinkCommonInfo\.do$/.test(url.pathname) &&
          key === "lsJoLnkSeq" && /^\d{1,16}$/.test(value);
        const tender = url.hostname === "www.g2b.go.kr" &&
          url.pathname === "/pn/pnp/pnpe/UntyAtchFile/downloadFile.do" &&
          (key === "bidPbancNo" && /^R\d{2}BK\d{8,12}$/.test(value) ||
           key === "bidPbancOrd" && /^\d{3}$/.test(value) ||
           key === "fileSeq" && /^\d{1,4}$/.test(value) ||
           key === "fileType" && value === "" ||
           key === "prcmBsneSeCd" && /^\d{2}$/.test(value));
        const ppsNotice = url.hostname === "www.pps.go.kr" && url.pathname === "/kor/bbs/view.do" &&
          (key === "bbsSn" && /^\d{10}$/.test(value) || key === "key" && /^\d{5}$/.test(value));
        if (!allowed.has(key) && !qnet && !lawArticle && !tender && !ppsNotice) url.searchParams.delete(key);
      }
      return url.href;
    } catch { return "[invalid-url]"; }
  }).replace(/bearer\s+[A-Za-z0-9._~+/-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted-key]")
    .replace(/[\p{L}\p{N}_.+-]+@[\p{L}\p{N}_.-]+\.[A-Za-z]{2,}/gu, "[redacted-email]")
    .replace(/\b(OC|api_key|apikey|token|password|secret)\s*[=:]\s*[^\s,;&]+/gi, "$1=[redacted]");
}

function evidenceCard(item) {
  const keys = ["id", "kind", "title", "qualification", "grade", "published_date", "effective_start", "effective_end", "review_required", "review_reasons", "temporal_status", "qualification_context"];
  const card = Object.fromEntries(keys.map(key => [key, item[key] ?? null]));
  const allowedSource = ["file", "publisher", "role", "page", "table", "row", "column", "sha256", "official_url", "mst", "article_number", "text_scope"];
  card.source = Object.fromEntries(allowedSource.filter(key => item.source?.[key] !== undefined).map(key => [key, item.source[key]]));
  if (typeof card.source.file === "string") card.source.file = card.source.file.split(/[\\/]/).at(-1);
  if (card.source.official_url) {
    try { if (!["https:", "http:"].includes(new URL(card.source.official_url).protocol)) card.source.official_url = null; }
    catch { card.source.official_url = null; }
  }
  card.excerpt = [...String(item.display_text || item.text || "")].slice(0, 650).join("");
  return redact(card);
}

function publicMetadata(metadata) {
  const allowed = ["snapshot_id", "catalog_version", "schema_version", "normalization_version", "policy_version", "generated_at", "qualification_count", "evidence_count", "kind_counts", "standard_count", "law_count", "sunset_count", "mapping_count", "limitations"];
  return redact(Object.fromEntries(allowed.filter(key => Object.hasOwn(metadata, key)).map(key => [key, metadata[key]])));
}

/** 로컬 규칙의 최종 응답. 필수 순위 근거는 검색 결과 수 제한과 무관하게 모두 유지한다. */
export async function analyzeLawAI(evidence, input, metadata = {}) {
  if (!object(input) || Object.keys(input).some(key => !["question", "as_of_date", "qualification"].includes(key))) throw new TypeError("허용되지 않은 분석 입력입니다.");
  const {question, as_of_date, qualification = null} = input;
  if (typeof question !== "string" || !question.trim() || [...question].length > 2000) throw new TypeError("질문은 1~2000자입니다.");
  const asOf = parseLawDate(as_of_date, "as_of_date");
  const mentionedDates = new Set([...question.matchAll(/\b(\d{4})[-./](\d{1,2})[-./](\d{1,2})\b/g)].map(match => parseLawDate(`${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`, "question_date")));
  if (mentionedDates.size > 1 || mentionedDates.size === 1 && !mentionedDates.has(asOf)) throw new TypeError("질문의 날짜와 분석 기준일이 다릅니다. 기준일을 하나로 지정하세요.");
  if (qualification !== null && (typeof qualification !== "string" || !qualification.trim() || !evidence.some(item => item.qualification === qualification))) throw new TypeError("알 수 없거나 모호한 종목입니다. 정확한 전체 이름을 입력하세요.");
  if (!object(metadata)) throw new TypeError("공개 카탈로그 메타가 필요합니다.");
  // 검색·순위·최종 근거가 같은 판정 결과를 사용한다. 공개된 조회 함수는
  // 각각 필터를 직접 실행하므로 외부 호출자가 적격성 검사를 우회할 수 없다.
  const filtered = filterEvidence(evidence, asOf);
  const search = await searchPrepared(evidence, {query: question, as_of_date: asOf, qualification, limit: 6}, filtered);
  const ranking = rankPrepared(evidence, {as_of_date: asOf, qualification}, filtered, metadata.reviewed_coverage);
  const reviewScope = buildReviewScope(ranking, filtered, metadata);
  const byId = new Map(filtered.items.map(item => [item.id, item]));
  for (const hit of search.hits) if (hit.qualification_context?.length) byId.get(hit.id).qualification_context = hit.qualification_context;
  const selectedIds = unique([...search.hits.map(hit => hit.id), ...ranking.evidence_ids]);
  const selected = selectedIds.filter(id => byId.has(id)).map(id => byId.get(id));
  const mandatory = new Set(ranking.ranked.flatMap(row => row.evidence_ids));
  const cards = [...selected.filter(item => mandatory.has(item.id)).map(evidenceCard), ...selected.filter(item => !mandatory.has(item.id)).slice(0, 12).map(evidenceCard)];
  // Python은 LLM 미설정일 때 첫 12개 사실 카드와 모든 필수 근거를 표시한다.
  const shownIds = new Set([...cards.slice(0, 12).map(card => card.id), ...mandatory]);
  const shown = cards.filter(card => shownIds.has(card.id));
  const lines = [`분석 기준일: ${asOf}`];
  if (qualification) lines.push(`조회 종목: ${qualification}`);
  if (ranking.ranked.length) {
    lines.push("근거가 확보된 범위의 정비 검토 후보:");
    for (const row of ranking.ranked) lines.push(`- ${row.qualification}: ${row.category_label}. ${row.reasons.join("; ")} ${row.evidence_ids.map(id => `[${id}]`).join(" ")}`);
  } else if (ranking.status === "no_candidates") lines.push("검토 범위 내 추천 종목 없음.");
  else lines.push("자료 부족: 해당 기준일의 종목별 정비 우선순위를 확정할 근거가 부족합니다.");
  for (const row of ranking.no_candidates) lines.push(`- ${row.qualification}: 검토 범위 내 추천 없음 (${row.review_reference}).`);
  for (const row of ranking.insufficient) lines.push(`- ${row.qualification}: ${row.reasons.join("; ")}`);
  if (shown.length) {
    lines.push("조회된 근거(검색 관련성과 정비 영향 확정은 구분):");
    for (const card of shown) {
      const source = card.source || {};
      let location = String(source.file || source.official_url || "출처 미상");
      if (source.page !== null && source.page !== undefined) location += ` · ${source.page}쪽`;
      let label = card.temporal_status?.status === "upcoming" ? "시행 예정·선제 검토" : "현행 기간의 저장 자료";
      if ((card.qualification_context || []).some(context => context.confirmation !== "confirmed" || context.review_required)) label += " · 종목 연결 후보, 영향 미확정";
      lines.push(`- [${card.id}] [${label}] ${card.title || ""} (공개 ${card.published_date || "미상"}, 적용 ${card.effective_start || "미상"}~${card.effective_end || "종료 미상"}; ${location})`);
      lines.push("  " + card.excerpt);
    }
  }
  const limitations = [...ranking.limitations];
  for (const scope of Array.isArray(metadata.operational_coverage) ? metadata.operational_coverage : []) {
    if ((qualification === null || scope.qualification === qualification) && typeof scope.note === "string") limitations.push(scope.note);
  }
  if (cards.some(card => card.review_required)) limitations.push("검토 표시가 있는 저장 자료가 포함되어 있으며 원문 대조가 필요합니다.");
  limitations.push("검색 유사도만으로 법령 개정의 종목 영향을 확정하지 않습니다.");
  for (const value of unique(limitations)) lines.push("참고: " + value);
  const {hits, ...searchSummary} = search;
  return redact({as_of_date: asOf, qualification, status: ranking.ranked.length ? "review_required" : ranking.status,
    mode: "local_rules", answer: lines.join("\n"), ranking, review_scope: reviewScope, search: searchSummary, evidence: shown,
    current_evidence_ids: shown.filter(card => card.temporal_status.status === "current").map(card => card.id),
    upcoming_evidence_ids: shown.filter(card => card.temporal_status.status === "upcoming").map(card => card.id),
    limitations: unique(limitations), model: null, model_error: null, prompt_version: "grounded-cards-v1",
    context_snapshot: await fingerprint(cards), catalog: publicMetadata(metadata)});
}

