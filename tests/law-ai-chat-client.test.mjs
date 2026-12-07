import test from 'node:test';
import assert from 'node:assert/strict';
import {createLawChatClient} from '../web/law-ai-chat-client.mjs';

const response = (context, fields = {}) => ({ok: true, json: async () => ({summary: '검증 응답', context, analysis: null, ...fields})});
const state = {version: 1, as_of_date: '2026-02-11', active_qualification: null,
  last_recommendation_request: {question: '추천', as_of_date: '2026-02-11', qualification: null}};

test('client keeps context across turns and sends the private same-origin chat POST', async () => {
  const calls = [];
  const client = createLawChatClient({fetchImpl: async (path, options) => {calls.push({path, options}); return response(state); }});
  await client.send('2026.02.11 기준 정비할 종목 추천해줘');
  await client.send('첫 번째 종목은 왜 우선이야?');
  assert.equal(JSON.parse(calls[0].options.body).context, null);
  assert.equal(Object.hasOwn(JSON.parse(calls[0].options.body), 'history'), false);
  assert.deepEqual(JSON.parse(calls[1].options.body).context, state);
  assert.deepEqual(JSON.parse(calls[1].options.body).history, [
    {role:'user', text:'2026.02.11 기준 정비할 종목 추천해줘'},
    {role:'assistant', text:'검증 응답'},
  ]);
  assert.equal(calls[1].options.method, 'POST');
  assert.equal(calls[1].options.cache, 'no-store');
  const copied = client.getContext(); copied.as_of_date = '1999-01-01';
  assert.equal(client.getContext().as_of_date, '2026-02-11');
});

test('official history carries the summary and up to three candidate facts without source data', async () => {
  let sent;
  const candidates = Array.from({length:4}, (_,i) => ({qualification:'종목 '+(i+1),reason:'이유 '+(i+1),
    standard_url:'https://example.test/source',standard_quote:'원문 발췌'}));
  const client = createLawChatClient({fetchImpl:async (_path,options)=>{
    sent = JSON.parse(options.body);
    return response(state,{summary:'공식 검토 요약',model_review:{mode:'live_official',recommendations:candidates}});
  }});
  await client.send('정비종목 검토해줘');
  await client.send('첫 번째 이유는?');
  assert.deepEqual(sent.history, [
    {role:'user',text:'정비종목 검토해줘'},
    {role:'assistant',text:'공식 검토 요약\n종목 1 · 이유 1\n종목 2 · 이유 2\n종목 3 · 이유 3'},
  ]);
});

test('history keeps the most recent eight messages within the per-message and total limits', async () => {
  for (const size of [10, 1500]) {
    let sent;
    const client = createLawChatClient({fetchImpl:async (_path,options)=>{
      sent = JSON.parse(options.body);
      return response(state,{summary:sent.message.slice(0, 1) + '답'.repeat(size)});
    }});
    for (let i=1;i<=6;i++) await client.send(String(i) + '문'.repeat(size));
    const count = size < 1200 ? 8 : 5;
    assert.equal(sent.history.length, count);
    assert.equal(sent.history[0].text[0], size < 1200 ? '2' : '3');
    assert.equal(sent.history.at(-1).text[0], '5');
    assert.ok(sent.history.every(({text})=>text.length <= 1200));
    assert.ok(sent.history.reduce((sum,{text})=>sum+text.length,0) <= 6000);
  }
});

test('read-only fallback never includes history in its URL or body', async () => {
  const calls = [];
  const client = createLawChatClient({fetchImpl:async (path,options)=>{
    calls.push({path,options});
    return calls.length === 2 ? {ok:false,status:403} : response(state);
  }});
  await client.send('처음 질문');
  await client.send('이어지는 질문');
  assert.equal(JSON.parse(calls[1].options.body).history.length, 2);
  assert.equal(calls[2].options.method, 'GET');
  assert.equal(calls[2].options.body, undefined);
  const query = new URL(calls[2].path,'https://fixture.invalid').searchParams;
  assert.equal(query.get('message'), '이어지는 질문');
  assert.equal(query.has('history'), false);
  assert.doesNotMatch(decodeURIComponent(calls[2].path), /처음[+ ]질문|검증[+ ]응답/);
});

