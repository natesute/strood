import { hslToRgb, stampGlyph } from './cloud-raster.js';

/*
 * Animated ASCII-art backgrounds for the song graph.
 *
 * Clouds are a fractal value-noise density field sampled on a character
 * grid; each cell picks a glyph from a density ramp and an iridescent
 * colour, then blits a cached glyph sprite. The field drifts slowly and
 * stays locked to the graph camera. Its motion is independent of
 * playback and audio level.
 */

const CELL_W = 11;
const CELL_H = 15;
const FONT_SIZE = 12;
const FONT_STACK = '"Fragment Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
export const BACKGROUND_TIMING = Object.freeze({
  composeInterval: 33,
  tileInterval: 400,
  heavyTileInterval: 800,
});
const COMPOSE_INTERVAL = BACKGROUND_TIMING.composeInterval;
const TILE_INTERVAL = BACKGROUND_TIMING.tileInterval;
export const BACKGROUND_SPRITE_LIMIT = 1536;
const DENSITY_FREQ = 0.048;
export const CLOUD_DYNAMICS = Object.freeze({
  windSpeed: 7,
  windShear: 2.2,
  verticalLift: 0.0035,
  evolutionSpeed: 0.01,
  billowStrength: 0.22,
});
const MIN_SCREEN_CELL = 3;
const SPRITE_OVERSAMPLE = 2;
const TILE_MARGIN = 0.3;
const HEAVY_CELLS = 22000;
const HEAVY_TILE_INTERVAL = BACKGROUND_TIMING.heavyTileInterval;
export const CLOUD_OPACITY = 0.8;
const CHARS = [' ', '.', '·', '∙', '◦', '∘', '•', '○', '◎', '◉', '●'];
const RAMP = [
  [1, 2, 1],
  [2, 3, 2],
  [3, 4, 3],
  [4, 5, 6],
  [6, 4, 6],
  [7, 6, 8],
  [8, 9, 7],
  [10, 9, 10],
];

export const BACKGROUND_MODES = [
  {
    id: 'sky',
    label: 'Sky',
    skyTop: '#1668cf',
    skyBottom: '#0b4a9e',
    fringeHue: 202,
    fringeSat: 85,
    fringeLight: 63,
    coreSat: 40,
    coreLight: 94,
    hueBase: 0,
    hueSpread: 360,
    hueDrift: 4,
  },
  {
    id: 'dusk',
    label: 'Dusk',
    skyTop: '#251038',
    skyBottom: '#411737',
    fringeHue: 294,
    fringeSat: 52,
    fringeLight: 44,
    coreSat: 64,
    coreLight: 82,
    hueBase: 300,
    hueSpread: 150,
    hueDrift: 3,
  },
  {
    id: 'night',
    label: 'Night',
    skyTop: '#05090f',
    skyBottom: '#0b1322',
    fringeHue: 214,
    fringeSat: 42,
    fringeLight: 28,
    coreSat: 30,
    coreLight: 62,
    hueBase: 180,
    hueSpread: 150,
    hueDrift: 2,
  },
  // Image-backed modes draw a static viewport-filling photo: no cloud
  // simulation, no camera coupling, no animation loop.
  { id: 'photo', label: 'Photo', image: '/backgrounds/sky.jpg' },
  { id: 'off', label: 'Off' },
];

export function resolveBackgroundMode(id) {
  return BACKGROUND_MODES.find((mode) => mode.id === id) || BACKGROUND_MODES[0];
}

export function cycleBackgroundMode(id) {
  const index = BACKGROUND_MODES.findIndex((mode) => mode.id === id);
  return BACKGROUND_MODES[(index + 1) % BACKGROUND_MODES.length].id;
}

