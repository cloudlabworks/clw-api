#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirManifest, parseVersionId } from './release-evidence.mjs';

process.umask(0o077);
const [mode, commit, ci, security, active, wranglerArg] = process.argv.slice(2);
assert.ok(['verify', 'preflight', 'release'].includes(mode), 'mode: verify, preflight or release');
const home = fileURLToPath(new URL('.', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'clw-api-release-'));
console.log('Private receipt:', work);
const bundle = join(work, 'bundle');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function attest(out) {
  execFileSync('python3', [join(home, 'verify-recovery-ci.py'), commit, ci, security, out],
    {stdio:'inherit', timeout:300000});
  return JSON.parse(readFileSync(join(out, 'manifest.json')));
}
const evidence = attest(bundle);
if (mode === 'verify') process.exit(0);
assert.match(active ?? '', /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const worker = 'clw-api-recovery-stage';
const host = 'api.cloudlabworks.dev';
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
assert.match(account ?? '', /^[0-9a-f]{32}$/, 'set the reviewed Cloudflare account ID');
const cli = (args) => execFileSync(resolve(wranglerArg), args, {
  cwd:work, env:{...process.env, WRANGLER_SEND_METRICS:'false'}, encoding:'utf-8',
  stdio:['ignore','pipe','pipe'], timeout:240000, maxBuffer:4_000_000,
});
assert.equal(cli(['--version']).trim().split(/\s+/).at(-1), evidence.wrangler, 'wrong Wrangler version');
const {token} = JSON.parse(cli(['auth','token','--json']));
assert.ok(typeof token === 'string' && token.length > 0, 'missing Wrangler authentication');
const endpoint = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers';
const script = '/scripts/' + worker;
async function read(path, parse) {
  for (let i=0; i<3; i++) {
    try {
      const r = await fetch(endpoint + path, {headers:{authorization:'Bearer ' + token},
        redirect:'error', signal:AbortSignal.timeout(20000)});
      if (r.status === 429 || r.status >= 500) throw new Error('transient Cloudflare read');
      assert.ok(r.ok, 'Cloudflare read refused: ' + r.status);
      return await parse(r);
    } catch (e) {
      if (e instanceof assert.AssertionError || i===2) throw e;
      await new Promise(r => setTimeout(r, (i+1)*1000));
    }
  }
}
const json = path => read(path, async r => {
  const doc = await r.json();
  assert.equal(doc.success, true);
  return doc.result;
});
const domains = async () => {
  const records = (await json('/domains')).filter(d => d.hostname === host);
  assert.equal(records.length, 1);
  assert.equal(records[0].service, worker);
  return records[0];
};
const deployment = async () => {
  const {deployments} = await json(script + '/deployments');
  const {id, versions} = deployments[0];
  assert.equal(versions.length, 1);
  assert.equal(versions[0].percentage, 100);
  return {id, version:versions[0].version_id};
};
const version = id => json(script + '/versions/' + id);
const latest = async () => (await json(script + '/versions?per_page=2')).items[0].id;
const settings = async () => {
  const {annotations, ...rest} = await json(script + '/settings');
  return rest;
};
const subdomain = () => json(script + '/subdomain');
const modules = evidence.content.files.filter(f => f.path === 'index.js' || f.path.endsWith('.wasm') && !f.path.startsWith('assets/'));
const manifest = dirManifest(bundle).files.filter(f => f.path !== 'manifest.json');
assert.deepEqual(manifest, evidence.content.files);
async function verifyBytes(id) {
  assert.equal(await latest(), id);
  const data = Array.from((await read(script+'/content/v2', r => r.formData())).entries());
  assert.equal(data.length, modules.length);
  for (const f of modules) {
    const matches = data.filter(([name]) => name === f.path);
    assert.equal(matches.length, 1, 'unexpected remote module set');
    const part = matches[0][1];
    assert.equal(sha(typeof part==='string' ? Buffer.from(part) : Buffer.from(await part.arrayBuffer())), f.sha256);
  }
  assert.equal(await latest(), id);
}
async function smoke(checkAssets) {
  for (const path of ['/healthz','/openapi.json', '/']) {
    const r = await fetch('https://' + host + path, {redirect:'error', signal:AbortSignal.timeout(15000)});
    assert.equal(r.status, 200, path);
    if (path !== '/') assert.match(r.headers.get('content-type') ?? '', /json/);
  }
  if (checkAssets) {
    for (const f of evidence.content.files.filter(f => f.path.startsWith('assets/assets/'))) {
      const r = await fetch('https://' + host + '/' + f.path.slice('assets/'.length),
        {redirect:'error', signal:AbortSignal.timeout(15000)});
      assert.equal(r.status, 200, f.path);
      assert.equal(sha(Buffer.from(await r.arrayBuffer())), f.sha256, f.path);
    }
  }
}
const baseline = await deployment();
assert.equal(baseline.version, active);
const route = await domains();
const prior = await version(active);
assert.ok(prior.resources.script.etag, 'missing rollback identity');
const configBefore = await settings();
const previews = await subdomain();
assert.deepEqual(previews, {enabled:false,previews_enabled:false});
await smoke(false);
writeFileSync(join(work,'before.json'), JSON.stringify({baseline, etag:prior.resources.script.etag, route, previews}));
if (mode === 'preflight') process.exit(0);
const config = join(bundle, 'wrangler.json');
assert.deepEqual(await deployment(), baseline);
const description = 'GitHub build ' + ci + ', Security ' + security + ', ' + commit;
const uploaded = cli(['versions','upload','--config',config,'--no-bundle',
  '--tag','ci-' + commit.slice(0,12) + '-' + evidence.content.digest.slice(0,12), '--message',description]);
writeFileSync(join(work,'upload.log'),uploaded);
const candidate = parseVersionId(uploaded);
const staged = await version(candidate);
assert.ok(staged.resources.script.etag);
assert.deepEqual(staged.resources.script_runtime, prior.resources.script_runtime);
const bindings = v => v.resources.bindings.slice().sort((a,b)=>a.name.localeCompare(b.name));
assert.deepEqual(bindings(staged), bindings(prior));
await verifyBytes(candidate);
assert.deepEqual(await settings(), configBefore);
assert.deepEqual(await domains(), route);
assert.deepEqual(attest(join(work,'promotion-ci')), evidence);
await verifyBytes(candidate);
assert.deepEqual(await deployment(), baseline, 'unrelated change moved live traffic');
const promote = (id, message) => cli(['versions','deploy',id+'@100%','--config',config,'--yes','--message',message]);
try {
  writeFileSync(join(work,'promotion.log'), promote(candidate, description));
  assert.equal((await deployment()).version,candidate);
  await verifyBytes(candidate);
  assert.deepEqual(await settings(),configBefore);
  assert.deepEqual(await domains(),route);
  assert.deepEqual(await subdomain(),previews);
  await smoke(true);
  assert.equal((await deployment()).version,candidate);
  assert.equal((await version(active)).resources.script.etag,prior.resources.script.etag);
  writeFileSync(join(work,'verified.json'), JSON.stringify({commit,ci,security,candidate,rollback:active,digest:evidence.content.digest}));
  console.log('Verified live API Worker:', candidate, 'rollback:', active);
} catch (e) {
  if ((await deployment()).version === candidate) {
    writeFileSync(join(work,'rollback.log'),promote(active,'Restore API baseline after gate failure'));
    assert.equal((await deployment()).version,active);
    await smoke(false);
    console.error('Restored and smoke-checked the prior active Worker.');
  }
  throw e;
}
