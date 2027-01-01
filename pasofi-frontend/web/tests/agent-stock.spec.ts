import { expect, test, type Page, type Route } from '@playwright/test';
import { admin, answer, capabilities, chipo, day, expectPhoneLayout, farai, json, month, old, openAdmin, openAdminPage, savedOperations, tendai, verifyAndReturn, week, type Handler } from './admin-fixture';

// Giving stock of several bundles in one request, and taking it back.
type Row = { agentId: string; bundleId: string; quantity: number };
type Sent = { path: string; key: string; body: { agentId: string; reason: string; items?: { bundleId: string; quantity: number }[]; bundleId?: string; quantity?: number } };
const start = (): Row[] => [{ agentId: tendai.staffId, bundleId: week.id, quantity: 30 }, { agentId: tendai.staffId, bundleId: old.id, quantity: 4 }, { agentId: tendai.staffId, bundleId: day.id, quantity: 0 }, { agentId: farai.staffId, bundleId: day.id, quantity: 3 }];
/** Keeps the stock as the service does: one key is counted once, and a request moves all of its bundles or none. */
function ledger(rows = start()) {
  const sent: Sent[] = [], counted = new Set<string>();
  const apply = (request: Sent) => {
    if (counted.has(request.key)) return true;
    const sign = request.path.endsWith('/returns') ? -1 : 1, items = request.body.items ?? [{ bundleId: request.body.bundleId!, quantity: request.body.quantity! }];
    for (const item of items) { const row = rows.find(row => row.agentId === request.body.agentId && row.bundleId === item.bundleId); if (row) row.quantity += sign * item.quantity; else rows.push({ agentId: request.body.agentId, ...item }); }
    counted.add(request.key); return false;
  };
  const handle = (reply: (route: Route, request: Sent, attempt: number) => unknown = () => false): Handler => async (route, path, method) => {
    if (path.endsWith('/staff/inventory')) return answer(route, { inventory: rows });
    if (!/\/admin\/inventory\/(?:allocations|returns)$/.test(path) || method !== 'POST') return false;
    const request: Sent = { path, key: route.request().headers()['idempotency-key'], body: route.request().postDataJSON() }; sent.push(request);
    if (await reply(route, request, sent.length)) return true;
    const replayed = apply(request); return answer(route, { items: request.body.items?.map(item => ({ id: request.key, ...item })), replayed }, replayed ? 200 : 201);
  };
  return { rows, sent, apply, handle };
}
const agent = (page: Page) => page.getByRole('combobox', { name: 'Agent', exact: true }), number = (page: Page, bundle: { id: string }) => page.locator(`.stock-rows input[name="${bundle.id}"]`);
const reason = (page: Page) => page.getByRole('textbox', { name: 'Reason', exact: true }), result = (page: Page) => page.locator('.stock-form .feedback');
const give = (page: Page) => page.getByRole('button', { name: 'Give stock', exact: true }), take = (page: Page) => page.getByRole('button', { name: 'Take back', exact: true }), again = (page: Page) => page.getByRole('button', { name: 'Send it again', exact: true });
const takeBack = (page: Page) => page.getByRole('radio', { name: 'Take back' }).check();
const rowNames = (page: Page) => page.locator('.stock-rows li label > span').allInnerTexts().then(texts => texts.map(text => text.replace(/\s+/g, ' ')));