test('failure preserves previous context for retry and does not expose upstream text', async () => {
  let fails = false;
  const client = createLawChatClient({fetchImpl: async () => fails ? {ok: false, status: 500, text: async () => 'private'} : response(state)});
  await client.send('처음 질문'); fails = true;
  await assert.rejects(client.send('다음 질문'), /대화 응답을 받지 못했습니다/);
  assert.deepEqual(client.getContext(), state);
});

test('clear drops saved history and late responses cannot enter the new conversation', async () => {
  let resolve;
  const calls = [];
  const client = createLawChatClient({fetchImpl: (_path,options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 2) return new Promise(done => { resolve = done; });
    return response(state);
  }});
  await client.send('이전 대화의 첫 질문');
  const old = client.send('이전 대화의 느린 질문');
  client.clear();
  assert.equal(client.getContext(), null);
  await client.send('새 대화의 첫 질문');
  resolve(response(state,{summary:'늦게 도착한 이전 답변'}));
  await assert.rejects(old, {name: 'AbortError'});
  await client.send('새 대화의 다음 질문');
  assert.equal(Object.hasOwn(calls[2], 'history'), false);
  assert.deepEqual(calls[3].history, [
    {role:'user',text:'새 대화의 첫 질문'}, {role:'assistant',text:'검증 응답'},
  ]);
});

test('concurrent sends are bounded and empty or malformed input is rejected', async () => {
  let resolve;
  const client = createLawChatClient({fetchImpl: () => new Promise(done => { resolve = done; })});
  await assert.rejects(client.send(' '));
  const first = client.send('질문');
  await assert.rejects(client.send('다른 질문'), /앞 질문/);
  resolve(response(state)); await first;
  const broken = createLawChatClient({fetchImpl: async () => ({ok:true,json:async()=>[]})});
  await assert.rejects(broken.send('질문'), /응답을 확인/);
});

test('transport and JSON exception details are not displayed to the user', async () => {
  for (const fetchImpl of [async () => {throw new Error('PRIVATE_TRANSPORT_DETAIL');},
    async () => ({ok:true,json:async()=>{throw new SyntaxError('PRIVATE_RESPONSE_DETAIL');}})]) {
    const client = createLawChatClient({fetchImpl});
    await assert.rejects(client.send('질문'), error => !error.message.includes('PRIVATE') && error.message.includes('다시 시도'));
    assert.equal(client.getContext(), null);
  }
});

const catalogKey = 'a'.repeat(64);
const progressFor = (offset,next_offset,fields={}) => ({as_of_date:state.as_of_date,catalog_key:catalogKey,
  offset,next_offset,total:4,done:next_offset===4,...fields});
const evidenceRow = qualification => ({qualification,reason:qualification + ' 근거'});
const legal = (title,id,details={}) => ({title,url:'https://www.law.go.kr/LSW/lsInfoP.do?lsiSeq=' + id,...details});
const agencySource = (title,id) => ({title,url:'https://www.moel.go.kr/example/' + id});
const legalRow = (qualification,...legal_sources) => ({qualification,legal_sources});
const agencyRow = (qualification,...agency_sources) => ({qualification,agency_sources});
const criterion = (id,status,sources=[],page=2) => ({id,title:id,page,status,sources});
const criteriaRow = (qualification,total,items,extraction_partial=false) => {
  const checked=items.filter(item=>item.status!=='unconfirmed').length;
  return {qualification,criteria_review:{total,checked,partial:extraction_partial||checked<total,extraction_partial,items}};
};
const group = (key,recommendations=[],checked=0,total=2,partial=true) => ({key,label:key,
  status:recommendations.length?'found':partial?'insufficient':'checked_no_match',recommendations,coverage:{checked,total,partial}});
const initialReview = (fields={}) => ({mode:'live_official',status:'recommended',progress:progressFor(0,0),
  groups:[group('standard_expiry',[evidenceRow('만료기사')],1,1,false),group('law_change'),group('agency_change')],
  recommendations:[evidenceRow('만료기사')],related:[],scope:{model_configured:true,...fields}});
const batchReview = (offset,next,fields={}) => response({}, {model_review:{mode:'live_official',progress:progressFor(offset,next),
  groups:[group('law_change',[],2,2,false),group('agency_change',[],2,2,false)],...fields}});