export function createNoise(seed = 11) {
  const permutation = new Uint8Array(512);
  let state = seed >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
  const base = Array.from({ length: 256 }, (_, index) => index);
  for (let index = 255; index > 0; index--) {
    const swap = Math.floor(next() * (index + 1));
    [base[index], base[swap]] = [base[swap], base[index]];
  }
  for (let index = 0; index < 512; index++) permutation[index] = base[index & 255];

  const lattice = (x, y, z) =>
    permutation[(permutation[(permutation[x & 255] + y) & 255] + z) & 255] / 255;

  const noise3 = (x, y, z) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const zi = Math.floor(z);
    const xf = x - xi;
    const yf = y - yi;
    const zf = z - zi;
    const u = xf * xf * (3 - 2 * xf);
    const v = yf * yf * (3 - 2 * yf);
    const w = zf * zf * (3 - 2 * zf);
    const c000 = lattice(xi, yi, zi);
    const c100 = lattice(xi + 1, yi, zi);
    const c010 = lattice(xi, yi + 1, zi);
    const c110 = lattice(xi + 1, yi + 1, zi);
    const c001 = lattice(xi, yi, zi + 1);
    const c101 = lattice(xi + 1, yi, zi + 1);
    const c011 = lattice(xi, yi + 1, zi + 1);
    const c111 = lattice(xi + 1, yi + 1, zi + 1);
    const x00 = c000 + (c100 - c000) * u;
    const x10 = c010 + (c110 - c010) * u;
    const x01 = c001 + (c101 - c001) * u;
    const x11 = c011 + (c111 - c011) * u;
    const y0 = x00 + (x10 - x00) * v;
    const y1 = x01 + (x11 - x01) * v;
    return y0 + (y1 - y0) * w;
  };

  const fbm3 = (x, y, z, octaves) => {
    let amplitude = 0.5;
    let frequency = 1;
    let sum = 0;
    let normal = 0;
    for (let octave = 0; octave < octaves; octave++) {
      sum += amplitude * noise3(x * frequency, y * frequency, z * frequency);
      normal += amplitude;
      amplitude *= 0.5;
      frequency *= 2.03;
    }
    return sum / normal;
  };

  return { noise3, fbm3 };
}

export function cloudFlowAt(sampleY, seconds) {
  const layerSpeed = CLOUD_DYNAMICS.windSpeed
    + Math.sin(sampleY * 0.55 + 0.7) * CLOUD_DYNAMICS.windShear;
  return {
    windPx: seconds * layerSpeed,
    lift: seconds * CLOUD_DYNAMICS.verticalLift,
  };
}

function cellHash(x, y) {
  let hash = (x * 374761393 + y * 668265263) | 0;
  hash = Math.imul(hash ^ (hash >>> 13), 1274126177);
  return (hash ^ (hash >>> 16)) >>> 0;
}

