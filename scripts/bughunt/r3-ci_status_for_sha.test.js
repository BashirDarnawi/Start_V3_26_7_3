/**
 * Regression checks for scripts/ci-status-for-sha.js (bug-hunt round 3).
 *
 *  #1 githubJson retries only what can change on a retry. A 401 (expired
 *     token) or 404 (wrong --repo) is thrown after ONE request: the throw used
 *     to sit inside the try whose catch swallowed it, so the call was repeated
 *     3 times with 2 s + 4 s of sleeping before the same error surfaced.
 *     A transient status (503) and a thrown fetch (network blip) are still
 *     retried, and a later good answer is returned.
 *
 * Run: node scripts/bughunt/r3-ci_status_for_sha.test.js
 */
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const { githubJson } = require(path.join(ROOT, 'scripts', 'ci-status-for-sha.js'));

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
  if (!ok) failed += 1;
}

const realFetch = global.fetch;
const realSetTimeout = global.setTimeout;
const URL_ = 'https://api.github.com/repos/o/r/actions/runs?head_sha=x';

/** Runs githubJson against scripted answers, with the retry sleeps made instant. */
async function run(answers) {
  let calls = 0;
  const sleeps = [];
  global.fetch = async () => {
    const answer = answers[Math.min(calls, answers.length - 1)];
    calls += 1;
    if (answer instanceof Error) throw answer;
    return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body };
  };
  global.setTimeout = (fn, ms) => { sleeps.push(ms); return realSetTimeout(fn, 0); };
  let value;
  let error;
  try { value = await githubJson(URL_, ''); } catch (e) { error = e; }
  global.fetch = realFetch;
  global.setTimeout = realSetTimeout;
  return { calls, sleeps, value, error };
}

(async () => {
  if (typeof githubJson !== 'function') {
    check('#1 githubJson is exported for this test', false);
  } else {
    for (const status of [401, 404, 422]) {
      const r = await run([{ status }]);
      check(`#1 a ${status} is asked once and never slept on`, r.calls === 1 && r.sleeps.length === 0,
        `calls=${r.calls} sleeps=${JSON.stringify(r.sleeps)}`);
      check(`#1 a ${status} still surfaces as the GitHub API error, without the query string`,
        !!r.error && r.error.message === `GitHub API ${status} for https://api.github.com/repos/o/r/actions/runs`,
        r.error && r.error.message);
    }
    const busy = await run([{ status: 503 }]);
    check('#1 a 503 is still tried 3 times (2 s, then 4 s)', busy.calls === 3 && busy.sleeps.join() === '2000,4000' && /GitHub API 503/.test(busy.error && busy.error.message),
      `calls=${busy.calls} sleeps=${JSON.stringify(busy.sleeps)}`);
    const blip = await run([new Error('socket hang up'), { status: 200, body: { workflow_runs: [1] } }]);
    check('#1 a thrown fetch is retried and the next good answer returned', blip.calls === 2 && !blip.error && blip.value && blip.value.workflow_runs[0] === 1,
      `calls=${blip.calls} error=${blip.error && blip.error.message}`);
    const down = await run([new Error('getaddrinfo ENOTFOUND')]);
    check('#1 a network that stays down surfaces its own error after 3 tries', down.calls === 3 && /ENOTFOUND/.test(down.error && down.error.message),
      `calls=${down.calls}`);
    const recovered = await run([{ status: 502 }, { status: 200, body: { jobs: [] } }]);
    check('#1 a 502 followed by a good answer returns it', recovered.calls === 2 && !recovered.error && Array.isArray(recovered.value.jobs));
  }
  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
})();
