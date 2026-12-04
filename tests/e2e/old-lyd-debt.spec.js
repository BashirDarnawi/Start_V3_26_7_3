// u1#3: an old ad whose debt on a receipt is kept ONLY in dinars (dueAmountToUseLYD, no dollar row, no trusted
// rate). The server refuses to stop it (409) until its rate is set; the app then asks for the rate in its own
// question box, records the debt in dollars (POST /api/ads/{id}/legacy-lyd-debt) and stops the ad again by
// itself, once. The legacy shape cannot be made through any API (the writers strip or refuse the LYD figure),
// so this spec seeds an ordinary In-Shop ad through the app and then rewrites its stored row in the disposable
// e2e database (scripts/start-e2e-server.js recreates it for every run).
//
// Run one engine: npx playwright test tests/e2e/old-lyd-debt.spec.js --project=desktop-chromium
// With a server of your own on another port: ALBAYAN_E2E_BASE_URL, ALBAYAN_E2E_EXTERNAL_SERVER=1,
// ALBAYAN_E2E_DISPOSABLE_SERVER=true and ALBAYAN_E2E_DB_PATH (its database, under .tmp/e2e).
const { test, expect } = require('@playwright/test');
const path = require('path');

const ADMIN_EMAIL = 'e2e.admin@albayan.example.com';
const ADMIN_PASSWORD = 'E2eAdminPassword123!';
const E2E_DIR = path.resolve(__dirname, '..', '..', '.tmp', 'e2e');
const DB_PATH = path.resolve(process.env.ALBAYAN_E2E_DB_PATH || path.join(E2E_DIR, 'albayan-e2e.db'));
let serialCounter = 30;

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

async function readEntity(page, collection, id) {
  const row = await page.evaluate(({ collection, id }) => apiJson(`/api/collections/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`, { method: 'GET' }), { collection, id });
  return { ...row.data, _lastModified: row.lastModified };
}

// The small SQLite helper: turns the stored ad into the pre-allocation shape (50 LYD owed on its receipt, no rate).
function rewriteAsOldLydDebt(adId) {
  if (!DB_PATH.startsWith(E2E_DIR + path.sep)) throw new Error(`Refusing to write outside the disposable e2e folder: ${DB_PATH}`);
  const { DatabaseSync } = require('node:sqlite');  // Node 22.13+; required here so an older Node fails only this spec
  const db = new DatabaseSync(DB_PATH);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    const row = db.prepare("SELECT data_json, last_modified FROM entities WHERE type = 'ads' AND id = ?").get(adId);
    if (!row) throw new Error(`ad ${adId} not found in ${DB_PATH}`);
    const data = JSON.parse(row.data_json);
    Object.assign(data, {
      paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptAllocations: [], dueAllocations: [],
      mergedPaidAllocations: [], receiptIds: [], fundingReceiptId: '', dueAmountToUseUSD: 0, dueAmountToUseLYD: 50, amountUSD: 10
    });
    delete data.exchangeRate;
    delete data.amountLocal;
    const version = Math.max(Number(row.last_modified) + 1, Date.now());
    db.prepare("UPDATE entities SET data_json = ?, last_modified = ? WHERE type = 'ads' AND id = ?").run(JSON.stringify(data), version, adId);
  } finally {
    db.close();
  }
}