test('whole review shows expiry first and resumes the failed cursor with verified groups intact', async () => {
  const calls = [], updates = [];
  let fail = true;
  const notice = {...agencySource('신규 신고 절차 안내',1),url:'https://www.moel.go.kr/example/1?category=work&notice=1&utm_source=mail',publisher:'고용노동부'};
  const firstChange = legal('산업안전보건법',1,{change_type:'partial_amendment',timing:'upcoming',effective_on:'2026-06-01',change_excerpt:'안전 관리 사항 일부를 개정한다.'});
  const secondChange = legal('안전 관리 고시',4,{change_type:'enactment',timing:'effective',effective_on:'2026-02-01'});
  const client = createLawChatClient({fetchImpl:async (path,options)=>{
    const body = JSON.parse(options.body);
    calls.push({path,body,options});
    if (body.message === '이어 질문') return response(state);
    if (path.endsWith('/chat')) return response(state,{summary:'일몰도래를 먼저 확인했어요.',model_review:initialReview()});
    if (body.offset === 0) return batchReview(0,2,{
      groups:[group('law_change',[{...legalRow('만료기사',legal('산업안전보건법',1)),legal_changes:[firstChange]}],1,2),
        group('agency_change',[agencyRow('업무기사',notice)],2,2,false)],
      related:[{...evidenceRow('추가기사'),reason_type:'law_change'}],
      scope:{law_api_errors:2,law_sources_read:3,model_failures:{law_change:1},agency_search_completed:true},
    });
    if (fail) throw Error('UPSTREAM_PRIVATE');
    return batchReview(2,4,{
      groups:[group('law_change',[{...legalRow('만료기사',legal('산업안전보건법',1,{effective_on:'2026-06-01'}),legal('산업안전보건기준에 관한 규칙',2)),
        legal_changes:[legal('산업안전보건법',1,{published_on:'2026-01-30'}),secondChange]},
        legalRow('추가기사',legal('산업안전보건법 시행규칙',3)),{qualification:'변경기사',legal_changes:[secondChange]}],2,2,false),
        group('agency_change',[agencyRow('업무기사',{title:notice.title,url:'https://www.moel.go.kr/example/1?notice=1&category=work#main',
          published_on:'2026-02-01'},agencySource('추가 공지',2))],2,2,false)],
      scope:{law_api_errors:1,law_sources_read:2,model_failures:{law_change:1},legal_change_period:{from:'2025-02-12',through:'2026-02-11'}},
    });
  }});
  const callback = value => updates.push({value,requests:calls.length});
  const partial = await client.send('2026-02-11 전체 종목', {onProgress:callback});
  assert.equal(calls[0].body.progressive,true);
  assert.equal(updates[0].requests,1);
  assert.deepEqual(updates[0].value.model_review.groups[0].recommendations.map(row=>row.qualification),['만료기사']);
  assert.deepEqual(calls.slice(1).map(call=>call.body),[0,2].map(offset=>({as_of_date:state.as_of_date,catalog_key:catalogKey,offset})));
  assert.ok(calls.every(call=>call.options.method==='POST'&&call.options.credentials==='same-origin'));
  assert.equal(partial.model_review.progress.interrupted,true);
  assert.equal(partial.model_review.progress.next_offset,2);
  assert.doesNotMatch(JSON.stringify(partial),/UPSTREAM_PRIVATE/);
  fail = false;
  const final = await client.resume({onProgress:callback});
  assert.deepEqual(calls.slice(1).map(call=>call.body.offset),[0,2,2]);
  assert.equal(final.model_review.progress.done,true);
  assert.deepEqual(final.model_review.groups.map(item=>item.coverage),[
    {checked:1,total:1,partial:false},{checked:3,total:4,partial:true},{checked:4,total:4,partial:false},
  ]);
  assert.deepEqual(final.model_review.recommendations.map(row=>row.qualification),['만료기사']);
  assert.deepEqual(final.model_review.recommendations[0].review_reasons,['standard_expiry']);
  const [firstLaw, secondLaw, changeOnly] = final.model_review.groups[1].recommendations;
  assert.deepEqual(firstLaw.legal_sources.map(source=>source.title),['산업안전보건법','산업안전보건기준에 관한 규칙']);
  assert.equal(firstLaw.legal_sources[0].effective_on,'2026-06-01');
  assert.equal(secondLaw.qualification,'추가기사');
  assert.deepEqual(firstLaw.legal_changes.map(source=>source.title),['산업안전보건법','안전 관리 고시']);
  assert.equal(firstLaw.legal_changes[0].change_excerpt,firstChange.change_excerpt);
  assert.equal(firstLaw.legal_changes[0].published_on,'2026-01-30');
  assert.equal(changeOnly.qualification,'변경기사');
  assert.equal(changeOnly.legal_sources,undefined);
  assert.equal(changeOnly.legal_changes[0].change_type,'enactment');
  const sources = final.model_review.groups[2].recommendations[0].agency_sources;
  assert.deepEqual(sources.map(source=>source.title),['신규 신고 절차 안내','추가 공지']);
  assert.equal(sources[0].publisher,notice.publisher);
  assert.equal(sources[0].published_on,'2026-02-01');
  assert.match(final.summary,/정비 검토 후보 1개.*관련 법령·행정규칙을 2개 종목.*변경사항을 2개 종목.*소관부처 관련 자료를 1개 종목/);
  assert.deepEqual(final.model_review.related,[]);
  assert.equal(final.model_review.scope.law_api_errors,3);
  assert.equal(final.model_review.scope.law_sources_read,5);
  assert.equal(final.model_review.scope.model_failures.law_change,2);
  assert.deepEqual(final.model_review.scope.legal_change_period,{from:'2025-02-12',through:'2026-02-11'});
  await client.send('이어 질문');
  assert.equal(calls.at(-1).body.history.length,2);
  assert.match(calls.at(-1).body.history[1].text,/만료기사 근거.*관련 법령 · 만료기사 · 산업안전보건법.*법령 변경사항 · 만료기사 · 산업안전보건법 · 시행 예정 2026-06-01.*소관부처 자료 · 업무기사 · 신규 신고 절차 안내/s);
  assert.doesNotMatch(calls.at(-1).body.history[1].text,/https:|추가기사 근거|업무기사 근거|안전 관리 사항 일부를 개정한다/);
  assert.equal(Object.hasOwn(calls.at(-1).body,'progressive'),false);
});

