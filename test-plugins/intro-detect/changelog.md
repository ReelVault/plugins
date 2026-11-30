# v1.0.0

- Initial development-only proof plugin.
- Detect recurring intro segments from quantized audio-energy envelopes shared by sibling episodes.
- Detect end-credits segments from sustained low-energy/fading tails.
- Cache fingerprints by media source revision; write native `intro`/`credits` markers above the configured confidence.
- Add `analyze-intro`, `backfill-intros` and `cleanup-intros` jobs, a daily cleanup task, admin status and manual re-analysis routes, and a schema-only UI.