// A customer, an unpaid office receipt ($100 = 500 LYD at 5) and an In-Shop ad on it, through the app itself;
// then the ad's row becomes the old LYD-only debt and the app loads it again.
async function seedOldLydDebtAd(page, tag, { ended = false } = {}) {
  serialCounter += 1;
  const serial = `${Date.now()}${serialCounter}`;
  const seeded = await page.evaluate(async ({ tag, ended, serial }) => {
    const now = new Date().toISOString();
    const customer = { id: generateId('cust'), name: `Old debt ${tag}`, phones: [`092${Date.now().toString().slice(-7)}`], platform: 'Facebook', joinDate: now, profileLinks: [] };
    if (!await addRecord(state.customers, customer)) throw new Error('Customer seed failed');
    const pageRow = { id: generateId('page'), name: `Old debt page ${tag}`, category: 'E2E', customerIds: [customer.id], createdAt: now };
    if (!await addRecord(state.pages, pageRow)) throw new Error('Page seed failed');
    const receipt = {
      id: generateId('receipt'), recordType: 'receipt', createdAt: now, customerId: customer.id, customerName: customer.name,
      serialNumber: serial, status: 'Not Paid', isPaid: false, amountUSD: 100, amountLocal: 500, debtAmountUSD: 100, debtAmountLocal: 500,
      exchangeRate: 5, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' },
      plannedPayments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'office', deliveryPersonId: '' }]
    };
    if (!await addRecord(state.receipts, receipt)) throw new Error('Receipt seed failed');
    const day = 86400000;
    const startDate = new Date(Date.now() - (ended ? 10 : 1) * day).toISOString().slice(0, 10);
    const endDate = new Date(Date.now() + (ended ? -3 : 7) * day).toISOString().slice(0, 10);
    const adId = generateId('ad');
    const mutation = await apiMutateAd({ action: 'create', adId, idempotencyKey: generateId('olddebt'), data: {
      customerId: customer.id, customerName: customer.name, pageId: pageRow.id, pageName: pageRow.name, status: 'Active',
      paymentStatus: 'not_paid', collectionMethod: 'in_shop', receiptId: receipt.id, exchangeRate: 5, startDate, endDate,
      createdAt: now, receiptAllocations: [], dueAllocations: [{ receiptId: receipt.id, amountUSD: 10 }],
      notes: 'Disposable E2E fixture; never a real Meta ad.'
    } });
    applyValidatedServerEntityBatch([{ collection: 'ads', entity: mutation.ad }], 'e2e-old-debt-seed');
    return { adId, receiptId: receipt.id };
  }, { tag, ended, serial });
  rewriteAsOldLydDebt(seeded.adId);
  await page.evaluate(async id => {
    applyValidatedServerEntityBatch([{ collection: 'ads', entity: await apiGetEntity('ads', id) }], 'e2e-old-debt-load');
  }, seeded.adId);
  await expect.poll(() => page.evaluate(id => getAdUnpricedLydDebtReceiptId(state.ads.find(ad => ad.id === id)), seeded.adId)).toBe(seeded.receiptId);
  return { ...seeded, serial };
}

function watch(page) {
  const seen = { stops: [], debt: [], errors: [], boxes: 0 };
  page.on('request', request => {
    if (request.method() !== 'POST') return;
    if (/\/api\/ads\/[^/]+\/stop\?/.test(request.url())) seen.stops.push(request.postDataJSON());
    if (request.url().includes('/legacy-lyd-debt')) seen.debt.push(request.postDataJSON());
  });
  page.on('pageerror', error => seen.errors.push(error.message));
  page.on('dialog', dialog => { seen.boxes += 1; dialog.dismiss().catch(() => {}); });
  return seen;
}

const tagFor = testInfo => `${testInfo.project.name.replace(/[^a-z0-9]+/gi, '-')}-${Date.now()}`;

