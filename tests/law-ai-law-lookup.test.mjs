import test from 'node:test';
import assert from 'node:assert/strict';
import {lookupLawOriginal} from '../worker/law-ai-law-lookup.mjs';

const today='2026-12-07';
const actorEnv={LAW_OPENAPI_OC:'fixture-oc-judgment-private',LAW_AI_OPENAI_API_KEY:'sk-fixture-private-api-key'};
const title='가상근로법';
const law=(id,name,pub,eff,change='일부개정',instrument='101')=>({법령일련번호:id,법령명한글:name,
  법령ID:instrument,공포일자:pub,시행일자:eff,제개정구분명:change});
const old=law('111111',title,'20160101','20160101','제정');
const recent=law('222222',title,'20260301','20260501');
const scheduled=law('333333',title,'20261101','20270101');
const subordinate=law('555555',title+' 시행령','20260701','20260901','일부개정','102');
const canonical=id=>'https://www.law.go.kr/LSW/lsInfoP.do?lsiSeq='+id;

function setup({laws=[],rules=[],detail=info=>({기본정보:info}),fail=()=>null}={}) {
  const requests=[];
  return {requests,async fetchImpl(value,options) {
    const url=new URL(value),target=url.searchParams.get('target');
    assert.equal(url.origin,'https://www.law.go.kr');
    assert.equal(url.searchParams.get('OC'),actorEnv.LAW_OPENAPI_OC);
    assert.equal(options.redirect,'manual');
    requests.push({path:url.pathname,target,query:url.searchParams.get('query'),
      number:url.searchParams.get('MST')??url.searchParams.get('ID'),referer:options.headers.Referer});
    const failure=fail(url);
    if(failure)return failure;
    if(url.pathname.endsWith('lawSearch.do')){
      if(target==='admrul')return Response.json({AdmRulSearch:{totalCnt:rules.length,admrul:rules}});
      if(target==='oldAndNew')return Response.json({OldAndNewSearch:{totalCnt:laws.length,oldAndNew:laws}});
      return Response.json({LawSearch:{totalCnt:laws.length,law:laws}});
    }
    if(target==='admrul'){
      const row=rules.find(info=>info.행정규칙일련번호===url.searchParams.get('ID'));
      return Response.json({행정규칙:detail(row)});
    }
    const row=laws.find(info=>info.법령일련번호===url.searchParams.get('MST'));
    return Response.json({법령:detail(row)});
  }};
}

test('direct original lookup selects one applicable version and keeps a subordinate enactment separate',async()=>{
  const {requests,fetchImpl}=setup({laws:[old,recent,scheduled,subordinate]});
  const current=await lookupLawOriginal(actorEnv,{query:title,today,siteOrigin:'https://review.example',fetchImpl});
  assert.deepEqual(current,{status:'found',query:title,reference_date:today,results:[
    {title,url:canonical('222222'),published_on:'2026-03-01',effective_on:'2026-05-01',kind:'law'},
  ]});
  const archived=await lookupLawOriginal(actorEnv,{query:title,asOf:'2025-01-01',today,fetchImpl});
  assert.equal(archived.results[0].url,canonical('111111'));
  const future=await lookupLawOriginal(actorEnv,{query:title,asOf:'2027-01-01',today,fetchImpl});
  assert.equal(future.results[0].url,canonical('333333'));
  assert.ok(requests.some(request=>request.referer==='https://review.example/'));
  assert.ok(requests.filter(request=>request.path.endsWith('lawService.do')).every(request=>['law','eflaw'].includes(request.target)));
});

test('an effective repeal does not reveal a superseded edition as the applicable original',async()=>{
  const repeal=law('777777',title,'20261101','20261201','타법폐지');
  const {fetchImpl}=setup({laws:[recent,repeal,subordinate]});
  const after=await lookupLawOriginal(actorEnv,{query:title,today,fetchImpl});
  assert.equal(after.status,'not_found');
  assert.deepEqual(after.results,[]);
  const before=await lookupLawOriginal(actorEnv,{query:title,asOf:'2026-11-30',today,fetchImpl});
  assert.equal(before.results[0].url,canonical('222222'));
});

