import { useEffect, useState } from 'react';
import { allowsStorefrontReplay, chooseStorefrontReplay, offersStorefrontReplay, replayPreferenceKey } from './storefront-replay';
import './policies.css';
import { hotspotPortal } from './api';
import { OffsiteText, offsiteLink } from './offsite-link';

export const policyVersion = '1.5';
export const policyUpdated = '2 January 2027';
export type PolicyKind = 'terms' | 'privacy';
type PolicySection = { title: string; paragraphs: string[]; escalation?: boolean };

const terms: PolicySection[] = [
  { title: 'Buying, receipts and the price', paragraphs: [
    'The cash service uses PasoFi-authorized agents. Check that sales and your chosen hotspot are available before paying. Choose the published bundle, let the agent scan the code on your screen and pay the exact quoted amount. When the agent confirms the cash, the bundle is added to your own account. Then connect at an available hotspot.',
    'Pay only the displayed cash amount; an agent must not add an undisclosed charge. The recorded price, currency, allowance, validity and start-by date apply to your purchase. A later offer or price change does not alter those recorded terms. Keep your receipt reference. Preview bundles and simulated payments are not live offers.',
  ] },
  { title: 'Paying by card', paragraphs: [
    'Where card payment is offered, Stripe collects and authenticates your card, Apple Pay or Google Pay payment. PasoFi never receives your full card number or security code. You pay the displayed amount in US dollars. Your card issuer may add its own currency conversion or foreign transaction fees, which PasoFi does not receive.',
    'Your bundle is added only after Stripe confirms the payment to PasoFi, which can take a few moments. A completed payment screen alone does not issue a bundle. If the status stays pending, reopen the same order instead of starting a new purchase, and keep the receipt reference.',
  ] },
  { title: 'Data, validity and your devices', paragraphs: [
    'Uploads and downloads both count, including background updates and backups. One GB is 1,000,000,000 bytes. Buying or redeeming a bundle queues access; neither alone confirms that you are online. Start within 30 days of purchase, by the exact deadline on your receipt.',
    'Validity is activated after the network confirms your first connection and runs from its recorded start, including time spent offline. If confirmation arrives late, the recorded start is used, not the report’s arrival time. Your account shows the recorded start and expiry. Usage reports can also arrive after traffic occurs; check the balance and its update status.',
    'Access stops when the available allowance or validity ends. There is no subscription, automatic renewal or automatic extra-data charge. Unused allowance does not automatically roll over, and another purchase does not extend an earlier bundle’s expiry. Each bundle says how many phones can be online at once. Where it says nothing, it is one. A laptop or tablet counts as a phone. They all share the same data and time. Sign in with the same account to use it on another device, and keep your password and vouchers private: whoever has them can use your bundle. Signing out does not end a Wi-Fi connection that is already running.',
  ] },
  { title: 'Availability and fair use', paragraphs: [
    'PasoFi works within participating hotspot coverage. Signal, your device, power, upstream Internet and demand affect speed and availability. A displayed speed limit is a maximum, not a continuous minimum. Report failed connections and interruptions. A free welcome period, where offered, has the duration and limits shown on that welcome screen and is separate from paid access.',
    'Do not use the service for unlawful activity, unauthorized access, malware, network interference or evasion of access and usage controls. We may restrict access when necessary to protect the network, investigate a security incident or comply with law, and explain the reason and review route where lawful and practicable. Making a complaint alone is not a reason to suspend service. Use secure websites and keep account secrets private on public Wi-Fi.',
  ] },
  { title: 'Refunds, failed connections and complaints', paragraphs: [
    'Ask the selling agent or support to review a full cash refund if a bundle has never started and no data has been used. A separate supervisor checks the sale, voucher, account and pending connections before deciding. Redeeming alone does not disqualify otherwise unused access. The access must be safely withdrawable; disputed usage or a pending connection needs review first. A request is not automatic approval, and this policy adds no deadline that removes your legal rights.',
    'We do not normally refund a working, activated bundle simply because you change your mind or have data left. Failed delivery, wrong charges, duplicate payment, access failure, interruptions and disputed usage are investigated on their facts, including started or expired bundles. Give the hotspot, approximate time and receipt reference. We explain the findings and any remedy due. A recorded connection is not by itself proof that every service complaint is unfounded.',
    'Card purchases follow the same review. An approved card refund is returned through Stripe to the original card or wallet for the amount charged and withdraws the corresponding unused access. Your card issuer decides when it appears on your statement, often within 5 to 10 business days. A card dispute opened with your bank withdraws unused access from that purchase while it is open.',
    'An approved full cash refund withdraws the voucher or corresponding allowance. The agent arranges return of the original amount in the original currency and records the cash handed back. Approval is not proof of payout. Check the amount and obtain confirmation. Do not pay again merely because an earlier purchase is still being checked. Never share your password to request a refund.',
    'Call support for a complaint reference, outcome or further review and keep the receipt and replies. If the matter is unresolved or the response is unsatisfactory, you can use the regulator and consumer complaint routes below.',
  ], escalation: true },
  { title: 'Changes and your rights', paragraphs: [
    'New offers apply to new purchases. Material policy changes will be explained through the service with a dated version before they apply where required. Nothing in these terms removes rights or remedies under Zimbabwe law or prevents you from approaching the relevant regulator or a court.',
  ] },
];

