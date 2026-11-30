import type { RuntimeMediaReference } from "@pico/core/media";

export {
  MEDIA_IMAGE_MAX_BYTES,
  MEDIA_VIDEO_MAX_BYTES,
  MEDIA_MAX_REFERENCES,
  inspectMediaBytes,
  mediaPreviewLimit,
  type RuntimeMediaReference,
} from "@pico/core/media";

/**
 * Map a Markdown destination to an already registered media reference.
 *
 * Exact registered identities only. `pico://artifact/` matches the encoded
 * artifact id and never falls back to `source`, so model-supplied pseudo
 * schemes cannot authorize an unregistered resource. Every other URI scheme
 * except `file://` and protocol-relative `//` is rejected before `source`
 * matching.
 */
export function registeredMedia(
  destination: string,
  media: readonly RuntimeMediaReference[],
): RuntimeMediaReference | undefined {
  if (destination.startsWith("pico://artifact/"))
    return media.find(
      (reference) => destination === `pico://artifact/${encodeURIComponent(reference.artifactId)}`,
    );
  if (
    !destination ||
    (/^[a-z][a-z0-9+.-]*:/i.test(destination) && !destination.startsWith("file://")) ||
    destination.startsWith("//")
  )
    return undefined;
  return media.find((reference) => reference.source === destination);
}
