import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, rename } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import snapshot from '../src/data/releases/stable.json';
import bootstrap from './fixtures/bootstrap-stable.json';
import { previewSnapshot } from '../src/data/releases/preview';
import { eligiblePreview, validateReleaseMetadata } from '../src/lib/release-metadata';
import { getStableRelease, getPreviewRelease } from '../src/lib/release';
import { parseTag, compareTags } from '../src/lib/semver';
import { githubFacts, mergeManifest } from '../scripts/releases/contract';
import { GitHubClient } from '../scripts/releases/github';
import { atomicUpdates, resolve, serialize, serializePreview, synchronize } from '../scripts/releases/sync';
import { release, manifest, source } from './fixtures/release-source';

const stable = validateReleaseMetadata(bootstrap, 'stable');
function withBuilds(stableTag: string, previews: string[], builds: Record<string, number>) {
  const remote = source(previews.map(tag => release(tag)), release(stableTag));
  const load = remote.manifest;
  remote.manifest = async asset => {
    const data = await load(asset) as ReturnType<typeof manifest>;
    return { ...data, build: builds[data.tag] };
  };
  return remote;
}
describe('SemVer', () => {
  test('orders core versions, numeric and textual prereleases', () => {
    const tags = ['v0.2.0', 'v0.3.0-alpha.1', 'v0.3.0-beta.1', 'v0.3.0-beta.2', 'v0.3.0-beta.10', 'v0.3.0-rc.1', 'v0.3.0'];
    for (let i = 1; i < tags.length; i++) assert.ok(compareTags(tags[i - 1], tags[i]) < 0);
    assert.equal(compareTags('v0.3.0', 'v0.3.0'), 0);
    assert.ok(compareTags('v0.3.0-1', 'v0.3.0-alpha') < 0);
    assert.ok(compareTags('v0.3.0-beta', 'v0.3.0-beta.1') < 0);
    assert.ok(compareTags('v999999999999999999.0.0', 'v999999999999999998.0.0') > 0);
  });
  for (const tag of ['0.3.0', 'v01.2.0', 'v0.3', 'v0.3.0-beta.01', 'v0.3.0-', 'v0.3.0+build', 'v0.3.0 beta', 'v0.3.0-beta..1']) {
    test(`rejects ${tag}`, () => assert.throws(() => parseTag(tag)));
  }
});

