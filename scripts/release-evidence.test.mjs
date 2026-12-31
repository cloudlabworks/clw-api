// node --test scripts/release-evidence.test.mjs
// Builds throwaway git repos in a temp dir; no network, no Cloudflare account.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { annotations, check, dirManifest, main, parseVersionId, record, SCHEMA } from "./release-evidence.mjs";

const VID = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
const OTHER = "11111111-2222-4333-8444-555555555555";
// Isolated from the user's git config (no signing, no hooks dir, fixed identity).
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();

function put(root, path, text) {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "clw-rel-"));
  git(root, "init", "-q", "-b", "main");
  put(root, "worker/wrangler.jsonc", '{\n  // c\n  "name": "clw-api",\n  "main": "src/index.ts"\n}\n');
  put(root, "worker/package-lock.json", '{"lockfileVersion":3,"packages":{"node_modules/hono":{"version":"4.13.23"}}}\n');
  put(root, "worker/package.json", "{}\n");
  put(root, "app/package-lock.json", "{}\n");
  put(root, "app/package.json", "{}\n");
  put(root, "Cargo.lock", "version = 4\n");
  put(root, "Cargo.toml", "[workspace]\n");
  put(root, "crates/receipt-check/Cargo.toml", 'wasm-bindgen = "=0.2.130"\n');
  put(root, "openapi/openapi.yaml", "openapi: 3.1.0\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  const out = mkdtempSync(join(tmpdir(), "clw-rel-out-"));
  put(out, "bundle/index.js", "export default {}\n");
  put(out, "bundle/receipt_check_bg.wasm", "\0asm");
  put(out, "deploy.log", `Total Upload: 120 KiB\nUploaded clw-api (3.1 sec)\nDeployed clw-api triggers\n  api.cloudlabworks.dev (custom domain)\nCurrent Version ID: ${VID}\n`);
  return { root, out, cleanup: () => (rmSync(root, { recursive: true, force: true }), rmSync(out, { recursive: true, force: true })) };
}

const remote = (ev, over = {}) => ({
  versionView: { id: ev.upload.version_id, annotations: { "workers/tag": ev.upload.expected_annotations.tag, "workers/message": ev.upload.expected_annotations.message, "workers/triggered_by": "upload" } },
  deploymentStatus: { id: "d1", versions: [{ version_id: ev.upload.version_id, percentage: 100 }] },
  ...over,
});

