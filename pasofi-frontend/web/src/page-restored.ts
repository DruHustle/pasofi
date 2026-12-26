import { useEffect } from 'react';

/**
 * Runs when Back brings this page out of the browser's memory. It then looks exactly
 * as it was left, so a button that was opening the sign-in page would stay disabled.
 */
export function usePageRestored(run: () => void) {
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => { if (event.persisted) run(); };
    addEventListener('pageshow', restored);
    return () => removeEventListener('pageshow', restored);
  }, []);
}
