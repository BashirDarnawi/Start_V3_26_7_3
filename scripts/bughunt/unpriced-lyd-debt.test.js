#!/usr/bin/env node
'use strict';
// Bug hunt u1#3 (client half). An old unpaid ad could keep its debt on a receipt ONLY as dinars in
// dueAmountToUseLYD: no dollar row, no USD mirror, no trusted exchange rate on the ad. Every reader
// counts it as $0 (docs/DATA_COMPATIBILITY.md forbids guessing rates), yet it is the debt's only
// record, and a stop, relink, unsettle or ordinary edit erased or detached it for good. The server
// now refuses those writes (409) until POST /api/ads/{id}/legacy-lyd-debt prices the figure at a rate
// a person types, or releases it; server/test_bug_hunt_unpriced_lyd_debt.py pins that half.
// This file pins the client half, against the src/ fragments (startup manifest, then the admin-tools
// lazy files, where the dialog ships), never a built bundle:
//   - the predicate twin agrees with the server predicate on one table of shapes (and, when the
//     project's Python is installed, with the server's own functions on the same table);
//   - rate parsing (Arabic digits, U+066B, a lone decimal comma) and the server's half-up rounding;
//   - refusal detection and the Arabic texts, the unsettle refusals naming the blocking ad;
//   - the stop (dialog and Reconciliation) retries itself once after the dialog, the ad form reloads;
//   - the dialog's quote, confirm warnings, acknowledgeCapped, release and cannot_book paths;
//   - local mode: the same plan, and the same refusals on stop, relink, settle, edit, unsettle and
//     new refunds; a local cancel clears the figure without a workspace rate;
//   - review round 2: an edit that marks the ad Paid or Won't Pay clears the figure, and no edit brings
//     a figure no reader counts back to life (the server backstop's own table; the local form driven
//     through a Won't Pay or Paid round trip never prices it on the delivery receipt);
//   - review round 3: that release names the receipt the stored row named (the one the edit links is recorded
//     apart), a save carries the company share its confirm showed (local mode refuses a stale one, R4), and the
//     causes a receipt cancel or a twin drop writes into the ad's history read in Arabic;
//   - customer-level coverage leaves an unpriced debt out, as the server does.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const loadBrowserSource = require('../helpers/load-browser-source.js');
const { isolatedTestEnvironment } = require('../lib/test-environment.js');

const root = path.resolve(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src', 'manifest.json'), 'utf8'));
const ESCAPE = "Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')";
const plain = value => JSON.parse(JSON.stringify(value));
const LATIN = /[A-Za-z]/;

// The server's exact refusals (server/legacy_lyd_debt.py). The client translates them by prefix.
const R1 = "This ad's old LYD debt has no usable exchange rate; the office must set its rate on the ad first";
const R2 = 'This ad has no old LYD debt without a rate';
const R3 = "Undo this ad's refund before setting its old debt rate";
const R4 = 'The old debt amount changed; review it again';
const R5 = 'At this rate the old debt is less than one cent; check the rate';
const R6 = "Enter the old debt's exchange rate: above 0.001, at most 1000, and not 1";
const R7 = 'At this rate the old debt is more than this ad still owes, so the rate may be wrong; confirm the capped amount to save it';
const R8 = 'Only an Admin, or someone who can edit both ads and receipts, can release an old debt without recording it';
const R9 = 'Enter why this old debt cannot be recorded';
const R10 = "This ad's old LYD debt needs review: its receipt or amount is unknown, so it can only be released without recording";
const OWES_ANOTHER = 'A receipt funding an ad that owes another receipt must remain paid';

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.stack || error).split('\n').slice(0, 6).join('\n        ')}`);
  }
}

// ---------------------------------------------------------------- fixtures

// An office receipt: $100 = 500 LYD at rate 5, not paid yet.
const shopReceipt = (extra = {}) => ({
  id: 'R', recordType: 'receipt', customerId: 'c1', serialNumber: 'S-1', status: 'Not Paid', isPaid: false,
  amountUSD: 100, amountLocal: 500, exchangeRate: 5, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' },
  payments: [], transfers: [], _lastModified: 3, ...extra
});
const paidReceipt = (id, extra = {}) => ({
  id, recordType: 'receipt', customerId: 'c1', serialNumber: `S-${id}`, status: 'Paid', isPaid: true, amountUSD: 100,
  amountLocal: 500, exchangeRate: 5, deliveryStatus: 'Office', payments: [], transfers: [], _lastModified: 3, ...extra
});
// A delivery receipt assigned to a driver: $60 = 300 LYD at rate 5.
const deliveryReceipt = (extra = {}) => ({
  id: 'D', recordType: 'receipt', customerId: 'c1', tempReceiptNo: 'D7', status: 'Not Paid', isPaid: false,
  amountUSD: 60, amountLocal: 300, debtAmountUSD: 60, debtAmountLocal: 300, exchangeRate: 5, deliveryStatus: 'Needs Delivery',
  deliveryPersonId: 'drv', statusDetail: { notPaidCollection: 'delivery' }, payments: [], transfers: [], _lastModified: 3, ...extra
});
// The u1#3 record: 50 LYD owed on receipt R, no dollar row, no USD mirror, no rate (amount 10: funded exactly at rate 5).
const unpricedShopAd = (extra = {}) => ({
  id: 'adA', recordType: 'ad', customerId: 'c1', pageId: 'p1', creatorId: 'admin', status: 'Active', amountUSD: 10,
  paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'R', linkedDeliveryReceiptId: '',
  receiptAllocations: [], dueAllocations: [], mergedPaidAllocations: [], dueAmountToUseUSD: 0, dueAmountToUseLYD: 50,
  startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-08T00:00:00.000Z', editHistory: [], editCount: 0, _lastModified: 5, ...extra
});
const unpricedDriverAd = (extra = {}) => unpricedShopAd({
  id: 'adB', collectionMethod: 'driver', receiptId: 'D', linkedDeliveryReceiptId: 'D', amountUSD: 60, ...extra
});
const entity = data => ({ id: data.id, data, lastModified: data._lastModified });

// Main manifest + the admin-tools lazy files (where the dialog ships), local mode, no workspace rate:
// nothing may price the old debt by guessing.
function fixture({ server = false, lazy = true, language = 'en', ads = null, receipts = null } = {}) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  if (lazy) for (const file of manifest.lazy['admin-tools.js']) run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));
  run(ESCAPE);
  sandbox.console = { ...sandbox.console, error() {}, warn() {} };
  // A different random source per call: the shared stub fills with 1s, so two keys of one millisecond were equal.
  let draws = 0;
  sandbox.crypto.getRandomValues = values => { draws += 1; values.forEach((_, i) => { values[i] = (draws * 37 + i * 11) & 255; }); return values; };
  state.serverMode = server;
  state.language = language;
  state.defaultExchangeRate = 0;
  state.currentUser = { id: 'admin', name: 'Admin', role: 'Admin', permissions: {} };
  state.users = [state.currentUser];
  state.customers = [{ id: 'c1', name: 'Customer One', balance: 0, _lastModified: 1 }];
  // An Admin's ad form lists only pages that came from Meta.
  state.pages = [{ id: 'p1', name: 'Page', customerIds: ['c1'], metaPageId: '1234567890', _lastModified: 1 }];
  state.receipts = receipts || [shopReceipt()];
  state.ads = ads || [unpricedShopAd()];
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  const prompts = [];
  const confirms = [];
  const answers = { prompt: [], confirm: [] };
  sandbox.appPrompt = async (message, value, kind) => { prompts.push({ message: String(message), kind }); return answers.prompt.length ? answers.prompt.shift() : null; };
  sandbox.appConfirm = async (message, kind) => { confirms.push({ message: String(message), kind }); return answers.confirm.length ? answers.confirm.shift() : false; };
  const ad = id => state.ads.find(row => row && row.id === id);
  return { ...f, notes, prompts, confirms, answers, ad };
}

// The server half of the dialog: POST /api/ads/{id}/legacy-lyd-debt, answered from `reply`.
function stubLegacyRoute(f, reply) {
  const calls = [];
  f.sandbox.apiJson = async (url, options = {}) => {
    if (!String(url).includes('/legacy-lyd-debt')) throw new Error(`Unexpected request ${url}`);
    const body = plain(options.body || {});
    calls.push({ url: String(url), body });
    return reply(body, calls.length);
  };
  return calls;
}
const quote = (extra = {}) => ({
  action: 'price', releaseReason: null, reviewReason: null, receiptId: 'R', receiptLabel: 'S-1', receiptVisible: true,
  receiptPaid: false, receiptRate: 5, lydMinor: 5000, exchangeRate: null, pricedMinorUSD: null, recordMinorUSD: 0,
  recordedAs: 'due', capped: false, rateMismatch: false, budgetWillChange: false, budgetAfterEditMinorUSD: null,
  cannotBookAllowed: true, ...extra
});
const pricedAd = (extra = {}) => unpricedShopAd({
  dueAllocations: [{ receiptId: 'R', amountUSD: 10 }], dueAmountToUseUSD: 10, dueAmountToUseLYD: 0, _lastModified: 6,
  editHistory: [{ editedAt: '2026-12-01T00:00:00Z', editedBy: 'Admin', changes: [{ field: 'Old LYD Debt', from: '50.00 LYD', to: '50.00 LYD ÷ 5.0000 = 10.00 USD' }] }],
  editCount: 1, ...extra
});
// The ordinary price conversation: quote, quote at the typed rate, commit.
const priceReply = (extra = {}) => body => {
  if (body.mode === 'quote' && body.exchangeRate == null) return { committed: false, quote: quote(extra.first || {}), ad: null, replayed: false };
  if (body.mode === 'quote') return { committed: false, quote: quote({ exchangeRate: body.exchangeRate, pricedMinorUSD: 1000, recordMinorUSD: 1000, ...(extra.second || {}) }), ad: null, replayed: false };
  return { committed: true, quote: quote({ exchangeRate: body.exchangeRate ?? null, pricedMinorUSD: 1000, recordMinorUSD: body.expectedRecordMinorUSD, ...(extra.second || {}) }), ad: entity(pricedAd(extra.ad || {})), replayed: false };
};

// The Stop dialog and the Reconciliation card: the elements confirmStopAd reads.
function stopDom(f, adId = 'adA') {
  const htmls = [];
  let open = false;
  const focused = [];
  const modal = { dataset: { v: '' }, remove() { open = false; } };
  const button = id => ({ id, disabled: false, focus() { focused.push(id); } });
  const nodes = {
    'stop-ad-spent': { value: '6' }, 'stop-ad-customer-informed': { checked: false, disabled: false }, 'stop-ad-submit': button('stop-ad-submit'),
    [`reconciliation-spent-${adId}`]: { value: '6' }, [`reconciliation-informed-${adId}`]: { checked: false, disabled: false },
    [`reconciliation-submit-${adId}`]: button(`reconciliation-submit-${adId}`)
  };
  f.sandbox.document.body.insertAdjacentHTML = (where, html) => {
    htmls.push(html);
    open = true;
    modal.dataset.v = (String(html).match(/data-v="([^"]*)"/) || [])[1] || '';
  };
  f.sandbox.document.getElementById = id => (id === 'stop-ad-modal' ? (open ? modal : null) : (nodes[id] || null));
  return { htmls, modal, nodes, focused, isOpen: () => open };
}

// The project's Python, when it has the server's packages: runs the server's own functions on the same
// cases so the twins cannot drift apart. Without it these cross-checks are skipped (the tables still run).
let pythonChecked = false;
let pythonCommand = null;
function serverPython() {
  if (pythonChecked) return pythonCommand;
  pythonChecked = true;
  for (const candidate of [path.join(root, '.venv', 'bin', 'python'), path.join(root, '.venv', 'Scripts', 'python.exe'), 'python3']) {
    const probe = spawnSync(candidate, ['-c', 'import fastapi, sqlalchemy'], { cwd: root, encoding: 'utf8', env: isolatedTestEnvironment(process.env, 'sqlite+pysqlite:///:memory:') });
    if (!probe.error && probe.status === 0) { pythonCommand = candidate; break; }
  }
  return pythonCommand;
}
const SERVER_SCRIPT = `
import json, sys
from fastapi import HTTPException
from server.financial_core import _financial_unpriced_lyd_debt
from server.legacy_lyd_debt import _requested_rate, plan_legacy_lyd_debt
import server.legacy_lyd_debt as legacy
req = json.load(sys.stdin)
out = {"predicate": [_financial_unpriced_lyd_debt(ad) for ad in req["predicate"]], "rates": [], "plans": [], "edits": []}
for case in req.get("edits") or []:
    audits = []
    try:
        legacy.settle_lyd_figure_after_edit(case["existing"], json.loads(json.dumps(case["saved"])), actor={"id": "u1", "name": "Office"},
            ad_id="ad1", audit=lambda *a, **k: audits.append(a))
        meta = audits[0][5] if audits else None
        out["edits"].append([meta["releaseReason"], meta["receiptId"], meta.get("targetReceiptId")] if meta else "keep")
    except AttributeError:
        out["edits"].append("missing")
    except HTTPException as error:
        out["edits"].append("refuse" if error.status_code == 409 and error.detail.startswith(req["r1"]) else "error " + str(error.status_code))
for raw in req["rates"]:
    try:
        rate = _requested_rate(raw)
        out["rates"].append(None if rate is None else float(rate))
    except HTTPException:
        out["rates"].append("refused")
