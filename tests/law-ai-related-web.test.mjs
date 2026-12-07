import assert from 'node:assert/strict';
import test from 'node:test';
import {createQualificationLawWebSearch} from '../worker/law-ai-chat-model.mjs';
import {verifiedRelatedLawWeb,verifyOpenRelatedLawTitle} from '../worker/law-ai-related-web.mjs';

const env={LAW_AI_OPENAI_MODEL:'fixture-model',LAW_AI_OPENAI_API_KEY:'fixture-private-key',LAW_OPENAPI_OC:'fixture-private-oc'};
const input={qualification:'산업안전기사',asOf:'2026-05-06',today:'2026-12-07'};
const evidence='https://www.q-net.or.kr/crf005.do?id=crf00503s02&jmCd=1431';
const evidenceAlias='https://www.q-net.or.kr/crf005.do?jmCd=1431&utm_source=sample&id=crf00503s02#guide';
const relationship='공식 직무 자료의 작업장 안전관리 범위와 관련됩니다.';
const namedOriginal=title=>new URL('/법령/'+title.replace(/\s/gu,''),'https://www.law.go.kr').href;
const row=(title,overrides={})=>({title,original_url:namedOriginal(title),evidence_url:evidenceAlias,relation:relationship,...overrides});
const search=(sources=[],{status='completed',type='search'}={})=>({
  type:'web_search_call',status,action:{type,query:'자격 직무와 관련 법령',sources},
});
const citation=(title,url)=>({type:'url_citation',title,url});
const completed=(results,output=[],annotations=[])=>Response.json({status:'completed',output:[...output,
  {type:'message',content:[{type:'output_text',text:JSON.stringify({results}),annotations}]},
]});

test('the official related-law search retains all nine verified rows from a complete search',async()=>{
  const titles=[
    '산업안전보건법','산업안전보건법 시행령','산업안전보건법 시행규칙','산업안전보건기준에 관한 규칙',
    '중대재해 처벌 등에 관한 법률','중대재해 처벌 등에 관한 법률 시행령',
    '위험물안전관리법','위험물안전관리법 시행규칙','화학물질관리법',
  ];
  const rows=titles.map(title=>row(title));
  let count=0;
  const lookup=createQualificationLawWebSearch({async fetchImpl(endpoint,options){
    count++;
    assert.equal(endpoint,'https://api.openai.com/v1/responses');
    assert.equal(options.headers.Authorization,'Bearer '+env.LAW_AI_OPENAI_API_KEY);
    const request=JSON.parse(options.body);
    assert.equal(request.store,false);
    assert.equal(request.tool_choice,'required');
    assert.deepEqual(request.tools.map(tool=>tool.type),['web_search']);
    assert.deepEqual(JSON.parse(request.input),{qualification:input.qualification,as_of_date:input.asOf,today:input.today,focus:'qualification'});
    assert.ok(request.tools[0].filters.allowed_domains.includes('law.go.kr'));
    assert.ok(request.tools[0].filters.allowed_domains.includes('q-net.or.kr'));
    assert.ok(request.include.includes('web_search_call.action.sources'));
    assert.equal(request.text.format.name,'related_qualification_laws');
    assert.equal(request.text.format.strict,true);
    assert.equal(request.text.format.schema.properties.results.maxItems,undefined);
    assert.deepEqual(request.text.format.schema.properties.results.items.required,['title','original_url','evidence_url','relation']);
    assert.doesNotMatch(options.body,/fixture-private/u);
    return completed(rows,[search([{url:evidence},...rows.map(item=>({url:item.original_url}))])]);
  }});
  const result=await lookup(env,input);
  assert.equal(count,1);
  assert.deepEqual(result,{status:'found',partial:false,results:rows.map(item=>({title:item.title,url:item.original_url,
    evidence_url:evidence,relation:relationship,verification:'official_web'}))});
});

