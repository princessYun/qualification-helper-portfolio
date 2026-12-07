import test from 'node:test';
import assert from 'node:assert/strict';
import {parseStandardLookup,recognizeQualificationLookup,recognizeStandardLookup} from '../worker/law-ai-catalog-question.mjs';

const today='2026-12-07';
const qualifications=['정보처리기사','정보처리산업기사','산업안전기사','건설 산업안전기사','자동차정비기사'];
const parse=(message,context,known=qualifications)=>parseStandardLookup(message,known,{today,context});

test('the exact chat request takes the latest route with or without a stored qualification list',()=>{
  const question='정보처리기사 제일 최근 출제기준 보여줘';
  const expected={intent:'standard_lookup',kind:'standards',source:'qnet',qualification:'정보처리기사',
    mode:'latest',as_of_date:null};
  const context={active_qualification:'산업안전기사',as_of_date:'2025-03-04'};
  assert.equal(recognizeQualificationLookup(question),true);
  assert.equal(recognizeStandardLookup(question),true);
  assert.deepEqual(parse(question,context),{...expected,catalog_match:true});
  assert.deepEqual(parse(question,context,[]),{...expected,catalog_match:false});
});

test('spacing and full-width forms resolve canonically, without swallowing a second qualification',()=>{
  assert.equal(parse('정보 처리 기사에 대한 2026. 5. 6. 출제기준 확인').qualification,'정보처리기사');
  assert.equal(parse('건설 산업안전기사 최신 출제기준').qualification,'건설 산업안전기사');
  assert.equal(parse('자동차정비기사 출제기준 PDF').qualification,'자동차정비기사');
  assert.equal(parse('３Ｄ 프린터운용 기능사 출제 기준을 보여줘',undefined,['3D프린터운용기능사']).qualification,'3D프린터운용기능사');
  assert.equal(parse('건설 산업안전기사랑 산업안전기사 출제기준').error,'ambiguous_qualification');
  assert.equal(parse('정보처리기사랑 가나다산업기사 출제기준').error,'ambiguous_qualification');
  assert.equal(parse('가상정보기사 최신 출제기준',undefined,['정보기사']).qualification,'가상정보기사');
});

test('the appropriate official site follows the subject of the request and explicit source cues',()=>{
  const examples=[
    ['정보처리기사 정보 알려줘','qualification','both'],
    ['정보처리기사 시험 정보 알려줘','qualification','both'],
    ['큐넷에서 정보처리기사 상세정보 보여줘','qualification','qnet'],
    ['정보처리기사 시험일정 보여줘','schedule','qnet'],
    ['정보처리기사 응시자격 알려줘','requirements','qnet'],
    ['정보처리기사 응시료 얼마야?','fee','qnet'],
    ['정보처리기사의 필기 과목이 뭐야','subjects','qnet'],
    ['검정형 정보처리기사 출제기준','standards','qnet'],
    ['과정평가형 정보처리산업기사 시험과목','subjects','cqnet'],
    ['씨큐넷에서 정보처리산업기사 편성기준 알려줘','course_standards','cqnet'],
    ['C-Q-Net에서 정보처리산업기사 편성 기준 찾아줘','course_standards','cqnet'],
    ['정보처리기사 시험 정보 큐넷이랑 씨큐넷에서 찾아줘','qualification','both'],
  ];
  for(const [message,kind,source] of examples){
    for(const known of [qualifications,[]]){
      const result=parse(message,undefined,known);
      assert.equal(result?.kind,kind,message);
      assert.equal(result.source,source,message);
      assert.equal(result.qualification,message.includes('산업기사')?'정보처리산업기사':'정보처리기사',message);
      assert.equal(result.catalog_match,known.length>0,message);
      assert.equal(result.error,undefined,message);
    }
  }
});

