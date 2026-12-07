const lawOrigin='https://www.law.go.kr';
const officialEvidence=['q-net.or.kr','hrdkorea.or.kr','kosha.or.kr','law.go.kr','korea.kr','go.kr'];
const privateParameter=/^(?:oc|.*token|.*secret|.*password|.*signature|(?:api|service|access|subscription)[_-]?key|x-amz-credential)$/iu;
const trackingParameter=/^(?:utm_[\w-]+|gclid|fbclid|msclkid)$/iu;
const redirectParameter=/^(?:redirect(?:_?url)?|return_?url|target_?url|next|url)$/iu;
const privateText=/(?:\bsk-[A-Za-z0-9_-]{8,}\b|\bbearer\s+\S+|\b(?:oc|(?:api|service|access|subscription)[_-]?key|token|password|secret)\s*[=:]|[\p{L}\p{N}_.+-]+@[\p{L}\p{N}_.-]+\.[A-Za-z]{2,})/iu;
const sequence=/^\d{1,20}$/u;
const lawId=/^\d{6}$/u;
const lawEnding=/(?:법률|법|시행령|시행규칙|규칙|고시|훈령|예규|규정|지침|기준|요령|세칙|조례)$/u;
const lawName=/^[\p{L}\p{N}][\p{L}\p{N}().·,–—-]{1,119}$/u;
const pathVersion=/^(?:\(\d{4,8}(?:,\d{1,20}){1,2}\)|제\d{1,5}조(?:의\d{1,5})?)$/u;
const openLimit=384_000;
const htmlEntity={amp:'&',quot:'"',apos:"'",nbsp:' ',lt:'<',gt:'>'};

function safeText(value,limit,secrets){
  if(typeof value!=='string'||secrets.some(secret=>value.includes(secret)))return '';
  const text=value.normalize('NFC').replace(/\s+/gu,' ').trim();
  return text&&text.length<=limit&&!/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text)&&!privateText.test(text)?text:'';
}