test('official title aliases and administrative rules keep their canonical links',async()=>{
  const alias='가상고용법';
  const full='가상 고용에 관한 법률';
  const aliased={...law('678123',full,'20230101','20230201','제정'),법령약칭명:alias};
  const {fetchImpl}=setup({laws:[aliased]});
  const result=await lookupLawOriginal(actorEnv,{query:alias,today,fetchImpl});
  assert.equal(result.results[0].title,full);
  const ruleTitle='가상근로 업무 고시';
  const rule={행정규칙일련번호:'2100000123456',행정규칙ID:'1234',행정규칙명:ruleTitle,
    발령일자:'20260701',시행일자:'20260721',제개정구분명:'제정'};
  const rules=setup({rules:[rule]});
  const found=await lookupLawOriginal(actorEnv,{query:ruleTitle,today,fetchImpl:rules.fetchImpl});
  assert.deepEqual(found.results,[{title:ruleTitle,url:'https://www.law.go.kr/LSW/admRulInfoP.do?admRulSeq=2100000123456',
    published_on:'2026-07-01',effective_on:'2026-07-21',kind:'administrative_rule'}]);
});

test('article requests search the statute name and only quote a verifiable original article',async()=>{
  const quote='제60조(연차 유급휴가) 사용자는 근로자에게 휴가를 주어야 한다.';
  const body=(info,amendment)=>({기본정보:info,조문:{조문단위:[
    {조문번호:'60',조문내용:quote,조문변경여부:'Y',조문시행일자:info.시행일자},
  ]},...(amendment?{개정문:{개정문내용:amendment}}:{})});
  const enacted=setup({laws:[old],detail:info=>body(info)});
  const found=await lookupLawOriginal(actorEnv,{query:'「'+title+'」 제60조 원문',today,fetchImpl:enacted.fetchImpl});
  assert.equal(found.results[0].excerpt,quote);
  assert.ok(enacted.requests.filter(request=>request.path.endsWith('lawSearch.do')).every(request=>request.query===title));
  const amended=setup({laws:[recent],detail:info=>body(info,quote+' 다음과 같이 개정한다.')});
  const linkOnly=await lookupLawOriginal(actorEnv,{query:title+' 제60조',today,fetchImpl:amended.fetchImpl});
  assert.equal(linkOnly.results[0].url,canonical('222222'));
  assert.equal(linkOnly.results[0].excerpt,undefined);
  const narrower=await lookupLawOriginal(actorEnv,{query:title+' 제60조 제1항',today,fetchImpl:enacted.fetchImpl});
  assert.equal(narrower.results[0].excerpt,undefined);
});

test('empty, disconnected and failed API responses stay distinct, without echoing credentials',async()=>{
  const notConfigured=await lookupLawOriginal({},{query:title,today,fetchImpl:()=>assert.fail('no request without OC')});
  assert.equal(notConfigured.status,'not_configured');
  const empty=setup();
  assert.equal((await lookupLawOriginal(actorEnv,{query:title,today,fetchImpl:empty.fetchImpl})).status,'not_found');
  const denied=setup({fail:()=>Response.json({result:'사용자 정보 검증에 실패하였습니다.',msg:actorEnv.LAW_OPENAPI_OC})});
  const blocked=await lookupLawOriginal(actorEnv,{query:title,today,fetchImpl:denied.fetchImpl});
  assert.equal(blocked.status,'unavailable');
  assert.equal(blocked.partial,true);
  assert.doesNotMatch(JSON.stringify(blocked),/fixture-oc|사용자 정보/);
  const invalid=await lookupLawOriginal(actorEnv,{query:actorEnv.LAW_AI_OPENAI_API_KEY,today,fetchImpl:()=>assert.fail('never use a credential as query')});
  assert.equal(invalid.query,'');
});

test('verified results survive an incomplete API route while unverified detail stays unavailable',async()=>{
  const partial=setup({laws:[recent],fail:url=>url.searchParams.get('target')==='admrul'?new Response(null,{status:503}):null});
  const found=await lookupLawOriginal(actorEnv,{query:title,today,fetchImpl:partial.fetchImpl});
  assert.equal(found.status,'found');
  assert.equal(found.partial,true);
  const unverifiable=setup({laws:[recent],detail:info=>({기본정보:{...info,공포일자:'20260101'}})});
  const failed=await lookupLawOriginal(actorEnv,{query:title,today,fetchImpl:unverifiable.fetchImpl});
  assert.equal(failed.status,'unavailable');
  assert.deepEqual(failed.results,[]);
});
