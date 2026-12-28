import type { ReactNode } from 'react';
import './success-mark.css';

/** A tick that draws itself once. The words beside it carry the meaning, so it is silent for a screen reader. */
export default function SuccessMark() {
  return <span className="success-mark" aria-hidden="true"><svg viewBox="0 0 52 52" focusable="false"><circle cx="26" cy="26" r="25" /><path pathLength="1" d="M15.5 27.2l7.2 7.3 14.3-16" /></svg></span>;
}
/** A red cross that draws itself once, for something the service refused. Never for a request without an answer: it may have worked. */
export function FailureMark() {
  return <span className="success-mark failure-mark" aria-hidden="true"><svg viewBox="0 0 52 52" focusable="false"><circle cx="26" cy="26" r="25" /><path pathLength="1" d="M17.5 17.5l17 17" /><path pathLength="1" d="M34.5 17.5l-17 17" /></svg></span>;
}
/** Something the customer or agent did has worked: redeemed, activated, online. */
export function SuccessNote({ children }: { children: ReactNode }) {
  return <p className="feedback feedback-success" role="status"><SuccessMark />{children}</p>;
}
