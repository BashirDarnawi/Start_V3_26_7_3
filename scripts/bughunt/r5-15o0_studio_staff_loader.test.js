#!/usr/bin/env node
// Bug hunt round 5, src/systems/ads_studio/15o0-studio-staff-loader.js, run against the authoritative src/ fragments.
//
// #87 On a tab left open across a deploy, the server answers studio-pages.js?v=<old> and
//     studio-staff.js?v=<old> with its stale-build notice (server/store_guards.py STALE_BUILD_SCRIPT): a
//     full-screen "A new version is available" dialog that moves focus to "Reload now". After "Later",
//     every draw 30 s or more on (the Wallet strip's guide links, Help, the classic Replies tab, the classic
//     review tab's admin health section, a Team desk section) asked for the bundle again, so the dialog came
//     back and took focus every 30 s. Like the Clothes, Ads Studio and admin-tools loaders (b424cff),
//     ensureStudioBundle no longer asks again by itself after a failure while window.__albayanStaleBuild is
//     set. Retry still asks, and a tab that is not stale still asks again after the 30 s pause.
//
// Startup files come from src/manifest.json through scripts/helpers/load-browser-source.js; the lazy studio.js
// files (they hold the loader) run on top, in manifest order. studio-pages.js and studio-staff.js are never
// loaded: the test answers each request for them the way the server does, with the real notice.
//
// Run: node scripts/bughunt/r5-15o0_studio_staff_loader.test.js   (exits 1 when any check fails)
'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '../..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/manifest.json'), 'utf8'));
const GUARDS = fs.readFileSync(path.join(ROOT, 'server/store_guards.py'), 'utf8');
const STALE_BUILD_SCRIPT = (GUARDS.match(/STALE_BUILD_SCRIPT = """([\s\S]*?)"""/) || [])[1];
const MAIN_BUNDLE = 'https://albayan.example/script.js?v=old1';  // the main bundle this (stale) tab loaded

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.message || error).split('\n').join('\n        ')}`);
  }
}

// A sandbox with the studio loaded, a small DOM (script tags, the notice's dialog, focus) and a clock.
function fixture() {
  const f = loadBrowserSource();
  const { sandbox, run } = f;
  for (const file of MANIFEST.lazy['studio.js']) run(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'));
  const dom = { elements: [], overlays: 0, focusTaken: 0 };
  const makeElement = tagName => {
    const el = {
      tagName: String(tagName || '').toUpperCase(), id: '', src: '', type: '', textContent: '', style: {}, attributes: {},
      children: [], parentNode: null, listeners: {}, removed: false, answered: false,
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
      addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); },
      removeEventListener() {},
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        if (this === body && child.id === 'albayan-stale-build') dom.overlays += 1;
        return child;
      },
      removeChild(child) { this.children = this.children.filter(item => item !== child); child.parentNode = null; return child; },
      focus() { dom.focusTaken += 1; },
      remove() { this.removed = true; if (this.parentNode) this.parentNode.removeChild(this); }
    };
    dom.elements.push(el);
    return el;
  };
  const body = makeElement('body');
  const head = makeElement('head');
  sandbox.document.body = body;
  sandbox.document.head = head;
  sandbox.document.createElement = makeElement;
  sandbox.document.getElementById = id => body.children.find(child => child.id === id) || null;
  sandbox.document.querySelectorAll = selector => (selector === 'script[src]' ? [{ src: MAIN_BUNDLE }] : []);
  sandbox.__now = 1000000;
  run('Date.now = () => __now;');
  sandbox.window.__albayanStaleBuild = undefined;
  f.state.currentView = 'ads-studio';
  f.state.language = 'en';
  // render() draws the screen on show, and that draw is what calls the loader (as the real views do).
  f.screen = '';
  f.html = '';
  f.renders = 0;
  sandbox.render = () => { f.renders += 1; if (f.screen) f.html = String(run(f.screen)); };
  f.draw = () => { f.html = String(run(f.screen)); return f.html; };
  f.requests = bundle => dom.elements.filter(el => el.tagName === 'SCRIPT' && String(el.src).split('?')[0].endsWith('/' + bundle));
  // The server's answer to every request still on its way: the notice runs, then the tag's load event fires.
  f.serveStaleNotice = () => {
    for (const tag of dom.elements.filter(el => el.tagName === 'SCRIPT' && el.src && !el.answered)) {
      tag.answered = true;
      run(STALE_BUILD_SCRIPT);
      tag.onload();
    }
  };
  // The person taps "Later" on the dialog (it closes; whatever they are typing stays).
  f.tapLater = () => {
    const overlay = sandbox.document.getElementById('albayan-stale-build');
    assert.ok(overlay, 'the notice is on screen');
    const buttons = overlay.children[0].children.filter(el => el.tagName === 'BUTTON');
    const later = buttons.find(button => button.textContent === 'Later');
    assert.ok(later, 'the notice offers "Later"');
    later.listeners.click.forEach(handler => handler());
    assert.equal(sandbox.document.getElementById('albayan-stale-build'), null, '"Later" closed the notice');
  };
  f.dom = dom;
  return f;
}

// The screens that draw while a bundle is missing: each one calls the loader with the line it has in its own file.
const SCREENS = [
  { name: "the Wallet strip's guide links (15m)", bundle: 'studio-pages.js', draw: "studioGuideLinks(['money', 'settle'], 'studio-wallet-guides')", card: null },
  { name: 'the Help list guides card (15n)', bundle: 'studio-pages.js', draw: "studioBundleScreen('studio-pages.js')", card: 'pages' },
  { name: 'the classic Replies tab while /me says v2 (15f)', bundle: 'studio-pages.js', draw: "studioPagesClassicHandover('replies')", card: 'pages', meV2: true },
  { name: "the classic review tab's admin health section (15c)", bundle: 'studio-staff.js', draw: "renderStudioStaffSection('health')", card: 'staff' },
  { name: 'a v2 Team desk section (15h)', bundle: 'studio-staff.js', draw: "renderStudioStaffSection('requests', { tab: 'review' })", card: 'staff' }
];

console.log('studio lazy bundle loader on a tab left open across a deploy (bug hunt r5 #87)');

check('the real stale-build notice was read from server/store_guards.py', () => {
  assert.ok(STALE_BUILD_SCRIPT && STALE_BUILD_SCRIPT.includes('window.__albayanStaleBuild = true'), 'STALE_BUILD_SCRIPT not found');
  assert.ok(STALE_BUILD_SCRIPT.includes('reload.focus();'), 'the notice no longer moves focus: this test needs a look');
});

for (const screen of SCREENS) {
  check(`#87 ${screen.name}: after "Later", draws 31 s apart do not ask for ${screen.bundle} again, so the notice stays closed; Retry still asks`, () => {
    const f = fixture();
    if (screen.meV2) f.sandbox.studioMe = () => ({ ui: 'v2' });
    f.screen = screen.draw;
    f.draw();
    assert.equal(f.requests(screen.bundle).length, 1, 'the first draw asks for the bundle');
    assert.equal(f.requests(screen.bundle)[0].src, `https://albayan.example/${screen.bundle}?v=old1`, 'with the old main bundle\'s ?v=');
    f.serveStaleNotice();
    assert.equal(f.sandbox.window.__albayanStaleBuild, true, 'the notice set its flag');
    assert.equal(f.run(`studioBundleState('${screen.bundle}')`), 'failed');
    assert.equal(f.dom.overlays, 1, 'the notice is shown once');
    assert.equal(f.dom.focusTaken, 1, 'the notice moved focus to "Reload now"');
    if (screen.card) {
      assert.ok(f.html.includes(`data-testid="studio-${screen.card}-bundle-failed"`), 'the redraw shows the failed card');
      assert.ok(f.html.includes(`onclick="retryStudioBundle('${screen.bundle}')"`), 'with its Retry button');
    } else {
      assert.equal(f.html, '', 'the guide links stay away and the screen stays complete');
    }
    f.tapLater();
    // Live sync, a tap, the wallet redrawing: three draws 31 s apart, then one ten minutes on.
    for (const wait of [31000, 31000, 31000, 10 * 60 * 1000]) {
      f.sandbox.__now += wait;
      f.draw();
      f.serveStaleNotice();
    }
    const again = f.requests(screen.bundle).length - 1;
    assert.equal(again, 0, `${again} automatic re-request(s) of ${screen.bundle} on a stale tab`);
    assert.equal(f.dom.overlays, 1, `the notice popped up again ${f.dom.overlays - 1} time(s) after "Later"`);
    assert.equal(f.dom.focusTaken, 1, `focus was taken ${f.dom.focusTaken - 1} more time(s) after "Later"`);
    if (screen.card) assert.ok(f.html.includes(`data-testid="studio-${screen.card}-bundle-failed"`), 'the failed card with Retry stays');
    // Retry is the person asking: it asks at once (and the notice it brings back is the one they asked for).
    const rendersBefore = f.renders;
    f.run(`retryStudioBundle('${screen.bundle}')`);
    assert.equal(f.requests(screen.bundle).length, 2, 'Retry did not ask for the bundle again');
    assert.equal(f.renders, rendersBefore + 1, 'Retry redraws');
  });
}

