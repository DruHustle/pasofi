import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError } from './api';
import { characterCount, helpChatAnswer, helpChatAvailability, helpChatHistory, helpChatLimits, limitQuestion, type HelpMessage, type HelpTurn } from './help-chat';
import './help-chat.css';

type FailedQuestion = { id: number; message: string; history: HelpMessage[]; detail: string };
// 'off': the service answered that AI chat is not set up. 'unavailable': the check or the chat failed.
type Availability = 'checking' | 'available' | 'off' | 'unavailable';
const starters = ['How do I use a voucher?', 'When does my bundle time start?'];

export default function HelpChat({ contact }: { contact: ReactNode }) {
  const id = useId(), input = useRef<HTMLTextAreaElement>(null), transcript = useRef<HTMLDivElement>(null);
  const mounted = useRef(false), nextTurn = useRef(0), availabilityGeneration = useRef(0), answerGeneration = useRef(0);
  const availabilityRequest = useRef<AbortController | null>(null), answerRequest = useRef<AbortController | null>(null);
  const activeQuestion = useRef<{ id: number; message: string } | null>(null), followLatest = useRef(true);
  const [availability, setAvailability] = useState<Availability>('checking'), [checked, setChecked] = useState(false);
  const [turns, setTurns] = useState<HelpTurn[]>([]), [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false), [failure, setFailure] = useState<FailedQuestion | null>(null);
  const [notice, setNotice] = useState(''), [retryAt, setRetryAt] = useState(0), [now, setNow] = useState(Date.now());
  const retrySeconds = Math.max(0, Math.ceil((retryAt - now) / 1000));

  async function checkAvailability() {
    const generation = ++availabilityGeneration.current, controller = new AbortController();
    availabilityRequest.current?.abort(); availabilityRequest.current = controller;
    setAvailability('checking');
    const current = () => mounted.current && availabilityGeneration.current === generation && !controller.signal.aborted;
    try {
      const available = helpChatAvailability(await api<unknown>('/api/help/chat/availability', { signal: controller.signal }));
      if (current()) setAvailability(available ? 'available' : 'off');
    } catch { if (current()) setAvailability('unavailable'); }
    finally {
      if (availabilityRequest.current === controller) availabilityRequest.current = null;
      if (current()) setChecked(true);
    }
  }

  useEffect(() => {
    mounted.current = true; void checkAvailability();
    return () => {
      mounted.current = false; availabilityGeneration.current++; answerGeneration.current++;
      availabilityRequest.current?.abort(); answerRequest.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!retryAt) return;
    const update = () => {
      const time = Date.now(); setNow(time);
      if (time >= retryAt) { clearInterval(timer); setRetryAt(0); }
    };
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [retryAt]);
  useLayoutEffect(() => {
    if (followLatest.current && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [turns]);

  function focusInput() { requestAnimationFrame(() => { if (mounted.current) input.current?.focus({ preventScroll: true }); }); }

  async function ask(message: string, previous?: FailedQuestion) {
    if (answerRequest.current || availability !== 'available' || Date.now() < retryAt || !message.trim()
        || characterCount(message) > helpChatLimits.message) return;
    const controller = new AbortController(), generation = ++answerGeneration.current;
    const turnId = previous?.id ?? ++nextTurn.current, history = previous?.history ?? helpChatHistory(turns, message);
    answerRequest.current = controller; activeQuestion.current = { id: turnId, message }; followLatest.current = true;
    setSending(true); setFailure(null); setNotice('');
    setTurns(current => previous
      ? current.map(turn => turn.id === turnId ? { ...turn, status: 'pending' } : turn)
      : [...current, { id: turnId, question: message, status: 'pending' as const }].slice(-helpChatLimits.turns));
    if (!previous) setDraft('');
    focusInput();
    const current = () => mounted.current && answerGeneration.current === generation && !controller.signal.aborted;
    try {
      const response = helpChatAnswer(await api<unknown>('/api/help/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ message, history }),
      }));
      if (current()) setTurns(items => items.map(turn => turn.id === turnId ? { ...turn, ...response, status: 'complete' } : turn));
    } catch (error) {
      if (!current()) return;
      let detail = 'The assistant could not answer right now. You can retry this question or use WhatsApp.';
      if (error instanceof ApiError && error.status === 429) {
        detail = 'Too many questions have been sent. Please wait before trying again.';
        if (error.retryAfterMs) { const time = Date.now(); setNow(time); setRetryAt(time + Math.min(error.retryAfterMs, 300_000)); }
      } else if (error instanceof ApiError && error.code === 'invalid_help_chat_request') {
        detail = 'This question could not be accepted. Try a shorter PasoFi question without private details.';
      } else if (error instanceof ApiError && (error.code === 'help_chat_unavailable' || error.code === 'mobile_api_not_configured')) {
        detail = 'The AI assistant is unavailable right now. The FAQs and WhatsApp are still available.';
        setAvailability('unavailable');
      } else if ((error instanceof Error && error.name === 'AbortError') || (error instanceof ApiError && /timeout|timed_out/.test(error.code))) {
        detail = 'The assistant took too long to respond. You can retry this question or use WhatsApp.';
      } else if (error instanceof Error && error.message === 'invalid_help_chat_response') {
        detail = 'The assistant returned an answer that could not be displayed. Please try again or use WhatsApp.';
      }
      setTurns(items => items.map(turn => turn.id === turnId ? { ...turn, status: 'failed' } : turn));
      setFailure({ id: turnId, message, history, detail });
    } finally {
      if (answerRequest.current === controller) { answerRequest.current = null; activeQuestion.current = null; }
      if (current()) setSending(false);
    }
  }

  function submit(event: FormEvent) { event.preventDefault(); void ask(draft.trim()); }
  function cancel() {
    const question = activeQuestion.current;
    answerGeneration.current++; answerRequest.current?.abort(); answerRequest.current = null; activeQuestion.current = null;
    setSending(false); setFailure(null);
    if (question) {
      setTurns(items => items.map(turn => turn.id === question.id ? { ...turn, status: 'cancelled' } : turn));
      setDraft(question.message);
    }
    setNotice('Answer cancelled. You can edit your question and send it again.'); focusInput();
  }
  function clear() {
    answerGeneration.current++; answerRequest.current?.abort(); answerRequest.current = null; activeQuestion.current = null;
    setTurns([]); setDraft(''); setSending(false); setFailure(null); setNotice('Conversation cleared from this Help screen.'); focusInput();
  }

  // Without AI chat, Help shows only the contact card. It also shows while the first check runs,
  // so the page does not jump from an AI card to the contact card.
  if (turns.length === 0 && (availability === 'off' || (availability === 'checking' && !checked))) {
    return <section className="pasofi-help-chat help-chat-off" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="help-chat-title">Need a hand?</h2>
      <div className="help-chat-contact"><p>Message PasoFi on WhatsApp for help with bundles, vouchers or your account.</p>{contact}</div>
    </section>;
  }

  return <section className="pasofi-help-chat" aria-labelledby={`${id}-title`}>
    <div className="help-chat-header"><div><span className="help-chat-kicker">AI ASSISTANT</span><h2 id={`${id}-title`} className="help-chat-title">Ask PasoFi</h2></div>
      {(turns.length > 0 || draft) && <button type="button" className="help-chat-secondary" onClick={clear}>Clear chat</button>}
    </div>
    <p id={`${id}-scope`} className="help-chat-intro">Ask about PasoFi bundles, vouchers and getting connected. The AI assistant cannot view your account or make purchases. No sign-in is needed.</p>
    <p id={`${id}-privacy`} className="help-chat-privacy">Do not share passwords, payment details or voucher codes. Messages are sent to Onesa AI. This conversation clears when you leave Help.</p>
    {availability === 'checking' && <p role="status" className="help-chat-notice">Checking AI chat availability…</p>}
    {availability === 'unavailable' && <div className="help-chat-notice"><p role="status">AI chat is unavailable right now. You can still use the FAQs or contact PasoFi on WhatsApp.</p><button type="button" className="help-chat-secondary" onClick={() => void checkAvailability()}>Check AI availability</button></div>}
    {turns.length > 0 && <div ref={transcript} className="help-chat-transcript" role="log" aria-label="AI conversation" aria-live="polite" aria-relevant="additions text" tabIndex={0}
      onScroll={event => { const node = event.currentTarget; followLatest.current = node.scrollHeight - node.scrollTop - node.clientHeight < 32; }}>
      <ol>{turns.map(turn => <li key={turn.id}>
        <div className="help-chat-message help-chat-message-user"><strong>You</strong><p>{turn.question}</p></div>
        {turn.status === 'complete' ? <div className="help-chat-message help-chat-message-assistant"><strong>PasoFi AI</strong><p>{turn.answer}</p>
          {!!turn.sources?.length && <div className="help-chat-related"><strong>Related help</strong><ul>{turn.sources.map(source => <li key={source.id}>{source.question}</li>)}</ul></div>}
        </div> : <p className="help-chat-turn-state">{turn.status === 'pending' ? 'Waiting for an answer…' : turn.status === 'cancelled' ? 'Answer cancelled.' : 'Not answered.'}</p>}
      </li>)}</ol>
    </div>}
    {sending && <p role="status" className="help-chat-notice">The AI assistant is answering…</p>}
    {failure && <div className="help-chat-error"><p role="alert">{failure.detail}</p>
      <button type="button" className="help-chat-secondary" disabled={sending || availability !== 'available' || retrySeconds > 0} onClick={() => void ask(failure.message, failure)}>Retry question</button>
    </div>}
    {retrySeconds > 0 && <p className="help-chat-notice" role="status" aria-live="off">Please wait before sending another question. Try again in {retrySeconds} {retrySeconds === 1 ? 'second' : 'seconds'}.</p>}
    {notice && <p role="status" className="help-chat-notice">{notice}</p>}
    {(availability === 'available' || turns.length > 0) && <>
      {turns.length === 0 && <div className="help-chat-starters" aria-label="Suggested questions">{starters.map(question => <button type="button" key={question} className="help-chat-secondary" disabled={sending || retrySeconds > 0} onClick={() => { setDraft(question); focusInput(); }}>{question}</button>)}</div>}
      <form className="help-chat-form" onSubmit={submit}>
        <label htmlFor={`${id}-question`}>Your PasoFi question</label>
        <textarea id={`${id}-question`} ref={input} rows={3} maxLength={2000} value={draft} onChange={event => setDraft(limitQuestion(event.target.value))}
          readOnly={sending} disabled={availability !== 'available'} aria-describedby={`${id}-scope ${id}-privacy ${id}-count`} placeholder="For example, how do I use a voucher?"/>
        <span id={`${id}-count`} className="help-chat-count">{characterCount(draft)} / {helpChatLimits.message} characters</span>
        <div className="help-chat-actions"><button className="help-chat-send" disabled={sending || availability !== 'available' || retrySeconds > 0 || !draft.trim()}>Send question</button>
          {sending && <button type="button" className="help-chat-secondary" onClick={cancel}>Cancel answer</button>}
        </div>
      </form>
    </>}
    <div className="help-chat-contact"><p>For help with your account, contact PasoFi.</p>{contact}</div>
  </section>;
}
