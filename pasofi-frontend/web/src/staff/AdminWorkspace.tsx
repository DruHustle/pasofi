import ActionResult from './ActionResult';
import CashDay from './CashDay';
import CashRefunds from './CashRefunds';
import CashShifts, { type Shift } from './CashShifts';
import EcoCashChecks from './EcoCashChecks';
import FindPurchase from './FindPurchase';
import AgentOnboarding from './AgentOnboarding';
import StaffAccessRequests from './StaffAccessRequests';
import { Fragment, lazy, Suspense, useEffect, useRef, useState } from 'react';
import { api, ApiError, readPatiently } from '../api';
import { allowanceContractVersion } from '../allowance-contract';
import { useKeepAsking } from '../keep-asking';
import { bundleLabel, forgottenShift, pricedBundle, shortDay, siteStatus } from './labels';
import NetworkReviews from './NetworkReviews';
import PaidInvoices from './PaidInvoices';
import HotspotConnections from './HotspotConnections';
import SalesHistory from './SalesHistory';
import SalesLocationStatus from './SalesLocationStatus';
import PrinterCenter from './PrinterCenter';
import StockForm, { type Stock, stockRequestWaits } from './StockForm';
import VoucherCards from './VoucherCards';
import { failedMessage, isFirstTry, signInCheckMessage, staffSessionEnded, stoppedBySignInCheck, useReturnedForm, useStaffTab, verifyStaff } from './staff-session';
import { nativeReceiptRoute } from './receipt-printing';
import { type Capabilities, type Product, type Site, type Staff, bundleTerms, cashListUrl, finishMutation, messageFor, money, mutationIntent, staffDate } from '../business';
import { type PhoneTerms, mostPhones, termsWithPhones } from './phones';
const RouterFleet = lazy(() => import('./RouterFleet'));

/** A bundle version as administrators see it. Only a newer service says how many phones may use it at once. */
type Version = Product & PhoneTerms & { published: boolean };

type Access = Pick<Staff, 'status' | 'role' | 'siteIds'>;
type Audit = { id: string; actorStaffId: string | null; targetStaffId: string; action: string; reason: string; createdAt: string; newVersion: number; before?: Access | null; after?: Access | null };
const roleNames = { admin: 'Administrator', agent: 'Agent', support: 'Support' } as const;
/** One entry of the access history in words, such as "Farai Admin disabled Rudo Agent". */
function accessEntry({ actorStaffId, targetStaffId, action, before, after }: Audit, name: (id: string) => string) {
  const target = name(targetStaffId);
  // Setting the first administrator up and choosing a new password are done without another person.
  if (!actorStaffId) return action === 'bootstrap' ? `${target} was set up as the first administrator` : action === 'password_reset' ? `${target} set a new password` : `${capitalized(action.replace(/_/g, ' '))}: ${target}`;
  const what = action === 'revoke_sessions' ? actorStaffId === targetStaffId ? 'signed out on all devices' : `signed out ${target} on all devices`
    : action === 'mfa_recovery' ? `started authenticator recovery for ${target}`
    : action === 'decision' && after ? `${after.status === 'approved' && before?.status === 'approved' ? 'updated the access of' : after.status} ${target}` : `${action.replace(/_/g, ' ')}: ${target}`;
  return `${name(actorStaffId)} ${what}`;
}
/** The role and the sites an approval changed. Only support works at chosen sites. */
function accessChanges({ action, before, after }: Audit, siteName: (id: string) => string) {
  if (action !== 'decision' || after?.status !== 'approved' || !after.role) return '';
  const newSites = after.role === 'support' && (before?.role !== 'support' || [...before.siteIds].sort().join() !== [...after.siteIds].sort().join());
  return [before?.role !== after.role && `Role: ${roleNames[after.role]}${before?.role ? `, before: ${roleNames[before.role]}` : ''}`,
    newSites && `Sites: ${after.siteIds.map(siteName).join(', ') || 'none'}`].filter(Boolean).join(' · ');
}
type SetupSection = 'people' | 'sites' | 'catalogue' | 'inventory';
const sectionNames: Record<SetupSection, string> = { people: 'Team', sites: 'Sites', catalogue: 'Bundles', inventory: 'Agent stock' };
const tabLabels = {
  overview: 'Overview',
  sales: 'Sales',
  cash: 'Cash and refunds',
  ecocash: 'EcoCash payments',
  inventory: 'Agent stock',
  cards: 'Voucher cards',
  catalogue: 'Bundles',
  sites: 'Sites',
  printers: 'Printers',
  people: 'Team',
  routers: 'Routers',
  network: 'Wi-Fi sessions',
} as const;
type AdminTab = keyof typeof tabLabels;
const tabPurpose: Record<AdminTab, string> = {
  overview: 'What needs your attention, and what customers can buy right now.',
  sales: 'Agents’ cash sales with their receipts. Paid invoices also lists what customers paid online.',
  cash: 'Refunds to decide, and the agents’ cash shifts.',
  ecocash: 'Check customers’ EcoCash payments against the account’s own history, and compare the daily totals.',
  inventory: 'Give agents voucher stock to sell and see what each agent holds.',
  cards: 'Print A4 sheets of voucher cards. Each card stays inactive until an agent scans it and records the cash.',
  catalogue: 'Bundle prices and terms, and which bundles are on sale.',
  sites: 'Open or pause new sales at each site, or add a site.',
  printers: 'Receipt printers at each site and their print history.',
  people: 'Access requests, roles and sites for your team, and their access history.',
  routers: 'Site routers and their configuration changes.',
  network: 'Customer Wi-Fi sessions that need a review, and live hotspot connections.',
};
const phoneNumbers = Array.from({ length: mostPhones }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>);
const capitalized = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
// Grouped by the owner's jobs: selling every day, setting the business up, and the network.
const tabGroups: { name: string | null; tabs: AdminTab[] }[] = [
  { name: null, tabs: ['overview'] },
  { name: 'Selling', tabs: ['sales', 'cash', 'ecocash', 'inventory', 'cards'] },
  { name: 'Setup', tabs: ['catalogue', 'sites', 'printers', 'people'] },
  { name: 'Network', tabs: ['routers', 'network'] },
];
// These pages show data from this workspace's own load(); their Refresh reloads it.
const loadedPages = new Set<AdminTab>(['overview', 'inventory', 'catalogue', 'sites', 'printers', 'people']);
// Fifty people a page. Beyond this many pages the team list offers the rest itself.
const teamPages = 20;
type TeamPage = { users: Staff[]; nextCursor: string | null };
/** A decision saved in the meantime is newer than a page that was asked for before it. */
function withPage(team: Staff[], page: Staff[]) {
  const all = new Map(team.map(user => [user.staffId, user]));
  for (const user of page) if ((all.get(user.staffId)?.version ?? 0) <= user.version) all.set(user.staffId, user);
  return [...all.values()];
}
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

