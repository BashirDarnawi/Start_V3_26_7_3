#!/usr/bin/env node
/**
 * Regression tests for the bugs found and fixed in the November 2026 bug hunt.
 *
 * Every file in scripts/bughunt/ is a standalone Node script that loads the
 * authoritative src/ files (or reads a stylesheet) and exits non-zero when a
 * check fails. Each one failed before its fix. Server-side regressions of the
 * same hunt are pytest modules: server/test_bug_hunt_*.py.
 *
 * Run: node scripts/test-bug-hunt.js
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = path.join(__dirname, 'bughunt');
const files = fs.readdirSync(DIR).filter(name => name.endsWith('.test.js')).sort();
if (!files.length) {
  console.error('No bug-hunt regression files found in scripts/bughunt/.');
  process.exit(1);
}
let failed = 0;
for (const name of files) {
  const result = spawnSync(process.execPath, [path.join(DIR, name)], { encoding: 'utf8' });
  if (result.status === 0) {
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}\n${result.stdout || ''}${result.stderr || ''}`);
  }
}
console.log(`${files.length - failed} of ${files.length} bug-hunt regression files passed.`);
process.exit(failed ? 1 : 0);