describe('channel resolution fixtures', () => {
  for (const [tags, expected] of [
    [[], null],
    [['v0.3.0-beta.1'], 'v0.3.0-beta.1'],
    [['v0.3.0-beta.2', 'v0.3.0-beta.1'], 'v0.3.0-beta.2'],
    [['v0.3.0-beta.2', 'v0.3.0-rc.1'], 'v0.3.0-rc.1'],
    [['v0.2.0-rc.2'], null],
  ] as [string[], string | null][]) {
    test(`selects ${expected ?? 'none'} from ${tags}`, async () => {
      const remote = source(tags.map(tag => release(tag)));
      const ordered = [...tags].sort(compareTags);
      const load = remote.manifest;
      remote.manifest = async asset => {
        const candidate = await load(asset) as ReturnType<typeof manifest>;
        return { ...candidate, build: 6 + ordered.indexOf(candidate.tag) };
      };
      const result = await resolve(remote, stable, null);
      assert.equal(result.preview?.tag ?? null, expected);
      assert.equal(serialize(result.stable), serialize(stable));
    });
  }
  test('rejects conflicting builds even on a first sync with no cached preview', async () => {
    const releases = [release('v0.3.0-beta.2'), release('v0.3.0-beta.10')];
    for (const order of [releases, [...releases].reverse()]) {
      const remote = source(order);
      await assert.rejects(resolve(remote, stable, null), /higher build/);
      const load = remote.manifest;
      remote.manifest = async asset => {
        const candidate = await load(asset) as ReturnType<typeof manifest>;
        return { ...candidate, build: candidate.tag.endsWith('.2') ? 8 : 7 };
      };
      await assert.rejects(resolve(remote, stable, null), /higher build/);
    }
  });
  test('ignores newer drafts', async () => {
    assert.equal((await resolve(source([release('v0.4.0-beta.1', true)]), stable, null)).preview, null);
  });
  test('checks intermediate Preview builds crossed during a Stable promotion', async () => {
    const first = 'v0.3.0-beta.1', second = 'v0.3.0-beta.2', final = 'v0.3.0';
    const previous = mergeManifest(manifest(first), githubFacts(release(first), 'preview'));
    for (const build of [7, 8]) {
      const remote = withBuilds(final, [second], { [second]: build, [final]: 7 });
      await assert.rejects(resolve(remote, stable, previous), /higher build/);
    }
    const valid = withBuilds(final, [first, second], { [first]: 6, [second]: 7, [final]: 8 });
    const promoted = await resolve(valid, stable, previous);
    assert.equal(promoted.preview, null);
    assert.equal(promoted.stable.build, 8);
  });
  test('a retired Preview cannot block the next valid Preview after a Stable hotfix', async () => {
    const first = 'v0.3.0-beta.1', second = 'v0.3.0-beta.2', hotfix = 'v0.2.1';
    const previous = mergeManifest(manifest(first), githubFacts(release(first), 'preview'));
    const builds = { [first]: 6, [hotfix]: 7, [second]: 8 };
    const retired = await resolve(withBuilds(hotfix, [first], builds), stable, previous);
    assert.equal(retired.preview, null);
    assert.equal(eligiblePreview(retired.stable, previous), null);
    assert.equal(eligiblePreview(retired.stable, { ...previous, build: 7 }), null);
    const next = await resolve(withBuilds(hotfix, [first, second], builds), retired.stable, null);
    assert.equal(next.preview?.tag, second);
    assert.equal(eligiblePreview(retired.stable, next.preview), next.preview);
    assert.doesNotMatch(next.diagnostics.join(' '), /rejected/);
  });
  test('retiring a Preview cannot hide a build inversion on a later sync', async () => {
    const retired = 'v0.3.0-beta.1', hotfix = 'v0.2.1', inverted = 'v0.2.2-beta.1';
    const previous = mergeManifest(manifest(retired), githubFacts(release(retired), 'preview'));
    const builds = { [retired]: 6, [hotfix]: 7, [inverted]: 8 };
    const promoted = await resolve(withBuilds(hotfix, [retired], builds), stable, previous);
    for (const tags of [[retired, inverted], [inverted, retired]]) {
      const remote = withBuilds(hotfix, tags, builds);
      await assert.rejects(resolve(remote, promoted.stable, promoted.preview), /higher build/);
      await assert.rejects(resolve(remote, stable, previous), /higher build/);
    }
    // The previous snapshot can be the only evidence when the release was withdrawn.
    await assert.rejects(resolve(withBuilds(hotfix, [inverted], builds), stable, previous), /higher build/);
    const valid = 'v0.3.0-beta.2';
    const next = await resolve(withBuilds(hotfix, [valid], { ...builds, [valid]: 8 }), stable, previous);
    assert.equal(next.preview?.tag, valid);
    assert.equal(next.rejected, 0);
  });
  test('future Stable merges manifest facts with GitHub publication facts', async () => {
    const result = await resolve(source([], release('v0.3.0')), stable, null);
    assert.equal(result.stable.tag, 'v0.3.0');
    assert.equal(result.stable.publishedAt, '2026-10-01T00:00:00Z');
    assert.equal(result.stable.build, 6);
  });
  test('bootstrap omits date and does not request a manifest', async () => {
    const s = source([]); s.manifest = async () => { throw new Error('must not download'); };
    assert.equal(serialize((await resolve(s, stable, null)).stable), serialize(stable));
  });
  test('bootstrap rejects changed GitHub facts', async () => {
    const r = release('v0.2.0'); r.assets[0].size++;
    await assert.rejects(resolve(source([], r), stable, null), /bootstrap/);
  });
  test('missing future Stable manifest fails', async () => {
    const r = release('v0.3.0'); r.assets.pop();
    await assert.rejects(resolve(source([], r), stable, null), /Stable manifest missing/);
  });
  test('Stable downgrade refused', async () => {
    await assert.rejects(resolve(source([], release('v0.1.0')), stable, null), /downgrade/);
  });
  for (const [name, mutate, pattern] of [
    ['missing manifest', (r: ReturnType<typeof release>) => r.assets.pop(), /manifest missing/],
    ['missing DMG', (r: ReturnType<typeof release>) => r.assets.shift(), /exactly one DMG/],
    ['duplicate DMGs', (r: ReturnType<typeof release>) => r.assets.push({ ...r.assets[0] }), /exactly one DMG/],
    ['malformed SemVer', (r: ReturnType<typeof release>) => { r.tag_name = 'v0.3.0-beta.01'; }, /SemVer/],
    ['invalid digest', (r: ReturnType<typeof release>) => { r.assets[0].digest = 'sha256:bad'; }, /SHA256/],
  ] as const) {
    test(`rejects Preview ${name} and retains previous snapshot`, async () => {
      const r = release('v0.4.0-beta.1'); mutate(r);
      const previous = mergeManifest(manifest('v0.3.0-beta.1'), githubFacts(release('v0.3.0-beta.1'), 'preview'));
      const result = await resolve(source([r]), stable, previous);
      assert.equal(result.preview, previous);
      assert.match(result.diagnostics.join('\n'), pattern);
    });
  }
  test('withdrawn Preview persists when list is empty', async () => {
    const previous = mergeManifest(manifest('v0.3.0-beta.1'), githubFacts(release('v0.3.0-beta.1'), 'preview'));
    const result = await resolve(source([]), stable, previous);
    assert.equal(result.preview, previous);
    assert.equal(result.missingPrevious, true);
  });
  test('an older Preview cannot claim a newer build than the cached Preview', async () => {
    const older = 'v0.3.0-beta.1', newer = 'v0.3.0-beta.2';
    const previous = mergeManifest({ ...manifest(newer), build: 7 }, githubFacts(release(newer), 'preview'));
    const result = await resolve(withBuilds(stable.tag, [older], { [older]: 8 }), stable, previous);
    assert.equal(result.preview, previous);
    assert.equal(result.rejected, 1);
    assert.match(result.diagnostics.join(' '), /lower build/);
  });
  test('changed bytes and reused builds cannot replace a published Preview', async () => {
    const tag = 'v0.3.0-beta.1';
    const previous = mergeManifest(manifest(tag), githubFacts(release(tag), 'preview'));
    const changed = release(tag);
    changed.assets[0].digest = 'sha256:' + 'b'.repeat(64);
    const result = await resolve(source([changed, release('v0.3.0-beta.2')]), stable, previous);
    assert.equal(result.preview, previous);
    assert.match(result.diagnostics.join(' '), /published tag metadata changed/);
    assert.match(result.diagnostics.join(' '), /higher build/);
  });
  test('a stable hotfix retires a higher-version preview with a lower build', async () => {
    const previous = mergeManifest(manifest('v0.3.0-beta.1'), githubFacts(release('v0.3.0-beta.1'), 'preview'));
    const remote = source([], release('v0.2.1'));
    remote.manifest = async () => ({ ...manifest('v0.2.1'), build: 7 });
    const result = await resolve(remote, stable, previous);
    assert.equal(result.stable.build, 7);
    assert.equal(result.preview, null);
  });
  test('Stable promotion requires a higher build and retires a superseded Preview', async () => {
    const tag = 'v0.3.0-beta.1';
    const previous = mergeManifest(manifest(tag), githubFacts(release(tag), 'preview'));
    const remote = source([], release('v0.3.0'));
    await assert.rejects(resolve(remote, stable, previous), /higher build/);
    remote.manifest = async () => ({ ...manifest('v0.3.0'), build: 7 });
    const result = await resolve(remote, stable, previous);
    assert.equal(result.preview, null);
    remote.manifest = async () => ({ ...manifest('v0.3.0'), build: 8 });
    await assert.rejects(resolve(remote, result.stable, null), /metadata changed/);
  });
});

