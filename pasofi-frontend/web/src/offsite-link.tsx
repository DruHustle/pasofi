import type { ReactNode } from 'react';
import { hotspotPortal } from './api';
import './offsite-link.css';

// The hotspot portal usually runs inside the phone's Wi-Fi sign-in sheet. That
// sheet cannot open new tabs, and sites outside the walled garden stay blocked
// until the phone is online. There a link to another site opens in place and
// says when it will work; everywhere else it keeps opening in a new tab.
export const offsiteLink = hotspotPortal
  ? { rel: 'noreferrer' } as const
  : { target: '_blank', rel: 'noopener noreferrer' } as const;

export const onlineOnlyText = 'Works once you’re online';

/** Adds the online-only note to an accessible name on the hotspot portal. */
export const offsiteLabel = (label: string) => hotspotPortal ? `${label} · ${onlineOnlyText}` : label;

/** The link's visible text, with the online-only note beneath it on the hotspot portal. */
export function OffsiteText({ children }: { children: ReactNode }) {
  if (!hotspotPortal) return <span>{children}</span>;
  return <span className="pf-offsite-text"><span>{children}</span><small>{onlineOnlyText}</small></span>;
}
