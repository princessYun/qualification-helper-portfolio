import {parseLawDate} from './law-ai-engine.mjs';
import {createLawOpenApi} from './law-openapi.mjs';

const maxResults = 6;
const requestDeadline = 22000;
const normalize = value => typeof value==='string' ? value.normalize('NFC').replace(/\s+/gu,' ').trim() : '';
const titleKey = value => normalize(value).normalize('NFKC').replace(/\s+/gu,'').toLowerCase();
const articlePattern = /(?<article>(?:제\s*)?\d{1,5}\s*조(?:\s*의\s*\d{1,5})?)(?<subdivision>(?:\s*제\s*\d{1,5}\s*(?:항|호|목))*)/u;
const instrumentEnding = /(?:법률|법|시행령|시행규칙|고시|훈령|예규|규칙|규정|약관)$/u;
const originalUrls = {
  law: /^https:\/\/www\.law\.go\.kr\/LSW\/lsInfoP\.do\?lsiSeq=\d{1,20}$/u,
  administrative_rule: /^https:\/\/www\.law\.go\.kr\/LSW\/admRulInfoP\.do\?admRulSeq=\d{1,20}$/u,
};

function lookupDate(value) {
  try {
    const date = parseLawDate(value);
    return /^(?:19|20)\d{2}-/u.test(date) ? date : null;
  } catch { return null; }
}

function lookupTerms(value,secrets) {
  const query=normalize(value);
  if (!query||query.length>120||secrets.some(secret=>query.includes(secret))||
    /(?:sk-[a-z0-9_-]{8,}|\b(?:oc|api[_-]?key|password|token|secret)\s*[=:])/iu.test(query)) return null;
  const located=articlePattern.exec(query);
  const title=(located ? query.slice(0,located.index) : query).trim().replace(/^(?:현행|법령|행정규칙)\s+/u,'')
    .replace(/\s+(?:원문|조문|본문|내용)$/u,'').replace(/^[「『"'‘“]|[」』"'’”]$/gu,'').trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} .()·ㆍ–-]{1,79}$/u.test(title)) return null;
  const location=located?.groups.article.replace(/\s+/gu,'');
  const article=location&&!located.groups.subdivision ? (location.startsWith('제')?location:'제'+location) : null;
  return {query,title,article};
}

function articleExcerpt(doc,article,asOf,secrets) {
  if (!article) return null;
  // The shared adapter combines the consolidated text, addenda, and amendment text in pages.
  // Enactment evidence marks the article text sourced directly from the verified original.
  const match=doc.api_evidence?.find(item=>item.change_type==='enactment'&&item.provision===article&&
    item.published_on===doc.api_version.published_on&&item.effective_on<=asOf);
  const quote=normalize(match?.quote);
  return quote.length>=6&&quote.length<=500&&!secrets.some(secret=>quote.includes(secret))?quote:null;
}

function officialVersions(documents,{title},asOf,publishedBy,secrets) {
  const needle=titleKey(title);
  const versions=documents.filter(doc=>{
    const {published_on,effective_on}=doc.api_version??{};
    const pattern=Object.hasOwn(originalUrls,doc.api_instrument_kind)?originalUrls[doc.api_instrument_kind]:null;
    return normalize(doc.title)&&!secrets.some(secret=>doc.title.includes(secret))&&pattern?.test(doc.url)&&
      lookupDate(published_on)===published_on&&lookupDate(effective_on)===effective_on&&published_on<=publishedBy&&effective_on<=asOf;
  });
  const exact=versions.filter(doc=>titleKey(doc.title)===needle);
  // A title-mode search can also match an official abbreviated name. A subordinate regulation
  // with the requested statute in its title is a separate instrument.
  const named=instrumentEnding.test(needle);
  const candidates=exact.length?exact:named?versions.filter(doc=>!titleKey(doc.title).includes(needle)):versions;
  const latest=new Map();
  for (const doc of candidates.sort((a,b)=>b.api_version.effective_on.localeCompare(a.api_version.effective_on)||
    b.api_version.published_on.localeCompare(a.api_version.published_on))) {
    const kind=doc.api_instrument_kind;
    const identity=kind+'|'+(doc.api_instrument_id??(kind==='law'?titleKey(doc.title):doc.url));
    if (!latest.has(identity)) latest.set(identity,doc);
  }
  return [...latest.values()].filter(doc=>doc.api_change_type!=='repeal').slice(0,maxResults);
}

export async function lookupLawOriginal(env,{query,asOf,today,signal,siteOrigin,fetchImpl}={}) {
  const secrets=[env?.LAW_OPENAPI_OC,env?.LAW_AI_OPENAI_API_KEY].filter(value=>typeof value==='string'&&value.trim())
    .map(value=>value.trim());
  const terms=lookupTerms(query,secrets);
  const todayDate=lookupDate(today);
  const reference_date=lookupDate(asOf??today);
  const response={status:'unavailable',query:terms?.query??'',reference_date,results:[]};
  const api=createLawOpenApi(env,{fetchImpl,siteOrigin,includeBaseline:true,includeComparison:false});
  if (!api.configured) return {...response,status:'not_configured'};
  if (!terms) return {...response,status:'not_found'};
  if (!reference_date) return response;
  signal?.throwIfAborted();
  const timeout=AbortSignal.timeout(requestDeadline);
  const requestSignal=signal?AbortSignal.any([signal,timeout]):timeout;
  try {
    const lookup=await api.lookup(terms.title,reference_date,requestSignal);
    signal?.throwIfAborted();
    const publishedBy=todayDate&&todayDate<reference_date?todayDate:reference_date;
    const versions=officialVersions(lookup.relatedDocs??[],terms,reference_date,publishedBy,secrets);
    const results=versions.map(doc=>{
      const excerpt=articleExcerpt(doc,terms.article,reference_date,secrets);
      const {published_on,effective_on}=doc.api_version;
      return {title:doc.title,url:doc.url,published_on,effective_on,kind:doc.api_instrument_kind,...(excerpt?{excerpt}:{})};
    });
    const partial=lookup.partial||lookup.failed>0||timeout.aborted;
    const status=results.length?'found':partial||!lookup.checked?'unavailable':'not_found';
    return {...response,status,results,...(partial?{partial:true}:{})};
  } catch {
    signal?.throwIfAborted();
    return response;
  }
}
