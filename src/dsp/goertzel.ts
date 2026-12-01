/** Single-frequency DFT. Works for any frequency, not only whole bins. */

export function goertzelCoefficient(frequency: number, sampleRate: number): number {
  return 2 * Math.cos((2 * Math.PI * frequency) / sampleRate);
}

/** Power of one frequency in samples[offset, offset + length), scaled so a sine of amplitude A gives A². */
export function goertzelPower(samples: Float32Array, coefficient: number, offset = 0, length = samples.length - offset): number {
  let s1 = 0;
  let s2 = 0;
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    const s0 = samples[i]! + coefficient * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coefficient * s1 * s2;
  return (4 * power) / (length * length);
}
