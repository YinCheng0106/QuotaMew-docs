import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eligiblePreview, validateReleaseMetadata, type ReleaseMetadata } from '../../src/lib/release-metadata';
import { compareTags, parseTag } from '../../src/lib/semver';
import { githubFacts, mergeManifest, record, requireFact } from './contract';
import type { ReleaseSource } from './github';

export const serialize = (release: ReleaseMetadata) => JSON.stringify(validateReleaseMetadata(release, release.channel), null, 2) + '\n';
export const serializePreview = (release: ReleaseMetadata | null) => "import type { ReleaseMetadata } from '../../lib/release-metadata';\n\n// Generated optional snapshot; null denotes an absent channel.\nexport const previewSnapshot: ReleaseMetadata | null = " + (release ? serialize(release).trimEnd() : 'null') + ';\n';

export async function atomicUpdates(updates: { path: string; before: string; after: string }[], replace = rename) {
  const staged: { path: string; temp: string; before: string }[] = [];
  const replaced: typeof staged = [];
  try {
    for (const file of updates) {
      const temp = `${file.path}.${randomUUID()}.tmp`;
      staged.push({ path: file.path, temp, before: file.before });
      await writeFile(temp, file.after, { flag: 'wx' });
    }
    for (const file of staged) { await replace(file.temp, file.path); replaced.push(file); }
  } catch (error) {
    // Restore already replaced files if a later rename fails. Each replacement
    // is atomic; this is not a crash-atomic transaction across multiple files.
    for (const file of replaced.reverse()) {
      await writeFile(file.temp, file.before, { flag: 'wx' });
      await rename(file.temp, file.path);
    }
    throw error;
  } finally { await Promise.all(staged.map(file => unlink(file.temp).catch(() => {}))); }
}

function validateProgression(next: ReleaseMetadata, prior: ReleaseMetadata) {
  const order = compareTags(next.tag, prior.tag);
  if (order === 0) {
    requireFact(serialize(next) === serialize(prior), 'published tag metadata changed');
  } else if (order > 0) {
    requireFact(next.build > prior.build, 'new release requires a higher build');
  } else if (next.channel === prior.channel) {
    requireFact(next.build < prior.build, 'older release requires a lower build');
  } else {
    requireFact(next.build !== prior.build, 'different releases cannot share a build');
  }
}

function validateBatch(releases: ReleaseMetadata[]) {
  releases.sort((a, b) => compareTags(b.tag, a.tag));
  for (let i = 1; i < releases.length; i++) {
    validateProgression(releases[i - 1], releases[i]);
  }
}

export async function resolve(source: ReleaseSource, current: ReleaseMetadata, previousPreview: ReleaseMetadata | null) {
  const diagnostics: string[] = [];
  const remote = await source.latest();
  const r = record(remote);
  const bootstrap = current.tag === 'v0.2.0' && r.tag_name === current.tag;
  const facts = githubFacts(remote, 'stable', bootstrap ? current.artifact.sha256 : undefined);
  requireFact(compareTags(facts.tag, current.tag) >= 0, 'Stable downgrade refused');
  let stable: ReleaseMetadata;
  if (bootstrap) {
    requireFact(facts.releaseURL === current.releaseURL && JSON.stringify(facts.artifact) === JSON.stringify(current.artifact), 'bootstrap GitHub facts changed');
    requireFact(current.publishedAt === undefined || current.publishedAt === facts.publishedAt, 'bootstrap publication date changed');
    // Preserve verified application facts and omitted publication time byte-for-byte.
    stable = current;
    diagnostics.push('Stable: v0.2.0 — bootstrap verified');
  } else {
    requireFact(facts.manifestAsset, 'Stable manifest missing');
    stable = mergeManifest(await source.manifest(facts.manifestAsset), facts);
  }
  validateProgression(stable, current);
  if (previousPreview) validateProgression(stable, previousPreview);
  const retained = eligiblePreview(stable, previousPreview);
  let verifiedPrevious = false, invalidPrevious = false, rejected = 0;
  const previews: ReleaseMetadata[] = [];
  const candidates: ReleaseMetadata[] = [];
  for (const raw of await source.list()) {
    let tag = 'unknown';
    try {
      const release = record(raw);
      if (typeof release.tag_name === 'string') tag = release.tag_name;
      if (tag !== previousPreview?.tag && (release.draft === true || release.prerelease === false)) continue;
      parseTag(tag);
      // Include intermediate Previews when Stable advanced between two syncs.
      if (compareTags(tag, current.tag) <= 0) { diagnostics.push(`${tag}: ignored (not newer than Stable)`); continue; }
      const previewFacts = githubFacts(raw, 'preview');
      requireFact(previewFacts.manifestAsset, 'Preview manifest missing');
      const next = mergeManifest(await source.manifest(previewFacts.manifestAsset), previewFacts);
      if (previousPreview && tag === previousPreview.tag) {
        validateProgression(next, previousPreview);
        verifiedPrevious = true;
      }
      previews.push(next);
      if (previousPreview && tag !== previousPreview.tag) validateProgression(next, previousPreview);
      if (compareTags(tag, stable.tag) > 0 && next.build < stable.build) {
        diagnostics.push(`${tag}: retired by Stable build`);
        continue;
      }
      if (next.build < current.build) continue;
      candidates.push(next);
    } catch (error) {
      rejected++;
      if (tag === previousPreview?.tag) invalidPrevious = true;
      const reason = error instanceof Error && /^(Release contract:|Invalid release metadata:|Invalid .*SemVer)/.test(error.message) ? error.message : 'manifest request/validation failed';
      diagnostics.push(`${/^v[0-9A-Za-z.-]{1,80}$/.test(tag) ? tag : 'invalid tag'}: rejected (${reason})`);
    }
  }
  // Retirement affects eligibility, not the build order within the Preview channel.
  // A hotfix can outrank a retired Preview by build alone, so check it separately.
  if (previousPreview && !retained && !verifiedPrevious) previews.push(previousPreview);
  validateBatch(previews);
  candidates.push(stable, current);
  validateBatch(candidates);
  let preview = eligiblePreview(stable, candidates[0]) ?? retained;
  if (preview && retained && compareTags(preview.tag, retained.tag) < 0) preview = retained;
  const missingPrevious = !!retained && !verifiedPrevious && !invalidPrevious;
  if (missingPrevious) diagnostics.push(`${retained.tag}: absent from release list`);
  return { stable, preview, diagnostics, invalidPrevious, missingPrevious, rejected };
}

export async function synchronize(source: ReleaseSource, directory: string, preview: ReleaseMetadata | null, dryRun: boolean) {
  const stablePath = join(directory, 'stable.json'), previewPath = join(directory, 'preview.ts');
  const before = await readFile(stablePath, 'utf8');
  const current = validateReleaseMetadata(JSON.parse(before), 'stable');
  const result = await resolve(source, current, preview);
  requireFact(!result.invalidPrevious, 'published Preview failed verification');
  const updates = [
    { path: stablePath, before, after: serialize(result.stable) },
    { path: previewPath, before: await readFile(previewPath, 'utf8'), after: serializePreview(result.preview) },
  ].filter(file => file.before !== file.after);
  if (!dryRun) {
    await atomicUpdates(updates);
  }
  return { ...result, changed: updates.length > 0, currentStable: current.tag, currentPreview: preview?.tag ?? 'none' };
}
