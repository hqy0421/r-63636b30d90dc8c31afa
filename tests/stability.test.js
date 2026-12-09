import test from 'node:test';
import assert from 'node:assert/strict';
import {
  StationStability,
  sameViewportState,
  normalizeObservation,
  classifyViewportChange,
  normalizeStationTimeout,
} from '../app/metrics/stability.js';
import { ResidencyWalk, walkOptions } from '../app/metrics/walk.js';

function box(key, top, height, visible = height) {
  return { key, top, height, visible };
}

function reading(overrides = {}) {
  const targetKey = overrides.targetKey ?? 'reading-9';
  const targetTop = overrides.targetTop ?? 0;
  const targetHeight = overrides.targetHeight ?? 320;
  const targetVisible = overrides.targetVisible ?? targetHeight;
  return normalizeObservation({
    stamp: 16,
    width: 1390,
    epoch: 1,
    scrollTop: 1000,
    anchorKey: 'reading-9',
    anchorOffset: 0,
    targetKey,
    targetTop,
    targetHeight,
    targetVisible,
    present: true,
    visibleKeys: ['reading-9', 'reading-10'],
    visibleBoxes: [
      box('reading-9', targetTop, targetHeight, targetVisible),
      box('reading-10', 330, 260),
    ],
    ...overrides,
  });
}

function clockGate(options = {}) {
  let clock = options.start ?? 1000;
  const gate = new StationStability({
    frames: options.frames ?? 3,
    timeoutMs: options.timeoutMs ?? 5000,
    epsilonPx: options.epsilonPx,
    now: () => clock,
  });
  return {
    gate,
    get clock() { return clock; },
    advance(ms = 16) { clock += ms; return clock; },
    feed(value, ms = 16) {
      clock += ms;
      const obs = value && typeof value === 'object' && 'state' in value
        ? value.state
        : value;
      const stamped = { ...(obs ?? reading()), stamp: clock };
      return gate.observe(stamped);
    },
  };
}

test('a station completes only after the configured identical frames', () => {
  const harness = clockGate({ frames: 3 });
  const outcomes = [];
  for (let i = 0; i < 3; i++) outcomes.push(harness.feed(reading()));
  assert.equal(harness.gate.outcome, 'stable');
  assert.equal(harness.gate.run.length, 3);
  assert.equal(outcomes.at(-1).complete, true);
  assert.equal(harness.gate.resets, 0);
});

test('an expansion change restarts the run and evidence is the final stable run', () => {
  const harness = clockGate({ frames: 3 });
  harness.feed(reading({ targetHeight: 300 }));
  harness.feed(reading({ targetHeight: 300 }));
  // The note expands: live target box and visible reflow change.
  const expanded = reading({ targetHeight: 900, visibleBoxes: [
    box('reading-9', 0, 900, 900),
    box('reading-10', 910, 260),
  ] });
  const resetOutcome = harness.feed(expanded);
  assert.equal(resetOutcome.changed, true);
  assert.equal(resetOutcome.kind, 'visible-reflow');
  assert.equal(harness.gate.resets, 1);
  assert.equal(harness.gate.run.length, 1);
  harness.feed(expanded);
  const done = harness.feed(expanded);
  assert.equal(done.complete, true);
  assert.equal(harness.gate.run.length, 3);
  assert.ok(harness.gate.run.every(item => item.targetHeight === 900));
  assert.equal(harness.gate.changes[0].framesBeforeReset, 2);
  const summary = harness.gate.summary();
  assert.equal(summary.settled, true);
  assert.equal(summary.stableFrames, 3);
});

