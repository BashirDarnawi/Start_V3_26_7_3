#!/usr/bin/env node
/**
 * Round-5 regression checks for scripts/ci-status-for-sha.js.
 *
 * The checker is a Node script, not a src/ fragment: its pure decision is required directly (like
 * r3-ci_status_for_sha.test.js), and the token lookup is run the way release-github.js runs it, as
 * a child process. A preload fakes GitHub's API and a `gh` that is not logged in; git itself is real,
 * with an empty configuration and no controlling terminal, so a broken fix fails instead of hanging.
 *
 *  #121 A required job that really failed (failure, timed out) in the newest CI run stays final when
 *       a newer push then cancelled that run. It used to become "cancelled", so an older green run of
 *       the same commit let the publish gate and the laptop release through. A job the cancel only
 *       cut short still leaves the run "cancelled" (an older green run then proves the commit).
 *  #122 The token lookup never prompts. With no stored login, `git credential fill` asked for a
 *       username on the terminal or in an askpass / Git Credential Manager window, and the release
 *       waited there unexplained. Now git fails at once and the check asks GitHub unauthenticated;
 *       a login git did store is still used.
 *
 * Run: node scripts/bughunt/r5-ci_status_for_sha.test.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'ci-status-for-sha.js');
const { evaluate } = require(SCRIPT);

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${String(detail).replace(/\n/g, '\n      ')}`}`);
  if (!ok) failed += 1;
}

// ------------------------------------------------------------------ #121 a red job in a cancelled run
{
  const REPO = 'owner/name';
  const job = (name, conclusion = 'success', status = 'completed') => ({ name, conclusion, status });
  const green = [job('Frontend tests and generated files'), job('FastAPI tests (1 of 3)'), job('FastAPI tests (2 of 3)'),
    job('FastAPI tests (3 of 3)'), job('Real browser critical flows (desktop-chromium)'), job('Real browser critical flows (mobile-webkit)'),
    job('PostgreSQL migration smoke test'), job('Docker production smoke test')];
  const phonesCut = [job('Android lint, tests, and release bundle', 'cancelled'), job('iOS simulator build', 'cancelled')];
  const withJobs = changes => [...green.map(j => (j.name in changes ? job(j.name, changes[j.name]) : j)), ...phonesCut];
  const run = (id, conclusion, updated_at) => ({ id, status: 'completed', conclusion, updated_at, event: 'push',
    head_repository: { full_name: REPO }, html_url: `https://example.invalid/${id}` });
  const olderGreen = run(1, 'success', '2026-12-01T10:00:00Z');
  const newerCancelled = run(2, 'cancelled', '2026-12-01T11:00:00Z');
  const show = v => JSON.stringify(v);

  // The finding: the commit is on two branches. Run 1 is green; in run 2 a backend shard fails, then a
  // newer push to that branch cancels run 2 (the Docker job and the phone builds are cut short).
  const redThenCancelled = withJobs({ 'FastAPI tests (1 of 3)': 'failure', 'Docker production smoke test': 'cancelled' });
  const finding = evaluate([olderGreen, newerCancelled], { 1: [...green, ...phonesCut], 2: redThenCancelled }, REPO);
  check('#121 a required job that failed in the newest run stays final after that run is cancelled (no older green pass)',
    finding.state === 'failed' && finding.runId === 2 && finding.url === 'https://example.invalid/2', show(finding));
  check('#121 the reason names the job that failed, not the job the cancel cut short',
    /FastAPI tests \(1 of 3\): failure/.test(finding.reason || '') && !/Docker production smoke test/.test(finding.reason || ''), show(finding));

  const timedOut = evaluate([olderGreen, newerCancelled],
    { 1: [...green, ...phonesCut], 2: withJobs({ 'Real browser critical flows (mobile-webkit)': 'timed_out' }) }, REPO);
  check('#121 a required job that timed out before the cancel is red too',
    timedOut.state === 'failed' && timedOut.runId === 2 && /mobile-webkit\): timed_out/.test(timedOut.reason || ''), show(timedOut));

  const alone = evaluate([newerCancelled], { 2: redThenCancelled }, REPO);
  check('#121 a cancelled run with a failed required job reads as failed (red), not merely cancelled',
    alone.state === 'failed' && alone.runId === 2, show(alone));

  // What must not change (the trap both verifiers named): a job the cancel only cut short is not red.
  const cutShort = withJobs({ 'FastAPI tests (2 of 3)': 'cancelled' });
  const cutWithGreen = evaluate([olderGreen, newerCancelled], { 1: [...green, ...phonesCut], 2: cutShort }, REPO);
  check('#121 a required job only cut short by the cancel does not block: the older green run still proves the commit',
    cutWithGreen.state === 'passed' && cutWithGreen.runId === 1, show(cutWithGreen));
  const skippedWithGreen = evaluate([olderGreen, newerCancelled],
    { 1: [...green, ...phonesCut], 2: withJobs({ 'PostgreSQL migration smoke test': 'skipped' }) }, REPO);
  check('#121 a required job skipped by the cancel does not block either',
    skippedWithGreen.state === 'passed' && skippedWithGreen.runId === 1, show(skippedWithGreen));
  const cutAlone = evaluate([newerCancelled], { 2: cutShort }, REPO);
  check('#121 a cancelled run whose required job was only cut short is still "cancelled" (not passed, not failed)',
    cutAlone.state === 'cancelled' && cutAlone.runId === 2, show(cutAlone));
  const greenBeforeCancel = evaluate([newerCancelled], { 2: [...green, ...phonesCut] }, REPO);
  check('#121 a run cancelled after every required job passed still counts as passed',
    greenBeforeCancel.state === 'passed' && greenBeforeCancel.runId === 2, show(greenBeforeCancel));
  const newerGreen = evaluate([run(1, 'cancelled', '2026-12-01T10:00:00Z'), run(2, 'success', '2026-12-01T11:00:00Z')],
    { 1: redThenCancelled, 2: [...green, ...phonesCut] }, REPO);
  check('#121 an OLDER cancelled run with a red job does not outvote a newer green run (only the newest red is final)',
    newerGreen.state === 'passed' && newerGreen.runId === 2, show(newerGreen));
}

// ------------------------------------------------------------------ #122 the token lookup never prompts
if (process.platform === 'win32') {
  console.log('SKIP  #122 needs a POSIX shell for its askpass and credential-helper doubles');
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'albayan-r5-ci-status-'));
  try {
    const home = path.join(tmp, 'home');
    const work = path.join(tmp, 'work');
    fs.mkdirSync(home);
    fs.mkdirSync(work);
    const promptLog = path.join(tmp, 'prompts.log');
    const gitLog = path.join(tmp, 'git.log');
    const fetchLog = path.join(tmp, 'fetch.log');
    const script = (name, body) => {
      const file = path.join(tmp, name);
      fs.writeFileSync(file, `#!/bin/sh\n${body}`);
      fs.chmodSync(file, 0o755);
      return file;
    };
    // A person answering a prompt (terminal or window): logs the question, types a token.
    const askpass = script('askpass.sh', 'echo "$1" >> "$R5_PROMPT_LOG"\necho token-typed-at-a-prompt\n');
    // A credential helper that has the login git uses to push.
    const storedLogin = script('stored-login.sh',
      'test "$1" = get || exit 0\ncat > /dev/null\necho username=x-access-token\necho password=token-from-stored-login\n');
    // Test double of Git Credential Manager with no stored login: it opens a sign-in window unless
    // GCM_INTERACTIVE forbids interaction (GCM's documented switch: never / false / 0).
    const gcmLike = script('gcm-like.sh', [
      'test "$1" = get || exit 0', 'cat > /dev/null',
      'case "$GCM_INTERACTIVE" in never|false|0) echo "interaction is disabled" >&2; exit 1 ;; esac',
      'echo "sign-in window" >> "$R5_PROMPT_LOG"', 'echo username=x-access-token', 'echo password=token-from-sign-in-window', ''].join('\n'));
    const preload = path.join(tmp, 'preload.js');
    fs.writeFileSync(preload, `
      const cp = require('child_process');
      const fs = require('fs');
      const realSpawnSync = cp.spawnSync;
      cp.spawnSync = function (file, args) {
        // Never read a real gh login: this gh is not logged in.
        if (file === 'gh') return { status: 1, stdout: '', stderr: 'not logged in (test double)', output: null, signal: null };
        const result = realSpawnSync.apply(this, arguments);
        if (file === 'git' && Array.isArray(args) && args[0] === 'credential') {
          fs.appendFileSync(process.env.R5_GIT_LOG, JSON.stringify({ status: result.status, stderr: String(result.stderr || '') }) + '\\n');
        }
        return result;
      };
      // GitHub is never asked: the runs list comes back empty and the token used is logged.
      globalThis.fetch = async (url, init) => {
        const headers = (init && init.headers) || {};
        fs.appendFileSync(process.env.R5_FETCH_LOG, JSON.stringify({ url: String(url), auth: headers.Authorization || '' }) + '\\n');
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
    `);
    const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
    // A bare environment: no GH_TOKEN, no system or user git configuration, git messages in English.
    const baseEnv = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CEILING_DIRECTORIES: tmp, LANG: 'C', LC_ALL: 'C', R5_PROMPT_LOG: promptLog, R5_GIT_LOG: gitLog, R5_FETCH_LOG: fetchLog };
    function release(extraEnv, gitconfig) {
      fs.writeFileSync(path.join(home, '.gitconfig'), gitconfig || '');
      for (const log of [promptLog, gitLog, fetchLog]) fs.rmSync(log, { force: true });
      // detached: a session of its own, without a controlling terminal, so nothing can wait on a tty.
      const r = spawnSync(process.execPath, ['-r', preload, SCRIPT, '--repo', 'owner/name', '--sha', '0123456789abcdef0123456789abcdef01234567'],
        { cwd: work, encoding: 'utf8', env: { ...baseEnv, ...extraEnv }, timeout: 30000, detached: true });
      return { exit: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error, prompts: lines(promptLog),
        git: lines(gitLog).map(line => JSON.parse(line)), fetches: lines(fetchLog).map(line => JSON.parse(line)) };
    }
    const detail = r => `exit=${r.exit}${r.error ? ` error=${r.error.message}` : ''}\nprompts=${JSON.stringify(r.prompts)}\n` +
      `git=${JSON.stringify(r.git)}\nfetch auth=${JSON.stringify(r.fetches.map(f => f.auth))}\nstdout=${r.stdout}\nstderr=${r.stderr}`;
    const finished = r => r.exit === 0 && /^ci=missing$/m.test(r.stdout);
    const unauthenticated = r => r.fetches.length > 0 && r.fetches.every(f => f.auth === '');
    const gitRefusedToPrompt = r => r.git.length === 1 && r.git[0].status !== 0 && /terminal prompts disabled/.test(r.git[0].stderr);

    const terminal = release({}, '');
    check('#122 with no stored login git does not ask on the terminal (prompts disabled), and the check goes on unauthenticated',
      gitRefusedToPrompt(terminal) && finished(terminal) && unauthenticated(terminal), detail(terminal));

    for (const [label, env, gitconfig] of [
      ['GIT_ASKPASS', { GIT_ASKPASS: askpass }, ''],
      ['SSH_ASKPASS', { SSH_ASKPASS: askpass }, ''],
      ['core.askPass in the git configuration', {}, `[core]\n\taskPass = ${askpass}\n`],
    ]) {
      const r = release(env, gitconfig);
      check(`#122 an askpass window (${label}) is never opened, and no typed answer becomes the token`,
        r.prompts.length === 0 && gitRefusedToPrompt(r) && finished(r) && unauthenticated(r), detail(r));
    }

    const gcm = release({}, `[credential]\n\thelper = ${gcmLike}\n`);
    check('#122 a Git Credential Manager style helper with no stored login is told not to open its sign-in window',
      gcm.prompts.length === 0 && finished(gcm) && unauthenticated(gcm), detail(gcm));

    const stored = release({ GIT_ASKPASS: askpass }, `[credential]\n\thelper = ${storedLogin}\n`);
    check('#122 the login git stored for pushing is still used as the token, without any prompt',
      stored.prompts.length === 0 && finished(stored) && stored.fetches.length > 0 &&
        stored.fetches.every(f => f.auth === 'Bearer token-from-stored-login'), detail(stored));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
