import type { ReactNode } from 'react';
import './success-mark.css';

/** A tick that draws itself once. The words beside it carry the meaning, so it is silent for a screen reader. */
export default function SuccessMark() {
  return <span className="success-mark" aria-hidden="true"><svg viewBox="0 0 52 52" focusable="false"><circle cx="26" cy="26" r="25" /><path pathLength="1" d="M15.5 27.2l7.2 7.3 14.3-16" /></svg></span>;
}
/** Something the customer or agent did has worked: redeemed, activated, online. */
export function SuccessNote({ children }: { children: ReactNode }) {
  return <p className="feedback feedback-success" role="status"><SuccessMark />{children}</p>;
}
