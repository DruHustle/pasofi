import { useEffect, useRef, useState } from 'react';
import { type Site, type Staff, staffDate } from '../business';
import PrintHistory from './PrintHistory';
import {
  type Printer, type PrinterPreferences, type PrinterTransport, type PrintJob, type VerifyPrinterAccess,
  addPrinter, canPrintWithPasoFi, editPrinter, enrollPrinter, listPrinters, nativeReceiptLink, openSystemPrint, printJobFeedback, printMessage, queuePrint, removePrinter,
} from './receipt-printing';
import { useSignInText } from './staff-session';

// Until somebody chooses, a printer becomes the default only when it is the site's first one.
type SettingsDraft = Omit<PrinterPreferences, 'isDefault'> & { isDefault: boolean | null; transport: PrinterTransport; address: string };
const initialSettings: SettingsDraft = {
  name: '', transport: 'system', address: '', paperWidth: 58, copies: 1, autoPrint: false, isDefault: null, enabled: true,
};
const deviceLabels: Record<string, string> = {
  ready: 'Ready', paper_out: 'Out of paper', cover_open: 'Cover open', offline: 'Unavailable',
  device_error: 'Printer error',
};

function printerStatus(printer: Printer) {
  if (!printer.enabled) return 'Disconnected';
  if (printer.transport === 'system') return 'Uses this device’s print dialog';
  if (printer.deviceStatus && printer.deviceStatusAt) {
    return `Last reported ${deviceLabels[printer.deviceStatus] ?? 'device status'} · ${staffDate(printer.deviceStatusAt)}`;
  }
  if (printer.lastSeenAt) return `Worker last seen ${staffDate(printer.lastSeenAt)} · awaiting printer status`;
  return 'Awaiting the site print worker';
}

