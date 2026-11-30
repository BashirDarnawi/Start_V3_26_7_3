// Regression checks for the Manage Split Payments editor (bughunt group f01-split-payments-editor).
// The editor is opened on a stored receipt exactly as the receipt card does (manageSplitPayments ->
// renderModal), the rendered rows are read the way a browser shows them (a select with no selected
// option shows its first one), and Save is pressed with those values: an "untouched Save".
// Runs the authoritative src/ fragments, never the generated script.js. Exits 1 on any failed check.
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

// The fake document has no innerHTML, so Security.escapeHtml is swapped for plain escaping.
const plainEscape = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
const unescapeHtml = text => String(text)
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}\n        ${String((error && error.message) || error).split('\n').join('\n        ')}`);
  }
}

// A sandbox with the real modal, a recording updateRecord and the notifications it showed.
function fixture(receipts) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  run('Security').escapeHtml = plainEscape;
  state.defaultExchangeRate = 7; // today's market rate; the stored receipts were made at 10
  state.receipts = receipts.map(r => ({ recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 1, ...r }));
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  const saved = [];
  sandbox.updateRecord = async (array, id, record) => { saved.push(JSON.parse(JSON.stringify(record))); return true; };
  sandbox.closeModal = () => { state.activeModal = null; };
  sandbox.updateUrlParams = () => {};
  return { ...f, notes, saved };
}

// Open Manage Split Payments on receipt `id` from its card and return the dialog's HTML ('' when refused).
function openEditor(f, id) {
  const made = [];
  const makeElement = f.sandbox.document.createElement;
  f.sandbox.document.createElement = tag => { const el = makeElement(tag); made.push(el); return el; };
  try {
    f.run(`manageSplitPayments(${JSON.stringify(id)})`);
  } finally {
    f.sandbox.document.createElement = makeElement;
  }
  return made.map(el => String(el.innerHTML || '')).join('\n');
}

// Each split row as a browser shows it: {selector: value}, plus the method options offered.
function rowsShown(html) {
  const container = html.split('id="split-payments-container"')[1] || '';
  return container.split('class="split-payment-item').slice(1).map(part => {
    const select = cls => {
      const m = part.match(new RegExp(`<select class="${cls}[ "][^>]*>([\\s\\S]*?)</select>`));
      if (!m) return null;
      const options = [...m[1].matchAll(/<option value="([^"]*)"([^>]*)>/g)]
        .map(o => ({ value: unescapeHtml(o[1]), selected: /\bselected\b/.test(o[2]) }));
      return { value: (options.find(o => o.selected) || options[0] || { value: '' }).value, options: options.map(o => o.value) };
    };
    const input = cls => {
      const m = part.match(new RegExp(`<input[^>]*class="${cls}[ "][^>]*?value="([^"]*)"`));
      return m ? unescapeHtml(m[1]) : null;
    };
    const method = select('split-method');
    const person = select('split-delivery-person');
    return {
      methodOptions: method ? method.options : [],
      cells: {
        '.split-method': method ? method.value : null,
        '.split-amount': input('split-amount'),
        '.split-rate': input('split-rate'),
        '.split-rate2': input('split-rate2'),
        '.split-collection': (select('split-collection') || {}).value || null,
        '.split-delivery-person': person ? person.value : null
      }
    };
  });
}

// Press Save Split Payments with these rows on screen (cells keyed by selector, as saveSplitPayments reads them).
async function saveRows(f, id, rows) {
  const dom = rows.map(cells => ({ querySelector: sel => (cells[sel] === null || cells[sel] === undefined ? null : { value: cells[sel] }) }));
  f.sandbox.document.getElementById = elId => (elId === 'split-payments-receipt-id' ? { value: id } : null);
  f.sandbox.document.querySelectorAll = sel => (sel === '.split-payment-item' ? dom : []);
  await f.run('saveSplitPayments()');
}

