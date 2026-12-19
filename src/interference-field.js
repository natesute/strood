// cos(distance * k - phase) = cos(distance * k) * cos(phase)
//                            + sin(distance * k) * sin(phase).
// Geometry changes with the chord; only two scalar phases change each frame.
export function createInterferenceField(width, height, sources) {
  return sources.map(({ fx, fy, k }) => {
    const cosine = new Float32Array(width * height);
    const sine = new Float32Array(width * height);
    for (let y = 0, index = 0; y < height; y++) {
      for (let x = 0; x < width; x++, index++) {
        const dx = x - fx;
        const dy = y - fy;
        const angle = Math.sqrt(dx * dx + dy * dy) * k;
        cosine[index] = Math.cos(angle);
        sine[index] = Math.sin(angle);
      }
    }
    return { cosine, sine };
  });
}

export function sumInterferenceField(waves, phases, output) {
  output.fill(0);
  const norm = 1 / waves.length;
  for (let wave = 0; wave < waves.length; wave++) {
    const { cosine, sine } = waves[wave];
    const real = Math.cos(phases[wave]) * norm;
    const imaginary = Math.sin(phases[wave]) * norm;
    for (let index = 0; index < output.length; index++) {
      output[index] += cosine[index] * real + sine[index] * imaginary;
    }
  }
  return output;
}

// Use the direct equation for changing geometry. Build the cache only once
// a chord has survived several frames, so glissandi never pay cache-build cost.
export function paintInterferenceValues(field, width, height, sources) {
  const key = sources.map(({ fx, fy, k }) => `${fx}:${fy}:${k}`).join('|');
  if (field.geometryKey !== key) {
    field.geometryKey = key;
    field.stableFrames = 0;
    field.waves = null;
  }
  field.values ||= new Float32Array(width * height);
  if (++field.stableFrames >= 3) {
    field.waves ||= createInterferenceField(width, height, sources);
    return sumInterferenceField(field.waves, sources.map(source => source.phase), field.values);
  }
  const values = field.values;
  const norm = 1 / sources.length;
  for (let y = 0, index = 0; y < height; y++) {
    for (let x = 0; x < width; x++, index++) {
      let sum = 0;
      for (const source of sources) {
        const dx = x - source.fx;
        const dy = y - source.fy;
        sum += Math.cos(Math.sqrt(dx * dx + dy * dy) * source.k - source.phase);
      }
      values[index] = sum * norm;
    }
  }
  return values;
}
