#!/usr/bin/env node
// Release evidence for the clw-api Worker: ties a git commit, its dependency lockfiles and the
// locally built bundle to the Worker version id that `wrangler deploy` uploaded.
//
// A local checkout or a local build does not prove what is deployed. This tool keeps the two
// apart: `record` writes what was built and what wrangler said it uploaded; `check` re-derives
// the source facts from git and, only when given Cloudflare's own view of the Worker (saved
// output of `wrangler versions view --json` / `wrangler deployments status --json`), says
// whether the live deployment is that version. Without those files the verdict is UNPROVEN.
//
// Node built-ins only. No network calls; it reads files and runs `git` locally.
//
//   node scripts/release-evidence.mjs annotations
//   node scripts/release-evidence.mjs record --deploy-log deploy.log --bundle-dir DIR \
//        --assets-dir app/dist --out release-evidence.json
//   node scripts/release-evidence.mjs check --evidence release-evidence.json \
//        [--version-view version.json] [--deployment-status status.json] [--bundle-dir DIR]
//
// Exit codes: 0 ok (check: PROVEN), 1 failure/mismatch, 2 usage error, 3 check: UNPROVEN.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA = "clw-api.release-evidence/v1";
export const WORKER_NAME = "clw-api";

// Files whose content decides what gets built and shipped. Hashed from the git commit,
// not the working tree, so `check` proves what the commit contains.
export const INPUT_FILES = [
  "Cargo.lock",
  "Cargo.toml",
  "crates/receipt-check/Cargo.toml",
  "app/package-lock.json",
  "app/package.json",
  "worker/package-lock.json",
  "worker/package.json",
  "worker/wrangler.jsonc",
  "openapi/openapi.yaml",
];

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

export class EvidenceError extends Error {}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function git(root, args, opts = {}) {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: opts.encoding === null ? undefined : "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** Tag/message to pass to `wrangler deploy` so Cloudflare's version record names the commit. */
export function annotations(commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new EvidenceError(`not a full commit sha: ${commit}`);
  return { tag: `git-${commit.slice(0, 12)}`, message: `clw-api ${commit}` };
}

/** Version id wrangler printed after uploading. Refuses zero or several distinct ids. */
export function parseVersionId(log) {
  const re = new RegExp(`(?:Current|Worker) Version ID:\\s*(${UUID})`, "gi");
  const ids = new Set([...log.matchAll(re)].map((m) => m[1].toLowerCase()));
  if (ids.size === 0) throw new EvidenceError("no 'Current Version ID: <uuid>' line in the deploy log");
  if (ids.size > 1) throw new EvidenceError(`deploy log names several version ids: ${[...ids].join(", ")}`);
  return [...ids][0];
}

/** Sorted per-file sha256 list and a digest over it. Order and path separators are normalised. */
export function dirManifest(dir) {
  const abs = resolve(dir);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new EvidenceError(`not a directory: ${dir}`);
  const files = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) files.push({ path: relative(abs, p).split(sep).join("/"), sha256: sha256(readFileSync(p)) });
    }
  };
  walk(abs);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.length === 0) throw new EvidenceError(`empty directory: ${dir}`);
  const digest = sha256(files.map((f) => `${f.sha256}  ${f.path}\n`).join(""));
  return { digest, files };
}

export function sourceFacts(root, commit = "HEAD") {
  const sha = git(root, ["rev-parse", "--verify", `${commit}^{commit}`]).trim();
  const tree = git(root, ["rev-parse", `${sha}^{tree}`]).trim();
  const inputs = {};
  for (const path of INPUT_FILES) {
    try {
      inputs[path] = sha256(git(root, ["show", `${sha}:${path}`], { encoding: null }));
    } catch {
      inputs[path] = null; // absent at this commit
    }
  }
  return { commit: sha, tree, inputs };
}

function dirtyPaths(root) {
  return git(root, ["status", "--porcelain", "--untracked-files=normal"]).split("\n").filter(Boolean);
}