describe('contract failures', () => {
  const tag = 'v0.3.0-beta.1';
  for (const [name, mutate, pattern] of [
    ['schema', (m: ReturnType<typeof manifest>) => { m.schemaVersion = 2; }, /schemaVersion/],
    ['tag', (m: ReturnType<typeof manifest>) => { m.tag = 'v0.3.0-beta.2'; }, /tag\/version/],
    ['channel', (m: ReturnType<typeof manifest>) => { m.channel = 'stable'; }, /channel/],
    ['artifact', (m: ReturnType<typeof manifest>) => { m.artifact.filename = 'other.dmg'; }, /artifact/],
    ['build', (m: ReturnType<typeof manifest>) => { m.build = -1; }, /build/],
    ['signing', (m: ReturnType<typeof manifest>) => { m.signing.stapled = true; }, /stapled/],
    ['unknown field', (m: ReturnType<typeof manifest>) => { Reflect.set(m, 'marketing', 'copy'); }, /fields/],
  ] as const) {
    test(`manifest ${name}`, () => {
      const m = manifest(tag); mutate(m);
      assert.throws(() => mergeManifest(m, githubFacts(release(tag), 'preview')), pattern);
    });
  }
  for (const [name, mutate, pattern] of [
    ['draft', (r: ReturnType<typeof release>) => { r.draft = true; }, /draft/],
    ['flag', (r: ReturnType<typeof release>) => { r.prerelease = false; }, /channel/],
    ['repository', (r: ReturnType<typeof release>) => { r.html_url = 'https://github.com/other/repo'; }, /repository/],
    ['asset URL', (r: ReturnType<typeof release>) => { r.assets[0].browser_download_url = 'http://github.com/bad'; }, /URL/],
    ['filename', (r: ReturnType<typeof release>) => { r.assets[0].name = 'other.dmg'; }, /filename/],
    ['size', (r: ReturnType<typeof release>) => { r.assets[0].size = 0; }, /size/],
    ['digest missing', (r: ReturnType<typeof release>) => { r.assets[0].digest = null; }, /digest required/],
    ['duplicate manifest', (r: ReturnType<typeof release>) => { r.assets.push({ ...r.assets[1] }); }, /duplicate manifest/],
  ] as const) {
    test(`GitHub ${name}`, () => { const r = release(tag); mutate(r); assert.throws(() => githubFacts(r, 'preview'), pattern); });
  }
});

