#!/usr/bin/env node
/**
 * Bug hunt u11-question-box-focus#1: a redraw loses the keyboard focus of a button.
 *
 * A live-sync poll redraws the current view whenever its HTML changed (on the Audit screen, every new
 * activity anywhere changes it). render() kept the focus only for a text field with an id, so a focused
 * button without one (the Audit "Cleanup" button) was replaced and the focus fell to the page: Enter then
 * reached nothing. The question box (appConfirm / appPrompt) also gave the focus back to the element it was
 * opened from even when a redraw behind it had replaced that element, so after Escape the focus was lost.
 *
 * Now a same-view redraw gives the focus to the new copy of the button (found by id, or by an onclick no
 * other element of its tag shares; twins are left alone), and the question box returns the focus to that
 * new copy. A redraw for a different view never moves the focus to a button.
 *
 * Loads the authoritative src/ files (the main manifest), never the generated bundles. Prints each check;
 * exits 1 when one fails.
 *
 * Run: node scripts/bughunt/question-box-focus.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok - ${name}\n  ${String(error && error.message || error).split('\n').join('\n  ')}`);
  }
}

const { sandbox, run, questionBox } = loadBrowserSource();
Object.assign(sandbox, questionBox);
const doc = sandbox.document;

// ---- A tiny page: connected elements, document.activeElement, focus(), and "TAG[onclick]" lookups. ----
let page = [];
doc.activeElement = doc.body;
function makeEl(tagName, attrs = {}) {
  const el = {
    tagName, isConnected: false, attrs: { ...attrs }, style: {}, dataset: {},
    get id() { return this.attrs.id || ''; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    focus() { if (this.isConnected) doc.activeElement = this; },
    remove() {
      page = page.filter(item => item !== this);
      this.isConnected = false;
      if (doc.activeElement === this) doc.activeElement = doc.body;
    },
    querySelector() { return null; }, querySelectorAll() { return []; }, select() {}
  };
  return el;
}
function show(...els) { els.forEach(el => doc.body.appendChild(el)); return els; }
// The redraw: every element of the view is replaced by a new copy of itself.
function redraw() {
  const copies = page.map(el => makeEl(el.tagName, el.attrs));
  page.slice().forEach(el => el.remove());
  show(...copies);
  return copies;
}
doc.getElementById = id => page.find(el => el.id === id) || null;
doc.querySelectorAll = selector => {
  const m = String(selector).match(/^([A-Za-z]+)\[onclick\]$/);
  if (!m) return [];
  return page.filter(el => el.tagName.toUpperCase() === m[1].toUpperCase() && el.getAttribute('onclick') !== null);
};
// The question box: the overlay host with its Cancel and Confirm buttons (escapeHtml makes a div too).
const plainEscape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
doc.createElement = () => {
  const host = makeEl('DIV');
  const buttons = [makeEl('BUTTON'), makeEl('BUTTON')];
  Object.defineProperty(host, 'textContent', { set(value) { this.innerHTML = plainEscape(value); } });
  host.querySelectorAll = () => buttons;
  host.buttons = buttons;
  const removeHost = host.remove;
  host.remove = function () { buttons.forEach(b => b.remove()); removeHost.call(this); };
  return host;
};
doc.body.appendChild = el => { page.push(el); el.isConnected = true; (el.buttons || []).forEach(b => doc.body.appendChild(b)); };
function reset() { page = []; doc.activeElement = doc.body; }

(async () => {
  await check('a live-sync redraw gives a focused button without an id (Audit Cleanup) to its new copy', () => {
    reset();
    const [, cleanup] = show(makeEl('BUTTON', { onclick: "exportAuditLogs('csv')" }), makeEl('BUTTON', { onclick: 'cleanupAuditLogs()' }));
    cleanup.focus();
    const saved = run('_captureFocusState')();
    const copies = redraw();
    assert.ok(doc.activeElement === doc.body, 'the redraw dropped the focus');
    run('_restoreFocusState')(saved, true);
    assert.ok(doc.activeElement === copies[1], 'the new Cleanup button has the focus (it fell to the page)');
  });

  await check('a redraw never moves the focus to one of two buttons with the same onclick', () => {
    reset();
    const [, second] = show(makeEl('BUTTON', { onclick: 'toggleRow(this)' }), makeEl('BUTTON', { onclick: 'toggleRow(this)' }));
    second.focus();
    const saved = run('_captureFocusState')();
    redraw();
    run('_restoreFocusState')(saved, true);
    assert.ok(doc.activeElement === doc.body, 'the focus stays on the page');
  });

  await check('a redraw for another view does not move the focus to a button', () => {
    reset();
    const [nav] = show(makeEl('BUTTON', { onclick: "navigateTo('audit')" }));
    nav.focus();
    const saved = run('_captureFocusState')();
    redraw();
    run('_restoreFocusState')(saved, false);
    assert.ok(doc.activeElement === doc.body, 'the focus stays on the page');
  });

  await check('render() keeps a focused button only on a same-view redraw', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/12-views.js'), 'utf8');
    assert.ok(source.includes('_restoreFocusState(_focusBefore, canPartialUpdate);'), 'render passes canPartialUpdate to _restoreFocusState');
  });

  await check('Escape in the question box gives the focus back to the new Cleanup button when a redraw replaced it', async () => {
    reset();
    const [cleanup] = show(makeEl('BUTTON', { onclick: 'cleanupAuditLogs()' }));
    cleanup.focus();
    const answer = run('appConfirm')('Delete all audit logs older than 365 days?', 'delete');
    assert.ok(doc.activeElement !== cleanup, 'the box took the focus');
    // The view redraws behind the box (the box is mounted on the body and is not part of the view).
    const host = page.find(el => el.tagName === 'DIV');
    const viewCopy = makeEl('BUTTON', { onclick: 'cleanupAuditLogs()' });
    cleanup.remove();
    show(viewCopy);
    run('closeAppAsk')();
    assert.equal(host.isConnected, false, 'the box is closed');
    assert.equal(await answer, false, 'Escape answers no');
    assert.ok(doc.activeElement === viewCopy, 'the focus is on the Cleanup button again (it went to the removed one)');
  });

  await check('the question box still returns the focus to its opener when no redraw happened', async () => {
    reset();
    const [opener] = show(makeEl('BUTTON', { onclick: 'cleanupAuditLogs()' }));
    opener.focus();
    const answer = run('appConfirm')('Delete?', 'delete');
    run('closeAppAsk')(true);
    assert.equal(await answer, true);
    assert.ok(doc.activeElement === opener, 'the focus is on the opener again');
  });

  if (failed) {
    console.log(`\n${failed} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll question-box focus checks passed.');
})();