test('two consecutive expansions require a full new wait after the last change', () => {
  const harness = clockGate({ frames: 4 });
  harness.feed(reading({ targetHeight: 300 }));
  harness.feed(reading({ targetHeight: 300 }));
  const first = reading({ targetHeight: 600, visibleBoxes: [
    box('reading-9', 0, 600), box('reading-10', 610, 260),
  ] });
  harness.feed(first);
  harness.feed(first); // one stable frame after the first expansion
  const second = reading({ targetHeight: 1100, visibleBoxes: [
    box('reading-9', 0, 1100), box('reading-10', 1110, 260),
  ] });
  const secondReset = harness.feed(second);
  assert.equal(secondReset.changed, true);
  assert.equal(harness.gate.resets, 2);
  assert.equal(harness.gate.changes.length, 2);
  // The reset frame is the first frame of the new run; three more identical
  // frames bring the run to three of the required four.
  harness.feed(second);
  const atThree = harness.feed(second);
  assert.equal(atThree.complete, false);
  assert.equal(harness.gate.run.length, 3);
  const done = harness.feed(second);
  assert.equal(done.complete, true);
  assert.equal(harness.gate.run.length, 4);
  assert.ok(harness.gate.run.every(item => item.targetHeight === 1100));
});

test('width and epoch invalidation is a viewport change that discards old frames', () => {
  const harness = clockGate({ frames: 3 });
  harness.feed(reading({ width: 1390, epoch: 1 }));
  harness.feed(reading({ width: 1390, epoch: 1 }));
  const narrow = reading({
    width: 900, epoch: 2, scrollTop: 400, anchorOffset: 0,
    targetTop: 0, targetHeight: 420,
    visibleKeys: ['reading-9', 'reading-10'],
    visibleBoxes: [box('reading-9', 0, 420), box('reading-10', 430, 300)],
  });
  const outcome = harness.feed(narrow);
  assert.equal(outcome.kind, 'width');
  assert.equal(harness.gate.resets, 1);
  harness.feed(narrow);
  const done = harness.feed(narrow);
  assert.equal(done.complete, true);
  assert.ok(harness.gate.run.every(item => item.width === 900 && item.epoch === 2));
});

test('off-screen reports and non-viewport counters do not erase accumulated frames', () => {
  const harness = clockGate({ frames: 4 });
  const base = reading({ boxReports: 12, nodes: 64, resident: 14 });
  harness.feed(base);
  harness.feed({ ...base, boxReports: 41, nodes: 64, resident: 14 });
  // A reserve-block measurement arrives and bookkeeping counters move, but
  // the read point and visible boxes are untouched.
  harness.feed({ ...base, boxReports: 58, nodes: 71, resident: 16, measured: true });
  const out = harness.feed({ ...base, boxReports: 73 });
  assert.equal(out.changed, false);
  assert.equal(harness.gate.resets, 0);
  assert.equal(harness.gate.run.length, 4);
  assert.equal(out.complete, true);
});

test('sub-pixel jitter within the tolerance is stable; larger geometry moves reset', () => {
  const a = normalizeObservation(reading({ targetTop: 0 }));
  const jitter = normalizeObservation(reading({ targetTop: 0.6 }));
  assert.equal(sameViewportState(a, jitter), true);
  const moved = normalizeObservation(reading({ targetTop: 1.8 }));
  assert.equal(sameViewportState(a, moved), false);
  const otherVisibleOrder = normalizeObservation(reading({ visibleKeys: ['reading-10', 'reading-9'] }));
  assert.equal(sameViewportState(a, otherVisibleOrder), false);
  assert.equal(classifyViewportChange(a, normalizeObservation(reading({ width: 800, epoch: 3 }))), 'width');
});

test('a perpetually changing station times out within the finite budget', () => {
  let clock = 0;
  const gate = new StationStability({ frames: 3, timeoutMs: 100, now: () => clock });
  let last;
  for (let i = 0; i < 20; i++) {
    clock += 20;
    last = gate.observe(reading({
      stamp: clock,
      targetTop: i * 13,
      visibleBoxes: [box('reading-9', i * 13, 320), box('reading-10', 330, 260)],
    }));
    if (last.timedOut) break;
  }
  assert.equal(last.timedOut, true);
  assert.equal(gate.outcome, 'timeout');
  assert.ok(gate.resets >= 3);
  assert.equal(gate.run.length, 1);
});

test('walkOptions validates and defaults the stabilization budget with aliases', () => {
  assert.equal(walkOptions({ frames: 5 }).stationMs, 8000);
  assert.equal(walkOptions({ stationMs: 400 }).stationMs, 400);
  assert.equal(walkOptions({ settleMs: 900 }).stationMs, 900);
  assert.throws(() => walkOptions({ stationMs: 50 }), /stationMs/);
  assert.throws(() => walkOptions({ stationMs: 999999 }), /stationMs/);
  assert.throws(() => walkOptions({ frames: 2 }), /frames/);
});

