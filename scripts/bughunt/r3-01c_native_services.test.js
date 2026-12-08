#!/usr/bin/env node
// Bug hunt round 3, src/01c-native-services.js.
//   r3-01c#1  Android: pressing Home while the "disable app lock" (or "enable") device prompt was open
//             was never recorded as a background, because every appStateChange is ignored while a
//             prompt is open. The prompt was cancelled, the lock stayed on, and an hour later the app
//             reopened with no lock screen and no challenge.
// Uses the real authenticateNativeDevice and the real appStateChange handler from src/.
// Run: node scripts/bughunt/r3-01c_native_services.test.js
'use strict';
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL - ${name}\n       ${String(error && error.stack || error).split('\n').slice(0, 3).join('\n       ')}`);
  }
}
function assert(cond, message) { if (!cond) throw new Error(message || 'assertion failed'); }

// A signed-in Android packaged app with the app lock on. Prompts stay open until the test settles them.
async function fixture({ android = true } = {}) {
  const f = loadBrowserSource();
  const { sandbox, run } = f;
  const native = { locked: false, prompts: [], appState: null, secureWrites: [] };
  sandbox.__now = 1700000000000;
  run('Date.now = () => __now');
  run(`Object.defineProperty(Platform, 'isAndroid', { get: () => ${android} });
       Object.defineProperty(Platform, 'isIOS', { get: () => ${!android} });`);
  sandbox.isPackagedMobileApp = () => true;
  sandbox.setupAdaptiveViewport = () => {};
  sandbox.nativeSecureGet = async key => key === 'biometric_lock_enabled';
  sandbox.nativeSecureSet = async (key, value) => { native.secureWrites.push([key, value]); return true; };
  sandbox.getNativeBiometricInfo = async () => ({ isAvailable: true, deviceIsSecure: true });
  sandbox.hydrateAppLoginPendingFromSecureStorage = async () => {};
  sandbox.nativeHaptic = async () => {};
  sandbox.queueNativeReminderSync = () => {};
  sandbox.syncNativeSystemBarsTheme = async () => {};
  sandbox.getCapacitorAppPlugin = () => ({ addListener: async (event, callback) => {
    if (event === 'appStateChange') native.appState = callback;
  } });
  const biometric = { internalAuthenticate: () => new Promise((resolve, reject) => native.prompts.push({ resolve, reject })) };
  sandbox.getCapacitorPlugin = name => (name === 'BiometricAuthNative' ? biometric : null);
  sandbox.renderNativeAppLock = () => { native.locked = true; };
  sandbox.removeNativeAppLock = () => { native.locked = false; };
  sandbox.console.warn = () => {};
  await sandbox.setupNativeServices();
  // Start from an already unlocked session (the cold-start challenge is not under test).
  run('_nativeAuthenticationRequired = false');
  native.locked = false;
  native.flush = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };
  native.advance = ms => { sandbox.__now += ms; };
  native.cancel = async index => { native.prompts[index].reject({ code: 'userCancel' }); await native.flush(); };
  native.required = () => run('_nativeAuthenticationRequired');
  return { ...f, native };
}

const HOUR = 60 * 60 * 1000;

(async () => {
  await check('r3-01c#1 Home behind the "disable lock" prompt, cancelled while away: the app is covered and locks on return', async () => {
    const { sandbox, run, native } = await fixture();
    const toggle = sandbox.setNativeBiometricLockEnabled(false);
    await native.flush();
    assert(native.prompts.length === 1, 'the disable prompt is open');
    native.appState({ isActive: false });           // Home: BridgeActivity.onStop
    assert(native.locked === false, 'nothing is drawn under an open prompt');
    await native.cancel(0);                          // the system cancels the prompt
    assert((await toggle) === false, 'the lock was not turned off');
    assert(native.secureWrites.length === 0 && run('_nativePrefs.biometricEnabled') === true, 'lock still enabled');
    assert(native.locked === true, 'privacy overlay drawn for the app switcher');
    native.advance(HOUR);
    native.appState({ isActive: true });
    await native.flush();
    assert(native.required() === true, 'a challenge is required after an hour away');
    assert(native.locked === true, 'lock screen shown');
    assert(native.prompts.length === 2, 'the unlock prompt opened');
  });

  await check('r3-01c#1 Home behind the prompt, return event first and the cancel after it: still locked', async () => {
    const { sandbox, native } = await fixture();
    const toggle = sandbox.setNativeBiometricLockEnabled(false);
    await native.flush();
    native.appState({ isActive: false });
    native.advance(HOUR);
    native.appState({ isActive: true });             // dropped while the prompt is open
    await native.flush();
    assert(native.prompts.length === 1, 'no second prompt on top of the open one');
    await native.cancel(0);
    assert((await toggle) === false, 'the lock was not turned off');
    assert(native.required() === true && native.locked === true, 'lock screen shown after the failed prompt');
  });

  await check('r3-01c#1 a prompt passed after the return turns the lock off as asked (no stray lock screen)', async () => {
    const { sandbox, run, native } = await fixture();
    const toggle = sandbox.setNativeBiometricLockEnabled(false);
    await native.flush();
    native.appState({ isActive: false });
    native.advance(HOUR);
    native.appState({ isActive: true });
    native.prompts[0].resolve();
    assert((await toggle) === true, 'lock turned off');
    assert(run('_nativePrefs.biometricEnabled') === false && native.required() === false && native.locked === false, 'unlocked, no overlay');
  });

  await check('r3-01c#1 a plain Cancel, and a quick Home and back, do not lock or re-prompt', async () => {
    const { sandbox, native } = await fixture();
    let toggle = sandbox.setNativeBiometricLockEnabled(false);
    await native.flush();
    await native.cancel(0);
    native.appState({ isActive: true });             // Android: a closing prompt resumes too
    await native.flush();
    assert((await toggle) === false && native.locked === false && native.required() === false, 'plain cancel leaves the app open');
    toggle = sandbox.setNativeBiometricLockEnabled(false);
    await native.flush();
    native.appState({ isActive: false });
    await native.cancel(1);
    native.advance(5000);
    native.appState({ isActive: true });
    await native.flush();
    assert(native.locked === false && native.required() === false, 'a 5 second absence only lifts the privacy overlay');
    assert(native.prompts.length === 2, 'no unlock prompt');
  });

  await check('r3-01c#1 the unlock prompt itself is unchanged: Home behind it does not re-open it on return', async () => {
    const { sandbox, native } = await fixture();
    const unlock = sandbox.unlockNativeApp();
    await native.flush();
    native.appState({ isActive: false });
    await native.cancel(0);
    assert((await unlock) === false && native.locked === true && native.required() === true, 'still locked');
    native.advance(HOUR);
    native.appState({ isActive: true });
    await native.flush();
    assert(native.prompts.length === 1, 'the lock screen waits for the Unlock button');
  });

  await check('r3-01c#1 iOS keeps ignoring the Face ID sheet\'s own deactivation', async () => {
    const { sandbox, native } = await fixture({ android: false });
    const toggle = sandbox.setNativeBiometricLockEnabled(false);
    await native.flush();
    native.appState({ isActive: false });            // the sheet resigning the app
    native.advance(HOUR);
    await native.cancel(0);
    native.appState({ isActive: true });
    await native.flush();
    assert((await toggle) === false && native.locked === false && native.required() === false, 'no lock from the sheet alone');
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
