// The OC is server-only. Never use returned URLs, log the request URL, or forward an API response/key to the browser.
const BASE='https://www.law.go.kr/DRF/';
const arr=v=>Array.isArray(v)?v:v==null?[]:[v];
const str=v=>typeof v==='string'||typeof v==='number'?String(v).normalize('NFC').trim():'';
const compact=v=>str(v).replace(/\s+/gu,'');
function iso(v){
  const m=str(v).match(/^((?:19|20)\d{2})-?(\d{2})-?(\d{2})$/u);
  if(!m)return null;
  const s=m.slice(1).join('-'),n=Date.parse(s);
  return Number.isFinite(n)&&new Date(n).toISOString().slice(0,10)===s?s:null;
}
const id=v=>/^\d{1,20}$/u.test(str(v))?str(v):null;
const stableId=v=>id(v)?.replace(/^0+(?=\d)/u,'')??null;
const issuance=v=>compact(v).replace(/^제|호$/gu,'').replace(/-/gu,'').replace(/^0+(?=\d)/u,'');
function fields(value,key,depth=0){
  if(!value||typeof value!=='object'||depth>12)return [];
  return Object.entries(value).flatMap(([k,v])=>k===key?arr(v):fields(v,key,depth+1));
}
const lines=v=>Array.isArray(v)?v.flatMap(lines):str(v).replace(/<br\b[^>]*\/?\s*>/giu,'\n')
  .replace(/<\/?(?:p|div|span|strong|b)\b[^>]*>/giu,' ')
  .replace(/&(?:lt|gt|nbsp|amp|quot|#39);/gu,m=>({'&lt;':'<','&gt;':'>','&nbsp;':' ','&amp;':'&','&quot;':'"','&#39;':"'"})[m])
  .split(/[\r\n]+/u).map(x=>x.replace(/\s+/gu,' ').trim()).filter(Boolean);
const lawUrl=(rule,number)=>rule?'https://www.law.go.kr/LSW/admRulInfoP.do?admRulSeq='+number:
  'https://www.law.go.kr/LSW/lsInfoP.do?lsiSeq='+number;
const articleLabel=text=>str(text).match(/^제\s*\d+\s*조(?:\s*의\s*\d+)?(?!\d)/u)?.[0].replace(/\s+/gu,'')??null;
const confirmedChangeClass=(value,code)=>({
  '300201':'enactment','300205':'enactment','300204':'repeal','300207':'repeal','300210':'repeal',
  '300202':'amendment','300203':'amendment','300206':'amendment','300209':'amendment',
  '200401':'enactment','200407':'enactment','200404':'repeal','200406':'repeal','200410':'repeal',
  '200402':'amendment','200403':'amendment','200405':'amendment','200409':'amendment'
})[str(code)]??(/^(?:폐지)?제정$/u.test(compact(value))?'enactment':
  /^(?:일괄|타법)?폐지$/u.test(compact(value))?'repeal':
  /^(?:일부|전부|일괄|타법)?개정$/u.test(compact(value))?'amendment':null);
const changeClass=(value,code)=>confirmedChangeClass(value,code)??'amendment';
const markedChange=text=>/폐지(?:한다|합니다|하고|한)/u.test(text)?'repeal':
  /삭제(?:한다|합니다|하고|한|\s*$)/u.test(text)?'deletion':
  /신설(?:한다|합니다|하고|한)|추가(?:한다|합니다|하고|한)/u.test(text)?'insertion':'amendment';
const evidenceLength=text=>text.length>=6&&text.length<=500;
function relevantEvidence(evidence,query){
  const needle=compact(query);
  const relevance=e=>Number(Boolean(needle&&(compact(e.quote).includes(needle)||compact(e.previous_excerpt).includes(needle))))*2+
    Number(Boolean(e.previous_excerpt));
  const rows=[...new Map(evidence.map(e=>[e.quote,e])).values()].sort((a,b)=>relevance(b)-relevance(a));
  return {api_evidence:rows.slice(0,40),api_evidence_partial:rows.length>40};
}
function quoteFromArticle(text){
  if(text.length<=500)return text;
  return /^.{15,490}?(?:[.。](?=\s|$)|다\.(?=\s|$))/u.exec(text)?.[0]??text.slice(0,490).replace(/\s+\S*$/u,'');
}
function changedQuote(text,offset){
  if(text.length<=500)return text;
  const start=text.indexOf(' ',Math.max(0,offset-180));
  return text.slice(start>=0&&start<offset?start+1:Math.max(0,offset-180),offset+235).trim();
}
export function projectLawOriginal(target,version,body){
  const rule=target==='admrul';
  const root=body?.[rule?'행정규칙':'법령'];
  if(!root)return null;
  const info=root.기본정보??root.행정규칙기본정보??root;
  const name=str(info.행정규칙명??info.법령명_한글??info.법령명한글??info.법령명);
  const number=id(info[rule?'행정규칙일련번호':'법령일련번호']??version.id);
  const instrumentId=stableId(info[rule?'행정규칙ID':'법령ID']);
  const pub=iso(info[rule?'발령일자':'공포일자']);
  const effective=iso(info.시행일자);
  if(!name||number!==version.id||compact(name)!==compact(version.name)||!pub||pub!==version.pub||!effective||version.eff&&version.eff!==effective)return null;
  if(instrumentId&&version.instrumentId&&instrumentId!==version.instrumentId)return null;
  const issued=str(info[rule?'발령번호':'공포번호']??version.number);
  if(version.number&&issuance(version.number)!==issuance(issued))return null;
  const officialChange=str(info.제개정구분명??info.제개정구분);
  const officialCode=str(info.제개정구분코드);
  const confirmedChange=officialChange||officialCode?confirmedChangeClass(officialChange,officialCode):
    confirmedChangeClass(version.changeName,version.changeCode);
  const classification=confirmedChange??'amendment';
  const supplement=[...fields(root,'부칙단위'),...fields(root,'부칙')].flatMap(b=>
    iso(b?.부칙공포일자??b?.부칙발령일자)===pub&&(!issued||!str(b.부칙공포번호??b.부칙발령번호)||
     issuance(issued)===issuance(b.부칙공포번호??b.부칙발령번호))?lines(b.부칙내용):[]);
  const ruleSupp=rule?fields(root,'부칙내용').flatMap(lines):[];
  // Some administrative-rule responses return all addenda as strings. Select only the dated current issuance.
  const selectedRuleSupp=[];
  let same=false;
  for(const t of ruleSupp){
    if(/^부\s*칙\s*[<〈《「【(]/u.test(t)){
      const raw=t.match(/(20\d\d)\s*[.년-]\s*(\d{1,2})\s*[.월-]\s*(\d{1,2})/u);
      const d=raw&&raw[1]+'-'+raw[2].padStart(2,'0')+'-'+raw[3].padStart(2,'0');
      same=d===pub;
    }
    if(same)selectedRuleSupp.push(t);
  }
  const add=[...supplement,...selectedRuleSupp];
  const amendment=fields(root,'개정문내용').flatMap(lines);
  const yearText='시행일자 '+effective,posted=(rule?'발령일자 ':'공포일자 ')+pub;
  const evidence=[], provisionDates={};
  const push=(quote,when,whenText,provision=null,change_type=markedChange(quote))=>{
    if(evidenceLength(quote)&&when&&whenText)evidence.push({quote,published_on:pub,publication_quote:posted,effective_on:when,effective_quote:whenText,provision,change_type});
  };
  const phased=add.some(t=>/시행/u.test(t))&&add.some(t=>/다만|각\s*호의\s*구분|별도로|달리/u.test(t));
  const ordinaryAdd=add.some(t=>/시\s*행\s*일|날부터\s*시행한다/u.test(t))&&!phased;
  const generalDate=ordinaryAdd||classification!=='amendment'&&!phased;
  for(const t of add)if(/폐지한다|폐지합니다/u.test(t)&&generalDate)push(t,effective,yearText,'부칙','repeal');
  for(const jo of fields(root,'조문단위')){
    if(!jo||typeof jo!=='object')continue;
    const when=iso(jo.조문시행일자);
    const label=id(jo.조문번호)?'제'+Number(jo.조문번호)+'조'+(Number(jo.조문가지번호)>0?'의'+Number(jo.조문가지번호):''):null;
    if(label&&when&&when>=pub)provisionDates[label]=when;
    if(str(jo.조문변경여부)!=='Y'&&classification!=='enactment')continue;
    // A changed article may still contain unchanged paragraphs. Use only amendment text for the exact change.
    const unit=label&&amendment.filter(t=>articleLabel(t)===label);
    for(const t of unit||[])if(provisionDates[label])push(t,when,'조문시행일자 '+when,label);
    if(classification==='enactment'){
      const date=provisionDates[label]??(generalDate?effective:null);
      for(const t of lines(jo.조문내용))if(articleLabel(t))push(quoteFromArticle(t),date,provisionDates[label]?'조문시행일자 '+date:yearText,label,'enactment');
    }
  }
  if(generalDate)for(const t of amendment){
    const label=articleLabel(t);
    if(label&&provisionDates[label])continue;
    if(/폐지|신설|삭제|변경|개정|다음과\s*같|추가|통합/u.test(t))push(t,effective,yearText,label);
  }
  if(classification==='enactment'&&generalDate&&rule)for(const t of fields(root,'조문내용').flatMap(lines)){
    const label=articleLabel(t);
    if(label)push(quoteFromArticle(t),effective,yearText,label,'enactment');
  }
  // A whole instrument can be repealed by another act, leaving no amendment or article in its own version.
  // In this case, use the official classification and version title only when the original confirms the repeal.
  if(!evidence.length&&generalDate&&classification==='repeal'&&changeClass(officialChange)==='repeal'){
    push((rule?'행정규칙명 ':'법령명 ')+name+' 제개정구분명 '+officialChange,effective,yearText,null,'repeal');
  }
  const verified=relevantEvidence(evidence,version.query);
  const officialBody=fields(root,'조문내용').flatMap(lines).slice(0,120);
  const text=[name,posted,yearText,...verified.api_evidence.flatMap(v=>[v.effective_quote,v.quote]),...add,...amendment,...officialBody].join('\n').slice(0,42000);
  return {kind:'law',source:'law_openapi',url:lawUrl(rule,number),title:name,pages:[{page:0,text}],attachments:[],...verified,
    api_version:{published_on:pub,effective_on:effective,publication_quote:posted,effective_quote:yearText},
    api_instrument_kind:rule?'administrative_rule':'law',api_instrument_id:instrumentId??version.instrumentId??null,
    api_provision_dates:provisionDates,api_general_effective:generalDate,api_change_type:classification,api_confirmed_change_type:confirmedChange};
}

function comparisonArticles(value){
  const result=new Map();
  for(const item of arr(value?.조문)){
    const key=id(item?.no);
    if(!key||result.has(key))throw Error('law_api_comparison_rows');
    result.set(key,lines(item.content).join(' '));
  }
  return result;
}
function articlePlaceholder(text){
  const value=compact(text).replace(/^제\d+조(?:의\d+)?/u,'');
  if(/^[<([〈【]?신설[>\])〉】]?$/u.test(value))return 'new';
  if(/^[<([〈【]?삭제[>\])〉】]?$/u.test(value))return 'deleted';
  if(!value||/^[<([〈【]?(?:생략|현행과같음)[>\])〉】]?$/u.test(value))return 'omitted';
  return 'content';
}
const comparisonKey=text=>compact(text).replace(/\((?:생략|현행과같음)\)/gu,'(변경없음)');
export function projectLawComparison(version,doc,body){
  const rule=version.target==='admrul';
  const root=body?.[rule?'AdmRulOldAndNewService':'OldAndNewService']??body?.OldAndNewService;
  if(!root)throw Error('law_api_comparison_shape');
  const afterInfo=root.신조문_기본정보, beforeInfo=root.구조문_기본정보;
  if(!afterInfo&&!beforeInfo&&(root.신구법존재여부==='N'||root.존재여부==='N'))return doc;
  const seqKey=rule?'행정규칙일련번호':'법령일련번호', identityKey=rule?'행정규칙ID':'법령ID';
  const dateKey=rule?'발령일자':'공포일자';
  const name=v=>compact(v?.[rule?'행정규칙명':'법령명']??v?.법령명한글??v?.법령명_한글);
  const former=id(beforeInfo?.[seqKey]), formerDate=iso(beforeInfo?.[dateKey]);
  const beforeIdentity=id(beforeInfo?.[identityKey]), afterIdentity=id(afterInfo?.[identityKey]);
  if(id(afterInfo?.[seqKey])!==version.id||name(afterInfo)!==compact(version.name)||
     iso(afterInfo?.[dateKey])!==version.pub||iso(afterInfo?.시행일자)!==doc.api_version.effective_on||
     !former||former===version.id||!formerDate||formerDate>version.pub||
     (beforeIdentity&&afterIdentity?beforeIdentity!==afterIdentity:name(beforeInfo)!==name(afterInfo)))throw Error('law_api_comparison_unverified');
  const before=comparisonArticles(root.구조문목록),after=comparisonArticles(root.신조문목록);
  if(before.size!==after.size||[...before.keys()].some(key=>!after.has(key)))throw Error('law_api_comparison_rows');
  const changes=[];
  for(const [key,old] of before){
    const next=after.get(key);
    if(comparisonKey(old)===comparisonKey(next))continue;
    const oldState=articlePlaceholder(old),nextState=articlePlaceholder(next);
    const insertion=oldState==='new'&&nextState==='content',deletion=oldState==='content'&&nextState==='deleted';
    if(!insertion&&!deletion&&(oldState!=='content'||nextState!=='content'))continue;
    const provision=articleLabel(next)??articleLabel(old);
    if(!provision||articleLabel(old)&&articleLabel(next)&&articleLabel(old)!==articleLabel(next))continue;
    const clauseDate=doc.api_provision_dates[provision];
    if(!clauseDate&&!doc.api_general_effective)continue;
    // The exact deletion label is retained alongside the prior text that explains what was deleted.
    let difference=0;
    while(difference<Math.min(old.length,next.length)&&old[difference]===next[difference])difference++;
    const quote=deletion&&next.length<6?quoteFromArticle(old):insertion?quoteFromArticle(next):changedQuote(next,difference);
    const previous=oldState==='content'?changedQuote(old,difference):null;
    if(!evidenceLength(quote)||!deletion&&!insertion&&compact(quote)===compact(previous))continue;
    changes.push({...doc.api_version,quote,provision,change_type:deletion?'deletion':insertion?'insertion':'amendment',
      ...(clauseDate?{effective_on:clauseDate,effective_quote:'조문시행일자 '+clauseDate}:{}),
      ...(previous?{previous_excerpt:previous,before_url:lawUrl(rule,former)}:{})});
  }
  if(!changes.length)return doc;
  const verified=relevantEvidence([...doc.api_evidence,...changes],version.query);
  const extracts=verified.api_evidence.flatMap(e=>[e.quote,e.previous_excerpt,e.effective_quote]);
  return {...doc,...verified,api_evidence_partial:doc.api_evidence_partial||verified.api_evidence_partial,
    pages:[{page:0,text:[doc.title,doc.api_version.publication_quote,...extracts,doc.pages[0].text].filter(Boolean).join('\n').slice(0,65000)}]};
}

const LIST_PAGE_SIZE=16;
const MAX_VERSIONS=6;
const ERROR_BODY_LIMIT=32000;
const MAX_RESPONSE_BYTES=3000000;

class LawApiFailure extends Error {
  constructor(type) {
    super(type);
    this.type=type;
  }
}

function transportFailure(error, signal) {
  const code=error?.cause?.code??error?.code;
  if(error?.name==='TimeoutError'||signal?.reason?.name==='TimeoutError'||
    /^(?:ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/u.test(code??'')){
    return new LawApiFailure('timeout');
  }
  return new LawApiFailure('network');
}

function classifyErrorText(value) {
  const text=value.slice(0,ERROR_BODY_LIMIT).replace(/<[^>]*>/gu,' ').replace(/\s+/gu,' ');
  if(/사용자\s*정보\s*검증.{0,20}실패|(?:API\s*인증(?:키|값)|\bOC\b).{0,50}(?:잘못|유효하지|등록되지|승인되지)|유관기관\s*서비스.{0,100}(?:등록된\s*(?:아이피|IP)|등록상태)|서버\s*장비.{0,65}(?:IP\s*주소|아이피).{0,45}도메인.{0,25}등록/iu.test(text)){
    return 'provider_auth';
  }
  if(/\b(?:request|website|URL|access) (?:is |was |has been )?blocked\b|the requested url was rejected|web application firewall|(?:웹\s*방화벽|보안\s*정책).{0,70}(?:차단|거부)/iu.test(text)){
    return 'request_blocked';
  }
  return null;
}

async function readLawResponse(response, signal) {
  const status=Number(response.status);
  const fallback=!response.ok&&Number.isInteger(status)&&status>=300&&status<=599?'http_'+status:'invalid_response';
  if(!response.body)throw new LawApiFailure(fallback);
  const reader=response.body.getReader(), decoder=new TextDecoder();
  const limit=response.ok?MAX_RESPONSE_BYTES:ERROR_BODY_LIMIT;
  let size=0,data='';
  try{
    while(true){
      const {value,done}=await reader.read();
      if(done)break;
      const available=limit-size;
      if(!available||value.length>available){
        if(response.ok)throw new LawApiFailure('invalid_response');
        data+=decoder.decode(value.subarray(0,available),{stream:true});
        break;
      }
      size+=value.length;
      data+=decoder.decode(value,{stream:true});
    }
  }catch(error){
    if(error instanceof LawApiFailure)throw error;
    throw transportFailure(error,signal);
  }finally{await reader.cancel().catch(()=>{});}

  const raw=data+decoder.decode();
  let body;
  try{body=JSON.parse(raw);}catch{throw new LawApiFailure(classifyErrorText(raw)??fallback);}
  const message=[str(body?.result),str(body?.msg),str(body?.message),str(body?.error)].join(' ');
  const type=classifyErrorText(message);
  if(type||!response.ok||!body||typeof body!=='object'||Array.isArray(body)||body.result||body.msg){
    throw new LawApiFailure(type??fallback);
  }
  return body;
}

function listVersions(body,target){
  const rule=target==='admrul', comparison=target==='oldAndNew';
  const root=rule?body.AdmRulSearch:comparison?body.OldAndNewSearch??body.LawSearch:body.LawSearch;
  const key=rule?root?.admrul:comparison?root?.oldAndNew??root?.oldandnew??root?.law:root?.law;
  if(!root||root.resultCode&&!/^0{1,2}$/u.test(str(root.resultCode))||!key&&Number(root.totalCnt)>0)throw Error('law_api_list_shape');
  const versions=arr(key).map(v=>({
    target:comparison?'law':target,
    id:id(rule?v?.행정규칙일련번호:v?.법령일련번호??v?.신구법일련번호),
    instrumentId:stableId(rule?v?.행정규칙ID:v?.법령ID??v?.신구법ID),
    name:str(rule?v?.행정규칙명:v?.법령명한글??v?.법령명_한글??v?.신구법명),
    abbreviation:rule?'':str(v?.법령약칭명),
    pub:iso(v?.[rule?'발령일자':'공포일자']),
    eff:iso(v?.시행일자),number:str(v?.[rule?'발령번호':'공포번호']),
    changeName:str(v?.제개정구분명),changeCode:str(v?.제개정구분코드)
  }));
  return {versions,total:Number(root.totalCnt)||versions.length};
}

function siteReferer(siteOrigin){
  if(typeof siteOrigin!=='string'||!/^https:\/\/[^/?#\s\\@]+\/?$/iu.test(siteOrigin))return null;
  try{return new URL(siteOrigin).origin+'/';}catch{return null;}
}

function inReviewYear(published,effective,asOf){
  const yearStart=asOf.slice(0,4)+'-01-01';
  return (published>=yearStart&&published<=asOf)||(effective>=yearStart&&effective<=asOf);
}

export function createLawOpenApi(env,{fetchImpl=globalThis.fetch,siteOrigin,withRequestSlot=(work)=>work(),includeComparison=true,includeBaseline=false}={}){
  const oc=typeof env?.LAW_OPENAPI_OC==='string'?env.LAW_OPENAPI_OC.trim():'';
  const referer=siteReferer(siteOrigin);
  const headers={Accept:'application/json',...(referer?{Referer:referer}:{})};
  const lookups=new Map();
  async function request(path,params,signal){
    const url=BASE+path+'?'+new URLSearchParams({OC:oc,type:'JSON',...params});
    try{
      return await withRequestSlot(async()=>{
        const timed=AbortSignal.any([AbortSignal.timeout(9000),...(signal?[signal]:[])]);
        let response;
        try{response=await fetchImpl(url,{redirect:'manual',signal:timed,headers});}
        catch(error){throw transportFailure(error,timed);}
        return readLawResponse(response,timed);
      },signal);
    }catch(error){
      throw error instanceof LawApiFailure?error:transportFailure(error,signal);
    }
  }
  async function find(query,asOf,signal,fromYear){
    const needle=compact(query),cut=asOf.replaceAll('-','');
    const from=fromYear+'0101',period=from+'~'+cut;
    const failure_types={};
    function recordFailure(error){
      const type=error instanceof LawApiFailure?error.type:'invalid_response';
      failure_types[type]=(failure_types[type]??0)+1;
    }
    const topicSearch=needle.length>=4&&!/(?:법|법률|시행령|시행규칙|고시|훈령|예규|규칙|규정|약관)$/u.test(needle);
    const lawSearch=topicSearch?'2':'1';
    const annualPeriod=cut.slice(0,4)+'0101~'+cut;
    const historicalPeriod='19000101~'+cut;
    // Keep the existing promulgation-date API for named laws as well as topic searches.
    const search=includeBaseline?[{target:'law',search:lawSearch},
      {target:'eflaw',search:lawSearch,efYd:annualPeriod,sort:'efdes'},{target:'oldAndNew',ancYd:annualPeriod},
      {target:'oldAndNew',efYd:historicalPeriod,sort:'efdes'},
      {target:'admrul',nw:'1',search:'1'},{target:'admrul',nw:'2',search:'1',prmlYd:historicalPeriod,sort:'efdes'}]:
      [{target:'law',search:lawSearch,ancYd:period},
      {target:'eflaw',search:'1',ancYd:period},{target:'oldAndNew',ancYd:period},
      {target:'admrul',nw:'1',search:'1',prmlYd:period},{target:'admrul',nw:'2',search:'1',prmlYd:period}];
    const lists=await Promise.allSettled(search.map(async params=>{
      const fetchPage=async page=>listVersions(await request('lawSearch.do',{query,display:String(LIST_PAGE_SIZE),sort:'ddes',page:String(page),...params},signal),params.target);
      const first=await fetchPage(1);
      const second=first.total>LIST_PAGE_SIZE?await fetchPage(2).catch(error=>{recordFailure(error);return null;}):null;
      const versions=[...first.versions,...(second?.versions??[])];
      const distinct=new Set(versions.map(v=>v.id+'|'+v.pub+'|'+v.eff));
      return {versions,partial:first.total>distinct.size};
    }));
    for(const list of lists)if(list.status==='rejected')recordFailure(list.reason);
    const valid=lists.flatMap((x,i)=>x.status==='fulfilled'?x.value.versions.filter(v=>v.id&&v.name&&v.pub&&v.pub<=asOf&&
      (includeBaseline||v.pub>=fromYear+'-01-01')&&(v.target==='admrul'||v.eff)&&
      (search[i].search==='2'||compact(v.name).includes(needle)||compact(v.abbreviation).includes(needle))):[]);
    const byVersion=new Map();
    for(const v of valid){
      const key=(v.target==='admrul'?'admrul':'law')+':'+v.id+':'+v.eff;
      const previous=byVersion.get(key);
      byVersion.set(key,previous?{...previous,instrumentId:previous.instrumentId??v.instrumentId,
        changeName:previous.changeName||v.changeName,changeCode:previous.changeCode||v.changeCode,
        targets:[...new Set([...previous.targets,v.target])]}:{...v,targets:[v.target]});
    }
    const score=v=>Number(compact(v.name)===needle||compact(v.abbreviation)===needle)*4+
      Number(changeClass(v.changeName,v.changeCode)!=='amendment')*2+Number(compact(v.name).includes(needle));
    const ordered=[...byVersion.values()].sort((a,b)=>score(b)-score(a)||b.pub.localeCompare(a.pub));
    let versions=ordered;
    if(includeBaseline){
      const active=ordered.filter(v=>!v.eff||v.eff<=asOf);
      const latest=new Map();
      for(const v of active){
        const kind=v.target==='admrul'?'admrul':'law';
        const key=kind+(v.instrumentId?'|instrument:'+v.instrumentId:'|version:'+v.id);
        const previous=latest.get(key);
        if(!previous||(previous.eff??'')<(v.eff??'')||(previous.eff===v.eff&&previous.pub<v.pub))latest.set(key,v);
      }
      const references=[...latest.values()];
      const changes=ordered.filter(v=>inReviewYear(v.pub,v.eff,asOf));
      // Keep room for established references even when numerous changes compete for detail requests.
      versions=[...new Set([...references.slice(0,2),...changes,...references])];
    }
    const selected=versions.slice(0,MAX_VERSIONS).map(v=>({...v,query}));
    const reads=await Promise.allSettled(selected.map(async version=>{
      const rule=version.target==='admrul';
      let original;
      for(const target of version.targets){
        const params=rule?{ID:version.id}:{MST:version.id,...(target==='eflaw'?{efYd:version.eff.replaceAll('-','')}:{})};
        try{
          original=projectLawOriginal(target,version,await request('lawService.do',{target,...params},signal));
          if(!original)throw Error('law_api_version_unverified');
          break;
        }catch(error){recordFailure(error);}
      }
      if(!original)return null;
      let doc=original;
      const comparisonTarget=rule?'admrulOldAndNew':'oldAndNew';
      if(includeComparison&&original.api_change_type!=='enactment'){
        try{
          doc=projectLawComparison(version,original,await request('lawService.do',{target:comparisonTarget,...(rule?{ID:version.id}:{MST:version.id})},signal));
        }catch(error){recordFailure(error);}
      }
      // An upstream error or reflected credential must stay inside the server, even if returned in a document field.
      if(oc.length>=8&&JSON.stringify(doc).includes(oc))throw Error('law_api_reflected_identity');
      return doc;
    }));
    for(const read of reads)if(read.status==='rejected')recordFailure(read.reason);
    const failed=Object.values(failure_types).reduce((total,count)=>total+count,0);
    const docs=reads.flatMap(x=>x.status==='fulfilled'&&x.value?[x.value]:[]);
    const selections=includeBaseline?{
      relatedDocs:docs.filter(d=>d.api_version.effective_on<=asOf),
      changedDocs:docs.filter(d=>d.api_confirmed_change_type&&inReviewYear(d.api_version.published_on,d.api_version.effective_on,asOf)),
    }:{};
    return {docs,...selections,checked:lists.filter(x=>x.status==='fulfilled').length,failed,failure_types,
      partial:failed>0||versions.length>MAX_VERSIONS||includeComparison&&docs.some(d=>d.api_evidence_partial)||
        lists.some(x=>x.status==='fulfilled'&&x.value.partial)};
  }
  return {configured:Boolean(oc),async lookup(term,asOf,signal,fromDate){
    const query=str(term).slice(0,80);
    const cutoff=iso(asOf),start=iso(fromDate);
    if(!oc||!query||!cutoff)return {docs:[],...(includeBaseline?{relatedDocs:[],changedDocs:[]}:{}),
      checked:0,failed:0,partial:false,failure_types:{}};
    const defaultYear=Number(cutoff.slice(0,4))-3;
    const fromYear=start&&start<=cutoff?Math.min(defaultYear,Number(start.slice(0,4))):defaultYear;
    const key=cutoff+'|'+(includeBaseline?'':fromYear)+'|'+query;
    if(!lookups.has(key))lookups.set(key,find(query,cutoff,signal,fromYear));
    return lookups.get(key);
  }};
}