// --- ResidencyWalk integration with deterministic fakes ---------------------

function makeSnapshot(spec = {}) {
  const boxes = spec.boxes ?? [
    box(spec.targetKey ?? 'reading-1', spec.targetTop ?? 0, spec.targetHeight ?? 320,
      spec.targetVisible ?? spec.targetHeight ?? 320),
  ];
  return {
    anchor: { key: spec.anchorKey ?? boxes[0].key, offset: spec.anchorOffset ?? 0 },
    width: spec.width ?? 1390,
    viewport: 930,
    scrollTop: spec.scrollTop ?? 1000,
    totalHeight: 12000,
    epoch: spec.epoch ?? 1,
    known: 200,
    blocks: 240,
    resident: boxes.length + 6,
    visible: boxes.length,
    dom: spec.dom ?? 60,
    entries: boxes.map(b => ({ key: b.key, kind: 'record', top: b.top, height: b.height, visible: b.visible, nodes: 30 })),
    observer: { boxReports: spec.reports ?? 10, deliveries: 6, discarded: 0, observing: 12, queued: 0 },
    counters: { commits: 3, mounted: 12, evicted: 0, corrections: 0, changed: 2 },
    layoutReadMs: 0.2,
  };
}

function makeWalkHarness(script, { stationKeys = ['reading-1', 'reading-2'], options } = {}) {
  let clock = 5000;
  let tick = 0;
  let currentKey = stationKeys[0];
  let snapshot = makeSnapshot();
  const surface = {
    catalog: {
      identity: { manual: 'estuary-survey', edition: '2026.1' },
      stations: count => stationKeys.slice(0, count),
    },
    inspect: () => snapshot,
    position: () => ({ resident: true, measured: true, height: 320, top: 0, overlap: 320 }),
  };
  const navigation = {
    pending: null,
    place: key => ({ manual: 'estuary-survey', edition: '2026.1', key, offset: 0 }),
    travel: async place => {
      currentKey = place.key;
      tick = 0;
      return { ok: true, key: place.key, elapsed: 11, frames: 2, purpose: 'walk', token: 1 };
    },
  };
  const recorder = {
    mark: () => ({ stamp: clock, frames: 0, commits: 0 }),
    since: () => ({ lost: false, intervals: { count: 12, p95: 18 }, frames: [], commits: [], duration: 220 }),
  };
  const updates = [];
  const walk = new ResidencyWalk(surface, navigation, recorder, report => updates.push(report.status), {
    now: () => clock,
    frame: async () => {
      tick += 1;
      clock += 16;
      snapshot = script(tick, clock, currentKey) ?? snapshot;
      return clock;
    },
  });
  return { walk, updates, get clock() { return clock; }, get currentKey() { return currentKey; } };
}

const stableScript = (_tick, _clock, key) => makeSnapshot({ targetKey: key });

test('walk accepts stable stations with exactly the configured evidence frames', async () => {
  const env = makeWalkHarness(stableScript, { stationKeys: ['reading-1', 'reading-2'] });
  const report = await env.walk.run({ stations: 2, frames: 3, stationMs: 2000 });
  assert.equal(report.status, 'complete');
  assert.equal(report.stations.length, 2);
  for (const station of report.stations) {
    assert.equal(station.status, 'within');
    assert.equal(station.readings.length, 3);
    assert.ok(station.readings.every(item => item.present && item.targetHeight > 0));
    assert.equal(station.stability.resets, 0);
    assert.equal(station.stability.settled, true);
  }
  assert.equal(report.summary.within, 2);
});

