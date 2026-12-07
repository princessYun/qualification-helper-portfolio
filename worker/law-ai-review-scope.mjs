/** 판정 범위와 개별 쟁점을 분리한다. 검색 결과 0건은 부재 검증이 아니다. */
const asList = value => Array.isArray(value) ? value : [];
const labels = {
  review_needed: "정비 검토 필요",
  no_candidates_in_reviewed_scope: "검토 범위 내 정비 대상 없음",
  insufficient: "자료 부족",
};
const topicLabels = {standard: "출제기준", law: "법령", sunset: "일몰·재검토 기한", operation: "실무 변경"};

function publicSource(item) {
  if (!item?.source?.official_url) return null;
  return {official_url: item.source.official_url, page: item.source.page ?? null};
}
function topic(key, status, message) { return {key, label: topicLabels[key], status, message}; }
function editionsFor(rows) {
  const result = new Map();
  for (const row of rows) {
    const k = JSON.stringify([row.metadata?.version_id ?? null, row.effective_start, row.effective_end]);
    const edition = result.get(k) ?? {effective_start: row.effective_start, effective_end: row.effective_end,
      row_count: 0, source: publicSource(row)};
    edition.row_count++;
    edition.source ||= publicSource(row);
    result.set(k, edition);
  }
  return [...result.values()];
}
function enoughForAbsence(active, check) {
  // 원문 전수 대조가 등록된 정확한 판본과 전체 행을 모두 확보한 경우만 '없음'을 쓴다.
  if (check.expected_presence !== "absent" || !check.version_id || active.length !== check.reviewed_row_count ||
      !active.length || active.some(x => x.metadata?.version_id !== check.version_id || x.review_required)) return null;
  const normalize = value => String(value ?? "").normalize("NFKC").toLowerCase().replace(/[\s\p{Pd}·ㆍ_]+/gu, "");
  const term = normalize(check.item);
  if (!term || active.some(x => normalize(x.metadata?.detail_item).includes(term) || normalize(x.text).includes(term))) return null;
  return active.find(x => x.id === check.anchor_evidence_id && publicSource(x)) ?? null;
}
export function buildReviewScope(ranking, filtered, metadata = {}) {
  const items = filtered.items;
  const byId = new Map(items.map(item => [item.id, item]));
  const rows = asList(ranking.scope).map(qualification => {
    const ranked = asList(ranking.ranked).find(row => row.qualification === qualification);
    const negative = asList(ranking.no_candidates).find(row => row.qualification === qualification);
    const outcome = negative ? "no_candidates_in_reviewed_scope" : ranked && ranked.category !== "association_review" ? "review_needed" : "insufficient";
    const active = items.filter(x => x.qualification === qualification && x.kind === "standard" && x.temporal_status.status === "current");
    const editions = editionsFor(active);
    const issues = asList(ranked?.operational_changes).map(issue => ({
      change_id: issue.change_id, item: issue.item, subject: issue.subject, outcome: "review_needed",
      label: labels.review_needed, message: issue.summary,
      sources: [...issue.standard_evidence_ids, ...issue.operation_evidence_ids].map(id => publicSource(byId.get(id))).filter(Boolean),
    }));
    for (const check of asList(metadata.reviewed_issue_editions)) {
      if (check.qualification !== qualification || !/^\d{4}-\d{2}-\d{2}$/.test(check.reviewed_on ?? "") || check.reviewed_on > ranking.as_of_date ||
          issues.some(issue => issue.change_id === check.change_id)) continue;
      const anchor = enoughForAbsence(active, check);
      if (!anchor) continue;
      issues.push({change_id: check.change_id, item: check.item, subject: check.subject,
        outcome: "no_candidates_in_reviewed_scope", label: "이 쟁점은 해당 없음",
        message: "적용 중인 판본 원문에서 이 항목이 빠진 것을 확인했습니다. 다른 항목의 정비 여부는 별개입니다.",
        sources: [publicSource(anchor)]});
    }
    const checkedLaw = Boolean(ranked?.confirmed_change_count || ranked?.upcoming_change_count);
    const checkedDeadline = asList(ranked?.deadline_events).some(record => record.confirmed);
    const hasOperation = issues.length > 0;
    const topics = [
      topic("standard", !active.length ? "missing" : active.every(x => !x.review_required && publicSource(x)) ? "verified" : "partial",
        !active.length ? "기준일에 적용되는 출제기준 판본을 확인하지 못했습니다." : active.every(x => !x.review_required && publicSource(x)) ? "기준일에 적용되는 출제기준 판본을 확인했습니다." : "적용기간은 확인했지만 원문이나 일부 항목을 추가 확인해야 합니다."),
      topic("law", negative ? "verified" : checkedLaw ? "partial" : "missing",
        negative ? "기록된 검토 범위에서 확인했습니다." : checkedLaw ? "연결된 조문은 확인했지만 다른 관련 법령은 확인이 필요합니다." : "관련 법령의 변경과 항목별 영향을 추가 확인해야 합니다."),
      topic("sunset", negative ? "verified" : checkedDeadline ? "partial" : "missing",
        negative ? "기록된 검토 범위에서 확인했습니다." : checkedDeadline ? "일부 기한을 확인했지만 다른 기한은 확인이 필요합니다." : "법령 일몰·재검토 기한 등을 추가 확인해야 합니다."),
      topic("operation", negative ? "verified" : hasOperation ? "partial" : "missing",
        negative ? "기록된 검토 범위에서 확인했습니다." : hasOperation ? "표시된 실무 쟁점만 확인했습니다. 다른 운영 변경까지 확인한 것은 아닙니다." : "실무를 바꾼 공식 공지나 운영 지침을 추가 확인해야 합니다."),
    ];
    return {qualification, outcome, label: labels[outcome], editions, topics, issues,
      ...((negative && negative.review_reference) ? {review_reference: negative.review_reference} : {})};
  });
  const outcome = rows.some(row => row.outcome === "review_needed") ? "review_needed"
    : rows.length && rows.every(row => row.outcome === "no_candidates_in_reviewed_scope") ? "no_candidates_in_reviewed_scope" : "insufficient";
  return {as_of_date: ranking.as_of_date, outcome, label: labels[outcome], qualifications: rows};
}