function smoothstep(edge0, edge1, value) {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function mixAngle(from, to, amount) {
  const difference = ((to - from + 540) % 360) - 180;
  return (from + difference * amount + 360) % 360;
}

export function createGraphBackground({ viewport }) {
  const canvas = document.createElement('canvas');
  canvas.className = 'graph-background-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  viewport.prepend(canvas);
  const context = canvas.getContext('2d', { alpha: false });
  const tileCanvas = document.createElement('canvas');
  const tileContext = tileCanvas.getContext('2d');
  const tile = {
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    scale: 1,
    generatedAt: 0,
    ready: false,
  };
  const { fbm3 } = createNoise();
  const sprites = new Map();
  const glyphSources = new Map();
  let maskCanvas = null;
  let maskContext = null;
  const colors = new Map();
  let raster = null;
  let glyphWidth = 0;
  let glyphHeight = 0;
  let glyphScale = 0;
  let tileCells = 0;

  let mode = BACKGROUND_MODES[0];
  let active = false;
  let rafId = 0;
  let lastTick = null;
  let lastCompose = -Infinity;
  let lastTile = -Infinity;
  let clock = 0;
  let width = 0;
  let height = 0;
  let dpr = 1;
  let cameraX = 0;
  let cameraY = 0;
  let cameraScale = 1;
  let skyGradient = null;
  let skyGradientHeight = 0;
  let skyGradientMode = '';
  let destroyed = false;

  function shouldAnimate() {
    return !destroyed && active && mode.id !== 'off' && !mode.image && !document.hidden;
  }

  // Glyph surfaces stay on the CPU (willReadFrequently). A zoom step rebuilds
  // every mask, and reading a GPU-backed canvas back stalls the main thread
  // for several milliseconds per glyph, which starves the audio scheduler.
  function glyphSource(charIndex) {
    let source = glyphSources.get(charIndex);
    if (source) return source;
    source = document.createElement('canvas');
    source.width = Math.round(CELL_W * dpr * SPRITE_OVERSAMPLE);
    source.height = Math.round(CELL_H * dpr * SPRITE_OVERSAMPLE);
    const glyph = source.getContext('2d', { willReadFrequently: true });
    glyph.font = `${FONT_SIZE * dpr * SPRITE_OVERSAMPLE}px ${FONT_STACK}`;
    glyph.textAlign = 'center';
    glyph.textBaseline = 'middle';
    glyph.fillStyle = '#ffffff';
    glyph.fillText(CHARS[charIndex], source.width / 2, source.height / 2 + dpr * 0.5);
    glyphSources.set(charIndex, source);
    return source;
  }

  function clearGlyphs() {
    glyphSources.clear();
    sprites.clear();
  }

  function sprite(charIndex) {
    let cached = sprites.get(charIndex);
    if (cached) return cached;
    if (!maskCanvas) {
      maskCanvas = document.createElement('canvas');
      maskContext = maskCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (maskCanvas.width !== glyphWidth || maskCanvas.height !== glyphHeight) {
      maskCanvas.width = glyphWidth;
      maskCanvas.height = glyphHeight;
    } else maskContext.clearRect(0, 0, glyphWidth, glyphHeight);
    maskContext.drawImage(glyphSource(charIndex), 0, 0, CELL_W * glyphScale, CELL_H * glyphScale);
    const rgba = maskContext.getImageData(0, 0, glyphWidth, glyphHeight).data;
    cached = new Uint8Array(glyphWidth * glyphHeight);
    for (let index = 0; index < cached.length; index++) cached[index] = rgba[index * 4 + 3];
    sprites.set(charIndex, cached);
    return cached;
  }

  function glyphColor(hue, sat, light) {
    const hueStep = Math.round(hue / 10) % 36;
    const satStep = Math.round(sat / 8);
    const lightStep = Math.round(light / 4);
    const key = (hueStep * 16 + satStep) * 32 + lightStep;
    let color = colors.get(key);
    if (!color) {
      if (colors.size >= BACKGROUND_SPRITE_LIMIT) colors.delete(colors.keys().next().value);
      color = hslToRgb(hueStep * 10, satStep * 8, lightStep * 4);
      colors.set(key, color);
    }
    return color;
  }

  // Draw the glyph field into a world-anchored offscreen tile. Pan and zoom
  // only re-blit this tile through the camera transform (compose), so the
  // background moves and scales continuously like the graph itself; the
  // expensive glyph pass here doubles as the wind/evolution animation tick.
  function renderTile() {
    if (!width || !height || mode.id === 'off') return;
    const worldWidth = width / cameraScale;
    const worldHeight = height / cameraScale;
    tile.left = -cameraX / cameraScale - worldWidth * TILE_MARGIN;
    tile.top = -cameraY / cameraScale - worldHeight * TILE_MARGIN;
    tile.width = worldWidth * (1 + 2 * TILE_MARGIN);
    tile.height = worldHeight * (1 + 2 * TILE_MARGIN);
    tile.scale = cameraScale;
    const deviceWidth = Math.max(1, Math.round(tile.width * cameraScale * dpr));
    const deviceHeight = Math.max(1, Math.round(tile.height * cameraScale * dpr));
    if (tileCanvas.width !== deviceWidth || tileCanvas.height !== deviceHeight) {
      tileCanvas.width = deviceWidth;
      tileCanvas.height = deviceHeight;
    }
    if (!raster || raster.width !== deviceWidth || raster.height !== deviceHeight) {
      raster = tileContext.createImageData(deviceWidth, deviceHeight);
    } else raster.data.fill(0);

    // Only at extreme zoom-out (glyphs under ~3px) coarsen the grid so the
    // cell count stays bounded; above that the glyphs scale continuously.
    const lod = 1 << Math.max(0, Math.ceil(Math.log2(MIN_SCREEN_CELL / (CELL_W * cameraScale))));
    const cellW = CELL_W * lod;
    const cellH = CELL_H * lod;
    const nextGlyphWidth = Math.max(1, Math.ceil(cellW * cameraScale * dpr));
    const nextGlyphHeight = Math.max(1, Math.ceil(cellH * cameraScale * dpr));
    if (glyphScale !== lod * cameraScale * dpr) {
      glyphScale = lod * cameraScale * dpr;
      glyphWidth = nextGlyphWidth;
      glyphHeight = nextGlyphHeight;
      sprites.clear();
    }
    const aspect = CELL_H / CELL_W;
    const evolve = clock * CLOUD_DYNAMICS.evolutionSpeed;
    const threshold = 0.47;

    const gridY0 = Math.floor(tile.top / cellH);
    const gridY1 = Math.ceil((tile.top + tile.height) / cellH);
    tileCells = 0;
    tile.generatedAt = clock;
    tile.ready = true;

    for (let row = gridY0; row <= gridY1; row++) {
      const baseSampleY = row * lod * DENSITY_FREQ * aspect;
      const flow = cloudFlowAt(baseSampleY, clock);
      const gridX0 = Math.floor((tile.left + flow.windPx) / cellW);
      const gridX1 = Math.ceil((tile.left + tile.width + flow.windPx) / cellW);
      tileCells += gridX1 - gridX0 + 1;
      for (let column = gridX0; column <= gridX1; column++) {
        const baseSampleX = column * lod * DENSITY_FREQ;
        const billowX = Math.sin(baseSampleY * 0.72 + evolve * 2.4
          + Math.sin(baseSampleX * 0.19)) * CLOUD_DYNAMICS.billowStrength;
        const billowY = Math.sin(baseSampleX * 0.58 - evolve * 1.7)
          * CLOUD_DYNAMICS.billowStrength * 0.55;
        const sampleX = baseSampleX + billowX;
        const sampleY = baseSampleY - flow.lift + billowY;
        const coverNoise = fbm3(sampleX * 0.3 + 37.2, sampleY * 0.3, evolve * 0.22, 1);
        const cover = smoothstep(0.4, 0.68, coverNoise);
        // Even the maximum possible shape + cauliflower cannot cross the
        // threshold here, so skip the three expensive noise octaves.
        if (1.024 * (0.15 + 1.2 * cover) <= threshold) continue;
        const shape = fbm3(sampleX, sampleY, evolve, 3);
        const cauliflower = (Math.sin(sampleX * 2.3 + evolve * 3.1)
          + Math.sin(sampleY * 2.9 - evolve * 2.2)) * 0.012;
        const density = (shape + cauliflower) * (0.15 + 1.2 * cover);
        if (density <= threshold) continue;
        const amount = smoothstep(threshold, threshold + 0.16, density);
        const level = Math.min(RAMP.length, 1 + Math.floor(amount * RAMP.length));
        const hash = cellHash(column, row);
        const charIndex = RAMP[level - 1][hash % 3];
        const hueNoise = fbm3(sampleX * 0.7 + 91.7, sampleY * 0.7, evolve * 0.8, 2);
        const iridescence = Math.min(1, Math.max(0, (hueNoise - 0.5) * 2.4 + 0.5));
        const iridescent = (mode.hueBase + iridescence * mode.hueSpread + clock * mode.hueDrift) % 360;
        const hue = mixAngle(mode.fringeHue, iridescent, smoothstep(0.32, 0.78, amount));
        const dither = ((hash >>> 8) % 7) - 3;
        const shading = (shape - 0.6) * 26 * amount;
        const sat = Math.min(
          90,
          mode.fringeSat + (mode.coreSat - mode.fringeSat) * amount + Math.max(0, -shading) * 2.2,
        );
        const light = Math.min(
          96,
          mode.fringeLight + (mode.coreLight - mode.fringeLight) * amount
            + dither + shading,
        );
        stampGlyph(
          raster.data, deviceWidth, deviceHeight, sprite(charIndex), glyphWidth, glyphHeight,
          Math.round((column * cellW - flow.windPx - tile.left) * cameraScale * dpr),
          Math.round((row * cellH - tile.top) * cameraScale * dpr),
          glyphColor(hue, sat, light),
        );
      }
    }
    tileContext.putImageData(raster, 0, 0);
  }

  function compose() {
    if (!width || !height || mode.id === 'off') return;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!skyGradient || skyGradientHeight !== height || skyGradientMode !== mode.id) {
      skyGradient = context.createLinearGradient(0, 0, 0, height);
      skyGradient.addColorStop(0, mode.skyTop);
      skyGradient.addColorStop(1, mode.skyBottom);
      skyGradientHeight = height;
      skyGradientMode = mode.id;
    }
    context.fillStyle = skyGradient;
    context.fillRect(0, 0, width, height);
    if (!tile.ready) return;
    const driftSeconds = Math.max(0, clock - tile.generatedAt);
    const driftX = -driftSeconds * CLOUD_DYNAMICS.windSpeed * cameraScale;
    context.globalAlpha = CLOUD_OPACITY;
    context.drawImage(
      tileCanvas,
      tile.left * cameraScale + cameraX + driftX,
      tile.top * cameraScale + cameraY,
      tile.width * cameraScale,
      tile.height * cameraScale,
    );
    context.globalAlpha = 1;
  }

  let photoImage = null;
  let photoSource = '';

  function paintPhoto() {
    if (!width || !height) return;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.fillStyle = '#0b4a9e';
    context.fillRect(0, 0, width, height);
    if (!photoImage?.complete || !photoImage.naturalWidth) return;
    const scale = Math.max(width / photoImage.naturalWidth, height / photoImage.naturalHeight);
    const drawWidth = photoImage.naturalWidth * scale;
    const drawHeight = photoImage.naturalHeight * scale;
    context.drawImage(
      photoImage,
      (width - drawWidth) / 2,
      (height - drawHeight) / 2,
      drawWidth,
      drawHeight,
    );
  }

  function loadPhoto(source) {
    if (photoSource === source) return;
    photoSource = source;
    photoImage = new Image();
    photoImage.src = source;
    photoImage.decode?.().catch(() => {}).finally(() => {
      if (!destroyed && active && mode.image === source) paintPhoto();
    });
  }

  function paint(now = performance.now()) {
    if (mode.image) {
      paintPhoto();
      return;
    }
    renderTile();
    compose();
    lastTile = now;
    lastCompose = now;
  }

  function tileCoversCamera() {
    if (!tile.ready || !cameraScale) return false;
    const driftX = -(clock - tile.generatedAt) * CLOUD_DYNAMICS.windSpeed;
    const tileLeft = tile.left + driftX;
    const tileRight = tileLeft + tile.width;
    const viewportLeft = -cameraX / cameraScale;
    const viewportTop = -cameraY / cameraScale;
    const viewportRight = viewportLeft + width / cameraScale;
    const viewportBottom = viewportTop + height / cameraScale;
    return viewportLeft >= tileLeft
      && viewportRight <= tileRight
      && viewportTop >= tile.top
      && viewportBottom <= tile.top + tile.height;
  }

  function frame(now) {
    rafId = 0;
    if (!shouldAnimate()) return;
    rafId = requestAnimationFrame(frame);
    const delta = lastTick == null
      ? 0
      : Math.min(0.25, Math.max(0, (now - lastTick) / 1000));
    lastTick = now;
    clock += delta;
    const tileInterval = tileCells > HEAVY_CELLS ? HEAVY_TILE_INTERVAL : TILE_INTERVAL;
    const tileDue = now - lastTile >= tileInterval || !tileCoversCamera();
    if (tileDue) {
      renderTile();
      lastTile = now;
    }
    if (tileDue || now - lastCompose >= COMPOSE_INTERVAL) {
      compose();
      lastCompose = now;
    }
  }

  function start() {
    if (shouldAnimate()) {
      if (!rafId) {
        lastTick = performance.now();
        rafId = requestAnimationFrame(frame);
      }
    }
  }

  function resize() {
    const nextDpr = Math.min(devicePixelRatio || 1, 1.5);
    width = viewport.clientWidth;
    height = viewport.clientHeight;
    if (nextDpr !== dpr) {
      dpr = nextDpr;
      clearGlyphs();
    }
    canvas.width = Math.max(1, Math.round(width * nextDpr));
    canvas.height = Math.max(1, Math.round(height * nextDpr));
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    skyGradient = null;
    if (active && mode.id !== 'off') paint();
  }

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(viewport);

  const handleVisibility = () => start();
  document.addEventListener('visibilitychange', handleVisibility);
  document.fonts?.ready.then(() => {
    if (destroyed) return;
    clearGlyphs();
    if (active && mode.id !== 'off') paint();
  }).catch(() => {});

  return {
    canvas,
    get mode() {
      return mode.id;
    },
    setMode(id) {
      mode = resolveBackgroundMode(id);
      canvas.hidden = mode.id === 'off';
      sprites.clear();
      skyGradient = null;
      if (mode.id === 'off') return;
      if (mode.image) loadPhoto(mode.image);
      paint();
      start();
    },
    setActive(next) {
      active = Boolean(next);
      if (active) start();
    },
    setCamera(x, y, scale = 1) {
      if (x === cameraX && y === cameraY && scale === cameraScale) return;
      cameraX = x;
      cameraY = y;
      cameraScale = scale || 1;
      if (mode.image) return;
      if (active && mode.id !== 'off') {
        const now = performance.now();
        if (tileCoversCamera()) {
          compose();
          lastCompose = now;
        } else {
          paint(now);
        }
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      resizeObserver.disconnect();
      document.removeEventListener('visibilitychange', handleVisibility);
      canvas.remove();
    },
  };
}