test('an administrator gives several bundles in one request and reads what the agent now has', async ({ page }) => {
  const stock = ledger(); await openAdmin(page, stock.handle()); await openAdminPage(page, 'Agent stock');
  await expect(give(page)).toHaveCount(0); await expect(page.locator('.stock-rows')).toHaveCount(0);
  await expect(agent(page).locator('option')).toHaveText(['Choose an approved agent', 'Chipo · chipo@staff.invalid', 'Tendai · tendai@staff.invalid']);
  await agent(page).selectOption(tendai.staffId);
  // Every bundle on sale, and no withdrawn one. The label belongs to its field.
  expect(await rowNames(page)).toEqual(['1 GB · 1 day $0.50 · Has 0', '5 GB · 7 days $1.00 · Has 30', '20 GB · 30 days $5.00 · Has 0']);
  await page.getByLabel('5 GB · 7 days').fill('10'); await number(page, month).fill('5'); await number(page, day).fill('0'); await reason(page).fill('Vouchers for the weekend');
  await give(page).click();
  await expect(result(page)).toHaveText('Tendai now has: 40 of 5 GB · 7 days (10 added) 5 of 20 GB · 30 days (5 added)', { useInnerText: false }); await expect(result(page)).toBeFocused();
  expect(stock.sent).toEqual([{ path: '/api/admin/inventory/allocations', key: expect.stringMatching(/^[a-f0-9-]{36}$/), body: { agentId: tendai.staffId, items: [{ bundleId: week.id, quantity: 10 }, { bundleId: month.id, quantity: 5 }], reason: 'Vouchers for the weekend' } }]);
  // The list is ready for the next agent, and nothing can be given a second time by accident.
  await expect(number(page, week)).toHaveValue(''); await expect(number(page, month)).toHaveValue(''); await expect(reason(page)).toHaveValue('Vouchers for the weekend'); await expect(agent(page)).toHaveValue(tendai.staffId);
  expect(await rowNames(page)).toContain('5 GB · 7 days $1.00 · Has 40');
  await give(page).click(); await expect(result(page)).toHaveText('Enter a number for at least one bundle.');
  expect(stock.sent).toHaveLength(1); expect(await savedOperations(page)).toEqual([]);
  const other = agent(page).selectOption(chipo.staffId); await other; await expect(result(page)).toHaveCount(0); expect(await rowNames(page)).toContain('5 GB · 7 days $1.00 · Has 0');
});

test('one bundle is answered in one sentence, and wrong numbers are named before anything is sent', async ({ page }) => {
  const stock = ledger(); await openAdmin(page, stock.handle()); await openAdminPage(page, 'Agent stock'); await agent(page).selectOption(tendai.staffId); await reason(page).fill('Vouchers for the weekend');
  for (const wrong of ['1.5', '-3', 'ten', '200000']) { await number(page, week).fill(wrong); await expect(number(page, week)).toHaveAttribute('aria-invalid', 'true'); await give(page).click(); await expect(result(page)).toHaveText('Enter a whole number for 5 GB · 7 days, at most 100,000.'); }
  await number(page, week).fill('10'); await expect(number(page, week)).not.toHaveAttribute('aria-invalid', 'true');
  await reason(page).fill('Too short'); await give(page).click(); await expect(result(page)).toHaveText('Enter a reason of at least 10 characters.');
  expect(stock.sent).toEqual([]);
  await reason(page).fill('Vouchers for the weekend'); await give(page).click(); await expect(result(page)).toHaveText('Tendai now has 40 of 5 GB · 7 days (10 added).');
});

test('taking back lists only what the agent still has and refuses more before sending', async ({ page }) => {
  const stock = ledger(); await openAdmin(page, stock.handle()); await openAdminPage(page, 'Agent stock'); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('7'); await takeBack(page);
  // The agent stays chosen; a number typed for giving never becomes one for taking back.
  await expect(agent(page)).toHaveValue(tendai.staffId); await expect(number(page, week)).toHaveValue('');
  expect(await rowNames(page)).toEqual(['5 GB · 7 days $1.00 · Has 30', '3 GB · 7 days $0.80 · Has 4 · No longer on sale']);
  await reason(page).fill('Unsold after the market'); await number(page, week).fill('31'); await number(page, old).fill('5');
  await take(page).click(); await expect(result(page)).toHaveText('Tendai has only 30 of 5 GB · 7 days and 4 of 3 GB · 7 days.'); await expect(number(page, week)).toHaveAttribute('aria-invalid', 'true');
  expect(stock.sent).toEqual([]);
  await number(page, week).fill('20'); await number(page, old).fill(''); await take(page).click();
  await expect(result(page)).toHaveText('Tendai now has 10 of 5 GB · 7 days (20 taken back).'); await expect(result(page)).toBeFocused();
  expect(stock.sent).toEqual([{ path: '/api/admin/inventory/returns', key: expect.any(String), body: { agentId: tendai.staffId, items: [{ bundleId: week.id, quantity: 20 }], reason: 'Unsold after the market' } }]);
  await page.getByRole('radio', { name: 'Give stock' }).check(); await expect(number(page, week)).toHaveValue('7');
});

