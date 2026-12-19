import { StrudelMirror, initEditor, compartments, extensions } from '@strudel/codemirror';
import {
  getAudioContext,
  webaudioOutput,
  initAudio,
  loadBuffer,
  registerSynthSounds,
  samples,
} from '@strudel/webaudio';
import { transpiler } from '@strudel/transpiler';
import { evalScope } from '@strudel/core';
import { toggleLineComment } from '@codemirror/commands';
import { Prec, StateField, StateEffect } from '@codemirror/state';
import { EditorView, Decoration } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import {
  ApiError,
  listSongs,
  readSong,
  writeSong,
  removeSong,
  renameSong,
  listSongHistory,
  readSongHistory,
} from './src/api.js';
import { saveRecoverySnapshot, listRecoverySnapshots, clearRecoverySnapshots } from './src/recovery.js';
import { parseTracks, routeTracksForPlayback } from './src/tracks.js';
import {
  installPlaybackAudioContext,
  ensureMasterEngine,
  readMasterMeter,
  setOrbitAudibility,
  silenceMasterEngine,
} from './src/audio-engine.js';
import { inlineControlExtensions } from './src/inline-controls.js';
import {
  clearAppliedLines,
  flashAppliedLines,
  scoreVisualExtensions,
  setPatchSoundLink,
} from './src/score-visuals.js';
import {
  cycleWithinSection,
  nextCycleTiming,
  parseSections,
  sectionEndTiming,
  sectionAtCycle,
  selectedSongSection,
} from './src/song-metadata.js';
import { loadSamplePacks } from './src/sample-loader.js';
import { choiceDialog, confirmDialog, promptDialog } from './src/dialogs.js';
import { diffLines } from './src/line-diff.js';
import { createInlineVisualizerController } from './src/visualizer-modes.js';
import { createGraphViewController } from './src/graph-view.js';
import { buildSongGraph, collectGraphActivityHaps } from './src/graph-model.js';
import { openPatchEditor, prepareOptionalSystems } from './src/optional-systems.js';
import { describeError, inferErrorLine, showToast, trapFocus } from './src/ui.js';
import { createSchedulerTimer } from './src/scheduler-clock.js';
import initialSongCode from './songs/ms jackson.strudel?raw';

installPlaybackAudioContext();

const DEFAULT_SONG_NAME = 'ms jackson';

const editorsContainer = document.getElementById('editors-container');
const secondaryEditors = [];
let lastEvalCode = ''; // last evaluated combined code, for location analysis
let lastEvaluatedSongName = null;
let songCueTimeline = 0;
let syncingEditors = false;
let graphController = null;
// getAllCode's doc-reference cache; declared here because the function is
// called during module initialisation, before later statements run.
let cachedAllCodeDoc = null;
let cachedAllCode = '';

/* ── Live file sync ─────────────────────────────────────── */
let currentSongName = null;
let currentSongVersion = null;
let lastSavedCode = '';
let documentDirty = false;
let pendingExternalUpdate = null;
let startupLoadPromise = null;
let recoveryTimer = 0;
let queuedUpdateTimer = 0;
let queuedTargetCycle = null;
let appliedLineTimer = 0;
let audioReadyPromise = null;
let activeAudioContext = null;
let audioStateListener = null;
let audioNeedsWake = false;
let audioWakePromise = null;
let audioCycleInProgress = false;
let pauseRequested = false;
let playbackSourceCycle = 0;
let playbackSchedulerCycle = 0;
let queuedSectionName = null;
let loopedSectionName = null;
let activeLoopedSectionName = null;
let pendingCueStartCycle = null;
let pendingCueSchedulerCycle = null;

function audioIsRunning() {
  return activeAudioContext?.state === 'running';
}

function bindAudioContext(context) {
  if (activeAudioContext === context) return;
  if (activeAudioContext && audioStateListener) {
    activeAudioContext.removeEventListener('statechange', audioStateListener);
  }
  activeAudioContext = context;
  audioStateListener = () => {
    updateMode();
    if (!audioCycleInProgress && isPlaying && !pauseRequested && !document.hidden
      && ['suspended', 'interrupted'].includes(context.state)) {
      context.resume().then(updateMode).catch(() => {});
    }
  };
  context.addEventListener('statechange', audioStateListener);
}

function primeAudioOutput(context) {
  const source = context.createBufferSource();
  source.buffer = context.createBuffer(1, 1, context.sampleRate);
  source.connect(context.destination);
  source.start();
}

async function ensureAudioReady({ resume = true, cycle = audioNeedsWake } = {}) {
  if (!audioReadyPromise) {
    audioReadyPromise = initAudio().catch((error) => {
      audioReadyPromise = null;
      throw error;
    });
  }
  await audioReadyPromise;
  const context = getAudioContext();
  bindAudioContext(context);
  if (resume && cycle && context.state === 'running') {
    audioCycleInProgress = true;
    try {
      await context.suspend();
      await context.resume();
    } finally {
      audioCycleInProgress = false;
    }
  } else if (resume && context.state !== 'running') {
    await context.resume();
  }
  if (resume) primeAudioOutput(context);
  if (resume && context.state !== 'running') {
    throw new Error(`Audio could not resume (${context.state}). Click Play to try again.`);
  }
  if (resume) audioNeedsWake = false;
  return context;
}

function markAudioOutputForWake() {
  audioNeedsWake = true;
}

function wakeAudioAfterFocus() {
  if (!audioNeedsWake || !isPlaying || pauseRequested) return;
  if (!audioWakePromise) {
    audioWakePromise = ensureAudioReady({ cycle: true })
      .then(updateMode)
      .catch(() => updateMode())
      .finally(() => { audioWakePromise = null; });
  }
}

window.addEventListener('blur', markAudioOutputForWake);
window.addEventListener('focus', wakeAudioAfterFocus);
navigator.mediaDevices?.addEventListener?.('devicechange', markAudioOutputForWake);

let _saveTimer = 0;
function debouncedSave() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = 0;
    localStorage.setItem('strudel_code', getAllCode());
    updateDocumentState();
    clearTimeout(recoveryTimer);
    recoveryTimer = window.setTimeout(() => {
      if (documentDirty) saveRecoverySnapshot(currentSongName, getAllCode(), 'autosave');
    }, 8000);
  }, 300);
}

