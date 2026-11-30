/**
 * Regression checks for four workspace stylesheet defects (bughunt group w12-css-assets).
 *
 *  css-assets#2  Settings "Jump to" scrolled each card to 25px from the top, under the
 *                sticky top bar (69px from 901px) or the phone header (68px); the sticky
 *                nav stuck at 24px, under the same bar.
 *  css-assets#3  The Team desk decision box stuck at 16px, under the sticky Studio header.
 *  css-assets#4  From 600 to 900px style.css's phone rule (max-width:100% !important,
 *                margin:0 !important) stretched the Studio sheets edge to edge.
 *  css-assets#5  The keyword chip's remove button used a physical margin shorthand, so in
 *                Arabic its 44px target overlapped the word by 8px.
 *
 * CSS can't be laid out in node, so the stylesheets (in index.html order) are parsed and
 * cascaded for a small element model at a given viewport: media queries, !important,
 * specificity and source order, with margins resolved into physical sides per direction.
 * Node built-ins only.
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

// ---- Parser: flat rules { selectors, decls: [{prop, value, important}], at: [preludes] } ----
function splitTop(text, sep) {
  const out = []; let cur = ''; let d = 0; let q = '';
  for (const c of text) {
    if (q) { cur += c; if (c === q) q = ''; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '(' || c === '[') d++;
    if (c === ')' || c === ']') d--;
    if (c === sep && d === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map(s => s.trim()).filter(Boolean);
}
function parseCss(text) {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const rules = []; let i = 0;
  function block(at) {
    let buf = '';
    while (i < src.length) {
      const ch = src[i];
      if (ch === '"' || ch === "'") { const e = src.indexOf(ch, i + 1); buf += src.slice(i, e + 1); i = e + 1; continue; }
      if (ch === '{') {
        i++;
        const prelude = buf.trim().replace(/\s+/g, ' '); buf = '';
        if (prelude.startsWith('@')) { block(at.concat(prelude)); continue; }
        let body = ''; let depth = 0;
        while (i < src.length) {
          const c = src[i];
          if (c === '(') depth++;
          if (c === ')') depth--;
          if (c === '}' && depth <= 0) { i++; break; }
          body += c; i++;
        }
        const decls = splitTop(body, ';').map(part => {
          const colon = part.indexOf(':');
          if (colon <= 0) return null;
          let value = part.slice(colon + 1).trim();
          const important = /!\s*important\s*$/i.test(value);
          value = value.replace(/!\s*important\s*$/i, '').trim();
          return { prop: part.slice(0, colon).trim().toLowerCase(), value, important };
        }).filter(Boolean);
        rules.push({ selectors: splitTop(prelude, ','), decls, at });
        continue;
      }
      if (ch === '}') { i++; return; }
      if (ch === ';' && buf.trim().startsWith('@')) { buf = ''; i++; continue; }
      buf += ch; i++;
    }
  }
  block([]);
  return rules;
}

// ---- Media queries: width/height ranges only; print, hover, motion and the like are false. ----
function mediaMatches(prelude, vp) {
  if (!/^@media\b/.test(prelude)) return true; // @supports and @layer: assume supported
  return splitTop(prelude.replace(/^@media\s*/, ''), ',').some(q => {
    if (/^not\b|^print\b/.test(q)) return false;
    return q.split(/\s+and\s+/).every(part => {
      part = part.trim();
      if (part === 'screen' || part === 'all' || part === 'only screen') return true;
      const m = part.match(/^\((min|max)-(width|height):\s*([\d.]+)px\)$/);
      if (!m) return false;
      const v = vp[m[2]]; const n = Number(m[3]);
      return m[1] === 'min' ? v >= n : v <= n;
    });
  });
}

