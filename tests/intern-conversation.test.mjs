import test from 'node:test';
import assert from 'node:assert/strict';
import {createLawChatClient} from '../web/law-ai-chat-client.mjs';
import {createLawChatModel} from '../worker/law-ai-chat-model.mjs';
import {respondToLawChat} from '../worker/law-ai-conversation.mjs';

test('Intern sends law lookup and maintenance requests to separate flows', async () => {
  const qualification = '산업안전기사';
  const title = '산업안전보건법';
  const date = '2026-12-07';
  const now = new Date(`${date}T03:00:00Z`);
  const metadata = {live_official_only: true, catalog_qualifications: [qualification]};
  const runtime = {LAW_AI_OPENAI_API_KEY: 'fixture-no-live-credential', LAW_AI_OPENAI_MODEL: 'fixture-model'};
  const plans = [
    ['lookup_law_original', {query: title, as_of_date: null}],
    ['lookup_qualification_laws', {qualification, as_of_date: null}],
    ['review_exam_standards', {scope: 'qualification', qualification, as_of_date: date}],
  ];
  const calls = [];
  const receipts = [{title, kind: 'law', url: 'https://www.law.go.kr/LSW/lsInfoP.do?lsiSeq=299001'}];
  const plan = createLawChatModel({fetchImpl: async (_url, {body}) => {
    assert.doesNotMatch(body, /fixture-no-live-credential/u);
    const input = JSON.parse(JSON.parse(body).input);
    assert.equal(input.today, date);
    const [name, args] = plans.shift();
    return Response.json({status: 'completed', output: [{type: 'function_call', status: 'completed',
      call_id: 'fixture_call', name, arguments: JSON.stringify(args)}]});
  }});

  const client = createLawChatClient({fetchImpl: async (path, request) => {
    assert.equal(path, '/api/law-ai/chat');
    assert.equal(request.method, 'POST');
    const {message, context, history} = JSON.parse(request.body);
    const reply = await respondToLawChat([], {message, context}, metadata, {
      now, history, chatModel: input => plan(input, runtime),
      lookupLaw: async ({query, asOf}) => {
        calls.push(['original', query, asOf]);
        return {status: 'found', query, reference_date: asOf, results: receipts};
      },
      lookupRelatedLaws: async ({qualification, asOf}) => {
        calls.push(['related', qualification, asOf]);
        return {status: 'found', qualification, reference_date: asOf, results: receipts};
      },
    });
    return Response.json(reply);
  }});

  const original = await client.send('산업안전보건법 원문을 찾아줘');
  const related = await client.send('산업안전기사의 관련 법령을 전부 보여줘');
  const review = await client.send('2026-12-07 기준 산업안전기사 출제기준을 손봐야 할까?');
  assert.deepEqual(calls, [['original', title, date], ['related', qualification, date]]);
  assert.deepEqual(original.law_lookup.results, receipts);
  assert.equal(related.law_lookup.qualification, qualification);
  assert.equal(related.context.last_recommendation_request, null);
  assert.equal(review.intent, 'recommend');
  assert.equal(review.law_lookup, undefined);
  assert.equal(review.context.last_recommendation_request.qualification, qualification);
});