/* ── Secondary editor highlight decorations ────────────── */
const setSecHighlights = StateEffect.define();
const secHighlightField = StateField.define({
  create() { return Decoration.none; },
  update(decos, tr) {
    for (const e of tr.effects) {
      if (e.is(setSecHighlights)) return e.value;
    }
    return decos;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/* ── Playback text highlights ───────────────────────────── */
const activeHapIds = new Set();
const onsetTimestamps = new Map(); // uid -> performance.now() when onset detected
const currentHapIds = new Set();
const currentRippleIds = new Set();
const ONSET_FLASH_MS = 50;
let playbackScrollGuardUntil = 0;

function bindPlaybackScrollGuard(view) {
  view.scrollDOM.addEventListener('scroll', () => {
    playbackScrollGuardUntil = performance.now() + 180;
  }, { passive: true });
}

/* ── Dirty-line tracking ────────────────────────────────── */
const clearDirtyLines = StateEffect.define();
const dirtyLineDeco = Decoration.line({ class: 'cm-dirty-line' });

const dirtyLineField = StateField.define({
  create() { return Decoration.none; },
  update(decos, tr) {
    for (const e of tr.effects) {
      if (e.is(clearDirtyLines)) return Decoration.none;
    }
    decos = decos.map(tr.changes);
    if (tr.docChanged) {
      const builder = [];
      tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
        const startLine = tr.state.doc.lineAt(fromB).number;
        const endLine = tr.state.doc.lineAt(toB).number;
        for (let ln = startLine; ln <= endLine; ln++) {
          builder.push(dirtyLineDeco.range(tr.state.doc.line(ln).from));
        }
      });
      if (builder.length) {
        decos = decos.update({ add: builder, sort: true });
      }
    }
    return decos;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const setErrorLine = StateEffect.define();
const errorLineField = StateField.define({
  create() { return Decoration.none; },
  update(decorations, transaction) {
    decorations = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(setErrorLine)) continue;
      if (effect.value == null) return Decoration.none;
      const position = Math.min(effect.value, transaction.state.doc.length);
      return Decoration.set([
        Decoration.line({ class: 'cm-error-line' }).range(transaction.state.doc.lineAt(position).from),
      ]);
    }
    return decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/* ── Statusline ─────────────────────────────────────────── */
const modeEl = document.getElementById('mode');
const dirtyCountEl = document.getElementById('dirty-count');
const songNameEl = document.getElementById('song-name');
const saveStateEl = document.getElementById('save-state');
const runBtn = document.getElementById('run-btn');
const stopBtn = document.getElementById('stop-btn');
const updateBtn = document.getElementById('update-btn');
const diagnosticsEl = document.getElementById('diagnostics');
const diagnosticMessageEl = document.getElementById('diagnostic-message');
const masterLevelEl = document.getElementById('master-level');
const masterPeakEl = document.getElementById('master-peak');
const limiterStateEl = document.getElementById('limiter-state');
const queueStatusEl = document.getElementById('queue-status');
let isPlaying = false;
let evalGeneration = 0;
let currentCols = 1;
let performanceMode = false;
let meterFrame = 0;
let masterLevel = -1;
let masterPeak = -1;
let limiterLabel = '';

function schedulerCycle() {
  try {
    const cycle = Number(editor.repl.scheduler.now());
    return Number.isFinite(cycle) ? cycle : 0;
  } catch (_) {
    return 0;
  }
}

let cachedSectionSource = null;
let cachedSections = [];
let cachedSelectionSource = null;
let cachedSelectionName = null;
let cachedSelection = null;

function sectionsFor(source) {
  if (source !== cachedSectionSource) {
    cachedSectionSource = source;
    cachedSections = parseSections(source);
  }
  return cachedSections;
}

/* Section selection is app state (per song, in localStorage), not song text —
   picking a section must never dirty the document. The `const songPart` line
   in older songs is read once as a seed and never written back. */
const SONG_PART_STORE = 'strood_song_part_v1';
let selectedSectionName = null;
let lastEvaluatedSectionName = null;

function readStoredSongParts() {
  try {
    const value = JSON.parse(localStorage.getItem(SONG_PART_STORE) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function songPartKey() {
  return currentSongName || 'Untitled';
}

function setSelectedSectionName(name) {
  selectedSectionName = name || null;
  const store = readStoredSongParts();
  if (selectedSectionName) store[songPartKey()] = selectedSectionName;
  else delete store[songPartKey()];
  try { localStorage.setItem(SONG_PART_STORE, JSON.stringify(store)); } catch {}
}

function initSelectedSection(code) {
  const store = readStoredSongParts();
  const key = songPartKey();
  selectedSectionName = Object.hasOwn(store, key)
    ? store[key] || null
    : selectedSongSection(code)?.name || null;
}

function selectedSectionIn(source) {
  if (!selectedSectionName) return null;
  if (selectedSectionName === 'Full song') return { name: 'Full song', start: 0 };
  if (source !== cachedSelectionSource || selectedSectionName !== cachedSelectionName) {
    cachedSelectionSource = source;
    cachedSelectionName = selectedSectionName;
    cachedSelection = parseSections(source).find(({ name }) => name === selectedSectionName) || null;
  }
  return cachedSelection;
}

function graphPerformanceSnapshot() {
  const currentCode = getAllCode();
  const source = lastEvalCode || currentCode;
  const sections = sectionsFor(source);
  const totalCycles = Math.max(0, ...sections.map(({ end }) => end));
  const selected = selectedSectionIn(currentCode);
  let cycle = selected?.start || 0;
  if (isPlaying) {
    const elapsed = Math.max(0, schedulerCycle() - playbackSchedulerCycle);
    const loopedSection = sections.find(({ name }) => name === activeLoopedSectionName);
    cycle = loopedSection
      ? cycleWithinSection(loopedSection, playbackSourceCycle - loopedSection.start + elapsed)
      : playbackSourceCycle + elapsed;
  }
  if (totalCycles) cycle = ((cycle % totalCycles) + totalCycles) % totalCycles;
  return {
    playing: isPlaying,
    paused: isPlaying && (pauseRequested || !audioIsRunning()),
    cycle,
    sections,
    currentSection: sectionAtCycle(sections, cycle),
    queuedSection: queuedSectionName,
    loopedSection: loopedSectionName,
  };
}

function syncGraphPerformance() {
  graphController?.setPerformanceState(graphPerformanceSnapshot());
}

function updateMode(currentCode = null) {
  const audioPaused = isPlaying && (pauseRequested || !audioIsRunning());
  const playbackDirty = isPlaying && !queuedUpdateTimer
    && (currentCode ?? getAllCode()) !== lastEvalCode;
  const showPlay = !isPlaying || audioPaused;
  modeEl.textContent = audioPaused ? 'PAUSED' : (isPlaying ? 'PLAYING' : 'STOPPED');
  modeEl.className = isPlaying && !audioPaused ? 'playing' : 'stopped';
  runBtn.querySelector('.transport-icon-play').toggleAttribute('hidden', !showPlay);
  runBtn.querySelector('.transport-icon-pause').toggleAttribute('hidden', showPlay);
  runBtn.setAttribute('aria-label', showPlay ? 'Play' : 'Pause');
  runBtn.title = showPlay ? 'Play (Ctrl+Enter)' : 'Pause';
  stopBtn.disabled = !isPlaying;
  updateBtn.hidden = !isPlaying || !playbackDirty;
  updateBtn.textContent = 'Update';
  updateBtn.title = 'Update playing song (Ctrl+Enter)';
  if (!isPlaying) {
    clearQueuedUpdate();
  }
  syncGraphPerformance();
}

function setSaveState(label, state = '') {
  saveStateEl.textContent = label;
  saveStateEl.className = `save-state ${state}`.trim();
  saveStateEl.hidden = !label;
}

function updateDocumentState(code = getAllCode()) {
  documentDirty = code !== lastSavedCode;
  songNameEl.textContent = currentSongName || 'Untitled';
  setSaveState(documentDirty ? 'Unsaved' : '', documentDirty ? 'unsaved' : '');
  saveStateEl.disabled = !documentDirty;
  saveStateEl.title = documentDirty ? 'Review unsaved changes' : '';
  updateMode(code);
  window.onbeforeunload = documentDirty ? () => true : null;
  if (!documentDirty && typeof pendingExternalUpdate?.code === 'string') {
    const update = pendingExternalUpdate;
    // CodeMirror change listeners must not dispatch another document change
    // synchronously. Re-check both state and identity after this update ends.
    queueMicrotask(() => {
      if (!documentDirty && pendingExternalUpdate === update) applyExternalUpdate(update);
    });
  }
}

function clearDiagnostic() {
  diagnosticsEl.hidden = true;
  diagnosticMessageEl.textContent = '';
  [editor.editor, ...secondaryEditors.map((entry) => entry.view)].forEach((view) => {
    view.dispatch({ effects: setErrorLine.of(null) });
  });
}

function showDiagnostic(error) {
  const location = inferErrorLine(error);
  diagnosticMessageEl.textContent = describeError(error);
  diagnosticsEl.hidden = false;
  if (location) {
    const line = Math.max(1, Math.min(location.line, editor.editor.state.doc.lines));
    const position = editor.editor.state.doc.line(line).from;
    [editor.editor, ...secondaryEditors.map((entry) => entry.view)].forEach((view) => {
      view.dispatch({ effects: setErrorLine.of(position) });
    });
    editor.editor.dispatch({ effects: EditorView.scrollIntoView(position, { y: 'center' }) });
  }
}

function updateDirtyCount() {
  if (!documentDirty) {
    dirtyCountEl.textContent = '';
    return;
  }
  let count = 0;
  try {
    const field = editor.editor.state.field(dirtyLineField, false);
    if (field) {
      const iter = field.iter();
      while (iter.value) { count++; iter.next(); }
    }
  } catch (_) {}
  secondaryEditors.forEach((e) => {
    try {
      const field = e.view.state.field(dirtyLineField, false);
      if (field) {
        const iter = field.iter();
        while (iter.value) { count++; iter.next(); }
      }
    } catch (_) {}
  });
  dirtyCountEl.textContent = count > 0 ? `${count} changed` : '';
}

// Dirty count updated on change via listener (see below), not polled

/* ── Prebake ────────────────────────────────────────────── */
async function prebake() {
  await evalScope(
    evalScope,
    import('@strudel/core'),
    import('@strudel/draw'),
    import('@strudel/mini'),
    import('@strudel/tonal'),
    import('@strudel/webaudio'),
  );
  await registerSynthSounds();
  ensureMasterEngine();
  const [, result] = await Promise.all([
    prepareOptionalSystems(getAllCode()),
    loadSamplePacks(
      getAllCode(),
      samples,
      (url) => loadBuffer(url, getAudioContext(), 'local audio'),
    ),
  ]);
  if (result.failed) showToast('Some remote samples are unavailable. Built-in synths still work.');
}

/* ── StrudelMirror ──────────────────────────────────────── */
const editor = new StrudelMirror({
  root: document.getElementById('editor'),
  defaultOutput: webaudioOutput,
  getTime: () => getAudioContext().currentTime,
  ...createSchedulerTimer(window),
  transpiler,
  initialCode: localStorage.getItem('strudel_code') ?? initialSongCode,
  drawTime: [-1, 1],
  prebake,
  onUpdateState: (state) => {
    const wasPlaying = isPlaying;
    isPlaying = state.started;
    if (wasPlaying && !isPlaying) silenceMasterEngine();
    if (!isPlaying) pauseRequested = false;
    updateMode();
    if (wasPlaying !== isPlaying) restartMasterMeter();
  },
  onError: (error) => {
    console.error(error);
    showDiagnostic(error);
  },
});

// Strudel's drawer queries the complete pattern window every animation frame.
// Twenty frames per second keeps the score fluid without competing with audio scheduling.
const DRAW_FRAME_INTERVAL = 50;
const drawFrame = editor.drawer.framer.onFrame;
let lastDrawFrame = -Infinity;
editor.drawer.framer.onFrame = (time) => {
  if (document.hidden || time - lastDrawFrame < DRAW_FRAME_INTERVAL) return;
  lastDrawFrame = time;
  drawFrame(time);
};

/* ── Custom theme (max color variety for Strudel code) ── */
const customThemeColors = EditorView.theme({
  '&': { color: '#bfbdb6', backgroundColor: 'transparent' },
  '.cm-gutters': { backgroundColor: 'transparent', color: '#3d4455' },
  '.cm-content': { caretColor: '#e6b450' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#e6b450' },
  '.cm-activeLine': { backgroundColor: '#00000050' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#6c7380' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionLayer .cm-selectionBackground, .cm-content ::selection': {
    background: 'rgba(230, 180, 80, 0.18) !important',
  },
  '.cm-selectionMatch': { backgroundColor: '#1a1f29' },
}, { dark: true });

const customHighlight = HighlightStyle.define([
  // Labels ($:) — bright coral pink, the section markers
  { tag: t.labelName,                          color: '#f07178' },
  // Keywords (const, let, import, =>, return)
  { tag: t.keyword,                            color: '#c792ea' },
  { tag: t.operatorKeyword,                    color: '#c792ea' },
  // Function calls (note, stack, setcpm, superimpose)
  { tag: t.function(t.variableName),           color: '#ffcb6b' },
  // Property names (.sound, .gain, .lpf, .room, .color)
  { tag: t.propertyName,                       color: '#89ddff' },
  // Strings ("sawtooth", "<[f2 ~ ...]>")
  { tag: t.string,                             color: '#c3e88d' },
  { tag: t.special(t.string),                  color: '#95e6cb' },
  // Numbers (.8, 150, 0.1, 2100)
  { tag: t.number,                             color: '#ff9e64' },
  // Comments (// VOCAL, // BASS)
  { tag: t.comment,                            color: '#546e7a', fontStyle: 'italic' },
  // Operators (+, -, *, /, =, =>)
  { tag: t.operator,                           color: '#f29668' },
  // Brackets and punctuation
  { tag: t.bracket,                            color: '#636d83' },
  { tag: t.paren,                              color: '#636d83' },
  { tag: t.squareBracket,                      color: '#636d83' },
  { tag: t.brace,                              color: '#636d83' },
  { tag: t.punctuation,                        color: '#636d83' },
  // Variables
  { tag: t.variableName,                       color: '#b3b1ad' },
  { tag: t.definition(t.variableName),         color: '#82aaff' },
  // Booleans & atoms
  { tag: [t.atom, t.bool],                     color: '#c792ea' },
  { tag: t.special(t.variableName),            color: '#e6b450' },
  // Types & classes
  { tag: t.typeName,                           color: '#39bae6' },
  { tag: t.className,                          color: '#ffcb6b' },
  // Meta & attributes
  { tag: t.meta,                               color: '#ffcb6b' },
  { tag: t.attributeName,                      color: '#c792ea' },
  // Invalid
  { tag: t.invalid,                            color: '#ff3333' },
]);

let wrapEnabled = true;
const documentChangeListener = EditorView.updateListener.of((viewUpdate) => {
  if (!viewUpdate.docChanged) return;
  syncDocumentChanges(editor.editor, viewUpdate.transactions);
  updateDocumentState(viewUpdate.state.doc.toString());
  debouncedSave();
  updateDirtyCount();
  graphController?.scheduleRefresh();
});

editor.editor.dispatch({
  effects: [
    StateEffect.appendConfig.of([
      customThemeColors,
      Prec.highest(syntaxHighlighting(customHighlight)),
      dirtyLineField,
      errorLineField,
      ...scoreVisualExtensions,
      ...inlineControlExtensions,
      documentChangeListener,
    ]),
    compartments.isLineWrappingEnabled.reconfigure(extensions.isLineWrappingEnabled(true)),
  ],
});

/* ── HMR: receive external file changes ────────────────── */
function applyExternalUpdate({ code, version }) {
  pendingExternalUpdate = null;
  lastSavedCode = code;
  currentSongVersion = version || currentSongVersion;
  replaceAllCode(code);
  localStorage.setItem('strudel_code', code);
  updateDocumentState();
  clearAllDirtyLines();
  showToast('Updated from disk');
}

if (import.meta.hot) {
  import.meta.hot.on('strudel:update', ({ name, code, version }) => {
    if (name && name !== currentSongName) return;
    if (code === getAllCode()) return;
    if (documentDirty) {
      pendingExternalUpdate = { code, version };
      setSaveState('File changed on disk', 'failed');
      showToast('The song changed on disk. Save to resolve the conflict or reopen it.');
      return;
    }
    applyExternalUpdate({ code, version });
  });
}

/* ── Word Wrap (Ctrl+W) ────────────────────────────────── */

function setWrap(enabled) {
  wrapEnabled = enabled;
  editor.editor.dispatch({
    effects: compartments.isLineWrappingEnabled.reconfigure(
      extensions.isLineWrappingEnabled(enabled)
    ),
  });
  secondaryEditors.forEach((e) => {
    e.view.dispatch({
      effects: compartments.isLineWrappingEnabled.reconfigure(
        extensions.isLineWrappingEnabled(enabled)
      ),
    });
  });
}

/* ── Multi-column (auto-distribute code across panels) ── */
function clearAllDirtyLines() {
  editor.editor.dispatch({ effects: clearDirtyLines.of(null) });
  secondaryEditors.forEach((e) => {
    e.view.dispatch({ effects: clearDirtyLines.of(null) });
  });
  updateDirtyCount();
}

function dirtyLinePositions(view) {
  const positions = [];
  try {
    const field = view.state.field(dirtyLineField, false);
    if (!field) return positions;
    const iter = field.iter();
    while (iter.value) {
      positions.push(iter.from);
      iter.next();
    }
  } catch (_) {}
  return positions;
}

function flashCommittedLines() {
  window.clearTimeout(appliedLineTimer);
  for (const view of allEditorViews()) {
    const positions = dirtyLinePositions(view);
    if (positions.length) view.dispatch({ effects: flashAppliedLines.of(positions) });
  }
  appliedLineTimer = window.setTimeout(() => {
    allEditorViews().forEach((view) => view.dispatch({ effects: clearAppliedLines.of(null) }));
    document.body.dataset.updateState = '';
  }, 720);
}

function clearQueuedUpdate() {
  if (queuedUpdateTimer) window.clearTimeout(queuedUpdateTimer);
  queuedUpdateTimer = 0;
  queuedTargetCycle = null;
  queuedSectionName = null;
  pendingCueStartCycle = null;
  pendingCueSchedulerCycle = null;
  queueStatusEl.textContent = '';
  if (document.body.dataset.updateState === 'queued') document.body.dataset.updateState = '';
  syncGraphPerformance();
}

function stopPlayback() {
  evalGeneration += 1;
  clearQueuedUpdate();
  editor.stop();
}

/** Work out which section the next evaluation starts from and whether the timeline recues. */
function planEvaluationCue(allCode, autostart) {
  const sections = parseSections(allCode);
  const selectedSection = selectedSectionIn(allCode);
  const loopedSection = sections.find(({ name }) => name === loopedSectionName) || null;
  const loopChanged = loopedSectionName !== activeLoopedSectionName;
  const hasPendingCue = Number.isFinite(pendingCueStartCycle);
  const cueStart = hasPendingCue ? pendingCueStartCycle : selectedSection?.start;
  const loopCueCycle = loopedSection
    ? cycleWithinSection(loopedSection, (cueStart ?? loopedSection.start) - loopedSection.start)
    : null;
  const loopOffset = loopedSection ? loopCueCycle - loopedSection.start : 0;
  const shouldCueTimeline = Boolean(selectedSection && (
    (autostart && !isPlaying) ||
    lastEvaluatedSongName !== currentSongName ||
    selectedSection.name !== lastEvaluatedSectionName ||
    loopChanged ||
    hasPendingCue
  ));
  return { selectedSection, loopedSection, cueStart, loopCueCycle, loopOffset, shouldCueTimeline };
}

async function performEvaluation(allCode, autostart) {
  const evalToken = evalGeneration;
  let visualizerGeneration = null;
  const previousEvalCode = lastEvalCode;
  const previousActiveLoop = activeLoopedSectionName;
  const {
    selectedSection,
    loopedSection,
    cueStart,
    loopCueCycle,
    loopOffset,
    shouldCueTimeline,
  } = planEvaluationCue(allCode, autostart);
  if (shouldCueTimeline) songCueTimeline += 1;
  lastEvalCode = allCode;
  clearDiagnostic();
  editor.flash();
  window.clearTimeout(appliedLineTimer);
  appliedLineTimer = 0;
  allEditorViews().forEach((view) => view.dispatch({ effects: clearAppliedLines.of(null) }));
  document.body.dataset.updateState = 'applying';
  try {
    const tracks = parseTracks(allCode);
    ensureMasterEngine();
    await Promise.all([
      ensureAudioReady({ resume: !pauseRequested }),
      prepareOptionalSystems(allCode),
      loadSamplePacks(
        allCode,
        samples,
        (url) => loadBuffer(url, getAudioContext(), 'local audio'),
      ),
    ]);
    // Stop was pressed while audio/samples were still preparing — starting
    // the REPL now would restart playback the user just stopped.
    if (evalToken !== evalGeneration) {
      lastEvalCode = previousEvalCode;
      activeLoopedSectionName = previousActiveLoop;
      document.body.dataset.updateState = '';
      updateMode();
      return;
    }
    let performanceCode = routeTracksForPlayback(allCode, tracks);
    if (loopedSection) {
      performanceCode += `\nall(pattern => pattern.ribbon(${loopedSection.start}, ${loopedSection.end - loopedSection.start}).early(${loopOffset}).timeline(${songCueTimeline}))`;
    } else if (selectedSection) {
      performanceCode += `\nall(pattern => pattern.early(${cueStart}).timeline(${songCueTimeline}))`;
    }
    const cueSchedulerCycle = pendingCueSchedulerCycle ?? schedulerCycle();
    visualizerGeneration = globalThis.__stroodBeginVisualizerGeneration?.();
    await editor.repl.evaluate(performanceCode, autostart);
    if (shouldCueTimeline) {
      playbackSourceCycle = loopCueCycle ?? cueStart;
      playbackSchedulerCycle = cueSchedulerCycle;
    }
    activeLoopedSectionName = loopedSection?.name || null;
    pendingCueStartCycle = null;
    pendingCueSchedulerCycle = null;
    queuedSectionName = null;
    lastEvaluatedSongName = currentSongName;
    lastEvaluatedSectionName = selectedSection?.name ?? null;
    editorsContainer.dataset.evaluatedLength = String(allCode.length);
    if (getAllCode() === allCode) {
      flashCommittedLines();
      clearAllDirtyLines();
      document.body.dataset.updateState = 'applied';
    } else {
      document.body.dataset.updateState = 'pending';
      queueStatusEl.textContent = 'newer edits pending';
    }
    updateDocumentState();
    syncGraphPerformance();
    if (visualizerGeneration != null) {
      requestAnimationFrame(() => {
        globalThis.__stroodCommitVisualizerGeneration?.(visualizerGeneration);
      });
    }
  } catch (error) {
    if (visualizerGeneration != null) {
      globalThis.__stroodAbortVisualizerGeneration?.(visualizerGeneration);
    }
    lastEvalCode = previousEvalCode;
    activeLoopedSectionName = previousActiveLoop;
    loopedSectionName = previousActiveLoop;
    pendingCueStartCycle = null;
    pendingCueSchedulerCycle = null;
    queuedSectionName = null;
    updateMode();
    document.body.dataset.updateState = 'failed';
    showDiagnostic(error);
    throw error;
  }
}

function cueSectionFor(allCode, cueSectionName) {
  return cueSectionName
    ? parseSections(allCode).find(({ name }) => name === cueSectionName)
    : null;
}

function activeLoopSection(allCode) {
  return parseSections(lastEvalCode || allCode)
    .find(({ name }) => name === activeLoopedSectionName);
}

/** Decide when a queued update lands: the end of the playing section, or the next cycle. */
function queuedUpdateTiming(allCode, cueSectionName, finishCurrentSection) {
  const scheduler = editor.repl.scheduler;
  const now = Number(scheduler.now());
  const cps = Number(scheduler.cps) || 1;
  const selected = selectedSectionIn(allCode);
  const performance = graphPerformanceSnapshot();
  // Selecting the section that is already playing (e.g. looping it in place)
  // is not a jump — only a selection pointing somewhere else queues one.
  const sectionSelectionChanged = (selected?.name ?? null) !== lastEvaluatedSectionName
    && selected?.name !== performance.currentSection?.name;
  const waitsForSectionEnd = finishCurrentSection || Boolean(cueSectionName) || sectionSelectionChanged;
  const currentPlaybackSection = waitsForSectionEnd ? performance.currentSection : null;
  const timing = currentPlaybackSection
    ? sectionEndTiming(now, cps, currentPlaybackSection, performance.cycle)
    : nextCycleTiming(now, cps, -12);
  return { timing, currentPlaybackSection, selected, sectionSelectionChanged };
}

function queueEvaluation(allCode, autostart, options) {
  const { cueSectionName, cueStartCycle, preserveLoopPosition, finishCurrentSection } = options;
  const { timing, currentPlaybackSection, selected, sectionSelectionChanged } =
    queuedUpdateTiming(allCode, cueSectionName, finishCurrentSection);
  const activeLoop = activeLoopSection(allCode);
  clearQueuedUpdate();
  queuedSectionName = cueSectionName || (sectionSelectionChanged ? selected?.name || null : null);
  const cueSection = cueSectionFor(allCode, cueSectionName);
  if (Number.isFinite(cueStartCycle)) pendingCueStartCycle = cueStartCycle;
  else if (cueSection && !preserveLoopPosition) pendingCueStartCycle = cueSection.start;
  if (preserveLoopPosition && activeLoop) {
    pendingCueStartCycle = cycleWithinSection(
      activeLoop,
      timing.targetCycle - playbackSchedulerCycle,
    );
  }
  queuedTargetCycle = timing.targetCycle;
  pendingCueSchedulerCycle = currentPlaybackSection ? timing.targetCycle : null;
  queueStatusEl.textContent = '';
  document.body.dataset.updateState = 'queued';
  queuedUpdateTimer = window.setTimeout(() => {
    queuedUpdateTimer = 0;
    queuedTargetCycle = null;
    queueStatusEl.textContent = '';
    performEvaluation(getAllCode(), autostart).catch(() => {});
  }, timing.milliseconds);
  updateMode();
}

function applyImmediateCue(allCode, { cueSectionName, cueStartCycle, preserveLoopPosition }) {
  const cueSection = cueSectionFor(allCode, cueSectionName);
  if (Number.isFinite(cueStartCycle)) {
    pendingCueStartCycle = cueStartCycle;
    pendingCueSchedulerCycle = schedulerCycle();
  } else if (cueSection && !preserveLoopPosition) pendingCueStartCycle = cueSection.start;
  if (preserveLoopPosition && activeLoopedSectionName) {
    const activeLoop = activeLoopSection(allCode);
    if (activeLoop) {
      pendingCueStartCycle = cycleWithinSection(
        activeLoop,
        schedulerCycle() - playbackSchedulerCycle,
      );
    }
  }
}

async function evaluateAll(
  autostart = true,
  {
    immediate = false,
    cueSectionName = null,
    cueStartCycle = null,
    preserveLoopPosition = false,
    finishCurrentSection = false,
  } = {},
) {
  const allCode = getAllCode();
  saveRecoverySnapshot(currentSongName, allCode, 'run');
  const cue = { cueSectionName, cueStartCycle, preserveLoopPosition };
  if (isPlaying && !immediate) {
    queueEvaluation(allCode, autostart, { ...cue, finishCurrentSection });
    return;
  }
  clearQueuedUpdate();
  applyImmediateCue(allCode, cue);
  await performEvaluation(allCode, autostart);
}

function allEditorViews() {
  return [editor.editor, ...secondaryEditors.map((entry) => entry.view)];
}

function stampDocumentLength(view) {
  view.contentDOM.dataset.documentLength = String(view.state.doc.length);
}

function syncDocumentChanges(sourceView, transactions) {
  if (syncingEditors) return;
  const changed = transactions.filter((transaction) => transaction.docChanged);
  if (!changed.length) return;
  syncingEditors = true;
  try {
    for (const transaction of changed) {
      for (const target of allEditorViews()) {
        if (target === sourceView) continue;
        target.dispatch({ changes: transaction.changes });
      }
    }
  } finally {
    allEditorViews().forEach(stampDocumentLength);
    syncingEditors = false;
  }
}

function replaceAllCode(code) {
  const current = editor.editor.state.doc.toString();
  if (current === code) return;
  editor.editor.dispatch({
    changes: { from: 0, to: current.length, insert: code },
    selection: { anchor: 0 },
  });
}

function createSecondaryEditor(initialCode = editor.code, columnIndex = 1) {
  const panel = document.createElement('div');
  panel.className = 'editor-panel';
  panel.setAttribute('aria-label', `Song code editor, column ${columnIndex + 1}`);
  editorsContainer.appendChild(panel);

  const view = initEditor({
    root: panel,
    initialCode,
    onEvaluate: () => evaluateAll(),
    onStop: stopPlayback,
    onChange: (update) => {
      if (update.docChanged) syncDocumentChanges(view, update.transactions);
    },
  });

  view.dispatch({
    effects: [
      StateEffect.appendConfig.of([
        dirtyLineField,
        errorLineField,
        secHighlightField,
        ...scoreVisualExtensions,
        ...inlineControlExtensions,
        customThemeColors,
        Prec.highest(syntaxHighlighting(customHighlight)),
      ]),
      compartments.isLineWrappingEnabled.reconfigure(extensions.isLineWrappingEnabled(wrapEnabled)),
    ],
  });
  stampDocumentLength(view);

  view.dom.addEventListener('keydown', onEditorKeydown, { capture: true });
  view.contentDOM.setAttribute('aria-label', `Song code, column ${columnIndex + 1}`);
  view.scrollDOM.tabIndex = 0;
  bindPlaybackScrollGuard(view);
  const entry = { view, root: panel };
  secondaryEditors.push(entry);
  return entry;
}

function setColumnCount(n) {
  const code = getAllCode();
  while (secondaryEditors.length) {
    const removed = secondaryEditors.pop();
    releaseRippleScroller(removed.view.scrollDOM);
    removed.view.destroy();
    removed.root.remove();
  }

  currentCols = n;
  _primaryScroller = null;
  for (let i = 1; i < n; i++) createSecondaryEditor(code, i);

  requestAnimationFrame(() => {
    const views = allEditorViews();
    views.forEach((view, index) => {
      const lineNumber = Math.max(1, Math.ceil((view.state.doc.lines * index) / n));
      const position = view.state.doc.line(lineNumber).from;
      view.dispatch({ effects: EditorView.scrollIntoView(position, { y: 'start' }) });
    });
  });
}

async function togglePlaybackPause() {
  if (!isPlaying) return;
  if (pauseRequested || !audioIsRunning()) {
    pauseRequested = false;
    try {
      await ensureAudioReady();
    } catch (error) {
      pauseRequested = true;
      throw error;
    }
  } else {
    pauseRequested = true;
    updateMode();
    const context = activeAudioContext || getAudioContext();
    await context.suspend();
    silenceMasterEngine();
  }
  updateMode();
}

function toggleSectionLoop(sectionName) {
  const section = parseSections(getAllCode()).find(({ name }) => name === sectionName);
  if (!section) return;
  const disabling = loopedSectionName === sectionName;
  if (!disabling) {
    const performance = graphPerformanceSnapshot();
    const preserveCurrentPosition = isPlaying && performance.currentSection?.name === sectionName;
    loopedSectionName = sectionName;
    clearQueuedUpdate();
    setSelectedSectionName(sectionName);
    pauseRequested = false;
    evaluateAll(true, {
      immediate: !preserveCurrentPosition,
      cueSectionName: preserveCurrentPosition ? null : sectionName,
      cueStartCycle: preserveCurrentPosition ? section.start : null,
      finishCurrentSection: preserveCurrentPosition,
    }).catch(showDiagnostic);
    return;
  }

  loopedSectionName = null;
  clearQueuedUpdate();
  syncGraphPerformance();
  if (isPlaying) {
    evaluateAll(true, {
      immediate: true,
      preserveLoopPosition: true,
    }).catch(showDiagnostic);
  }
}

const visualizerController = createInlineVisualizerController();

function applyImmediateTrackMix(code) {
  const graph = buildSongGraph(code);
  for (const track of graph.tracks) {
    const audible = !track.muted && (graph.soloKey === 'all' || graph.soloKey === track.key);
    setOrbitAudibility(track.orbit, audible);
  }
}

const graphButton = document.getElementById('graph-view-btn');

function graphControllerOptions() {
  return {
    root: document.getElementById('graph-view'),
    editors: editorsContainer,
    codeButton: document.getElementById('code-view-btn'),
    graphButton,
    getCode: getAllCode,
    getSongKey: () => currentSongName || 'Untitled',
    onCodeChange: (
      code,
      { immediate = false, section = null, deferPlayback = false, trackControl = null } = {},
    ) => {
      if (section && loopedSectionName) loopedSectionName = null;
      if (isPlaying && trackControl) applyImmediateTrackMix(code);
      replaceAllCode(code);
      if (isPlaying && !deferPlayback) {
        evaluateAll(true, {
          immediate,
          cueSectionName: section,
          finishCurrentSection: Boolean(section),
        }).catch(() => {});
      } else syncGraphPerformance();
    },
    onPlaySection: (section) => {
      if (loopedSectionName) loopedSectionName = null;
      clearQueuedUpdate();
      setSelectedSectionName(section);
      pauseRequested = false;
      evaluateAll(true, {
        immediate: true,
        cueSectionName: section,
      }).catch(showDiagnostic);
    },
    onSelectSection: (section, { immediate = false } = {}) => {
      if (loopedSectionName) loopedSectionName = null;
      setSelectedSectionName(section);
      if (isPlaying) {
        evaluateAll(true, {
          immediate,
          cueSectionName: section === 'Full song' ? null : section,
          finishCurrentSection: section !== 'Full song',
        }).catch(() => {});
      } else syncGraphPerformance();
    },
    getSelectedSectionName: () => selectedSectionName,
    onToggleSectionLoop: toggleSectionLoop,
  };
}

graphController = createGraphViewController(graphControllerOptions());

function setMeterScale(element, next, previous) {
  const rounded = Math.round(next * 100) / 100;
  if (rounded !== previous) element.style.transform = `scaleX(${rounded})`;
  return rounded;
}

function scheduleMeterUpdate() {
  meterFrame = isPlaying ? window.setTimeout(updateMasterMeter, 50) : 0;
}

function updateMasterMeter() {
  meterFrame = 0;
  if (document.hidden) {
    return;
  }
  let meter = { rmsDb: -Infinity, peakDb: -Infinity, compressionDb: 0, limiterDb: 0 };
  if (isPlaying && audioIsRunning()) {
    try {
      meter = readMasterMeter();
    } catch (_) {}
  }
  const level = Math.max(0, Math.min(1, (meter.rmsDb + 60) / 60));
  const peak = Math.max(0, Math.min(1, (meter.peakDb + 60) / 60));
  masterLevel = setMeterScale(masterLevelEl, level, masterLevel);
  const peakPercent = Math.round(peak * 100);
  if (peakPercent !== masterPeak) {
    masterPeak = peakPercent;
    masterPeakEl.style.left = `${peakPercent}%`;
  }
  const hot = meter.peakDb > -1.1 || meter.limiterDb < -0.2;
  const nextLimiterLabel = hot ? `lim ${meter.limiterDb.toFixed(1)} dB` : '';
  if (nextLimiterLabel !== limiterLabel) {
    limiterLabel = nextLimiterLabel;
    limiterStateEl.textContent = limiterLabel;
    limiterStateEl.classList.toggle('hot', hot);
  }
  syncGraphPerformance();
  scheduleMeterUpdate();
}

function restartMasterMeter() {
  if (meterFrame) window.clearTimeout(meterFrame);
  meterFrame = 0;
  updateMasterMeter();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    markAudioOutputForWake();
    if (meterFrame) {
      window.clearTimeout(meterFrame);
      meterFrame = 0;
    }
  } else if (!document.hidden && !meterFrame) {
    updateMasterMeter();
  }
  if (!document.hidden) wakeAudioAfterFocus();
});

/* ── Ripples (canvas-based, one canvas per scroller) ──────── */

const reducedRippleMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const RIPPLE_DURATION = 400; // ms per ripple animation
const MAX_ACTIVE_RIPPLES = 96;
const rippleCanvases = new Map(); // scroller -> { canvas, ctx, w, h }
const activeRipples = []; // { scroller, x, y, color, gain, startTime }
let rippleRAF = 0; // 0 = not running
const _byScroller = new Map(); // reused each frame to avoid alloc

function releaseRippleScroller(scroller) {
  const entry = rippleCanvases.get(scroller);
  entry?.canvas.remove();
  rippleCanvases.delete(scroller);
  for (let index = activeRipples.length - 1; index >= 0; index -= 1) {
    if (activeRipples[index].scroller === scroller) activeRipples.splice(index, 1);
  }
  if (!activeRipples.length && rippleRAF) {
    cancelAnimationFrame(rippleRAF);
    rippleRAF = 0;
  }
}

function getOrCreateRippleCanvas(scroller) {
  let entry = rippleCanvases.get(scroller);
  if (entry) return entry;
  const canvas = document.createElement('canvas');
  canvas.className = 'ripple-canvas';
  scroller.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  entry = { canvas, ctx, w: 0, h: 0 };
  rippleCanvases.set(scroller, entry);
  return entry;
}

/** Keep each ripple canvas to the visible editor viewport instead of the full document. */
function syncCanvasSize(scroller, entry) {
  const w = scroller.clientWidth;
  const h = scroller.clientHeight;
  if (w !== entry.w || h !== entry.h) {
    entry.canvas.width = w;
    entry.canvas.height = h;
    entry.canvas.style.width = w + 'px';
    entry.canvas.style.height = h + 'px';
    entry.w = w;
    entry.h = h;
  }
  entry.canvas.style.transform = `translate(${scroller.scrollLeft}px, ${scroller.scrollTop}px)`;
}

function spawnRipple(scroller, x, y, color, gain) {
  getOrCreateRippleCanvas(scroller);
  if (activeRipples.length >= MAX_ACTIVE_RIPPLES) activeRipples.shift();
  activeRipples.push({ scroller, x, y, color, gain, startTime: performance.now() });
  // Start draw loop if not already running
  if (!rippleRAF) rippleRAF = requestAnimationFrame(drawRipples);
}

/** Group ripples by scroller, prune expired (swap-remove: O(1) per removal) */
function groupRipplesByScroller(now) {
  _byScroller.clear();
  let i = 0;
  while (i < activeRipples.length) {
    const r = activeRipples[i];
    if (now - r.startTime >= RIPPLE_DURATION) {
      activeRipples[i] = activeRipples[activeRipples.length - 1];
      activeRipples.pop();
      continue;
    }
    if (!_byScroller.has(r.scroller)) _byScroller.set(r.scroller, []);
    _byScroller.get(r.scroller).push(r);
    i++;
  }
  return _byScroller;
}

/**
 * Cull ripples outside the scroller viewport and batch the rest by
 * color+lineWidth to minimise canvas state changes.
 */
function batchRipplesByStyle(scroller, ripples, now) {
  // Visible region for culling
  const vx0 = scroller.scrollLeft - 150;
  const vy0 = scroller.scrollTop - 150;
  const vx1 = vx0 + scroller.clientWidth + 300;
  const vy1 = vy0 + scroller.clientHeight + 300;

  const colorGroups = new Map(); // "color|lineWidth" -> [{x,y,radius,opacity}]
  for (const r of ripples) {
    if (r.x < vx0 || r.x > vx1 || r.y < vy0 || r.y > vy1) continue;

    const t = (now - r.startTime) / RIPPLE_DURATION; // 0→1
    const opacity = 0.4 * (1 - t);
    if (opacity < 0.02) continue; // skip near-invisible ripples

    const g = Math.max(0.1, Math.min(r.gain, 1.5));
    const maxSize = 30 + g * 80;
    const scale = 0.3 + t * 1.2; // 0.3→1.5
    const radius = (maxSize / 2) * scale;
    const border = (4 + g * 4) * (1 - t * 0.5);
    const lw = border | 0; // quantise lineWidth to int for better batching
    const key = r.color + '|' + lw;

    let group = colorGroups.get(key);
    if (!group) { group = { color: r.color, lw, items: [] }; colorGroups.set(key, group); }
    group.items.push({
      x: r.x - scroller.scrollLeft,
      y: r.y - scroller.scrollTop,
      radius,
      opacity,
    });
  }
  return colorGroups;
}

/** Draw each batch: one beginPath + multiple arcs per stroke call */
function strokeRippleBatches(ctx, colorGroups) {
  for (const { color, lw, items } of colorGroups.values()) {
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;

    // Sub-batch by similar opacity (quantised to 0.05 steps)
    const opacityBuckets = new Map(); // quantised opacity -> [items]
    for (const item of items) {
      const qo = Math.round(item.opacity * 20) / 20;
      let bucket = opacityBuckets.get(qo);
      if (!bucket) { bucket = []; opacityBuckets.set(qo, bucket); }
      bucket.push(item);
    }

    for (const [qo, bucket] of opacityBuckets) {
      ctx.globalAlpha = qo;
      ctx.beginPath();
      for (const item of bucket) {
        ctx.moveTo(item.x + item.radius, item.y);
        ctx.arc(item.x, item.y, item.radius, 0, Math.PI * 2);
      }
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}

function drawRipples() {
  rippleRAF = 0;
  if (editorsContainer.hidden || document.hidden || reducedRippleMotion.matches) {
    activeRipples.length = 0;
    for (const { canvas, ctx, w, h } of rippleCanvases.values()) {
      ctx.clearRect(0, 0, w || canvas.width, h || canvas.height);
    }
    return;
  }
  const now = performance.now();
  const byScroller = groupRipplesByScroller(now);

  // Draw ripples — canvas covers full scroll extent, only draw near viewport
  for (const [scroller, ripples] of byScroller) {
    const entry = rippleCanvases.get(scroller);
    if (!entry) continue;
    syncCanvasSize(scroller, entry);
    const ctx = entry.ctx;
    ctx.clearRect(0, 0, entry.w, entry.h);
    strokeRippleBatches(ctx, batchRipplesByStyle(scroller, ripples, now));
  }

  // Clear canvases that had ripples last frame but don't now
  for (const [scroller, entry] of rippleCanvases) {
    if (!byScroller.has(scroller)) {
      const ctx = entry.ctx;
      ctx.clearRect(0, 0, entry.w, entry.h);
    }
  }

  // Keep loop alive only while there are active ripples
  if (activeRipples.length > 0) {
    rippleRAF = requestAnimationFrame(drawRipples);
  }
}

/** Convert viewport coords to scroller-relative coords */
function viewportToScroller(scroller, vx, vy) {
  const rect = scroller.getBoundingClientRect();
  return {
    x: vx - rect.left + scroller.scrollLeft,
    y: vy - rect.top + scroller.scrollTop,
  };
}

/** Resolve scroller + scroller-relative center of a token */
let _primaryScroller = null;
const _secScrollerCache = new WeakMap();
const _resolveResult = { scroller: null, x: 0, y: 0 }; // reused object

function resolveHapPosition(loc) {
  try {
    const start = editor.editor.coordsAtPos(loc.start);
    const end = editor.editor.coordsAtPos(loc.end);
    if (start && end) {
      if (!_primaryScroller) _primaryScroller = editor.editor.dom.querySelector('.cm-scroller');
      const cx = (start.left + end.left) / 2;
      const cy = (start.top + start.bottom) / 2;
      const pos = viewportToScroller(_primaryScroller, cx, cy);
      _resolveResult.scroller = _primaryScroller;
      _resolveResult.x = pos.x;
      _resolveResult.y = pos.y;
      return _resolveResult;
    }
  } catch (_) {}
  for (let i = 0; i < secondaryEditors.length; i++) {
    try {
      const secView = secondaryEditors[i].view;
      const start = secView.coordsAtPos(loc.start);
      const end = secView.coordsAtPos(loc.end);
      if (start && end) {
        let scroller = _secScrollerCache.get(secView);
        if (!scroller) { scroller = secView.dom.querySelector('.cm-scroller'); _secScrollerCache.set(secView, scroller); }
        const cx = (start.left + end.left) / 2;
        const cy = (start.top + start.bottom) / 2;
        const pos = viewportToScroller(scroller, cx, cy);
        _resolveResult.scroller = scroller;
        _resolveResult.x = pos.x;
        _resolveResult.y = pos.y;
        return _resolveResult;
      }
    } catch (_) {}
  }
  return null;
}

/**
 * Find the location in a hap that represents the actual note/beat/trigger,
 * not parameter atoms from .color("magenta"), .sound("sawtooth"), etc.
 *
 * Every string arg in the chain gets mini-parsed, so locations include atoms
 * like "magenta", "sawtooth", "#ff8844", ".25" etc. We only want locations
 * that are musical notes (a4, f2, gs5…) or triggers (t) or sample names (bd, hh…).
 */
const NOTE_RE = /^[a-gA-G][sfb#]?\d+$/;

/** Return true if a location text represents a note or drum trigger */
function isMusicalLocation(text) {
  if (NOTE_RE.test(text)) return true;
  if (text === 't') return true;
  return false;
}

// Cache: location start→end → isMusical result. Invalidated on eval.
let locationClassCache = new Map(); // key: "start:end" → boolean
let locationCacheCode = ''; // tracks which eval the cache belongs to

/** Filter a hap's locations to only musical ones (notes, triggers, sample names) */
function filterMusicalLocations(hap) {
  if (!hap.context?.locations || !lastEvalCode) return hap;

  // Invalidate cache when code changes
  if (lastEvalCode !== locationCacheCode) {
    locationClassCache = new Map();
    locationCacheCode = lastEvalCode;
  }

  // Classify each location (cached)
  const noteLocs = [];
  const sampleLocs = [];
  const sValue = hap.value?.s;

  for (const loc of hap.context.locations) {
    if (loc.start < 0 || loc.end > lastEvalCode.length) continue;
    const key = `${loc.start}:${loc.end}`;
    let cached = locationClassCache.get(key);
    if (cached === undefined) {
      const text = lastEvalCode.slice(loc.start, loc.end);
      cached = { text, isMusical: isMusicalLocation(text) };
      locationClassCache.set(key, cached);
    }
    if (cached.isMusical) {
      noteLocs.push(loc);
    } else if (sValue && cached.text === sValue) {
      sampleLocs.push(loc);
    }
  }

  // If we found notes/triggers, use those (ignore sample name like "sawtooth", "piano")
  // If we found NO notes, the sample name IS the trigger (e.g. "bd", "hh", "sd")
  const filtered = noteLocs.length > 0 ? noteLocs : sampleLocs;
  if (filtered.length === hap.context.locations.length) return hap;
  return { ...hap, context: { ...hap.context, locations: filtered } };
}

function findNoteLocation(hap) {
  if (!hap.context?.locations || !lastEvalCode) return null;

  // Pass 1: find a musical note name or trigger 't'
  for (const loc of hap.context.locations) {
    if (loc.start < 0 || loc.end > lastEvalCode.length) continue;
    const text = lastEvalCode.slice(loc.start, loc.end);
    if (NOTE_RE.test(text)) return loc;
    if (text === 't') return loc;
  }

  // Pass 2: match the hap's sample/sound name (bd, sd, hh, etc.)
  const sValue = hap.value?.s;
  if (sValue) {
    for (const loc of hap.context.locations) {
      if (loc.start < 0 || loc.end > lastEvalCode.length) continue;
      const text = lastEvalCode.slice(loc.start, loc.end);
      if (text === sValue) return loc;
    }
  }

  return null;
}

/**
 * Ripple tracking. No setInterval, no grouping, no frequency math.
 * Each hap gets its own entry keyed by time span + source position.
 * Ripples emit on the highlight frame at a fixed rate.
 */
const liveHaps = new Map(); // uid -> { loc, color, gain, lastEmit }
const RIPPLE_SUSTAIN_INTERVAL = 500; // ms between ripples for held notes

const _origHighlight = editor.highlight.bind(editor);
const HIGHLIGHT_INTERVAL = 100; // 10fps is sufficient for score tracking
// Must stay well inside graph-view's 90ms sustain grace, which relies on
// repeated dispatches to keep held notes alive.
const GRAPH_ACTIVITY_INTERVAL = 33;
let lastHighlightTime = 0;
let lastGraphActivityTime = 0;
let lastGraphCycleTime = null;
const graphPlaybackView = document.getElementById('graph-view');

function graphHapsForFrame(activeHaps, time) {
  const cycleTime = Number(time);
  const graphHaps = collectGraphActivityHaps(
    activeHaps,
    editor.drawer.visibleHaps || [],
    lastGraphCycleTime,
    cycleTime,
  );
  lastGraphCycleTime = cycleTime;
  return graphHaps;
}

function musicalHapsFrom(haps) {
  const musicalHaps = [];
  for (const hap of haps) {
    const filtered = filterMusicalLocations(hap);
    if (filtered.context?.locations?.length) musicalHaps.push(filtered);
  }
  return musicalHaps;
}

function updateOnsets(musicalHaps, nowMs) {
  currentHapIds.clear();
  for (const hap of musicalHaps) {
    if (!hap.context?.locations || !hap.whole) continue;
    const uid = hapUid(hap);
    currentHapIds.add(uid);
    if (!activeHapIds.has(uid)) {
      activeHapIds.add(uid);
      onsetTimestamps.set(uid, nowMs);
    }
  }
  for (const uid of activeHapIds) {
    if (!currentHapIds.has(uid)) {
      activeHapIds.delete(uid);
      onsetTimestamps.delete(uid);
    }
  }
}

function dispatchGraphActivity(haps, time, nowMs) {
  if (!graphPlaybackView || graphPlaybackView.hidden) return;
  const activations = new Map();
  for (const hap of haps) {
    if (!hap.context?.locations || !hap.whole) continue;
    const onsetTime = onsetTimestamps.get(hapUid(hap));
    const onset = onsetTime !== undefined && nowMs - onsetTime < ONSET_FLASH_MS;
    for (const loc of hap.context.locations) {
      if (loc.start < 0 || loc.end > lastEvalCode.length || loc.start >= loc.end) continue;
      const key = `${loc.start}:${loc.end}`;
      const previous = activations.get(key);
      activations.set(key, {
        from: loc.start,
        to: loc.end,
        label: lastEvalCode.slice(loc.start, loc.end),
        color: hap.value?.color || previous?.color || '#ffffff',
        onset: onset || previous?.onset || false,
      });
    }
  }
  document.dispatchEvent(new CustomEvent('strood:note-activity', {
    detail: { time, activations: [...activations.values()] },
  }));
}

/** Stable UID for a hap — avoid per-frame string concat */
function hapUid(hap) {
  return hap.whole.begin * 1e6 + hap.whole.end; // numeric key, no string alloc
}

function solidPlaybackMark(color) {
  return `background:${color};color:#ffffff;outline:none;box-shadow:none`;
}

function playbackMarkColor(hap, nowMs) {
  const onsetTime = hap.whole ? onsetTimestamps.get(hapUid(hap)) : undefined;
  return onsetTime !== undefined && nowMs - onsetTime < ONSET_FLASH_MS
    ? '#ffffff'
    : (hap.value?.color ?? 'var(--foreground)');
}

/**
 * CodeMirror only needs decorations for source locations currently on screen.
 * Filtering here prevents dense off-screen tracks from rebuilding decoration sets.
 */
function hapsInVisibleRanges(haps, visibleRanges) {
  const visibleHaps = [];
  for (const hap of haps) {
    const locations = hap.context?.locations;
    if (!locations?.length) continue;
    if (locations.some((loc) => visibleRanges.some((range) => loc.end >= range.from && loc.start <= range.to))) {
      visibleHaps.push(hap);
    }
  }
  return visibleHaps;
}

/** Playback decorations for one secondary editor, clipped to its document and viewport */
function secondaryHighlightMarks(view, haps, nowMs) {
  const docLen = view.state.doc.length;
  const secRanges = view.visibleRanges;
  const marks = [];
  for (const originalHap of haps) {
    const hap = filterMusicalLocations(originalHap);
    if (!hap.context?.locations || !hap.whole) continue;
    const color = playbackMarkColor(hap, nowMs);
    const style = solidPlaybackMark(color);
    for (const loc of hap.context.locations) {
      const from = loc.start;
      const to = loc.end;
      const isVisible = secRanges.some((range) => to >= range.from && from <= range.to);
      if (isVisible && from >= 0 && to <= docLen && from < to) {
        marks.push(Decoration.mark({ attributes: { style } }).range(from, to));
      }
    }
  }
  return marks;
}

/** Ripples — onset fires immediately, held notes pulse at slow sustain rate */
function emitHapRipples(haps, now) {
  if (document.hidden || editorsContainer.hidden || reducedRippleMotion.matches) {
    liveHaps.clear();
    currentRippleIds.clear();
    return;
  }
  currentRippleIds.clear();

  for (const hap of haps) {
    if (!hap.context?.locations || !hap.whole) continue;
    const noteLoc = findNoteLocation(hap);
    if (!noteLoc) continue;

    const uid = hap.whole.begin * 1e9 + hap.whole.end * 1e3 + noteLoc.start;
    currentRippleIds.add(uid);

    const isNew = !liveHaps.has(uid);
    if (isNew) {
      liveHaps.set(uid, {
        loc: noteLoc,
        color: hap.value?.color ?? 'white',
        gain: hap.value?.gain ?? 0.5,
        lastEmit: 0,
      });
    }

    const e = liveHaps.get(uid);
    // Emit immediately on onset, then at slow sustain rate
    if (isNew || now - e.lastEmit >= RIPPLE_SUSTAIN_INTERVAL) {
      const pos = resolveHapPosition(e.loc);
      if (pos) spawnRipple(pos.scroller, pos.x, pos.y, e.color, e.gain);
      e.lastEmit = now;
    }
  }

  for (const [uid] of liveHaps) {
    if (!currentRippleIds.has(uid)) liveHaps.delete(uid);
  }
}

editor.highlight = function (haps, time) {
  const nowMs = performance.now();
  const graphVisible = graphPlaybackView && !graphPlaybackView.hidden;
  const editorHighlightDue = nowMs - lastHighlightTime >= HIGHLIGHT_INTERVAL;

  if (graphVisible) {
    // Skipped frames leave lastGraphCycleTime untouched, so the next
    // processed frame's onset window still covers the gap.
    if (nowMs - lastGraphActivityTime < GRAPH_ACTIVITY_INTERVAL) return;
    lastGraphActivityTime = nowMs;
    const graphMusicalHaps = musicalHapsFrom(graphHapsForFrame(haps, time));
    updateOnsets(graphMusicalHaps, nowMs);
    dispatchGraphActivity(graphMusicalHaps, time, nowMs);
    return;
  }

  lastGraphCycleTime = null;
  if (!editorHighlightDue) return;
  lastHighlightTime = nowMs;
  const musicalHaps = musicalHapsFrom(haps);
  updateOnsets(musicalHaps, nowMs);

  if (nowMs < playbackScrollGuardUntil) return;

  const visibleHaps = hapsInVisibleRanges(musicalHaps, editor.editor.visibleRanges);

  // Every playback mark is a flat solid block with white text. Onsets briefly
  // use a white background, then the block takes the event colour.
  const mixedHaps = visibleHaps.map((hap) => {
    const color = playbackMarkColor(hap, nowMs);
    return { ...hap, value: { ...hap.value, color, markcss: solidPlaybackMark(color) } };
  });
  _origHighlight(mixedHaps, time);

  // Distribute highlights to secondary editors
  if (currentCols > 1 && secondaryEditors.length > 0) {
    for (let i = 0; i < secondaryEditors.length; i++) {
      const sec = secondaryEditors[i];
      const marks = secondaryHighlightMarks(sec.view, haps, nowMs);
      try {
        sec.view.dispatch({ effects: setSecHighlights.of(Decoration.set(marks, true)) });
      } catch (_) {}

    }
  }

  emitHapRipples(visibleHaps, performance.now());
};

function setPerformanceMode(enabled) {
  performanceMode = Boolean(enabled);
  document.body.classList.toggle('performance-mode', performanceMode);
  document.body.dataset.performance = performanceMode ? 'on' : 'off';
  requestAnimationFrame(() => allEditorViews().forEach((view) => view.requestMeasure()));
}

/* ── Keyboard handler (all shortcuts) ───────────────────── */
const CTRL_HANDLED_KEYS = ['Enter', 'm', 'w', '1', '2', '3', 'u', '.', 's', 'p', 'o', 'n', 'f'];

const CTRL_SHORTCUTS = new Map([
  ['Enter', () => { evaluateAll().catch(() => {}); }], // evaluate
  ['m', (view) => { toggleLineComment(view); }], // mute (toggle line comment)
  ['w', () => { setWrap(!wrapEnabled); }], // toggle word wrap
  ['1', () => { setColumnCount(1); }], // column count
  ['2', () => { setColumnCount(2); }],
  ['3', () => { setColumnCount(3); }],
  ['u', () => { evaluateAll(true, { immediate: true }).catch(() => {}); }], // update live
  ['.', () => { stopPlayback(); }], // stop
  ['s', () => { saveSong(); }], // save song
  ['p', () => { openPatchEditor().catch(showDiagnostic); }], // toggle patch editor
  ['o', () => { showSongBrowser(); }], // open/load song
  ['n', () => newSong()], // new song
]);

async function onEditorKeydown(e) {
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && CTRL_HANDLED_KEYS.includes(e.key)) e.stopPropagation();

  const view = e.currentTarget.cmView?.view || editor.editor;

  if (ctrl && e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    setPerformanceMode(!performanceMode);
    return;
  }

  const shortcut = ctrl ? CTRL_SHORTCUTS.get(e.key) : undefined;
  if (!shortcut) return;
  e.preventDefault();
  await shortcut(view);
}

/* ── Save / Load songs (file-backed via /api/songs) ──── */
// The 20Hz meter tick calls this during playback; CodeMirror's Text is
// immutable, so caching by doc reference is exact.
function getAllCode() {
  const doc = editor.editor.state.doc;
  if (doc !== cachedAllCodeDoc) {
    cachedAllCodeDoc = doc;
    cachedAllCode = doc.toString();
  }
  return cachedAllCode;
}

async function saveSong() {
  if (startupLoadPromise) await startupLoadPromise;
  const name = currentSongName || await promptDialog({
    title: 'Save song',
    label: 'Song name',
    confirmLabel: 'Save',
  });
  if (!name) return;
  const code = getAllCode();
  setSaveState('Saving…');
  saveRecoverySnapshot(currentSongName || name, code, 'before save');
  try {
    let result;
    try {
      result = await writeSong(name, code, currentSongName === name ? currentSongVersion : null);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'version_conflict') throw error;
      const overwrite = await confirmDialog({
        title: 'Song changed on disk',
        message: 'Save your version over the disk copy? The disk copy will remain in recovery history.',
        confirmLabel: 'Save my version',
        danger: true,
      });
      if (!overwrite) {
        pendingExternalUpdate = { name };
        setSaveState('Conflict unresolved', 'failed');
        return false;
      }
      result = await writeSong(name, code, null);
    }
    currentSongName = name;
    currentSongVersion = result.version;
    lastSavedCode = code;
    pendingExternalUpdate = null;
    localStorage.setItem('strudel_song_name', name);
    localStorage.setItem('strudel_code', code);
    clearRecoverySnapshots(name);
    import.meta.hot?.send('strudel:open', { name, code });
    updateDocumentState();
    showToast(`Saved ${name}`);
    return true;
  } catch (error) {
    setSaveState('Save failed', 'failed');
    showDiagnostic(error);
    return false;
  }
}

function loadSong(code, name = null, version = null, savedCode = code) {
  replaceAllCode(code);
  clearAllDirtyLines();
  localStorage.setItem('strudel_code', code);
  if (name) {
    currentSongName = name;
    currentSongVersion = version;
    lastSavedCode = savedCode;
    localStorage.setItem('strudel_song_name', name);
    import.meta.hot?.send('strudel:open', { name, code });
  } else {
    currentSongName = null;
    currentSongVersion = null;
    lastSavedCode = savedCode;
    localStorage.removeItem('strudel_song_name');
  }
  initSelectedSection(code);
  pendingExternalUpdate = null;
  clearDiagnostic();
  updateDocumentState();
  graphController?.refresh();
  closeSongBrowser();
}

async function deleteSong(name) {
  if (!(await confirmDialog({
    title: 'Delete song',
    message: `Move “${name}” to Strood’s recoverable trash?`,
    confirmLabel: 'Move to trash',
    danger: true,
  }))) return;
  try {
    await removeSong(name);
    if (currentSongName === name) loadSong('', null, null, '');
    await showSongBrowser();
    showToast(`${name} moved to trash`);
  } catch (error) { showDiagnostic(error); }
}

let songBrowserEl = null;
let songBrowserPreviousFocus = null;

function createUnsavedDiffView() {
  const diff = document.createElement('div');
  diff.className = 'unsaved-diff';
  diff.setAttribute('aria-label', 'Changes since the last save');
  for (const row of diffLines(lastSavedCode, getAllCode())) {
    const element = document.createElement('div');
    element.className = `unsaved-diff-row ${row.type}`;
    if (row.type === 'skip') {
      element.textContent = `${row.count} unchanged line${row.count === 1 ? '' : 's'}`;
      diff.appendChild(element);
      continue;
    }
    const oldLine = document.createElement('span');
    oldLine.className = 'unsaved-diff-line';
    oldLine.textContent = row.oldLine || '';
    const newLine = document.createElement('span');
    newLine.className = 'unsaved-diff-line';
    newLine.textContent = row.newLine || '';
    const marker = document.createElement('span');
    marker.className = 'unsaved-diff-marker';
    marker.textContent = row.type === 'add' ? '+' : (row.type === 'remove' ? '−' : '');
    const code = document.createElement('span');
    code.className = 'unsaved-diff-code';
    code.textContent = row.text || ' ';
    element.append(oldLine, newLine, marker, code);
    diff.appendChild(element);
  }
  return diff;
}

function reviewUnsavedChanges({ beforeAction = null } = {}) {
  const choices = beforeAction
    ? [
      { value: 'back', label: 'Back' },
      { value: 'save', label: 'Save changes', primary: true },
      { value: 'discard', label: 'Discard', danger: true },
    ]
    : [
      { value: null, label: 'Close' },
      { value: 'save', label: 'Save changes', primary: true },
    ];
  return choiceDialog({
    title: `Unsaved changes · ${currentSongName || 'Untitled'}`,
    message: `Compared with the last saved copy${beforeAction ? ` before ${beforeAction}` : ''}.`,
    content: createUnsavedDiffView(),
    choices,
    className: 'app-dialog-wide',
  });
}

async function prepareToReplaceCurrent(action) {
  if (!documentDirty) return true;
  while (documentDirty) {
    const choice = await choiceDialog({
      title: 'Unsaved changes',
      message: `What should Strood do with changes to “${currentSongName || 'Untitled'}” before ${action}?`,
      choices: [
        { value: null, label: 'Cancel' },
        { value: 'review', label: 'See changes' },
        { value: 'save', label: 'Save changes', primary: true },
        { value: 'discard', label: 'Discard', danger: true },
      ],
    });
    if (choice === 'review') {
      const reviewed = await reviewUnsavedChanges({ beforeAction: action });
      if (reviewed === 'back') continue;
      if (reviewed === 'save') {
        if (!(await saveSong())) return false;
        continue;
      }
      return reviewed === 'discard';
    }
    if (choice === 'save') {
      // Loop instead of returning: edits typed while the save was in flight
      // leave the document dirty again and deserve their own pass.
      if (!(await saveSong())) return false;
      continue;
    }
    return choice === 'discard';
  }
  return true;
}

async function newSong() {
  if (!(await prepareToReplaceCurrent('creating a new song'))) return;
  songOpenSerial += 1;
  saveRecoverySnapshot(currentSongName, getAllCode(), 'before new song');
  loadSong('', null, null, '');
  editor.editor.focus();
}

let songOpenSerial = 0;

async function openNamedSong(name) {
  if (!(await prepareToReplaceCurrent(`opening “${name}”`))) return;
  const token = ++songOpenSerial;
  const cleanCode = getAllCode();
  try {
    const song = await readSong(name);
    if (token !== songOpenSerial) return;
    if (getAllCode() !== cleanCode && !(await prepareToReplaceCurrent(`opening “${name}”`))) return;
    if (token !== songOpenSerial) return;
    loadSong(song.code, name, song.version, song.code);
  } catch (error) {
    if (token !== songOpenSerial) return;
    showDiagnostic(error);
  }
}

async function restoreSongVersion(name, code) {
  const token = ++songOpenSerial;
  try {
    const current = await readSong(name);
    if (token !== songOpenSerial) return;
    loadSong(code, name, current.version, current.code);
    setSaveState('Recovered, unsaved', 'unsaved');
    showToast('Recovery opened. Save to make it current.');
  } catch (error) {
    if (token !== songOpenSerial) return;
    showDiagnostic(error);
  }
}

function songAction(label, onClick, className = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `song-action ${className}`.trim();
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

async function showHistory(panel, name, showList) {
  panel.replaceChildren();
  const header = document.createElement('div');
  header.className = 'song-browser-header';
  const title = document.createElement('div');
  title.className = 'song-title';
  title.textContent = `Recovery · ${name}`;
  const back = songAction('Back', showList);
  header.append(title, back);
  panel.appendChild(header);

  try {
    const [diskHistory, localHistory] = await Promise.all([
      listSongHistory(name),
      Promise.resolve(listRecoverySnapshots(name)),
    ]);
    const versions = [
      ...diskHistory.map((item) => ({ ...item, source: 'disk' })),
      ...localHistory.map((item) => ({ id: item.id, createdAt: item.createdAt, source: 'local', code: item.code })),
    ].sort((a, b) => b.createdAt - a.createdAt);
    if (!versions.length) {
      const empty = document.createElement('p');
      empty.className = 'rail-empty';
      empty.textContent = 'No recovery versions yet.';
      panel.appendChild(empty);
      return;
    }
    versions.forEach((version) => {
      const row = document.createElement('div');
      row.className = 'song-row';
      const label = document.createElement('span');
      label.className = 'song-name';
      label.textContent = new Date(version.createdAt).toLocaleString();
      const source = document.createElement('span');
      source.className = 'song-date';
      source.textContent = version.source === 'disk' ? 'saved version' : 'local recovery';
      const restore = songAction('Open', async () => {
        const code = version.source === 'disk' ? await readSongHistory(name, version.id) : version.code;
        await restoreSongVersion(name, code);
      });
      row.append(label, source, restore);
      panel.appendChild(row);
    });
  } catch (error) { showDiagnostic(error); }
}

async function showSongBrowser() {
  if (songBrowserEl) closeSongBrowser();
  const overlay = document.createElement('div');
  overlay.id = 'song-browser';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Saved songs');
  overlay.tabIndex = -1;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeSongBrowser(); });
  overlay.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeSongBrowser();
    trapFocus(overlay, event);
  });

  const panel = document.createElement('div');
  panel.className = 'song-panel';
  overlay.appendChild(panel);
  document.body.appendChild(overlay);
  songBrowserEl = overlay;
  songBrowserPreviousFocus = document.activeElement;

  const showList = async () => {
    panel.replaceChildren();
    const loading = document.createElement('p');
    loading.className = 'song-empty';
    loading.setAttribute('role', 'status');
    loading.textContent = 'Loading songs…';
    panel.appendChild(loading);
    overlay.focus();
    let songs = [];
    try { songs = await listSongs(); }
    catch (error) {
      if (songBrowserEl !== overlay) return;
      showDiagnostic(error); closeSongBrowser(); return;
    }
    if (songBrowserEl !== overlay) return;
    panel.replaceChildren();

    const header = document.createElement('div');
    header.className = 'song-browser-header';
    const title = document.createElement('div');
    title.className = 'song-title';
    title.textContent = songs.length ? 'Saved songs' : 'No saved songs';
    const search = document.createElement('input');
    search.className = 'song-search';
    search.type = 'search';
    search.placeholder = 'Filter songs';
    search.setAttribute('aria-label', 'Filter saved songs');
    const close = songAction('Close', closeSongBrowser);
    header.append(title, search, close);
    panel.appendChild(header);

    const rows = document.createElement('div');
    panel.appendChild(rows);
    const renderRows = (query = '') => {
      rows.replaceChildren();
      const matches = songs.filter((song) => song.name.toLowerCase().includes(query.trim().toLowerCase()));
      if (!matches.length) {
        const empty = document.createElement('p');
        empty.className = 'song-empty';
        empty.setAttribute('role', 'status');
        empty.textContent = songs.length ? 'No songs match your search.' : 'Create a song to start your library.';
        rows.appendChild(empty);
      }
      matches.forEach((song) => {
        const row = document.createElement('div');
        row.className = 'song-row';
        const label = document.createElement('button');
        label.type = 'button';
        label.className = 'song-name';
        label.textContent = song.name;
        label.addEventListener('click', () => openNamedSong(song.name));
        const date = document.createElement('span');
        date.className = 'song-date';
        date.textContent = new Date(song.mtime).toLocaleDateString();
        const actions = document.createElement('span');
        actions.className = 'song-actions';
        actions.append(
          songAction('History', () => showHistory(panel, song.name, showList)),
          songAction('Duplicate', async () => {
            const copyName = await promptDialog({
              title: 'Duplicate song',
              label: 'New song name',
              value: `${song.name} copy`,
              confirmLabel: 'Duplicate',
            });
            if (!copyName) return;
            try { const source = await readSong(song.name); await writeSong(copyName, source.code); await showList(); }
            catch (error) { showDiagnostic(error); }
          }),
          songAction('Rename', async () => {
            const nextName = await promptDialog({
              title: 'Rename song',
              label: 'Song name',
              value: song.name,
              confirmLabel: 'Rename',
            });
            if (!nextName || nextName === song.name) return;
            try {
              await renameSong(song.name, nextName);
              if (currentSongName === song.name) {
                currentSongName = nextName;
                localStorage.setItem('strudel_song_name', nextName);
                updateDocumentState();
              }
              await showList();
            } catch (error) { showDiagnostic(error); }
          }),
          songAction('Delete', () => deleteSong(song.name), 'danger'),
        );
        row.append(label, date, actions);
        rows.appendChild(row);
      });
    };
    search.addEventListener('input', () => renderRows(search.value));
    renderRows();

    const footer = document.createElement('div');
    footer.className = 'song-new';
    const newButton = document.createElement('button');
    newButton.type = 'button';
    newButton.className = 'control control-primary';
    newButton.textContent = 'New song';
    newButton.addEventListener('click', newSong);
    footer.appendChild(newButton);
    panel.appendChild(footer);
    search.focus();
  };

  await showList();
}

function closeSongBrowser() {
  if (songBrowserEl) { songBrowserEl.remove(); songBrowserEl = null; }
  if (songBrowserPreviousFocus?.isConnected) songBrowserPreviousFocus.focus();
  else editor.editor.focus();
  songBrowserPreviousFocus = null;
}

editor.editor.dom.addEventListener('keydown', onEditorKeydown, { capture: true });
editor.editor.contentDOM.setAttribute('aria-label', 'Song code');
editor.editor.scrollDOM.tabIndex = 0;
stampDocumentLength(editor.editor);
bindPlaybackScrollGuard(editor.editor);
editorsContainer.addEventListener('strood:inline-control-commit', () => {
  if (isPlaying) evaluateAll().catch(() => {});
});
document.addEventListener('strood:patch-sound-focus', (event) => {
  const sound = event.detail?.sound || null;
  document.body.dataset.patchSound = sound || '';
  document.querySelectorAll('.cm-inline-choice').forEach((choice) => {
    choice.classList.toggle('is-patch-linked', Boolean(sound && choice.dataset.smartValue === sound));
  });
  allEditorViews().forEach((view) => view.dispatch({ effects: setPatchSoundLink.of(sound) }));
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && performanceMode && !document.querySelector('[role="dialog"]')) {
    setPerformanceMode(false);
  }
}, { capture: true });
document.getElementById('diagnostic-close').addEventListener('click', clearDiagnostic);
runBtn.addEventListener('click', () => {
  if (isPlaying) {
    togglePlaybackPause().catch(showDiagnostic);
    return;
  }
  evaluateAll().catch(() => {});
});
stopBtn.addEventListener('click', () => {
  if (!isPlaying) return;
  stopPlayback();
});
updateBtn.addEventListener('click', () => {
  evaluateAll().catch(() => {});
});
document.getElementById('save-btn').addEventListener('click', saveSong);
saveStateEl.addEventListener('click', async () => {
  if (!documentDirty) return;
  if (await reviewUnsavedChanges() === 'save') await saveSong();
});
document.getElementById('open-btn').addEventListener('click', showSongBrowser);
document.getElementById('new-btn').addEventListener('click', newSong);
document.getElementById('patch-btn').addEventListener('click', () => openPatchEditor().catch(showDiagnostic));
songNameEl.addEventListener('click', showSongBrowser);
updateMode();
updateMasterMeter();
visualizerController.refresh();

/* ── Startup: restore last synced song from disk ────────── */
startupLoadPromise = (async () => {
  const songName = localStorage.getItem('strudel_song_name') || DEFAULT_SONG_NAME;
  const displayedCode = getAllCode();
  const token = ++songOpenSerial;
  try {
    const song = await readSong(songName);
    if (token !== songOpenSerial) return;
    if (getAllCode() !== displayedCode) {
      // The user typed before the disk copy arrived. Keep their buffer and
      // adopt the song's identity so the next save runs the If-Match check.
      currentSongName = songName;
      currentSongVersion = song.version;
      lastSavedCode = song.code;
      localStorage.setItem('strudel_song_name', songName);
      updateDocumentState();
      return;
    }
    loadSong(song.code, songName, song.version, song.code);
  } catch (error) {
    if (token !== songOpenSerial) return;
    lastSavedCode = '';
    currentSongName = null;
    currentSongVersion = null;
    const missingSong = error instanceof ApiError && error.status === 404;
    if (missingSong) localStorage.removeItem('strudel_song_name');
    updateDocumentState();
    if (!missingSong) {
      showDiagnostic(error);
      return;
    }

    // A deleted cached song used to strand an empty editor as Untitled forever.
    // Recover a still-blank buffer, but never replace code typed while startup ran.
    if (displayedCode.trim() || getAllCode() !== displayedCode) return;
    if (songName !== DEFAULT_SONG_NAME) {
      try {
        const fallback = await readSong(DEFAULT_SONG_NAME);
        if (token !== songOpenSerial || getAllCode() !== displayedCode) return;
        loadSong(fallback.code, DEFAULT_SONG_NAME, fallback.version, fallback.code);
        return;
      } catch (fallbackError) {
        if (token !== songOpenSerial) return;
        if (!(fallbackError instanceof ApiError) || fallbackError.status !== 404) {
          showDiagnostic(fallbackError);
          return;
        }
      }
    }

    if (getAllCode() === displayedCode) {
      loadSong(initialSongCode, null, null, initialSongCode);
    }
  }
})();
