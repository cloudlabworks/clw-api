// Static assets can reach a serving location just after the deployment changes.
// Only a known prior homepage or a temporary 404 on a hashed path is retryable.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function verifyStatic(files, priorHome, read, wait = pause) {
  const home = files.find(f => f.path === 'assets/index.html');
  const assets = files.filter(f => f.path.startsWith('assets/assets/'));
  assert.ok(home && assets.length, 'missing explorer manifest entries');
  for (const delay of [0, 1000, 2000, 4000, 8000]) {
    if (delay) await wait(delay);
    let pending = '';
    for (const file of [home, ...assets]) {
      const path = file === home ? '/' : '/' + file.path.slice('assets/'.length);
      const res = await read(path);
      if (res.status === 404 && file !== home) {
        await res.body?.cancel();
        pending = path;
        break;
      }
      assert.equal(res.status, 200, path);
      const actual = digest(Buffer.from(await res.arrayBuffer()));
      if (file === home && actual === priorHome && actual !== file.sha256) {
        pending = path;
        break;
      }
      assert.equal(actual, file.sha256, path);
    }
    // Every result in this pass must match the same release manifest.
    if (!pending) return;
    if (delay === 8000) throw Error('Static deployment did not converge at ' + pending);
  }
}
