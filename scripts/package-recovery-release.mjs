#!/usr/bin/env node
// Offline only. Package the tested checkout, never upload or change a route.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirManifest } from './release-evidence.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = resolve(process.argv[2] ?? '');
assert.equal(process.argv.length, 3, 'pass a new output directory');
const git = (...args) => execFileSync('git', ['-C', root, ...args], {encoding:'utf8'}).trim();
assert.equal(git('status', '--porcelain'), '', 'release source must be clean');
const commit = git('rev-parse', 'HEAD');
if (process.env.GITHUB_SHA) assert.equal(commit, process.env.GITHUB_SHA);
mkdirSync(out);
const bundled = join(out, 'bundle');
const worker = join(root, 'worker');
execFileSync(join(worker, 'node_modules/.bin/wrangler'), [
  'deploy', '--dry-run', '--outdir', bundled
], {cwd:worker, stdio:'inherit'});
const entries = readdirSync(bundled);
const wasm = entries.filter(n => /^[0-9a-f]+-receipt_check_bg\.wasm$/.test(n));
assert.equal(wasm.length, 1, 'expected exactly one receipt Wasm module');
assert.ok(entries.includes('index.js'), 'missing main module');
assert.ok(entries.every(n => ['index.js', 'index.js.map', 'README.md', ...wasm].includes(n)),
  'unexpected bundled files');
const release = join(out, 'release');
mkdirSync(release);
mkdirSync(join(release, 'modules'));
for (const name of ['index.js', ...wasm]) cpSync(join(bundled, name), join(release, 'modules', name));
cpSync(join(root, 'app/dist'), join(release, 'assets'), {recursive:true});
const conf = {
  name:'clw-api-recovery-stage', main:'modules/index.js', compatibility_date:'2026-10-01',
  workers_dev:false, preview_urls:false, send_metrics:false, routes:[],
  no_bundle:true, find_additional_modules:true, base_dir:'modules',
  rules:[{type:'CompiledWasm', globs:wasm, fallthrough:false}],
  assets:{directory:'assets',binding:'ASSETS',not_found_handling:'none'},
  ratelimits:[
    {name:'RL_READ',namespace_id:'4201',simple:{limit:60,period:60}},
    {name:'RL_CHECK',namespace_id:'4202',simple:{limit:20,period:60}}
  ]
};
assert.ok(readFileSync(join(release, 'modules', 'index.js'), 'utf8').includes(wasm[0]), 'Wasm import not found');
writeFileSync(join(release, 'wrangler.json'), JSON.stringify(conf, null, 2) + '\n');
writeFileSync(join(release, 'manifest.json'), JSON.stringify({
  commit, wrangler:JSON.parse(readFileSync(join(worker, 'node_modules/wrangler/package.json'))).version,
  content:dirManifest(release)
}, null, 2) + '\n');