// What waits for the administrator outside the setup lists. A list may hold more than its first page.
type Waiting = { ecocash: number; refunds: number; approvedRefunds: number; moreRefunds: boolean; requests: number; codeNeeded: boolean; blocked: number; moreBlocked: boolean; /** One of them is still online with another phone. */ partlyOnline: boolean; shifts: Shift[]; failed: string[] };
async function readWaiting(demo: boolean, ecocash: boolean): Promise<Waiting> {
  const failed: string[] = []; let codeNeeded = false;
  const read = async <T,>(name: string, path: string, none: T) => {
    try { return await api<T>(path); }
    catch (error) {
      const code = error instanceof ApiError ? error.code : '';
      if (code === 'staff_code_required') codeNeeded = true; else if (code !== 'commerce_disabled') failed.push(name);
      return none;
    }
  };
  const [refunds, shifts, reviews, access, payments] = await Promise.all([
    read<{ refunds: { state: string }[]; nextCursor?: string | null }>('Refunds', cashListUrl('/api/staff/cash-refunds', true, null), { refunds: [] }),
    read<{ shifts: Shift[] }>('Cash shifts', cashListUrl('/api/staff/cash-shifts', true, null), { shifts: [] }),
    read<{ reviews: { customerId: string; otherPhonesOnline?: number }[]; hasMore: boolean }>('Wi-Fi sessions', '/api/admin/network/reviews', { reviews: [], hasMore: false }),
    demo ? { requests: [] } : read<{ requests: { status: string }[] }>('Access requests', '/api/staff/administration', { requests: [] }),
    ecocash ? read<{ waitingCount: number }>('EcoCash payments', '/api/staff/ecocash-payments?view=waiting&limit=1', { waitingCount: 0 }) : { waitingCount: 0 },
  ]);
  return {
    ecocash: payments.waitingCount, moreRefunds: !!refunds.nextCursor, refunds: refunds.refunds.filter(refund => refund.state === 'requested').length,
    approvedRefunds: refunds.refunds.filter(refund => refund.state === 'approved' || refund.state === 'paying').length,
    requests: access.requests.filter(request => request.status === 'pending').length, codeNeeded,
    blocked: new Set(reviews.reviews.map(review => review.customerId)).size, moreBlocked: reviews.hasMore, partlyOnline: reviews.reviews.some(review => !!review.otherPhonesOnline), shifts: shifts.shifts.filter(forgottenShift), failed,
  };
}

function AdminOverview({ users, morePeople, sites, products, stock, failures, waiting, savedStock, capabilities, busy, open, review, retry, askForCode }: {
  users: Staff[]; morePeople: boolean; sites: Site[]; products: Version[]; stock: Stock[];
  failures: Partial<Record<SetupSection, string>>; waiting: Waiting | null; savedStock: boolean; capabilities: Capabilities | null; busy: boolean;
  open: (tab: AdminTab) => void; review: (user: Staff) => void; retry: () => void; askForCode: () => void;
}) {
  const pending = users.filter(user => user.status === 'pending');
  const drafts = products.filter(product => !product.published).length;
  const paused = sites.filter(site => site.kind !== 'online' && site.enabled === false);
  const agents = users.filter(user => user.status === 'approved' && user.role === 'agent');
  const withoutStock = agents.filter(agent => !stock.some(item => item.agentId === agent.staffId && item.quantity > 0)).length;
  const items: { key: string; text: string; tab: AdminTab; action: string; user?: Staff }[] = [];
  // Customers first, then money, then people.
  if (waiting?.blocked) items.push({ key: 'blocked', text: `${waiting.blocked}${waiting.moreBlocked ? '+' : ''} ${waiting.blocked === 1 && !waiting.moreBlocked ? 'customer' : 'customers'} ${waiting.partlyOnline ? 'to review' : 'cannot connect'}`, tab: 'network', action: 'Review sessions' });
  if (waiting?.ecocash) items.push({ key: 'ecocash', text: `${plural(waiting.ecocash, 'EcoCash payment')} to check`, tab: 'ecocash', action: 'Check payments' });
  if (waiting?.refunds) items.push({ key: 'refunds', text: `${waiting.refunds}${waiting.moreRefunds ? '+' : ''} ${waiting.refunds === 1 && !waiting.moreRefunds ? 'refund' : 'refunds'} to decide`, tab: 'cash', action: 'Decide refunds' });
  if (savedStock) items.push({ key: 'saved-stock', text: 'One stock request has no answer yet', tab: 'inventory', action: 'Check stock' });
  if (waiting?.requests) items.push({ key: 'requests', text: waiting.requests === 1 ? '1 person asks for access' : `${waiting.requests} people ask for access`, tab: 'people', action: 'Review requests' });
  if (!failures.people && pending.length > 3) items.push({ key: 'team', text: `${pending.length}${morePeople ? '+' : ''} people wait for approval`, tab: 'people', action: 'Open team' });
  else if (!failures.people) for (const user of pending) items.push({ key: user.staffId, text: `${user.displayName} waits for approval`, tab: 'people', action: 'Finish approval', user });
  if (waiting && waiting.shifts.length > 3) items.push({ key: 'shifts', text: `${waiting.shifts.length} cash shifts open for more than a day`, tab: 'cash', action: 'Open shifts' });
  else for (const shift of waiting?.shifts ?? []) items.push({ key: shift.id, text: `${users.find(user => user.staffId === shift.agentId)?.displayName ?? 'An agent'}’s cash shift is open since ${shortDay(shift.openedAt)}`, tab: 'cash', action: 'Open shifts' });
  if (waiting?.approvedRefunds) items.push({ key: 'approved-refunds', text: `${plural(waiting.approvedRefunds, 'approved refund')}: the agent still returns the cash`, tab: 'cash', action: 'Open refunds' });
  if (!failures.catalogue && drafts) items.push({ key: 'drafts', text: `${plural(drafts, 'draft bundle')} not on sale`, tab: 'catalogue', action: 'Open bundles' });
  if (!failures.sites && paused.length) items.push({ key: 'paused', text: `New sales paused at ${paused.map(site => site.name).join(', ')}`, tab: 'sites', action: 'Open sites' });
  if (!failures.people && !failures.inventory && withoutStock) items.push({ key: 'stock', text: `${plural(withoutStock, 'approved agent')} without stock`, tab: 'inventory', action: 'Give stock' });
  const failed = [...(Object.keys(failures) as SetupSection[]).map(section => sectionNames[section]), ...waiting?.failed ?? []];
  return <div className="workspace-columns">
    <section className="workspace-card" aria-labelledby="attention-heading">
      <h3 id="attention-heading">Needs attention</h3>
      {failed.length > 0 && <div className="notice" role="alert"><p>{failed.join(', ')} could not be loaded.</p><button className="secondary" disabled={busy} onClick={retry}>Retry unavailable sections</button></div>}
      {items.length === 0 ? !waiting ? <p role="status">Checking…</p> : failed.length === 0 && <p>Nothing needs your attention right now.</p>
        : <ul className="inventory-list attention-list">{items.map(item => <li key={item.key}><strong>{item.text}</strong><button className="secondary" aria-label={item.user ? `${item.action} for ${item.user.displayName}` : undefined} onClick={() => item.user ? review(item.user) : open(item.tab)}>{item.action}</button></li>)}</ul>}
      {waiting?.codeNeeded && <p className="attention-note">Access requests are shown after your password and code. <button type="button" className="text-button" onClick={askForCode}>Show access requests</button></p>}
    </section>
    <div className="admin-stack">
      {!failures.sites && <section className="workspace-card" aria-labelledby="overview-sites-heading">
        <h3 id="overview-sites-heading">Site sales</h3>
        {sites.length === 0 ? <p>No sites yet.</p> : <ul className="inventory-list">{sites.map(site => { const status = siteStatus(site, capabilities?.demo); return <li key={site.id}><strong>{site.name}</strong>
          <span className={`status-pill ${status.tone}`}>{status.text}</span></li>; })}</ul>}
      </section>}
      <PurchaseAvailability capabilities={capabilities} />
    </div>
  </div>;
}