test('source-only results report their scope without inventing a maintenance candidate', async () => {
  const client = createLawChatClient({fetchImpl:async path=>{
    if (path.endsWith('/chat')) {
      const review = initialReview();
      review.groups[0] = group('standard_expiry',[],0,0,false);
      review.recommendations = [];
      return response(state,{model_review:review});
    }
    return batchReview(0,4,{groups:[
      group('law_change',[legalRow('법령기사',legal('업무법',1))],1,4),
      group('agency_change',[agencyRow('공고기사',agencySource('업무 공고',1))],1,4),
    ]});
  }});
  const result = await client.send('전체 검토',{onProgress(){}});
  assert.deepEqual(result.model_review.recommendations,[]);
  assert.match(result.summary,/관련 법령·행정규칙을 1개 종목.*소관부처 관련 자료를 1개 종목/);
  assert.doesNotMatch(result.summary,/정비 검토 후보/);
  assert.equal(result.model_review.groups[1].status,'found');
  assert.equal(result.model_review.groups[2].coverage.partial,true);
});

test('criteria merge by qualification and ID, retaining checked results and deduplicating official sources',async()=>{
  const notice={...agencySource('공식 안내',1),url:'https://www.moel.go.kr/example/1?notice=1&utm_source=mail',publisher:'고용노동부'};
  const reopened={title:notice.title,url:'https://www.moel.go.kr/example/1?notice=1#main',published_on:'2026-01-15'};
  const updates=[];
  const client=createLawChatClient({fetchImpl:async(path,options)=>{
    if(path.endsWith('/chat'))return response(state,{model_review:initialReview()});
    const {offset}=JSON.parse(options.body);
    if(offset===0)return batchReview(0,2,{groups:[group('agency_change',[
      criteriaRow('업무기사',3,[criterion('p2-1','found',[notice]),criterion('p2-2','unconfirmed')]),
    ],2,2,false)]});
    return batchReview(2,4,{groups:[group('agency_change',[
      criteriaRow(' 업무 기사 ',3,[criterion('p2-1','found',[reopened]),criterion('p2-2','checked_no_match'),criterion('p3-1','checked_no_match',[],3)]),
      criteriaRow('다른기사',1,[criterion('p2-1','checked_no_match')],true),
    ],2,2,false)]});
  }});
  const result=await client.send('전체 종목',{onProgress:reply=>updates.push(reply)});
  assert.deepEqual(updates[1].model_review.scope.agency_criteria_coverage,{total:3,checked:1,partial:true});
  assert.deepEqual(result.model_review.scope.agency_criteria_coverage,{total:4,checked:4,partial:true});
  const [first,second]=result.model_review.groups.find(item=>item.key==='agency_change').recommendations;
  assert.equal(first.qualification,'업무기사');
  assert.deepEqual(first.criteria_review.items.map(({id,status,page})=>({id,status,page})),[
    {id:'p2-1',status:'found',page:2},{id:'p2-2',status:'checked_no_match',page:2},{id:'p3-1',status:'checked_no_match',page:3},
  ]);
  assert.equal(first.criteria_review.partial,false);
  assert.equal(second.criteria_review.checked,1);
  assert.equal(second.criteria_review.extraction_partial,true);
  assert.deepEqual(second.criteria_review.items[0].sources,[]);
  const [source,...rest]=first.criteria_review.items[0].sources;
  assert.deepEqual(rest,[]);
  assert.equal(source.url,notice.url);
  assert.equal(source.publisher,notice.publisher);
  assert.equal(source.published_on,reopened.published_on);
});