// ---- Selector matching on a small element model ----
// el: { tag, classes: [], attrs: {}, firstChild, parent }
function parseCompounds(sel) {
  const parts = []; let cur = ''; let d = 0; let comb = ' ';
  const push = () => { if (cur.trim()) { parts.push({ comb, compound: cur.trim() }); cur = ''; } };
  for (let k = 0; k < sel.length; k++) {
    const c = sel[k];
    if (c === '(' || c === '[') d++;
    if (c === ')' || c === ']') d--;
    if (d === 0 && (c === '>' || c === ' ' || c === '+' || c === '~')) {
      if (c === ' ') { if (cur.trim()) { push(); comb = ' '; } continue; }
      push(); comb = c; continue;
    }
    cur += c;
  }
  push();
  return parts;
}
function compoundTokens(compound) {
  const tokens = []; let k = 0;
  while (k < compound.length) {
    const rest = compound.slice(k);
    let m;
    if ((m = rest.match(/^[a-z][a-z0-9-]*|^\*/i)) && k === 0) { tokens.push({ t: 'tag', v: m[0] }); k += m[0].length; continue; }
    if ((m = rest.match(/^\.([\w-]+)/))) { tokens.push({ t: 'class', v: m[1] }); k += m[0].length; continue; }
    if ((m = rest.match(/^#([\w-]+)/))) { tokens.push({ t: 'id', v: m[1] }); k += m[0].length; continue; }
    if (rest[0] === '[') { const e = rest.indexOf(']'); tokens.push({ t: 'attr', v: rest.slice(1, e) }); k += e + 1; continue; }
    if ((m = rest.match(/^::?([\w-]+)/))) {
      const name = m[1]; k += m[0].length;
      if (compound[k] === '(') {
        let depth = 0; let e = k;
        for (; e < compound.length; e++) { if (compound[e] === '(') depth++; if (compound[e] === ')' && --depth === 0) break; }
        tokens.push({ t: 'fn', v: name, arg: compound.slice(k + 1, e) }); k = e + 1;
      } else tokens.push({ t: 'pseudo', v: name, element: m[0].startsWith('::') });
      continue;
    }
    return null; // unknown syntax: treat as not matching
  }
  return tokens;
}
function matchCompound(el, compound) {
  const tokens = compoundTokens(compound);
  if (!tokens || !el) return false;
  return tokens.every(tok => {
    if (tok.t === 'tag') return tok.v === '*' || tok.v === el.tag;
    if (tok.t === 'class') return el.classes.includes(tok.v);
    if (tok.t === 'id') return el.id === tok.v;
    if (tok.t === 'attr') {
      const m = tok.v.match(/^([\w-]+)(?:=["']?([^"']*)["']?)?$/);
      if (!m) return false;
      const has = Object.prototype.hasOwnProperty.call(el.attrs || {}, m[1]);
      return m[2] === undefined ? has : has && el.attrs[m[1]] === m[2];
    }
    if (tok.t === 'pseudo') return !tok.element && tok.v === 'first-child' && !!el.firstChild;
    if (tok.t === 'fn') {
      const list = splitTop(tok.arg, ',');
      if (tok.v === 'is' || tok.v === 'where') return list.some(s => matches(el, s));
      if (tok.v === 'not') return !list.some(s => matches(el, s));
      return false;
    }
    return false;
  });
}
function matches(el, selector) {
  const parts = parseCompounds(selector);
  function from(idx, node) {
    if (!matchCompound(node, parts[idx].compound)) return false;
    if (idx === 0) return true;
    const comb = parts[idx].comb;
    if (comb === '>') return from(idx - 1, node.parent);
    if (comb === ' ') { for (let a = node.parent; a; a = a.parent) if (from(idx - 1, a)) return true; return false; }
    return false;
  }
  return parts.length > 0 && from(parts.length - 1, el);
}
function specificity(selector) {
  const s = [0, 0, 0];
  for (const { compound } of parseCompounds(selector)) {
    for (const tok of compoundTokens(compound) || []) {
      if (tok.t === 'id') s[0]++;
      else if (tok.t === 'class' || tok.t === 'attr' || (tok.t === 'pseudo' && !tok.element)) s[1]++;
      else if (tok.t === 'tag' && tok.v !== '*') s[2]++;
      else if (tok.t === 'fn' && tok.v !== 'where') {
        const best = splitTop(tok.arg, ',').map(specificity).sort(cmpSpec).pop() || [0, 0, 0];
        s[0] += best[0]; s[1] += best[1]; s[2] += best[2];
      }
    }
  }
  return s;
}
function cmpSpec(a, b) { return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]; }

// ---- Cascade: physical slots per direction ----
const SHEETS = ['style.css', 'assets/workspace-layout.css', 'assets/ads-workspace.css', 'assets/management-workspace.css'];
const parsed = SHEETS.map(file => ({ file, rules: parseCss(read(file)) }));
function expand(prop, value, dir) {
  const v = splitTop(value, ' ');
  const [startSide, endSide] = dir === 'rtl' ? ['left', 'right'].reverse() : ['left', 'right'];
  if (prop === 'margin') {
    const [t, r = t, b = t, l = r] = v;
    return { 'margin-top': t, 'margin-right': r, 'margin-bottom': b, 'margin-left': l };
  }
  if (prop === 'margin-inline') { const [s, e = s] = v; return { ['margin-' + startSide]: s, ['margin-' + endSide]: e }; }
  if (prop === 'margin-inline-start') return { ['margin-' + startSide]: value };
  if (prop === 'margin-inline-end') return { ['margin-' + endSide]: value };
  if (prop === 'margin-block') { const [s, e = s] = v; return { 'margin-top': s, 'margin-bottom': e }; }
  if (prop === 'inset-block-start') return { top: value };
  return { [prop]: value };
}
function computed(el, vp, dir = 'ltr') {
  const win = {};
  let order = 0;
  for (const { file, rules } of parsed) {
    for (const rule of rules) {
      order++;
      if (!rule.at.every(a => mediaMatches(a, vp))) continue;
      const hit = rule.selectors.filter(s => matches(el, s));
      if (!hit.length) continue;
      const spec = hit.map(specificity).sort(cmpSpec).pop();
      for (const d of rule.decls) {
        for (const [prop, value] of Object.entries(expand(d.prop, d.value, dir))) {
          const cand = { value, important: d.important, spec, order, file, selector: hit[0] };
          const cur = win[prop];
          const beats = !cur || (cand.important !== cur.important ? cand.important
            : (cmpSpec(cand.spec, cur.spec) || cand.order - cur.order) >= 0);
          if (beats) win[prop] = cand;
        }
      }
    }
  }
  return win;
}
const val = (win, prop) => (win[prop] ? win[prop].value : undefined);
const where = (win, prop) => (win[prop] ? `${win[prop].value}${win[prop].important ? ' !important' : ''} from ${win[prop].file} "${win[prop].selector}"` : 'unset');
// The px a length clears: "85px" -> 85; "calc(84px + var(--app-safe-top, 0px))" -> 84.
const px = value => { if (String(value).trim() === '0') return 0; const m = String(value || '').match(/(-?[\d.]+)px/); return m ? Number(m[1]) : NaN; };
const rem = value => { const m = String(value || '').match(/^([\d.]+)rem$/); return m ? Number(m[1]) * 16 : NaN; };

function chain(...specs) {
  let parent = null;
  for (const spec of specs) parent = { attrs: {}, classes: [], ...spec, parent };
  return parent;
}

// ---- css-assets#2 Settings Jump-to ----
console.log('css-assets#2 Settings "Jump to" clears the sticky top bar / phone header');
{
  const base = [{ tag: 'html' }, { tag: 'body', classes: ['ui-workspace'] }, { tag: 'div', classes: ['app-main'] }, { tag: 'main', classes: ['app-content'] },
    { tag: 'div', classes: ['management-workspace'] }, { tag: 'div', classes: ['management-settings-layout'] }];
  const nav = chain(...base, { tag: 'nav', classes: ['management-settings-nav'], firstChild: true });
  const card = chain(...base, { tag: 'div', classes: ['management-settings-grid'] }, { tag: 'section', classes: ['management-card', 'management-settings-card'] });
  // Wide screens: .workspace-topbar is ~69.3px tall and shown from 901px.
  for (const width of [901, 1000, 1440]) {
    const vp = { width, height: 900 };
    const c = computed(card, vp); const n = computed(nav, vp);
    check(`${width}px: a jumped-to card stops below the 69px top bar`, px(val(c, 'scroll-margin-block-start')) >= 80,
      where(c, 'scroll-margin-block-start'));
    const sticky = val(n, 'position') === 'sticky';
    check(`${width}px: the sticky nav sticks below the top bar`, !sticky || px(val(n, 'top')) >= 80, where(n, 'top'));
  }
  // Phones and tablets: the sticky .mobile-app-header is 68px (52px short landscape) plus the safe area.
  for (const [width, height] of [[900, 900], [600, 900], [390, 844], [850, 390]]) {
    const vp = { width, height };
    const c = computed(card, vp); const n = computed(nav, vp);
    const sm = val(c, 'scroll-margin-block-start');
    check(`${width}x${height}: a jumped-to card stops below the phone header and the safe area`,
      px(sm) >= 68 && /var\(--app-safe-top/.test(sm), where(c, 'scroll-margin-block-start'));
    const sticky = val(n, 'position') === 'sticky';
    check(`${width}x${height}: the nav is not stuck under the phone header`,
      !sticky || (px(val(n, 'top')) >= 68 && /var\(--app-safe-top/.test(val(n, 'top'))), `${where(n, 'position')}; ${where(n, 'top')}`);
  }
}

// ---- css-assets#3 desk decision box ----
console.log('css-assets#3 the Team desk decision box sticks below the sticky Studio header');
{
  const header = chain({ tag: 'div', classes: ['studio-v2-frame'] }, { tag: 'header', classes: ['studio-v2-header'], firstChild: true });
  const headerWin = computed(header, { width: 1440, height: 900 });
  check('the Studio header is itself sticky at the top (the premise)', val(headerWin, 'position') === 'sticky' && px(val(headerWin, 'top')) === 0,
    where(headerWin, 'position'));
  for (const box of ['studio-desk-decision', 'studio-desk-outcome']) {
    const el = chain({ tag: 'div', classes: ['studio-v2-frame'] }, { tag: 'main', classes: ['studio-v2-main'] },
      { tag: 'div', classes: ['studio-desk-detail'], attrs: { 'data-status': 'pending' } },
      { tag: 'section', classes: ['studio-desk-box', box] });
    for (const width of [900, 1100, 1440]) {
      const w = computed(el, { width, height: 900 });
      if (val(w, 'position') !== 'sticky') { check(`${width}px .${box} is sticky (the premise)`, false, where(w, 'position')); continue; }
      const top = val(w, 'top');
      check(`${width}px: .${box} sticks below the ~73px header (rail uses 88px) and the packaged-app inset`,
        px(top) >= 80 && /var\(--app-safe-top/.test(top), where(w, 'top'));
    }
  }
}

// ---- css-assets#4 Studio sheets on tablets ----
console.log('css-assets#4 Studio sheets keep their 32rem centred window from 600 to 900px');
{
  const sheets = [
    ['stop / withdraw sheet', ['mobile-dialog-overlay', 'studio-ads-sheet', 'studio-stop-sheet'], ['studio-ads-sheet-panel']],
    ['desk sheet', ['mobile-dialog-overlay', 'studio-ads-sheet', 'studio-desk-sheet'], ['studio-ads-sheet-panel']],
    ['wallet sheet', ['mobile-dialog-overlay', 'studio-v2-wsheet-overlay'], ['studio-v2-wsheet']],
    ['pages sheet', ['mobile-dialog-overlay', 'studio-pg-overlay'], ['studio-pg-sheet']],
  ];
  for (const [name, overlayClasses, panelClasses] of sheets) {
    const panel = chain({ tag: 'html' }, { tag: 'body' }, { tag: 'div', classes: overlayClasses }, { tag: 'div', classes: panelClasses, firstChild: true });
    for (const [width, height] of [[600, 900], [768, 1024], [900, 800], [1100, 900]]) {
      for (const dir of ['ltr', 'rtl']) {
        const w = computed(panel, { width, height }, dir);
        const mw = val(w, 'max-width');
        const centred = val(w, 'margin-left') === 'auto' && val(w, 'margin-right') === 'auto';
        const selfCentred = val(w, 'align-self') === 'center';
        check(`${name} ${width}x${height} ${dir}: max-width 32rem, centred`, rem(mw) === 512 && (centred || selfCentred),
          `${where(w, 'max-width')}; margin-left ${where(w, 'margin-left')}; align-self ${where(w, 'align-self')}`);
      }
    }
    // Phones and short landscape windows keep the full-width phone sheet.
    for (const [width, height] of [[390, 844], [599, 900], [850, 400]]) {
      const w = computed(panel, { width, height });
      check(`${name} ${width}x${height}: still the full-width phone sheet`, val(w, 'max-width') === '100%', where(w, 'max-width'));
    }
  }
}

// ---- css-assets#5 keyword chip remove button ----
console.log('css-assets#5 the keyword chip remove button mirrors in Arabic');
{
  const btn = chain({ tag: 'div', classes: ['studio-pg'] }, { tag: 'span', classes: ['studio-pg-chips'] }, { tag: 'span', classes: ['studio-pg-chip'] },
    { tag: 'button', classes: ['studio-pg-chip-remove'] });
  const ltr = computed(btn, { width: 390, height: 844 }, 'ltr');
  const rtl = computed(btn, { width: 390, height: 844 }, 'rtl');
  check('LTR geometry unchanged: -2px before the button, -14px at the chip\'s outer end',
    px(val(ltr, 'margin-left')) === -2 && px(val(ltr, 'margin-right')) === -14 && px(val(ltr, 'margin-top')) === -12 && px(val(ltr, 'margin-bottom')) === -12,
    `left ${where(ltr, 'margin-left')}; right ${where(ltr, 'margin-right')}`);
  check('RTL mirrors it: -14px at the outer (left) end, -2px next to the word',
    px(val(rtl, 'margin-left')) === -14 && px(val(rtl, 'margin-right')) === -2,
    `left ${where(rtl, 'margin-left')}; right ${where(rtl, 'margin-right')}`);
}

if (failures) { console.log(`\n${failures} check(s) failed.`); process.exit(1); }
console.log('\nAll css-assets checks passed.');