describe('GitHub client pagination and bounds', () => {
  test('finds valid Preview on later page and downloads by asset ID', async () => {
    const calls: string[] = [];
    const client = new GitHubClient('test-token', (async (input, init) => {
      const url = String(input); calls.push(url);
      assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-token');
      const data = url.endsWith('latest') ? release('v0.2.0') : url.includes('assets/2') ? manifest('v0.3.0-beta.1') : url.endsWith('page=1') ? Array.from({ length: 100 }, () => release('v0.2.0-rc.2')) : [release('v0.3.0-beta.1')];
      return Response.json(data);
    }) as typeof fetch, () => {});
    assert.equal((await resolve(client, stable, null)).preview?.tag, 'v0.3.0-beta.1');
    assert.equal(calls.length, 4);
    assert.ok(calls.some(url => url.endsWith('page=2')));
  });
  test('HTTP failures are sanitized', async () => {
    const client = new GitHubClient(undefined, (async () => new Response('secret body', { status: 403 })) as typeof fetch, () => {});
    await assert.rejects(client.latest(), /^Error: Release contract: GitHub HTTP 403$/);
  });
  test('bounds manifest payload', async () => {
    const client = new GitHubClient(undefined, (async () => new Response('x'.repeat(65537))) as typeof fetch, () => {});
    await assert.rejects(client.manifest(release('v0.3.0-beta.1').assets[1]), /too large/);
  });
  test('rejects malformed API JSON', async () => {
    const client = new GitHubClient(undefined, (async () => new Response('{')) as typeof fetch, () => {});
    await assert.rejects(client.latest(), /invalid JSON/);
  });
  test('requires matching manifest byte count and digest', async () => {
    const client = new GitHubClient(undefined, (async () => Response.json(manifest('v0.3.0-beta.1'))) as typeof fetch, () => {});
    const asset = release('v0.3.0-beta.1').assets[1];
    await assert.rejects(client.manifest({ ...asset, digest: `sha256:${'a'.repeat(64)}` }), /download digest mismatch/);
    await assert.rejects(client.manifest({ ...asset, size: asset.size + 1 }), /download size mismatch/);
    assert.throws(() => client.manifest({ ...asset, digest: null }), /manifest SHA256 digest/);
    assert.throws(() => client.manifest({ id: 2, digest: 'invalid' }), /manifest SHA256 digest/);
  });
});

