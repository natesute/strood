// Rasterise the coloured glyph field in one pixel buffer. Glyph alpha masks
// are shared by every colour, so a tile needs eleven glyphs, not thousands
// of canvas surfaces and drawImage calls.
export function hslToRgb(hue, saturation, lightness) {
  const s = Math.min(100, saturation) / 100;
  const l = Math.min(100, lightness) / 100;
  const a = s * Math.min(l, 1 - l);
  const channel = (n) => {
    const k = (n + hue / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [channel(0), channel(8), channel(4)];
}

export function stampGlyph(data, width, height, alpha, glyphWidth, glyphHeight, x, y, color) {
  const left = Math.max(0, x);
  const right = Math.min(width, x + glyphWidth);
  const top = Math.max(0, y);
  const bottom = Math.min(height, y + glyphHeight);
  for (let row = top; row < bottom; row++) {
    let source = (row - y) * glyphWidth + left - x;
    let target = (row * width + left) * 4;
    for (let column = left; column < right; column++, source++, target += 4) {
      const opacity = alpha[source];
      if (!opacity) continue;
      // Fractional cell extents can overlap by one pixel at their edges.
      // Preserve source-over blending there, including antialiasing.
      if (data[target + 3]) {
        const under = data[target + 3] * (1 - opacity / 255);
        const combined = opacity + under;
        data[target] = (color[0] * opacity + data[target] * under) / combined;
        data[target + 1] = (color[1] * opacity + data[target + 1] * under) / combined;
        data[target + 2] = (color[2] * opacity + data[target + 2] * under) / combined;
        data[target + 3] = combined;
        continue;
      }
      data[target] = color[0];
      data[target + 1] = color[1];
      data[target + 2] = color[2];
      data[target + 3] = opacity;
    }
  }
}