test('a criteria checklist without sources or confirmed searches remains visible without a found status',async()=>{
  const client=createLawChatClient({fetchImpl:async path=>{
    if(path.endsWith('/chat'))return response(state,{model_review:initialReview()});
    return batchReview(0,4,{groups:[{...group('agency_change',[
      criteriaRow('업무기사',2,[criterion('p2-1','unconfirmed')]),
    ],0,4,true),status:'insufficient'}]});
  }});
  const result=await client.send('전체 종목',{onProgress(){}});
  const agency=result.model_review.groups.find(item=>item.key==='agency_change');
  assert.equal(agency.status,'insufficient');
  assert.equal(agency.recommendations[0].criteria_review.items[0].status,'unconfirmed');
  assert.deepEqual(result.model_review.scope.agency_criteria_coverage,{total:2,checked:0,partial:true});
  assert.doesNotMatch(result.summary,/소관부처 관련 자료를/);
});

test('a named criterion cursor resumes at the same qualification and preserves verified items from a timeout',async()=>{
  const qualification='업무기사',requests=[],updates=[];
  const namedProgress=(criteria_offset,next_criteria_offset,next_offset,extra={})=>progressFor(0,next_offset,{
    qualification,criteria_offset,next_criteria_offset,criteria_total:4,total:1,done:next_offset===1,...extra,
  });
  let attemptsAtTwo=0;
  const client=createLawChatClient({fetchImpl:async(path,options)=>{
    if(path.endsWith('/chat'))return response(state,{model_review:{...initialReview(),progress:namedProgress(0,0,0)}});
    const request=JSON.parse(options.body);
    requests.push(request);
    if(request.criteria_offset===0)return batchReview(0,0,{progress:namedProgress(0,2,0),groups:[
      group('law_change',[legalRow(qualification,legal('업무법',1))],1,1,false),
      group('agency_change',[criteriaRow(qualification,4,[criterion('p2-1','found',[agencySource('공식 자료',1)]),
        criterion('p2-2','checked_no_match')])],0,0,false),
    ],scope:{law_sources_read:1}});
    if(++attemptsAtTwo===1)return batchReview(0,0,{progress:namedProgress(2,2,0,{blocked:'batch_timeout',next_limit:3}),groups:[
      group('law_change',[],1,1,true),
      group('agency_change',[criteriaRow(qualification,4,[criterion('p3-1','found',[agencySource('재시도 전에 찾은 공고',2)],3)])],1,1,true),
    ],scope:{law_sources_read:9}});
    return batchReview(0,1,{progress:namedProgress(2,0,1),groups:[
      group('law_change',[],0,0,false),
      group('agency_change',[criteriaRow(qualification,4,[criterion('p3-1','unconfirmed',[],3),criterion('p3-2','checked_no_match',[],3)])],1,1,false),
    ]});
  }});
  const options={onProgress:reply=>updates.push(reply)};
  const paused=await client.send('업무기사의 세부기준 검토',options);
  assert.equal(paused.model_review.progress.blocked,'batch_timeout');
  assert.deepEqual(paused.model_review.scope.agency_criteria_coverage,{total:4,checked:3,partial:true});
  assert.deepEqual(requests.map(request=>[request.offset,request.criteria_offset,request.qualification,request.limit]),[
    [0,0,qualification,undefined],[0,2,qualification,undefined],
  ]);
  const final=await client.resume(options);
  assert.deepEqual(requests.at(-1),{as_of_date:state.as_of_date,catalog_key:catalogKey,offset:0,qualification,criteria_offset:2});
  assert.ok(!updates.some(reply=>reply.model_review.progress.retrying));
  assert.equal(final.model_review.progress.done,true);
  assert.equal(final.model_review.scope.law_sources_read,1);
  assert.deepEqual(final.model_review.groups.find(item=>item.key==='law_change').coverage,{total:1,checked:1,partial:false});
  assert.deepEqual(final.model_review.scope.agency_criteria_coverage,{total:4,checked:4,partial:false});
  assert.deepEqual(final.model_review.groups.find(item=>item.key==='agency_change').recommendations[0].criteria_review.items
    .map(item=>[item.id,item.status,item.sources[0]?.title]),[
    ['p2-1','found','공식 자료'],['p2-2','checked_no_match',undefined],
    ['p3-1','found','재시도 전에 찾은 공고'],['p3-2','checked_no_match',undefined],
  ]);
});