function PrinterSite({ staff, users, siteId, verify, refreshVersion, onChanged, nativeEnabled }: {
  staff: Staff; users?: Staff[]; siteId: string; verify: VerifyPrinterAccess; refreshVersion: number; onChanged?: () => void; nativeEnabled: boolean;
}) {
  const [printers, setPrinters] = useState<Printer[]>([]);
  const [draft, setDraft] = useState<SettingsDraft>(initialSettings);
  const [editing, setEditing] = useState<string | null>(null);
  const [feedback, setFeedback] = useState(''), shownFeedback = useSignInText(feedback);
  const [appLink, setAppLink] = useState('');
  const [loading, setLoading] = useState(true), [listed, setListed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [confirmation, setConfirmation] = useState<{ printer: Printer; kind: 'remove' | 'credential' } | null>(null);
  const [credential, setCredential] = useState<{ printerId: string; token: string } | null>(null);
  const active = useRef(false), pending = useRef(false);
  const owner = `staff:${staff.staffId}`;

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    listPrinters(siteId, request.signal).then(result => {
      if (!request.signal.aborted) { setPrinters(result); setListed(true); }
    }).catch(error => {
      if (!request.signal.aborted) { setPrinters([]); setListed(false); setFeedback(printMessage(error)); }
    }).finally(() => {
      if (!request.signal.aborted) setLoading(false);
    });
    return () => request.abort();
  }, [siteId, revision]);

  function update<K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) {
    setDraft(current => ({ ...current, [key]: value }));
  }

  const isDefault = draft.enabled && (draft.isDefault ?? (listed && !printers.length));
  function reset() { setDraft(initialSettings); setEditing(null); }

  async function perform(action: (current: () => boolean) => Promise<string>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFeedback('');
    setAppLink('');
    setCredential(null);
    setConfirmation(null);
    const current = () => active.current;
    try {
      await verify();
      if (!current()) return;
      const message = await action(current);
      if (current()) setFeedback(message);
    } catch (error) {
      if (current()) setFeedback(printMessage(error));
    } finally {
      pending.current = false;
      if (current()) { setBusy(false); setRevision(value => value + 1); onChanged?.(); }
    }
  }

  function save(event: React.FormEvent) {
    event.preventDefault();
    const { transport, address, ...settings } = draft, preferences: PrinterPreferences = { ...settings, isDefault, name: settings.name.trim() };
    // An add without an answer is listed on the next read. Its repeat must still say the same.
    update('isDefault', isDefault);
    void perform(async current => {
      if (editing) await editPrinter(editing, preferences);
      else await addPrinter(owner, { ...preferences, siteId, transport, ...(transport === 'epson_epos' ? { address: address.trim() } : {}) });
      if (current()) reset();
      return editing ? 'Printer settings saved.' : 'Printer added to this site.';
    });
  }

  function edit(printer: Printer) {
    setCredential(null);
    setConfirmation(null);
    setFeedback('');
    setEditing(printer.id);
    setDraft({
      name: printer.name, transport: printer.transport, address: printer.address ?? '', paperWidth: printer.paperWidth,
      copies: printer.copies, enabled: printer.enabled, isDefault: printer.isDefault, autoPrint: printer.autoPrint,
    });
  }

  function test(printer?: Printer, saved?: PrintJob) {
    void perform(async current => {
      const job = saved ?? await queuePrint(owner, printer!);
      return printJobFeedback(await openSystemPrint(job, current));
    });
  }

  function testWithPasoFi(printer: Printer) {
    void perform(async current => {
      const job = await queuePrint(owner, printer);
      if (!current()) return '';
      const link = await nativeReceiptLink(job);
      if (current()) setAppLink(link);
      return '';
    });
  }

  function confirm() {
    if (!confirmation) return;
    const { printer, kind } = confirmation;
    void perform(async current => {
      if (kind === 'remove') {
        await removePrinter(printer.id);
        if (current() && editing === printer.id) reset();
        return 'Printer removed.';
      }
      const result = await enrollPrinter(printer.id);
      if (current()) setCredential({ printerId: printer.id, token: result.token });
      return 'Worker credential created.';
    });
  }

  return <>
    <section className="workspace-card">
      <div className="workspace-section-head"><h4>Configured printers</h4>
        <button type="button" className="secondary" disabled={busy || loading} onClick={() => setRevision(value => value + 1)}>Refresh printers</button>
      </div>
      {feedback && <p className="feedback" role="status">{shownFeedback}</p>}
      {appLink && <a className="secondary" href={appLink} referrerPolicy="no-referrer" onClick={() => setAppLink('')}>Open PasoFi to print</a>}
      {loading && !printers.length && <p role="status">Loading printers…</p>}
      {!loading && listed && !printers.length && <p>No printers set up for this site yet.</p>}
      {!!printers.length && <ul className="inventory-list printer-list">
        {printers.map(printer => <li key={printer.id}>
          <div>
            <strong>{printer.name}{printer.isDefault ? ' · Default' : ''}</strong>
            <span>{printerStatus(printer)}</span>
            <span>{printer.paperWidth} mm · {printer.copies} {printer.copies === 1 ? 'copy' : 'copies'}{printer.enabled && printer.isDefault && printer.autoPrint ? ' · Per-sale queuing available' : ''}</span>
            {printer.transport === 'epson_epos' && <span>Epson ePOS · {printer.address}</span>}
          </div>
          <div className="purchase-actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => edit(printer)}>Edit</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => perform(async () => {
              await editPrinter(printer.id, { enabled: !printer.enabled });
              return printer.enabled ? 'Printer disconnected.' : 'Printer enabled for this site.';
            })}>{printer.enabled ? 'Disconnect' : 'Connect'}</button>
            <button type="button" className="secondary" disabled={busy || !printer.enabled} onClick={() => test(printer)}>Print test receipt</button>
            {nativeEnabled && canPrintWithPasoFi(printer) && <button type="button" className="secondary"
              disabled={busy || !printer.enabled} onClick={() => testWithPasoFi(printer)}>Test in PasoFi</button>}
            {staff.role === 'admin' && printer.transport === 'epson_epos' && <button type="button" className="secondary"
              disabled={busy || !printer.enabled} onClick={() => { setCredential(null); setConfirmation({ printer, kind: 'credential' }); }}>Set up print worker</button>}
            <button type="button" className="secondary" disabled={busy} onClick={() => { setCredential(null); setConfirmation({ printer, kind: 'remove' }); }}>Remove printer</button>
          </div>
        </li>)}
      </ul>}
      {confirmation && <div className="notice">
        <p>{confirmation.kind === 'remove' ? `Remove ${confirmation.printer.name} and end its pending print requests?`
          : `Create a credential for ${confirmation.printer.name}? This replaces any previous worker credential.`}</p>
        <div className="purchase-actions">
          <button type="button" className="secondary" disabled={busy} onClick={confirm}>{confirmation.kind === 'remove' ? 'Confirm removal' : 'Create worker credential'}</button>
          <button type="button" className="secondary" onClick={() => setConfirmation(null)}>Cancel</button>
        </div>
      </div>}
      {credential && <div className="notice">
        <p>Keep this credential private. Enter it in this site’s print worker. This is the only time it appears.</p>
        <label>Site ID<input readOnly value={siteId} onFocus={event => event.currentTarget.select()} /></label>
        <label>Printer ID<input readOnly value={credential.printerId} onFocus={event => event.currentTarget.select()} /></label>
        <label>Worker credential<input readOnly value={credential.token} autoComplete="off" spellCheck={false} onFocus={event => event.currentTarget.select()} /></label>
        <button type="button" className="secondary" onClick={() => setCredential(null)}>Hide credential</button>
      </div>}
    </section>
    <section className="workspace-card">
      <h4>{editing ? 'Edit printer' : 'Add a printer'}</h4>
      <form className="form-grid" onSubmit={save}>
        <fieldset disabled={busy}>
          <label>Printer name<input required maxLength={80} value={draft.name} onChange={event => update('name', event.target.value)} /></label>
          <label>Connection<select value={draft.transport} disabled={!!editing} onChange={event => update('transport', event.target.value as PrinterTransport)}>
            <option value="system">System print dialog</option><option value="epson_epos">Epson ePOS through the site print worker</option>
          </select></label>
          {draft.transport === 'epson_epos' ? <label>Printer IP address<input required maxLength={15} inputMode="decimal" autoComplete="off"
            disabled={!!editing} placeholder="192.168.10.20" value={draft.address} onChange={event => update('address', event.target.value)} />
            <small>Use the printer’s private management-network address.</small></label>
            : <p>Choose an available operating-system printer in the print dialog. Set the roll width there to match this profile.</p>}
          <label>Paper width<select value={draft.paperWidth} onChange={event => update('paperWidth', Number(event.target.value) === 58 ? 58 : 80)}>
            <option value={58}>58 mm</option><option value={80}>80 mm</option>
          </select></label>
          <label>Copies<input type="number" required min={1} max={5} value={draft.copies || ''} onChange={event => update('copies', Number(event.target.value))} /></label>
          <label className="check-label"><input type="checkbox" checked={draft.enabled} onChange={event => update('enabled', event.target.checked)} />Use this printer at this site</label>
          <label className="check-label"><input type="checkbox" checked={isDefault} disabled={!draft.enabled} onChange={event => update('isDefault', event.target.checked)} />Default printer</label>
          <label className="check-label"><input type="checkbox" checked={draft.autoPrint} onChange={event => update('autoPrint', event.target.checked)} />Offer automatic queuing for a paid walk-in receipt when the agent opts in during the sale</label>
          {draft.autoPrint && draft.transport === 'system' && <small>Open the system print dialog from the receipt after the sale.</small>}
        </fieldset>
        <div className="purchase-actions">
          <button type="submit" className="secondary" disabled={busy}>{editing ? 'Save printer' : 'Add printer'}</button>
          {editing && <button type="button" className="secondary" disabled={busy} onClick={reset}>Cancel edit</button>}
        </div>
      </form>
    </section>
    <PrintHistory siteId={siteId} printers={printers} refreshVersion={revision + refreshVersion}
      requestingStaffId={staff.staffId} users={users} onResume={job => test(undefined, job)} busy={busy} />
  </>;
}