test("parseVersionId takes exactly one id", () => {
  assert.equal(parseVersionId(`x\nCurrent Version ID: ${VID.toUpperCase()}\n`), VID);
  assert.equal(parseVersionId(`Worker Version ID: ${VID}\nCurrent Version ID: ${VID}`), VID);
  assert.throws(() => parseVersionId("Uploaded clw-api"), /no 'Current Version ID/);
  assert.throws(() => parseVersionId(`Current Version ID: ${VID}\nCurrent Version ID: ${OTHER}`), /several/);
});

test("annotations are derived from the full commit and fit a wrangler tag", () => {
  const a = annotations("0123456789abcdef0123456789abcdef01234567");
  assert.deepEqual(a, { tag: "git-0123456789ab", message: "clw-api 0123456789abcdef0123456789abcdef01234567" });
  assert.ok(a.tag.length <= 25);
  assert.throws(() => annotations("0123456"));
});

test("dirManifest is order independent and content sensitive", () => {
  const { out, cleanup } = fixture();
  try {
    const a = dirManifest(join(out, "bundle"));
    assert.equal(a.files.length, 2);
    writeFileSync(join(out, "bundle/index.js"), "export default {x:1}\n");
    assert.notEqual(dirManifest(join(out, "bundle")).digest, a.digest);
  } finally {
    cleanup();
  }
});

test("record then check: PROVEN only with both Cloudflare records matching", () => {
  const { root, out, cleanup } = fixture();
  try {
    const ev = record({ root, deployLog: join(out, "deploy.log"), bundleDir: join(out, "bundle"), assetsDir: join(out, "bundle") });
    assert.equal(ev.schema, SCHEMA);
    assert.equal(ev.source.commit, git(root, "rev-parse", "HEAD"));
    assert.equal(ev.upload.version_id, VID);
    assert.match(ev.inputs["worker/package-lock.json"], /^[0-9a-f]{64}$/);

    const local = check({ root, evidence: ev, bundleDir: join(out, "bundle") });
    assert.equal(local.verdict, "UNPROVEN", "local facts alone must not prove the deployment");

    const r = remote(ev);
    assert.equal(check({ root, evidence: ev, versionView: r.versionView }).verdict, "UNPROVEN");
    const ok = check({ root, evidence: ev, ...r, bundleDir: join(out, "bundle"), requireHead: true });
    assert.deepEqual(ok.problems, []);
    assert.equal(ok.verdict, "PROVEN");
    // wrapped API shape
    assert.equal(check({ root, evidence: ev, versionView: { result: r.versionView }, deploymentStatus: { result: r.deploymentStatus } }).verdict, "PROVEN");
  } finally {
    cleanup();
  }
});

test("check FAILs on every kind of mismatch", () => {
  const { root, out, cleanup } = fixture();
  try {
    const ev = record({ root, deployLog: join(out, "deploy.log"), bundleDir: join(out, "bundle") });
    const r = remote(ev);
    const fails = (args, re) => {
      const res = check({ root, evidence: ev, ...r, ...args });
      assert.equal(res.verdict, "FAIL", JSON.stringify(res));
      assert.ok(res.problems.some((p) => re.test(p)), res.problems.join("; "));
    };
    fails({ deploymentStatus: { versions: [{ version_id: OTHER, percentage: 100 }] } }, /does not serve/);
    fails({ deploymentStatus: { versions: [{ version_id: VID, percentage: 10 }, { version_id: OTHER, percentage: 90 }] } }, /10% of traffic/);
    fails({ versionView: { ...r.versionView, id: OTHER } }, /version view id/);
    fails({ versionView: { id: VID, annotations: { "workers/tag": "git-000000000000" } } }, /version tag/);
    fails({ evidence: { ...ev, inputs: { ...ev.inputs, "worker/package-lock.json": "0".repeat(64) } } }, /package-lock\.json hash differs/);
    fails({ evidence: { ...ev, source: { ...ev.source, commit: "f".repeat(40) } } }, /not in this repository/);
    fails({ evidence: { ...ev, upload: null } }, /no uploaded version id/);

    writeFileSync(join(out, "bundle/index.js"), "tampered\n");
    fails({ bundleDir: join(out, "bundle") }, /bundle digest/);

    put(root, "README.md", "x\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "later");
    fails({ requireHead: true }, /HEAD is/);
    // without --require-head an older commit still checks out (deploy of a past release)
    assert.equal(check({ root, evidence: ev, ...r }).verdict, "PROVEN");
  } finally {
    cleanup();
  }
});

test("record refuses a dirty tree unless --allow-dirty, and check rejects dirty evidence", () => {
  const { root, out, cleanup } = fixture();
  try {
    put(root, "worker/src/new.ts", "x\n");
    assert.throws(() => record({ root, deployLog: join(out, "deploy.log") }), /not clean/);
    const ev = record({ root, deployLog: join(out, "deploy.log"), allowDirty: true });
    assert.equal(ev.source.clean, false);
    const res = check({ root, evidence: ev, ...remote(ev) });
    assert.equal(res.verdict, "FAIL");
    assert.ok(res.problems.some((p) => /dirty/.test(p)));
  } finally {
    cleanup();
  }
});

test("CLI exit codes: 0 proven, 3 unproven, 1 fail, 2 usage", () => {
  const { root, out, cleanup } = fixture();
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    const evPath = join(out, "ev.json");
    assert.equal(main(["record", "--deploy-log", join(out, "deploy.log"), "--bundle-dir", join(out, "bundle"), "--out", evPath], { root }), 0);
    assert.equal(main(["check", "--evidence", evPath], { root }), 3);
    const ev = JSON.parse(execFileSync("cat", [evPath], { encoding: "utf8" }));
    const r = remote(ev);
    writeFileSync(join(out, "vv.json"), JSON.stringify(r.versionView));
    writeFileSync(join(out, "ds.json"), JSON.stringify(r.deploymentStatus));
    writeFileSync(join(out, "ds-bad.json"), JSON.stringify({ versions: [{ version_id: OTHER, percentage: 100 }] }));
    const base = ["check", "--evidence", evPath, "--version-view", join(out, "vv.json")];
    assert.equal(main([...base, "--deployment-status", join(out, "ds.json")], { root }), 0);
    assert.equal(main([...base, "--deployment-status", join(out, "ds-bad.json")], { root }), 1);
    assert.equal(main(["check"], { root }), 2);
    assert.equal(main(["bogus"], { root }), 2);
    assert.equal(main(["annotations"], { root }), 0);
  } finally {
    console.log = log;
    console.error = err;
    cleanup();
  }
});
import { digest, verifyStatic } from "./verify-static.mjs";

const files = [
  { path: "assets/index.html", sha256: digest("new") },
  { path: "assets/assets/index-a.css", sha256: digest("a") },
  { path: "assets/assets/index-b.js", sha256: digest("b") },
];
const sample = path => new Response(path === "/" ? "new" : path.endsWith(".css") ? "a" : "b");
test("static verification waits for the prior root and late CSS, then checks the entire revision", async () => {
  const waits = [];
  const seen = [];
  await verifyStatic(files, digest("old"), async path => {
    seen.push(path);
    if (!waits.length) return new Response("old");
    if (waits.length === 1 && path.endsWith(".css")) return new Response("", { status: 404 });
    return sample(path);
  }, async ms => waits.push(ms));
  assert.deepEqual(waits, [1000, 2000]);
  assert.deepEqual(seen.slice(-3), ["/", "/assets/index-a.css", "/assets/index-b.js"]);
});
test("persistent static 404s fail after a bounded wait", async () => {
  const waits = [];
  await assert.rejects(verifyStatic(files, digest("old"), async path =>
    path.endsWith(".js") ? new Response("", { status: 404 }) : sample(path),
    async ms => waits.push(ms)), /did not converge/);
  assert.deepEqual(waits, [1000, 2000, 4000, 8000]);
});
test("mismatched bytes, unexpected HTML and server errors fail without a retry", async () => {
  for (const broken of ["/", "/assets/index-a.css", "/assets/index-b.js"]) {
    for (const status of [200, 500]) {
      const waits = [];
      await assert.rejects(verifyStatic(files, digest("old"), async path =>
        path === broken ? new Response("unknown", { status }) : sample(path),
        async ms => waits.push(ms)), { name: "AssertionError" });
      assert.deepEqual(waits, []);
    }
  }
});