function workerName(root) {
  const text = readFileSync(join(root, "worker/wrangler.jsonc"), "utf8");
  const m = text.match(/"name"\s*:\s*"([^"]+)"/);
  return m ? m[1] : null;
}

export function record({ root, deployLog, bundleDir, assetsDir, allowDirty = false, now = new Date() }) {
  const dirty = dirtyPaths(root);
  if (dirty.length && !allowDirty) {
    throw new EvidenceError(`working tree is not clean; commit or remove:\n  ${dirty.join("\n  ")}`);
  }
  const src = sourceFacts(root);
  const name = workerName(root);
  if (name !== WORKER_NAME) throw new EvidenceError(`worker/wrangler.jsonc name is ${name}, expected ${WORKER_NAME}`);
  const log = deployLog ? readFileSync(deployLog, "utf8") : null;
  return {
    schema: SCHEMA,
    worker: name,
    recorded_at: now.toISOString(),
    source: { commit: src.commit, tree: src.tree, clean: dirty.length === 0 },
    inputs: src.inputs,
    build: {
      bundle: bundleDir ? dirManifest(bundleDir) : null,
      assets: assetsDir ? dirManifest(assetsDir) : null,
    },
    upload: log
      ? { version_id: parseVersionId(log), expected_annotations: annotations(src.commit), deploy_log_sha256: sha256(log) }
      : null,
  };
}

// Cloudflare's JSON is read defensively: `versions view --json` gives {id, annotations}, and
// `deployments status --json` gives {versions: [{version_id, percentage}]}. Either may be
// wrapped in {result: ...}.
const unwrap = (j) => (j && typeof j === "object" && j.result && typeof j.result === "object" ? j.result : j);

export function check({ root, evidence, versionView = null, deploymentStatus = null, bundleDir = null, requireHead = false }) {
  const problems = [];
  const notes = [];
  if (evidence?.schema !== SCHEMA) problems.push(`schema is ${evidence?.schema}, expected ${SCHEMA}`);
  if (evidence?.worker !== WORKER_NAME) problems.push(`worker is ${evidence?.worker}, expected ${WORKER_NAME}`);
  if (!evidence?.source?.clean) problems.push("evidence was recorded from a dirty working tree");

  // Source and dependencies: recompute from git, never trust the file.
  let src = null;
  try {
    src = sourceFacts(root, evidence.source.commit);
  } catch {
    problems.push(`commit ${evidence?.source?.commit} is not in this repository`);
  }
  if (src) {
    if (src.tree !== evidence.source.tree) problems.push(`tree mismatch: git ${src.tree}, evidence ${evidence.source.tree}`);
    for (const path of INPUT_FILES) {
      if ((evidence.inputs?.[path] ?? null) !== src.inputs[path]) problems.push(`input ${path} hash differs from commit`);
    }
    if (requireHead) {
      const head = git(root, ["rev-parse", "HEAD"]).trim();
      if (head !== src.commit) problems.push(`HEAD is ${head}, evidence commit is ${src.commit}`);
    }
  }

  if (bundleDir) {
    const now = dirManifest(bundleDir).digest;
    if (now !== evidence?.build?.bundle?.digest) problems.push(`bundle digest ${now} != evidence ${evidence?.build?.bundle?.digest}`);
  }

  const versionId = evidence?.upload?.version_id;
  if (!versionId) problems.push("evidence has no uploaded version id (record was run without --deploy-log)");

  // Deployed side: only Cloudflare's own records count.
  let remoteChecks = 0;
  if (versionView) {
    const v = unwrap(versionView);
    remoteChecks++;
    if (String(v?.id ?? "").toLowerCase() !== versionId) problems.push(`version view id ${v?.id} != evidence ${versionId}`);
    const ann = v?.annotations ?? {};
    const want = evidence?.upload?.expected_annotations ?? {};
    if (ann["workers/tag"] !== want.tag) problems.push(`version tag ${ann["workers/tag"]} != expected ${want.tag}`);
    if (ann["workers/message"] !== want.message) problems.push(`version message ${JSON.stringify(ann["workers/message"])} != expected ${JSON.stringify(want.message)}`);
  }
  if (deploymentStatus) {
    const d = unwrap(deploymentStatus);
    remoteChecks++;
    const versions = Array.isArray(d?.versions) ? d.versions : [];
    const live = versions.filter((x) => Number(x?.percentage) > 0);
    const ours = live.find((x) => String(x?.version_id ?? "").toLowerCase() === versionId);
    if (!ours) problems.push(`active deployment does not serve version ${versionId}`);
    else if (Number(ours.percentage) !== 100) problems.push(`version ${versionId} serves ${ours.percentage}% of traffic, not 100%`);
    if (live.length > 1) notes.push(`deployment splits traffic across ${live.length} versions`);
  }

  let verdict;
  if (problems.length) verdict = "FAIL";
  else if (!versionView || !deploymentStatus) {
    verdict = "UNPROVEN";
    notes.push(
      remoteChecks === 0
        ? "source and dependency facts match git, but nothing shows what Cloudflare serves; pass --version-view and --deployment-status"
        : "only one of --version-view / --deployment-status was given; both are needed to tie the live deployment to the commit",
    );
  } else verdict = "PROVEN";
  return { verdict, commit: evidence?.source?.commit ?? null, version_id: versionId ?? null, problems, notes };
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) out._.push(a);
    else if (["--allow-dirty", "--require-head", "--json"].includes(a)) out[a.slice(2)] = true;
    else {
      if (i + 1 >= argv.length) throw new EvidenceError(`${a} needs a value`);
      out[a.slice(2)] = argv[++i];
    }
  }
  return out;
}

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

