import { describe, expect, it } from 'vitest';
import { createInterferenceField, sumInterferenceField } from '../src/interference-field.js';

describe('cached interference geometry', () => {
  it('matches the original distance equation across chords, phases and rectangular canvases', () => {
    const sources = [{ fx: 3.2, fy: 4.7, k: .31 }, { fx: 12, fy: 7, k: .47 }, { fx: 7.5, fy: 9, k: .63 }];
    const waves = createInterferenceField(19, 13, sources);
    const output = new Float32Array(19 * 13);
    for (const time of [0, .1, 3.7, 100]) {
      const phases = sources.map((_, i) => time * (i + 1) * 1.25);
      sumInterferenceField(waves, phases, output);
      for (let y = 0; y < 13; y++) {
        for (let x = 0; x < 19; x++) {
          const expected = sources.reduce((sum, s, i) => sum + Math.cos(Math.hypot(x - s.fx, y - s.fy) * s.k - phases[i]), 0) / sources.length;
          expect(Math.abs(output[y * 19 + x] - expected)).toBeLessThan(2e-7);
        }
      }
    }
  });
});

it('keeps moving sources on the direct path and invalidates a previously held chord', async () => {
  const { paintInterferenceValues } = await import('../src/interference-field.js');
  const field = {};
  const source = { fx: 2, fy: 3, k: .5, phase: 0 };
  for (let i = 0; i < 4; i++) paintInterferenceValues(field, 8, 8, [source]);
  expect(field.waves).toHaveLength(1);
  for (let i = 1; i <= 5; i++) {
    const moving = { ...source, k: .5 + i / 10, phase: i };
    const values = paintInterferenceValues(field, 8, 8, [moving]);
    expect(field.waves).toBeNull();
    expect(values[0]).toBeCloseTo(Math.cos(Math.hypot(2, 3) * moving.k - i), 6);
  }
});