const privacy: PolicySection[] = [
  { title: 'Information and purpose', paragraphs: [
    'Onesa operates PasoFi and is responsible for the personal information used by this service. We use account and session identifiers, sign-in and device records, purchases, vouchers, hotspot identifiers, connection times and data counters to provide access, calculate balances, protect accounts and resolve queries. IP addresses are handled for connection security and request controls. Network and hosting providers can also hold operational security records.',
    'When you connect with a bundle, we remember your phone’s Wi-Fi address in scrambled form, together with your bundle and the site, only to bring your own bundle back online by itself and to count how many phones use it at once. It cannot open your account or buy anything. We delete it 30 days after the phone’s last connection. It also stops when you sign out on that phone, when you take your other phones offline, when nobody is signed in with that bundle any more, or when you delete your account. A connection that is running then ends by itself within 24 hours. After you tap Disconnect, the phone does not come back by itself; it stays offline until someone taps Connect on it. PasoFi Wi-Fi has no password: somebody nearby who copies your phone’s address could use your bundle while you are away.',
    'We receive information you choose to send support. An enabled phone-delivery option uses the destination number for that delivery. Staff and agent accounts additionally use contact, authentication and authorized-action records. An ordinary customer account does not require a name or email address. Necessary account and connection processing is required to provide the service; optional uses will be explained separately. Joining the hotspot is not permission for unrelated marketing.',
    'If you allow diagnostic replays, Sentry processes a sample of eligible public browsing sessions in the EU to help us diagnose layout and navigation problems. Replays obscure text and inputs, block media, and end before account, voucher, checkout or staff tools. You can turn recording off from this Privacy page.',
  ] },
  { title: 'Optional AI help chat', paragraphs: [
    'AI chat in Help is optional. Sending a message shares that message and a limited number of earlier chat messages with Onesa AI and its configured model provider to generate a reply. The chat does not receive your PasoFi sign-in session or automatically look up your purchases, balance or connection. Do not send passwords, voucher codes or payment details.',
    'PasoFi keeps the displayed conversation in memory for the current Help visit and does not add a transcript to your account records. Clearing the chat or leaving Help removes it from the screen; this does not itself delete any operational records held by model or hosting providers. Contact support about the provider and data handling for the enabled service. You can use reviewed help articles or WhatsApp instead.',
  ] },
  { title: 'Cookies, browser storage and account security', paragraphs: [
    'Essential cookies keep you signed in and protect sessions. Browser session storage preserves pending purchase requests so you can check an interrupted operation safely. Blocking or clearing these can interrupt account access, and can remove a bundle you bought without signing in. Sign in to keep your purchases. Signing out ends the current session; it does not erase your account, purchases or usage history.',
    'Keep your vouchers and passwords private. We verify a request’s relationship to your account without asking you to disclose those secrets. Access controls and encrypted backups help protect information, but no system can promise absolute security.',
  ] },
  { title: 'Who receives information and where', paragraphs: [
    'Authorized staff and agents receive information needed for their role. The service uses Vercel web hosting and global content delivery, with proxy processing in the United States; Oracle backend hosting in Frankfurt, Germany; and encrypted Backblaze B2 backups in Amsterdam, Netherlands. Information is therefore processed outside Zimbabwe. These are current service locations, not a guarantee that all provider operations are confined to them.',
    'If you pay by card, Stripe processes your card or wallet details, payment authentication and fraud checks under its own privacy policy. PasoFi receives the payment status, amount and payment reference, not your full card number or security code.',
    'If an enabled SMS option is selected, its delivery provider receives the destination and message. Information may also be disclosed where required by law. Contact support about the providers and handling relevant to your request.',
  ] },
  { title: 'How long information is kept', paragraphs: [
    'Account information is needed while your account or purchases remain active. Transaction and usage evidence is kept for accounting, disputes and applicable legal duties. Security records support incident investigation and prevention of reused credentials. Inactive accounts, closed cases and older diagnostic records are reviewed manually to identify information that can safely and lawfully be removed or reduced.',
    'An unresolved case, record dependency or legal need can require longer retention; we record and review the reason. Some audit and transaction evidence must remain unchanged. Protected backups expire through backup rotation, so a change to live records does not immediately remove older copies. Ask support about the categories and retention reason relevant to your account. Session expiry is not a deletion deadline.',
  ] },
  { title: 'Your requests and complaints', paragraphs: [
    'Call +263 715 092 221 to request access, correction, deletion where applicable, or to object or raise a privacy concern. We may need proportionate evidence that the request relates to your account. We explain what can be provided or changed, what must be kept and why. Requests are reviewed manually; signing out does not erase your information.',
    'Keep the request reference and replies. You may also raise a data-protection concern with POTRAZ. These choices do not remove any other applicable rights or remedies.',
  ], escalation: true },
];

