#!/usr/bin/env node
/**
 * Bug hunt round 3, src/07-i18n-render-core.js #1: the same message shown again while the earlier copy was
 * leaving the screen was removed almost at once.
 *
 * A message hides after 5 s: it gets the "notification-exit" class and is removed 300 ms later. That
 * 300 ms removal timer was not kept anywhere. When the identical message was shown again inside those
 * 300 ms (a blocked Save pressed again), showNotification reused the element still on the page, but the
 * pending removal deleted it, so the second message was visible for under 300 ms.
 *
 * Now the removal timer is kept on the element (_removeTimer) and the reuse branch cancels it.
 *
 * Reads showNotification straight from the authoritative src/ file (never a generated bundle) and runs it
 * against a tiny page with a hand-driven clock. Prints each check; exits 1 when one fails.
 *
 * Run: node scripts/bughunt/r3-07_i18n_render_core.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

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

const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', '07-i18n-render-core.js'), 'utf8');
const start = source.indexOf('function showNotification(');
assert.ok(start >= 0, 'showNotification is in src/07-i18n-render-core.js');
const end = source.indexOf('\n}\n', start);
const fnSource = source.slice(start, end + 3);

function makeWorld() {
  // A hand-driven clock.
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const setTimeoutFake = (fn, ms) => { const id = nextId++; timers.set(id, { at: now + (ms || 0), fn }); return id; };
  const clearTimeoutFake = id => { timers.delete(id); };
  const advance = ms => {
    const target = now + ms;
    for (;;) {
      let pick = null;
      for (const [id, t] of timers) if (t.at <= target && (!pick || t.at < pick.t.at)) pick = { id, t };
      if (!pick) break;
      timers.delete(pick.id);
      now = pick.t.at;
      pick.t.fn();
    }
    now = target;
  };

  // A tiny page.
  const container = { children: [], appendChild(el) { this.children.push(el); el.parent = this; } };
  const makeEl = () => {
    const classes = new Set();
    return {
      dataset: {}, attrs: {}, parent: null, offsetWidth: 0, innerHTML: '',
      set className(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); },
      get className() { return [...classes].join(' '); },
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        contains: c => classes.has(c)
      },
      setAttribute(n, v) { this.attrs[n] = String(v); },
      querySelector() { return null; },
      remove() {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter(x => x !== this);
        this.parent = null;
      }
    };
  };
  const sandbox = {
    window: {},
    document: { getElementById: id => (id === 'notification-container' ? container : null), createElement: makeEl },
    Security: { escapeHtml: s => String(s) },
    IconQueue: { schedule() {} },
    state: { language: 'en' },
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSource, sandbox);
  return { show: sandbox.showNotification, container, advance };
}

check('the same message shown again during the 300 ms exit stays for its full 5 s', () => {
  const w = makeWorld();
  w.show('Error', 'Enter the amount', 'error');
  w.advance(5100); // hidden timer fired, the element is leaving
  assert.equal(w.container.children.length, 1);
  assert.ok(w.container.children[0].classList.contains('notification-exit'));
  w.show('Error', 'Enter the amount', 'error');
  assert.equal(w.container.children.length, 1, 'no second copy is stacked');
  assert.ok(!w.container.children[0].classList.contains('notification-exit'), 'the message is no longer leaving');
  w.advance(1000); // well past the old 300 ms removal
  assert.equal(w.container.children.length, 1, 'the message shown again is still on screen');
  w.advance(3900); // 4.9 s after it was shown again
  assert.equal(w.container.children.length, 1);
  w.advance(500); // 5 s passed + exit
  assert.equal(w.container.children.length, 0, 'it leaves after its own 5 s');
});

check('shown again twice in a row during exits: each time it stays', () => {
  const w = makeWorld();
  w.show('Error', 'Same', 'error');
  w.advance(5100);
  w.show('Error', 'Same', 'error');
  w.advance(5100); // the reused element is leaving again
  w.show('Error', 'Same', 'error');
  w.advance(1000);
  assert.equal(w.container.children.length, 1);
  w.advance(4400);
  assert.equal(w.container.children.length, 0);
});

check('a message left alone still leaves after 5 s, and a repeat while visible resets the 5 s', () => {
  const w = makeWorld();
  w.show('Saved', 'Done', 'success');
  w.advance(3000);
  w.show('Saved', 'Done', 'success');
  assert.equal(w.container.children.length, 1);
  w.advance(4900);
  assert.equal(w.container.children.length, 1);
  w.advance(500);
  assert.equal(w.container.children.length, 0);
});

check('a message with an action replaces an identical one that is leaving, and stays 8 s', () => {
  const w = makeWorld();
  w.show('Saved', 'Collected', 'success');
  w.advance(5100);
  w.show('Saved', 'Collected', 'success', { label: 'Undo', run() {} });
  assert.equal(w.container.children.length, 1);
  w.advance(7900);
  assert.equal(w.container.children.length, 1);
  w.advance(500);
  assert.equal(w.container.children.length, 0);
});

if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
