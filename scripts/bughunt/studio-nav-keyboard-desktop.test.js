#!/usr/bin/env node
/**
 * Bug hunt, November 2026 (group s01, css-assets#1): the Studio's section navigation vanished on a computer while a
 * field had focus, and the next click was lost.
 *
 * body.keyboard-open is put on <body> when any text field takes focus, on every device: src/17-init.js looks at no
 * width (scripts/test-modal-keyboard-stability.js asserts the class on desktop Chromium), and the packaged app's
 * keyboard events (src/01c-native-services.js) set it on a tablet held sideways too. Four rules in
 * assets/ads-workspace.css that put the phone's bottom bars away while the keyboard is up stood outside any @media:
 *   body.keyboard-open .studio-v2-nav    the new layout's sections (customer and Team desk)
 *   body.keyboard-open .sc-nav           the classic layout's sections
 *   body.keyboard-open .studio-b-save    the builder footer's save line ("Saving…", "Not saved")
 *   body.keyboard-open .studio-b-footer  the builder footer's one-line padding
 * From 901 px the two navs are not a bar: each is the first item of a two-track grid (.studio-v2-body and .sc-body,
 * 220 px; 64 px on the Team desk at 1000-1279 px with a request open). display: none took the nav out, so the page
 * moved into that narrow first track while the person typed. On blur the layout came back after a 0 ms timer, between
 * the press and the release of the mouse button, so the click on "Send back", "Request changes" or "Next" landed on
 * something else and was lost. The builder's Next/Send jumped to the other end of its row the same way, and its save
 * line was hidden exactly while a computer user typed.
 *
 * The check reads the stylesheet itself. A small parser keeps the @media blocks around each rule, and their width
 * conditions are worked out at phone and computer widths. A media feature other than the width counts as "may
 * match", so a rule only counts as phone-only when its width conditions say so.
 *
 * Run: node scripts/bughunt/studio-nav-keyboard-desktop.test.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const STYLESHEET = 'assets/ads-workspace.css';
const css = fs.readFileSync(path.join(ROOT, STYLESHEET), 'utf8');

let passed = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  PASS  ${name}`);
    return;
  }
  failures.push(`${name}${detail ? `: ${detail}` : ''}`);
  console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ''}`);
}

// Every style rule with the @media queries around it (outermost first) and its line in the file.
function parseRules(cssText) {
  // Comments become spaces; their line breaks stay, so the line numbers stay right.
  const text = cssText.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '));
  const rules = [];
  const open = [];
  let from = 0;
  let strayClose = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = text.indexOf(ch, i + 1);
      i = end < 0 ? text.length : end;
    } else if (ch === ';') {
      from = i + 1;
    } else if (ch === '{') {
      const raw = text.slice(from, i);
      const prelude = raw.trim();
      const line = text.slice(0, from + raw.length - raw.trimStart().length).split('\n').length;
      if (/^@media\b/i.test(prelude)) {
        open.push({ media: prelude.replace(/^@media\s*/i, '') });
        from = i + 1;
      } else if (prelude.startsWith('@')) {
        open.push({ at: prelude });
        from = i + 1;
      } else {
        const close = text.indexOf('}', i + 1);
        const end = close < 0 ? text.length : close;
        rules.push({
          selector: prelude.replace(/\s+/g, ' '),
          body: text.slice(i + 1, end).trim().replace(/\s+/g, ' '),
          media: open.filter(block => block.media !== undefined).map(block => block.media),
          inOtherAtRule: open.some(block => block.at !== undefined),
          line
        });
        i = end;
        from = end + 1;
      }
    } else if (ch === '}') {
      if (!open.length) strayClose = true;
      open.pop();
      from = i + 1;
    }
  }
  return { rules, unclosed: open.length, strayClose };
}

