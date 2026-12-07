/** 화면과 분석 API 사이의 대화 전달 계층. 대화는 페이지 메모리에만 보관한다. */
export function createLawChatClient({fetchImpl = globalThis.fetch} = {}) {
  let context = null, generation = 0, pending = null;
  return {
    getContext() { return context ? structuredClone(context) : null; },
    clear() { context = null; pending = null; generation++; },
    async send(message, {signal} = {}) {
      if (typeof message !== 'string' || !message.trim() || message.length > 2000) {
        throw new Error('질문을 1~2,000자로 입력해 주세요.');
      }
      if (pending !== null) throw new Error('앞 질문의 답변을 기다려 주세요.');
      const token = {}, started = generation;
      pending = token;
      // 마지막 요청만 다음 질문과 보낸다. 이전 답변의 근거·순위 자체는 전송하지 않는다.
      const parameters = new URLSearchParams({message: message.trim()});
      if (context) parameters.set('context', JSON.stringify(context));
      try {
        const options = {cache: 'no-store', credentials: 'same-origin', signal};
        let response = await fetchImpl('/api/law-ai/chat', {
          ...options, method:'POST', headers:{Accept:'application/json','Content-Type':'application/json'},
          body:JSON.stringify({message:message.trim(),context}),
        });
        // Guest views are read-only; GET can never trigger a paid model call.
        if (response.status === 403 || response.status === 405) response = await fetchImpl('/api/law-ai/chat?' + parameters, {
          ...options, method:'GET', headers:{Accept:'application/json'},
        });
        if (!response.ok) {
          throw new Error([401, 403].includes(response.status) ? '입장 상태를 확인한 뒤 다시 시도해 주세요.' :
            '대화 응답을 받지 못했습니다. 다시 시도해 주세요.');
        }
        const result = await response.json();
        if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.summary !== 'string'
          || !result.context || typeof result.context !== 'object' || Array.isArray(result.context)
          || !Object.hasOwn(result, 'analysis')) throw new Error('대화 응답을 확인하지 못했습니다. 다시 시도해 주세요.');
        if (started !== generation) {
          const error = new Error('새 대화가 시작되었습니다.'); error.name = 'AbortError'; throw error;
        }
        context = structuredClone(result.context);
        return result;
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        const messages = new Set(['입장 상태를 확인한 뒤 다시 시도해 주세요.',
          '대화 응답을 받지 못했습니다. 다시 시도해 주세요.', '대화 응답을 확인하지 못했습니다. 다시 시도해 주세요.']);
        throw new Error(messages.has(error?.message) ? error.message : '대화 응답을 받지 못했습니다. 다시 시도해 주세요.');
      } finally {
        if (pending === token) pending = null;
      }
    },
  };
}

