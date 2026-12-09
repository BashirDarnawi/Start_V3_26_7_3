/**
 * Round-4 regression checks for src/systems/ads_studio/15g-studio-core.js.
 *
 * Drives the REAL src/ function (studioParseAmount): the base files from
 * scripts/helpers/load-browser-source.js, then the lazy studio.js files in manifest order.
 *
 *  #1 A comma decimal with a leading zero and three digits ("0,500", "0,125")
 *     is refused like "0.500" is, instead of being read as thousands grouping
 *     ($500.00, $125.00). Real thousands ("1,250", "1,250.50") and two-place
 *     comma decimals ("0,50", "12,5") still read as before.
 *
 * Run: node scripts/bughunt/r4-15g_studio_core.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadBase = require('../helpers/load-browser-source.js');

// The base files, then the lazy studio.js files in manifest order (15g is one of them).
const ROOT = path.join(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/manifest.json'), 'utf8'));
function loadBrowserSource() {
  const loaded = loadBase();
  for (const file of manifest.lazy['studio.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), loaded.sandbox, { filename: `src/${file}` });
  }
  return loaded;
}

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

const { run } = loadBrowserSource();
const parse = run('studioParseAmount');

check('#1 a zero-led comma value with three digits is refused, never read as hundreds of dollars', () => {
  for (const typed of ['0,500', '0,125', '0,005', '00,500', '000,125', '٠,٥٠٠', '٠٫٥٠٠', '0،500', '0٬500', '$0,500',
    '0,500.50', '0,500.', '0,500,000', '0,000']) {
    assert.ok(Number.isNaN(parse(typed)), `"${typed}" must be refused, got ${parse(typed)}`);
  }
  assert.ok(Number.isNaN(parse('0.500')), '"0.500" stays refused');
});

check('#1 real thousands and short comma decimals still read as before', () => {
  const same = {
    '1,250': 125000, '12,345': 1234500, '100,000': 10000000, '1,250.50': 125050, '1,250,000': 125000000,
    '١٬٢٥٠': 125000, '0,50': 50, '0,5': 50, '0,05': 5, '12,5': 1250, ',5': 50, '0.50': 50, '500': 50000, '0': 0
  };
  for (const [typed, minor] of Object.entries(same)) assert.equal(parse(typed), minor, `"${typed}"`);
  for (const typed of ['1.234', '1,2345', '1.250,00', '12,5.5', '-5', 'abc', '']) {
    assert.ok(Number.isNaN(parse(typed)), `"${typed}" stays refused`);
  }
});

if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
console.log('\nall checks passed');