// One media query at a viewport width: true, false, or null when it depends on more than the width.
function splitTopLevel(query) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < query.length; i++) {
    if (query[i] === '(') depth++;
    else if (query[i] === ')') depth--;
    else if (query[i] === ',' && depth === 0) { parts.push(query.slice(start, i)); start = i + 1; }
  }
  parts.push(query.slice(start));
  return parts.map(part => part.trim()).filter(Boolean);
}
function featureAt(feature, width) {
  const plain = feature.trim().toLowerCase();
  let m = plain.match(/^(min|max)-width\s*:\s*([\d.]+)px$/);
  if (m) return m[1] === 'min' ? width >= Number(m[2]) : width <= Number(m[2]);
  m = plain.match(/^width\s*(<=|>=|<|>)\s*([\d.]+)px$/);
  if (m) {
    const px = Number(m[2]);
    return { '<=': width <= px, '>=': width >= px, '<': width < px, '>': width > px }[m[1]];
  }
  return null;
}
function singleQueryAt(query, width) {
  let rest = query.trim().toLowerCase();
  if (/\bor\b/.test(rest)) return null;
  let negate = false;
  if (rest.startsWith('not ')) { negate = true; rest = rest.slice(4).trim(); }
  if (rest.startsWith('only ')) rest = rest.slice(5).trim();
  let result = true;
  const type = rest.match(/^([a-z-]+)\b/);
  if (type && type[1] !== 'and') {
    if (type[1] === 'print' || type[1] === 'speech') result = false;
    else if (type[1] !== 'screen' && type[1] !== 'all') result = null;
  }
  for (const [, feature] of rest.matchAll(/\(([^()]*)\)/g)) {
    const value = featureAt(feature, width);
    if (value === false) result = false;
    else if (value === null && result !== false) result = null;
  }
  if (result === null) return null;
  return negate ? !result : result;
}
function mediaAt(query, width) {
  const results = splitTopLevel(query).map(part => singleQueryAt(part, width));
  if (results.includes(true)) return true;
  return results.includes(null) ? null : false;
}
// Whether a rule applies at a width: every @media around it must match.
function appliesAt(rule, width) {
  let result = true;
  for (const query of rule.media) {
    const value = mediaAt(query, width);
    if (value === false) return false;
    if (value === null) result = null;
  }
  return result;
}

// The selectors of a rule that hang on the keyboard class (a :not(.keyboard-open) is the keyboard being away).
const KEYBOARD = /\.(?:native-)?keyboard-open(?![\w-])/;
const keyboardSelectors = rule => splitTopLevel(rule.selector).filter(selector => KEYBOARD.test(selector.replace(/:not\((?:[^()]|\([^()]*\))*\)/g, '')));
// The element a selector styles: the class must be in its last compound selector (.studio-v2-nav, not -nav-item).
const styles = (selector, cls) => new RegExp(`\\.${cls}(?![\\w-])`).test(selector.trim().split(/\s*[\s>+~]\s*/).pop());
const where = rule => (rule.media.length ? `inside @media ${rule.media.join(' > @media ')}` : 'outside any @media');
const describe = rule => `line ${rule.line}: ${rule.selector} { ${rule.body} } (${where(rule)})`;

const PHONE_WIDTHS = [320, 360, 390, 600, 768, 900];
const COMPUTER_WIDTHS = [901, 950, 1000, 1100, 1280, 1440, 1920];
const TARGETS = [
  { cls: 'studio-v2-nav', declaration: /(?:^|;)\s*display:\s*none\s*!important\s*(?:;|$)/,
    phone: 'the new layout\'s section bar (customer and Team desk) is put away',
    computer: 'the new layout\'s section list stays in its column (the first track of .studio-v2-body: 220 px, 64 px on the open Team desk at 1000-1279 px; without the nav the page fell into that track)' },
  { cls: 'sc-nav', declaration: /(?:^|;)\s*display:\s*none\s*!important\s*(?:;|$)/,
    phone: 'the classic layout\'s section bar is put away',
    computer: 'the classic layout\'s section list stays in its column (the first track of .sc-body, 220 px; without the nav the page fell into that track)' },
  { cls: 'studio-b-save', declaration: /(?:^|;)\s*display:\s*none\s*(?:;|$)/,
    phone: 'the builder footer\'s save line is put away',
    computer: 'the builder footer\'s save line ("Saving…", "Not saved") stays in sight, so Next and Send do not move along the row' },
  { cls: 'studio-b-footer', declaration: /(?:^|;)\s*padding-top:\s*6px\s*;\s*padding-bottom:\s*6px\s*(?:;|$)/,
    phone: 'the builder footer shrinks to one line',
    computer: 'the builder footer keeps its padding' }
];