test('the verifier uses exact observed original names and deduplicates direct URL aliases',()=>{
  const standard=row('산업안전보건법');
  const alias={...standard,original_url:'https://law.go.kr/lsInfoP.do?chrClsCd=010202&lsiSeq=299001#main'};
  const decree=row('산업안전보건법 시행령');
  const rule=row('현장 안전점검규정',{original_url:'https://law.go.kr/admRulInfoP.do?admRulSeq=2100000123456'});
  const pinnedRule='https://www.law.go.kr/LSW/admRulInfoP.do?admRulSeq=2100000123456';
  const result=verifiedRelatedLawWeb({value:{results:[standard,alias,decree,rule]},output:[search([
    {url:evidence},{url:standard.original_url},{url:decree.original_url},
  ])],annotations:[citation('산업안전보건법 | 국가법령정보센터','https://www.law.go.kr/LSW/lsInfoP.do?lsiSeq=299001'),
    citation('국가법령정보센터 | 행정규칙 > 현장 안전점검규정',pinnedRule)]});
  assert.deepEqual(result.map(item=>item.title),[standard.title,decree.title,rule.title]);
  assert.equal(result[0].url,standard.original_url);
  assert.equal(result[2].url,pinnedRule);
  assert.equal(result[2].evidence_url,evidence);

  const wrongTitle={...rule,title:'현장안전교육규정'};
  assert.deepEqual(verifiedRelatedLawWeb({value:{results:[wrongTitle]},output:[search([{url:evidence}])],
    annotations:[citation('현장 안전점검규정',pinnedRule)]}),[]);
});

test('an official search is partial when some candidate URLs or relationships cannot be verified',async()=>{
  const trusted=row('산업안전보건법');
  const untrustedEvidence='https://www.q-net.or.kr.example.com/crf005.do?id=crf00503s02';
  const unobservedEvidence='https://www.kosha.or.kr/kosha/data/notice-detail?id=4500';
  const redirect='https://www.moel.go.kr/link.do?url=https://example.com';
  const incorrect=[
    {...trusted,title:'산업안전보건법 시행령'},
    row('위험물안전관리법',{evidence_url:untrustedEvidence}),
    row('화학물질관리법',{evidence_url:unobservedEvidence}),
    row('대기환경보전법',{evidence_url:redirect}),
    row('건설기술진흥법',{original_url:'https://www.law.go.kr/lsSc.do?query=관련법령'}),
    row('소방시설법',{relation:env.LAW_OPENAPI_OC}),
  ];
  const receipt=search([{url:evidence},{url:untrustedEvidence},{url:redirect},
    ...[trusted,...incorrect].map(item=>({url:item.original_url}))]);
  const lookup=createQualificationLawWebSearch({fetchImpl:async()=>completed([trusted,...incorrect],[receipt])});
  const answer=await lookup(env,input);
  assert.equal(answer.status,'found');
  assert.equal(answer.partial,true);
  assert.deepEqual(answer.results.map(item=>item.title),[trusted.title]);
  assert.doesNotMatch(JSON.stringify(answer),/fixture-private|example\.com|lsSc\.do/u);

  const rejected=createQualificationLawWebSearch({fetchImpl:async()=>completed(incorrect,[receipt])});
  assert.deepEqual(await rejected(env,input),{status:'unavailable',results:[],partial:true});
});

test('annotations and open-page receipts alone do not establish a completed search',async()=>{
  const candidate=row('산업안전보건법');
  const sources=[{url:candidate.original_url},{url:evidence}];
  const annotations=[citation('산업안전보건법',candidate.original_url),citation('시험정보',evidence)];
  for(const output of [[],[search(sources,{status:'failed'})],[search(sources,{type:'open_page'})]]){
    assert.deepEqual(verifiedRelatedLawWeb({value:{results:[candidate]},output,annotations}),[]);
    const lookup=createQualificationLawWebSearch({fetchImpl:async()=>completed([candidate],output,annotations)});
    const answer=await lookup(env,input);
    assert.equal(answer.status,'unavailable');
    assert.deepEqual(answer.results,[]);
    assert.equal(answer.partial,true);
  }
  const empty=createQualificationLawWebSearch({fetchImpl:async()=>completed([],[search(sources)])});
  assert.deepEqual(await empty(env,input),{status:'not_found',results:[],partial:false});
});

