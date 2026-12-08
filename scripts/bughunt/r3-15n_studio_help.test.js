/**
 * Round-3 regression checks for src/systems/ads_studio/15n-studio-help.js.
 *
 * Drives the REAL src/ functions (the Help tickets' reply boxes).
 *
 *  #1 A reviewer who owns a ticket and left it expanded in the staff Tickets
 *     list, then replies to it in the Help tab as its owner: the typed words
 *     go to the customer draft (so Send posts them), never to the staff draft
 *     where they would sit as a ready "Albayan team" answer. Each form names
 *     its own draft; the staff form still fills the staff draft.
 *
 * Run: node scripts/bughunt/r3-15n_studio_help.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const { run, sandbox } = loadBrowserSource();
// The Ads Studio is a lazy bundle: load its src/ fragments on top of the core ones.
const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));

const ID = 'tkt_0123456789abcdef';
// escapeHtml (02-security.js) escapes through a <div>: give the bare test document one that does it.
sandbox.document.createElement = () => {
  let text = '';
  return { set textContent(value) { text = String(value); },
    get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); } };
};
// The viewer is a reviewer (staff) unless a check says otherwise; no redraw is needed here.
let reviewer = true;
sandbox.__r3Reviewer = () => reviewer;
run('adsStudioCanReview = function () { return __r3Reviewer(); }; studioHelpRedraw = function () {};');
const setReviewer = value => { reviewer = value; };

const reset = () => run(`studioHelpScope(); studioStaffScope(); _studioHelp.replies = new Map(); _studioStaff.replies = new Map(); _studioStaff.openId = ''; 1`);
const customerText = () => run('studioHelpReply')(ID).text;
const staffText = () => run('studioStaffReply')(ID).text;
// Type into the textarea a form drew: run its own oninput attribute against a fake box.
function typeInto(formHtml, value) {
  const match = /oninput="([^"]*)"/.exec(formHtml);
  assert.ok(match, 'the reply form has an oninput handler');
  const code = match[1].replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&quot;/g, '"');
  run(`(function () { ${code} }).call(${JSON.stringify({ value })})`);
}
const form = staff => run('renderStudioHelpReplyForm')(ID, { text: '', sending: false, error: '' },
  staff ? `studioStaffReplySend('${ID}');` : `studioHelpReplySend('${ID}');`, staff ? 'studio-staff-reply' : 'studio-ticket-reply', ...(staff ? [true] : []));

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

check('#1 the owner\'s reply stays in the customer draft while the ticket is expanded in the staff list', () => {
  setReviewer(true); reset();
  run(`_studioStaff.openId = ${JSON.stringify(ID)}; 1`);
  typeInto(form(false), 'my question as the owner');
  assert.equal(customerText(), 'my question as the owner', 'Send reads the customer draft');
  assert.equal(staffText(), '', 'nothing may be left as a ready team answer');
});

check('#1 the staff form still fills the staff draft, not the customer one', () => {
  setReviewer(true); reset();
  run(`_studioStaff.openId = ${JSON.stringify(ID)}; 1`);
  typeInto(form(true), 'the team answer');
  assert.equal(staffText(), 'the team answer');
  assert.equal(customerText(), '');
});

check('#1 the staff form fills the staff draft even when another ticket is the expanded one', () => {
  setReviewer(true); reset();
  run(`_studioStaff.openId = 'tkt_ffffffffffffffff'; 1`);
  typeInto(form(true), 'late keystroke');
  assert.equal(staffText(), 'late keystroke');
  assert.equal(customerText(), '');
});

check('#1 a customer (not staff) typing in the Help thread fills the customer draft', () => {
  setReviewer(false); reset();
  typeInto(form(false), 'hello');
  assert.equal(customerText(), 'hello');
});

check('#1 a staff box never writes a team draft for someone who is not staff', () => {
  setReviewer(false); reset();
  run('studioHelpReplyInput')(ID, { value: 'x' }, true);
  setReviewer(true);
  assert.equal(staffText(), '');
  assert.equal(customerText(), '');
});

if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
console.log('\nall checks passed');
