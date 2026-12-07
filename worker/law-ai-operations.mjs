/**
 * 출제기준의 실무 근거를 조문 개정과 별도로 다룬다.
 * 데이터 등록은 검토 후 수동으로 하되, 기준일별 항목 매칭은 자동이다.
 */
const normalize = value => String(value ?? "").normalize("NFKC").toLowerCase()
  .replace(/[\s\p{Pd}·ㆍ_]+/gu, "");
const official = (value, rule) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      rule(url.hostname.toLowerCase());
  } catch { return false; }
};
const qnet = value => official(value, host => host === "q-net.or.kr" || host.endsWith(".q-net.or.kr"));

export function matchOperationalIssues(records, currentStandards, qualification) {
  const byChange = new Map();
  for (const record of records) {
    const data = record.metadata || {};
    if (record.kind !== "operation" || record.qualification !== qualification || record.review_required ||
        record.temporal_status?.status !== "current" || data.confirmation !== "confirmed" ||
        data.change_type !== "system_transition" || typeof data.change_id !== "string" || !data.change_id ||
        typeof data.subject !== "string" || !data.subject.trim() || typeof data.legacy_item !== "string" ||
        !data.legacy_item.trim() || typeof data.practical_change !== "string" ||
        !data.practical_change.trim() || !official(record.source?.official_url, host =>
          /(^|\.)(go\.kr|or\.kr)$/.test(host))) continue;
    // 같은 종목·과목의 검토된 최신 판본만 사용한다. 검색 유사도나
    // 예전 판본의 단어가, 새 판본의 정비 사유가 될 수는 없다.
    const matches = currentStandards.filter(item => !item.review_required && qnet(item.source?.official_url) &&
      normalize(item.metadata?.subject) === normalize(data.subject) &&
      normalize(item.metadata?.detail_item).replace(/^\d+\.?/u, "") === normalize(data.legacy_item));
    if (!matches.length) continue;
    const issue = byChange.get(data.change_id) || {
      change_id: data.change_id, type: "operational", label: "실무 변경으로 정비 검토",
      subject: data.subject, item: data.legacy_item, summary: data.practical_change,
      standard_evidence_ids: [], operation_evidence_ids: [],
    };
    issue.standard_evidence_ids.push(...matches.map(item => item.id));
    issue.operation_evidence_ids.push(record.id);
    if (record.source?.role === "official_operation") issue.has_operating_proof = true;
    byChange.set(data.change_id, issue);
  }
  return [...byChange.values()].filter(row => row.has_operating_proof).map(({has_operating_proof, ...row}) => ({...row,
    standard_evidence_ids: [...new Set(row.standard_evidence_ids)],
    operation_evidence_ids: [...new Set(row.operation_evidence_ids)]}));
}