describe('snapshot transactions and CLI', () => {
  test('a changed cached tag blocks both writes even with a valid successor', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'quotamew-sync-'));
    try {
      const tag = 'v0.3.0-beta.1', newer = 'v0.3.0-beta.2';
      const previous = mergeManifest(manifest(tag), githubFacts(release(tag), 'preview'));
      const changed = release(tag);
      changed.assets[0].size++;
      const remote = withBuilds('v0.2.0', [], { [tag]: 6, [newer]: 7 });
      remote.list = async () => [release(newer), changed];
      await writeFile(join(directory, 'stable.json'), serialize(stable));
      await writeFile(join(directory, 'preview.ts'), serializePreview(previous));
      await assert.rejects(synchronize(remote, directory, previous, false), /published Preview/);
      assert.equal(await readFile(join(directory, 'stable.json'), 'utf8'), serialize(stable));
      assert.equal(await readFile(join(directory, 'preview.ts'), 'utf8'), serializePreview(previous));
    } finally { await rm(directory, { recursive: true }); }
  });
  test('dry run, atomic replacement, idempotency, failure retention', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'quotamew-sync-'));
    try {
      await writeFile(join(directory, 'stable.json'), serialize(stable));
      await writeFile(join(directory, 'preview.ts'), serializePreview(null));
      const s = source([release('v0.3.0-beta.1')]);
      assert.equal((await synchronize(s, directory, null, true)).changed, true);
      assert.equal(await readFile(join(directory, 'preview.ts'), 'utf8'), serializePreview(null));
      const result = await synchronize(s, directory, null, false);
      assert.equal(await readFile(join(directory, 'preview.ts'), 'utf8'), serializePreview(result.preview));
      assert.equal((await synchronize(s, directory, result.preview, false)).changed, false);
      const before = await readFile(join(directory, 'preview.ts'), 'utf8');
      const broken = source([]); broken.list = async () => { throw new Error('offline'); };
      await assert.rejects(synchronize(broken, directory, result.preview, false), /offline/);
      assert.equal(await readFile(join(directory, 'stable.json'), 'utf8'), serialize(stable));
      assert.equal(await readFile(join(directory, 'preview.ts'), 'utf8'), before);
      assert.deepEqual(readdirSync(directory).sort(), ['preview.ts', 'stable.json']);
    } finally { await rm(directory, { recursive: true }); }
  });
  test('fixture CLI dry-run never writes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'quotamew-cli-'));
    try {
      const fixture = join(directory, 'source.json');
      const latest = release(snapshot.tag);
      latest.published_at = Reflect.get(snapshot, 'publishedAt') ?? latest.published_at;
      latest.assets[0].size = snapshot.artifact.sizeBytes;
      latest.assets[0].digest = `sha256:${snapshot.artifact.sha256}`;
      const { releaseURL: _url, artifact, ...fields } = snapshot;
      Reflect.deleteProperty(fields, 'publishedAt');
      await writeFile(fixture, JSON.stringify({ latest, releases: [release('v0.2.0-rc.2')], manifests: { 2: { ...fields, artifact: { filename: artifact.filename } } } }));
      const result = spawnSync(process.execPath, ['--no-env-file', 'scripts/release-sync.ts', '--dry-run', '--fixture', fixture], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(`Preview: ${previewSnapshot?.tag ?? 'none'} -> ${previewSnapshot?.tag ?? 'none'}`));
      assert.match(result.stdout, /Snapshots: unchanged/);
      const tag = `v${BigInt(parseTag(snapshot.tag).core[0]) + BigInt(parseTag(previewSnapshot?.tag ?? snapshot.tag).core[0]) + 1n}.0.0-beta.1`;
      // The manifest fixture for latest must also remain available if bootstrap
      // has been superseded; use a distinct asset ID for that release.
      latest.assets[1].id = 3;
      const next = { ...manifest(tag), build: Math.max(snapshot.build, previewSnapshot?.build ?? 0) + 1 };
      await writeFile(fixture, JSON.stringify({ latest, releases: [release(tag)], manifests: { 2: next, 3: { ...fields, artifact: { filename: artifact.filename } } } }));
      const check = () => spawnSync(process.execPath, ['--no-env-file', 'scripts/release-sync.ts', '--check', '--fixture', fixture], { encoding: 'utf8' });
      const checked = check();
      assert.equal(checked.status, 1, checked.stderr);
      assert.match(checked.stdout, /Snapshots: would change/);
      const history = Array.from({ length: 51 }, () => release('v0.2.0-rc.2'));
      for (const badTag of [tag, previewSnapshot?.tag]) {
        if (!badTag) continue;
        const broken = release(badTag);
        broken.assets[0].digest = 'sha256:bad';
        await writeFile(fixture, JSON.stringify({ latest, releases: [...history, broken], manifests: { 3: { ...fields, artifact: { filename: artifact.filename } } } }));
        const rejected = check();
        assert.equal(rejected.status, 1, rejected.stderr);
        assert.match(rejected.stderr, badTag === tag ? /rejected/ : /published Preview/);
      }
      assert.equal(readFileSync('src/data/releases/stable.json', 'utf8'), JSON.stringify(snapshot, null, 2) + '\n');
      assert.equal(readFileSync('src/data/releases/preview.ts', 'utf8'), serializePreview(previewSnapshot));
    } finally { await rm(directory, { recursive: true }); }
  });
});

