"""Download the exact tested release bundle from successful current-main CI."""
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import zipfile

REPO = 'cloudlabworks/clw-api'


def require(condition, reason):
    if not condition:
        raise SystemExit(f'Refused: {reason}')


def api(path):
    return subprocess.check_output(['gh', 'api', f'repos/{REPO}/{path}'], timeout=90)


def get(path):
    return json.loads(api(path))


def verify(commit, ci_id, security_id, out):
    require(re.fullmatch(r'[0-9a-f]{40}', commit), 'invalid commit')
    require(all(re.fullmatch(r'[0-9]+', n) for n in (ci_id, security_id)), 'invalid run ID')
    require(get('branches/main')['commit']['sha'] == commit, 'commit is not current main')
    for ident, file, required in (
        (ci_id, 'ci.yml', {'Rust, Wasm, Worker, app, OpenAPI'}),
        (security_id, 'security.yml', {'CodeQL (javascript-typescript)', 'CodeQL (rust)',
                                       'OSV-Scanner / osv-scan', 'gitleaks'}),
    ):
        run = get(f'actions/runs/{ident}')
        require(run['workflow_id'] == get(f'actions/workflows/{file}')['id']
                and run['path'] == f'.github/workflows/{file}'
                and run['head_branch'] == 'main' and run['head_sha'] == commit
                and run['event'] == 'push' and run['conclusion'] == 'success'
                and run['status'] == 'completed'
                and run['head_repository']['full_name'] == REPO, f'wrong or unsuccessful {file} run')
        jobs = get(f'actions/runs/{ident}/attempts/{run["run_attempt"]}/jobs?per_page=100')['jobs']
        require(required <= {j['name'] for j in jobs if j['conclusion'] == 'success'},
                f'missing successful {file} jobs')
        if file == 'ci.yml':
            name = f'api-recovery-{commit}-{run["run_attempt"]}'
    artifacts = get(f'actions/runs/{ci_id}/artifacts?per_page=100')['artifacts']
    hits = [a for a in artifacts if a['name'] == name and not a['expired']]
    require(len(hits) == 1 and hits[0]['size_in_bytes'] < 32_000_000, 'missing or oversized artifact')
    raw = api(f'actions/artifacts/{hits[0]["id"]}/zip')
    require(hits[0]['digest'] == 'sha256:' + hashlib.sha256(raw).hexdigest(), 'archive digest mismatch')
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        entries = archive.infolist()
        names = [e.filename for e in entries]
        require(len(names) == len(set(names)) and sum(e.file_size for e in entries) < 64_000_000,
                'duplicate paths or oversized extracted bundle')
        require(all(not e.is_dir() and re.fullmatch(r'[a-zA-Z0-9_./-]+', e.filename)
                    and all(p not in ('', '.', '..') for p in e.filename.split('/')) for e in entries),
                'unsafe archive path')
        require('manifest.json' in names, 'missing manifest')
        manifest = json.loads(archive.read('manifest.json'))
        require(manifest['commit'] == commit, 'artifact commit mismatch')
        files = [{'path': n, 'sha256': hashlib.sha256(archive.read(n)).hexdigest()}
                 for n in sorted(set(names) - {'manifest.json'})]
        digest = hashlib.sha256(''.join(f'{f["sha256"]}  {f["path"]}\n' for f in files).encode()).hexdigest()
        require(manifest['content'] == {'files': files, 'digest': digest}, 'manifest mismatch')
        modules = sorted(n for n in names if not n.startswith('assets/') and
                         n not in ('manifest.json', 'wrangler.json'))
        require(len(modules) == 2 and 'modules/index.js' in modules and
                any(re.fullmatch(r'modules/[0-9a-f]+-receipt_check_bg\.wasm', m) for m in modules), 'unexpected modules')
        require('assets/index.html' in names, 'missing app')
        conf = json.loads(archive.read('wrangler.json'))
        require(conf['name'] == 'clw-api-recovery-stage' and conf['main'] == 'modules/index.js' and conf['base_dir'] == 'modules'
                and conf['routes'] == [] and conf['assets']['directory'] == 'assets'
                and conf['no_bundle'] is True and conf['workers_dev'] is False
                and conf['preview_urls'] is False, 'unexpected recovery target/config')
        require(get('branches/main')['commit']['sha'] == commit, 'main moved during verification')
        out.mkdir()
        for name in names:
            target = out.joinpath(*PurePosixPath(name).parts)
            target.parent.mkdir(exist_ok=True, parents=True)
            target.write_bytes(archive.read(name))
        print(digest)


if __name__ == '__main__':
    require(len(sys.argv) == 5, 'usage: verify-recovery-ci.py COMMIT CI_RUN SECURITY_RUN NEW_OUTPUT_DIR')
    verify(*sys.argv[1:4], Path(sys.argv[4]))
