/**
 * Regression checks for five style.css defects (bughunt group f26a-style-css).
 *
 *  css-style#7  Single-receipt / order-slip print hid the rest of the page with
 *               visibility:hidden only, so the sheet kept the whole page's
 *               height: the card on page 1, then blank sheets.
 *  css-style#6  The print hide list named #sidebar, which no element has; the
 *               fixed app frame (#app-sidebar) and the sync pill printed.
 *  css-style#5  `table tbody tr:hover { transform: scale(1.01) }` made the
 *               hovered row a stacking context and trapped its open "More"
 *               menu under the next rows' "More" buttons.
 *  css-style#3  The every-viewport auto margins vertically centred the
 *               top-anchored command palette, so its search box jumped.
 *  css-style#4  The phone select chevron lost to `background` shorthands
 *               (glass-input, ops-select) while appearance:none removed the
 *               native arrow: no arrow at all.
 *
 * CSS can't be run in the node harness, so these are precise static checks on
 * the authoritative sources (style.css, the assets/*.css it competes with, and
 * the src/ markup), read through a small block parser that knows which
 * @media / @supports each rule sits in. Node built-ins only.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('  ok   ' + name);
  else { failures++; console.log('  FAIL ' + name + (detail ? '\n       ' + detail : '')); }
}

// Parse a stylesheet into flat rules: { selectors: [..], decls: [{prop, value, important}], at: ['@media print', ...], index }.
function parseCss(text) {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const rules = [];
  let i = 0;
  let index = 0;
  function parseBlock(at) {
    let buf = '';
    while (i < src.length) {
      const ch = src[i];
      if (ch === '"' || ch === "'") {
        const end = src.indexOf(ch, i + 1);
        buf += src.slice(i, end + 1);
        i = end + 1;
        continue;
      }
      if (ch === '{') {
        i++;
        const prelude = buf.trim().replace(/\s+/g, ' ');
        buf = '';
        if (prelude.startsWith('@')) {
          parseBlock(at.concat(prelude));
        } else {
          // Declaration block (no nesting in these sheets): read to the matching }.
          let body = '';
          let depth = 0;
          while (i < src.length) {
            const c = src[i];
            if (c === '"' || c === "'") { const e = src.indexOf(c, i + 1); body += src.slice(i, e + 1); i = e + 1; continue; }
            if (c === '(') depth++;
            if (c === ')') depth--;
            if (c === '}' && depth <= 0) { i++; break; }
            body += c; i++;
          }
          const decls = [];
          // Split on ; outside strings/parentheses.
          let cur = ''; let d = 0; let q = '';
          for (const c of body + ';') {
            if (q) { cur += c; if (c === q) q = ''; continue; }
            if (c === '"' || c === "'") { q = c; cur += c; continue; }
            if (c === '(') d++;
            if (c === ')') d--;
            if (c === ';' && d === 0) {
              const colon = cur.indexOf(':');
              if (colon > 0) {
                let value = cur.slice(colon + 1).trim();
                const important = /!\s*important\s*$/i.test(value);
                value = value.replace(/!\s*important\s*$/i, '').trim();
                decls.push({ prop: cur.slice(0, colon).trim().toLowerCase(), value, important });
              }
              cur = '';
              continue;
            }
            cur += c;
          }
          const selectors = [];
          let s = ''; let p = 0;
          for (const c of prelude) {
            if (c === '(') p++;
            if (c === ')') p--;
            if (c === ',' && p === 0) { selectors.push(s.trim()); s = ''; continue; }
            s += c;
          }
          if (s.trim()) selectors.push(s.trim());
          rules.push({ selectors, decls, at, index: index++ });
        }
        continue;
      }
      if (ch === '}') { i++; return; }
      if (ch === ';' && buf.trim().startsWith('@')) { buf = ''; i++; continue; } // @import / @charset
      buf += ch;
      i++;
    }
  }
  parseBlock([]);
  return rules;
}

const styleText = read('style.css');
const style = parseCss(styleText);
const inPrint = r => r.at.some(a => /^@media print\b/.test(a));
const decl = (r, prop) => r.decls.filter(x => x.prop === prop).pop();
const views = read('src/12-views.js');
const routing = read('src/11-routing-cloud.js');
const liveSync = read('src/10-live-sync.js');
const clothes = read('src/15b-clothes.js');
const actionsIo = read('src/16-actions-io.js');

console.log('css-style#7 single-receipt / order-slip print takes the rest of the page out of layout');
{
  // The marking contract the CSS relies on: the card / slip carries .print-target, <body> .print-single.
  check('printReceiptCard marks the card .print-target and <body> .print-single',
    /card\.classList\.add\('print-target'\)/.test(actionsIo) && /document\.body\.classList\.add\('print-single'\)/.test(actionsIo));
  check('printClothesOrderSlip appends a .print-target slip to <body>',
    /slip\.className = 'clothes-print-slip print-target'/.test(clothes) && /document\.body\.appendChild\(slip\)/.test(clothes));
  const printRules = style.filter(inPrint);
  // A display:none (not visibility) rule in print that removes, under body.print-single,
  // the children of <body> and of every ancestor of the target that neither are nor hold it.
  const collapse = printRules.filter(r => {
    const d = decl(r, 'display');
    return d && d.value === 'none' && d.important && r.selectors.some(s => /print-single/.test(s));
  });
  const sels = collapse.flatMap(r => r.selectors.map(s => s.replace(/\s+/g, ' ')));
  const bodyChildren = sels.some(s => /^body\.print-single > :not\(\.print-target\):not\(:has\(\.print-target\)\)$/.test(s));
  const ancestorChildren = sels.some(s => /^body\.print-single :has\(\.print-target\) > :not\(\.print-target\):not\(:has\(\.print-target\)\)$/.test(s));
  check('print-single removes <body>\'s other children from layout (display:none, not visibility)', bodyChildren,
    'display:none print-single selectors found: ' + JSON.stringify(sels));
  check('print-single removes every non-target branch along the path to the target', ancestorChildren);
  // The visibility rules stay: they are what re-shows the target subtree.
  const vis = printRules.some(r => r.selectors.includes('body.print-single *') && (decl(r, 'visibility') || {}).value === 'hidden');
  check('the visibility:hidden rule that the target re-shows itself through is kept', vis);
  // Nothing in the collapse rule may reach the target or its descendants.
  check('the collapse never matches the target or anything inside it',
    sels.length > 0 && sels.every(s => /:not\(\.print-target\):not\(:has\(\.print-target\)\)$/.test(s)));
}

console.log('css-style#6 the print hide list names the real sidebar and sync pill');
{
  const printHide = style.filter(r => inPrint(r) && (decl(r, 'display') || {}).value === 'none' && r.selectors.includes('header') && r.selectors.includes('nav'));
  check('the print chrome hide list exists', printHide.length === 1);
  const list = printHide.length ? printHide[0].selectors : [];
  check('the app frame <aside id="app-sidebar" class="app-sidebar"> is rendered by src/12-views.js',
    /<aside id="app-sidebar" class="app-sidebar/.test(views));
  check('print hides #app-sidebar / .app-sidebar', list.includes('#app-sidebar') && list.includes('.app-sidebar'), 'hide list: ' + JSON.stringify(list));
  check('the sync pill (#sync-status-indicator, appended to <body>) is hidden in print',
    /indicator\.id = 'sync-status-indicator'/.test(liveSync) && list.includes('#sync-status-indicator'));
  // Every #id in the hide list must be an id some source actually renders (catches the next #sidebar).
  const sources = views + read('index.html') + liveSync + read('src/17-init.js');
  const deadIds = list.filter(s => /^#[\w-]+$/.test(s)).filter(s => !new RegExp('id=["\']' + s.slice(1) + '["\']|\\.id = \'' + s.slice(1) + '\'').test(sources));
  check('every #id in the print hide list exists in the markup', deadIds.length === 0, 'ids that match nothing: ' + deadIds.join(', '));
  check('no style.css rule targets the non-existent #sidebar', !style.some(r => r.selectors.some(s => /#sidebar\b/.test(s))));
  const offset = style.filter(r => inPrint(r) && r.selectors.some(s => /\.app-sidebar ~ \.app-main/.test(s)));
  const zero = p => offset.some(r => { const d = decl(r, p); return d && /^0(px)?$/.test(d.value) && d.important; });
  check('print gives the frame\'s width back to .app-main (margin-inline-start / md:ml-72 / md:mr-72 reset)',
    zero('margin-inline-start') && zero('margin-left') && zero('margin-right'));
}

console.log('css-style#5 table row hover does not transform the row');
{
  const sheets = ['style.css', 'assets/workspace-layout.css', 'assets/ads-workspace.css', 'assets/operations-workspace.css', 'assets/management-workspace.css'];
  const offenders = [];
  for (const file of sheets) {
    for (const r of parseCss(read(file))) {
      if (!r.selectors.some(s => /\btr:hover\b/.test(s))) continue;
      const t = decl(r, 'transform');
      if (t && t.value !== 'none') offenders.push(file + ': ' + r.selectors.join(', ') + ' { transform: ' + t.value + ' }');
    }
  }
  check('the Ads table rows hold a details.frame-menu.row-menu dropdown on desktop',
    /'frame-menu row-menu'/.test(views));
  check('no tr:hover rule sets a transform (it traps the open row menu in the row\'s stacking context)',
    offenders.length === 0, offenders.join('\n       '));
  const hover = style.find(r => r.selectors.includes('table tbody tr:hover'));
  check('the row hover keeps its tint and shadow feedback', !!hover && !!decl(hover, 'background') && !!decl(hover, 'box-shadow'));
}

console.log('css-style#3 the command palette stays top-anchored on desktop');
{
  check('the palette overlay is a .mobile-dialog-overlay with items-start (top-anchored by design)',
    /modal\.id = 'command-palette-modal';\s*modal\.className = 'mobile-dialog-overlay [^']*\bitems-start\b/.test(routing));
  const top = r => r.at.length === 0;
  const generic = style.find(r => top(r) && r.selectors.includes('.mobile-dialog-overlay > :first-child') && (decl(r, 'margin-top') || {}).value === 'auto');
  check('the generic every-viewport auto-margin rule is still there for the other dialogs', !!generic);
  const palette = style.find(r => top(r) && r.selectors.includes('#command-palette-modal > :first-child'));
  check('an every-viewport rule pins the palette panel to the top (margin-top: 0)',
    !!palette && (decl(palette, 'margin-top') || {}).value === '0' && !(decl(palette, 'margin-top') || {}).important);
  check('the palette keeps a bottom auto margin, so a tall panel still scrolls from its top',
    !!palette && (decl(palette, 'margin-bottom') || {}).value === 'auto');
  // The phone / short-window margin:0 !important still wins there.
  const phone = style.find(r => r.at.some(a => /max-width: 900px/.test(a)) && r.selectors.includes('.mobile-dialog-overlay > :first-child') && (decl(r, 'margin') || {}).important);
  check('phones keep margin: 0 !important on the overlay\'s first child', !!phone && decl(phone, 'margin').value === '0');
}

console.log('css-style#4 phone selects keep a dropdown arrow');
{
  const phoneRules = style.filter(r => r.at.length === 1 && r.at[0] === '@media (max-width: 900px)');
  const appearanceRule = phoneRules.find(r => r.selectors.includes('select.glass-input') && (decl(r, 'appearance') || {}).value === 'none');
  check('the phone block still swaps the native select arrow out (appearance: none)', !!appearanceRule);
  const chevronFor = target => phoneRules.find(r => r.selectors.includes(target) && /^url\("data:image\/svg\+xml/.test((decl(r, 'background-image') || {}).value || ''));
  // These competitors reset background-image through the `background` shorthand at >= the chevron's specificity.
  const competitors = [
    ['style.css', '.ui-workspace :is(.glass-input, .smart-search-field)'],
    ['assets/operations-workspace.css', '.ops-workspace .ops-select'],
  ];
  for (const [file, sel] of competitors) {
    const r = parseCss(read(file)).find(x => x.selectors.includes(sel) && decl(x, 'background'));
    check(`${file} ${sel} still resets background-image via the background shorthand (why the chevron must be !important)`, !!r);
  }
  for (const target of ['select.glass-input:not(.appearance-none)', '.ops-workspace .ops-select:not(.appearance-none)', '.ui-workspace select:not(.appearance-none)']) {
    const r = chevronFor(target);
    const imp = p => !!r && !!decl(r, p) && decl(r, p).important;
    check(`${target}: the chevron image, repeat, position and size are !important`,
      imp('background-image') && imp('background-repeat') && imp('background-position') && imp('background-size'));
  }
  const ops = chevronFor('.ops-workspace .ops-select:not(.appearance-none)');
  check('.ops-select keeps the 2.25rem end padding the arrow sits in (its own `padding` won before)',
    !!ops && (decl(ops, 'padding-inline-end') || {}).value === '2.25rem' && decl(ops, 'padding-inline-end').important);
  const rtl = phoneRules.find(r => r.selectors.includes('[dir="rtl"] select.glass-input:not(.appearance-none)'));
  check('RTL puts the chevron on the left, !important as well',
    !!rtl && (decl(rtl, 'background-position') || {}).value === 'left 0.75rem center' && decl(rtl, 'background-position').important);
  // No chevron rule may reach a select that draws its own icon (customer sort / financial filter).
  check('the customer sort select draws its own icon (glass-input appearance-none)',
    /id="customer-sort"[^>]*class="[^"]*glass-input[^"]*appearance-none/.test(views));
  const leaky = phoneRules.filter(r => decl(r, 'background-image')).flatMap(r => r.selectors).filter(s => /select/.test(s) && !/:not\(\.appearance-none\)/.test(s));
  check('every phone chevron selector excludes .appearance-none selects (no double arrow)', leaky.length === 0, 'leaky selectors: ' + leaky.join(', '));
}

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall style.css checks passed');