function PurchaseAvailability({ capabilities }: { capabilities: Capabilities | null }) {
  const channels = [
    ['Cash vouchers', capabilities?.staffSales],
    ['Voucher redemption', capabilities?.vouchers],
    ['Card checkout', capabilities?.paymentCheckout],
    ['EcoCash', capabilities?.ecocashManual || capabilities?.ecocashCheckout],
    ['Customer Wi-Fi', capabilities?.networkAccess],
  ] as const;
  return <section className="workspace-card" aria-labelledby="purchase-availability-heading">
    <h3 id="purchase-availability-heading">Purchase availability</h3>
    <ul className="inventory-list">
      {channels.map(([channel, enabled]) => <li key={channel}>
        <strong>{channel}</strong><span className={`status-pill ${!capabilities ? '' : enabled ? 'status-approved' : 'status-pending'}`}>{!capabilities ? 'Checking' : enabled ? 'Available' : 'Paused'}</span>
      </li>)}
    </ul>
    {capabilities?.demo === false && !capabilities.staffSales && <p className="notice">Cash voucher sales require a qualified site and enabled customer Wi-Fi. You can prepare bundles and stock while sales are paused.</p>}
  </section>;
}
export default function AdminWorkspace({ staff, capabilities, askForCode }: { staff: Staff; capabilities: Capabilities | null; askForCode: () => void }) {
  const [tab, openTab] = useStaffTab(staff.staffId, Object.keys(tabLabels) as AdminTab[], () => 'overview', () => { setMenuOpen(false); setMessage(''); say(''); openVersion('', 'publication'); });
  const [menuOpen, setMenuOpen] = useState(false), [waiting, setWaiting] = useState<Waiting | null>(null), [invoicesShown, setInvoicesShown] = useState(false);
  const [publishingId, setPublishingId] = useState(''), [versionChange, setVersionChange] = useState<'publication' | 'phones'>('publication'), [phones, setPhones] = useState('1'), [historyShown, setHistoryShown] = useState(false);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const [users, setUsers] = useState<Staff[]>([]), [cursor, setCursor] = useState<string | null>(null);
  const [sites, setSites] = useState<Site[]>([]), [products, setProducts] = useState<Version[]>([]), [stock, setStock] = useState<Stock[]>([]);
  const [events, setEvents] = useState<Audit[]>([]), [auditCursor, setAuditCursor] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState(''), [decision, setDecision] = useState<'approved' | 'rejected' | 'disabled' | 'revoke_sessions' | 'recover_mfa'>('approved');
  const [role, setRole] = useState<'agent' | 'support' | 'admin'>('agent'), [assigned, setAssigned] = useState<string[]>([]), [reason, setReason] = useState(''), [adminConfirmed, setAdminConfirmed] = useState(false), [recoveryConfirmed, setRecoveryConfirmed] = useState(false);
  const [agentId, setAgentId] = useState(''), [bundleId, setBundleId] = useState(''), [quantity, setQuantity] = useState('1'), [allocationReason, setAllocationReason] = useState('');
  const [newBundleId, setNewBundleId] = useState(''), [newPrice, setNewPrice] = useState(''), [newCurrency, setNewCurrency] = useState('USD'), [cashCurrencies, setCashCurrencies] = useState<string[]>([]), [newData, setNewData] = useState(''), [newDays, setNewDays] = useState(''), [newPhones, setNewPhones] = useState('1'), [catalogueReason, setCatalogueReason] = useState(''), [publicationReason, setPublicationReason] = useState('');
  const [newAllowanceType, setNewAllowanceType] = useState<'metered' | 'time_only'>('metered');
  const [validityUnit, setValidityUnit] = useState<'minutes' | 'hours' | 'days'>('days');
  const [siteName, setSiteName] = useState(''), [siteRequestId, setSiteRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [loaded, setLoaded] = useState(false), [ended, setEnded] = useState(false), [pendingAllocation, setPendingAllocation] = useState(false), [listWaits, setListWaits] = useState(false), [cashReads, setCashReads] = useState(0);
  const [sectionErrors, setSectionErrors] = useState<Partial<Record<SetupSection, string>>>({});
  const live = useRef(false), loads = useRef(0), teamRead = useRef(0), contract = allowanceContractVersion(), owner = `staff:${staff.staffId}`;
  // The answer to a button stands beside it: `at` names the form or the row.
  const [result, setResult] = useState({ at: '', text: '' });
  function say(at: string, text = '') { setResult({ at, text }); }
  const answer = (at: string) => <ActionResult text={result.at === at ? result.text : ''} />;
  // Many of these changes need a recent verification, which leaves the page.
  // Bring the unsaved form back; its confirmation ticks must be given again.
  const returned = useReturnedForm(staff.staffId, () => ({
    selectedId, decision, role, assigned, reason, publishingId, versionChange, phones, publicationReason, siteName, siteRequestId,
    newBundleId, newPrice, newCurrency, newData, newDays, newPhones, catalogueReason, newAllowanceType, validityUnit,
    agentId, bundleId, quantity, allocationReason,
  }));
  useEffect(() => {
    if (!returned) return;
    const { selectedId, decision, role, assigned, reason, publishingId, publicationReason, siteName, siteRequestId } = returned;
    if (selectedId) { setSelectedId(selectedId); if (decision) setDecision(decision); if (role) setRole(role); if (Array.isArray(assigned)) setAssigned(assigned); setReason(reason ?? ''); }
    if (publishingId) { openVersion(publishingId, returned.versionChange === 'phones' ? 'phones' : 'publication', returned.phones); setPublicationReason(publicationReason ?? ''); }
    if (siteName && siteRequestId) { setSiteName(siteName); setSiteRequestId(siteRequestId); }
    if (returned.agentId || returned.bundleId) { setAgentId(returned.agentId ?? ''); setBundleId(returned.bundleId ?? ''); setQuantity(returned.quantity ?? '1'); setAllocationReason(returned.allocationReason ?? ''); }
    setNewBundleId(returned.newBundleId ?? ''); setNewPrice(returned.newPrice ?? ''); if (returned.newCurrency) setNewCurrency(returned.newCurrency);
    setNewData(returned.newData ?? ''); setNewDays(returned.newDays ?? ''); if (returned.newPhones) setNewPhones(returned.newPhones); setCatalogueReason(returned.catalogueReason ?? '');
    if (returned.newAllowanceType) setNewAllowanceType(returned.newAllowanceType); if (returned.validityUnit) setValidityUnit(returned.validityUnit);
  }, []);
  // People are waiting for these, so the overview counts them each time it opens.
  useEffect(() => {
    if (tab !== 'overview' || !loaded || !capabilities) { setWaiting(null); return; }
    if (busy) return;
    let current = true;
    void readWaiting(capabilities.demo, !!capabilities.ecocashManualReview).then(value => { if (current) setWaiting(value); });
    return () => { current = false; };
  }, [tab, loaded, busy, capabilities?.demo, capabilities?.ecocashManualReview]);
  const bundleName = (id: string) => bundleLabel(products, id);
  // An older service has no such number, and would refuse one.
  const phonesListed = products.some(product => product.phones !== undefined);
  /** One bundle version at a time is published, taken off sale or given another number of phones. */
  function openVersion(id: string, change: typeof versionChange, number = '1') { setPublishingId(id); setVersionChange(change); setPhones(number); setPublicationReason(''); }
  const physicalSites = sites.filter(site => site.kind !== 'online');
  const selected = users.find(user => user.staffId === selectedId), ownRow = selectedId === staff.staffId, agents = users.filter(user => user.status === 'approved' && user.role === 'agent');
  const canAllocate = capabilities?.inventoryAllocation ?? capabilities?.staffSales ?? false;
  // An older service has neither the stock list nor the day total.
  const stockList = capabilities?.stockReturns === true, cashDay = capabilities?.cashDay === true;
  // The overview reports its own failures inside Needs attention.
  const requiredSections: SetupSection[] = tab === 'inventory' ? ['people', 'sites', 'catalogue', 'inventory'] : tab === 'cards' ? ['people', 'catalogue'] : tab === 'printers' ? ['sites'] : tab === 'people' || tab === 'sites' || tab === 'catalogue' ? [tab] : [];
  const tabAvailable = (value: AdminTab) => (value !== 'printers' || !!capabilities?.receiptPrinting) && (value !== 'cards' || !!capabilities?.voucherCardPrinting) && (value !== 'ecocash' || !!capabilities?.ecocashManualReview);
  const unavailableSections = requiredSections.filter(section => sectionErrors[section]);
  async function verify() { try { await verifyStaff(staff); } catch (error) { if (error instanceof ApiError && [401, 403].includes(error.status)) { teamRead.current++; setEnded(true); setLoaded(false); setUsers([]); setCursor(null); setStock([]); setEvents([]); setSelectedId(''); setMessage(messageFor(error)); } throw error; } }
  /** Every page names people and lists agents from this team, so all of it is read. The first page is on the screen by then. */
  async function readTeam(from: string) {
    const read = teamRead.current; let next: string | null = from;
    try {
      for (let page = 1; next && page < teamPages; page++) {
        const result: TeamPage = await api<TeamPage>(`/api/staff/users?after=${encodeURIComponent(next)}`);
        if (!live.current || read !== teamRead.current) return;
        setUsers(previous => withPage(previous, result.users)); next = result.nextCursor;
      }
    } catch { /* Who was read stays, and Load more staff asks for the rest again. */ }
    if (live.current && read === teamRead.current) setCursor(next);
  }
  /** A lost answer is asked for again. What is wrong stays on the page until a good answer is here. */
  async function load(quick = true): Promise<unknown> {
    const mine = ++loads.current, current = () => live.current && loads.current === mine;
    const ask = <T,>(read: () => Promise<T>) => quick ? readPatiently(read, () => !current()) : read();
    setBusy(true); if (loaded) setMessage(''); say('');
    try {
      await ask(verify);
      const [people, locations, catalogue, inventory] = await Promise.allSettled([
        ask(() => api<TeamPage>('/api/staff/users')), ask(() => api<{ sites: Site[] }>('/api/staff/sites')),
        ask(() => api<{ products: Version[]; currencies?: string[] }>('/api/admin/bundles')), ask(() => api<{ inventory: Stock[] }>('/api/staff/inventory')),
      ]);
      if (!current()) return;
      setMessage('');
      // Setup sections have independent availability. A paused or failed
      // commerce endpoint must not hide staff approvals or successful reads.
      const failures: Partial<Record<SetupSection, string>> = {};
      teamRead.current++;
      if (people.status === 'fulfilled') {
        const { users: first, nextCursor } = people.value; setCursor(null);
        // Whoever was on the screen stays there until the page with their latest record is read.
        setUsers(previous => nextCursor ? [...first, ...previous.filter(user => !first.some(item => item.staffId === user.staffId))] : first);
        if (nextCursor) void readTeam(nextCursor);
      }
      else { setUsers([]); setCursor(null); setSelectedId(''); failures.people = messageFor(people.reason); }
      if (locations.status === 'fulfilled') setSites(locations.value.sites);
      else { setSites([]); failures.sites = messageFor(locations.reason); }
      if (catalogue.status === 'fulfilled') { setProducts(catalogue.value.products); const currencies = catalogue.value.currencies ?? ['USD']; setCashCurrencies(currencies); setNewCurrency(current => currencies.includes(current) ? current : currencies[0] ?? ''); }
      else { setProducts([]); failures.catalogue = messageFor(catalogue.reason); }
      if (inventory.status === 'fulfilled') setStock(inventory.value.inventory);
      else { setStock([]); failures.inventory = messageFor(inventory.reason); }
      setSectionErrors(failures); setLoaded(true); setEnded(false);
      const saved = sessionStorage.getItem(`pamofi.operation:${owner}:allocation`);
      if (saved) {
        const draft = JSON.parse(JSON.parse(saved).payload) as { agentId: string; bundleId: string; quantity: number; reason: string };
        // Only the stock list can repeat a request for several bundles. A service set back to an older version has no such list.
        if (draft.bundleId) { setAgentId(draft.agentId); setBundleId(draft.bundleId); setQuantity(String(draft.quantity)); setAllocationReason(draft.reason); setPendingAllocation(true); }
        else setListWaits(true);
      }
    } catch (error) { if (current()) { setMessage(messageFor(error)); return error; } }
    finally { if (current()) setBusy(false); }
  }
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, [staff.staffId, staff.version]);
  // The older address refuses lists with an Unlimited bundle, so they are read again once the service status has named the newer one.
  useEffect(() => { void load(); }, [staff.staffId, staff.version, contract]);
  const askAgain = useKeepAsking(!loaded && !ended, async quick => { if (busy) return; const error = await load(quick); if (error) throw error; });
  useEffect(() => { if (selectedId) reviewHeading.current?.focus(); }, [selectedId, tab, loaded]);
  async function moreUsers() {
    if (busy || !cursor) return; setBusy(true);
    try { await verify(); const result = await api<TeamPage>(`/api/staff/users?after=${encodeURIComponent(cursor)}`); if (live.current) { setUsers(previous => withPage(previous, result.users)); setCursor(result.nextCursor); } }
    catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  function selectUser(user: Staff) { setSelectedId(user.staffId); setDecision(user.staffId === staff.staffId ? 'revoke_sessions' : user.status === 'approved' ? 'disabled' : 'approved'); setRole(user.role ?? 'agent'); setAssigned(user.siteIds); setReason(''); setAdminConfirmed(false); setRecoveryConfirmed(false); setMessage(''); say(''); }
  function reviewPerson(user: Staff) { openTab('people'); if (user.staffId !== selectedId) selectUser(user); }
  async function decide(event: React.FormEvent) {
    event.preventDefault(); if (busy || !selected || (ownRow && decision !== 'revoke_sessions') || (decision === 'recover_mfa' && !recoveryConfirmed)) return;
    const name = selected.displayName;
    setBusy(true); setMessage(''); say('team');
    try {
      await verify();
      const result = await api<Staff>(`/api/staff/users/${selected.staffId}/${decision === 'revoke_sessions' ? 'revoke-sessions' : decision === 'recover_mfa' ? 'recover-mfa' : 'decision'}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedVersion: selected.version, ...(['approved', 'rejected', 'disabled'].includes(decision) ? { status: decision } : {}), ...(decision === 'approved' ? { role, siteIds: role === 'admin' ? [] : role === 'agent' ? physicalSites.map(site => site.id).slice(0, 100) : assigned } : {}), reason: reason.trim() }) });
      if (live.current) { setUsers(previous => previous.map(user => user.staffId === result.staffId ? { ...user, ...result } : user)); setSelectedId('');
        say('team', decision === 'recover_mfa' ? `Recovery started. ${name} signs in with their password, sets up a new authenticator, and is then approved again.`
          : decision === 'approved' ? `Saved. ${name} can work as ${role === 'admin' ? 'an administrator' : role === 'agent' ? 'an agent' : 'support'} after signing in again.`
          : ownRow ? 'Saved. You are signed out on all devices, this one too.' : decision === 'revoke_sessions' ? `Saved. ${name} must sign in again.` : `Saved. ${name} cannot use PasoFi Staff.`);
        // This sign-in has ended as well, so the page offers the next one at once.
        if (ownRow) window.dispatchEvent(new Event(staffSessionEnded)); }
    } catch (error) { if (live.current) say('team', failedMessage(error, 'This decision could not be saved. Choose Refresh, check the person again, then try once more.')); }
    finally { if (live.current) setBusy(false); }
  }
  async function allocate(event: React.FormEvent) {
    event.preventDefault(); if (busy || !canAllocate) return;
    const payload = { agentId, bundleId, quantity: Number(quantity), reason: allocationReason.trim() };
    if (!pendingAllocation && (!agentId || !bundleId || !Number.isInteger(payload.quantity) || payload.quantity < 1 || payload.quantity > 10000 || payload.reason.length < 10)) { say('stock', 'Choose an agent and a bundle. Enter a whole number and a reason of at least 10 characters.'); return; }
    const name = staffName(agentId), label = bundleName(bundleId);
    setBusy(true); setMessage(''); say('stock');
    let firstTry = false, sent = false;
    try {
      await verify(); firstTry = isFirstTry(owner, 'allocation'); const key = mutationIntent(owner, 'allocation', payload); sent = true;
      await api('/api/admin/inventory/allocations', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(payload) });
      finishMutation(owner, 'allocation');
      if (!live.current) return;
      // Stock is often given for several bundles in a row, so the agent and the reason stay.
      setPendingAllocation(false); setBundleId(''); setQuantity('1');
      try {
        const { inventory } = await api<{ inventory: Stock[] }>('/api/staff/inventory'); if (!live.current) return;
        setStock(inventory);
        const total = inventory.find(item => item.agentId === payload.agentId && item.bundleId === payload.bundleId)?.quantity;
        say('stock', total === undefined ? `${payload.quantity} of ${label} given to ${name}.` : `${name} now has ${total} of ${label} (${payload.quantity} added).`);
      } catch { if (live.current) say('stock', `${payload.quantity} of ${label} given to ${name}. The new total could not be loaded. Choose Refresh to see it.`); }
    } catch (error) {
      // These responses are issued only after the same-key replay check and a
      // rollback. Older agent_not_eligible, conflicts and unknown outcomes keep
      // their saved key until the original allocation can be reconciled.
      const rejected = error instanceof ApiError && error.status === 409 && ['allocation_agent_not_eligible', 'site_or_bundle_unavailable'].includes(error.code);
      const stopped = stoppedBySignInCheck(error, firstTry);
      if (rejected || stopped) finishMutation(owner, 'allocation');
      if (!live.current) return;
      if (rejected) { setPendingAllocation(false); say('stock', `${error.code === 'allocation_agent_not_eligible' ? 'This agent is no longer approved.' : 'This bundle is no longer available.'} No stock was given. Choose Refresh, then check the details.`); return; }
      // From here on only the same request may be sent again.
      if (sent && !stopped) setPendingAllocation(true);
      say('stock', stopped ? signInCheckMessage : !sent && !pendingAllocation && !(error instanceof ApiError) ? 'Nothing was sent. Check your connection, then try again.' : messageFor(error, 'No answer yet. Send it again to see the result. It is counted once.'));
    }
    finally { if (live.current) setBusy(false); }
  }
  async function createSite(event: React.FormEvent) {
    event.preventDefault(); if (busy) return; const name = siteName.trim(); setBusy(true); setMessage(''); say('site');
    try {
      await verify(); await api('/api/admin/sites', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: siteRequestId, name }) });
      if (!live.current) return;
      setSiteName(''); setSiteRequestId(crypto.randomUUID());
      try { const locations = await api<{ sites: Site[] }>('/api/staff/sites'); if (live.current) { setSites(locations.sites); say('site', `${name} is added. Its router and network are set up separately.`); } }
      catch { if (live.current) say('site', `${name} is added. The list could not be loaded again. Choose Refresh to see it.`); }
    } catch (error) { if (live.current) say('site', failedMessage(error)); }
    finally { if (live.current) setBusy(false); }
  }
  async function createBundle(event: React.FormEvent) {
    event.preventDefault(); if (busy) return;
    if (!/^\d+(?:\.\d{1,2})?$/.test(newPrice) || (newAllowanceType === 'metered' && !/^\d+(?:\.\d{1,9})?$/.test(newData))) { say('bundle', newAllowanceType === 'time_only' ? 'Enter a price with up to two decimal places.' : 'Enter a price with up to two decimal places and a positive data allowance in GB.'); return; }
    const [dollars, cents = ''] = newPrice.split('.'), [whole, fraction = ''] = (newData || '0').split('.');
    const priceMinor = Number(dollars) * 100 + Number(cents.padEnd(2, '0'));
    const byteLimit = newAllowanceType === 'time_only' ? null : (BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, '0'))).toString();
    const validitySeconds = Number(newDays) * (validityUnit === 'minutes' ? 60 : validityUnit === 'hours' ? 3600 : 86400);
    if (!cashCurrencies.includes(newCurrency) || !Number.isSafeInteger(priceMinor) || priceMinor < 1 || (byteLimit !== null && BigInt(byteLimit) < 1n) || (newAllowanceType === 'time_only' && capabilities?.allowanceContractVersion !== 2) || !Number.isSafeInteger(validitySeconds) || validitySeconds < (capabilities?.allowanceContractVersion === 2 ? 60 : 86400)) { say('bundle', 'Price, data allowance, and validity must be positive, valid values.'); return; }
    setBusy(true); setMessage(''); say('bundle');
    try {
      await verify(); await api('/api/admin/bundles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: newBundleId.trim(), priceMinor, currency: newCurrency, ...(capabilities?.allowanceContractVersion === 2 ? { allowanceType: newAllowanceType } : {}), byteLimit, validitySeconds, ...(phonesListed ? { phones: Number(newPhones) } : {}), published: false, reason: catalogueReason.trim() }) });
      if (!live.current) return;
      setNewBundleId(''); setNewPrice(''); setNewData(''); setNewDays(''); setNewPhones('1'); setCatalogueReason('');
      try { const catalogue = await api<{ products: Version[] }>('/api/admin/bundles'); if (live.current) { setProducts(catalogue.products); say('bundle', 'Draft saved. Check it in the list, then publish it.'); } }
      catch { if (live.current) say('bundle', 'Draft saved. The list could not be loaded again. Choose Refresh to see it.'); }
    } catch (error) { if (live.current) say('bundle', failedMessage(error)); }
    finally { if (live.current) setBusy(false); }
  }
  async function publish(product: Version) {
    const at = `publish:${product.id}`;
    if (busy || publicationReason.trim().length < 10) { say(at, 'Enter a reason of at least 10 characters.'); return; }
    setBusy(true); setMessage(''); say(at);
    try {
      await verify(); await api(`/api/admin/bundles/${encodeURIComponent(product.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ published: !product.published, reason: publicationReason.trim() }) });
      if (live.current) { setProducts(previous => previous.map(item => item.id === product.id ? { ...item, published: !product.published } : item)); openVersion('', 'publication'); say(at, product.published ? 'Off sale now. Customers who bought it keep it.' : 'On sale now. Customers can buy it.'); }
    } catch (error) { if (live.current) say(at, failedMessage(error)); }
    finally { if (live.current) setBusy(false); }
  }
  async function changePhones(product: Version) {
    const at = `publish:${product.id}`;
    if (busy || publicationReason.trim().length < 10) { say(at, 'Enter a reason of at least 10 characters.'); return; }
    setBusy(true); setMessage(''); say(at);
    try {
      await verify(); const saved = (await api<{ product: { phones: number } }>(`/api/admin/bundles/${encodeURIComponent(product.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phones: Number(phones), reason: publicationReason.trim() }) })).product;
      if (live.current) { setProducts(previous => previous.map(item => item.id === product.id ? { ...item, phones: saved.phones } : item)); openVersion('', 'publication'); say(at, `Saved. New sales: ${saved.phones === 1 ? '1 phone' : `${saved.phones} phones`} at once.`); }
    } catch (error) { if (live.current) say(at, failedMessage(error)); }
    finally { if (live.current) setBusy(false); }
  }
  async function audit(more = false) {
    if (busy) return; setBusy(true); setMessage('');
    try {
      await verify(); const result = await api<{ events: Audit[]; nextCursor: string | null }>(`/api/staff/audit${more && auditCursor ? `?after=${encodeURIComponent(auditCursor)}` : ''}`);
      if (live.current) { setEvents(previous => more ? [...previous, ...result.events] : result.events); setAuditCursor(result.nextCursor); }
    } catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  const groups = tabGroups.map(group => ({ ...group, tabs: group.tabs.filter(tabAvailable) })).filter(group => group.tabs.length > 0);
  const publishingProduct = products.find(product => product.id === publishingId);
  const staffName = (id: string) => users.find(user => user.staffId === id)?.displayName ?? id, nameOfSite = (id: string) => sites.find(site => site.id === id)?.name ?? id;
  // Under Voucher cards the scan button comes first and is there at once; what still loads or is missing stands below it.
  const scansHere = tab === 'cards' && !ended && (!capabilities || !!capabilities.voucherCardPrinting);
  const pageState = <>{message && <p className="feedback" role="status">{message}</p>}{!loaded && !message && <p role="status">Loading administration…</p>}
    {!loaded && !ended && message && <button type="button" className="secondary" disabled={busy} onClick={askAgain}>Try again</button>}
    {loaded && unavailableSections.length > 0 && <section className="notice" role="alert"><p>{unavailableSections.map(section => sectionNames[section]).join(', ')} could not be loaded. Other administration pages remain available.</p><button className="secondary" disabled={busy} onClick={() => void load()}>Retry unavailable sections</button></section>}</>;
  return <div className="admin-workspace"><div className="admin-layout">
    <button type="button" className="secondary admin-menu-toggle" aria-expanded={menuOpen} aria-controls="admin-nav" onClick={() => setMenuOpen(open => !open)}>
      <span aria-hidden="true">☰</span> Menu · {tabLabels[tab]}
    </button>
    <nav id="admin-nav" className={`admin-nav${menuOpen ? ' open' : ''}`} aria-labelledby="admin-nav-title">
      <h3 className="admin-nav-title" id="admin-nav-title">Administration</h3>
      {groups.map(group => {
        const id = group.name ? `admin-nav-${group.name.toLowerCase()}` : undefined;
        return <div className="admin-nav-group" role={group.name ? 'group' : undefined} aria-labelledby={id} key={group.name ?? 'start'}>
          {group.name && <span className="admin-nav-label" id={id}>{group.name}</span>}
          <div className="admin-nav-items">{group.tabs.map(value => <button key={value} type="button"
            className={tab === value ? 'selected' : ''} aria-current={tab === value ? 'page' : undefined}
            onClick={() => { setMenuOpen(false); openTab(value); }}>{tabLabels[value]}</button>)}</div>
        </div>;
      })}
    </nav>
    <div className="admin-panel">
    <header className="admin-page-head"><div><h3>{tabLabels[tab]}</h3><p>{tab === 'sales' && !capabilities?.invoices ? 'Agents’ cash sales with their receipts.' : tab === 'cash' && cashDay ? 'The cash of each day, refunds to decide, and the agents’ cash shifts.' : tab === 'inventory' && stockList ? 'Give agents voucher stock to sell, or take it back.' : tabPurpose[tab]}</p></div>
      {loadedPages.has(tab) && <button className="secondary" disabled={busy} aria-label="Refresh administration" onClick={() => void load()}>Refresh</button>}</header>
    {!scansHere && pageState}
    {loaded && tab === 'overview' && <AdminOverview users={users} morePeople={!!cursor} sites={sites} products={products} stock={stock} failures={sectionErrors} waiting={waiting} savedStock={stockList ? stockRequestWaits(owner) : pendingAllocation || listWaits}
      capabilities={capabilities} busy={busy} open={openTab} review={reviewPerson} retry={load} askForCode={askForCode} />}
    {tab === 'sales' && <FindPurchase staff={staff} users={users}>{capabilities?.invoices && <div className="button-row ecocash-views" role="group" aria-label="Show sales">
      <button type="button" className="secondary" aria-pressed={!invoicesShown} onClick={() => setInvoicesShown(false)}>Agents’ cash sales</button>
      <button type="button" className="secondary" aria-pressed={invoicesShown} onClick={() => setInvoicesShown(true)}>Paid invoices</button></div>}
      {invoicesShown && capabilities?.invoices ? <PaidInvoices staff={staff} /> : <SalesHistory staff={staff} deliveryEnabled={!!capabilities?.deliverySms} invoicesEnabled={!!capabilities?.invoices} users={users} />}</FindPurchase>}
    {tab === 'cash' && <>{cashDay && <CashDay staff={staff} users={users} reads={cashReads} />}<CashRefunds staff={staff} users={users} bundleName={bundleName} /><CashShifts staff={staff} selling={!!capabilities?.staffSales} users={users} onRefresh={() => setCashReads(count => count + 1)} /></>}
    {tab === 'ecocash' && capabilities?.ecocashManualReview && <EcoCashChecks staff={staff} users={users} bundleName={bundleName} />}
    {scansHere && <VoucherCards key={`${staff.staffId}:${staff.version}`} staff={staff} products={products} users={users} verify={verify}
      checks={loaded && !!capabilities} ready={loaded && !!capabilities && unavailableSections.length === 0}>{pageState}</VoucherCards>}
    {stockList && <StockForm staff={staff} active={loaded && tab === 'inventory' && unavailableSections.length === 0} users={users} products={products} stock={stock} capabilities={capabilities!} busy={busy}
      answer={answer('stock')} moreAgents={cursor ? moreUsers : null} verify={verify} say={text => say('stock', text)} onBusy={setBusy} onStock={setStock} />}
    {!stockList && loaded && tab === 'inventory' && unavailableSections.length === 0 && <div className="workspace-columns"><section className="workspace-card"><h3>Give stock</h3><p>{capabilities?.demo ? 'Demo stock is for trying things out only.' : 'Stock is how many vouchers an agent may sell. Giving it records no payment.'}</p>{!capabilities?.staffSales && <p className="notice">Customer sales are paused. {canAllocate ? 'You can already give stock to approved agents.' : 'Stock can’t be given right now; sites, team access and draft bundles can still be prepared.'}</p>}<form className="form-grid" onSubmit={allocate}>
      {pendingAllocation && <div className="notice"><p><strong>No answer yet: {quantity} of {bundleName(bundleId)} for {staffName(agentId)}</strong></p><p>Send it again to see the result. It is counted once.</p></div>}
      {listWaits && <div className="notice"><p><strong>A request for several bundles has no answer yet.</strong></p><p>Stock by agent shows whether it arrived. No other stock can be given here until it is answered.</p></div>}
      <fieldset disabled={busy || pendingAllocation || listWaits || !canAllocate}>
      <label>Agent<select required value={agentId} onChange={event => setAgentId(event.target.value)}><option value="">Choose an approved agent</option>{agents.map(agent => <option key={agent.staffId} value={agent.staffId}>{agent.displayName && agent.displayName !== agent.email ? `${agent.displayName} · ${agent.email}` : agent.email}</option>)}</select></label>
      <label>Bundle<select required value={bundleId} onChange={event => setBundleId(event.target.value)}><option value="">Choose a bundle</option>{products.filter(product => product.published).map(product => <option value={product.id} key={product.id}>{pricedBundle(products, product.id)}</option>)}</select></label>
      <label>Quantity<input type="number" required min={1} max={10000} step={1} value={quantity} onChange={event => setQuantity(event.target.value)} /></label><label>Reason<textarea required minLength={10} maxLength={500} rows={3} value={allocationReason} onChange={event => setAllocationReason(event.target.value)} /></label>
    </fieldset><button className="primary" disabled={busy || !canAllocate || listWaits || (!pendingAllocation && (!agentId || !bundleId))}>{pendingAllocation ? 'Send it again' : 'Give stock'}</button>{answer('stock')}</form>{cursor && <button className="secondary" disabled={busy} onClick={moreUsers}>Load more agents</button>}</section><section className="workspace-card"><h3>Stock by agent</h3><p>Agents sell their stock at any active site and record the site with each sale.</p>{stock.length === 0 ? <p>No stock given yet.</p> : <ul className="inventory-list">{stock.map(item => <li key={`${item.agentId}:${item.bundleId}`}><div><strong>{pricedBundle(products, item.bundleId)}</strong><span>{staffName(item.agentId)}</span></div><strong>{item.quantity}</strong></li>)}</ul>}</section></div>}
    {loaded && tab === 'catalogue' && !sectionErrors.catalogue && <><section className="workspace-card"><h3>Bundle versions</h3><p>Currencies are configured by the operator. Purchased terms are immutable; create a new version ID to change price, data, or validity.</p><div className="table-scroll"><table className="stack-table"><thead><tr><th>Bundle</th><th>Price</th>{phonesListed && <th>Phones at once</th>}<th>Publication</th></tr></thead><tbody>{products.map(product => <Fragment key={product.id}><tr><td data-label="Bundle"><strong>{bundleTerms(product, product.validity_seconds)}</strong><small>{product.id}</small><span className={`status-pill ${product.published ? 'status-approved' : 'status-pending'}`}>{product.published ? 'Published' : 'Draft'}</span></td><td data-label="Price">{money(product.price_minor, product.currency)}</td>{phonesListed && <td data-label="Phones at once">{product.phones ?? 1}</td>}<td data-label="Publication"><div className="button-row">{(['publication', ...(product.phones === undefined ? [] : ['phones' as const])] as const).map(change => { const open = publishingId === product.id && versionChange === change, label = change === 'phones' ? 'Change phones' : product.published ? 'Unpublish' : 'Publish';
        return <button key={change} type="button" className="secondary" disabled={busy || open} aria-expanded={open} aria-label={`${label} ${product.id}`} onClick={() => { openVersion(product.id, change, String(product.phones ?? 1)); setMessage(''); say(''); }}>{label}</button>; })}</div></td></tr>
      {publishingProduct?.id === product.id && <tr className="publication-row"><td colSpan={phonesListed ? 4 : 3}><form className="form-grid publication-confirm" aria-labelledby="publication-heading" onSubmit={event => { event.preventDefault(); void (versionChange === 'phones' ? changePhones : publish)(publishingProduct); }}>
        <h4 id="publication-heading">{versionChange === 'phones' ? <>{bundleTerms(publishingProduct, publishingProduct.validity_seconds)}</> : <>{publishingProduct.published ? 'Unpublish' : 'Publish'} {termsWithPhones(publishingProduct, publishingProduct.validity_seconds)}</>} · {money(publishingProduct.price_minor, publishingProduct.currency)}</h4>
        {versionChange === 'phones' ? <label>Phones at once<select value={phones} autoFocus disabled={busy} aria-describedby="phones-hint" onChange={event => setPhones(event.target.value)}>{phoneNumbers}</select><small id="phones-hint">A new number counts for new sales. Bundles already sold keep theirs or get more.</small></label>
          : <p>{publishingProduct.published ? 'Customers will no longer be able to buy this version. Existing purchases keep their terms.' : 'Customers can buy this version as soon as it is published.'}</p>}
        <label>{versionChange === 'phones' ? 'Reason' : 'Publication reason'}<textarea required minLength={10} maxLength={500} rows={2} autoFocus={versionChange === 'publication'} value={publicationReason} onChange={event => setPublicationReason(event.target.value)} aria-describedby="publication-reason-hint" /></label>
        <p id="publication-reason-hint">At least 10 characters. It is saved in the audit history.</p>
        <div className="button-row"><button className="primary" disabled={busy || publicationReason.trim().length < 10 || (versionChange === 'phones' && Number(phones) === publishingProduct.phones)}>{versionChange === 'phones' ? 'Save number' : publishingProduct.published ? 'Unpublish bundle' : 'Publish bundle'}</button><button type="button" className="secondary" disabled={busy} onClick={() => openVersion('', 'publication')}>Cancel</button></div>
        {answer(`publish:${product.id}`)}
      </form></td></tr>}
      {publishingId !== product.id && result.at === `publish:${product.id}` && result.text && <tr className="publication-row"><td colSpan={phonesListed ? 4 : 3}>{answer(result.at)}</td></tr>}</Fragment>)}</tbody></table></div></section><section className="workspace-card"><h3>Create a draft bundle version</h3><form className="form-grid bundle-draft-form" onSubmit={createBundle}><fieldset disabled={busy}><label>Unique version ID<input required pattern="[a-z][a-z0-9\-]{0,39}" title="Small letters, numbers and hyphens, starting with a letter" maxLength={40} value={newBundleId} onChange={event => setNewBundleId(event.target.value.toLowerCase())} placeholder="week-v2" /></label><label>Currency<select required value={newCurrency} onChange={event => setNewCurrency(event.target.value)}><option value="">No configured currency</option>{cashCurrencies.map(currency => <option key={currency} value={currency}>{currency}</option>)}</select></label><label>Price<input required inputMode="decimal" value={newPrice} onChange={event => setNewPrice(event.target.value)} /></label>{capabilities?.allowanceContractVersion === 2 && <label>Allowance type<select value={newAllowanceType} onChange={event => setNewAllowanceType(event.target.value as 'metered' | 'time_only')}><option value="metered">Fixed data</option><option value="time_only">Unlimited data for a fixed time</option></select></label>}{newAllowanceType === 'metered' && <label>Data allowance in GB<input required inputMode="decimal" value={newData} onChange={event => setNewData(event.target.value)} /></label>}<label>Validity in {validityUnit}<input required type="number" min={1} step={1} value={newDays} onChange={event => setNewDays(event.target.value)} /></label>{capabilities?.allowanceContractVersion === 2 && <label>Validity unit<select value={validityUnit} onChange={event => setValidityUnit(event.target.value as typeof validityUnit)}><option value="minutes">Minutes</option><option value="hours">Hours</option><option value="days">Days</option></select></label>}{phonesListed && <label>Phones at once<select value={newPhones} onChange={event => setNewPhones(event.target.value)}>{phoneNumbers}</select></label>}<label>Reason<textarea required minLength={10} maxLength={500} rows={3} value={catalogueReason} onChange={event => setCatalogueReason(event.target.value)} /></label></fieldset><button className="primary" disabled={busy || !newCurrency}>Save draft bundle</button>{answer('bundle')}</form></section></>}
    {tab === 'sites' && loaded && !sectionErrors.sites && <div className="workspace-columns"><SalesLocationStatus key={`${staff.staffId}:${staff.version}`} staff={staff} sites={sites} capabilities={capabilities} onSites={setSites} /><section className="workspace-card"><h3>Add a site</h3><p>This adds the site to PasoFi. Its router and network are set up separately.</p><form className="form-grid" onSubmit={createSite}><label>Site name<input required minLength={2} maxLength={100} value={siteName} onChange={event => setSiteName(event.target.value)} /></label><button className="primary" disabled={busy}>Create site</button>{answer('site')}</form></section></div>}
    {loaded && tab === 'printers' && capabilities?.receiptPrinting && !sectionErrors.sites
      && <PrinterCenter staff={staff} users={users} sites={sites} verify={verify} nativeEnabled={nativeReceiptRoute(capabilities)} />}
    {loaded && tab === 'people' && !sectionErrors.people && <>{capabilities?.demo ? <AgentOnboarding demo /> : <StaffAccessRequests staff={staff} users={users} askForCode={askForCode} />}
      {selected && <section className="workspace-card" aria-labelledby="staff-review-heading"><h3 id="staff-review-heading" ref={reviewHeading} tabIndex={-1}>{ownRow ? 'Your account' : `Review ${selected.displayName}`}</h3><p>{selected.email} · Record version {selected.version}</p><form className="form-grid" onSubmit={decide}><fieldset disabled={busy}><label>Decision<select value={decision} onChange={event => setDecision(event.target.value as typeof decision)}>{!ownRow && <><option value="approved">Approve or update access</option><option value="rejected">Reject application</option><option value="disabled">Disable access</option></>}<option value="revoke_sessions">Sign out on all devices{!ownRow && ' (lost phone)'}</option>{!ownRow && selected.mfaEnrolled && <option value="recover_mfa">Recover a lost authenticator</option>}</select></label>
        {ownRow && <p className="notice">This device is signed out too. Sign in again with your password and code.</p>}
        {decision === 'approved' && <><label>Role<select value={role} onChange={event => { setRole(event.target.value as typeof role); setAdminConfirmed(false); }}><option value="agent">Agent · sells at any site</option><option value="support">Support · assigned-site help</option><option value="admin">Administrator · all sites</option></select></label>{role !== 'admin' && (sectionErrors.sites || physicalSites.length === 0) && <p className="notice">{sectionErrors.sites ? 'Sites could not be loaded. Choose Refresh before you approve this role.' : 'Add a site before you approve this role.'}</p>}{role === 'support' && physicalSites.length > 0 && <div className="site-checkboxes"><strong>Assigned sites</strong>{physicalSites.map(site => <label className="check-label" key={site.id}><input type="checkbox" checked={assigned.includes(site.id)} onChange={event => setAssigned(previous => event.target.checked ? [...previous, site.id] : previous.filter(id => id !== site.id))} />{site.name}{site.enabled === false ? ' · sales paused' : ''}</label>)}</div>}{role === 'admin' && <label className="check-label"><input type="checkbox" required checked={adminConfirmed} onChange={event => setAdminConfirmed(event.target.checked)} />I intend to grant administrator access to all sites and staff controls.</label>}{!selected.mfaEnrolled && !selected.managedSignIn && <p className="notice">This person must complete authenticator setup before approval.</p>}</>}
        {decision === 'recover_mfa' && <div className="notice"><p>Verify this person’s identity through your approved independent process first. This revokes their sessions and site access. They must sign in with their existing password, enroll a new authenticator, and receive administrator approval again. An administrator cannot recover their own authenticator.</p><label className="check-label"><input type="checkbox" checked={recoveryConfirmed} onChange={event => setRecoveryConfirmed(event.target.checked)} />I verified this person’s identity and intend to revoke access for authenticator recovery.</label></div>}
        <label>Reason<textarea required minLength={5} maxLength={500} rows={3} value={reason} onChange={event => setReason(event.target.value)} /></label></fieldset><button className="primary" disabled={busy || (decision === 'recover_mfa' && (!recoveryConfirmed || !selected.mfaEnrolled || !['pending', 'approved'].includes(selected.status))) || (decision === 'approved' && ((!selected.mfaEnrolled && !selected.managedSignIn) || (role !== 'admin' && (!!sectionErrors.sites || (role === 'agent' ? physicalSites.length === 0 : assigned.length === 0))) || (role === 'admin' && !adminConfirmed)))}>Save staff decision</button><button type="button" className="secondary" disabled={busy} onClick={() => setSelectedId('')}>Cancel review</button>{answer('team')}</form></section>}
      {!selected && answer('team')}
      <section className="workspace-card" aria-labelledby="team-members-heading"><h3 id="team-members-heading">Team members</h3><div className="table-scroll"><table className="stack-table"><thead><tr><th>Team member</th><th>Access</th><th>Authenticator</th><th>Review</th></tr></thead><tbody>{users.map(user => <tr key={user.staffId}><td data-label="Team member"><strong>{user.displayName}</strong><small>{user.email}</small></td><td data-label="Access"><span className={`status-pill status-${user.status}`}>{user.status}</span> {user.role ? capitalized(user.role) : 'No role'}<small>{user.role === 'admin' || user.role === 'agent' ? 'All sites' : plural(user.siteIds.length, 'assigned site')}</small></td><td data-label="Authenticator">{user.managedSignIn ? 'Verified sign-in' : user.mfaEnrolled ? 'Configured' : 'Setup needed'}</td><td data-label="Review"><button className="secondary" disabled={busy} onClick={() => selectUser(user)}>{user.staffId === staff.staffId ? 'Your account' : 'Review access'}</button></td></tr>)}</tbody></table></div>{cursor && <button className="secondary" disabled={busy} onClick={moreUsers}>Load more staff</button>}</section>
      <section className="workspace-card" aria-labelledby="access-history-heading"><div className="workspace-section-head"><h3 id="access-history-heading">Access history</h3><button className="secondary" disabled={busy} onClick={() => { setHistoryShown(true); void audit(); }}>{historyShown ? 'Refresh access history' : 'Show access history'}</button></div>
        {!historyShown ? <p>Approvals, role changes and revocations, newest first.</p> : events.length === 0 ? <p>No access decisions are shown.</p> : <ol className="audit-list">{events.map(event => <li key={event.id}><strong>{accessEntry(event, staffName)} · {staffDate(event.createdAt)}</strong>{accessChanges(event, nameOfSite) && <p>{accessChanges(event, nameOfSite)}</p>}<p>{event.reason}</p><small>Account: {users.find(user => user.staffId === event.targetStaffId)?.email ?? event.targetStaffId} · Version {event.newVersion}</small></li>)}</ol>}
        {historyShown && auditCursor && <button className="secondary" disabled={busy} onClick={() => audit(true)}>Load older entries</button>}</section>
    </>}
    {tab === 'routers' && <Suspense fallback={<p role="status">Loading router management…</p>}><RouterFleet staff={staff} capabilities={capabilities} /></Suspense>}
    {tab === 'network' && <><NetworkReviews staff={staff} sites={sites} bundleName={bundleName} /><HotspotConnections key={`${staff.staffId}:${staff.version}`} /></>}
    </div>
  </div></div>;
}