test('the Stop dialog asks for an old LYD debt\'s rate, records it and stops again by itself; Escape changes nothing and gives the focus back', async ({ page, isMobile }, testInfo) => {
  test.setTimeout(120_000);
  const seen = watch(page);
  await signIn(page);
  const { adId, receiptId, serial } = await seedOldLydDebtAd(page, tagFor(testInfo));
  const box = page.locator('#app-ask');
  const field = box.locator('#app-ask-input');
  const cancel = box.locator('.management-button-row button').first();
  const yes = box.locator('.management-button-row button').last();

  await page.evaluate(id => stopAd(id), adId);  // what the ad's "Stop Ad" button calls
  const modal = page.locator('#stop-ad-modal');
  await expect(modal).toBeVisible();
  await page.locator('#stop-ad-spent').fill('6');
  const submit = page.locator('#stop-ad-submit');

  // --- The server refuses the stop; the question box asks for the rate, its field focused. Escape: nothing saved. ---
  if (isMobile) await submit.click(); else { await submit.focus(); await page.keyboard.press('Enter'); }
  await expect(box).toBeVisible();
  await expect(box).toHaveAttribute('role', 'alertdialog');
  await expect(box.locator('#app-ask-title')).toHaveText("Set the old debt's exchange rate");
  await expect(box.locator('#app-ask-text')).toContainText(`This ad owes 50.00 LYD on receipt ${serial}`);
  await expect(box.locator('#app-ask-text')).toContainText(`Receipt ${serial} is recorded at 5.`);
  await expect(yes).toHaveText('Next');
  await expect(field).toBeFocused();
  await page.waitForTimeout(300);  // the Stop dialog focuses its spend field 100 ms after opening: never over the question
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
  if (!isMobile) await expect(submit).toBeFocused();  // the box gives the focus back to the Stop button
  await expect(page.locator('#notification-container')).toContainText('old debt in dinars');
  await expect(modal).toBeVisible();
  expect(seen.debt.map(body => body.mode)).toEqual(['quote']);
  expect(seen.stops.length).toBe(1);
  const untouched = await readEntity(page, 'ads', adId);
  expect(untouched.status).toBe('Active');
  expect(Number(untouched.dueAmountToUseLYD)).toBe(50);

  // --- The rate (Arabic digit), the confirm with the dollars, then the stop goes through by itself. ---
  await submit.click();
  await expect(field).toBeVisible();
  await field.fill('٥');
  await yes.click();
  await expect(box.locator('#app-ask-title')).toHaveText('Record this old debt?');
  await expect(box.locator('#app-ask-text')).toContainText('50.00 LYD at 5.0000 = $10.00.');
  await expect(box.locator('#app-ask-text')).toContainText(`It becomes a dollar debt on receipt ${serial}.`);
  await expect(yes).toHaveText('Record debt');
  await expect(field).toHaveCount(0);
  if (!isMobile) await expect(cancel).toBeFocused();  // never the confirming button
  const [stopped] = await Promise.all([
    page.waitForResponse(r => /\/api\/ads\/[^/]+\/stop\?/.test(r.url()) && r.status() === 200),
    yes.click()
  ]);
  expect(stopped.ok()).toBe(true);
  await expect(modal).toHaveCount(0);
  await expect(page.locator('#notification-container')).toContainText('$10.00 is now recorded on receipt');

  const saved = await readEntity(page, 'ads', adId);
  expect(saved.status).toBe('Stopped');
  expect(Number(saved.spentUSD)).toBe(6);
  expect(saved.dueAllocations).toEqual([{ receiptId, amountUSD: 6 }]);
  expect(Number(saved.dueAmountToUseLYD || 0)).toBe(0);
  expect(saved.exchangeRate === undefined || saved.exchangeRate === null).toBe(true);
  const history = (saved.editHistory || []).flatMap(row => row.changes || []);
  expect(history).toContainEqual({ field: 'Old LYD Debt', from: '50.00 LYD', to: '50.00 LYD ÷ 5.0000 = 10.00 USD' });

  // The refused stop, the one after Escape, and the automatic one: a new version and a new key, the same spend.
  expect(seen.debt.map(body => body.mode)).toEqual(['quote', 'quote', 'quote', 'commit']);
  expect(seen.debt[3]).toMatchObject({ exchangeRate: 5, expectedRecordMinorUSD: 1000, expectedCompanyMinorUSD: 0, acknowledgeCapped: false });
  expect(seen.stops.length).toBe(3);
  expect(seen.stops[2].spentMinorUSD).toBe(600);
  expect(seen.stops[2].expectedLastModified).toBeGreaterThan(seen.stops[1].expectedLastModified);
  expect(seen.stops[2].idempotencyKey).not.toBe(seen.stops[1].idempotencyKey);
  expect(seen.boxes, 'no browser confirm/prompt/alert').toBe(0);
  expect(seen.errors).toEqual([]);
});

test('the Reconciliation card stops an ended ad with an old LYD debt again by itself once its rate is recorded', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const seen = watch(page);
  await signIn(page);
  const { adId, receiptId } = await seedOldLydDebtAd(page, tagFor(testInfo), { ended: true });
  await page.evaluate(() => navigateTo('reconciliation'));
  await expect.poll(() => page.evaluate(() => state.currentView)).toBe('reconciliation');
  const spend = page.locator(`#reconciliation-spent-${adId}`);
  await expect(spend).toBeVisible();
  await spend.fill('6');
  const box = page.locator('#app-ask');
  await page.locator(`#reconciliation-submit-${adId}`).click();
  await expect(box.locator('#app-ask-input')).toBeVisible();
  await box.locator('#app-ask-input').fill('5');
  await box.locator('.management-button-row button').last().click();
  await expect(box.locator('#app-ask-title')).toHaveText('Record this old debt?');
  await Promise.all([
    page.waitForResponse(r => /\/api\/ads\/[^/]+\/stop\?/.test(r.url()) && r.status() === 200),
    box.locator('.management-button-row button').last().click()
  ]);
  await expect(box).toHaveCount(0);
  await expect.poll(async () => (await readEntity(page, 'ads', adId)).status).toBe('Stopped');
  const saved = await readEntity(page, 'ads', adId);
  expect(Number(saved.spentUSD)).toBe(6);
  expect(saved.dueAllocations).toEqual([{ receiptId, amountUSD: 6 }]);
  expect(seen.stops.length).toBe(2);
  expect(seen.stops[1].expectedLastModified).toBeGreaterThan(seen.stops[0].expectedLastModified);
  expect(seen.boxes).toBe(0);
  expect(seen.errors).toEqual([]);
});