test('stock comes back from an agent who has left', async ({ page }) => {
  const stock = ledger(); await openAdmin(page, stock.handle()); await openAdminPage(page, 'Agent stock');
  await expect(page.locator('.stock-holders > li').filter({ hasText: 'Farai' })).toContainText('No longer an agent');
  await takeBack(page); await expect(agent(page).locator('option')).toHaveText(['Choose an agent', 'Farai · farai@staff.invalid · no longer an agent', 'Tendai · tendai@staff.invalid']);
  await agent(page).selectOption(farai.staffId); await number(page, day).fill('3'); await reason(page).fill('Farai has left the team'); await take(page).click();
  await expect(result(page)).toHaveText('Farai now has 0 of 1 GB · 1 day (3 taken back).'); await expect(page.getByText('Farai has no stock left.', { exact: true })).toBeVisible();
  await page.getByRole('radio', { name: 'Give stock' }).check(); await expect(agent(page)).toHaveValue('');
});

test('a bundle sold in the meantime is named, the stock is read again and the numbers stay', async ({ page }) => {
  const stock = ledger(); await openAdmin(page, stock.handle((route, _request, attempt) => {
    if (attempt > 1) return false;
    stock.rows.find(row => row.bundleId === week.id)!.quantity = 8; stock.rows.find(row => row.bundleId === old.id)!.quantity = 0; return answer(route, { error: 'insufficient_stock', bundleId: week.id }, 409);
  }));
  await openAdminPage(page, 'Agent stock'); await takeBack(page); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('20'); await number(page, old).fill('4'); await reason(page).fill('Unsold after the market'); await take(page).click();
  await expect(result(page)).toHaveText('Tendai now has only 8 of 5 GB · 7 days and 0 of 3 GB · 7 days. Nothing was taken back. Change the number, then try again.'); await expect(result(page)).toBeFocused();
  expect(await rowNames(page)).toEqual(['5 GB · 7 days $1.00 · Has 8', '3 GB · 7 days $0.80 · Has 0 · No longer on sale']);
  await expect(number(page, week)).toHaveValue('20'); await expect(number(page, old)).toHaveValue('4'); await expect(reason(page)).toHaveValue('Unsold after the market'); expect(await savedOperations(page)).toEqual([]);
  await number(page, week).fill('8'); await number(page, old).fill(''); await take(page).click();
  await expect(result(page)).toHaveText('Tendai now has 0 of 5 GB · 7 days (8 taken back).'); expect(stock.sent[1].key).not.toBe(stock.sent[0].key);
});

test('a refused bundle is named even when the stock cannot be read again', async ({ page }) => {
  let down = false; const stock = ledger();
  const handle = stock.handle((route, request) => { down = true; return answer(route, request.path.endsWith('/returns') ? { error: 'insufficient_stock', bundleId: week.id } : { error: 'site_or_bundle_unavailable', bundleId: month.id }, 409); });
  await openAdmin(page, (route, path, method) => down && path === '/api/staff/inventory' ? answer(route, { error: 'unavailable' }, 503) : handle(route, path, method));
  await openAdminPage(page, 'Agent stock'); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('1'); await number(page, month).fill('2'); await reason(page).fill('Vouchers for the weekend'); await give(page).click();
  await expect(result(page)).toHaveText('20 GB · 30 days is no longer available. No stock was given. Choose Refresh, then check the list.'); await expect(number(page, month)).toHaveValue('2');
  await takeBack(page); await number(page, week).fill('5'); await reason(page).fill('Unsold after the market'); await take(page).click();
  await expect(result(page)).toHaveText('Tendai has less of 5 GB · 7 days now. Nothing was taken back. Choose Refresh, check the numbers, then try again.'); await expect(number(page, week)).toHaveValue('5'); expect(await savedOperations(page)).toEqual([]);
});