test('an original without a receipt title can be confirmed by a bounded official HTML lookup',async()=>{
  const stable='https://www.law.go.kr/LSW/lsInfoP.do?lsId=003786';
  const pinned='https://www.law.go.kr/LSW/lsInfoP.do?lsiSeq=299001';
  const exact=row('산업안전보건법',{original_url:'https://law.go.kr/lsInfoP.do?lsId=003786&utm_medium=fixture'});
  const unmatched=[];
  const receipt=search([{url:stable},{url:evidence}]);
  assert.deepEqual(verifiedRelatedLawWeb({value:{results:[exact,exact]},output:[receipt]},{unmatched}),[]);
  assert.deepEqual(unmatched,[{title:exact.title,url:stable,evidence_url:evidence,relation:relationship}]);

  const calls=[];
  const html=title=>new Response(`<html><head><title>국가법령정보센터 &gt; ${title}</title></head></html>`,
    {headers:{'Content-Type':'text/html; charset=utf-8'}});
  const lookup=createQualificationLawWebSearch({
    fetchImpl:async()=>completed([exact],[receipt]),
    officialFetch:async(url,options)=>{
      assert.equal(options.redirect,'manual');
      assert.ok(options.signal instanceof AbortSignal);
      calls.push(url);
      return url===stable?new Response(null,{status:302,headers:{Location:pinned}}):html(exact.title);
    },
  });
  const answer=await lookup(env,input);
  assert.deepEqual(calls,[stable,pinned]);
  assert.deepEqual(answer,{status:'found',results:[{title:exact.title,url:stable,evidence_url:evidence,
    relation:relationship,verification:'official_web'}],partial:false});

  assert.equal(await verifyOpenRelatedLawTitle(stable,exact.title,{fetchImpl:async()=>html('산업안전보건법 시행령')}),false);
  assert.equal(await verifyOpenRelatedLawTitle(stable,exact.title,{fetchImpl:async()=>new Response(null,
    {status:302,headers:{Location:'https://example.org/other-site'}})}),false);
  let rejectedRequests=0;
  const fetchImpl=async()=>{rejectedRequests++;return html(exact.title);};
  assert.equal(await verifyOpenRelatedLawTitle('https://www.law.go.kr/LSW/lsInfoP.do?lsId=3786',exact.title,{fetchImpl}),false);
  assert.equal(await verifyOpenRelatedLawTitle(namedOriginal('산업안전보건법 시행령'),exact.title,{fetchImpl}),false);
  assert.equal(rejectedRequests,0);
});

test('a law named by an observed official source is kept separately when its original cannot be confirmed',async()=>{
  const stable='https://www.law.go.kr/LSW/lsInfoP.do?lsId=003786';
  const receipt=search([{url:stable},{url:evidence}]);
  const rows=[row('산업안전보건법',{original_url:stable}),row('화학물질관리법',{original_url:''}),
    row('업무 안내',{original_url:''}),row('건설기술진흥법',{original_url:'',evidence_url:'https://www.kosha.or.kr/uncited'})];
  const lookup=createQualificationLawWebSearch({fetchImpl:async()=>completed(rows,[receipt]),
    officialFetch:async()=>new Response(null,{status:502})});
  const answer=await lookup(env,input);
  assert.deepEqual(answer,{status:'unavailable',results:[],partial:true,
    unverified:rows.slice(0,2).map(({title})=>({title,evidence_url:evidence,relation:relationship}))});
});