export default function PrinterCenter({ staff, users, sites, preferredSiteId, verify, refreshVersion = 0, onChanged, nativeEnabled = false }: {
  staff: Staff; users?: Staff[]; sites: Site[]; preferredSiteId?: string; verify: VerifyPrinterAccess; refreshVersion?: number; onChanged?: () => void; nativeEnabled?: boolean;
}) {
  const [selected, setSelected] = useState('');
  // Agents may sell and print at any physical site; the Online location has no counter.
  const choices = sites.filter(site => site.kind !== 'online');
  const site = choices.find(item => item.id === (selected || preferredSiteId))
    ?? (choices.length === 1 ? choices[0] : undefined);
  return <div className="printer-center">
    <section className="workspace-card form-grid printer-site-picker" aria-labelledby="printer-site-heading">
      <h3 id="printer-site-heading">Receipt printers</h3>
      <label>Site<select value={site?.id ?? ''} onChange={event => setSelected(event.target.value)}>
        <option value="" disabled>Choose a site</option>
        {choices.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </select></label>
      {!site && <p>{choices.length ? 'Choose a site to manage its printers and see print history.' : 'No sites are available.'}</p>}
    </section>
    {site && <PrinterSite key={`${staff.staffId}:${staff.version}:${site.id}`} siteId={site.id} staff={staff} users={users}
      verify={verify} refreshVersion={refreshVersion} onChanged={onChanged} nativeEnabled={nativeEnabled} />}
  </div>;
}