export function main(argv, { root = resolve(fileURLToPath(import.meta.url), "../..") } = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const cmd = args._[0];
  try {
    if (cmd === "annotations") {
      const a = annotations(sourceFacts(root).commit);
      if (dirtyPaths(root).length) console.error("warning: working tree is not clean");
      console.log(args.json ? JSON.stringify(a) : `--tag ${a.tag} --message "${a.message}"`);
      return 0;
    }
    if (cmd === "record") {
      const ev = record({
        root,
        deployLog: args["deploy-log"],
        bundleDir: args["bundle-dir"],
        assetsDir: args["assets-dir"],
        allowDirty: !!args["allow-dirty"],
      });
      const text = JSON.stringify(ev, null, 2) + "\n";
      if (args.out) writeFileSync(args.out, text);
      else process.stdout.write(text);
      console.error(`recorded commit ${ev.source.commit} -> version ${ev.upload?.version_id ?? "(none: no --deploy-log)"}`);
      return 0;
    }
    if (cmd === "check") {
      if (!args.evidence) {
        console.error("check needs --evidence FILE");
        return 2;
      }
      const r = check({
        root,
        evidence: readJson(args.evidence),
        versionView: args["version-view"] ? readJson(args["version-view"]) : null,
        deploymentStatus: args["deployment-status"] ? readJson(args["deployment-status"]) : null,
        bundleDir: args["bundle-dir"] ?? null,
        requireHead: !!args["require-head"],
      });
      if (args.json) console.log(JSON.stringify(r, null, 2));
      else {
        console.log(`${r.verdict}: commit ${r.commit} version ${r.version_id}`);
        for (const p of r.problems) console.log(`  problem: ${p}`);
        for (const n of r.notes) console.log(`  note: ${n}`);
      }
      return r.verdict === "PROVEN" ? 0 : r.verdict === "UNPROVEN" ? 3 : 1;
    }
    console.error("usage: release-evidence.mjs annotations | record [...] | check --evidence FILE [...]");
    return 2;
  } catch (e) {
    console.error(e instanceof EvidenceError ? e.message : String(e?.stack ?? e));
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
