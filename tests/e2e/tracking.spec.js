// Tracking screens end to end, against the real server (2026-12-10): the Daily summary, the Customer
// statement and the Office alerts. The unit tests (scripts/bughunt/feat-*.test.js) cover each screen's
// rules in a sandbox; this spec proves the parts only a browser and a server can: the lazy bundle
// brings the screens, the client and server of the alerts agree on their routes, and the numbers on
// screen are the app's own.
//
// Run one engine: npx playwright test tests/e2e/tracking.spec.js --project=desktop-chromium
const { test, expect } = require('@playwright/test');

const ADMIN_EMAIL = 'e2e.admin@albayan.example.com';
const ADMIN_PASSWORD = 'E2eAdminPassword123!';
let serialCounter = 70;

async function signIn(page) {
  await page.goto('/');
  const chooser = page.getByRole('button', { name: 'Use another account', exact: true });
  if (await chooser.isVisible().catch(() => false)) await chooser.click();
  await expect(page.locator('#login-form')).toBeVisible();
  await page.locator('#login-email').fill(ADMIN_EMAIL);
  await page.locator('#login-password').fill(ADMIN_PASSWORD);
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().includes('/api/auth/login')),
    page.locator('#login-form button[type="submit"]').click()
  ]);
  expect(response.ok()).toBe(true);
  await page.waitForFunction(() => !!state.currentUser?.id && typeof _serverLiveSync !== 'undefined' && !!_serverLiveSync.timer, null, { timeout: 30000 });
}

// A customer with one receipt paid today ($20 = 100 LYD) and one unpaid office receipt written 60 days
// ago ($50 = 250 LYD), through the app's own save path.
async function seedCustomer(page, tag) {
  serialCounter += 1;
  const serial = `${Date.now()}${serialCounter}`;
  return page.evaluate(async ({ tag, serial }) => {
    const now = new Date();
    const old = new Date(now.getTime() - 60 * 86400000).toISOString();
    const customer = { id: generateId('cust'), name: `Tracking ${tag}`, phones: [`092${Date.now().toString().slice(-7)}`], platform: 'Facebook', joinDate: old, profileLinks: [] };
    if (!await addRecord(state.customers, customer)) throw new Error('Customer seed failed');
    const paid = {
      id: generateId('receipt'), recordType: 'receipt', createdAt: now.toISOString(), customerId: customer.id, customerName: customer.name,
      serialNumber: `${serial}1`, status: 'Paid', isPaid: true, amountUSD: 20, amountLocal: 100, exchangeRate: 5,
      collectionDate: now.toISOString(), deliveryStatus: 'Office', statusDetail: { paidCollection: 'office' },
      payments: [{ method: 'Cash (LYD)', amount: 100, rate: 1, rate2: 5 }]
    };
    if (!await addRecord(state.receipts, paid)) throw new Error('Paid receipt seed failed');
    const unpaid = {
      id: generateId('receipt'), recordType: 'receipt', createdAt: old, customerId: customer.id, customerName: customer.name,
      serialNumber: `${serial}2`, status: 'Not Paid', isPaid: false, amountUSD: 50, amountLocal: 250, debtAmountUSD: 50, debtAmountLocal: 250,
      exchangeRate: 5, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' },
      plannedPayments: [{ method: 'Cash (LYD)', amount: 250, rate: 1, rate2: 5, collectionType: 'office', deliveryPersonId: '' }]
    };
    if (!await addRecord(state.receipts, unpaid)) throw new Error('Unpaid receipt seed failed');
    return { customerId: customer.id, name: customer.name, paidId: paid.id, unpaidId: unpaid.id };
  }, { tag, serial });
}

async function openView(page, view, path) {
  await page.evaluate(id => navigateTo(id), view);
  await expect.poll(() => page.evaluate(() => state.currentView)).toBe(view);
  await expect(page).toHaveURL(new RegExp(`${path}(\\?|$)`));
}

