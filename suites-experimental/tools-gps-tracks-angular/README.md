# Tools-GPS-Tracks-Angular Workload

## Description

This workload simulates an offline-capable GPS track analyzer and activity dashboard (`weg-strasse`) built with Angular 19 standalone `@Component`s (`AppComponent`, `GraphsTabComponent`, `InsightsTabComponent`, `DetailsTabComponent`, `CombinedTabComponent`, `EvolutionTabComponent`, `CoursesTabComponent`) and `TrackStateService`. It parses binary and XML activity tracks (`.fit`, `.gpx`, `.tcx`, `.kml`) compressed with `gzip`, persists activity data in IndexedDB, and computes physiological and geospatial analytics rendered via Angular templates (`*ngIf`, `*ngFor`, `ChangeDetectorRef.detectChanges()`) and `uPlot` Canvas charts.

## Benchmark Steps

1. **LoadAndParseFiles**: Fetches, decompresses (`DecompressionStream`), and parses 6 synthetic GPS activity tracks (`.gpx.gz`, `.tcx.gz`, `.fit.gz`), computes track statistics and power/heart-rate duration curves, persists tracks in IndexedDB, and renders the map and metric charts.
2. **DisplayAnalysisMetrics**: Simulates brush selection and hover interactions across telemetry charts, updating track statistics and map segments over the selected range.
3. **DisplayInsights**: Renders the Insights view with power and heart-rate duration curves, physiological training zones, aerobic decoupling / W' balance analytics, and kilometer split tables.
4. **DisplayDetails**: Renders the Details view with device/sensor metadata, lap and gear-shift breakdowns, and editing interactions.
5. **DisplayAggregateMetrics**: Renders the Aggregate view, computing multi-track sliding-window cross-correlations, comparative telemetry tables, and overlaid multi-track charts.
6. **DisplayEvolutionMetrics**: Renders the Evolution and Accumulated views, modeling acute/chronic training load (ATL/CTL/TSB) and plotting multi-metric progression and cumulative timelines.
7. **DisplayCourses**: Creates a multi-waypoint course, matches candidate tracks passing through geospatial gates, and renders course segment leaderboards and corridor comparisons.

## Requirements

Please always compile inside the latest `node` LTS requirement (`>=24.0.0`).

## Building

Run `npm install` inside `/suites-experimental/tools-gps-tracks-angular`, then run `npm run build` to typecheck, generate deterministic compressed test tracks in `test-data/`, bundle the application and sourcemaps into `dist/`, and generate `dist/resources.txt`.

## Develop & Run Locally

1. Run `npm install` inside `/suites-experimental/tools-gps-tracks-angular`.
2. Run `npm run dev` to watch, rebuild on source changes, and start a local development server for `dist/`.

## Running in a JavaScript shell

`index.js` runs the built workload in a JavaScript shell (SpiderMonkey's `js`, or V8's `d8`), from this directory or the repository root:

    js index.js
    d8 --allow-natives-syntax index.js

To run N iterations, each in a fresh global of one VM, as the browser reloads the workload's frame, use `shell-reload.js` from this directory:

    js ../../shell-reload.js -- index.js N

The workload is asynchronous, so it tells `shell-reload.js` when an iteration ends (through `__shellIterationWait()`), and then shuts its page down, dropping its pending timers and frames, so that none of its work runs during the next iteration.

It loads `polyfill.js`, a browser shim, then builds the page from `dist/index.html`: the body's markup, then its module scripts in order, with the import map's `uplot` and `fit-file-parser` bound by a small loader. It runs the Tools-GPS-Tracks-Angular steps of `suites-experimental/suites.mjs` the way the harness's async step runner does, printing a `RESULTS-<step> <ms>` line per step and a `RESULTS-Total <ms>` line. Keep its steps in sync with the suite's. It fails if the page reports an error (including through `console.error`, where Angular's `ErrorHandler` logs) or if any test track fails to import.

The shim serves `fetch()` from `dist/` and gunzips the test tracks in script, during `prepare()`, as the app preloads them there. Canvas contexts keep their state but draw nothing. There is no style or layout: every element is 570px wide, the app's main area in the harness's 800x600 viewport, so the graphs and aggregate charts get the widths they get in a browser, and is as tall as its text. (`--allow-natives-syntax` lets `d8` drain microtasks after each animation frame callback, as a browser does.)
