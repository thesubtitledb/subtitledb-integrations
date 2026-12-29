/** What release.sh takes from outside this commit, with a stand-in for gh. */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// A process for each step, which is slow on Windows.
vi.setConfig({ testTimeout: 60_000 });

let top;
let signed;

/** The manifest of the newest release is `of`'s. */
function gh(tags, of) {
  writeFileSync(join(top, 'manifest'), JSON.stringify([{ versions: [{ version: of }] }]));
  writeFileSync(
    join(top, 'bin/gh'),
    `#!/usr/bin/env bash
case "$1 $2" in
  'release list') printf '%s\\n' ${tags.join(' ')} ;;
  'release download') while [ "$1" != --output ]; do shift; done; cp manifest "$2" ;;
  'release view') [ -f draft ] && echo true ;;
  'release delete') rm draft; echo delete >> did ;;
  'release create' | 'release upload' | 'release edit') echo "$2" >> did ;;
  'attestation verify') echo "$*" > asked; exit ${signed ? 0 : 1} ;;
esac
`,
    { mode: 0o755 },
  );
}

const release = (args, env = {}) =>
  spawnSync('bash', ['scripts/release.sh', ...args], {
    cwd: top,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: join(top, 'bin') + delimiter + process.env.PATH,
      GITHUB_REPOSITORY: 'o/r',
      ...env,
    },
  });

beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), 'release-'));
  signed = true;
  for (const d of ['bin', 'scripts', 'release/a-v1']) mkdirSync(join(top, d), { recursive: true });
  cpSync(join(import.meta.dirname, 'release.sh'), join(top, 'scripts/release.sh'));
  writeFileSync(join(top, 'release/a-v1/file'), 'built');
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

it('takes the earlier Jellyfin versions from the newest release that ci.yml built on main', () => {
  gh(['jellyfin-v0.5.9', 'jellyfin-v0.5.10', 'jellyfin-v99-x', 'emby-v1.0.0'], '0.5.10');
  const r = release(['earlier', 'out.json']);
  expect(r.status, r.stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(top, 'out.json'), 'utf8'))[0].versions[0].version).toBe(
    '0.5.10',
  );
  expect(readFileSync(join(top, 'asked'), 'utf8').trim()).toBe(
    'attestation verify out.json --repo o/r --signer-workflow o/r/.github/workflows/ci.yml ' +
      '--source-ref refs/heads/main --deny-self-hosted-runners',
  );
});

it('takes no manifest that is not signed, or that is of another version', () => {
  signed = false;
  gh(['jellyfin-v0.5.9'], '0.5.9');
  expect(release(['earlier', 'out.json']).status).not.toBe(0);
  signed = true;
  gh(['jellyfin-v0.5.9'], '0.5.8');
  expect(release(['earlier', 'out.json']).stderr).toContain('holds the manifest of 0.5.8');
});

it('has no earlier versions before the first release', () => {
  gh(['emby-v1.0.0'], '0.5.9');
  expect(release(['earlier', 'out.json']).status).toBe(0);
  expect(existsSync(join(top, 'out.json'))).toBe(false);
});

it('publishes the files the build job made, and no others', () => {
  const DIGEST = release(['digest']).stdout.trim();
  expect(DIGEST).toMatch(/^[0-9a-f]{64}$/);
  expect(release(['check'], { DIGEST }).status).toBe(0);
  writeFileSync(join(top, 'release/a-v1/more'), '');
  expect(release(['check'], { DIGEST }).status).toBe(1);
  rmSync(join(top, 'release/a-v1/more'));
  writeFileSync(join(top, 'release/a-v1/file'), 'other');
  expect(release(['check'], { DIGEST }).status).toBe(1);
  expect(release(['check'], { DIGEST: '' }).status).not.toBe(0);
});

it('makes a draft that is there already anew', () => {
  gh([], '');
  const env = { TAGS: 'a-v1', GITHUB_SHA: 'abc' };
  const did = () => readFileSync(join(top, 'did'), 'utf8').trim().split('\n');
  writeFileSync(join(top, 'draft'), '');
  const r = release(['publish'], env);
  expect(r.status, r.stderr).toBe(0);
  expect(did()).toEqual(['delete', 'create', 'edit']);
});

it('stops at a tag with no published release, also where that is a draft again', () => {
  gh([], '');
  writeFileSync(join(top, 'draft'), '');
  writeFileSync(join(top, 'release/a-v1/SHA256SUMS'), '');
  const git = (...args) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args], { cwd: top });
  git('init', '--quiet');
  git('commit', '--quiet', '--allow-empty', '--message', 'one');
  expect(release(['plan']).stdout).toContain('new: a-v1');
  git('tag', 'a-v1');
  const r = release(['plan']);
  expect(r.status).toBe(1);
  expect(r.stdout).toContain('the tag a-v1 exists with no published release');
});
