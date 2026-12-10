/** Deterministic signal fixtures shared by the plugin tests. No host APIs. */

/** Build a 0..1 energy envelope: a shared intro prefix plus per-episode body variation. */
export function episodeEnvelope(length: number, introWindows: number, seed: number): number[] {
	const envelope: number[] = [];
	for (let index = 0; index < length; index += 1) {
		if (index < introWindows) {
			envelope.push(0.8 + 0.05 * Math.sin(index * 0.7));
		} else {
			const variation = ((index * 37 + seed * 17) % 23) / 23;
			envelope.push(0.3 + 0.35 * variation);
		}
	}
	return envelope;
}

/** Envelope with a steady body and a low, fading tail starting at `tailWindow`. */
export function creditsEnvelope(length: number, tailWindow: number): number[] {
	const envelope: number[] = [];
	for (let index = 0; index < length; index += 1) {
		if (index < tailWindow) envelope.push(0.7 + 0.1 * Math.sin(index * 0.2));
		else envelope.push(0.04 + 0.1 * ((length - index) / (length - tailWindow)));
	}
	return envelope;
}

/** Encode a 0..1 envelope as little-endian mono PCM 16-bit at 16 kHz. */
export function envelopeToPcm(envelope: readonly number[], windowSeconds = 0.5, sampleRateHz = 16000): Uint8Array {
	const samplesPerWindow = Math.max(1, Math.floor(windowSeconds * sampleRateHz));
	const pcm = new Uint8Array(envelope.length * samplesPerWindow * 2);
	let offset = 0;
	for (const level of envelope) {
		const amplitude = Math.round(Math.max(0, Math.min(1, level)) * 32767);
		for (let sample = 0; sample < samplesPerWindow; sample += 1) {
			const value = sample % 2 === 0 ? amplitude : -amplitude;
			pcm[offset] = value & 0xff;
			pcm[offset + 1] = (value >> 8) & 0xff;
			offset += 2;
		}
	}
	return pcm;
}
