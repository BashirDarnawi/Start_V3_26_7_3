#!/usr/bin/env node
/**
 * Bug hunt group w09-misc-client (src-main-45#3, src-main-73#3, lens-api-contract#3).
 *
 * 1. Reminders: after a saved turn-off, a turn-on whose secure-storage write failed said
 *    "Reminders are paused for this session only. Try turning them off again", because the text
 *    followed the leftover suppression flag instead of what was asked. The saved setting is off
 *    and the user asked for on: the text must be "The saved setting has not changed".
 * 2. Paste photo in the packaged app: the native clipboard read ran before the one-read-at-a-time
 *    guard, so a second tap while the first read was compressing added the same photo twice.
 * 3. Charge wallet: a 422 (detail is a list) showed "[object Object]" instead of the readable
 *    message apiJson already built.
 *
 * Loads the authoritative src/ files (the startup manifest), never the generated bundles.
 * Run: node scripts/bughunt/misc-client.test.js
 */
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); }
  catch (e) { failures += 1; console.log(`FAIL - ${name}\n  ${e && e.message ? e.message : e}`); }
}
function assert(cond, message) { if (!cond) throw new Error(message); }
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

function fixture() {
  const { sandbox, state, run } = loadBrowserSource();
  const notices = [];
  sandbox.showNotification = (...args) => { notices.push(args.map(a => String(a))); };
  sandbox.render = () => {};
  state.language = 'en';
  return { sandbox, state, run, notices };
}

function reminderFixture(language) {
  const f = fixture();
  f.state.language = language;
  f.state.currentView = 'settings';
  f.sandbox.isPackagedMobileApp = () => true;
  f.run('_nativePrefs.remindersEnabled = true');
  f.state.ads = [];
  const plugin = {
    checkPermissions: async () => ({ display: 'granted' }),
    requestPermissions: async () => ({ display: 'granted' }),
    getPending: async () => ({ notifications: [] }),
    schedule: async () => {},
    cancel: async () => {}
  };
  f.sandbox.getCapacitorPlugin = name => name === 'LocalNotifications' ? plugin : null;
  f.sandbox.nativeSecureSet = async () => true;
  return f;
}

