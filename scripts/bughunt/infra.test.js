/**
 * Regression checks for the deployment config (bug-hunt group w11-infra).
 *
 *  #1 docker-compose.yml passes every ALBAYAN_* variable that .env.example
 *     documents (Compose has no env_file, so an unlisted one never reaches the
 *     app): the Connect-with-Facebook app id, login config id and connection
 *     key, plus ALBAYAN_PUBLIC_BASE_URL for the OAuth redirect. Their defaults
 *     stay empty, because every reader treats empty as unset.
 *  #2 The systemd unit sets PYTHONUNBUFFERED=1 like server/Dockerfile, so the
 *     app's print() lines reach journald at once and survive a kill.
 *  #3 The CI iOS launch step never decides with `| grep -q` under pipefail:
 *     grep -q exits on the match, the log producer dies of SIGPIPE (141) and
 *     the if-condition went false exactly when the error was logged.
 *
 * Run: node scripts/bughunt/infra.test.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
  if (!ok) failed += 1;
}

// ---------- #1 compose passes what .env.example documents ----------
const compose = read('docker-compose.yml');
const envExample = read('.env.example');
const albayanService = compose.split(/\n  albayan:\n/)[1] || '';
const envBlock = (albayanService.split(/\n    environment:\n/)[1] || '').split(/\n    [a-z_]+:/)[0];
const passed = new Map();
for (const match of envBlock.matchAll(/^\s+([A-Z][A-Z0-9_]*):\s*"([^"]*)"/gm)) passed.set(match[1], match[2]);
const documented = [...new Set([...envExample.matchAll(/^#?\s*(ALBAYAN_[A-Z0-9_]+)=/gm)].map(m => m[1]))];
const missing = documented.filter(name => !passed.has(name));
check('compose passes every ALBAYAN_* variable .env.example documents', documented.length > 10 && !missing.length,
  `missing from services.albayan.environment: ${missing.join(', ')}`);
for (const name of ['ALBAYAN_META_APP_ID', 'ALBAYAN_META_LOGIN_CONFIG_ID', 'ALBAYAN_META_CONNECTION_KEY', 'ALBAYAN_PUBLIC_BASE_URL']) {
  check(`compose passes ${name} with an empty default`, passed.get(name) === `\${${name}:-}`,
    `got ${JSON.stringify(passed.get(name))}`);
}
check('.env.example documents ALBAYAN_PUBLIC_BASE_URL', /^#\s*ALBAYAN_PUBLIC_BASE_URL=https:\/\//m.test(envExample));

// ---------- #2 systemd unit is unbuffered ----------
const unit = read('deploy/albayan.service');
const serviceSection = (unit.split('[Service]')[1] || '').split(/\n\[/)[0];
check('server/Dockerfile still sets PYTHONUNBUFFERED=1', /^ENV PYTHONUNBUFFERED=1$/m.test(read('server/Dockerfile')));
check('albayan.service [Service] sets Environment=PYTHONUNBUFFERED=1',
  /^Environment=PYTHONUNBUFFERED=1$/m.test(serviceSection));
check('albayan.service keeps its ExecStart flags', serviceSection.includes('--limit-concurrency 128 --timeout-graceful-shutdown 5'));

// ---------- #3 CI iOS launch check ----------
const ci = read('.github/workflows/ci.yml');
const stepStart = ci.indexOf('- name: The app must launch and stay alive on a simulator');
const stepEnd = ci.indexOf('\n      - name:', stepStart + 1);
const step = stepStart >= 0 ? ci.slice(stepStart, stepEnd < 0 ? undefined : stepEnd) : '';
// Commands only: a comment explaining the old pipe must not trip the check.
const stepCode = step.split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
check('iOS launch step exists and runs under pipefail', step.includes('set -euo pipefail'));
check('iOS launch step still checks for the UIScene error', /grep[^\n]*UIScene life cycle/.test(step));
check('iOS launch step never pipes into grep -q', !/\|\s*grep\s+(-[a-zA-Z]*q|--quiet)/.test(stepCode),
  (stepCode.match(/[^\n]*\|\s*grep\s+-[a-zA-Z]*q[^\n]*/) || [''])[0].trim());

console.log(failed ? `${failed} check(s) failed.` : 'All infra checks passed.');
process.exit(failed ? 1 : 0);
