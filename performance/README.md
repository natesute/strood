# Playback optimisation, 5 September 2026

This pass targets the measured costs of a four-track synth song with four visualisers at 1440 × 900 in Chromium. It keeps the existing animation rates and audio scheduling. The source changes are compared with `ef0e9619da5bf8e54108c0c0586add50a0a6ba68`, with the preceding UI polish applied equally to the two app shells.

## Changes

- Cloud rendering now shares eleven glyph alpha masks across all colours and stamps them into one reusable pixel buffer. Each tile uploads once instead of issuing thousands of canvas copies. A mathematical upper bound skips noise octaves in cells that cannot contain a cloud. Colour storage remains bounded. Masks preserve the original font and fractional glyph extent; their positions round to device pixels inside the tile while camera and wind motion remain continuous.
- Interference visualisers cache spatial sine/cosine components for held chords. Frames then need multiplications and two phase calculations per source. Changing geometry uses the direct equation; the cache is created after three stable frames and released when visualisers are disabled or removed.
- Graph mirrors copy only new source frames, stop scheduling while paused/stopped/hidden, and restart on playback or visibility changes. Their backing buffers follow the displayed size and device pixel ratio. Layout reads happen during viewport/node changes, outside the frame loop.
- Song differences remove unchanged prefixes and suffixes before building the LCS table. A small edit in a long file no longer allocates a table for the entire song. Unchanged documents return immediately.

## Measurement method

`profile.cjs` runs three fresh browser contexts. Each plays the same sample-free fixture in Code, then Graph, then stops playback with Graph visible. Each phase settles for 1.5 seconds before an eight-second CDP measurement. Results include main-thread task time, scripting, style/layout, heap size and sampled hot functions. These are local laboratory measurements, not audio-thread CPU or battery-life measurements.

The first baseline cooled substantially across trials, so `before.json` and the intermediate `raster.json` remain as exploratory results. The warmed reference and final whole-browser runs also varied substantially, including their unchanged Code control. They do not establish an overall application CPU improvement. Heap readings are not post-GC retained-memory measurements.

Twenty paired cloud tile renders in one browser, alternating order after warmup, measured median time falling from 77.70 ms to 14.85 ms, about 5.2× faster. The isolated held-chord calculation measured about 18× faster in both interleaved kernel runs. The long-document diff improved in both runs, but its measured ratio varied from about 93× to 12× as machine load increased, so the earlier 93× result should not be treated as a stable expectation.

The changing-chord path measured 8% slower in the first interleaved run and 88% slower in the latest highly variable run. It retains the direct equation with geometry bookkeeping, and no speedup is claimed for that case. Per-sample data is retained in `kernels.json`; a quieter-machine run is needed to establish the remaining overhead. These results support the targeted algorithm changes, but not a claim that every workload is faster.

A separate Chrome DevTools startup trace measured LCP 840 ms and CLS 0.00 before this pass. It found no estimated LCP savings from render-blocking resources, so this work prioritised playback rather than moving small stylesheet requests around. The large upstream editor/Strudel chunks remain.

See [measurement results](results/summary.json) for the final numbers.

## Reproduce

```bash
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
node performance/profile.cjs current
node performance/prepare-reference.cjs
npm --prefix performance/reference run dev -- --host 127.0.0.1 --port 5174 --strictPort
STROOD_PROFILE_URL=http://127.0.0.1:5174 node performance/profile.cjs reference
node performance/cloud-benchmark.cjs
node performance/kernels.mjs
```

Run servers in separate terminals, and run measurements sequentially without browser tests or audio renders competing for resources. The reference checkout and generated WAVs/screenshots are ignored by Git.

## Verification

100 unit tests pass, including numerical equivalence of the interference equation, changing geometry, glyph clipping and alpha blending, and long-document differences. Lint and production build pass; the existing large-bundle warning remains.

The full browser run passed 42 of 43 checks. Subsequent focused checks covered all changed graph/visualiser paths. Two existing test assumptions were made deterministic: pausing a fake clock now uses explicit timestamps, and the highlight test scrolls to the actual vocal-note declaration rather than an arbitrary percentage of the document. Both corrected checks pass. A fresh-context review found no remaining actionable correctness issues after correcting low-zoom glyph sizing and the cold-cache behaviour of changing chords.

## Glass Engine

An original 72-bar, 142 BPM piece inspired by the fractured motion of [Autechre's Gantz Graf](https://autechre.warp.net/release/249375-autechre-gantz-graf?lang=en_GB). Seven synthesised parts move through Ignition, Fracture, Lattice, Vacuum, Overdrive and Afterimage. No external samples are needed.

Open **glass engine** in Strood, switch to Graph, and play. Each scene can be cued or looped. The Lattice excerpt covers bars 24–32: 280 events across all seven orbits, 13.52 seconds, raw peak −8.71 dBFS, raw RMS −25.19 dBFS, with no render errors. The developer renderer uses one isolated OfflineAudioContext because the packaged offline helper mixes contexts for effect sends; this workaround does not alter the application audio engine. The excerpt bypasses Strood's output compressor/limiter.

`node performance/check-song.cjs` checks live playback and graph structure, then renders the excerpt. The MP3 excerpt is in `results/`; the complete song source is in `songs/glass engine.strudel`.

## After Hours

A second, more direct club track: 56 bars at 134 BPM, about 1:40, with eight synthesised parts and four visualisers. The opening hook leads through Lift, Drop, Air, Reload, Double drop and Last call. Live playback and all seven sections compile without errors. The raw offline sections peak between −7.67 and −6.63 dBFS, with no clipping.

Run `node performance/check-after-hours.cjs` for live playback and section checks, then `node performance/render-after-hours.cjs` for the WAV. The full single-pass offline render timed out after 180 seconds. The section renderer keeps the scheduled graph smaller, using eight-bar sections, two bars of effect pre-roll and 2 ms boundary fades. These are export details; the live song plays continuously. As with Glass Engine, the raw export bypasses the app's master compressor and limiter.

`results/after-hours.mp3` is the full listening export, mastered with two-pass loudness normalisation targeting −12 LUFS and −1.2 dBTP. `results/after-hours-drop.mp3` covers bars 4–16, about 21.5 seconds of build and drop. Source and export checks are recorded in `after-hours-check.json`, `after-hours-render.json` and `after-hours-mastering.json`.