const tagFor = testInfo => `${testInfo.project.name.replace(/[^a-z0-9]+/gi, '-')}-${Date.now()}`;

test('Daily summary: the lazy bundle brings the screen, today\'s paid receipt is the money that came in, and the address survives a reload', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await signIn(page);
  const seeded = await seedCustomer(page, tagFor(testInfo));
  await openView(page, 'today', '/today');
  await expect(page.locator('#today-day')).toBeVisible();
  // The money section lists the receipt paid today and not the old unpaid one.
  await expect(page.locator(`[data-today-money="${seeded.paidId}"]`)).toBeVisible();
  await expect(page.locator(`[data-today-money="${seeded.unpaidId}"]`)).toHaveCount(0);
  // The screen's day total is the app's own rule: it equals what the function gives for today, and
  // today's part of the Home card's "Collected this month" contains it.
  const figures = await page.evaluate(id => {
    const day = todayShownDay();
    const money = todayMoneyIn(day);
    const month = shellMonthCollected(getReceiptsVisibleToCurrentUser());
    return { day, today: getTodayDateString(), lyd: money.lyd, monthLyd: month.collectedLyd, has: money.rows.some(r => r.id === id) };
  }, seeded.paidId);
  expect(figures.day).toBe(figures.today);
  expect(figures.has).toBe(true);
  expect(figures.lyd).toBeGreaterThanOrEqual(100);
  expect(figures.monthLyd).toBeGreaterThanOrEqual(figures.lyd);
  // Yesterday does not hold it; coming back to today does.
  await page.evaluate(() => todayShiftDay(-1));
  await expect(page.locator(`[data-today-money="${seeded.paidId}"]`)).toHaveCount(0);
  await page.evaluate(() => todayGoToday());
  await expect(page.locator(`[data-today-money="${seeded.paidId}"]`)).toBeVisible();
  // A reload on the address draws the screen again (the server serves the app there).
  await page.reload();
  await page.waitForFunction(() => !!state.currentUser?.id && state.currentView === 'today' && typeof renderTodayView === 'function', null, { timeout: 30000 });
  await expect(page.locator('#today-day')).toBeVisible();
  await expect(page.locator(`[data-today-money="${seeded.paidId}"]`)).toBeVisible();
  expect(errors).toEqual([]);
});

test('Customer statement: opened from the customer, it shows the card\'s own totals and both receipts', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await signIn(page);
  const seeded = await seedCustomer(page, tagFor(testInfo));
  // The customer row offers the Statement button.
  await openView(page, 'customers', '/customers');
  await page.evaluate(name => { state.customerSearch = name; render(); }, seeded.name);
  const button = page.locator(`[data-record-action="customerStatement"][data-record-id="${seeded.customerId}"]`);
  await expect(button).toHaveCount(1);
  await page.evaluate(id => openCustomerStatement(id), seeded.customerId);
  await expect.poll(() => page.evaluate(() => state.currentView)).toBe('statement');
  await expect(page.locator('#statement-customer-name')).toContainText(seeded.name);
  await expect(page.locator('[data-statement-row="receipt"]')).toHaveCount(2);
  // The balance on the statement is the customer card's balance, to the character.
  const same = await page.evaluate(id => {
    const stats = getCustomerStats(id, buildCustomerStatsIndex());
    const view = customerBalanceView(stats);
    const shown = document.querySelector('[data-statement-figure="balance"]')?.textContent || '';
    return { sign: view.sign, lyd: shellLyd(view.lyd), shown };
  }, seeded.customerId);
  expect(same.sign).toBeLessThan(0);           // the unpaid receipt: the customer owes
  expect(same.shown).toContain(same.lyd);
  // "Change customer" returns to the picker; picking the customer returns to the statement.
  await page.evaluate(() => statementChange());
  await expect(page.locator('#statement-search')).toBeVisible();
  await page.evaluate(id => statementPick(id), seeded.customerId);
  await expect(page.locator('#statement-customer-name')).toContainText(seeded.name);
  expect(errors).toEqual([]);
});