// Open the editor on one stored receipt and Save without touching anything (or after `edit` changed the rows).
async function openAndSave(receipt, edit) {
  const f = fixture([receipt]);
  const html = openEditor(f, receipt.id);
  const shown = rowsShown(html);
  const rows = shown.map(r => ({ ...r.cells }));
  if (edit) edit(rows);
  if (f.state.activeModal === 'split-payments') await saveRows(f, receipt.id, rows);
  return { f, html, shown, rows, patch: f.saved[0], notes: f.notes };
}

const money = patch => patch && [patch.amountUSD, patch.amountLocal, patch.exchangeRate];

// A Paid receipt whose row was saved by the pre-July-2026 split editor: {method, amount, rate, ...} and no Rate 2.
const legacyCash = { id: 'r1', status: 'Paid', isPaid: true, serialNumber: '1234', finalReceiptNo: '1234', deliveryStatus: 'Office',
  amountUSD: 30, amountLocal: 300, exchangeRate: 10, paymentMethod: 'Cash (LYD)',
  payments: [{ method: 'Cash (LYD)', amount: 300, rate: 1, collectionType: 'office', deliveryPersonId: '' }] };

(async () => {
  console.log('Manage Split Payments editor (f01-split-payments-editor)');

  await check('src-main-65#1: a legacy row with no Rate 2 is never shown with Rate 1 (an LYD multiplier) as its USD rate', async () => {
    const { shown } = await openAndSave(legacyCash);
    assert.equal(shown.length, 1, 'the stored row is listed');
    assert.notEqual(shown[0].cells['.split-rate2'], '1', 'before: Rate 2 = Rate 1 = "1", so 300 LYD read as $300');
    assert.notEqual(shown[0].cells['.split-rate2'], '7', 'and never a guessed market rate either');
    assert.equal(shown[0].cells['.split-rate2'], '', 'a missing Rate 2 shows blank');
  });

  await check('src-main-65#1: an untouched Save of a legacy office receipt keeps its stored $30 / 300 LYD / rate 10', async () => {
    const { patch, notes } = await openAndSave(legacyCash);
    assert.ok(patch, `a PATCH is sent: ${JSON.stringify(notes)}`);
    assert.deepEqual(money(patch), [30, 300, 10], `before: [300, 300, 1] minted $270 (got ${JSON.stringify(money(patch))})`);
    assert.ok(!('rate2' in patch.payments[0]), `the row keeps NO Rate 2 (an invented one would be trusted later): ${JSON.stringify(patch.payments[0])}`);
    assert.equal(patch.payments[0].method, 'Cash (LYD)');
    assert.equal(patch.payments[0].amount, 300);
  });

  await check('src-main-65#1: a stored null or blank Rate 2 is treated as missing too, and kept as stored', async () => {
    for (const rate2 of [null, '']) {
      const receipt = { ...legacyCash, payments: [{ ...legacyCash.payments[0], rate2 }] };
      const { shown, patch, notes } = await openAndSave(receipt);
      assert.equal(shown[0].cells['.split-rate2'], '', `rate2 ${JSON.stringify(rate2)} shows blank`);
      assert.ok(patch, `rate2 ${JSON.stringify(rate2)}: a PATCH is sent: ${JSON.stringify(notes)}`);
      assert.deepEqual(money(patch), [30, 300, 10], `rate2 ${JSON.stringify(rate2)}: got ${JSON.stringify(money(patch))}`);
      assert.equal(patch.payments[0].rate2, rate2, 'the stored value goes back unchanged');
    }
  });

  await check('src-main-65#1: untouched Saves of legacy Libyana and two-row receipts keep their stored money', async () => {
    const libyana = { ...legacyCash, id: 'r2', serialNumber: 'S4', finalReceiptNo: 'S4', paymentMethod: 'Libyana',
      amountUSD: 10, amountLocal: 70, exchangeRate: 7, payments: [{ method: 'Libyana', amount: 100, rate: 0.7, collectionType: 'office' }] };
    const one = await openAndSave(libyana);
    assert.deepEqual(money(one.patch), [10, 70, 7], `before: $142.87 at rate 0.7 (got ${JSON.stringify(money(one.patch))})`);
    const split = { ...legacyCash, id: 'r3', paymentMethod: 'Split Payment', amountUSD: 30, amountLocal: 270, exchangeRate: 9,
      payments: [{ method: 'Cash (LYD)', amount: 200, rate: 1, collectionType: 'office' }, { method: 'Libyana', amount: 100, rate: 0.7, collectionType: 'office' }] };
    const two = await openAndSave(split);
    assert.deepEqual(money(two.patch), [30, 270, 9], `got ${JSON.stringify(money(two.patch))}`);
    assert.ok(two.patch.payments.every(p => !('rate2' in p)), JSON.stringify(two.patch.payments));
  });

  await check('src-main-65#3: a Delivered + Paid legacy receipt is compared with its rows as the split editor shows them, so it keeps its money', async () => {
    for (const rate2 of [undefined, null]) {
      const row = { method: 'Cash (LYD)', amount: 300, rate: 1, collectionType: 'delivery' };
      if (rate2 !== undefined) row.rate2 = rate2;
      const delivered = { ...legacyCash, id: 'r4', deliveryStatus: 'Delivered', tempReceiptNo: 'D5', payments: [row] };
      const { f, rows, patch, notes } = await openAndSave(delivered);
      const editorRows = rows.map(c => ({ method: c['.split-method'], amount: parseFloat(c['.split-amount']) || 0,
        rate: parseFloat(c['.split-rate']) || 0, rate2: String(c['.split-rate2'] ?? '').trim() === '' ? '' : (parseFloat(c['.split-rate2']) || 0) }));
      assert.equal(f.run('_rowsAsStored')(delivered, editorRows, false), true,
        `rate2 ${String(rate2)}: _shownRows models the row as the editor fills it (before: market rate 7 or 0 vs the editor's Rate 1)`);
      assert.ok(patch, JSON.stringify(notes));
      assert.deepEqual(money(patch), [30, 300, 10], `rate2 ${String(rate2)}: before [300, 300, 1] (got ${JSON.stringify(money(patch))})`);
    }
  });

  await check('src-main-65#1: an edited legacy row needs its Rate 2 typed (blank is refused, never guessed); a typed rate recomputes', async () => {
    const blank = await openAndSave(legacyCash, rows => { rows[0]['.split-amount'] = '350'; });
    assert.equal(blank.f.saved.length, 0, `nothing is sent (before: $350 at Rate 2 = 1): ${JSON.stringify(blank.f.saved)}`);
    assert.deepEqual(blank.notes.map(n => [n.title, n.type]), [['Validation', 'error']], JSON.stringify(blank.notes));
    assert.match(blank.notes[0].message, /Rate 2/);
    const typed = await openAndSave(legacyCash, rows => { rows[0]['.split-amount'] = '350'; rows[0]['.split-rate2'] = '10'; });
    assert.deepEqual(money(typed.patch), [35, 350, 10], JSON.stringify(typed.notes));
    assert.equal(typed.patch.payments[0].rate2, 10);
  });

  await check('guard: modern rows still show and save their own Rate 2 (an explicit 0 included); edits recompute', async () => {
    const modern = { ...legacyCash, id: 'r5', amountUSD: 100, amountLocal: 500, exchangeRate: 5,
      payments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'office' }] };
    const same = await openAndSave(modern);
    assert.equal(same.shown[0].cells['.split-rate2'], '5');
    assert.deepEqual(money(same.patch), [100, 500, 5], JSON.stringify(same.notes));
    assert.equal(same.patch.payments[0].rate2, 5);
    const edited = await openAndSave(modern, rows => { rows[0]['.split-amount'] = '600'; });
    assert.deepEqual(money(edited.patch), [120, 600, 5], JSON.stringify(edited.notes));
    const noCredit = { ...legacyCash, id: 'r6', serialNumber: '77', finalReceiptNo: '77', amountUSD: 0, amountLocal: 500, exchangeRate: 5,
      payments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 0, collectionType: 'office' }] };
    const zero = await openAndSave(noCredit);
    assert.equal(zero.shown[0].cells['.split-rate2'], '0', 'an explicit 0 (no ads credit) is shown, not blanked');
    assert.equal(zero.patch.payments[0].rate2, 0);
    assert.equal(zero.patch.amountUSD, 0);
  });

  const legacyBank = { ...legacyCash, id: 'r7', serialNumber: 'B12', finalReceiptNo: 'B12', paymentMethod: 'Bank Transfer',
    amountUSD: 100, amountLocal: 0, exchangeRate: 5, payments: [{ method: 'Bank Transfer', amount: 500, rate: 0, rate2: 5, collectionType: 'bank' }] };

  await check('src-main-63#6 / src-main-69#2: a legacy "Bank Transfer" row keeps its method in the split editor', async () => {
    const { shown, patch, notes } = await openAndSave(legacyBank);
    assert.ok(shown[0].methodOptions.includes('Bank Transfer'), `before: no option, the browser showed Cash (LYD): ${JSON.stringify(shown[0].methodOptions)}`);
    assert.equal(shown[0].cells['.split-method'], 'Bank Transfer');
    assert.ok(patch, `serial B12: before, refused with "Switching to a cash method": ${JSON.stringify(notes)}`);
    assert.equal(patch.payments[0].method, 'Bank Transfer');
    assert.equal(patch.paymentMethod, 'Bank Transfer');
    assert.deepEqual(money(patch), [100, 0, 5]);
    const digits = await openAndSave({ ...legacyBank, serialNumber: '9876', finalReceiptNo: '9876' });
    assert.ok(digits.patch, JSON.stringify(digits.notes));
    assert.equal(digits.patch.payments[0].method, 'Bank Transfer', 'before: rewritten to Cash (LYD)');
    assert.equal(digits.patch.paymentMethod, 'Bank Transfer');
  });

  await check('src-main-63#6: new split rows still never offer the removed method; a quote in a stored method stays text', async () => {
    const f = fixture([legacyBank]);
    const fields = { '.split-method': { value: 'Cash (LYD)' }, '.split-rate': { value: '' }, '.split-rate2': { value: '' } };
    const div = { innerHTML: '', querySelector: sel => fields[sel] || null };
    fields['.split-method'].closest = () => div;
    f.sandbox.document.createElement = () => div;
    f.sandbox.document.getElementById = id => (id === 'split-payments-container' ? { appendChild() {} } : null);
    f.run('addSplitPayment()');
    assert.ok(!div.innerHTML.includes('value="Bank Transfer"'), 'a new row offers only today\'s methods');
    const planted = fixture([{ ...legacyCash, id: 'r8', payments: [{ method: 'Cash" onfocus="X', amount: 300, rate: 1, collectionType: 'office' }] }]);
    const html = openEditor(planted, 'r8');
    assert.doesNotMatch(html, /onfocus="X"/, 'the stored method must not become an attribute');
  });

  const notPaidOffice = { id: 'r9', status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', serialNumber: '', finalReceiptNo: '',
    statusDetail: { notPaidCollection: 'office' }, amountUSD: 50, amountLocal: 500, exchangeRate: 10, paymentMethod: 'Cash (LYD)',
    payments: [], plannedPayments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 10, collectionType: 'office' }] };
  const notPaidDelivery = { ...notPaidOffice, id: 'r10', deliveryStatus: 'Needs Delivery', tempReceiptNo: 'D7', receiptType: 'DELIVERY_TEMP',
    statusDetail: { notPaidCollection: 'delivery' }, debtAmountUSD: 50, debtAmountLocal: 500 };

  await check('src-main-69#1: Manage Split Payments refuses a Not Paid receipt (its rows are a plan, not collected money), in English and Arabic', async () => {
    for (const receipt of [notPaidOffice, notPaidDelivery]) {
      for (const lang of ['en', 'ar']) {
        const f = fixture([receipt]);
        f.state.language = lang;
        f.state.activeModal = null;
        const html = openEditor(f, receipt.id);
        assert.notEqual(f.state.activeModal, 'split-payments', `${receipt.id}/${lang}: before, the editor opened with ${rowsShown(html).length} rows`);
        assert.equal(f.notes.length, 1, JSON.stringify(f.notes));
        assert.equal(f.notes[0].type, 'warning');
        if (lang === 'ar') {
          assert.equal(f.notes[0].title, 'غير ممكن هنا');
          assert.match(f.notes[0].message, /[؀-ۿ]/);
          assert.doesNotMatch(f.notes[0].message, /[A-Za-z]{3}/);
        } else {
          assert.equal(f.notes[0].title, 'Not here');
          assert.match(f.notes[0].message, /Edit Receipt/);
          assert.doesNotMatch(f.notes[0].message, /delivered/, 'not the delivered-unpaid text');
        }
      }
    }
  });

  await check('src-main-63#1: a restored editor cannot zero a Not Paid receipt: its Save sends nothing', async () => {
    for (const receipt of [notPaidOffice, notPaidDelivery]) {
      const f = fixture([receipt]);
      f.state.activeModal = 'split-payments';
      f.state.modalData = f.state.receipts[0];
      await saveRows(f, receipt.id, []);
      assert.equal(f.saved.length, 0, `${receipt.id}: before, sent ${JSON.stringify(f.saved[0])}`);
      assert.equal(f.notes.length, 1, JSON.stringify(f.notes));
      assert.equal(f.notes[0].type, 'warning');
    }
  });

  await check('src-main-63#1: a Paid receipt saved with every row removed or emptied is refused (a receipt cannot hold no money)', async () => {
    for (const edit of [rows => { rows.length = 0; }, rows => { rows[0]['.split-amount'] = ''; }]) {
      const { f, notes } = await openAndSave({ ...legacyCash, id: 'r11', serialNumber: '55512', finalReceiptNo: '55512',
        payments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'office' }], amountUSD: 100, amountLocal: 500, exchangeRate: 5 }, edit);
      assert.equal(f.saved.length, 0, `before: Paid $0 with no payments (${JSON.stringify(f.saved[0])})`);
      assert.deepEqual(notes.map(n => [n.title, n.message, n.type]),
        [['Validation', 'Enter a payment amount (a receipt cannot be saved with no money).', 'error']]);
    }
  });

  await check('guard: receipts that hold money still open the editor (Paid, and Canceled with money held); a Destroyed one is refused', async () => {
    for (const receipt of [legacyCash, { ...legacyCash, id: 'r12', status: 'Canceled', isPaid: true }]) {
      const f = fixture([receipt]);
      openEditor(f, receipt.id);
      assert.equal(f.state.activeModal, 'split-payments', `${receipt.status}: ${JSON.stringify(f.notes)}`);
    }
    const destroyed = fixture([{ id: 'r13', status: 'Destroyed', isPaid: false, serialNumber: '444', amountUSD: 0, amountLocal: 0, payments: [] }]);
    openEditor(destroyed, 'r13');
    assert.notEqual(destroyed.state.activeModal, 'split-payments');
    assert.deepEqual(destroyed.notes.map(n => n.title), ['Destroyed receipt']);
  });

  await check('src-main-65#10: re-reading the receipt form rows keeps a blank Rate 2 at 0 (no credit), never the market rate', async () => {
    const f = fixture([]);
    const cell = value => ({ value });
    const item = (rate2) => {
      const cells = { '.payment-method': cell('Cash (LYD)'), '.payment-amount': cell('700'), '.payment-rate1': cell('1'),
        '.payment-rate2': cell(rate2), '.collection-type': cell('office'), '.delivery-person': cell('') };
      return { querySelector: sel => cells[sel] || null };
    };
    const items = [item(''), item('9.7')];
    f.sandbox.document.getElementById = id => (id === 'receipt-payments-container' ? { querySelectorAll: () => items } : null);
    const rows = f.run('getReceiptPaymentData()');
    assert.equal(rows[0].rate2, 0, `before: the market rate ${f.state.defaultExchangeRate} gave $100 nobody entered`);
    assert.equal(rows[1].rate2, 9.7, 'a typed rate is kept');
  });

  if (failed) {
    console.log(`\n${failed} check(s) FAILED`);
    process.exit(1);
  }
  console.log('\nAll split-payments editor checks passed');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