for (const back of [false, true]) test(`${back ? 'taking back' : 'giving'} stopped by the sign-in check comes back filled in and is sent as a new request`, async ({ page }) => {
  let verified = false; const stock = ledger(); await openAdmin(page, stock.handle(route => !verified && answer(route, { error: 'staff_mfa_required' }, 428)));
  await openAdminPage(page, 'Agent stock'); if (back) await takeBack(page); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await reason(page).fill('Counted with the agent');
  const send = back ? take(page) : give(page); await send.click();
  await expect(result(page)).toHaveText('Nothing was sent yet. Confirm it’s you at the top of this page, then press the button again.'); await expect(again(page)).toHaveCount(0); expect(await savedOperations(page)).toEqual([]);
  await verifyAndReturn(page); verified = true;
  await expect(page.locator('.admin-page-head h3')).toHaveText('Agent stock'); await expect(page.getByRole('radio', { name: back ? 'Take back' : 'Give stock' })).toBeChecked();
  await expect(agent(page)).toHaveValue(tendai.staffId); await expect(number(page, week)).toHaveValue('10'); await expect(reason(page)).toHaveValue('Counted with the agent');
  await send.click(); await expect(result(page)).toHaveText(back ? 'Tendai now has 20 of 5 GB · 7 days (10 taken back).' : 'Tendai now has 40 of 5 GB · 7 days (10 added).');
  expect(stock.sent).toHaveLength(2); expect(stock.sent[1].body).toEqual(stock.sent[0].body); expect(stock.sent[1].key).not.toBe(stock.sent[0].key);
});

for (const back of [false, true]) test(`${back ? 'taking back' : 'giving'} without an answer is repeated exactly, also after a reload, and counts once`, async ({ page }) => {
  const stock = ledger(); await openAdmin(page, stock.handle(async (route, request, attempt) => {
    if (attempt === 1) { stock.apply(request); await route.abort('failed'); return true; }
    return attempt === 2 && answer(route, { error: 'unavailable' }, 503);
  }));
  await openAdminPage(page, 'Agent stock'); if (back) await takeBack(page); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await number(page, back ? old : month).fill('2'); await reason(page).fill('Counted with the agent');
  await (back ? take(page) : give(page)).click();
  await expect(result(page)).toHaveText('No answer yet. Send it again to see the result. It is counted once.');
  // Only the same request can follow, whatever page is opened in between.
  const notice = page.getByText(`No answer yet: ${back ? 'taking back ' : ''}10 of 5 GB · 7 days and 2 of ${back ? '3 GB · 7 days from' : '20 GB · 30 days for'} Tendai`, { exact: true });
  await expect(notice).toBeVisible(); await expect(agent(page)).toHaveCount(0); await expect(page.getByRole('radio', { name: 'Give stock' })).toBeDisabled(); expect(await savedOperations(page)).toHaveLength(1);
  await again(page).click(); await expect(result(page)).toContainText('The service is temporarily unavailable.'); await expect(again(page)).toBeEnabled();
  await page.reload(); await openAdminPage(page, 'Overview'); await page.getByRole('listitem').filter({ hasText: 'One stock request has no answer yet' }).getByRole('button').click();
  await expect(notice).toBeVisible(); await again(page).click();
  await expect(result(page)).toHaveText(back ? 'Tendai now has: 20 of 5 GB · 7 days (10 taken back) 2 of 3 GB · 7 days (2 taken back)' : 'Tendai now has: 40 of 5 GB · 7 days (10 added) 2 of 20 GB · 30 days (2 added)');
  expect(stock.sent).toHaveLength(3); expect(stock.sent[1]).toEqual(stock.sent[0]); expect(stock.sent[2]).toEqual(stock.sent[0]); expect(await savedOperations(page)).toEqual([]);
  await openAdminPage(page, 'Overview'); await expect(page.getByText('One stock request has no answer yet')).toHaveCount(0);
});

