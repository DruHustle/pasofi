// Isolated simulator investigation only. There is no bridge call, storage write,
// element geometry query or network request in an input listener. A fixed native command
// reads the bounded buffer only after the original UI observation has finished.
export const headerDiagnosticKinds = [
  'READY', 'RENDER_COMMITTED', 'AVATAR_CLICK', 'BRAND_CLICK',
  'OPEN_ENTER', 'OPEN_ABORTED', 'OPEN_STATE_REQUESTED', 'OPEN_SCROLL_DONE', 'OPEN_THROW',
  'LEAVE_ENTER', 'LEAVE_REFRESH_DONE', 'CHECKOUT_CLEAR_DONE', 'HISTORY_BEFORE', 'HISTORY_AFTER', 'LEAVE_STATE_REQUESTED', 'LEAVE_THROW',
  'CHOOSE_ENTER', 'CHOOSE_STATE_REQUESTED', 'CHOOSE_SCROLL_DONE',
  'ACCOUNT_RENDER_ERROR', 'WINDOW_ERROR', 'UNHANDLED_REJECTION',
  'POINTERDOWN_C', 'POINTERDOWN_B', 'POINTERUP_C', 'POINTERUP_B', 'POINTERCANCEL_C', 'POINTERCANCEL_B',
  'MOUSEDOWN_C', 'MOUSEDOWN_B', 'MOUSEUP_C', 'MOUSEUP_B', 'CLICK_C', 'CLICK_B',
] as const;
type Kind = typeof headerDiagnosticKinds[number];
type Row = [number, number, Kind, number[]];
const kinds = new Set<string>(headerDiagnosticKinds);
const valueCount = 19;
const boundedNumber = (value: number) => Number.isFinite(value) && Math.abs(value) <= 1e15;

export function createHeaderTrace(limit = 4096) {
  const rows: Row[] = [];
  let dropped = 0;
  return {
    append(kind: Kind, values: readonly number[], epochMs = Date.now()) {
      if (!kinds.has(kind) || values.length !== valueCount || !boundedNumber(epochMs) || !values.every(boundedNumber)) return;
      // Preserve the first failure if the observation exceeds the fixed bound.
      if (rows.length >= limit) { dropped += 1; return; }
      rows.push([rows.length + 1, Math.round(epochMs), kind, values.map(value => Math.round(value * 1000) / 1000)]);
    },
    snapshot() { return { version: 1, dropped, rows: rows.map(([n, t, k, v]) => [n, t, k, [...v]]) }; },
  };
}

const enabled = import.meta.env?.VITE_PASOFI_HEADER_DIAGNOSTICS === '1';
const trace = enabled ? createHeaderTrace() : null;
const routes = { home: 0, bundles: 1, history: 2, account: 3, help: 4, locations: 5 } as const;
let route = -1;
let account = -1;

// Only fixed control categories are retained; never text, field values, URLs,
// account identifiers, error messages or native request/response contents.
function targetCode(target: EventTarget | null): number {
  if (!(target instanceof Element)) return 0;
  if (target.closest('.mobile-brand')) return 1;
  if (target.closest('.mobile-avatar-button')) return 2;
  if (target.closest('.mobile-header .mobile-icon-button')) return 3;
  const control = target.closest('.mobile-nav > button');
  const index = control?.parentElement ? Array.from(control.parentElement.children).indexOf(control) : -1;
  return index >= 0 && index <= 3 ? index + 4 : 0;
}

function values(event?: Event): number[] {
  let x = -1, y = -1;
  if (event && 'clientX' in event && 'clientY' in event) {
    x = Number(event.clientX); y = Number(event.clientY);
  }
  const viewport = window.visualViewport;
  return [
    event ? targetCode(event.target) : 0, route, account, x, y,
    window.scrollX, window.scrollY, viewport?.offsetTop ?? -1, viewport?.pageTop ?? -1,
    viewport?.height ?? -1, viewport?.scale ?? -1, window.innerWidth, window.innerHeight,
    Number(event?.defaultPrevented ?? false), event?.eventPhase ?? 0, Number(event?.isTrusted ?? false),
    ['loading', 'interactive', 'complete'].indexOf(document.readyState), Number(document.hidden), event?.timeStamp ?? -1,
  ];
}

export function recordHeaderDiagnostic(kind: Kind): void {
  if (trace) trace.append(kind, values());
}

export function recordHeaderRender(tab: keyof typeof routes, accountOpen: boolean): void {
  if (!trace) return;
  route = routes[tab]; account = Number(accountOpen);
  recordHeaderDiagnostic('RENDER_COMMITTED');
}

if (trace) {
  Object.defineProperty(window, '__PASOFI_HEADER_DIAGNOSTICS_V1__', { value: () => trace.snapshot() });
  // Native UITouch is already captured by the window. Do not register a new
  // DOM touch handler, which could change WebKit's touch-delivery fast path.
  for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'mousedown', 'mouseup', 'click']) {
    for (const capture of [true, false]) {
      const kind = `${type.toUpperCase()}_${capture ? 'C' : 'B'}` as Kind;
      window.addEventListener(type, event => trace.append(kind, values(event)), { capture, passive: true });
    }
  }
  window.addEventListener('error', () => recordHeaderDiagnostic('WINDOW_ERROR'), { passive: true });
  window.addEventListener('unhandledrejection', () => recordHeaderDiagnostic('UNHANDLED_REJECTION'), { passive: true });
  recordHeaderDiagnostic('READY');
}