for case in req["plans"]:
    try:
        plan, quote = plan_legacy_lyd_debt(case["ad"], case.get("receipt"), rate=_requested_rate(case.get("rate")),
            cannot_book=bool(case.get("cannotBook")), reason=case.get("reason") or "", actor_id="admin", actor_name="Admin",
            now_iso="2026-12-01T00:00:00Z", reclassify_paid=lambda p, *a, **k: p, apply_stop=lambda p, s: dict(p),
            unassigned_company_minor=int(case.get("unassignedCompanyMinor") or 0))
        out["plans"].append({"plan": plan, "quote": quote})
    except HTTPException as error:
        out["plans"].append({"error": [error.status_code, error.detail]})
print(json.dumps(out))
`;
function runServer(request) {
  const python = serverPython();
  if (!python) return null;
  const result = spawnSync(python, ['-c', SERVER_SCRIPT], {
    cwd: root, input: JSON.stringify(request), encoding: 'utf8', env: isolatedTestEnvironment(process.env, 'sqlite+pysqlite:///:memory:')
  });
  if (result.status !== 0) throw new Error(`server helper failed: ${result.stderr || result.error}`);
  return JSON.parse(result.stdout);
}

// ---------------------------------------------------------------- shared tables

// [label, ad, expected receipt id]. JSON-safe rows also run through the server's predicate.
const base = unpricedShopAd();
const PREDICATE_TABLE = [
  ['In-Shop, rate missing', { ...base }, 'R'],
  ['In-Shop, rate ""', { ...base, exchangeRate: '' }, 'R'],
  ['In-Shop, rate 1 (unset)', { ...base, exchangeRate: 1 }, 'R'],
  ['In-Shop, rate "1.0"', { ...base, exchangeRate: '1.0' }, 'R'],
  ['In-Shop, rate 0.001 (sentinel)', { ...base, exchangeRate: 0.001 }, 'R'],
  ['In-Shop, rate 0.0005', { ...base, exchangeRate: 0.0005 }, 'R'],
  ['In-Shop, rate 0', { ...base, exchangeRate: 0 }, 'R'],
  ['In-Shop, rate -5', { ...base, exchangeRate: -5 }, 'R'],
  ['In-Shop, rate "abc"', { ...base, exchangeRate: 'abc' }, 'R'],
  ['In-Shop, rate true', { ...base, exchangeRate: true }, 'R'],
  ['In-Shop, rate null', { ...base, exchangeRate: null }, 'R'],
  ['In-Shop, rate 1000.5 (above the bound)', { ...base, exchangeRate: 1000.5 }, 'R'],
  ['In-Shop, rate [5] (not a number)', { ...base, exchangeRate: [5] }, 'R'],
  ['trusted rate 5', { ...base, exchangeRate: 5 }, ''],
  ['trusted rate "5"', { ...base, exchangeRate: '5' }, ''],
  ['trusted rate 1000', { ...base, exchangeRate: 1000 }, ''],
  ['trusted rate 0.0011', { ...base, exchangeRate: 0.0011 }, ''],
  ['Driver: linkedDeliveryReceiptId', unpricedDriverAd(), 'D'],
  ['oldest Driver: receiptId only', unpricedDriverAd({ linkedDeliveryReceiptId: '', receiptId: 'D0' }), 'D0'],
  ['Paid ad', { ...base, paymentStatus: 'paid', isPaid: true }, ''],
  ["Won't Pay ad", { ...base, paymentStatus: 'wont_pay' }, ''],
  ['isPaid false without paymentStatus', { ...base, paymentStatus: undefined }, 'R'],
  ['isPaid true without paymentStatus', { ...base, paymentStatus: undefined, isPaid: true }, ''],
  ['neither field (historical Paid)', { ...base, paymentStatus: undefined, isPaid: undefined }, ''],
  ['"Not Paid" spelling', { ...base, paymentStatus: 'Not Paid' }, 'R'],
  ['pending_setup with isPaid false', { ...base, paymentStatus: 'pending_setup', isPaid: false }, 'R'],
  ['pending_setup without isPaid', { ...base, paymentStatus: 'pending_setup', isPaid: undefined }, ''],
  ['a $0 due row', { ...base, dueAllocations: [{ receiptId: 'R', amountUSD: 0 }] }, ''],
  ['a due row on another receipt', { ...base, dueAllocations: [{ receiptId: 'X', amountUSD: 5 }] }, ''],
  ['a due row without a receipt id', { ...base, dueAllocations: [{ receiptId: '', amountUSD: 5 }] }, 'R'],
  ['dueAllocations not a list', { ...base, dueAllocations: { R: 5 } }, 'R'],
  ['a junk due row amount', { ...base, dueAllocations: [{ receiptId: 'R', amountUSD: 'junk' }] }, ''],
  ['a USD mirror', { ...base, dueAmountToUseUSD: 10 }, ''],
  ['LYD 0.004 (no cent)', { ...base, dueAmountToUseLYD: 0.004 }, ''],
  ['LYD 0.005 (one cent)', { ...base, dueAmountToUseLYD: 0.005 }, 'R'],
  ['LYD "50" text', { ...base, dueAmountToUseLYD: '50' }, 'R'],
  ['LYD "abc"', { ...base, dueAmountToUseLYD: 'abc' }, ''],
  ['LYD -5', { ...base, dueAmountToUseLYD: -5 }, ''],
  ['LYD true', { ...base, dueAmountToUseLYD: true }, ''],
  ['LYD 0', { ...base, dueAmountToUseLYD: 0 }, ''],
  ['USD mirror junk', { ...base, dueAmountToUseUSD: 'x' }, ''],
  ['collectionMethod ""', { ...base, collectionMethod: '' }, ''],
  ['collectionMethod "office"', { ...base, collectionMethod: 'office' }, ''],
  ['In-Shop without receiptId', { ...base, receiptId: '' }, ''],
  ['In-Shop ignores linkedDeliveryReceiptId', { ...base, receiptId: '', linkedDeliveryReceiptId: 'D' }, ''],
  ['Stopped (status never matters)', { ...base, status: 'Stopped', spentUSD: 6 }, 'R'],
  ['stop baseline holding a due row for R (twin)', { ...base, stopAllocationBaseline: { receipt: [], due: [{ receiptId: 'R', amountUSD: 10 }], dueLegacy: 0 } }, ''],
  ['stop baseline holding dueLegacy (twin)', { ...base, stopAllocationBaseline: { receipt: [], due: [], dueLegacy: 10 } }, ''],
  ['stop baseline dueLegacy for R by id (twin)', { ...base, stopAllocationBaseline: { receipt: [], due: [], dueLegacy: 10, dueLegacyReceiptId: 'R' } }, ''],
  ['stop baseline dueLegacy on another receipt', { ...base, stopAllocationBaseline: { receipt: [], due: [], dueLegacy: 10, dueLegacyReceiptId: 'OTHER' } }, 'R'],
  ['stop baseline with nothing for R (stopped before 2026-07-23)', { ...base, status: 'Stopped', spentUSD: 6, stopAllocationBaseline: { receipt: [], due: [], dueLegacy: 0 } }, 'R'],
  ['stop baseline junk due amount', { ...base, stopAllocationBaseline: { receipt: [], due: [{ receiptId: 'R', amountUSD: 'junk' }] } }, ''],
  ['not an object baseline', { ...base, stopAllocationBaseline: 'x' }, 'R']
];
// Rates as a person types them: [typed, value sent or null when refused]. ASCII rows also run through
// the server's validator (_requested_rate) in the same order.
const RATE_TABLE = [
  ['5', 5], ['4.85', 4.85], [' 5 ', 5], ['0.0011', 0.0011], ['1000', 1000], ['5.00005', 5.0001], ['5.00004', 5],
  ['1000.00004', 1000], ['1,000', 1000], ['4,85', 4.85], ['٥', 5], ['٤٫٨٥', 4.85], ['٤,٨٥', 4.85], ['4،85', 4.85],
  ['۵', 5], ['٤.٨٥', 4.85],
  ['1', null], ['1.00004', null], ['0.001', null], ['0.00104', null], ['0.0005', null], ['0', null], ['-5', null],
  ['1000.01', null], ['1000.00005', null], ['2000', null], ['abc', null], ['', null], ['5.5.5', null], ['1,2,3', null], ['5e2', null]
];
// [label, ad, receipt, options] for the local planner and the server planner (stubbed paid/stop re-plans).
const PLAN_TABLE = [
  ['price due at 5', unpricedShopAd({ amountUSD: 60 }), shopReceipt(), { rate: 5 }],
  ['quote without a rate', unpricedShopAd({ amountUSD: 60 }), shopReceipt(), {}],
  ['capped at 0.0011', unpricedShopAd({ amountUSD: 60 }), shopReceipt(), { rate: 0.0011 }],
  ['capped by paid funding', unpricedShopAd({ amountUSD: 60, receiptAllocations: [{ receiptId: 'P', amountUSD: 55 }] }), shopReceipt(), { rate: 5 }],
  ['already funded', unpricedShopAd({ amountUSD: 60, receiptAllocations: [{ receiptId: 'P', amountUSD: 60 }] }), shopReceipt(), { rate: 5 }],
  ['amount $0: review', unpricedShopAd({ amountUSD: 0 }), shopReceipt(), { rate: 5 }],
  ['amount missing: review', unpricedShopAd({ amountUSD: undefined }), shopReceipt(), { rate: 5 }],
  ['stamped on its own paid receipt: review', unpricedShopAd({ amountUSD: 60, receiptAllocations: [{ receiptId: 'R', amountUSD: 30 }] }), shopReceipt(), { rate: 5 }],
  ['receipt canceled: release', unpricedShopAd(), shopReceipt({ status: 'Canceled' }), {}],
  ['receipt missing: release', unpricedShopAd(), null, {}],
  ['delivery canceled: release (Driver link kept)', unpricedDriverAd(), deliveryReceipt({ deliveryStatus: 'Canceled' }), {}],
  ['cannot_book', unpricedShopAd(), shopReceipt(), { cannotBook: true, reason: 'Paper receipt lost' }],
  ['Driver price', unpricedDriverAd(), deliveryReceipt(), { rate: 5 }],
  ['old Driver row with merged paid rows only', unpricedDriverAd({ mergedPaidAllocations: [{ receiptId: 'P', amountUSD: 20 }] }), deliveryReceipt(), { rate: 5 }],
  ['stop baseline', unpricedShopAd({ status: 'Stopped', amountUSD: 60, spentUSD: 30, stopAllocationBaseline: { receipt: [], due: [], merged: [], dueLegacy: 0 } }), shopReceipt(), { rate: 5 }],
  ['budget will change', unpricedShopAd({ amountUSD: 60 }), shopReceipt(), { rate: 6 }],
  ['terminal: budget never re-derived', unpricedShopAd({ amountUSD: 60, status: 'Completed' }), shopReceipt(), { rate: 6 }],
  ['rate far from the receipt', unpricedShopAd({ amountUSD: 60 }), shopReceipt(), { rate: 7 }],
  ['rate close to the receipt', unpricedShopAd({ amountUSD: 60 }), shopReceipt(), { rate: 5.5 }],
  ['rate 1000: five cents', unpricedShopAd({ amountUSD: 60 }), shopReceipt(), { rate: 1000 }],
  ['less than a cent', unpricedShopAd({ dueAmountToUseLYD: 0.01 }), shopReceipt(), { rate: 5 }],
  ['receipt already Paid', unpricedShopAd({ amountUSD: 60 }), shopReceipt({ status: 'Paid', isPaid: true }), { rate: 5 }],
  ['company rows count as funding', unpricedShopAd({ amountUSD: 60, companyFundingAllocations: [{ receiptId: 'R', amountUSD: 55 }] }), shopReceipt(), { rate: 5 }],
  ['receipt rate untrusted: no mismatch', unpricedShopAd({ amountUSD: 60 }), shopReceipt({ exchangeRate: 1 }), { rate: 7 }],
  ['odd amounts round half up (3)', unpricedShopAd({ amountUSD: 600 }), shopReceipt(), { rate: 3 }],
  ['odd amounts round half up (7)', unpricedShopAd({ amountUSD: 600 }), shopReceipt(), { rate: 7 }],
  ['half a cent rounds up', unpricedShopAd({ amountUSD: 60, dueAmountToUseLYD: 0.05 }), shopReceipt(), { rate: 2 }],
  ['rounded rate 5.00005', unpricedShopAd({ amountUSD: 600000, dueAmountToUseLYD: 50000 }), shopReceipt(), { rate: 5.00005 }],
  ['no unpriced debt', unpricedShopAd({ exchangeRate: 5 }), shopReceipt(), { rate: 5 }],
  // r1 #1: the receipt's company coverage no ad holds lands first, as a company row.
  ['unassigned company coverage pays part', unpricedShopAd({ amountUSD: 60 }), shopReceipt({ companyCoveredUSD: 100 }), { rate: 5, unassignedCompanyMinor: 600 }],
  ['unassigned company coverage pays all', unpricedShopAd({ amountUSD: 60 }), shopReceipt({ companyCoveredUSD: 100 }), { rate: 5, unassignedCompanyMinor: 5000 }],
  ['unassigned coverage on a Paid receipt', unpricedShopAd({ amountUSD: 60 }), shopReceipt({ status: 'Paid', isPaid: true, amountUSD: 5, companyCoveredUSD: 95 }), { rate: 5, unassignedCompanyMinor: 500 }],
  ['unassigned coverage beside a company row', unpricedDriverAd({ companyFundingAllocations: [{ receiptId: 'D', amountUSD: 20 }] }), deliveryReceipt({ companyCoveredUSD: 30 }), { rate: 5, unassignedCompanyMinor: 1000 }],
  ['unassigned coverage, no rate yet', unpricedShopAd({ amountUSD: 60 }), shopReceipt({ companyCoveredUSD: 100 }), { unassignedCompanyMinor: 600 }],
  ['unassigned coverage, released anyway', unpricedShopAd(), shopReceipt({ status: 'Canceled', companyCoveredUSD: 100 }), { unassignedCompanyMinor: 600 }]
];
const QUOTE_FIELDS = ['action', 'releaseReason', 'reviewReason', 'receiptId', 'receiptLabel', 'receiptPaid', 'receiptRate', 'lydMinor',
  'exchangeRate', 'pricedMinorUSD', 'recordMinorUSD', 'companyMinorUSD', 'recordedAs', 'capped', 'rateMismatch', 'budgetWillChange',
  'budgetAfterEditMinorUSD'];
const PLAN_FIELDS = ['dueAllocations', 'dueAmountToUseUSD', 'dueAmountToUseLYD', 'receiptId', 'linkedDeliveryReceiptId', 'receiptAllocations',
  'mergedPaidAllocations', 'hasMergedPaidFunds', 'editCount', 'companyFundingAllocations', 'companyFundedUSD', 'customerDueUSD'];
function localPlan(f, ad, receipt, options) {
  try {
    const { plan, quote } = f.sandbox.planLocalOldLydDebt(ad, receipt, {
      ...options, actorName: 'Admin', nowIso: '2026-12-01T00:00:00Z', reclassifyPaid: p => p, applyStop: p => ({ ...p })
    });
    return { plan: plan ? plain(plan) : null, quote: plain(quote) };
  } catch (error) {
    return { error: [error.status, error.message] };
  }
}
const pick = (object, fields) => Object.fromEntries(fields.map(key => [key, object?.[key] === undefined ? null : object[key]]));

// r2: [label, stored row, row the edit saves, expected: 'refuse' | 'keep' | [release reason, the record's receiptId, its
// targetReceiptId]]. receiptId is what the stored row named; targetReceiptId (not_carried_back only) is the receipt the
// edit links the ad to, which never carried the figure (r3 P1). The same table as EDIT_TABLE in
// server/test_bug_hunt_unpriced_lyd_debt.py, run through the server's own settle_lyd_figure_after_edit.
const EDIT_LIVE = {
  paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'driver', receiptId: 'D', linkedDeliveryReceiptId: 'D', dueAllocations: [],
  dueAmountToUseUSD: 0, dueAmountToUseLYD: 50, editHistory: [{ editedAt: 'x', editedBy: 'Admin', changes: [] }], editCount: 1
};
const EDIT_BACK_ON_D = { ...EDIT_LIVE, exchangeRate: 5 };
const EDIT_WONT_PAY = { ...EDIT_LIVE, paymentStatus: 'wont_pay', linkedDeliveryReceiptId: '', receiptId: '', exchangeRate: 5.2 };
const EDIT_SHADOW = { dueAllocations: [{ receiptId: 'D', amountUSD: 10 }], dueAmountToUseUSD: 10 };
const EDIT_SHADOW_L = { dueAllocations: [{ receiptId: 'L', amountUSD: 10 }], dueAmountToUseUSD: 10 };
const EDIT_TABLE = [
  ['live debt kept Not Paid', EDIT_LIVE, { ...EDIT_LIVE, title: 'x' }, 'refuse'],
  ['live debt priced by the derive', EDIT_LIVE, EDIT_BACK_ON_D, 'refuse'],
  ['live debt marked Paid', EDIT_LIVE, { ...EDIT_LIVE, paymentStatus: 'paid', isPaid: true, linkedDeliveryReceiptId: '' }, ['marked_paid', 'D', null]],
  ["live debt marked Won't Pay", EDIT_LIVE, { ...EDIT_LIVE, paymentStatus: 'wont_pay', linkedDeliveryReceiptId: '' }, ['marked_wont_pay', 'D', null]],
  ["Won't Pay leftover back on D", EDIT_WONT_PAY, EDIT_BACK_ON_D, ['not_carried_back', '', 'D']],
  ["Won't Pay leftover back as an unpriced debt", EDIT_WONT_PAY, { ...EDIT_BACK_ON_D, exchangeRate: 1 }, ['not_carried_back', '', 'D']],
  ['Paid leftover, rate missing', { ...EDIT_WONT_PAY, paymentStatus: 'paid', isPaid: true, exchangeRate: null }, EDIT_BACK_ON_D, ['not_carried_back', '', 'D']],
  ['Paid leftover naming its paid receipt', { ...EDIT_WONT_PAY, paymentStatus: 'paid', isPaid: true, receiptId: 'P', exchangeRate: null }, EDIT_BACK_ON_D, ['not_carried_back', 'P', 'D']],
  ['Paid leftover still linking D, rate 1', { ...EDIT_LIVE, paymentStatus: 'paid', isPaid: true, exchangeRate: 1 }, EDIT_BACK_ON_D, ['not_carried_back', 'D', 'D']],
  ['detached In-Shop', { ...EDIT_LIVE, collectionMethod: 'in_shop', receiptId: '', linkedDeliveryReceiptId: '' }, EDIT_BACK_ON_D, ['not_carried_back', '', 'D']],
  ['shadowed by due rows, priced', { ...EDIT_BACK_ON_D, ...EDIT_SHADOW }, EDIT_BACK_ON_D, ['not_carried_back', 'D', 'D']],
  ['shadowed by due rows, unpriced', { ...EDIT_LIVE, ...EDIT_SHADOW }, EDIT_BACK_ON_D, ['not_carried_back', 'D', 'D']],
  ['shadowed by a $0 due row', { ...EDIT_BACK_ON_D, dueAllocations: [{ receiptId: 'D', amountUSD: 0 }] }, EDIT_BACK_ON_D, ['not_carried_back', 'D', 'D']],
  ['Driver figure shadowed by due rows on L, moved to D', { ...EDIT_BACK_ON_D, receiptId: 'L', linkedDeliveryReceiptId: 'L', ...EDIT_SHADOW_L }, EDIT_BACK_ON_D, ['not_carried_back', 'L', 'D']],
  ['In-Shop figure shadowed by due rows on L, moved to Driver on D', { ...EDIT_LIVE, collectionMethod: 'in_shop', receiptId: 'L', linkedDeliveryReceiptId: '', ...EDIT_SHADOW_L }, EDIT_BACK_ON_D, ['not_carried_back', 'L', 'D']],
  ["Won't Pay title edit", EDIT_WONT_PAY, { ...EDIT_WONT_PAY, title: 'x' }, 'keep'],
  ['typed rows still shadow it', EDIT_WONT_PAY, { ...EDIT_BACK_ON_D, ...EDIT_SHADOW }, 'keep'],
  ['counted before and after (pre-existing pricing)', EDIT_BACK_ON_D, { ...EDIT_BACK_ON_D, exchangeRate: 4 }, 'keep'],
  ["counted before, Won't Pay now", EDIT_BACK_ON_D, { ...EDIT_BACK_ON_D, paymentStatus: 'wont_pay', linkedDeliveryReceiptId: '' }, 'keep'],
  ['no figure', { ...EDIT_WONT_PAY, dueAmountToUseLYD: 0 }, { ...EDIT_BACK_ON_D, dueAmountToUseLYD: 0 }, 'keep'],
  ['junk LYD', { ...EDIT_WONT_PAY, dueAmountToUseLYD: 'abc' }, { ...EDIT_BACK_ON_D, dueAmountToUseLYD: 'abc' }, 'keep'],
  ['negative LYD', { ...EDIT_WONT_PAY, dueAmountToUseLYD: -5 }, { ...EDIT_BACK_ON_D, dueAmountToUseLYD: -5 }, 'keep'],
  ['junk USD mirror', { ...EDIT_WONT_PAY, dueAmountToUseUSD: 'x' }, { ...EDIT_BACK_ON_D, dueAmountToUseUSD: 'x' }, 'keep'],
  ['create', null, EDIT_BACK_ON_D, 'keep']
];
function localEditOutcome(f, existing, next) {
  try {
    const cleared = f.sandbox.planLocalOldLydEdit(existing && plain(existing), plain(next));
    return cleared ? [cleared.audit.releaseReason, cleared.audit.receiptId, cleared.audit.targetReceiptId ?? null] : 'keep';
  } catch (error) {
    return f.sandbox.isOldLydDebtRefusal(error) ? 'refuse' : `error ${error.message}`;
  }
}

// The ad form's real save (handleModalSubmit) in local mode, with only the inputs it reads for these edits.
async function saveLocalAdForm(f, adId, inputs, allocations = []) {
  const ad = f.ad(adId);
  const values = {
    'ad-payment-status': 'not_paid', 'ad-collection-method': '', 'ad-linked-receipt-id': '', 'ad-customer-id': ad.customerId,
    'ad-page': ad.pageId, 'ad-start-date': '2026-11-01', 'ad-end-date': '2026-11-08', 'ad-driver-budget-usd': '',
    'ad-driver-budget-rate': '', 'ad-due-amount-to-use': '', ...inputs
  };
  const nodes = {};
  for (const [id, value] of Object.entries(values)) {
    nodes[id] = { id, value: String(value), dataset: {}, classList: { add() {}, remove() {}, contains: () => false } };
  }
  f.sandbox.document.getElementById = id => nodes[id] || null;
  f.state.activeModal = 'ad';
  f.state.modalData = ad;
  f.state.tempAdFunding = { allocations };
  f.state.tempMergeFunding = null;
  f.state.tempMixedReceiptTargetUSD = null;
  f.state.tempAdPhotosDirty = false;
  await f.sandbox.handleModalSubmit();
  return f.ad(adId);
}

(async () => {
  console.log('unpriced-lyd-debt (bug hunt u1#3, client half)');

  // ======================================================== the predicate twin

  await check('C1: getAdUnpricedLydDebtReceiptId agrees with the server predicate on the shared table of shapes', async () => {
    const f = fixture();
    const wrong = PREDICATE_TABLE
      .map(([label, ad, expected]) => [label, f.sandbox.getAdUnpricedLydDebtReceiptId(ad), expected])
      .filter(([, got, expected]) => got !== expected);
    assert.deepEqual(wrong, [], 'shapes where the twin disagrees with the expected server answer');
    // JS-only shapes JSON cannot carry: a NaN or infinite rate prices nothing; nothing here ever throws.
    const odd = [
      ['null', null, ''], ['undefined', undefined, ''], ['a string', 'ad', ''],
      ['rate NaN', { ...base, exchangeRate: NaN }, 'R'], ['rate Infinity', { ...base, exchangeRate: Infinity }, 'R'],
      ['LYD NaN', { ...base, dueAmountToUseLYD: NaN }, ''], ['LYD Infinity', { ...base, dueAmountToUseLYD: Infinity }, '']
    ];
    for (const [label, shape, expected] of odd) assert.equal(f.sandbox.getAdUnpricedLydDebtReceiptId(shape), expected, label);
  });

  await check('C1/C9: the same table, every rate typed and every plan run through the server\'s own functions (parity)', async () => {
    const f = fixture();
    const asciiRates = RATE_TABLE.filter(([typed]) => /^[\x20-\x7e]*$/.test(typed) && !typed.includes(',') && typed.trim() !== '' && !/[^0-9.\s-]/.test(typed));
    const server = runServer({
      predicate: PREDICATE_TABLE.map(([, ad]) => ad),
      rates: asciiRates.map(([typed]) => typed.trim()),
      plans: PLAN_TABLE.map(([, ad, receipt, options]) => ({ ad, receipt, ...options }))
    });
    if (!server) { console.log('        (skipped: no Python with the server packages; the tables above still ran)'); return; }
    const predicateDiff = PREDICATE_TABLE.map(([label, ad], i) => [label, f.sandbox.getAdUnpricedLydDebtReceiptId(JSON.parse(JSON.stringify(ad))), server.predicate[i]])
      .filter(([, client, srv]) => client !== srv);
    assert.deepEqual(predicateDiff, [], 'client and server predicates disagree');
    const rateDiff = asciiRates.map(([typed], i) => [typed, f.sandbox.parseOldLydDebtRate(typed), server.rates[i] === 'refused' ? null : server.rates[i]])
      .filter(([, client, srv]) => client !== srv);
    assert.deepEqual(rateDiff, [], 'client rate parsing and the server validator disagree');
    const planDiff = [];
    PLAN_TABLE.forEach(([label, ad, receipt, options], i) => {
      const client = localPlan(f, JSON.parse(JSON.stringify(ad)), receipt && JSON.parse(JSON.stringify(receipt)), options);
      const srv = server.plans[i];
      if (srv.error || client.error) {
        if (JSON.stringify(srv.error) !== JSON.stringify(client.error)) planDiff.push([label, client.error || 'no error', srv.error || 'no error']);
        return;
      }
      const cq = pick(client.quote, QUOTE_FIELDS), sq = pick(srv.quote, QUOTE_FIELDS);
      if (JSON.stringify(cq) !== JSON.stringify(sq)) planDiff.push([label, 'quote', cq, sq]);
      if (!!client.plan !== !!srv.plan) { planDiff.push([label, 'plan presence', !!client.plan, !!srv.plan]); return; }
      if (!client.plan) return;
      const cp = pick(client.plan, PLAN_FIELDS), sp = pick(srv.plan, PLAN_FIELDS);
      if (JSON.stringify(cp) !== JSON.stringify(sp)) planDiff.push([label, 'plan', cp, sp]);
      const ch = client.plan.editHistory.at(-1), sh = srv.plan.editHistory.at(-1);
      if (JSON.stringify(ch) !== JSON.stringify(sh)) planDiff.push([label, 'history', ch, sh]);
      const cb = client.plan.stopAllocationBaseline?.due, sb = srv.plan.stopAllocationBaseline?.due;
      if (JSON.stringify(cb ?? null) !== JSON.stringify(sb ?? null)) planDiff.push([label, 'baseline due', cb, sb]);
    });
    assert.deepEqual(planDiff, [], 'the local planner and the server planner disagree');
  });

  // ======================================================== rate parsing and rounding

  await check('C2: the rate field folds Arabic digits, U+066B and a lone decimal comma, and refuses (never clamps) the rest', async () => {
    const f = fixture();
    const wrong = RATE_TABLE.map(([typed, expected]) => [typed, f.sandbox.parseOldLydDebtRate(typed), expected])
      .filter(([, got, expected]) => got !== expected);
    assert.deepEqual(wrong, [], 'typed rates read wrongly');
  });

  await check('C9: the local price is the server\'s round_half_up(lyd / rate), in exact integers', async () => {
    const f = fixture();
    const priced = (lydMinor, rate) => f.sandbox.oldLydDebtPricedMinor(lydMinor, rate);
    assert.equal(priced(5000, 5), 1000);
    assert.equal(priced(5000, 1000), 5, '50 LYD at 1000 is five cents');
    assert.equal(priced(5000, 3), 1667, '1666.67 rounds up');
    assert.equal(priced(5000, 7), 714, '714.29 rounds down');
    assert.equal(priced(5, 2), 3, 'a half cent rounds up');
    assert.equal(priced(15, 2), 8);
    assert.equal(priced(25, 2), 13);
    assert.equal(priced(1, 4), 0, 'a quarter cent is no cent');
    assert.equal(priced(5000, 0.0011), 4545455);
    assert.equal(priced(5000000, 5.0001), 999980);
    assert.equal(priced(4850, 4.85), 1000);
    assert.equal(priced(123456789, 9.7), 12727504);
  });

  // ======================================================== refusals and their words

  await check('C7: the stop/relink/edit refusal is detected (with or without the ad named after it) and reads in both languages', async () => {
    const f = fixture();
    const { sandbox } = f;
    assert.equal(f.run('OLD_LYD_DEBT_REFUSAL'), R1);
    assert.equal(sandbox.isOldLydDebtRefusal({ status: 409, message: R1 }), true);
    assert.equal(sandbox.isOldLydDebtRefusal({ status: 409, message: `${R1}: Summer sale` }), true);
    assert.equal(sandbox.isOldLydDebtRefusal({ status: 400, message: R1 }), false);
    assert.equal(sandbox.isOldLydDebtRefusal({ status: 409, message: 'Conflict: ad has changed' }), false);
    assert.equal(sandbox.isOldLydDebtRefusal(null), false);
    const made = sandbox.oldLydDebtError();
    assert.equal(made.status, 409);
    assert.equal(made.message, R1);
    assert.equal(sandbox.isOldLydDebtRefusal(made), true);
    const en = sandbox._serverRefusalText(R1);
    assert.match(en, /still owes an old debt in dinars that has no exchange rate/);
    assert.match(en, /Set old debt rate/);
    assert.equal(sandbox.describe409({ status: 409, message: R1 }, 'x'), en, 'describe409 reads the same row');
    // An unsettle refusal (it reaches the screen through describe409) names its ad after the same words.
    const namedEn = sandbox.describe409({ status: 409, message: `${R1}: Summer sale` }, 'x');
    assert.ok(namedEn.startsWith(en) && namedEn.endsWith('Ad: Summer sale'), namedEn);
    f.state.language = 'ar';
    const ar = sandbox._serverRefusalText(R1);
    assert.ok(!LATIN.test(ar), ar);
    assert.match(ar, /سعر الدين القديم/);
    const named = sandbox.describe409({ status: 409, message: `${R1}: Summer sale` }, 'x');
    assert.ok(named.includes('Summer sale') && !LATIN.test(named.replace('Summer sale', '')), named);
  });

  await check('C7: every route refusal (R2-R10) has Arabic words and an English sentence a person understands', async () => {
    const f = fixture();
    for (const text of [R2, R3, R4, R5, R6, R7, R8, R9, R10]) {
      f.state.language = 'en';
      const en = f.sandbox._serverRefusalText(text);
      assert.ok(en && !en.includes('LYD debt without a rate') && !/expectedRecordMinorUSD|acknowledgeCapped/.test(en), `${text} -> ${en}`);
      f.state.language = 'ar';
      const ar = f.sandbox._serverRefusalText(text);
      assert.ok(ar && !LATIN.test(ar.replace(/\d|[.,]/g, '')), `no Arabic for "${text}": ${ar}`);
    }
  });

  await check('A9/C5: an unsettle refusal names the blocking ad after its prefix, in both languages; without a name it reads as before', async () => {
    const f = fixture();
    const before = f.sandbox.describe409({ status: 409, message: OWES_ANOTHER }, 'x');
    assert.match(before, /still owes debt on another receipt/);
    assert.ok(!/Summer sale/.test(before));
    const named = f.sandbox.describe409({ status: 409, message: `${OWES_ANOTHER}: Summer sale` }, 'x');
    assert.ok(named.startsWith(before.replace(/\.$/, '')) || named.includes(before), `${named} / ${before}`);
    assert.match(named, /Summer sale/);
    f.state.language = 'ar';
    const namedAr = f.sandbox.describe409({ status: 409, message: `${OWES_ANOTHER}: Summer sale` }, 'x');
    assert.match(namedAr, /Summer sale/);
    assert.ok(!LATIN.test(namedAr.replace('Summer sale', '')), namedAr);
    // An ad id the device knows reads with its customer's name.
    f.state.language = 'en';
    const byId = f.sandbox.describe409({ status: 409, message: `${R1}: adA` }, 'x');
    assert.match(byId, /adA/);
    assert.match(byId, /Customer One/);
  });

  await check('C7: the edit history names the old-debt rows in Arabic', async () => {
    const f = fixture({ language: 'ar' });
    assert.ok(!LATIN.test(f.sandbox._editHistoryFieldLabel('Old LYD Debt')));
    assert.ok(!LATIN.test(f.sandbox._editHistoryFieldLabel('Old LYD Debt Release Reason')));
  });

  // ======================================================== C1: the dialog is lazy

  await check('C1: the dialog and the local planner ship in the admin-tools lazy bundle; the startup bundle keeps the twin, the rows and the hooks', async () => {
    const lazyFiles = manifest.lazy['admin-tools.js'];
    const startup = manifest.files.map(file => fs.readFileSync(path.join(root, 'src', file), 'utf8')).join('\n');
    const lazy = lazyFiles.map(file => fs.readFileSync(path.join(root, 'src', file), 'utf8')).join('\n');
    for (const name of ['resolveAdOldLydDebtNow', 'planLocalOldLydDebt', 'applyLocalOldLydDebt', 'apiLegacyLydDebt', 'parseOldLydDebtRate']) {
      assert.ok(new RegExp(`function ${name}\\(`).test(lazy), `${name} is not in admin-tools.js`);
      assert.ok(!new RegExp(`function ${name}\\(`).test(startup), `${name} is in the startup bundle`);
    }
    for (const name of ['getAdUnpricedLydDebtReceiptId', 'isOldLydDebtRefusal', 'oldLydDebtError', 'resolveAdOldLydDebt']) {
      assert.ok(new RegExp(`function ${name}\\(`).test(startup), `${name} is not in the startup bundle`);
    }
  });

  await check('C1: a staff member without admin rights loads the bundle on demand; a failed download says so and changes nothing', async () => {
    const f = fixture({ lazy: false, server: true });
    f.state.currentUser = { id: 'office', name: 'Office', role: 'Employee', permissions: { ads: ['view', 'edit', 'stopAd'] } };
    f.state.users = [f.state.currentUser];
    let loads = 0;
    f.sandbox.ensureAdminToolsLoaded = async () => { loads += 1; };
    const calls = stubLegacyRoute(f, priceReply());
    const done = await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
    assert.equal(done, false);
    assert.equal(loads, 1, 'the bundle was never asked for');
    assert.equal(calls.length, 0);
    assert.ok(f.notes.some(n => n.type === 'error' && /old debt/i.test(n.title + n.message)), JSON.stringify(f.notes));
    // No edit rights: nothing is downloaded at all.
    f.state.currentUser.permissions = { ads: ['view', 'stopAd'] };
    assert.equal(await f.sandbox.resolveAdOldLydDebt('adA', { force: true }), false);
    assert.equal(loads, 1);
  });

  // ======================================================== server mode: the stop retries itself

  for (const source of ['modal', 'reconciliation']) {
    await check(`C2/30: a server stop refused for the old debt asks the rate, records it and stops again once (${source})`, async () => {
      const f = fixture({ server: true });
      const dom = stopDom(f);
      if (source === 'modal') f.sandbox.stopAd('adA');
      const stops = [];
      f.sandbox.apiStopAd = async (id, body) => {
        stops.push(plain(body));
        if (stops.length === 1) throw Object.assign(new Error(R1), { status: 409 });
        return { ad: entity(pricedAd({ status: 'Stopped', spentUSD: 6, dueAllocations: [{ receiptId: 'R', amountUSD: 6 }], dueAmountToUseUSD: 6, _lastModified: 7 })), updatedReceipts: [], replayed: false };
      };
      const calls = stubLegacyRoute(f, priceReply());
      f.answers.prompt.push('٥');
      f.answers.confirm.push(true);
      const result = await f.sandbox.confirmStopAd('adA', source);
      assert.equal(result, true, JSON.stringify(f.notes));
      assert.equal(stops.length, 2, 'the stop was not retried exactly once');
      assert.equal(stops[0].expectedLastModified, 5);
      assert.equal(stops[1].expectedLastModified, 6, 'the retry did not send the new version');
      assert.notEqual(stops[1].idempotencyKey, stops[0].idempotencyKey, 'the retry reused the refused stop\'s key');
      assert.equal(stops[1].spentMinorUSD, 600);
      assert.deepEqual(calls.map(call => [call.body.mode, call.body.exchangeRate ?? null]), [['quote', null], ['quote', 5], ['commit', 5]]);
      assert.ok(calls.every(call => /\/api\/ads\/adA\/legacy-lyd-debt\?include_media=false$/.test(call.url)), calls[0].url);
      const commit = calls[2].body;
      assert.equal(commit.expectedRecordMinorUSD, 1000);
      assert.equal(commit.expectedCompanyMinorUSD, 0, 'the commit does not carry the company share its confirm showed');
      assert.equal(commit.expectedLastModified, 5);
      assert.match(commit.idempotencyKey, /^old-lyd-debt:/);
      assert.equal(commit.acknowledgeCapped, false);
      assert.equal(f.prompts.length, 1);
      assert.match(f.prompts[0].message, /^Set the old debt's exchange rate\n/);
      assert.match(f.prompts[0].message, /50\.00 LYD/);
      assert.match(f.prompts[0].message, /receipt S-1/);
      assert.match(f.prompts[0].message, /Receipt S-1 is recorded at 5/);
      assert.equal(f.prompts[0].kind, 'Next');
      assert.equal(f.confirms.length, 1);
      assert.match(f.confirms[0].message, /^Record this old debt\?\n50\.00 LYD at 5\.0000 = \$10\.00\./);
      assert.match(f.confirms[0].message, /dollar debt on receipt S-1/);
      assert.equal(f.confirms[0].kind, 'Record debt');
      assert.equal(f.ad('adA').status, 'Stopped');
      if (source === 'modal') assert.equal(dom.modal.dataset.v, '6', 'the open Stop dialog kept the refused version');
      assert.ok(dom.focused.length >= 1, 'the question box opened without its opener focused');
      assert.ok(f.notes.some(n => n.title === 'Old Debt Recorded' && /\$10\.00 is now recorded on receipt S-1/.test(n.message)), JSON.stringify(f.notes));
      assert.ok(f.notes.some(n => n.title === 'Ad Stopped'), JSON.stringify(f.notes));
    });
  }

  await check('the Stop dialog\'s late focus on its spend field never takes the focus from a question box opened over it', async () => {
    const f = fixture({ server: true });
    const dom = stopDom(f);
    let focused = 0;
    Object.assign(dom.nodes, { 'stop-ad-spent-display': {}, 'stop-ad-remaining': {} });
    Object.assign(dom.nodes['stop-ad-spent'], { focus() { focused += 1; }, addEventListener() {} });
    const timers = [];
    f.sandbox.setTimeout = fn => { timers.push(fn); return timers.length; };
    f.sandbox.stopAd('adA');
    assert.equal(timers.length, 1, 'the Stop dialog schedules its focus');
    const byId = f.sandbox.document.getElementById;
    f.sandbox.document.getElementById = id => (id === 'app-ask' ? { id } : byId(id));
    timers[0]();
    assert.equal(focused, 0, 'before: the spend field took the focus from the rate question (e2e: a refusal answered within 100 ms)');
    f.sandbox.document.getElementById = byId;
    timers[0]();
    assert.equal(focused, 1, 'with no question open the field is focused as before');
  });

  await check('C3-C6/31: Cancel at the prompt or the confirm records nothing and shows the refusal in the screen language', async () => {
    for (const [language, cancelAt] of [['en', 'prompt'], ['en', 'confirm'], ['ar', 'prompt']]) {
      const f = fixture({ server: true, language });
      stopDom(f);
      f.sandbox.stopAd('adA');
      const stops = [];
      f.sandbox.apiStopAd = async (id, body) => { stops.push(body); throw Object.assign(new Error(R1), { status: 409 }); };
      const calls = stubLegacyRoute(f, priceReply());
      if (cancelAt === 'confirm') f.answers.prompt.push('5');
      const result = await f.sandbox.confirmStopAd('adA');
      assert.equal(result, false);
      assert.equal(stops.length, 1, `${language}/${cancelAt}: the stop was sent again`);
      assert.ok(!calls.some(call => call.body.mode === 'commit'), `${language}/${cancelAt}: a commit was sent`);
      const refusal = f.notes.find(n => n.type === 'error');
      assert.ok(refusal, JSON.stringify(f.notes));
      if (language === 'en') assert.match(refusal.message, /old debt in dinars/);
      else assert.ok(!LATIN.test(refusal.message), refusal.message);
      assert.equal(f.ad('adA').dueAmountToUseLYD, 50, 'the record changed');
    }
  });

  await check('C3-C6/31: a rate of 1, 0.001, junk, nothing or 2000 sends no second quote and says which rates work', async () => {
    for (const typed of ['1', '0.001', 'abc', '', '2000', '1.00004']) {
      const f = fixture({ server: true });
      const calls = stubLegacyRoute(f, priceReply());
      f.answers.prompt.push(typed);
      f.answers.confirm.push(true);
      const done = await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
      assert.equal(done, false, typed);
      assert.deepEqual(calls.map(call => call.body.mode), ['quote'], `"${typed}" was sent`);
      assert.ok(f.notes.some(n => n.title === 'Rate Not Saved' && /above 0\.001 and up to 1000, other than 1/.test(n.message)), JSON.stringify(f.notes));
    }
  });

  await check('C3-C6/31: a user without ads.edit gets no dialog, only the refusal that names who can fix it', async () => {
    const f = fixture({ server: true });
    f.state.currentUser = { id: 'office', name: 'Office', role: 'Employee', permissions: { ads: ['view', 'stopAd'] } };
    f.state.users = [f.state.currentUser];
    stopDom(f);
    f.sandbox.stopAd('adA');
    f.sandbox.apiStopAd = async () => { throw Object.assign(new Error(R1), { status: 409 }); };
    const calls = stubLegacyRoute(f, priceReply());
    assert.equal(await f.sandbox.confirmStopAd('adA'), false);
    assert.equal(calls.length, 0);
    assert.equal(f.prompts.length + f.confirms.length, 0);
    assert.ok(f.notes.some(n => n.type === 'error' && /Someone who can edit ads/.test(n.message)), JSON.stringify(f.notes));
  });

  await check('31: a quote that releases leads to the release confirm and a commit with expectedRecordMinorUSD 0 and no rate', async () => {
    const f = fixture({ server: true });
    const calls = stubLegacyRoute(f, body => (body.mode === 'quote'
      ? { committed: false, quote: quote({ action: 'release', releaseReason: 'receipt_closed', recordedAs: null }) }
      : { committed: true, quote: quote({ action: 'release', releaseReason: 'receipt_closed', recordedAs: null }), ad: entity(unpricedShopAd({ dueAmountToUseLYD: 0, receiptId: '', _lastModified: 6 })) }));
    f.answers.confirm.push(true);
    const done = await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
    assert.equal(done, 'release');
    assert.equal(f.prompts.length, 0);
    assert.match(f.confirms[0].message, /^Release the old debt\?\nReceipt S-1 for this ad's old debt of 50\.00 LYD is canceled, so nothing of it is owed\./);
    assert.match(f.confirms[0].message, /stays in the ad's history/);
    assert.equal(f.confirms[0].kind, 'Release');
    const commit = calls.find(call => call.body.mode === 'commit').body;
    assert.equal(commit.expectedRecordMinorUSD, 0);
    assert.ok(!('exchangeRate' in commit) || commit.exchangeRate == null, JSON.stringify(commit));
    assert.equal(f.ad('adA').dueAmountToUseLYD, 0);
    assert.ok(f.notes.some(n => n.title === 'Old Debt Released' && /50\.00 LYD was removed/.test(n.message)), JSON.stringify(f.notes));
    // already_funded words.
    const g = fixture({ server: true });
    stubLegacyRoute(g, () => ({ committed: false, quote: quote({ action: 'release', releaseReason: 'already_funded', recordedAs: null }) }));
    await g.sandbox.resolveAdOldLydDebt('adA', { force: true });
    assert.match(g.confirms[0].message, /other funding already covers its spend, so its old debt of 50\.00 LYD is no longer owed/);
  });

  await check('A6/C3: the confirm shows the capped, rate-mismatch and budget warnings, and a capped save sends acknowledgeCapped', async () => {
    const f = fixture({ server: true });
    const calls = stubLegacyRoute(f, priceReply({ second: { capped: true, pricedMinorUSD: 4545455, recordMinorUSD: 1000, rateMismatch: true, budgetWillChange: true, budgetAfterEditMinorUSD: 1000 } }));
    f.answers.prompt.push('0.0011');
    f.answers.confirm.push(true);
    await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
    const message = f.confirms[0].message;
    assert.match(message, /50\.00 LYD at 0\.0011 = \$45,454\.55\./);
    assert.match(message, /the rate may be wrong/);
    assert.match(message, /Only \$10\.00 will be recorded/);
    assert.match(message, /far from receipt S-1's rate \(5\)/);
    assert.match(message, /budget to \$10\.00/);
    const commit = calls.find(call => call.body.mode === 'commit').body;
    assert.equal(commit.acknowledgeCapped, true);
    assert.equal(commit.expectedRecordMinorUSD, 1000);
    assert.equal(commit.exchangeRate, 0.0011);
  });

  await check('A3/C4: a quote that needs review offers only "Release without recording", with a typed reason and a warning', async () => {
    const f = fixture({ server: true });
    const calls = stubLegacyRoute(f, body => (body.mode === 'quote'
      ? { committed: false, quote: quote({ action: 'review', reviewReason: 'receipt_unknown', recordedAs: null }) }
      : { committed: true, quote: quote({ action: 'release', releaseReason: 'cannot_book', recordedAs: null }), ad: entity(unpricedShopAd({ dueAmountToUseLYD: 0, receiptId: '', _lastModified: 6 })) }));
    f.answers.prompt.push('  Paper receipt lost  ');
    const done = await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
    assert.equal(done, 'release');
    assert.equal(f.prompts.length, 1);
    assert.match(f.prompts[0].message, /^Release without recording\?\n/);
    assert.match(f.prompts[0].message, /real receipt is unknown/);
    assert.match(f.prompts[0].message, /stays in the ad's history/);
    assert.equal(f.prompts[0].kind, 'Release without recording');
    const commit = calls.find(call => call.body.mode === 'commit').body;
    assert.equal(commit.releaseReason, 'cannot_book');
    assert.equal(commit.reason, 'Paper receipt lost');
    assert.equal(commit.expectedRecordMinorUSD, 0);
    // An empty reason is refused before anything is sent.
    const g = fixture({ server: true });
    const gCalls = stubLegacyRoute(g, () => ({ committed: false, quote: quote({ action: 'review', reviewReason: 'amount_unknown', recordedAs: null }) }));
    g.answers.prompt.push('   ');
    assert.equal(await g.sandbox.resolveAdOldLydDebt('adA', { force: true }), false);
    assert.ok(!gCalls.some(call => call.body.mode === 'commit'));
    assert.match(g.prompts[0].message, /amount is \$0 or unknown/);
    assert.ok(g.notes.some(n => /why this old debt cannot be recorded/i.test(n.message)), JSON.stringify(g.notes));
    // Not allowed to release without recording: no field, the reason it cannot be priced instead.
    const h = fixture({ server: true });
    stubLegacyRoute(h, () => ({ committed: false, quote: quote({ action: 'review', reviewReason: 'receipt_unknown', recordedAs: null, cannotBookAllowed: false }) }));
    assert.equal(await h.sandbox.resolveAdOldLydDebt('adA', { force: true }), false);
    assert.equal(h.prompts.length, 0);
    assert.ok(h.notes.some(n => n.type === 'error' && /needs review/.test(n.message) && /Only an Admin/.test(n.message)), JSON.stringify(h.notes));
  });

  await check('A3/C4: a price refused for receipt room or shape offers "Release without recording" with the reason', async () => {
    for (const refusal of ['Insufficient In Shop receipt balance', 'Linked In Shop receipt belongs to another customer']) {
      const f = fixture({ server: true });
      const calls = stubLegacyRoute(f, (body, n) => {
        if (n === 1) return { committed: false, quote: quote() };
        if (body.mode === 'quote' && body.releaseReason !== 'cannot_book') throw Object.assign(new Error(refusal), { status: /Insufficient/.test(refusal) ? 409 : 400 });
        return { committed: true, quote: quote({ action: 'release', releaseReason: 'cannot_book', recordedAs: null }), ad: entity(unpricedShopAd({ dueAmountToUseLYD: 0, receiptId: '', _lastModified: 6 })) };
      });
      f.answers.prompt.push('5', 'Receipt was used up by another ad');
      const done = await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
      assert.equal(done, 'release', refusal);
      assert.equal(f.prompts.length, 2);
      assert.match(f.prompts[1].message, /^Release without recording\?\n/);
      assert.match(f.prompts[1].message, /cannot be recorded/);
      const commit = calls.find(call => call.body.mode === 'commit').body;
      assert.equal(commit.releaseReason, 'cannot_book');
      assert.equal(commit.reason, 'Receipt was used up by another ad');
    }
    // A refused rate (R5) is the person's to fix: no release offer.
    const g = fixture({ server: true });
    stubLegacyRoute(g, (body, n) => { if (n === 1) return { committed: false, quote: quote() }; throw Object.assign(new Error(R5), { status: 409 }); });
    g.answers.prompt.push('5');
    assert.equal(await g.sandbox.resolveAdOldLydDebt('adA', { force: true }), false);
    assert.equal(g.prompts.length, 1);
    assert.ok(g.notes.some(n => n.title === 'Old Debt Not Saved' && /less than one cent/.test(n.message)), JSON.stringify(g.notes));
  });

  await check('A7: a quote without receipt access names no receipt, number or rate', async () => {
    const f = fixture({ server: true });
    stubLegacyRoute(f, priceReply({ first: { receiptLabel: '', receiptVisible: false, receiptRate: null, receiptPaid: null }, second: { receiptLabel: '', receiptVisible: false, receiptRate: null } }));
    f.answers.prompt.push('5');
    await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
    assert.ok(!/S-1|is recorded at/.test(f.prompts[0].message), f.prompts[0].message);
    assert.match(f.prompts[0].message, /50\.00 LYD on its receipt/);
    assert.ok(!/S-1/.test(f.confirms[0].message), f.confirms[0].message);
  });

  await check('r1 #5 (A7): a hidden quote never tells whether its receipt is paid, in either language', async () => {
    // "receipt": what the server sends now; "paid" and "due": an older server's hidden quote, worded the same.
    for (const language of ['en', 'ar']) {
      for (const recordedAs of ['receipt', 'paid', 'due']) {
        const f = fixture({ server: true, language });
        const hidden = { receiptLabel: '', receiptVisible: false, receiptRate: null, receiptPaid: null, recordedAs };
        stubLegacyRoute(f, priceReply({ first: hidden, second: hidden }));
        f.answers.prompt.push('5');
        await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
        const message = f.confirms[0].message;
        assert.ok(!/paid|debt on/i.test(message) && !message.includes('مدفوع') && !message.includes('ديناً'), `${language}/${recordedAs}: ${message}`);
        assert.match(message, language === 'ar' ? /يُسجَّل على وصله\./ : /It is recorded on its receipt\./);
      }
    }
    // With access, the paid receipt is still named as paid.
    const f = fixture({ server: true });
    stubLegacyRoute(f, priceReply({ second: { recordedAs: 'paid', receiptPaid: true } }));
    f.answers.prompt.push('5');
    await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
    assert.match(f.confirms[0].message, /Receipt S-1 is already paid, so it is recorded as paid from that receipt\./);
  });

  await check('r1 #1: the confirm shows the part the company already covered, and where the rest goes', async () => {
    for (const [second, rest] of [
      [{ recordedAs: 'paid', receiptPaid: true, companyMinorUSD: 500 }, /The rest is recorded as paid from receipt S-1, which is already paid\./],
      [{ recordedAs: 'due', companyMinorUSD: 400 }, /The rest becomes a dollar debt on receipt S-1\./],
      [{ recordedAs: 'receipt', receiptVisible: false, receiptLabel: '', receiptRate: null, companyMinorUSD: 400 }, /The rest is recorded on its receipt\./]
    ]) {
      const f = fixture({ server: true });
      stubLegacyRoute(f, priceReply({ second }));
      f.answers.prompt.push('5');
      await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
      const message = f.confirms[0].message;
      assert.match(message, new RegExp(`\\$${(second.companyMinorUSD / 100).toFixed(2).replace('.', '\\.')} of it was already covered by the company`), message);
      assert.match(message, rest, message);
    }
    const all = fixture({ server: true, language: 'ar' });
    stubLegacyRoute(all, priceReply({ second: { recordedAs: 'paid', receiptPaid: true, companyMinorUSD: 1000 } }));
    all.answers.prompt.push('5');
    await all.sandbox.resolveAdOldLydDebt('adA', { force: true });
    const message = all.confirms[0].message;
    assert.match(message, /غطّت الشركة/);
    assert.ok(!message.includes('مدفوع') && !message.includes('الباقي'), message);  // all of it company money: no receipt line
  });

  await check('r3 P3: the save carries the company share its confirm showed, so the server can refuse a split that changed', async () => {
    const f = fixture({ server: true });
    const calls = stubLegacyRoute(f, priceReply({ second: { companyMinorUSD: 500 } }));
    f.answers.prompt.push('5');
    f.answers.confirm.push(true);
    assert.equal(await f.sandbox.resolveAdOldLydDebt('adA', { force: true }), 'price', JSON.stringify(f.notes));
    assert.match(f.confirms[0].message, /\$5\.00 of it was already covered by the company/);
    const commit = calls.find(call => call.body.mode === 'commit').body;
    assert.deepEqual([commit.expectedRecordMinorUSD, commit.expectedCompanyMinorUSD], [1000, 500]);
    // The server's answer when the split moved on between the confirm and the save (R4): the save is refused.
    const g = fixture({ server: true });
    stubLegacyRoute(g, body => {
      if (body.mode === 'commit') throw Object.assign(new Error(R4), { status: 409 });
      return priceReply({ second: { companyMinorUSD: 1000 } })(body);
    });
    g.answers.prompt.push('5');
    g.answers.confirm.push(true);
    assert.equal(await g.sandbox.resolveAdOldLydDebt('adA', { force: true }), false);
    assert.ok(g.notes.some(n => n.title === 'Old Debt Not Saved' && /changed on another device/.test(n.message)), JSON.stringify(g.notes));
  });

  await check('A2: a stopped ad\'s baseline price never asks to save the stop again', async () => {
    const f = fixture({ server: true });
    stubLegacyRoute(f, priceReply({ first: { recordedAs: 'stopBaseline' }, second: { recordedAs: 'stopBaseline' } }));
    f.answers.prompt.push('5');
    f.answers.confirm.push(true);
    await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
    assert.match(f.confirms[0].message, /original funding/);
    assert.ok(!/save the stop again/i.test(f.confirms[0].message + f.notes.map(n => n.message).join(' ')));
  });

  await check('a lost answer to the commit says it may have gone through; a version 409 says the ad changed', async () => {
    const f = fixture({ server: true });
    f.sandbox.describeNetworkError = () => 'offline';
    stubLegacyRoute(f, (body, n) => {
      if (body.mode === 'commit') throw Object.assign(new TypeError('Failed to fetch'), { name: 'TypeError' });
      return priceReply()(body, n);
    });
    f.answers.prompt.push('5');
    f.answers.confirm.push(true);
    assert.equal(await f.sandbox.resolveAdOldLydDebt('adA', { force: true }), false);
    assert.ok(f.notes.some(n => n.title === 'Old Debt Not Saved' && /may have/.test(n.message)), JSON.stringify(f.notes));
    const g = fixture({ server: true });
    stubLegacyRoute(g, () => { throw Object.assign(new Error('Conflict: ad has changed'), { status: 409 }); });
    assert.equal(await g.sandbox.resolveAdOldLydDebt('adA', { force: true }), false);
    assert.ok(g.notes.some(n => /changed on another device/.test(n.message)), JSON.stringify(g.notes));
  });

  // ======================================================== the ad form

  await check('C7-C10/32: an ad-form save refused for the old debt runs the dialog, reloads the form with "Ad Updated", and never resaves', async () => {
    const f = fixture({ server: true });
    const sent = [];
    f.sandbox.saveAdThroughAtomicServer = async (action, id, version, data) => { sent.push(data); throw Object.assign(new Error(R1), { status: 409 }); };
    stubLegacyRoute(f, priceReply());
    f.sandbox.apiGetEntity = async () => entity(pricedAd());
    let renders = 0;
    f.sandbox.renderModal = () => { renders += 1; };
    f.sandbox.initAdFunding = () => {};
    const form = { id: 'modal-form' };
    const nodes = { 'modal-form': form };
    f.sandbox.document.getElementById = id => nodes[id] || null;
    f.state.activeModal = 'ad';
    f.state.modalData = f.ad('adA');
    // The save path itself is driven by ad-modal-submit-checks; here the refusal reaches the catch's handler.
    f.answers.prompt.push('5');
    f.answers.confirm.push(true);
    const submitData = f.state.modalData;
    await f.sandbox.handleOldLydDebtRefusalInAdForm(Object.assign(new Error(R1), { status: 409 }), submitData, () => f.state.modalData === submitData && f.sandbox.document.getElementById('modal-form') === form);
    assert.equal(sent.length, 0, 'the form saved by itself');
    assert.equal(f.state.modalData._lastModified, 6, 'the open form still shows the refused version');
    assert.equal(renders, 1);
    assert.ok(f.notes.some(n => n.title === 'Ad Updated' && /now recorded in dollars\. Check the funding and save again/.test(n.message)), JSON.stringify(f.notes));
    assert.ok(!f.notes.some(n => /changed on another device/.test(n.message)), JSON.stringify(f.notes));
  });

  await check('C9: the ad form\'s save catch hands an old-debt refusal to the dialog before its other refusals', async () => {
    const modals = fs.readFileSync(path.join(root, 'src', '15-modals.js'), 'utf8');
    const catchAt = modals.indexOf("console.error('Error saving ad:', error);");
    assert.ok(catchAt > 0);
    const block = modals.slice(catchAt, catchAt + 1500);
    assert.ok(/handleOldLydDebtRefusalInAdForm\(error, submitData, submitIsCurrent\)/.test(block), 'the ad form catch does not call the old-debt handler');
    assert.ok(block.indexOf('handleOldLydDebtRefusalInAdForm') < block.indexOf('const conflict = isVersionConflict409(error);'));
  });

  await check('C9/32: the Edit Ad notice shows the old debt, and its button only to someone who can edit the ad', async () => {
    const render = user => {
      const f = fixture();
      if (user) { f.state.currentUser = user; f.state.users = [user]; }
      const made = [];
      const makeElement = f.sandbox.document.createElement;
      f.sandbox.document.createElement = tag => { const el = makeElement(tag); made.push(el); return el; };
      f.state.activeModal = 'ad';
      f.state.modalData = f.ad('adA');
      f.sandbox.initAdFunding(f.state.modalData);
      f.sandbox.renderModal();
      return made.map(el => String(el.innerHTML || '')).join('\n');
    };
    const html = render(null);
    assert.ok(html.includes('data-section="old-lyd-debt"'), 'no notice');
    assert.ok(html.includes('Old debt in dinars without an exchange rate'));
    assert.ok(html.includes('50.00 LYD') && html.includes('S-1'), 'the notice does not name the amount and receipt');
    assert.ok(html.includes('data-action="set-old-lyd-debt-rate"'), 'no button for an Admin');
    const viewer = render({ id: 'viewer', name: 'Viewer', role: 'Employee', permissions: { ads: ['view'] } });
    assert.ok(viewer.includes('data-section="old-lyd-debt"'), 'the notice is for everyone who sees the ad');
    assert.ok(!viewer.includes('data-action="set-old-lyd-debt-rate"'), 'a viewer got the button');
    // A priced ad shows nothing.
    const f = fixture({ ads: [pricedAd()] });
    const made = [];
    const makeElement = f.sandbox.document.createElement;
    f.sandbox.document.createElement = tag => { const el = makeElement(tag); made.push(el); return el; };
    f.state.activeModal = 'ad';
    f.state.modalData = f.ad('adA');
    f.sandbox.initAdFunding(f.state.modalData);
    f.sandbox.renderModal();
    assert.ok(!made.some(el => String(el.innerHTML || '').includes('data-section="old-lyd-debt"')));
  });

  // ======================================================== local mode (C6)

  await check('C6/33: the local planner prices into a due row, writes the history entry and a local audit row', async () => {
    const f = fixture();
    f.answers.prompt.push('5');
    f.answers.confirm.push(true);
    const done = await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
    assert.equal(done, 'price', JSON.stringify(f.notes));
    const ad = f.ad('adA');
    assert.deepEqual(plain(ad.dueAllocations), [{ receiptId: 'R', amountUSD: 10 }]);
    assert.equal(ad.dueAmountToUseUSD, 10);
    assert.equal(ad.dueAmountToUseLYD, 0);
    assert.equal(ad.receiptId, 'R');
    assert.equal(ad.exchangeRate, undefined, 'the typed rate is the debt\'s, never written on the ad');
    assert.deepEqual(plain(ad.editHistory.at(-1).changes), [{ field: 'Old LYD Debt', from: '50.00 LYD', to: '50.00 LYD ÷ 5.0000 = 10.00 USD' }]);
    assert.equal(ad.editCount, 1);
    assert.ok(f.state.logs.some(row => row.resourceId === 'adA' && /Old LYD debt priced/.test(row.description)), 'no local audit row');
    assert.equal(f.sandbox.getAdUnpricedLydDebtReceiptId(ad), '');
    assert.equal(f.sandbox.getDeliveryReceiptDueUsage('R').usedDueUSD, 10);
  });

  await check('C6/33: local release, review, R2/R3/R5 and the capped acknowledgement follow the server', async () => {
    const closed = fixture({ receipts: [shopReceipt({ status: 'Canceled' })] });
    closed.answers.confirm.push(true);
    assert.equal(await closed.sandbox.resolveAdOldLydDebt('adA', { force: true }), 'release');
    assert.equal(closed.ad('adA').dueAmountToUseLYD, 0);
    assert.equal(closed.ad('adA').receiptId, '', 'a released In-Shop debt keeps no receipt link');
    assert.ok(closed.state.logs.some(row => /Old LYD debt released/.test(row.description)));

    const refunded = fixture({ ads: [unpricedShopAd({ refundType: 'Full' })] });
    await assert.rejects(() => refunded.sandbox.applyLocalOldLydDebt(refunded.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000 }), error => error.message === R3);
    const none = fixture({ ads: [pricedAd()] });
    await assert.rejects(() => none.sandbox.applyLocalOldLydDebt(none.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000 }), error => error.message === R2);
    const changed = fixture();
    await assert.rejects(() => changed.sandbox.applyLocalOldLydDebt(changed.ad('adA'), { rate: 5, expectedRecordMinorUSD: 999 }), error => error.message === R4);
    const tiny = fixture({ ads: [unpricedShopAd({ dueAmountToUseLYD: 0.01 })] });
    await assert.rejects(() => tiny.sandbox.applyLocalOldLydDebt(tiny.ad('adA'), { rate: 5, expectedRecordMinorUSD: 0 }), error => error.message === R5);
    const capped = fixture({ ads: [unpricedShopAd({ amountUSD: 8 })] });
    await assert.rejects(() => capped.sandbox.applyLocalOldLydDebt(capped.ad('adA'), { rate: 5, expectedRecordMinorUSD: 800 }), error => error.message === R7);
    const saved = await capped.sandbox.applyLocalOldLydDebt(capped.ad('adA'), { rate: 5, expectedRecordMinorUSD: 800, acknowledgeCapped: true });
    assert.equal(saved.quote.capped, true);
    assert.deepEqual(plain(capped.ad('adA').dueAllocations), [{ receiptId: 'R', amountUSD: 8 }]);
    assert.equal(capped.ad('adA').editHistory.at(-1).changes[0].to, '50.00 LYD ÷ 5.0000 = 10.00 USD; 8.00 USD recorded');
  });

  await check('C6/33: a local price that does not fit the receipt is refused and changes nothing; Release without recording then works', async () => {
    const other = unpricedShopAd({ id: 'adX', dueAmountToUseLYD: 0, dueAllocations: [{ receiptId: 'R', amountUSD: 95 }], dueAmountToUseUSD: 95, amountUSD: 95 });
    const f = fixture({ ads: [unpricedShopAd(), other] });
    const before = plain(f.ad('adA'));
    f.answers.prompt.push('5', 'Receipt already used by another ad');
    const done = await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
    assert.equal(done, 'release');
    assert.match(f.prompts[1].message, /cannot be recorded/);
    const after = f.ad('adA');
    assert.equal(after.dueAmountToUseLYD, 0);
    assert.deepEqual(plain(after.dueAllocations), before.dueAllocations, 'a refused price wrote a row');
    assert.deepEqual(plain(after.editHistory.at(-1).changes), [
      { field: 'Old LYD Debt', from: '50.00 LYD', to: '0.00 LYD' },
      { field: 'Old LYD Debt Release Reason', from: '—', to: 'Receipt already used by another ad' }
    ]);
  });

  await check('C6/33: a local price on a Paid receipt goes through the paid planner; a capacity failure leaves state.ads alone', async () => {
    const f = fixture({ receipts: [shopReceipt({ status: 'Paid', isPaid: true, amountUSD: 100 })] });
    await f.sandbox.applyLocalOldLydDebt(f.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000 });
    const ad = f.ad('adA');
    assert.deepEqual(plain(ad.receiptAllocations), [{ receiptId: 'R', amountUSD: 10 }]);
    assert.deepEqual(plain(ad.dueAllocations), []);
    assert.equal(ad.dueAmountToUseLYD, 0);
    assert.equal(f.sandbox.getAdPaymentState(ad), 'paid', 'fully funded by the paid receipt');
    const full = paidReceipt('R', { amountUSD: 5 });
    const g = fixture({ receipts: [full] });
    const before = JSON.stringify(g.state.ads);
    await assert.rejects(() => g.sandbox.applyLocalOldLydDebt(g.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000 }), /insufficient/i);
    assert.equal(JSON.stringify(g.state.ads), before, 'a refused paid conversion changed state.ads');
  });

  await check('r1 #1 (C6): a local price lands the receipt\'s unassigned company coverage first, as the server does', async () => {
    // $50 of the $100 receipt covered; another ad holds $44 of it as its company row, so $6 is unassigned.
    const holder = { id: 'adX', recordType: 'ad', customerId: 'c1', status: 'Stopped', paymentStatus: 'not_paid', isPaid: false,
      collectionMethod: 'in_shop', receiptId: 'R', amountUSD: 44, spentUSD: 44, receiptAllocations: [], dueAllocations: [],
      companyFundingAllocations: [{ receiptId: 'R', amountUSD: 44 }], dueAmountToUseUSD: 0, dueAmountToUseLYD: 0, _lastModified: 2 };
    const f = fixture({ ads: [unpricedShopAd({ amountUSD: 60 }), holder], receipts: [shopReceipt({ companyCoveredUSD: 50 })] });
    const { quote } = f.sandbox._oldDebtLocalQuote(f.ad('adA'), { rate: 5 });
    assert.equal(quote.recordMinorUSD, 1000);
    assert.equal(quote.companyMinorUSD, 600);
    await f.sandbox.applyLocalOldLydDebt(f.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000, expectedCompanyMinorUSD: 600 });
    const ad = f.ad('adA');
    assert.deepEqual(plain(ad.companyFundingAllocations), [{ receiptId: 'R', amountUSD: 6 }]);
    assert.deepEqual(plain(ad.dueAllocations), [{ receiptId: 'R', amountUSD: 4 }]);
    assert.equal(ad.dueAmountToUseUSD, 4);
    assert.equal(ad.editHistory.at(-1).changes[0].to, '50.00 LYD ÷ 5.0000 = 10.00 USD; 6.00 USD covered by the company');
    const ar = fixture({ language: 'ar' });
    const shown = ar.sandbox._editHistoryValueText(ad.editHistory.at(-1).changes[0].to, 'Old LYD Debt');
    assert.ok(!LATIN.test(shown) && shown.includes('غطّت الشركة 6.00 $'), shown);
    // Without coverage on the receipt nothing lands.
    const g = fixture({ ads: [unpricedShopAd({ amountUSD: 60 })] });
    assert.equal(g.sandbox._oldDebtLocalQuote(g.ad('adA'), { rate: 5 }).quote.companyMinorUSD, 0);
  });

  await check('r1 #1 (C6): a company part that pays the whole record still has to fit the receipt\'s room, unpaid or Paid', async () => {
    // All $100 of coverage unassigned; another ad took $95 of the $100 receipt (a paid row once it was settled).
    for (const settled of [false, true]) {
      const taker = room => ({ id: 'adX', recordType: 'ad', customerId: 'c1', status: 'Stopped', paymentStatus: 'not_paid', isPaid: false,
        collectionMethod: 'in_shop', receiptId: settled ? '' : 'R', amountUSD: room, spentUSD: room, companyFundingAllocations: [],
        receiptAllocations: settled ? [{ receiptId: 'R', amountUSD: room }] : [], dueAllocations: settled ? [] : [{ receiptId: 'R', amountUSD: room }],
        dueAmountToUseUSD: settled ? 0 : room, dueAmountToUseLYD: 0, _lastModified: 2 });
      const receipt = shopReceipt(settled ? { status: 'Paid', isPaid: true, amountUSD: 0, companyCoveredUSD: 100 } : { companyCoveredUSD: 100 });
      const f = fixture({ ads: [unpricedShopAd({ amountUSD: 60 }), taker(95)], receipts: [receipt] });
      const before = JSON.stringify(f.state.ads);
      // Settled, the local settle planner (no company coverage in local mode) already refuses paid rows above the cash.
      const refusal = settled ? /^(Insufficient balance on receipt R|Paid receipt balance is insufficient for all linked ads)$/
        : /^Insufficient balance on receipt R$/;
      assert.throws(() => f.sandbox._oldDebtLocalQuote(f.ad('adA'), { rate: 5 }), error => refusal.test(error.message), `settled=${settled}`);
      await assert.rejects(f.sandbox.applyLocalOldLydDebt(f.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000 }),
        error => refusal.test(error.message));
      assert.equal(JSON.stringify(f.state.ads), before, `settled=${settled}: a refused price changed state.ads`);
    }
    // With $10 of room left the whole record lands as company money.
    const g = fixture({ ads: [unpricedShopAd({ amountUSD: 60 }), { id: 'adX', recordType: 'ad', customerId: 'c1', status: 'Stopped',
      paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'R', amountUSD: 90, spentUSD: 90,
      receiptAllocations: [], dueAllocations: [{ receiptId: 'R', amountUSD: 90 }], companyFundingAllocations: [], dueAmountToUseUSD: 90,
      dueAmountToUseLYD: 0, _lastModified: 2 }], receipts: [shopReceipt({ companyCoveredUSD: 100 })] });
    await g.sandbox.applyLocalOldLydDebt(g.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000, expectedCompanyMinorUSD: 1000 });
    assert.deepEqual(plain(g.ad('adA').companyFundingAllocations), [{ receiptId: 'R', amountUSD: 10 }]);
    assert.deepEqual(plain(g.ad('adA').dueAllocations), []);
  });

  await check('r3 P3 (C6): a local save keeps the company share its confirm showed, or refuses (R4) once another save took it', async () => {
    const f = fixture({ ads: [unpricedShopAd({ amountUSD: 60 }), unpricedShopAd({ id: 'adC', amountUSD: 60 })], receipts: [shopReceipt({ companyCoveredUSD: 10 })] });
    const quotes = ['adA', 'adC'].map(id => f.sandbox._oldDebtLocalQuote(f.ad(id), { rate: 5 }).quote);  // two quotes, then two saves
    assert.deepEqual(quotes.map(q => [q.recordMinorUSD, q.companyMinorUSD]), [[1000, 1000], [1000, 1000]]);
    await f.sandbox.applyLocalOldLydDebt(f.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000, expectedCompanyMinorUSD: 1000 });
    assert.deepEqual(plain(f.ad('adA').companyFundingAllocations), [{ receiptId: 'R', amountUSD: 10 }]);
    const before = JSON.stringify(f.ad('adC'));
    await assert.rejects(f.sandbox.applyLocalOldLydDebt(f.ad('adC'), { rate: 5, expectedRecordMinorUSD: 1000, expectedCompanyMinorUSD: 1000 }),
      error => error.message === R4);  // before: saved, the $10 the confirm called company money as the customer's due
    assert.equal(JSON.stringify(f.ad('adC')), before, 'a refused save changed the ad');
    // Quoted again, no company share is left: a save that names none keeps the record as the customer's due.
    assert.equal(f.sandbox._oldDebtLocalQuote(f.ad('adC'), { rate: 5 }).quote.companyMinorUSD, 0);
    await f.sandbox.applyLocalOldLydDebt(f.ad('adC'), { rate: 5, expectedRecordMinorUSD: 1000 });
    assert.deepEqual(plain(f.ad('adC').dueAllocations), [{ receiptId: 'R', amountUSD: 10 }]);
    // ...and one that names none cannot take a share the plan would land.
    const g = fixture({ ads: [unpricedShopAd({ amountUSD: 60 })], receipts: [shopReceipt({ companyCoveredUSD: 10 })] });
    await assert.rejects(g.sandbox.applyLocalOldLydDebt(g.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000 }), error => error.message === R4);
    assert.equal(g.ad('adA').dueAmountToUseLYD, 50);
  });

  await check('r1 #4 (C6): a local settle that pays a baseline twin\'s frozen share drops its live LYD, as the server does', async () => {
    // Rate 1: the unset rate the readers never trust (a missing rate makes the local settle refuse outright).
    const twin = unpricedShopAd({ exchangeRate: 1, status: 'Stopped', amountUSD: 60, spentUSD: 30, stopAllocationBaseline: {
      receipt: [], due: [], merged: [], dueLegacy: 10, dueLegacyReceiptId: 'R', paymentStatus: 'not_paid' } });
    const f = fixture({ ads: [twin], receipts: [shopReceipt({ status: 'Paid', isPaid: true })] });
    assert.equal(f.sandbox.getAdUnpricedLydDebtReceiptId(twin), '', 'a twin is no debt');
    const next = f.sandbox.planLocalReceiptPaidAdUpdates('R').find(item => item.data.id === 'adA').data;
    assert.deepEqual(plain(next.stopAllocationBaseline.receipt), [{ receiptId: 'R', amountUSD: 10 }]);
    assert.equal(next.dueAmountToUseLYD, 0, 'the twin mirrored the share just paid');
    assert.equal(f.sandbox.getAdUnpricedLydDebtReceiptId(next), '');
    // A figure that is no twin keeps its record: the settle never converts an unpriced mirror.
    const g = fixture({ ads: [unpricedShopAd({ exchangeRate: 1 })], receipts: [shopReceipt({ status: 'Paid', isPaid: true })] });
    assert.equal(g.sandbox.planLocalReceiptPaidAdUpdates('R').length, 0);
    assert.equal(g.ad('adA').dueAmountToUseLYD, 50);
  });

  await check('C6/A2: a locally stopped ad\'s baseline takes the due row and its live rows are re-planned at the stored spend', async () => {
    const stopped = unpricedShopAd({ status: 'Stopped', spentUSD: 6, stopAllocationBaseline: { receipt: [], due: [], merged: [], dueLegacy: 0 } });
    const f = fixture({ ads: [stopped] });
    await f.sandbox.applyLocalOldLydDebt(f.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000 });
    const ad = f.ad('adA');
    assert.deepEqual(plain(ad.stopAllocationBaseline.due), [{ receiptId: 'R', amountUSD: 10 }]);
    assert.deepEqual(plain(ad.dueAllocations), [{ receiptId: 'R', amountUSD: 6 }], 'the live rows were not re-planned');
    assert.equal(ad.dueAmountToUseUSD, 6);
    assert.equal(ad.status, 'Stopped');
    assert.equal(ad.spentUSD, 6);
  });

  await check('C6/33: a local stop runs the dialog first and then stops; Cancel refuses the stop and keeps the record', async () => {
    const f = fixture();
    stopDom(f);
    f.sandbox.stopAd('adA');
    f.answers.prompt.push('5');
    f.answers.confirm.push(true);
    await f.sandbox.confirmStopAd('adA');
    const ad = f.ad('adA');
    assert.equal(ad.status, 'Stopped', JSON.stringify(f.notes));
    assert.equal(ad.spentUSD, 6);
    assert.deepEqual(plain(ad.dueAllocations), [{ receiptId: 'R', amountUSD: 6 }]);
    assert.equal(ad.dueAmountToUseLYD, 0);
    assert.equal(ad.editHistory.at(-1).changes[0].field, 'Old LYD Debt');

    const g = fixture();
    stopDom(g);
    g.sandbox.stopAd('adA');
    await g.sandbox.confirmStopAd('adA');
    assert.equal(g.ad('adA').status, 'Active');
    assert.equal(g.ad('adA').dueAmountToUseLYD, 50);
    assert.ok(g.notes.some(n => n.type === 'error' && /old debt in dinars/.test(n.message)), JSON.stringify(g.notes));
  });

  await check('C6/33: local relink and settle refuse with the same text and write nothing', async () => {
    const ad = unpricedShopAd({ status: 'Completed', receiptAllocations: [{ receiptId: 'P', amountUSD: 5 }], amountUSD: 15 });
    const f = fixture({ ads: [ad], receipts: [shopReceipt(), paidReceipt('P'), paidReceipt('P2')] });
    const before = JSON.stringify(f.state.ads);
    await assert.rejects(() => f.sandbox.applyLocalReceiptRelink(f.ad('adA'), { paid: [{ receiptId: 'P2', amountUSD: 5 }], due: [] }), error => f.sandbox.isOldLydDebtRefusal(error));
    await assert.rejects(() => f.sandbox.applyLocalReceiptSettle(f.ad('adA'), { paid: [{ receiptId: 'P2', amountUSD: 5 }], due: [] }), error => f.sandbox.isOldLydDebtRefusal(error));
    assert.equal(JSON.stringify(f.state.ads), before);
  });

  await check('C6/33: a local edit that keeps the ad Not Paid refuses; one that settles it to Paid or writes it off clears it', async () => {
    const f = fixture();
    const ad = f.ad('adA');
    assert.throws(() => f.sandbox.planLocalOldLydEdit(ad, { ...ad, title: 'x' }), error => f.sandbox.isOldLydDebtRefusal(error));
    assert.deepEqual(plain(f.sandbox.planLocalOldLydEdit(ad, { ...ad, paymentStatus: 'paid', isPaid: true, receiptId: 'P' })), {
      change: { field: 'Old LYD Debt', from: '50.00 LYD', to: '0.00 LYD' },
      audit: { trigger: 'edit', releaseReason: 'marked_paid', lydMinor: 5000, receiptId: 'R' }
    });
    assert.equal(f.sandbox.planLocalOldLydEdit(ad, { ...ad, paymentStatus: 'wont_pay', receiptId: '' }).audit.releaseReason, 'marked_wont_pay');
    assert.equal(f.sandbox.planLocalOldLydEdit(pricedAd(), { ...pricedAd(), title: 'x' }), null);
    // The local save runs it before the history entry is built (the change rides in it) and logs after the write;
    // a server save leaves all of it to the server.
    const modals = fs.readFileSync(path.join(root, 'src', '15-modals.js'), 'utf8');
    const plan = modals.indexOf('const oldLydCleared = isServerModeEnabled() ? null : planLocalOldLydEdit(oldAd, { ...oldAd, ...adUpdates });');
    const history = modals.indexOf('Object.assign(adUpdates, buildAdEditHistoryUpdates(oldAd, changes));');
    const local = modals.indexOf('const adSaved = await updateRecord(state.ads, state.modalData.id, adUpdates);');
    assert.ok(plan > 0 && plan < history && history < local, 'the local edit path does not plan the old figure before its history entry');
    assert.ok(/if \(oldLydCleared\) addLog\('update', 'ad', submitData\.id, 'Old LYD debt released', oldLydCleared\.audit\);/.test(modals.slice(local, local + 300)),
      'the local edit path does not log the cleared figure after the write');
    assert.ok(!modals.includes('assertNoUnpricedLydDebtEdit'), 'the old guard is still there');
  });

  await check('r2 (C6): the local edit rule agrees with the server backstop on one table of edits (parity)', async () => {
    const f = fixture();
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);  // a release outcome is [reason, receiptId, targetReceiptId]
    const wrong = EDIT_TABLE.map(([label, existing, next, expected]) => [label, localEditOutcome(f, existing, next), expected])
      .filter(([, got, expected]) => !same(got, expected));
    assert.deepEqual(wrong, [], 'edits where the local rule disagrees with the expected server answer');
    const server = runServer({ predicate: [], rates: [], plans: [], r1: R1, edits: EDIT_TABLE.map(([, existing, saved]) => ({ existing, saved })) });
    if (!server) { console.log('        (skipped: no Python with the server packages; the table above still ran)'); return; }
    const diff = EDIT_TABLE.map(([label, existing, next], i) => [label, localEditOutcome(f, existing, next), server.edits[i]])
      .filter(([, client, srv]) => !same(client, srv));
    assert.deepEqual(diff, [], 'the local edit rule and the server backstop disagree');
  });

  await check("r2 (C6): a local Won't Pay or Paid round trip never prices the old LYD on the delivery receipt", async () => {
    for (const status of ['wont_pay', 'paid']) {
      // D is already held in full by another Driver ad's due row; the workspace rate is a trusted 5.2.
      const holder = unpricedDriverAd({ id: 'adH', dueAmountToUseLYD: 0, exchangeRate: 5, dueAllocations: [{ receiptId: 'D', amountUSD: 60 }], dueAmountToUseUSD: 60 });
      const f = fixture({ ads: [unpricedDriverAd(), holder], receipts: [deliveryReceipt(), paidReceipt('P')] });
      f.state.defaultExchangeRate = 5.2;
      if (status === 'paid') {
        await saveLocalAdForm(f, 'adB', { 'ad-payment-status': 'paid' }, [{ receiptId: 'P', amountUSD: 60 }]);
      } else {
        await saveLocalAdForm(f, 'adB', { 'ad-payment-status': 'wont_pay' });  // the form empties the collection method
      }
      const converted = f.ad('adB');
      assert.equal(f.sandbox.getAdPaymentState(converted), status, `${status}: ${JSON.stringify(f.notes)}`);
      const back = await saveLocalAdForm(f, 'adB', {
        'ad-collection-method': 'driver', 'ad-linked-receipt-id': 'D', 'ad-driver-budget-usd': '60'
      });
      assert.equal(back.linkedDeliveryReceiptId, 'D', `${status}: ${JSON.stringify(f.notes)}`);
      assert.equal(back.exchangeRate, 5);
      assert.equal(f.sandbox._localAdCommittedMinor(back, 'D'), 0, `${status}: the old LYD was priced on D`);  // before: 1000
      assert.equal(f.sandbox.getDeliveryReceiptDueUsage('D').usedDueUSD, 60, status);  // before: 70 of D's $60
      assert.equal(back.dueAmountToUseLYD, 0, status);
      const rows = back.editHistory.flatMap(entry => entry.changes || []).filter(change => change.field === 'Old LYD Debt');
      assert.deepEqual(plain(rows), [{ field: 'Old LYD Debt', from: '50.00 LYD', to: '0.00 LYD' }], status);
      const logs = f.state.logs.filter(row => row.description === 'Old LYD debt released');
      assert.equal(logs.length, 1, status);
      assert.equal(logs[0].metadata.releaseReason, status === 'paid' ? 'marked_paid' : 'marked_wont_pay');
    }
  });

  await check("r2 (C6): a figure an older local edit left on a Won't Pay ad is not carried back; an In-Shop round trip stays inert", async () => {
    const leftover = unpricedDriverAd({ paymentStatus: 'wont_pay', linkedDeliveryReceiptId: '', receiptId: '', exchangeRate: 5.2 });
    const holder = unpricedDriverAd({ id: 'adH', dueAmountToUseLYD: 0, exchangeRate: 5, dueAllocations: [{ receiptId: 'D', amountUSD: 60 }], dueAmountToUseUSD: 60 });
    const f = fixture({ ads: [leftover, holder], receipts: [deliveryReceipt()] });
    assert.equal(f.sandbox.getAdUnpricedLydDebtReceiptId(f.ad('adB')), '');
    const back = await saveLocalAdForm(f, 'adB', { 'ad-collection-method': 'driver', 'ad-linked-receipt-id': 'D', 'ad-driver-budget-usd': '60' });
    assert.equal(back.linkedDeliveryReceiptId, 'D', JSON.stringify(f.notes));
    assert.equal(f.sandbox._localAdCommittedMinor(back, 'D'), 0);  // before: 1000
    assert.equal(back.dueAmountToUseLYD, 0);
    const released = f.state.logs.filter(row => row.description === 'Old LYD debt released')[0]?.metadata;
    assert.equal(released?.releaseReason, 'not_carried_back');
    // r3 P1: the stored Won't Pay row named no receipt; D is only where the edit links the ad, recorded apart.
    assert.deepEqual([released.receiptId, released.targetReceiptId], ['', 'D'], JSON.stringify(released));

    const shop = fixture();
    await saveLocalAdForm(shop, 'adA', { 'ad-payment-status': 'wont_pay' });
    assert.equal(shop.ad('adA').dueAmountToUseLYD, 0, JSON.stringify(shop.notes));
    const typed = await saveLocalAdForm(shop, 'adA', { 'ad-collection-method': 'in_shop', 'ad-linked-receipt-id': 'R', 'ad-due-amount-to-use': '10' });
    assert.deepEqual(plain(typed.dueAllocations), [{ receiptId: 'R', amountUSD: 10 }], JSON.stringify(shop.notes));
    assert.equal(shop.sandbox._localAdCommittedMinor(typed, 'R'), 1000);
  });

  await check('C5/C6: a local unsettle names the blocking ad: "owes another receipt" while its receipt is open, the refusal otherwise', async () => {
    const make = (receiptExtra = {}, adExtra = {}) => fixture({
      ads: [unpricedShopAd({ metaAdName: 'Summer  sale', receiptAllocations: [{ receiptId: 'P', amountUSD: 5 }], amountUSD: 15, ...adExtra })],
      receipts: [shopReceipt(receiptExtra), paidReceipt('P')]
    });
    const open = make();
    assert.throws(() => open.sandbox.planLocalReceiptDebtAdUpdates('P'), error => error.message === `${OWES_ANOTHER}: Summer sale`);
    const canceled = make({ status: 'Canceled' });
    assert.throws(() => canceled.sandbox.planLocalReceiptDebtAdUpdates('P'), error => error.message === `${R1}: Summer sale`);
    const stamped = make({}, { receiptId: 'P' });
    assert.throws(() => stamped.sandbox.planLocalReceiptDebtAdUpdates('P'), error => error.message === `${R1}: Summer sale`);
    const noName = make({}, { metaAdName: '' });
    assert.throws(() => noName.sandbox.planLocalReceiptDebtAdUpdates('P'), error => error.message === `${OWES_ANOTHER}: adA`);
    // A modern ad on the same receipt is not blocked.
    const modern = fixture({
      ads: [unpricedShopAd({ id: 'adM', dueAmountToUseLYD: 0, receiptAllocations: [{ receiptId: 'P', amountUSD: 5 }], dueAllocations: [{ receiptId: 'R', amountUSD: 5 }], dueAmountToUseUSD: 5 })],
      receipts: [shopReceipt(), paidReceipt('P')]
    });
    assert.throws(() => modern.sandbox.planLocalReceiptDebtAdUpdates('P'), error => error.message === OWES_ANOTHER, 'the existing refusal for due rows on another receipt');
  });

  await check('C6/33: a new local refund of an unpriced ad refuses and runs the dialog (no guessed rate); an undo is untouched', async () => {
    const run = async (answers) => {
      const f = fixture();
      const nodes = { 'refund-type': { value: 'Full' }, 'refund-amount': { value: '10' }, 'refund-status': { value: 'Pending' } };
      f.sandbox.document.getElementById = id => nodes[id] || null;
      f.sandbox.document.querySelector = () => null;
      let closed = 0;
      f.sandbox.closeModal = () => { closed += 1; };
      f.state.defaultExchangeRate = 5;  // the rate the old local refund guessed with
      f.state.activeModal = 'refund';
      f.state.modalData = f.ad('adA');
      f.answers.prompt.push(...answers.prompt);
      f.answers.confirm.push(...answers.confirm);
      await f.sandbox.saveRefund();
      return { f, closed };
    };
    const canceled = await run({ prompt: [], confirm: [] });
    assert.equal(canceled.f.ad('adA').refundType, undefined, 'the refund was saved');
    assert.equal(canceled.f.ad('adA').dueAmountToUseLYD, 50, 'the refund priced the debt at the workspace rate');
    assert.equal(canceled.f.prompts.length, 1, 'the dialog did not run');
    assert.ok(canceled.f.notes.some(n => n.title === 'Refund Not Saved' && /old debt in dinars/.test(n.message)), JSON.stringify(canceled.f.notes));
    const priced = await run({ prompt: ['5'], confirm: [true] });
    assert.equal(priced.f.ad('adA').refundType, undefined, 'the refund went on without the person');
    assert.deepEqual(plain(priced.f.ad('adA').dueAllocations), [{ receiptId: 'R', amountUSD: 10 }]);
    assert.equal(priced.closed, 1, 'the stale Refund form stayed open');
    assert.ok(priced.f.notes.some(n => /Open Refund again/.test(n.message)), JSON.stringify(priced.f.notes));
  });

  await check('C6/33: a local delivery cancel clears an unpriced Driver figure with no workspace rate and keeps the link', async () => {
    const f = fixture({ ads: [unpricedDriverAd()], receipts: [deliveryReceipt()] });
    const touched = await f.sandbox.releaseCanceledDeliveryDueFunding('D');
    assert.equal(touched, 1, 'before: with no workspace rate the figure stayed on the canceled receipt');
    const ad = f.ad('adB');
    assert.equal(ad.dueAmountToUseLYD, 0);
    assert.equal(ad.linkedDeliveryReceiptId, 'D');
    // An unrelated priced ad is left alone.
    const g = fixture({ ads: [unpricedDriverAd({ linkedDeliveryReceiptId: 'D9', receiptId: 'D9' })], receipts: [deliveryReceipt()] });
    assert.equal(await g.sandbox.releaseCanceledDeliveryDueFunding('D'), 0);
  });

  await check("r3 P4: the causes a receipt cancel or a twin drop writes into the ad's history are the server's, and read in Arabic", async () => {
    const core = fs.readFileSync(path.join(root, 'server', 'financial_core.py'), 'utf8');
    const block = /\nLYD_FIGURE_CAUSES = \{([\s\S]*?)\n\}/.exec(core);
    assert.ok(block, 'server/financial_core.py names no cause for a figure a receipt cancel or a twin drop clears');
    const causes = [...block[1].matchAll(/"[a-z_]+": "([^"]+)"/g)].map(match => match[1]);
    assert.equal(causes.length, 3, block[1]);
    const ar = fixture({ language: 'ar' });
    assert.ok(!LATIN.test(ar.sandbox._editHistoryFieldLabel('Old LYD Debt Release Reason')));
    for (const cause of causes) {
      const shown = ar.sandbox._editHistoryValueText(cause, 'Old LYD Debt Release Reason');
      assert.ok(shown && !LATIN.test(shown), `${cause} -> ${shown}`);
    }
    // A reason a person typed (Release without recording) reads as typed, and English stays English.
    assert.equal(ar.sandbox._editHistoryValueText('Paper receipt lost', 'Old LYD Debt Release Reason'), 'Paper receipt lost');
    assert.equal(fixture().sandbox._editHistoryValueText(causes[0], 'Old LYD Debt Release Reason'), causes[0]);
  });

  // ======================================================== customer-level coverage (A11)

  await check('A11/C9: customer-level coverage leaves an unpriced debt out, as the server does; pricing makes the rest coverable', async () => {
    const completed = unpricedShopAd({ status: 'Completed', amountUSD: 60, spentUSD: 60 });
    const f = fixture({ ads: [completed] });
    assert.deepEqual(plain(f.sandbox.getCustomerCoverableAdDebt('c1')), { totalUSD: 0, ads: [] }, 'before: the company could pay $60 the customer may already owe through R');
    // The same ad priced at rate 5 (a $10 due row): the other $50 is receipt-less debt the company may cover.
    f.state.ads = [pricedAd({ status: 'Completed', amountUSD: 60, spentUSD: 60 })];
    assert.equal(f.sandbox.getCustomerCoverableAdDebt('c1').totalUSD, 50);
  });

  await check('critique 13: a no-array legacy ad is "rowless" before pricing and coverable (spend minus the record) after the server prices it', async () => {
    const stored = unpricedShopAd({ status: 'Completed', amountUSD: 60, spentUSD: 60 });
    delete stored.receiptAllocations;
    delete stored.dueAllocations;
    delete stored.mergedPaidAllocations;
    const f = fixture({ server: true, ads: [stored] });
    f.sandbox.migrateOldDataFormats({ records: f.state, collections: ['ads'], persist: false, numberRecords: false });
    assert.equal(f.ad('adA')._legacyRowless, true);
    assert.equal(f.sandbox.getCustomerCoverableAdDebt('c1').totalUSD, 0);
    stubLegacyRoute(f, priceReply({ ad: { status: 'Completed', amountUSD: 60, spentUSD: 60, receiptAllocations: [], mergedPaidAllocations: [] } }));
    f.answers.prompt.push('5');
    f.answers.confirm.push(true);
    assert.equal(await f.sandbox.resolveAdOldLydDebt('adA', { force: true }), 'price');
    assert.equal(f.ad('adA')._legacyRowless, undefined);
    assert.equal(f.sandbox.getCustomerCoverableAdDebt('c1').totalUSD, 50);
  });

  if (failures) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll unpriced LYD debt checks passed');
})();