async function main() {
  for (const language of ['en', 'ar']) {
    await check(`failed re-enable after a saved turn-off says the saved setting has not changed (${language})`, async () => {
      const f = reminderFixture(language);
      assert(await f.sandbox.setNativeRemindersEnabled(false) === true, 'turn-off was not saved');
      f.sandbox.nativeSecureSet = async () => false;
      assert(await f.sandbox.setNativeRemindersEnabled(true) === false, 'failed turn-on reported success');
      assert(f.run('_nativePrefs.remindersEnabled') === false, 'saved preference changed');
      assert(f.run('_nativeReminderSchedulingSuppressed') === true, 'suppression fence was lifted');
      const note = f.notices[f.notices.length - 1] || [];
      const expected = language === 'ar' ? 'لم يتغير الإعداد المحفوظ' : 'The saved setting has not changed';
      assert(String(note[1] || '').includes(expected), `message was: ${JSON.stringify(note)}`);
      assert(!/this session only|لهذه الجلسة فقط/.test(String(note[1] || '')), `message claims a session-only pause: ${note[1]}`);
    });
  }

  await check('failed turn-off still says reminders are paused for this session only', async () => {
    const f = reminderFixture('en');
    f.sandbox.nativeSecureSet = async () => false;
    assert(await f.sandbox.setNativeRemindersEnabled(false) === false, 'failed turn-off reported success');
    const note = f.notices[f.notices.length - 1] || [];
    assert(note[0] === 'Could not save reminder setting' && String(note[1]).includes('this session only'), `message was: ${JSON.stringify(note)}`);
  });

  for (const nativeResult of ['image', 'none']) {
    await check(`packaged-app Paste photo double tap reads and adds once (native read ${nativeResult === 'image' ? 'returns a photo' : 'returns nothing'})`, async () => {
      const f = fixture();
      f.state.activeModal = 'ad';
      f.sandbox.isPackagedMobileApp = () => true;
      f.sandbox._photoPasteTargetIsAvailable = target => target === 'ad';
      f.sandbox._looksLikeClipboardImageFile = () => true;
      const gate = deferred();
      let nativeReads = 0, webReads = 0;
      const uploads = [];
      f.sandbox.readNativeClipboardImage = () => { nativeReads += 1; return gate.promise; };
      f.sandbox.navigator.clipboard.read = async () => { webReads += 1; return [{ types: ['image/png'], getType: async () => ({ type: 'image/png', size: 1 }) }]; };
      f.sandbox.uploadAdPhotos = files => { uploads.push(Array.from(files || [])); };
      f.sandbox.nativeHaptic = () => {};
      const first = f.sandbox.pastePhotoFromClipboard('ad');
      await flush();
      const second = f.sandbox.pastePhotoFromClipboard('ad');
      await flush();
      gate.resolve(nativeResult === 'image' ? { type: 'image/png', size: 2, name: 'clipboard-photo.png' } : null);
      await Promise.all([first, second]);
      assert(nativeReads === 1, `native clipboard read ${nativeReads} times`);
      assert(uploads.length === 1, `uploadAdPhotos called ${uploads.length} times`);
      assert(webReads === (nativeResult === 'image' ? 0 : 1), `web clipboard read ${webReads} times`);
      assert(f.run('_photoClipboardReadInProgress') === false, 'guard was not released');
      // A later tap works again once the first read has finished.
      const gate2 = deferred();
      f.sandbox.readNativeClipboardImage = () => { nativeReads += 1; return gate2.promise; };
      const third = f.sandbox.pastePhotoFromClipboard('ad');
      gate2.resolve({ type: 'image/png', size: 3 });
      await third;
      assert(uploads.length === 2, `a later paste did not add its photo (${uploads.length})`);
    });
  }

  function walletFixture() {
    const f = fixture();
    f.sandbox._walletPayMethodById = id => (id === 'adfali' ? { id: 'adfali' } : null);
    f.run("_chargeWallet.amountText = '20000000'; _chargeWallet.currency = 'LYD'; _chargeWallet.method = 'adfali'; _chargeWallet.busy = false;");
    return f;
  }

  await check('Charge wallet shows the readable 422 message, never [object Object]', async () => {
    const f = walletFixture();
    f.sandbox.apiWalletPaymentRequestCreate = async () => {
      const err = new Error('amountMinor: Input should be less than or equal to 1000000000');
      err.status = 422;
      err.payload = { detail: [{ loc: ['body', 'amountMinor'], msg: 'Input should be less than or equal to 1000000000', type: 'less_than_equal' }] };
      throw err;
    };
    await f.sandbox.chargeWalletCreateRequest();
    const note = f.notices[f.notices.length - 1] || [];
    assert(note[0] === 'Could not create the request' && note[2] === 'error', `toast was: ${JSON.stringify(note)}`);
    assert(!note[1].includes('[object Object]'), `toast text: ${note[1]}`);
    assert(note[1] === 'amountMinor: Input should be less than or equal to 1000000000', `toast text: ${note[1]}`);
  });

  await check('Charge wallet still shows a string refusal from the server as-is', async () => {
    const f = walletFixture();
    f.run("_chargeWallet.amountText = '50'");
    f.sandbox.apiWalletPaymentRequestCreate = async () => {
      const err = new Error('Too many unpaid requests');
      err.status = 409;
      err.payload = { detail: 'Too many unpaid requests' };
      throw err;
    };
    await f.sandbox.chargeWalletCreateRequest();
    const note = f.notices[f.notices.length - 1] || [];
    assert(note[1] === 'Too many unpaid requests', `toast text: ${note[1]}`);
  });

  if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
}

main().catch(e => { console.error(e); process.exit(1); });
