#!/usr/bin/env node
/**
 * Bug hunt w18 (src-main-65#6, src-main-65#9, src-main-67#4): form pickers.
 *
 *  - The generic capture-phase "click outside closes every *-dropdown" listener only spared a
 *    target whose id contains "-search". The page Category combobox (id="page-category") opens
 *    its list on focus, so the click that follows every tap hid the list at once while
 *    aria-expanded stayed "true".
 *  - renderPageCategoryOptions skipped the row equal to the typed text whenever ANY row was
 *    already listed, not only the "use the existing spelling" row it was meant for: typing an
 *    existing category exactly ("Shop") hid it when a more-used one ("Shopping") matched first.
 *  - selectNotPaidCollection / selectPaidCollection / selectLostOption / selectCancelOption
 *    painted the selected option's icon box, icon, title and subtitle white but never put them
 *    back on deselection, so the previously selected option was left white on a white button.
 *    Lucide swaps <i data-lucide> for <svg>, so the icon must be found as svg too.
 *
 * Loads the authoritative src/ files (the main manifest), never the generated bundles. Prints
 * each check; exits 1 when one fails.
 *
 * Run: node scripts/bughunt/form-pickers.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok - ${name}\n  ${String(error && error.message || error).split('\n').join('\n  ')}`);
  }
}

const plainEscape = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

// ---- A tiny element model: real class lists, attributes, parents and simple selectors. ----
function matchesSimple(el, selector) {
  // tag, .class (CSS-escaped), [attr] and [attr="value"], combined (e.g. "span.w-12", "i[data-lucide]").
  const re = /^([a-z0-9]+)?((?:\.(?:\\.|[^.[\]\\])+)*)((?:\[[^\]]+\])*)$/i;
  const m = selector.trim().match(re);
  if (!m) throw new Error(`unsupported selector ${selector}`);
  if (m[1] && el.tagName !== m[1].toLowerCase()) return false;
  const classes = (m[2].match(/\.(?:\\.|[^.\\])+/g) || []).map(c => c.slice(1).replace(/\\(.)/g, '$1'));
  if (!classes.every(c => el.classList.contains(c))) return false;
  const attrs = m[3].match(/\[[^\]]+\]/g) || [];
  return attrs.every(a => {
    const [, name, value] = a.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    const actual = el.getAttribute(name);
    return value === undefined ? actual !== null : actual === value;
  });
}
const matches = (el, selector) => selector.split(',').some(part => matchesSimple(el, part));

function makeEl(tagName, attrs = {}, children = []) {
  const attributes = new Map();
  const set = new Set();
  const el = {
    tagName, parentNode: null, children: [], dataset: {}, style: {}, value: '', innerHTML: '',
    classList: {
      add: (...names) => names.forEach(n => set.add(n)),
      remove: (...names) => names.forEach(n => set.delete(n)),
      contains: n => set.has(n),
      toggle: (n, force) => { const on = force === undefined ? !set.has(n) : !!force; if (on) set.add(n); else set.delete(n); return on; },
      [Symbol.iterator]: () => set.values()
    },
    get className() { return [...set].join(' '); },
    set className(text) {
      // An <svg> exposes className as a read-only SVGAnimatedString: a string assignment is ignored.
      if (tagName === 'svg') return;
      set.clear(); String(text).split(/\s+/).filter(Boolean).forEach(n => set.add(n));
    },
    get id() { return attributes.get('id') || ''; },
    setAttribute(name, value) {
      if (name === 'class') { set.clear(); String(value).split(/\s+/).filter(Boolean).forEach(n => set.add(n)); return; }
      attributes.set(name, String(value));
      if (name.startsWith('data-')) el.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
    },
    getAttribute(name) { return name === 'class' ? el.className : (attributes.has(name) ? attributes.get(name) : null); },
    contains(other) { for (let n = other; n; n = n.parentNode) if (n === el) return true; return false; },
    closest(selector) { for (let n = el; n; n = n.parentNode) if (n.tagName && matches(n, selector)) return n; return null; },
    querySelectorAll(selector) {
      const out = [];
      const walk = node => node.children.forEach(child => { if (matches(child, selector)) out.push(child); walk(child); });
      walk(el);
      return out;
    },
    querySelector(selector) { return el.querySelectorAll(selector)[0] || null; },
    focus() {}, addEventListener() {}, removeEventListener() {}
  };
  Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
  children.forEach(child => { child.parentNode = el; el.children.push(child); });
  return el;
}

// Record the document listeners the source registers (the shared loader's document drops them).
const listeners = [];
const realCreateContext = vm.createContext;
vm.createContext = function (sandbox, ...rest) {
  if (sandbox && sandbox.document) {
    sandbox.document.addEventListener = (type, fn, options) => listeners.push({ type, fn, capture: options === true || !!(options && options.capture) });
  }
  return realCreateContext.call(this, sandbox, ...rest);
};
const { sandbox, state, run } = loadBrowserSource();
vm.createContext = realCreateContext;
run('Security').escapeHtml = plainEscape;

// ---------------------------------------------------------------------------------------------
// 1. Tapping the Category field keeps its list open (src-main-65#6).
// ---------------------------------------------------------------------------------------------
check('a tap on the Category field (focus, then click) leaves its list open', () => {
  state.pages = [{ id: 'p1', category: 'Shopping' }, { id: 'p2', category: 'Shop' }];
  const input = makeEl('input', { id: 'page-category', role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'page-category-dropdown' });
  const dropdown = makeEl('div', { id: 'page-category-dropdown', role: 'listbox', class: 'absolute hidden' });
  const wrapper = makeEl('div', { class: 'relative' }, [input, dropdown]);
  const other = makeEl('div', { id: 'receipt-phone-dropdown', class: 'hidden' });
  const outside = makeEl('button', { id: 'save-page' });
  const body = makeEl('body', {}, [wrapper, other, outside]);
  const byId = { 'page-category': input, 'page-category-dropdown': dropdown, 'receipt-phone-dropdown': other, 'save-page': outside };
  sandbox.document.getElementById = id => byId[id] || null;
  sandbox.document.querySelectorAll = selector => body.querySelectorAll(selector === '[id$="-dropdown"]' ? '[id]' : selector)
    .filter(el => selector !== '[id$="-dropdown"]' || el.id.endsWith('-dropdown'));
  sandbox.document.querySelector = selector => sandbox.document.querySelectorAll(selector)[0] || null;
  sandbox.document.activeElement = null;

  const clickListeners = listeners.filter(l => l.type === 'click' && l.capture);
  assert.ok(clickListeners.length >= 2, 'capture-phase click listeners were registered');
  const click = target => {
    let stopped = false;
    const event = { target, preventDefault() {}, stopPropagation() { stopped = true; }, stopImmediatePropagation() { stopped = true; } };
    for (const l of clickListeners) { l.fn.call(sandbox.document, event); if (stopped) break; }
  };

  run('showPageCategoryDropdown()'); // the field's inline onfocus
  assert.equal(dropdown.classList.contains('hidden'), false, 'focus opens the list');
  click(input);
  assert.equal(dropdown.classList.contains('hidden'), false, 'the click of the same tap must not hide the list');
  assert.equal(input.getAttribute('aria-expanded'), 'true');

  // Outside clicks still close it, and still close the other pickers too.
  other.classList.remove('hidden');
  click(outside);
  assert.equal(dropdown.classList.contains('hidden'), true, 'an outside click closes the Category list');
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  assert.equal(other.classList.contains('hidden'), true, 'an outside click still closes other dropdowns');

  // A tap on the Category field does not keep a different picker open.
  other.classList.remove('hidden');
  run('showPageCategoryDropdown()');
  click(input);
  assert.equal(other.classList.contains('hidden'), true, 'other dropdowns still close on a Category tap');
  assert.equal(dropdown.classList.contains('hidden'), false);
});

// ---------------------------------------------------------------------------------------------
// 2. The exact existing category stays listed (src-main-65#9).
// ---------------------------------------------------------------------------------------------
const offered = query => [...run(`renderPageCategoryOptions(${JSON.stringify(query)})`)
  .matchAll(/data-category-value="([^"]*)"/g)].map(m => m[1]);
const titles = query => [...run(`renderPageCategoryOptions(${JSON.stringify(query)})`)
  .matchAll(/font-medium[^>]*>([^<]*)</g)].map(m => m[1]);

check('typing an existing category exactly lists it beside a more-used match', () => {
  state.language = 'en';
  state.pages = [
    ...Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, category: 'Shopping' })),
    ...Array.from({ length: 5 }, (_, i) => ({ id: `t${i}`, category: 'Shop' }))
  ];
  assert.deepEqual(offered('Shop'), ['Shopping', 'Shop']);
  assert.ok(run('renderPageCategoryOptions("Shop")').includes('Used on 5 pages'), 'its usage count is shown');
});

check('Arabic: the exact category is listed beside a more-used category containing it', () => {
  state.pages = [
    ...Array.from({ length: 8 }, (_, i) => ({ id: `w${i}`, category: 'ملابس نسائية' })),
    ...Array.from({ length: 3 }, (_, i) => ({ id: `m${i}`, category: 'ملابس' }))
  ];
  assert.deepEqual(offered('ملابس'), ['ملابس نسائية', 'ملابس']);
});

check('the existing spelling is still offered once (no duplicate) and new text still offered', () => {
  state.pages = [
    ...Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, category: 'Shopping' })),
    ...Array.from({ length: 5 }, (_, i) => ({ id: `t${i}`, category: 'Shop' }))
  ];
  assert.deepEqual(offered('shop'), ['Shop', 'Shopping']);
  assert.ok(titles('shop')[0].startsWith('Use the existing spelling'), 'the amber existing-spelling row comes first');
  assert.deepEqual(offered('Shopp'), ['Shopp', 'Shopping']);
  assert.ok(titles('Shopp')[0].startsWith('Use'), 'new text is offered as a new category');
  assert.deepEqual(offered(''), ['Shopping', 'Shop'], 'an empty field lists every category, most-used first');
});

// ---------------------------------------------------------------------------------------------
// 3. Receipt option buttons restore the unselected look (src-main-67#4).
// ---------------------------------------------------------------------------------------------
// Inner markup as 15-modals.js renders an UNSELECTED option, with the icon already swapped to
// <svg> by lucide (it keeps the <i>'s classes).
function optionButton(btnClass, value, box, icon, sub, boxBase = 'w-12 h-12 rounded-2xl', boxTail = 'flex items-center justify-center shadow-inner') {
  return makeEl('button', { class: `${btnClass} bg-white/80 dark:bg-slate-800/60`, 'data-value': value }, [
    makeEl('div', { class: 'flex flex-col items-center space-y-2' }, [
      makeEl('span', { class: `${boxBase} ${box} ${boxTail}` }, [
        makeEl('svg', { class: `lucide lucide-x w-6 h-6 ${icon}` })
      ]),
      makeEl('div', {}, [
        makeEl('div', { class: 'font-bold text-sm text-slate-800 dark:text-slate-200' }),
        makeEl('div', { class: `text-[10px] ${sub}` })
      ])
    ])
  ]);
}
const parts = btn => ({
  box: btn.children[0].children[0],
  icon: btn.children[0].children[0].children[0],
  title: btn.children[0].children[1].children[0],
  sub: btn.children[0].children[1].children[1]
});
const has = (el, cls) => cls.split(' ').every(c => el.classList.contains(c));
const lacksWhite = el => [...el.classList].every(c => !/^(dark:)?(text-white|bg-white\/20)/.test(c));

const BLUE_BOX = 'bg-gradient-to-br from-blue-100 to-indigo-200 dark:from-blue-900/50 dark:to-indigo-900/50';
const BLUE_ICON = 'text-blue-600 dark:text-blue-400';
const GREEN_BOX = 'bg-gradient-to-br from-emerald-100 to-teal-200 dark:from-emerald-900/50 dark:to-teal-900/50';
const GREEN_ICON = 'text-emerald-600 dark:text-emerald-400';
const SLATE_BOX = 'bg-gradient-to-br from-slate-100 to-slate-200 dark:from-slate-700 dark:to-slate-800';
const SLATE_ICON = 'text-slate-500 dark:text-slate-400';
const SUB = 'text-slate-500 dark:text-slate-400';

function assertUnselected(btn, box, icon, sub, label) {
  const p = parts(btn);
  assert.ok(has(btn, 'bg-white/80'), `${label}: button is light`);
  assert.ok(has(p.box, box) && lacksWhite(p.box), `${label}: icon box restored (got "${p.box.className}")`);
  assert.ok(has(p.icon, icon) && lacksWhite(p.icon), `${label}: icon colour restored (got "${p.icon.className}")`);
  assert.ok(has(p.title, 'text-slate-800 dark:text-slate-200') && lacksWhite(p.title), `${label}: title readable (got "${p.title.className}")`);
  assert.ok(has(p.sub, sub) && lacksWhite(p.sub), `${label}: subtitle readable (got "${p.sub.className}")`);
  assert.ok(has(p.sub, 'text-[10px]') && has(p.title, 'font-bold text-sm'), `${label}: size classes kept`);
}
function assertSelected(btn, label, subWhite = 'text-white/70') {
  const p = parts(btn);
  assert.ok(has(p.box, 'bg-white/20'), `${label}: icon box white (got "${p.box.className}")`);
  assert.ok(has(p.icon, 'text-white') && !/text-(blue|emerald|slate|amber|violet)-\d/.test(p.icon.className), `${label}: icon white (got "${p.icon.className}")`);
  assert.ok(has(p.title, 'text-white') && !/text-slate/.test(p.title.className), `${label}: title white (got "${p.title.className}")`);
  assert.ok(has(p.sub, subWhite) && !/text-slate/.test(p.sub.className), `${label}: subtitle white (got "${p.sub.className}")`);
}

function useButtons(selectorClass, buttons) {
  const inputs = {};
  sandbox.document.getElementById = id => inputs[id] || (inputs[id] = makeEl('input', { id }));
  sandbox.document.querySelectorAll = selector => (selector === `.${selectorClass}` ? buttons : []);
  sandbox.document.querySelector = () => null;
  return inputs;
}

for (const [fn, cls] of [['selectNotPaidCollection', 'notpaid-collection-btn'], ['selectPaidCollection', 'paid-collection-btn']]) {
  check(`${fn}: the option left behind is readable again, both ways`, () => {
    const office = optionButton(cls, 'office', 'bg-white/20', 'text-white', 'text-white/70');
    // Rendered with office selected, as the modal does by default.
    parts(office).title.setAttribute('class', 'font-bold text-sm text-white');
    const delivery = optionButton(cls, 'delivery', GREEN_BOX, GREEN_ICON, SUB);
    const inputs = useButtons(cls, [office, delivery]);
    run(`${fn}('delivery')`);
    assertSelected(delivery, 'Delivery');
    assertUnselected(office, BLUE_BOX, BLUE_ICON, SUB, 'Office after Delivery');
    run(`${fn}('office')`);
    assertSelected(office, 'Office');
    assertUnselected(delivery, GREEN_BOX, GREEN_ICON, SUB, 'Delivery after Office');
    const hidden = fn === 'selectPaidCollection' ? 'paid-collection-value' : 'notpaid-collection-value';
    assert.equal(inputs[hidden].value, 'office', 'the hidden value still follows the choice');
  });
}

check('selectLostOption: the option left behind is readable again, both ways', () => {
  const empty = optionButton('lost-option-btn', 'empty', SLATE_BOX, SLATE_ICON, SUB);
  const paid = optionButton('lost-option-btn', 'paid', GREEN_BOX, GREEN_ICON, SUB);
  const inputs = useButtons('lost-option-btn', [empty, paid]);
  run("selectLostOption('empty')");
  assertSelected(empty, 'Empty');
  run("selectLostOption('paid')");
  assertSelected(paid, 'Paid');
  assertUnselected(empty, SLATE_BOX, SLATE_ICON, SUB, 'Empty after Paid');
  run("selectLostOption('empty')");
  assertUnselected(paid, GREEN_BOX, GREEN_ICON, SUB, 'Paid after Empty');
  assert.equal(inputs['status-lost-resolution'].value, 'empty');
});

check('selectCancelOption: the option left behind is readable again', () => {
  const box = 'flex-shrink-0 w-8 h-8 rounded-lg';
  const tail = 'flex items-center justify-center';
  const looks = {
    full: ['bg-emerald-100 dark:bg-emerald-900/40', GREEN_ICON],
    partial: ['bg-amber-100 dark:bg-amber-900/40', 'text-amber-600 dark:text-amber-400'],
    forgiven: ['bg-violet-100 dark:bg-violet-900/40', 'text-violet-600 dark:text-violet-400'],
    undecided: ['bg-slate-100 dark:bg-slate-700', 'text-slate-600 dark:text-slate-400']
  };
  const buttons = Object.entries(looks).map(([value, [b, i]]) => optionButton('cancel-option-btn', value, b, i, 'text-slate-500', box, tail));
  useButtons('cancel-option-btn', buttons);
  sandbox.selectRefundStatus = () => {};
  run("selectCancelOption('full')");
  assertSelected(buttons[0], 'Full', 'text-white/80');
  run("selectCancelOption('forgiven')");
  assertSelected(buttons[2], 'Forgiven', 'text-white/80');
  assertUnselected(buttons[0], looks.full[0], looks.full[1], 'text-slate-500', 'Full after Forgiven');
  assertUnselected(buttons[1], looks.partial[0], looks.partial[1], 'text-slate-500', 'Partial (never selected)');
});

if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nall form picker checks passed');
