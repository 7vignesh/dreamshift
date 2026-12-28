// Text cuts at a length limit, never through an emoji. The rule lives in kit/lib/clip.mjs (the kit runs without the
// rest of the repository); this passes it on to server/, web/ and shared/. Half a surrogate pair is invalid JSON for
// the phone apps' decoders; toWire (server/publictask.ts) repairs everything sent to the apps, so these keep cut text
// whole everywhere else. Every text cut uses them instead of slice; slice(0, N) stays for lists.
export { clip, clipDots, clipEnd } from '../../kit/lib/clip.mjs';