function Operator() {
  return <div className="pasofi-policy-operator"><strong>Operated by Onesa</strong><span>3964 98th Crescent Kuwadzana 5</span><span>Support and privacy requests: <a href="tel:+263715092221">+263 715 092 221</a></span><small>Version {policyVersion} · Updated {policyUpdated}</small></div>;
}
const externalPolicyLinks = (kind: PolicyKind) => [
  { href: 'https://www.potraz.gov.zw/?page_id=514', label: 'POTRAZ complaints procedure' },
  { href: 'https://www.potraz.gov.zw/?page_id=987', label: 'Submit a POTRAZ complaint' },
  ...(kind === 'terms' ? [{ href: 'https://cpc.org.zw/', label: 'Consumer Protection Commission' }] : []),
];
function PolicyBody({ kind }: { kind: PolicyKind }) {
  return <>
    <ul className="pasofi-policy-summary">{(kind === 'terms' ? ['Check the published price, data, validity and start-by date before paying.', 'Uploads and downloads count. Each bundle says how many phones can be online at once.', 'Keep your receipt. Cash and card refunds and connection complaints receive a review.'] : ['Account, purchase and connection information provides and protects your service.', 'Some processing takes place outside Zimbabwe. Signing out is not deletion.', 'Call support to request access, correction, deletion where applicable or a privacy review.']).map(item => <li key={item}>{item}</li>)}</ul>
    <div className="pasofi-policy-sections">{(kind === 'terms' ? terms : privacy).map(section => <details key={section.title}><summary>{section.title}</summary><div>{section.paragraphs.map(paragraph => <p key={paragraph}>{paragraph}</p>)}{section.escalation && <p className="pasofi-policy-external">{externalPolicyLinks(kind).map(link => <a key={link.href} href={link.href} {...offsiteLink}>{hotspotPortal ? <OffsiteText>{link.label}</OffsiteText> : `${link.label} (opens a new tab)`}</a>)}</p>}</div></details>)}</div>
  </>;
}

export function PolicyNotice() {
  return <details className="pasofi-policy pasofi-policy-notice"><summary>Service terms, refunds & privacy</summary><div><p>Review the terms before paying, redeeming or connecting. Reading them keeps your current purchase open.</p><Operator/><details className="pasofi-policy-document"><summary>Read service terms and refunds</summary><PolicyBody kind="terms"/></details><details className="pasofi-policy-document"><summary>Read privacy information</summary><PolicyBody kind="privacy"/></details></div></details>;
}

function ReplayPreference() {
  const [allowed, setAllowed] = useState(allowsStorefrontReplay);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === null || event.key === replayPreferenceKey) setAllowed(allowsStorefrontReplay());
    };
    addEventListener('storage', sync);
    return () => removeEventListener('storage', sync);
  }, []);
  return <section className="pasofi-policy-preference" aria-labelledby="replay-preference" data-sentry-block="">
    <h2 id="replay-preference">Diagnostic replays</h2>
    <p id="replay-description">Help us fix layout and navigation issues. PasoFi can record a sample of your visits to public pages, with text and inputs masked.</p>
    <label><input type="checkbox" aria-describedby="replay-description" checked={allowed} onChange={event => setAllowed(chooseStorefrontReplay(event.target.checked))}/> Allow diagnostic replays</label>
  </section>;
}

export default function Policies({ kind }: { kind: PolicyKind }) {
  return <section className="pasofi-policy pasofi-policy-page" aria-labelledby="policy-heading"><header><span className="pasofi-policy-eyebrow">PASOFI INFORMATION</span><h1 id="policy-heading" tabIndex={-1}>{kind === 'terms' ? 'Service terms' : 'Privacy information'}</h1><p>{kind === 'terms' ? 'Clear terms for your purchase and connection.' : 'How your information supports your service.'}</p></header><Operator/>{kind === 'privacy' && offersStorefrontReplay() && <ReplayPreference/>}<PolicyBody kind={kind}/></section>;
}