test('an unchanged cursor, a mismatched qualification, and a nonzero cursor in the next batch are rejected',async()=>{
  const qualification='업무기사';
  for(const fields of [
    {qualification,next_criteria_offset:0,next_offset:0,done:false},
    {qualification:'다른기사',next_criteria_offset:1,next_offset:0,done:false},
    {qualification,next_criteria_offset:1,next_offset:4,done:true},
  ]){
    const client=createLawChatClient({fetchImpl:async path=>{
      if(path.endsWith('/chat'))return response(state,{model_review:{...initialReview(),
        progress:progressFor(0,0,{qualification,next_criteria_offset:0})}});
      return batchReview(0,0,{progress:progressFor(0,0,fields)});
    }});
    const result=await client.send('업무기사 검토',{onProgress(){}});
    assert.equal(result.model_review.progress.interrupted,true);
    assert.equal(result.model_review.progress.next_criteria_offset,0);
  }
});

test('pause finishes the active batch before retaining its next cursor', async () => {
  let paused = false, release, active;
  const started = new Promise(resolve=>{active=resolve;});
  const offsets = [];
  const client = createLawChatClient({fetchImpl:async (path,options)=>{
    if (path.endsWith('/chat')) return response(state,{model_review:initialReview()});
    const {offset} = JSON.parse(options.body);
    offsets.push(offset);
    if (offset === 0) return new Promise(resolve=>{
      release=()=>resolve(batchReview(0,2));
      active();
    });
    return batchReview(2,4);
  }});
  const options = {onProgress() {},shouldPause:()=>paused};
  const pending = client.send('전체 종목',options);
  await started;
  paused=true;
  release();
  const result=await pending;
  assert.equal(result.model_review.progress.paused,true);
  assert.deepEqual(offsets,[0]);
  assert.equal(result.model_review.progress.next_offset,2);
  paused=false;
  const final=await client.resume(options);
  assert.deepEqual(offsets,[0,2]);
  assert.equal(final.model_review.progress.done,true);
});

test('a timeout is retried with fewer qualifications from the same offset', async () => {
  const calls=[], updates=[];
  const client=createLawChatClient({fetchImpl:async(path,options)=>{
    if(path.endsWith('/chat'))return response(state,{model_review:initialReview()});
    const {offset,limit=6}=JSON.parse(options.body);
    calls.push([offset,limit]);
    if(offset===0&&limit>1)return batchReview(0,0,{progress:progressFor(0,0,{blocked:'batch_timeout',next_limit:limit===6?3:1}),
      groups:[group('law_change',[],1,4,true),group('agency_change',[],0,4,true)]});
    return batchReview(offset,offset+1,{groups:[group('law_change',[],1,1,false),group('agency_change',[],1,1,false)]});
  }});
  const final=await client.send('전체 종목',{onProgress:result=>updates.push(result)});
  assert.deepEqual(calls,[[0,6],[0,3],[0,1],[1,1],[2,1],[3,1]]);
  assert.equal(updates.filter(result=>result.model_review.progress.retrying).length,2);
  assert.equal(final.model_review.progress.done,true);
  assert.deepEqual(final.model_review.groups.at(-1).coverage,{checked:4,total:4,partial:false});
});

