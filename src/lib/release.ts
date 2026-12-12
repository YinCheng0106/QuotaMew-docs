import stableSnapshot from '../data/releases/stable.json';
import { previewSnapshot } from '../data/releases/preview';
import { eligiblePreview, validateReleaseMetadata } from './release-metadata';

// Validate at module evaluation so an invalid checked-in snapshot fails the build.
const stableRelease = validateReleaseMetadata(stableSnapshot, 'stable');
const previewRelease = previewSnapshot === null ? null : validateReleaseMetadata(previewSnapshot, 'preview');

export function getPreviewRelease() {
  return eligiblePreview(stableRelease, previewRelease);
}

export function getStableRelease() {
  return stableRelease;
}
