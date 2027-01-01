import { useEffect, useRef } from 'react';
import { useSignInText } from './staff-session';

/** The answer to a button, right beside it. It takes the focus, so a phone shows it as well. */
export default function ActionResult({ text }: { text: string }) {
  const line = useRef<HTMLParagraphElement>(null), shown = useSignInText(text);
  useEffect(() => {
    // The sign-in check puts its own button in focus at the top of the page; that is the next step then.
    if (text && !document.activeElement?.closest('.reauth-bar')) line.current?.focus();
  }, [text]);
  return text ? <p ref={line} tabIndex={-1} className="feedback" role="status">{shown}</p> : null;
}