test('a repeated request that is refused after a reload can be corrected with its numbers still there', async ({ page }) => {
  const stock = ledger(); await openAdmin(page, stock.handle(async (route, _request, attempt) => {
    if (attempt === 1) { await route.abort('failed'); return true; }
    if (attempt > 2) return false;
    stock.rows.find(row => row.bundleId === week.id)!.quantity = 6; return answer(route, { error: 'insufficient_stock', bundleId: week.id }, 409);
  }));
  await openAdminPage(page, 'Agent stock'); await takeBack(page); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await reason(page).fill('Unsold after the market'); await take(page).click(); await expect(again(page)).toBeVisible();
  await page.reload(); await openAdminPage(page, 'Agent stock'); await again(page).click();
  await expect(result(page)).toHaveText('Tendai now has only 6 of 5 GB · 7 days. Nothing was taken back. Change the number, then try again.');
  await expect(number(page, week)).toHaveValue('10'); await expect(reason(page)).toHaveValue('Unsold after the market'); await number(page, week).fill('6'); await take(page).click();
  await expect(result(page)).toHaveText('Tendai now has 0 of 5 GB · 7 days (6 taken back).'); expect(stock.sent[2].key).not.toBe(stock.sent[1].key);
});

for (const back of [false, true]) test(`signing out with an unanswered ${back ? 'take-back' : 'stock request'} warns first`, async ({ page }) => {
  let logouts = 0; const stock = ledger(), lost = stock.handle(async (route, request) => { stock.apply(request); await route.abort('failed'); return true; });
  await openAdmin(page, (route, path, method) => {
    if (path === '/api/session') return answer(route, { error: 'not_authenticated' }, 401);
    if (path === '/api/staff/session' && method === 'DELETE') { logouts++; return answer(route, {}); }
    return lost(route, path, method);
  });
  await openAdminPage(page, 'Agent stock'); if (back) await takeBack(page); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await reason(page).fill('Counted with the agent');
  await (back ? take(page) : give(page)).click(); await expect(again(page)).toBeVisible();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText(`hasn’t confirmed a stock ${back ? 'return' : 'request'} yet`); expect(logouts).toBe(0); expect(await savedOperations(page)).toHaveLength(1);
  await page.getByRole('button', { name: 'Sign out anyway' }).click(); await expect.poll(() => logouts).toBe(1); await expect.poll(() => savedOperations(page)).toEqual([]);
});

test('a take-back the service does not know yet is not called unanswered', async ({ page }) => {
  const stock = ledger(); await openAdmin(page, stock.handle((route, request) => request.path.endsWith('/returns') && answer(route, { error: 'not_found' }, 404)));
  await openAdminPage(page, 'Agent stock'); await takeBack(page); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await reason(page).fill('Counted with the agent'); await take(page).click();
  await expect(result(page)).toHaveText('Nothing was taken back. This isn’t available right now. Reload the page, then try again.');
  expect(await savedOperations(page)).toEqual([]); await expect(page.getByRole('radio', { name: 'Give stock' })).toBeEnabled(); await expect(number(page, week)).toHaveValue('10');
});

test('a request saved by the earlier single form is repeated in its own shape', async ({ page }) => {
  const body = { agentId: tendai.staffId, bundleId: week.id, quantity: 3, reason: 'Three for the reviewed pilot' }, key = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', stock = ledger();
  await page.addInitScript(([name, value]) => { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); sessionStorage.setItem(name, value); } }, [`pamofi.operation:staff:${admin.staffId}:allocation`, JSON.stringify({ key, payload: JSON.stringify(body) })]);
  await openAdmin(page, stock.handle()); await openAdminPage(page, 'Agent stock'); await expect(page.getByText('No answer yet: 3 of 5 GB · 7 days for Tendai', { exact: true })).toBeVisible();
  await again(page).click(); await expect(result(page)).toHaveText('Tendai now has 33 of 5 GB · 7 days (3 added).'); expect(stock.sent).toEqual([{ path: '/api/admin/inventory/allocations', key, body }]);
});