test('Office alerts: a check raises the overdue receipt, the screen lists it by the customer\'s name, the menus count it, and an acknowledge closes it', async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await signIn(page);
  const seeded = await seedCustomer(page, tagFor(testInfo));
  await openView(page, 'alerts', '/alerts');
  await expect(page.locator('[data-office-alerts-card="list"]')).toBeVisible();
  // The Admin's settings card reads the server's settings; the outbound channel is off by default.
  await expect(page.locator('[data-office-alerts-card="settings"]')).toBeVisible();
  const settings = await page.evaluate(() => apiJson('/api/office-alerts/settings', { method: 'GET' }));
  expect(settings.settings.sendToChannel).toBe(false);
  expect(settings.settings.receiptOverdueDays).toBe(30);
  // "Check now" runs a pass on the server (one a minute for the office: wait out a 429 from another test).
  await expect.poll(async () => page.evaluate(async () => {
    try { const r = await apiJson('/api/office-alerts/check', { method: 'POST', body: {} }); return r.busy ? 'busy' : 'ran'; }
    catch (error) { return `status ${error?.status}`; }
  }), { timeout: 100_000, intervals: [2000, 5000, 10000] }).toBe('ran');
  // The server now holds one open alert for this customer's old unpaid receipt: ids and numbers only.
  const findAlert = () => page.evaluate(async id => {
    const listed = await apiJson('/api/office-alerts?status=open&limit=50', { method: 'GET' });
    return listed.alerts.find(a => a.kind === 'receipt_overdue' && a.relatedId === id) || null;
  }, seeded.customerId);
  await expect.poll(findAlert, { timeout: 20_000 }).not.toBeNull();
  const alert = await findAlert();
  expect(alert.details.customerId).toBe(seeded.customerId);
  expect(alert.details.receiptId).toBe(seeded.unpaidId);
  expect(alert.details.days).toBeGreaterThanOrEqual(59);
  expect(JSON.stringify(alert)).not.toContain(seeded.name);   // the server keeps no name
  // The screen reads the list again and names the customer from the records on this device.
  await page.evaluate(() => officeAlertsRefresh());
  const row = page.locator(`[data-alert-id="${alert.id}"]`);
  await expect(row).toBeVisible();
  await expect(row).toContainText(seeded.name);
  await expect(row).toHaveAttribute('data-alert-state', 'open');
  // The menus count it: the startup pulse reads the same number the list returned.
  await page.evaluate(() => officeAlertsPulse());
  const open = await page.evaluate(() => _officeAlerts.open);
  expect(open).toBeGreaterThanOrEqual(1);
  expect(await page.evaluate(() => shellMoreTiles().find(t => t.id === 'alerts').sub)).toBe(`${open} open`);
  // Acknowledge through the screen's own button: the alert leaves the open list and the count drops.
  const [ack] = await Promise.all([
    page.waitForResponse(r => r.url().includes(`/api/office-alerts/${alert.id}/ack`) && r.request().method() === 'POST'),
    row.getByRole('button', { name: /Acknowledge/ }).click()
  ]);
  expect(ack.ok()).toBe(true);
  await expect(page.locator(`[data-alert-id="${alert.id}"]`)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => _officeAlerts.open)).toBe(open - 1);
  // It stays one row for that customer, now acknowledged.
  const after = await page.evaluate(async id => {
    const listed = await apiJson('/api/office-alerts?status=all&limit=50', { method: 'GET' });
    return listed.alerts.filter(a => a.kind === 'receipt_overdue' && a.relatedId === id).map(a => !!a.acknowledgedAt);
  }, seeded.customerId);
  expect(after).toEqual([true]);
  expect(errors).toEqual([]);
});
