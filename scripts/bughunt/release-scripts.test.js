#!/usr/bin/env node
/**
 * Regression checks for the release helper scripts (bug group f25a-release-scripts).
 *
 *  - scripts/npm-audit-check.js must be able to run `npm audit` on Windows. Node >= 18.20.2 refuses
 *    to spawn a .cmd file without a shell (EINVAL), and package.json requires Node >= 22, so the
 *    release gate failed on every Windows run. The check emulates Node's Windows behaviour with a
 *    preload that fakes process.platform and child_process.spawnSync.
 *  - scripts/ci-status-for-sha.js must judge a cancelled run by its required jobs: a run cancelled
 *    by a newer push while only the phone-app jobs were still going proved the commit.
 *  - scripts/download-fonts.js must refuse an HTTP error page (or any non-woff2 body) instead of
 *    saving it as a .woff2 and rewriting assets/fonts.css to point at it.
 *  - scripts/sync-www.js must remove www/assets files whose source under assets/ was deleted,
 *    or verify:generated reports them as stale forever and its suggested remedy cannot clear them.
 *
 * The scripts that work on the repository root are copied into a throw-away tree so the real
 * assets/ and www/ are never touched. Node built-ins only. Exit code 1 on any failed check.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..', '..');
let failures = 0;
function check(label, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${!ok && detail ? `\n       ${String(detail).replace(/\n/g, '\n       ')}` : ''}`);
  if (!ok) failures++;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'albayan-release-scripts-'));
function tree(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
function runNode(args, extraEnv = {}) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, ...extraEnv }, timeout: 30000 });
}

try {
  // ---------------------------------------------------------------- npm-audit-check on Windows
  {
    const dir = tree('audit');
    const preload = path.join(dir, 'win32-preload.js');
    // Emulates Node >= 22 on Windows: spawning a .cmd/.bat file without a shell returns EINVAL
    // (the CVE-2024-27980 fix). A shell spawn, or the npm CLI run through node itself, answers with
    // an empty audit report.
    write(preload, `
      const cp = require('child_process');
      const platform = process.env.FAKE_PLATFORM;
      if (platform) Object.defineProperty(process, 'platform', { value: platform });
      const report = JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: {} });
      cp.spawnSync = function (file, args, options) {
        if (!Array.isArray(args)) { options = args; args = []; }
        options = options || {};
        const calls = (process.env.SPAWN_LOG ? require('fs').appendFileSync(process.env.SPAWN_LOG,
          JSON.stringify({ file, args, shell: options.shell || false }) + '\\n') : null);
        if (process.env.FAKE_SPAWN_ERROR) {
          const error = new Error('spawnSync npm ENOENT'); error.code = 'ENOENT';
          return { error, status: null, stdout: null, stderr: null, output: null };
        }
        if (platform === 'win32' && /\\.(cmd|bat)$/i.test(String(file)) && !options.shell) {
          const error = new Error('spawnSync ' + file + ' EINVAL'); error.code = 'EINVAL';
          return { error, status: null, stdout: null, stderr: null, output: null };
        }
        if (/audit/.test(String(file) + ' ' + args.join(' '))) return { status: 0, stdout: report, stderr: '', output: [null, report, ''] };
        return { status: 1, stdout: '', stderr: 'unexpected spawn in test', output: null };
      };
    `);
    const script = path.join(REPO, 'scripts', 'npm-audit-check.js');
    const winLog = path.join(dir, 'win.log');
    const win = runNode(['-r', preload, script], { FAKE_PLATFORM: 'win32', SPAWN_LOG: winLog, npm_execpath: '' });
    check('npm-audit-check on Windows (Node >= 22) gets an audit report and passes',
      win.status === 0 && /npm audit check passed/.test(win.stdout),
      `exit=${win.status}\nstdout=${win.stdout}\nstderr=${win.stderr}\nspawns=${fs.existsSync(winLog) ? fs.readFileSync(winLog, 'utf8') : ''}`);

    const linuxLog = path.join(dir, 'linux.log');
    const linux = runNode(['-r', preload, script], { FAKE_PLATFORM: 'linux', SPAWN_LOG: linuxLog });
    const linuxSpawns = fs.existsSync(linuxLog) ? fs.readFileSync(linuxLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    check('npm-audit-check on Linux still runs `npm audit --json` without a shell',
      linux.status === 0 && linuxSpawns.length === 1 && linuxSpawns[0].file === 'npm' &&
        linuxSpawns[0].args.join(' ') === 'audit --json' && !linuxSpawns[0].shell,
      `exit=${linux.status}\nstderr=${linux.stderr}\nspawns=${JSON.stringify(linuxSpawns)}`);

    const broken = runNode(['-r', preload, script], { FAKE_PLATFORM: 'linux', FAKE_SPAWN_ERROR: '1' });
    check('npm-audit-check names the spawn error when npm cannot be started (and still refuses)',
      broken.status === 1 && /refusing to continue/.test(broken.stderr) && /ENOENT/.test(broken.stderr),
      `exit=${broken.status}\nstderr=${broken.stderr}`);

    const selfTest = runNode([script, '--self-test']);
    check('npm-audit-check --self-test still passes', selfTest.status === 0, selfTest.stderr);
  }

  // ---------------------------------------------------------------- ci-status-for-sha: cancelled runs
  {
    const { evaluate } = require(path.join(REPO, 'scripts', 'ci-status-for-sha.js'));
    const REPO_NAME = 'owner/name';
    const job = (name, conclusion = 'success', status = 'completed') => ({ name, conclusion, status });
    const greenRequired = [job('Frontend tests and generated files'), job('FastAPI tests (1 of 3)'), job('FastAPI tests (2 of 3)'),
      job('Real browser critical flows (desktop-chromium)'), job('Real browser critical flows (mobile-webkit)'),
      job('PostgreSQL migration smoke test'), job('Docker production smoke test'), job('Android lint, tests, and release bundle')];
    const run = (id, status, conclusion, updated_at) => ({ id, status, conclusion, updated_at, event: 'push', head_repository: { full_name: REPO_NAME }, html_url: `https://example.invalid/${id}` });

    const iosCancelled = evaluate([run(1, 'completed', 'cancelled', '2026-01-01')], { 1: [...greenRequired, job('iOS simulator build', 'cancelled')] }, REPO_NAME);
    check('a run cancelled after every required job passed (only the iOS build was cut) counts as passed',
      iosCancelled.state === 'passed' && iosCancelled.runId === 1 && iosCancelled.url === 'https://example.invalid/1', JSON.stringify(iosCancelled));

    const requiredCancelled = evaluate([run(1, 'completed', 'cancelled', '2026-01-01')],
      { 1: [...greenRequired.map(j => j.name === 'FastAPI tests (2 of 3)' ? job(j.name, 'cancelled') : j), job('iOS simulator build', 'cancelled')] }, REPO_NAME);
    check('a run cancelled while a required job was still going stays "cancelled" (not passed, not failed)',
      requiredCancelled.state === 'cancelled', JSON.stringify(requiredCancelled));

    const noJobs = evaluate([run(1, 'completed', 'cancelled', '2026-01-01')], {}, REPO_NAME);
    check('a cancelled run with no jobs is still reported as cancelled', noJobs.state === 'cancelled', JSON.stringify(noJobs));

    const skipped = evaluate([run(1, 'completed', 'skipped', '2026-01-01')], { 1: [] }, REPO_NAME);
    check('a skipped run with no jobs is still reported as cancelled', skipped.state === 'cancelled', JSON.stringify(skipped));
  }

  // ---------------------------------------------------------------- download-fonts: HTTP error bodies
  {
    const source = fs.readFileSync(path.join(REPO, 'scripts', 'download-fonts.js'), 'utf8');
    const { ARABIC_FONT_FILES } = require(path.join(REPO, 'scripts', 'download-fonts.js'));
    const woff2 = 'wOF2' + 'x'.repeat(60);
    const setup = name => {
      const root = tree(name);
      write(path.join(root, 'scripts', 'download-fonts.js'), source);
      for (const file of Object.values(ARABIC_FONT_FILES)) write(path.join(root, 'assets', 'fonts', file), woff2);
      write(path.join(root, 'assets', 'fonts.css'), 'OLD FONTS CSS\n');
      return root;
    };
    // The preload answers the stylesheet with two gstatic URLs, then each font as FONT_ANSWERS says.
    const preload = path.join(tree('fonts-preload'), 'fetch-preload.js');
    write(preload, `
      const answers = JSON.parse(process.env.FONT_ANSWERS);
      const css = "@font-face { src: url(https://fonts.gstatic.com/s/inter/v1/AAAA.woff2) format('woff2'); }\\n" +
        "@font-face { src: url(https://fonts.gstatic.com/s/inter/v1/BBBB.woff2) format('woff2'); }\\n";
      globalThis.fetch = async url => {
        if (String(url).startsWith('https://fonts.googleapis.com/')) return new Response(css, { status: 200 });
        const name = String(url).split('/').pop();
        const answer = answers[name];
        if (!answer) throw new Error('unexpected fetch ' + url);
        return new Response(answer.body, { status: answer.status, headers: { 'content-type': answer.type || 'font/woff2' } });
      };
    `);
    const runFonts = (root, answers) => runNode(['-r', preload, path.join(root, 'scripts', 'download-fonts.js')], { FONT_ANSWERS: JSON.stringify(answers) });
    const fontsDir = root => path.join(root, 'assets', 'fonts');

    const http404 = setup('fonts-404');
    const r404 = runFonts(http404, { 'AAAA.woff2': { status: 200, body: woff2 }, 'BBBB.woff2': { status: 404, body: '<html><body>404 Not Found</body></html>', type: 'text/html' } });
    check('download-fonts fails on a font that answers HTTP 404',
      r404.status !== 0, `exit=${r404.status}\nstdout=${r404.stdout}`);
    check('download-fonts never saves the 404 page as a .woff2',
      !fs.existsSync(path.join(fontsDir(http404), 'inter-02-BBBB.woff2')), fs.readdirSync(fontsDir(http404)).join(', '));
    check('download-fonts leaves the old assets/fonts.css in place when a font fails',
      fs.readFileSync(path.join(http404, 'assets', 'fonts.css'), 'utf8') === 'OLD FONTS CSS\n');
    check('download-fonts writes no new font file at all when one of them fails (fonts.css and files stay consistent)',
      !fs.existsSync(path.join(fontsDir(http404), 'inter-01-AAAA.woff2')), fs.readdirSync(fontsDir(http404)).join(', '));

    const portal = setup('fonts-portal');
    const rPortal = runFonts(portal, { 'AAAA.woff2': { status: 200, body: woff2 }, 'BBBB.woff2': { status: 200, body: '<html>Please sign in to the Wi-Fi</html>', type: 'text/html' } });
    check('download-fonts refuses a 200 answer whose body is not a woff2 font (proxy or captive portal)',
      rPortal.status !== 0 && !fs.existsSync(path.join(fontsDir(portal), 'inter-02-BBBB.woff2')) &&
        fs.readFileSync(path.join(portal, 'assets', 'fonts.css'), 'utf8') === 'OLD FONTS CSS\n',
      `exit=${rPortal.status}\nfiles=${fs.readdirSync(fontsDir(portal)).join(', ')}`);

    const ok = setup('fonts-ok');
    const rOk = runFonts(ok, { 'AAAA.woff2': { status: 200, body: woff2 }, 'BBBB.woff2': { status: 200, body: woff2 } });
    const css = fs.readFileSync(path.join(ok, 'assets', 'fonts.css'), 'utf8');
    check('download-fonts still writes every font and the local fonts.css when all downloads succeed',
      rOk.status === 0 && fs.existsSync(path.join(fontsDir(ok), 'inter-01-AAAA.woff2')) && fs.existsSync(path.join(fontsDir(ok), 'inter-02-BBBB.woff2')) &&
        css.includes('url(fonts/inter-01-AAAA.woff2)') && css.includes('url(fonts/inter-02-BBBB.woff2)') && !css.includes('gstatic') &&
        css.includes("font-family: 'IBM Plex Sans Arabic'"),
      `exit=${rOk.status}\nstderr=${rOk.stderr}\ncss=${css}`);
  }

  // ---------------------------------------------------------------- sync-www: removed assets
  {
    const root = tree('sync');
    write(path.join(root, 'scripts', 'sync-www.js'), fs.readFileSync(path.join(REPO, 'scripts', 'sync-www.js')));
    write(path.join(root, 'scripts', 'lib', 'bundle-manifest.js'), fs.readFileSync(path.join(REPO, 'scripts', 'lib', 'bundle-manifest.js')));
    write(path.join(root, 'src', 'manifest.json'), JSON.stringify({ files: ['a.js'], lazy: { 'extra.js': ['b.js'] } }));
    for (const name of ['index.html', 'script.js', 'extra.js', 'style.css']) write(path.join(root, name), `/* ${name} */`);
    write(path.join(root, 'assets', 'fonts', 'old-font-1234.woff2'), 'wOF2old');
    write(path.join(root, 'assets', 'icons', 'kept.png'), 'png');
    write(path.join(root, 'www', 'not-an-asset.txt'), 'www root file the sync does not own');
    const sync = () => runNode([path.join(root, 'scripts', 'sync-www.js')]);
    const first = sync();
    check('sync-www first run copies every asset', first.status === 0 && fs.existsSync(path.join(root, 'www', 'assets', 'fonts', 'old-font-1234.woff2')), first.stderr);

    fs.unlinkSync(path.join(root, 'assets', 'fonts', 'old-font-1234.woff2'));
    write(path.join(root, 'assets', 'fonts', 'new-font-5678.woff2'), 'wOF2new');
    fs.rmSync(path.join(root, 'assets', 'icons'), { recursive: true });
    const second = sync();
    const wwwFonts = fs.readdirSync(path.join(root, 'www', 'assets', 'fonts')).sort();
    check('sync-www removes a www/assets file whose source was deleted (and copies the new one)',
      second.status === 0 && wwwFonts.join(',') === 'new-font-5678.woff2', `exit=${second.status}\nwww/assets/fonts=${wwwFonts.join(', ')}\nstdout=${second.stdout}`);
    check('sync-www removes a www/assets folder whose source folder was deleted',
      !fs.existsSync(path.join(root, 'www', 'assets', 'icons')), second.stdout);
    check('sync-www says what it removed and does not claim www/ was already up to date',
      /removed\s+www\/assets\/fonts\/old-font-1234\.woff2/.test(second.stdout) && !/already up to date/.test(second.stdout), second.stdout);
    check('sync-www leaves www/ files outside the mirrored asset folders alone',
      fs.existsSync(path.join(root, 'www', 'not-an-asset.txt')) && fs.existsSync(path.join(root, 'www', 'index.html')));
    const third = sync();
    check('sync-www run again reports www/ up to date', third.status === 0 && /already up to date/.test(third.stdout), third.stdout);
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nrelease scripts: all checks passed');