test('without a connection nothing is sent or saved, and an ended access says so', async ({ page }) => {
  let session: 'open' | 'offline' | 401 | 403 = 'open'; const stock = ledger(), handle = stock.handle();
  await openAdmin(page, async (route, path, method) => {
    if (path === '/api/staff/session' && session === 'offline') { await route.abort('internetdisconnected'); return true; }
    if (path === '/api/staff/session' && session !== 'open') return answer(route, { error: session === 401 ? 'not_authenticated' : 'staff_not_approved' }, session as number);
    return handle(route, path, method);
  });
  await openAdminPage(page, 'Agent stock'); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await reason(page).fill('Vouchers for the weekend');
  session = 'offline'; await give(page).click(); await expect(result(page)).toHaveText('Nothing was sent. Check your connection, then try again.'); await expect(number(page, week)).toHaveValue('10');
  session = 403; await give(page).click(); await expect(page.locator('.admin-panel > .feedback')).toContainText('Your account is not allowed to do this.'); await expect(page.locator('.stock-form')).toHaveCount(0);
  // What was typed is still there once the access is back.
  session = 'open'; await page.getByRole('button', { name: 'Refresh administration' }).click(); await expect(number(page, week)).toHaveValue('10');
  session = 401; await give(page).click(); await expect(page.locator('.admin-panel > .feedback')).toContainText('Your session or verification has expired.');
  expect(stock.sent).toEqual([]); expect(await savedOperations(page)).toEqual([]);
});

test('what was typed survives a look at another page', async ({ page }) => {
  const stock = ledger(); await openAdmin(page, stock.handle()); await openAdminPage(page, 'Agent stock'); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await reason(page).fill('Vouchers for the weekend');
  await openAdminPage(page, 'Bundles'); await expect(page.locator('.stock-form')).toHaveCount(0); await openAdminPage(page, 'Agent stock');
  await expect(number(page, week)).toHaveValue('10'); await expect(reason(page)).toHaveValue('Vouchers for the weekend');
});

test('an answer that arrives while another page is open is not lost and cannot be given twice', async ({ page }) => {
  let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; }), stock = ledger(); await openAdmin(page, stock.handle(async () => { await held; return false; }));
  await openAdminPage(page, 'Agent stock'); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await reason(page).fill('Vouchers for the weekend'); await give(page).click();
  await expect.poll(() => stock.sent.length).toBe(1); await openAdminPage(page, 'Sites'); await openAdminPage(page, 'Agent stock'); await expect(give(page)).toBeDisabled();
  release(); await expect(result(page)).toHaveText('Tendai now has 40 of 5 GB · 7 days (10 added).'); await expect(number(page, week)).toHaveValue(''); expect(await savedOperations(page)).toEqual([]);
});

for (const back of [false, true]) test(`${back ? 'taking back' : 'giving'} counts once when the workspace is closed before a slow answer and opened again`, async ({ page }) => {
  let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; }), stock = ledger();
  await openAdmin(page, stock.handle(async (_route, _request, attempt) => { if (attempt === 1) await held; return false; })); await openAdminPage(page, 'Agent stock'); if (back) await takeBack(page);
  await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await reason(page).fill('Counted with the agent'); await (back ? take(page) : give(page)).click(); await expect.poll(() => stock.sent.length).toBe(1);
  await page.getByRole('button', { name: 'Close staff workspace' }).click(); await page.goBack(); await openAdminPage(page, 'Agent stock'); await expect(again(page)).toBeEnabled();
  // The first copy of the page gets its answer now and clears the saved request. This copy still asks for the same one.
  release(); await expect.poll(() => savedOperations(page)).toEqual([]); await again(page).click();
  await expect(result(page)).toHaveText(back ? 'Tendai now has 20 of 5 GB · 7 days (10 taken back).' : 'Tendai now has 40 of 5 GB · 7 days (10 added).'); expect(stock.sent).toHaveLength(2); expect(stock.sent[1]).toEqual(stock.sent[0]); expect(await savedOperations(page)).toEqual([]);
});