// Review round 2: a Won't Pay (or Paid) edit kept the dinar figure, and the edit back to Not Paid then priced it at
// the delivery receipt's rate with no capacity check and no record. The stock form's Won't Pay save now writes it
// off on the record (the ad's history), so there is nothing left for a later edit to price.
test("the ad form's Won't Pay save writes an old LYD debt off on the record and leaves nothing to price", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const seen = watch(page);
  await signIn(page);
  const { adId } = await seedOldLydDebtAd(page, tagFor(testInfo));
  // The Admin ad form lists only pages that came from Meta: this disposable page gets a synthetic identity in the
  // browser only (as design-system.spec.js does); nothing server-owned is forged and Meta is never contacted.
  await page.evaluate(id => {
    stopServerLiveSync();
    const ad = state.ads.find(row => row.id === id);
    state.pages.find(row => row.id === ad.pageId).metaPageId = '100000000000098';
    return editAd(id);
  }, adId);
  const modal = page.locator('#app-modal');
  await expect(modal.locator('[data-section="old-lyd-debt"]')).toContainText('Old debt in dinars without an exchange rate');
  // The form finishes opening on a 100 ms timer that sets the payment status again (setAdPaymentStatus restyles
  // its buttons from the template's p-2 to p-3): Won't Pay is chosen after that, or the timer would undo it.
  await expect(modal.locator('#ad-pay-status-not-paid')).toHaveClass(/\bp-3\b/);
  await expect(modal.locator('#ad-not-paid-options')).toBeVisible();
  await modal.locator('#ad-pay-status-wont').click();
  await expect(modal.locator('#ad-payment-status')).toHaveValue('wont_pay');
  await expect(modal.locator('#ad-not-paid-options')).toBeHidden();
  // The payment row a Won't Pay ad keeps needs its Rate 2 (this disposable workspace has no default rate).
  await modal.locator('#ad-unpaid-financial .payment-rate2').first().fill('5');
  const submit = modal.locator('button[type="submit"][form="modal-form"]');
  const mutated = page.waitForResponse(r => r.url().includes('/api/ads/mutate') && r.request().method() === 'POST', { timeout: 20_000 });
  await submit.click();
  const saved = await mutated.catch(async error => {
    throw new Error(`${error.message}; notices: ${await page.locator('#notification-container').innerText().catch(() => '')}`);
  });
  expect(saved.status(), `${await saved.text()} sent ${saved.request().postData()}`).toBe(200);
  await expect(modal).toBeHidden();

  const row = await readEntity(page, 'ads', adId);
  expect(row.paymentStatus).toBe('wont_pay');
  expect(Number(row.dueAmountToUseLYD)).toBe(0);  // before: 50, priced on the trip back to Not Paid
  const changes = (row.editHistory || []).flatMap(entry => entry.changes || []);
  expect(changes).toContainEqual({ field: 'Old LYD Debt', from: '50.00 LYD', to: '0.00 LYD' });
  expect(changes.some(change => change.field === 'Payment Status')).toBe(true);
  await expect.poll(() => page.evaluate(id => Number(state.ads.find(ad => ad.id === id)?.dueAmountToUseLYD), adId)).toBe(0);

  await page.evaluate(id => editAd(id), adId);
  await expect(modal).toBeVisible();
  await expect(modal.locator('#ad-pay-status-wont')).toBeVisible();
  await expect(modal.locator('[data-section="old-lyd-debt"]')).toHaveCount(0);
  expect(seen.debt).toEqual([]);  // no dialog: the edit itself settled it
  expect(seen.boxes).toBe(0);
  expect(seen.errors).toEqual([]);
});
