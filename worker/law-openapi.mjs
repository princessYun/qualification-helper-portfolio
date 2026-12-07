// The OC is server-only. Never use returned URLs, log the request URL, or forward an API response/key to the browser.
const BASE='https://www.law.go.kr/DRF/';
const arr=v=>Array.isArray(v)?v:v==null?[]:[v];
const str=v=>typeof v==='string'||typeof v==='number'?String(v).normalize('NFC').trim():'';
const compact=v=>str(v).replace(/\s+/gu,'');
function iso(v){
  const m=str(v).match(/^(20\d{2})-?(\d{2})-?(\d{2})$/u);
  if(!m)return null;
  const s=m.slice(1).join('-'),n=Date.parse(s);
  return Number.isFinite(n)&&new Date(n).toISOString().slice(0,10)===s?s:null;
}
const id=v=>/^\d{1,20}$/u.test(str(v))?str(v):null;
function fields(value,key,depth=0){
  if(!value||typeof value!=='object'||depth>12)return [];
  return Object.entries(value).flatMap(([k,v])=>k===key?arr(v):fields(v,key,depth+1));
}
const lines=v=>Array.isArray(v)?v.flatMap(lines):str(v)?str(v).split(/[\r\n]+/u).map(x=>x.trim()).filter(Boolean):[];
export function projectLawOriginal(target,version,body){
  const rule=target==='admrul';
  const root=body?.[rule?'행정규칙':'법령'];
  if(!root)return null;
  const info=root.기본정보??root.행정규칙기본정보??root;
  const name=str(info.행정규칙명??info.법령명_한글??info['법령명한글']??info.법령명);
  const number=id(info[rule?'행정규칙일련번호':'법령일련번호']??version.id);
  const pub=iso(info[rule?'발령일자':'공포일자']);
  const effective=iso(info.시행일자);
  if(!name||number!==version.id||compact(name)!==compact(version.name)||!pub||pub!==version.pub||!effective||version.eff&&version.eff!==effective)return null;
  const issued=str(info[rule?'발령번호':'공포번호']??version.number);
  const supplement=[...fields(root,'부칙단위'),...fields(root,'부칙')].flatMap(b=>
    iso(b?.부칙공포일자??b?.부칙발령일자)===pub&&(!issued||!str(b.부칙공포번호??b.부칙발령번호)||
     String(Number(issued))===String(Number(b.부칙공포번호??b.부칙발령번호)))?lines(b.부칙내용):[]);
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
  const evidence=[];
  const push=(quote,when,whenText,provision=null)=>{
    if(quote.length>=10&&quote.length<=500&&when&&whenText)evidence.push({quote,published_on:pub,publication_quote:posted,effective_on:when,effective_quote:whenText,provision});
  };
  const phased=add.some(t=>/시행/u.test(t)&&/다만|각\s*호의\s*구분|별도로|달리/u.test(t));
  const ordinaryAdd=add.some(t=>/시\s*행\s*일|날부터\s*시행한다/u.test(t))&&!phased;
  for(const t of add)if(/폐지한다|폐지합니다/u.test(t)&&ordinaryAdd)push(t,effective,yearText,'부칙');
  for(const jo of fields(root,'조문단위')){
    if(!jo||typeof jo!=='object'||str(jo.조문변경여부)!=='Y')continue;
    const when=iso(jo.조문시행일자);
    if(when&&when<pub)continue;
    const label=str(jo.조문번호)?'제'+str(jo.조문번호)+'조'+(str(jo.조문가지번호)&&Number(jo.조문가지번호)>0?'의'+Number(jo.조문가지번호):''):null;
    // A changed article may still contain unchanged paragraphs. Use only amendment text for the exact change.
    const unit=label&&amendment.filter(t=>t.startsWith(label)&&t.length<=500);
    for(const t of unit||[])if(when)push(t,when,'조문시행일자 '+when,label);
  }
  if(ordinaryAdd)for(const t of amendment)
    if(/폐지|신설|삭제|변경|개정|다음과\s*같|추가|통합/u.test(t))push(t,effective,yearText);
  const verified=[...new Map(evidence.map(a=>[a.quote,a])).values()].slice(0,40);
  const officialBody=fields(root,'조문내용').flatMap(lines).slice(0,120);
  const text=[name,posted,yearText,...verified.flatMap(v=>[v.effective_quote,v.quote]),...add,...amendment,...officialBody].join('\n').slice(0,42000);
  const url=rule?'https://www.law.go.kr/LSW/admRulInfoP.do?admRulSeq='+number:'https://www.law.go.kr/LSW/lsInfoP.do?lsiSeq='+number;
  return {kind:'law',source:'law_openapi',url,title:name,pages:[{page:0,text}],attachments:[],api_evidence:verified,
    api_version:{published_on:pub,effective_on:effective,publication_quote:posted,effective_quote:yearText}};
}
export function createLawOpenApi(env,{fetchImpl=globalThis.fetch}={}){
  const oc=typeof env?.LAW_OPENAPI_OC==='string'?env.LAW_OPENAPI_OC.trim():'';
  async function request(path,params,signal){
    const url=BASE+path+'?'+new URLSearchParams({OC:oc,type:'JSON',...params});
    const timed=AbortSignal.any([AbortSignal.timeout(9000),...(signal?[signal]:[])]);
    const r=await fetchImpl(url,{redirect:'manual',signal:timed,headers:{Accept:'application/json'}});
    if(!r.ok||!r.body)throw Error('law_api_request_failed');
    const reader=r.body.getReader(),decoder=new TextDecoder();let n=0,data='';
    try{while(true){const {value,done}=await reader.read();if(done)break;
      n+=value.length;if(n>3000000)throw Error('law_api_response_too_large');data+=decoder.decode(value,{stream:true});
    }}finally{await reader.cancel().catch(()=>{});}
    const body=JSON.parse(data+decoder.decode());
    if(!body||body.result||body.msg)throw Error('law_api_service_rejected');
    return body;
  }
  return {configured:Boolean(oc),async lookup(term,asOf,signal){
    if(!oc)return {docs:[],checked:0,failed:0};
    const query=str(term).slice(0,80);
    const cut=asOf.replaceAll('-',''),from=(Number(asOf.slice(0,4))-3)+'0101';
    const lists=await Promise.allSettled(['eflaw','admrul'].map(async target=>{
      const rule=target==='admrul';
      const root=(await request('lawSearch.do',{target,query,display:'12',sort:'ddes',
        ...(rule?{nw:'2',search:'1',prmlYd:from+'~'+cut}:{search:'1',ancYd:from+'~'+cut})},signal))[rule?'AdmRulSearch':'LawSearch'];
      if(!root)throw Error('law_api_list_shape');
      return arr(root[rule?'admrul':'law']).map(v=>({target,id:id(v?.[rule?'행정규칙일련번호':'법령일련번호']),
        name:str(v?.[rule?'행정규칙명':'법령명한글']??v?.법령명_한글),pub:iso(v?.[rule?'발령일자':'공포일자']),
        eff:iso(v?.시행일자),number:str(v?.[rule?'발령번호':'공포번호'])})).filter(v=>v.id&&v.name&&v.pub&&v.pub<=asOf&&(rule||v.eff)&&compact(v.name).includes(compact(query))).slice(0,2);
    }));
    const versions=lists.flatMap(x=>x.status==='fulfilled'?x.value:[]);
    const reads=await Promise.allSettled(versions.map(async v=>{
      const params=v.target==='admrul'?{ID:v.id}:{MST:v.id,...(v.eff?{efYd:v.eff.replaceAll('-','')}:{})};
      const doc=projectLawOriginal(v.target,v,await request('lawService.do',{target:v.target,...params},signal));
      if(!doc)throw Error('law_api_version_unverified');
      return doc;
    }));
    return {docs:reads.flatMap(x=>x.status==='fulfilled'?[x.value]:[]),checked:lists.filter(x=>x.status==='fulfilled').length,
      failed:[...lists,...reads].filter(x=>x.status==='rejected').length};
  }};
}

