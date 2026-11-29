export type HelpSource = { id: string; question: string };
export type HelpMessage = { role: 'user' | 'assistant'; content: string };
export type HelpTurn = {
  id: number; question: string; status: 'pending' | 'complete' | 'failed' | 'cancelled';
  answer?: string; sources?: HelpSource[];
};

export const helpChatLimits = { message: 1000, history: 6, request: 6000, answer: 4000, turns: 8 } as const;
export const characterCount = (value: string) => Array.from(value).length;
export const limitQuestion = (value: string) => Array.from(value).slice(0, helpChatLimits.message).join('');

// Send only completed exchanges. Drop older pairs rather than cutting an answer
// mid-sentence or forwarding a question that was cancelled or never answered.
export function helpChatHistory(turns: HelpTurn[], message: string): HelpMessage[] {
  const history: HelpMessage[] = turns.filter(turn => turn.status === 'complete' && turn.answer)
    .flatMap(turn => [{ role: 'user' as const, content: turn.question }, { role: 'assistant' as const, content: turn.answer! }])
    .slice(-helpChatLimits.history);
  while (history.length && characterCount(message) + history.reduce((total, item) => total + characterCount(item.content), 0) > helpChatLimits.request) {
    history.splice(0, 2);
  }
  return history;
}

export function helpChatAvailability(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid_help_chat_response');
  const data = value as Record<string, unknown>;
  if (data.version !== 1 || typeof data.available !== 'boolean') throw Error('invalid_help_chat_response');
  return data.available;
}

export function helpChatAnswer(value: unknown): { answer: string; sources: HelpSource[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid_help_chat_response');
  const data = value as Record<string, unknown>;
  if (data.version !== 1 || data.mode !== 'ai' || typeof data.answer !== 'string' || !data.answer.trim()
      || characterCount(data.answer) > helpChatLimits.answer) throw Error('invalid_help_chat_response');
  const sources = data.sources ?? [];
  if (!Array.isArray(sources) || sources.length > 3) throw Error('invalid_help_chat_response');
  const ids = new Set<string>();
  const reviewed = sources.map((source: unknown) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw Error('invalid_help_chat_response');
    const item = source as Record<string, unknown>;
    if (typeof item.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(item.id) || ids.has(item.id)
        || typeof item.question !== 'string' || !item.question.trim() || characterCount(item.question) > 200) throw Error('invalid_help_chat_response');
    ids.add(item.id);
    return { id: item.id, question: item.question.trim() };
  });
  return { answer: data.answer.trim(), sources: reviewed };
}