test('a later rename failure restores every original file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'quotamew-atomic-'));
  try {
    const a = join(directory, 'stable.json'), b = join(directory, 'preview.ts');
    await writeFile(a, 'original stable'); await writeFile(b, 'original preview');
    await assert.rejects(atomicUpdates([
      { path: a, before: 'original stable', after: 'candidate stable' },
      { path: b, before: 'original preview', after: 'candidate preview' },
    ], async (from, to) => { if (to === b) throw new Error('rename denied'); await rename(from, to); }), /rename denied/);
    assert.equal(await readFile(a, 'utf8'), 'original stable');
    assert.equal(await readFile(b, 'utf8'), 'original preview');
    assert.deepEqual(readdirSync(directory).sort(), ['preview.ts', 'stable.json']);
  } finally { await rm(directory, { recursive: true }); }
});

test('website release imports remain local with optional Preview', () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error('network forbidden'); }) as typeof fetch;
  try {
    assert.equal(getStableRelease().tag, snapshot.tag);
    const expected = previewSnapshot && previewSnapshot.build > snapshot.build && compareTags(previewSnapshot.tag, snapshot.tag) > 0 ? previewSnapshot.tag : null;
    assert.equal(getPreviewRelease()?.tag ?? null, expected);
  }
  finally { globalThis.fetch = original; }
  function files(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(directory, e.name)) : [join(directory, e.name)]);
  }
  for (const file of files('src').filter(f => /\.(ts|tsx)$/.test(f))) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /scripts\/|api\.github\.com|octokit|GitHubClient/, file);
  }
});