function titleKey(value){
  return value.normalize('NFKC').replace(/^[「『〈《“'"]+|[」』〉》”'"]+$/gu,'')
    .replace(/\(\s*약칭\s*:\s*[^()]+\)\s*$/u,'').replace(/[\s\u200b\ufeff]+/gu,'')
    .replace(/[ᆞ・]/gu,'·').toLowerCase();
}

function officialUrl(value,secrets){
  if(typeof value!=='string'||value.length>2000||/[\p{Cc}\\]/u.test(value)||secrets.some(secret=>value.includes(secret)))return null;
  try{
    const url=new URL(value);
    const decoded=decodeURIComponent(url.href);
    if(url.protocol!=='https:'||url.port||url.username||url.password||
       !officialEvidence.some(domain=>url.hostname===domain||url.hostname.endsWith('.'+domain))||
       [...url.searchParams].some(([key,value])=>privateParameter.test(key)||redirectParameter.test(key)&&/^(?:https?:|\/\/)/iu.test(value))||
       secrets.some(secret=>decoded.includes(secret)))return null;
    url.hash='';
    for(const key of [...url.searchParams.keys()])if(trackingParameter.test(key))url.searchParams.delete(key);
    url.searchParams.sort();
    return url;
  }catch{return null;}
}

function lawOriginal(url){
  if(!url||!['law.go.kr','www.law.go.kr'].includes(url.hostname))return null;
  const path=decodeURIComponent(url.pathname),parts=path.split('/').filter(Boolean);
  const direct=/^\/(?:LSW\/)?(lsInfoP|admRulInfoP)\.do$/u.exec(path);
  if(direct){
    const family=direct[1]==='lsInfoP'?'law':'administrative_rule';
    const param=family==='law'?(url.searchParams.has('lsiSeq')?'lsiSeq':'lsId'):'admRulSeq';
    const ids=url.searchParams.getAll(param);
    if(ids.length!==1||!(param==='lsId'?lawId:sequence).test(ids[0]))return null;
    return {family,url:lawOrigin+'/LSW/'+direct[1]+'.do?'+param+'='+ids[0]};
  }
  if(!['법령','행정규칙'].includes(parts[0])||parts.length<2||parts.length>3||parts.length===3&&!pathVersion.test(parts[2])||
     !/^[\p{L}\p{N}][\p{L}\p{N}\p{Zs}().·ㆍ・,–—-]{1,160}$/u.test(parts[1]))return null;
  const family=parts[0]==='법령'?'law':'administrative_rule';
  const slug=titleKey(parts[1]);
  const original=new URL(lawOrigin+'/'+parts[0]+'/'+parts[1]);
  return {family,slug,url:original.href};
}

function matchesTitle(observed,title){
  return observed.split(/\s*[|｜>›]\s*|\s+[-–—:]\s+/u)
    .some(piece=>titleKey(piece.trim())===title);
}

function observesTitle(entry,title){
  return [...entry.titles].some(observed=>matchesTitle(observed,title));
}

function evidenceKey(url,original){
  if(original)return original.url;
  if(url.pathname==='/'||/(?:^|\/)(?:search|integratedsearch|totalsearch|lssc|admrulsc)\b/iu.test(url.pathname))return null;
  return url.href;
}

export function verifiedRelatedLawWeb(response,{secrets=[],unmatched}={}){
  const results=response?.value?.results;
  const searches=Array.isArray(response?.output)?response.output.filter(item=>item?.type==='web_search_call'&&item.status==='completed'):[];
  if(!Array.isArray(results)||!searches.some(item=>item.action?.type==='search'))return [];
  secrets=Array.isArray(secrets)?secrets.filter(secret=>typeof secret==='string'&&secret.length>=8):[];
  const sources=new Map();
  function remember(entry){
    const url=officialUrl(typeof entry==='string'?entry:entry?.url,secrets);
    if(!url)return;
    const key=evidenceKey(url,lawOriginal(url));
    if(!key)return;
    if(!sources.has(key))sources.set(key,{url:key,titles:new Set()});
    const title=safeText(entry?.title,400,secrets);
    if(title)sources.get(key).titles.add(title);
  }
  for(const call of searches){
    if(Array.isArray(call.action?.sources))for(const source of call.action.sources)remember(source);
    remember(call.action);
  }
  if(Array.isArray(response.annotations)){
    for(const citation of response.annotations)if(citation?.type==='url_citation')remember(citation);
  }
  const distinct=new Map();
  const titleChecks=new Set();
  function keepUnmatched(title,name,evidence_url,relation,url){
    const key=(url??'')+'|'+name;
    if(!Array.isArray(unmatched)||titleChecks.has(key))return;
    titleChecks.add(key);
    unmatched.push({title,...(url?{url}:{}),evidence_url,relation});
  }
  for(const result of results){
    const title=safeText(result?.title,180,secrets);
    const relation=safeText(result?.relation,600,secrets);
    if(!title||!relation)continue;
    const name=titleKey(title);
    const evidence=officialUrl(result.evidence_url,secrets);
    const accepted=evidence&&sources.get(evidenceKey(evidence,lawOriginal(evidence)));
    if(!name||!accepted)continue;
    if(result.original_url===''){
      if(lawName.test(name)&&name.search(lawEnding)>0)keepUnmatched(title,name,accepted.url,relation);
      continue;
    }
    const original=lawOriginal(officialUrl(result.original_url,secrets));
    if(!original)continue;
    const citedOriginal=sources.get(original.url);
    if(!citedOriginal||original.slug&&original.slug!==name)continue;
    if(!original.slug&&!observesTitle(citedOriginal,name)){
      keepUnmatched(title,name,accepted.url,relation,original.url);
      continue;
    }
    const key=original.family+'|'+name;
    if(!distinct.has(key))distinct.set(key,{title,url:original.url,evidence_url:accepted.url,relation,verification:'official_web'});
  }
  return [...distinct.values()];
}

function decodedHtmlText(value){
  return value.replace(/<[^>]*>/gu,' ').replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu,(entity,key)=>{
    if(key[0]!=='#')return Object.hasOwn(htmlEntity,key.toLowerCase())?htmlEntity[key.toLowerCase()]:entity;
    const code=key[1].toLowerCase()==='x'?parseInt(key.slice(2),16):Number(key.slice(1));
    return Number.isInteger(code)&&code<0x110000?String.fromCodePoint(code):entity;
  }).replace(/\s+/gu,' ').trim();
}

function documentTitles(html){
  const head=html.match(/<head\b[^>]*>([\s\S]*?)(?:<\/head>|$)/iu)?.[1]?.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/giu,'')??'';
  const titles=[...head.matchAll(/<title\b[^>]*>([\s\S]{1,500}?)<\/title>/giu)].map(match=>decodedHtmlText(match[1]));
  for(const match of head.matchAll(/<meta\b[^>]{1,1000}>/giu)){
    const attrs=Object.fromEntries([...match[0].matchAll(/([\w:-]+)\s*=\s*(["'])([\s\S]*?)\2/gu)]
      .map(([,name,,value])=>[name.toLowerCase(),value]));
    if(/^(?:og:title|twitter:title)$/iu.test(attrs.property??attrs.name??'')&&attrs.content)titles.push(decodedHtmlText(attrs.content));
  }
  return titles;
}

async function readHtmlPrefix(response,signal){
  const contentType=response.headers.get('Content-Type')??'';
  if(!response.body||!/(?:text\/html|application\/xhtml\+xml)\b/iu.test(contentType))return '';
  const decoder=new TextDecoder(/charset\s*=\s*(?:euc-kr|cp949|ks_c_5601)/iu.test(contentType)?'euc-kr':'utf-8');
  const reader=response.body.getReader();
  let html='',size=0;
  try{
    while(size<openLimit){
      signal.throwIfAborted();
      const {done,value}=await reader.read();
      if(done)break;
      const part=value.subarray(0,openLimit-size);
      size+=part.length;
      html+=decoder.decode(part,{stream:true});
      if(/<\/head\b/iu.test(html))break;
    }
    return html+decoder.decode();
  }finally{await reader.cancel().catch(()=>{});}
}

export async function verifyOpenRelatedLawTitle(url,title,{fetchImpl=globalThis.fetch,signal}={}){
  const requested=lawOriginal(officialUrl(url,[]));
  const name=safeText(title,180,[]);
  if(!requested||!name||signal?.aborted)return false;
  const key=titleKey(name);
  if(!key||requested.slug&&requested.slug!==key)return false;
  const timer=AbortSignal.timeout(8000);
  const requestSignal=signal?AbortSignal.any([signal,timer]):timer;
  try{
    let target=requested;
    for(let attempt=0;attempt<3;attempt++){
      const response=await fetchImpl(target.url,{signal:requestSignal,redirect:'manual',headers:{Accept:'text/html,application/xhtml+xml'}});
      if(response.ok){
        const html=await readHtmlPrefix(response,requestSignal);
        return !requestSignal.aborted&&documentTitles(html).some(value=>matchesTitle(value,key));
      }
      const location=response.headers.get('Location');
      if(response.status<300||response.status>=400||!location)return false;
      target=lawOriginal(officialUrl(new URL(location,target.url).href,[]));
      if(!target||target.family!==requested.family||target.slug&&target.slug!==key)return false;
    }
  }catch{
    return false;
  }
  return false;
}