test('walk keeps the final stable run after an in-station expansion reset', async () => {
  const script = tick => {
    if (tick <= 2) return makeSnapshot({
      targetKey: 'reading-1', targetHeight: 300,
      boxes: [box('reading-1', 0, 300), box('reading-10', 310, 260)],
    });
    return makeSnapshot({
      targetKey: 'reading-1', targetHeight: 900,
      boxes: [box('reading-1', 0, 900), box('reading-10', 910, 260)],
    });
  };
  const env = makeWalkHarness(script, { stationKeys: ['reading-1'] });
  const report = await env.walk.run({ stations: 2, frames: 3, stationMs: 2000 });
  assert.equal(report.status, 'complete');
  const station = report.stations[0];
  assert.equal(station.status, 'within');
  assert.equal(station.stability.resets, 1);
  assert.equal(station.stability.changes[0].kind, 'visible-reflow');
  assert.equal(station.readings.length, 3);
  assert.ok(station.readings.every(item => item.targetHeight === 900));
  assert.equal(station.ticks, 5);
});

test('a narrowed window invalidating layout holds the station and re-samples at the new width', async () => {
  const script = tick => {
    if (tick <= 2) return makeSnapshot({ width: 1390, epoch: 1, targetHeight: 320 });
    return makeSnapshot({
      width: 900, epoch: 2, scrollTop: 420, targetHeight: 420,
      boxes: [box('reading-1', 0, 420), box('reading-10', 430, 300)],
    });
  };
  const env = makeWalkHarness(script, { stationKeys: ['reading-1'] });
  const report = await env.walk.run({ stations: 2, frames: 3, stationMs: 2000 });
  assert.equal(report.status, 'complete');
  const station = report.stations[0];
  assert.equal(station.stability.changes[0].kind, 'width');
  assert.ok(station.stability.resets >= 1);
  assert.equal(station.key, 'reading-1'); // never advanced to another station
  assert.ok(station.readings.every(item => item.width === 900 && item.epoch === 2));
});

test('a station that never stabilizes is reported incomplete and the walk ends with earlier stations kept', async () => {
  const script = (tick, clock, key) => {
    if (key === 'reading-1') return makeSnapshot({ targetKey: 'reading-1' });
    // reading-2: the viewport geometry changes on every frame.
    return makeSnapshot({
      targetKey: 'reading-2',
      boxes: [box('reading-2', tick * 11, 320), box('reading-11', 330 + tick * 11, 260)],
    });
  };
  const env = makeWalkHarness(script, { stationKeys: ['reading-1', 'reading-2'] });
  const report = await env.walk.run({ stations: 2, frames: 3, stationMs: 200 });
  assert.equal(report.status, 'incomplete');
  assert.match(report.reason, /did not stabilize/);
  assert.equal(report.stations.length, 2);
  assert.equal(report.stations[0].key, 'reading-1');
  assert.equal(report.stations[0].status, 'within');
  assert.equal(report.stations[0].readings.length, 3);
  const failed = report.stations[1];
  assert.equal(failed.key, 'reading-2');
  assert.equal(failed.status, 'incomplete');
  assert.match(failed.reason, /did not stabilize within 200 ms/);
  assert.ok(failed.stability.resets > 3);
  assert.equal(report.summary.within, 1);
  assert.equal(report.summary.incomplete, 1);
  // The report object stays available on the walk for export/inspection.
  assert.equal(env.walk.report, report);
  assert.equal(env.walk.controller, null);
});

test('cancelling a running walk ends it as cancelled', async () => {
  // No injected frame pump: the Node fallback timer path is used.
  let clock = 0;
  const surface = {
    catalog: { identity: { manual: 'm', edition: '1' }, stations: () => ['reading-1', 'reading-2', 'reading-3'] },
    inspect: () => makeSnapshot(),
    position: () => ({ measured: true, resident: true }),
  };
  const navigation = {
    pending: null,
    place: key => ({ key, offset: 0 }),
    travel: async () => ({ ok: true, elapsed: 1, key: 'reading-1' }),
  };
  const recorder = {
    mark: () => ({ stamp: clock, frames: 0, commits: 0 }),
    since: () => ({ lost: false, intervals: { count: 4, p95: 16 } }),
  };
  const walk = new ResidencyWalk(surface, navigation, recorder, () => {});
  const running = walk.run({ stations: 3, frames: 3, stationMs: 2000 });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(walk.cancel('test stop'), true);
  const report = await running;
  assert.equal(report.status, 'cancelled');
  assert.equal(report.reason, 'test stop');
});