test('blocked receipts stop and an updated catalog restarts without reusing an old offset', async () => {
  const calls = [];
  let batches = 0;
  const newKey = 'b'.repeat(64);
  const client = createLawChatClient({fetchImpl:async (path,options)=>{
    const body=JSON.parse(options.body);
    calls.push({path,body});
    if (path.endsWith('/chat')) return response(state,{model_review:{...initialReview({model_spend_limit:true}),
      progress:batches?progressFor(0,0,{catalog_key:newKey}):progressFor(0,0,{blocked:'spend_limit'})}});
    batches++;
    if (batches === 1) return batchReview(0,0,{progress:progressFor(0,0,{total:0,blocked:'rate_limit'}),
      scope:{law_api_errors:7}});
    if (batches === 2) return batchReview(0,2,{scope:{law_api_errors:1,model_spend_limit:false,model_configured:true}});
    if (batches === 3) return batchReview(2,2,{progress:progressFor(2,2,{total:0,catalog_key:newKey,changed:true}),groups:[]});
    return batchReview(0,4,{progress:progressFor(0,4,{catalog_key:newKey}),scope:{model_spend_limit:false}});
  }});
  const options={onProgress(){}};
  const initial=await client.send('전체 종목',options);
  assert.equal(initial.model_review.progress.blocked,'spend_limit');
  assert.equal(calls.length,1);
  const blocked=await client.resume(options);
  assert.equal(blocked.model_review.progress.blocked,'rate_limit');
  assert.equal(blocked.model_review.progress.total,4);
  assert.equal(calls.length,2);
  const changed=await client.resume(options);
  assert.equal(changed.model_review.progress.changed,true);
  assert.equal(changed.model_review.progress.next_offset,2);
  assert.equal(changed.model_review.scope.law_api_errors,1);
  assert.equal(changed.model_review.scope.model_spend_limit,false);
  const restarted=await client.resume(options);
  assert.equal(restarted.model_review.progress.done,true);
  assert.equal(calls.at(-2).path,'/api/law-ai/chat');
  assert.equal(Object.hasOwn(calls.at(-2).body,'history'),false);
  assert.deepEqual(calls.at(-1).body,{as_of_date:state.as_of_date,catalog_key:newKey,offset:0});
});

test('named one-shot and read-only fallback answers do not trigger continuation requests', async () => {
  const calls=[];
  const client=createLawChatClient({fetchImpl:async (path,options)=>{
    calls.push({path,options});
    if (calls.length===1) return response(state,{qualification:'산업안전기사'});
    if (calls.length===2) return {status:403,ok:false};
    return response(state,{model_review:initialReview()});
  }});
  const onProgress=()=>assert.fail('unexpected progress callback');
  await client.send('산업안전기사 검토',{onProgress});
  await client.send('전체 종목',{onProgress});
  assert.equal(calls.length,3);
  assert.equal(JSON.parse(calls[1].options.body).progressive,true);
  assert.equal(calls[2].options.method,'GET');
  assert.doesNotMatch(calls[2].path,/progressive|catalog_key|history/);
});

test('clearing a review while a batch is pending discards its cursor and any late evidence', async () => {
  let release, signal, notify;
  const started = new Promise(resolve=>{notify=resolve;});
  let lastRequest;
  const client = createLawChatClient({fetchImpl:async (path,options)=>{
    lastRequest=JSON.parse(options.body);
    if (lastRequest.message?.startsWith('새')) return response(state);
    if (path.endsWith('/chat')) return response(state,{model_review:initialReview()});
    return new Promise(resolve=>{
      signal=options.signal;
      release=()=>resolve(batchReview(0,2,{groups:[group('law_change',[evidenceRow('뒤늦은기사')],2,2,false)]}));
      notify();
    });
  }});
  const controller = new AbortController(), updates=[];
  const pending = client.send('전체 검토',{signal:controller.signal,onProgress:response=>updates.push(response)});
  await started;
  assert.equal(signal,controller.signal);
  controller.abort(); client.clear();
  await client.send('새 대화');
  release();
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal(updates.length,1);
  await client.send('새 대화 후속 질문');
  assert.deepEqual(lastRequest.history.map(entry=>entry.text),['새 대화','검증 응답']);
  await assert.rejects(client.resume(),/대화 응답을 확인하지 못했습니다/);
});
