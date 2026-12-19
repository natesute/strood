import { describe, expect, it } from 'vitest';
import { hslToRgb, stampGlyph } from '../src/cloud-raster.js';

describe('cloud raster', () => {
  it('matches primary and achromatic CSS colours', () => {
    expect(hslToRgb(0, 100, 50)).toEqual([255, 0, 0]);
    expect(hslToRgb(120, 100, 50)).toEqual([0, 255, 0]);
    expect(hslToRgb(240, 100, 50)).toEqual([0, 0, 255]);
    expect(hslToRgb(70, 0, 50)).toEqual([128, 128, 128]);
    expect(hslToRgb(0, 50, 100)).toEqual([255, 255, 255]);
  });
  it('clips glyphs at every tile edge without wrapping into neighbouring rows', () => {
    const alpha = new Uint8Array([255, 128, 64, 32]);
    const pixel = (x, y, index) => {
      const data = new Uint8ClampedArray(2 * 2 * 4);
      stampGlyph(data, 2, 2, alpha, 2, 2, x, y, [12, 34, 56]);
      expect([...data.slice(index * 4, index * 4 + 4)]).toEqual([12, 34, 56, x < 0 ? (y < 0 ? 32 : 128) : (y < 0 ? 64 : 255)]);
      expect([...data].filter((v, i) => i % 4 === 3 && v > 0)).toHaveLength(1);
    };
    pixel(-1, -1, 0);
    pixel(1, -1, 1);
    pixel(-1, 1, 2);
    pixel(1, 1, 3);
  });
});

it('blends fractional cell overlaps using source-over alpha', () => {
  const data = new Uint8ClampedArray([255, 0, 0, 128]);
  stampGlyph(data, 1, 1, new Uint8Array([128]), 1, 1, 0, 0, [0, 0, 255]);
  expect([...data]).toEqual([85, 0, 170, 192]);
});