test('a late answer to an earlier request never clears a newer one', async ({ page }) => {
  let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; }), stock = ledger();
  await openAdmin(page, stock.handle(async (route, request, attempt) => {
    if (attempt === 1) { stock.apply(request); await held; return answer(route, { items: [], replayed: false }, 201); }
    if (attempt === 3) { await route.abort('failed'); return true; }
    return false;
  }));
  await openAdminPage(page, 'Agent stock'); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await reason(page).fill('Counted with the agent'); await give(page).click(); await expect.poll(() => stock.sent.length).toBe(1);
  await page.getByRole('button', { name: 'Close staff workspace' }).click(); await page.goBack(); await openAdminPage(page, 'Agent stock'); await again(page).click(); await expect(result(page)).toHaveText('Tendai now has 40 of 5 GB · 7 days (10 added).');
  await number(page, month).fill('2'); await give(page).click(); await expect(again(page)).toBeVisible(); const saved = await savedOperations(page); expect(saved).toHaveLength(1);
  const late = page.waitForResponse(response => response.url().endsWith('/allocations')); release(); await late; await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
  expect(await savedOperations(page)).toEqual(saved); await again(page).click(); await expect(result(page)).toHaveText('Tendai now has 2 of 20 GB · 30 days (2 added).'); expect(stock.sent[3]).toEqual(stock.sent[2]);
});

test('an answer that arrived on another page is shown when Agent stock is opened again', async ({ page }) => {
  let release = () => {}, refuse = false; let held = new Promise<void>(resolve => { release = resolve; }); const stock = ledger(), refresh = page.getByRole('button', { name: 'Refresh administration' });
  await openAdmin(page, stock.handle(async route => { await held; if (!refuse) return false; stock.rows.find(row => row.bundleId === week.id)!.quantity = 8; return answer(route, { error: 'insufficient_stock', bundleId: week.id }, 409); }));
  await openAdminPage(page, 'Agent stock'); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await reason(page).fill('Counted with the agent'); await give(page).click(); await expect.poll(() => stock.sent.length).toBe(1);
  await openAdminPage(page, 'Sites'); await expect(refresh).toBeDisabled(); release(); await expect(refresh).toBeEnabled(); await expect(page.getByText('Tendai now has', { exact: false })).toHaveCount(0);
  await openAdminPage(page, 'Agent stock'); await expect(result(page)).toHaveText('Tendai now has 40 of 5 GB · 7 days (10 added).'); await expect(result(page)).toBeFocused();
  // It is shown once.
  await openAdminPage(page, 'Sites'); await openAdminPage(page, 'Agent stock'); await expect(result(page)).toHaveCount(0);
  held = new Promise<void>(resolve => { release = resolve; }); refuse = true; await takeBack(page); await number(page, week).fill('20'); await reason(page).fill('Unsold after the market'); await take(page).click(); await expect.poll(() => stock.sent.length).toBe(2);
  await openAdminPage(page, 'Sites'); release(); await expect(refresh).toBeEnabled(); await openAdminPage(page, 'Agent stock');
  await expect(result(page)).toHaveText('Tendai now has only 8 of 5 GB · 7 days. Nothing was taken back. Change the number, then try again.'); await expect(number(page, week)).toHaveValue('20');
});

test('taking back reads the rest of a long team by itself before it says that nobody has stock', async ({ page }) => {
  const stock = ledger([{ agentId: tendai.staffId, bundleId: week.id, quantity: 30 }]), handle = stock.handle();
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await openAdmin(page, async (route, path, method) => {
    if (path !== '/api/staff/users') return handle(route, path, method);
    if (!new URL(route.request().url()).searchParams.has('after')) return answer(route, { users: [admin, chipo], nextCursor: chipo.staffId });
    await held; return answer(route, { users: [tendai], nextCursor: null });
  });
  await openAdminPage(page, 'Agent stock'); await takeBack(page); await expect(agent(page)).toBeVisible(); await expect(page.getByText('No agent has stock to take back.')).toHaveCount(0);
  release(); await expect(agent(page).getByRole('option', { name: /^Tendai/ })).toBeAttached(); await agent(page).selectOption(tendai.staffId); expect(await rowNames(page)).toEqual(['5 GB · 7 days $1.00 · Has 30']);
});

test('unlimited bundles come back through the newer contract', async ({ page }) => {
  const unlimited = { id: 'unlimited-1d-v1', price_minor: 100, currency: 'USD', allowance_type: 'time_only', byte_limit: null, validity_seconds: 86_400, published: true }, stock = ledger([{ agentId: tendai.staffId, bundleId: unlimited.id, quantity: 9 }]), handle = stock.handle();
  await openAdmin(page, (route, path, method) => path === '/api/v2/admin/bundles' ? answer(route, { products: [{ ...week, allowance_type: 'metered' }, unlimited], currencies: ['USD'] }) : handle(route, path, method), { allowanceContractVersion: 2 });
  await openAdminPage(page, 'Agent stock'); await takeBack(page); await agent(page).selectOption(tendai.staffId); await number(page, unlimited).fill('4'); await reason(page).fill('Unsold after the market'); await take(page).click();
  await expect(result(page)).toHaveText('Tendai now has 5 of Unlimited data · 1 day (4 taken back).'); expect(stock.sent[0].path).toBe('/api/v2/admin/inventory/returns');
});