check('#87 both bundles on the same stale tab: each is asked for once, and neither comes back by itself', () => {
  const f = fixture();
  f.screen = "studioGuideLinks(['money', 'settle'], 'studio-wallet-guides') + renderStudioStaffSection('health')";
  f.draw();
  assert.equal(f.requests('studio-pages.js').length, 1);
  assert.equal(f.requests('studio-staff.js').length, 1);
  f.serveStaleNotice();
  f.tapLater();
  for (let i = 0; i < 3; i++) {
    f.sandbox.__now += 31000;
    f.draw();
    f.serveStaleNotice();
  }
  assert.equal(f.requests('studio-pages.js').length, 1, 'studio-pages.js was asked for again by itself');
  assert.equal(f.requests('studio-staff.js').length, 1, 'studio-staff.js was asked for again by itself');
  assert.equal(f.dom.overlays, 1, `the notice popped up again ${f.dom.overlays - 1} time(s) after "Later"`);
});

check('#87 kept: on a tab that is not stale, a lost request still backs off 30 s and the next draw after it asks again', () => {
  const f = fixture();
  f.screen = "studioBundleScreen('studio-pages.js')";
  f.draw();
  assert.equal(f.requests('studio-pages.js').length, 1);
  f.requests('studio-pages.js')[0].onerror();  // offline: no notice, the flag stays unset
  assert.equal(f.sandbox.window.__albayanStaleBuild, undefined);
  assert.equal(f.run("studioBundleState('studio-pages.js')"), 'failed');
  assert.ok(f.html.includes('data-testid="studio-pages-bundle-failed"'), 'the failed card is drawn');
  f.sandbox.__now += 5000;
  f.draw();
  assert.equal(f.requests('studio-pages.js').length, 1, 'inside the 30 s pause: no new request');
  f.sandbox.__now += 26000;
  f.draw();
  assert.equal(f.requests('studio-pages.js').length, 2, 'after the pause the next draw must ask again');
  assert.ok(f.html.includes('data-testid="studio-pages-bundle-loading"'), 'and shows the loading card meanwhile');
});

check('#87 kept: on a tab that is not stale, a copy that defined nothing (truncated) is asked for again after 30 s', () => {
  const f = fixture();
  f.screen = "renderStudioStaffSection('health')";
  f.draw();
  f.requests('studio-staff.js')[0].onload();  // it ran but registered nothing, and no notice set the flag
  assert.equal(f.run("studioBundleState('studio-staff.js')"), 'failed');
  f.sandbox.__now += 31000;
  f.draw();
  assert.equal(f.requests('studio-staff.js').length, 2, 'after the pause the next draw must ask again');
});

if (failures) {
  console.log(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll checks passed.');