test('direct current, explicit date, relative date, and future or archived requests keep their dates',()=>{
  const question='정보처리기사 출제기준 보여줘';
  const review={active_qualification:'산업안전기사',as_of_date:'2023-12-22'};
  for(const [prefix,expected] of [
    ['현재 적용되는 ',today],['오늘 ',today],['그저께 ','2026-12-05'],
    ['2026년 5월 6일 기준 ','2026-05-06'],['20260506 기준 ','2026-05-06'],['2027/5/6 기준 ','2027-05-06'],
  ]){
    assert.deepEqual([parse(prefix+question,review).mode,parse(prefix+question,review).as_of_date],['active',expected]);
  }
  assert.equal(parse(question,review).as_of_date,today);
  assert.equal(parse('정보처리기사 최신 출제기준',review).as_of_date,null);
  assert.equal(parse('2026-05-06 기준 정보처리기사 출제기준 보여줘',review,[]).qualification,'정보처리기사');
});

test('date-only follow-ups reuse a known catalog subject and source while current uses KST today',()=>{
  const last_standard_lookup={qualification:'정보처리산업기사',source:'cqnet',kind:'course_standards',
    mode:'active',as_of_date:'2026-05-02'};
  const context={active_qualification:'산업안전기사',as_of_date:'2025-06-02',last_standard_lookup};
  const dated=parse('2026-05-06 기준은?',context);
  assert.equal(dated.qualification,'정보처리산업기사');
  assert.equal(dated.source,'cqnet');
  assert.equal(dated.as_of_date,'2026-05-06');
  assert.equal(parse('5월 6일 기준은?',context).as_of_date,'2026-05-06');
  // The active qualification is the prior review subject here, so a catalog follow-up keeps the lookup subject.
  const current=parse('그럼 지금 적용 중인 출제기준은?',context);
  assert.equal(current.qualification,'정보처리산업기사');
  assert.equal(current.as_of_date,today);
  assert.equal(parse('그 날짜 기준은?',context).as_of_date,'2026-05-02');
  assert.equal(parse('그럼 최신판 보여줘',context).as_of_date,null);
  assert.equal(parse('산업안전기사 최신 출제기준',context).source,'qnet');
  assert.deepEqual([parse('그럼 지금 적용 중인 출제기준은?',context,[]).qualification,
    parse('그럼 지금 적용 중인 출제기준은?',context,[]).catalog_match],['정보처리산업기사',false]);
  assert.equal(parse('2026-05-06 기준은?',{as_of_date:'2026-01-01',active_qualification:'산업안전기사'}),null);
  assert.equal(parse('지금 서울 날씨 알려줘',context),null);
});

test('schedule requests can specify an official calendar year without a day',()=>{
  assert.equal(parse('2027년 정보처리기사 시험일정 알려줘').requested_year,2027);
  assert.equal(parse('2027년 정보처리기사 시험일정 알려줘',undefined,[]).qualification,'정보처리기사');
  assert.equal(parse('내년 정보처리기사 원서 접수 일정').requested_year,2027);
  assert.equal(parse('2026년과 2027년 정보처리기사 시험일정').error,'multiple_dates');
});

test('ambiguous dates and missing subjects trigger factual clarification before lookup',()=>{
  const subject='정보처리기사 출제기준';
  assert.equal(parse('2026년 기준 '+subject).error,'incomplete_date');
  assert.equal(parse('5월 6일 기준 '+subject).error,'missing_year');
  assert.equal(parse('2026-02-29 기준 '+subject).error,'invalid_date');
  assert.equal(parse('2026-02-03과 2026-02-04 기준 '+subject).error,'multiple_dates');
  assert.equal(parse('현재 적용되는 가장 최근 '+subject).error,'conflicting_mode');
  assert.equal(parse('2026-05-06 최신 '+subject).error,'conflicting_mode');
  assert.equal(parse('출제기준 열어줘').error,'missing_qualification');
  assert.equal(parse('가상업무 출제기준 열어줘').error,'unknown_qualification');
});

test('maintenance, legal impact, writing, and unrelated information stay out of local lookup',()=>{
  for(const message of [
    '정보처리기사 출제기준을 정비해야 할까?',
    '정보처리기사 출제기준 변경사항을 분석해줘',
    '정보처리기사 출제기준에 해당 법령 반영됐어?',
    '정보처리기사 시험정보로 에세이 써줘',
    '출제기준이란 무엇이야?',
    '정보처리기사 공부 방법을 알려줘',
    '경제 정보 알려줘',
  ]){
    assert.equal(recognizeQualificationLookup(message),false,message);
    assert.equal(parse(message),null,message);
  }
});