for (const flag of [undefined, false]) test(`an older service (stockReturns ${flag}) keeps the single form`, async ({ page }) => {
  const stock = ledger(), handle = stock.handle();
  await openAdmin(page, (route, path, method) => { if (path === '/api/capabilities') { const { stockReturns: _new, ...older } = capabilities; return json(route, flag === undefined ? older : { ...older, stockReturns: flag }).then(() => true); } return handle(route, path, method); });
  await openAdminPage(page, 'Agent stock'); await expect(page.getByRole('combobox', { name: 'Bundle', exact: true })).toBeVisible(); await expect(page.getByText('Take back')).toHaveCount(0); await expect(page.locator('.stock-form')).toHaveCount(0);
  await agent(page).selectOption(tendai.staffId); await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption(week.id); await page.getByLabel('Quantity').fill('3'); await reason(page).fill('Vouchers for the weekend'); await give(page).click();
  await expect(page.getByText('Tendai now has 33 of 5 GB · 7 days (3 added).', { exact: true })).toBeFocused(); expect(stock.sent[0].body).toEqual({ agentId: tendai.staffId, bundleId: week.id, quantity: 3, reason: 'Vouchers for the weekend' });
});

test('a service set back to an older version keeps an unanswered request for several bundles', async ({ page }) => {
  let older = false; const stock = ledger(), handle = stock.handle(async route => { if (older) return false; await route.abort('failed'); return true; });
  await openAdmin(page, (route, path, method) => path === '/api/capabilities' ? answer(route, { ...capabilities, stockReturns: !older }) : handle(route, path, method));
  await openAdminPage(page, 'Agent stock'); await agent(page).selectOption(tendai.staffId); await number(page, week).fill('10'); await number(page, month).fill('2'); await reason(page).fill('Vouchers for the weekend'); await give(page).click(); await expect(again(page)).toBeVisible();
  older = true; await page.reload(); await openAdminPage(page, 'Agent stock');
  await expect(page.getByText('A request for several bundles has no answer yet.', { exact: true })).toBeVisible(); await expect(give(page)).toBeDisabled(); await expect(agent(page)).toBeDisabled(); await expect(page.getByText('undefined')).toHaveCount(0); expect(await savedOperations(page)).toHaveLength(1);
  // The same request goes out again once the service has the list back.
  older = false; await page.reload(); await openAdminPage(page, 'Agent stock'); await expect(page.getByText('No answer yet: 10 of 5 GB · 7 days and 2 of 20 GB · 30 days for Tendai', { exact: true })).toBeVisible(); expect(stock.sent).toHaveLength(1);
});

for (const width of [360, 320]) test(`the stock list fits a phone of ${width} px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 700 }); const stock = ledger(), long = { ...tendai, displayName: 'Tendai Longname Nhamodzenyika', email: 'tendai.longname.nhamodzenyika@staff.invalid' }, handle = stock.handle();
  await openAdmin(page, (route, path, method) => path === '/api/staff/users' ? answer(route, { users: [admin, long, farai], nextCursor: farai.staffId }) : handle(route, path, method));
  await openAdminPage(page, 'Agent stock'); await agent(page).selectOption(tendai.staffId); await expectPhoneLayout(page, '.admin-panel');
  await takeBack(page); await number(page, week).fill('5'); await number(page, old).fill('2'); await reason(page).fill('Unsold after the market'); for (const holder of await page.locator('.stock-holders summary').all()) await holder.click();
  await expectPhoneLayout(page, '.admin-panel'); await take(page).click(); await expect(result(page)).toBeInViewport(); await expectPhoneLayout(page, '.admin-panel');
});