const { rules, unclosed, strayClose } = parseRules(css);
check(`${STYLESHEET} reads as whole rules: every block it opens is closed, and the Studio's own rules are found`,
  unclosed === 0 && !strayClose && rules.length > 500
    && rules.some(rule => rule.selector === '.studio-v2-body' && rule.media.includes('(min-width: 901px)') && /grid-template-columns: 220px minmax\(0, 1fr\)/.test(rule.body))
    && rules.some(rule => rule.selector === '.sc-body' && rule.media.includes('(min-width: 901px)') && /grid-template-columns: 220px minmax\(0, 1fr\)/.test(rule.body)),
  `rules ${rules.length}, unclosed ${unclosed}, stray close ${strayClose}`);

const keyboardRules = rules.filter(rule => keyboardSelectors(rule).length);
for (const target of TARGETS) {
  const own = keyboardRules.filter(rule => keyboardSelectors(rule).some(selector => styles(selector, target.cls)));

  // A phone or tablet keeps the behaviour: the bar is away (the footer is one line) while the keyboard is up.
  const phoneMissing = PHONE_WIDTHS.filter(width => !own.some(rule => appliesAt(rule, width) === true && target.declaration.test(rule.body)));
  check(`phone and tablet (${PHONE_WIDTHS.join(', ')} px), keyboard open: ${target.phone} (body.keyboard-open .${target.cls})`,
    own.length > 0 && phoneMissing.length === 0,
    own.length ? `no rule at ${phoneMissing.join(', ')} px; rules: ${own.map(describe).join(' | ')}` : `no body.keyboard-open rule for .${target.cls}`);

  // A computer (from 901 px) is left alone: no keyboard rule touches it at any width.
  const computerHits = own
    .map(rule => ({ rule, widths: COMPUTER_WIDTHS.filter(width => appliesAt(rule, width) !== false) }))
    .filter(hit => hit.widths.length);
  check(`computer (${COMPUTER_WIDTHS.join(', ')} px), a field focused: ${target.computer}`,
    computerHits.length === 0,
    computerHits.map(hit => `${describe(hit.rule)} applies at ${hit.widths.join(', ')} px`).join(' | '));
}

// Any later rule on the keyboard class in the Studio's stylesheet is for the phone layout too (<= 900 px).
const wideHits = keyboardRules
  .map(rule => ({ rule, widths: COMPUTER_WIDTHS.filter(width => appliesAt(rule, width) !== false) }))
  .filter(hit => hit.widths.length);
check(`every body.keyboard-open rule in ${STYLESHEET} is limited to phones and tablets (<= 900 px, the app shell's breakpoint)`,
  keyboardRules.length > 0 && wideHits.length === 0,
  keyboardRules.length ? wideHits.map(hit => `${describe(hit.rule)} applies at ${hit.widths.join(', ')} px`).join(' | ') : 'no body.keyboard-open rule found at all');

if (failures.length) {
  console.error(`\n${failures.length} of ${passed + failures.length} Studio keyboard-layout check(s) failed:`);
  failures.forEach(failure => console.error(`  - ${failure}`));
  process.exit(1);
}
console.log(`\n${passed} Studio keyboard-layout checks passed.`);
