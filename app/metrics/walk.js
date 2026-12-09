import { traceReading, analyzeTrace, traceEligibility } from './scroll-trace.js';
import { environmentInfo } from './recorder.js';
import { describeNumbers } from './series.js';
import { StationStability, normalizeStationTimeout } from './stability.js';

const maxSamples = 900;

export function captureOptions(raw = {}) {
  const duration = Number(raw.duration ?? 6000);
  const frameMs = Number(raw.frameMs ?? 24);
  if (!Number.isInteger(duration) || duration < 1000 || duration > 12000) {
    throw new RangeError('Capture duration must be 1,000–12,000 ms');
  }
  if (!Number.isInteger(frameMs) || frameMs < 8 || frameMs > 120) {
    throw new RangeError('Frame limit must be 8–120 ms');
  }
  return { duration, frameMs };
}

export class ScrollCapture {
  constructor(surface, recorder, onChange) {
    this.surface = surface;
    this.recorder = recorder;
    this.onChange = onChange;
    this.active = null;
    this.trace = null;
    this.serial = 0;
    this.raf = null;
    this.visibility = () => {
      if (document.hidden) this.stop('interrupted', 'Capture left the visible browser');
    };
  }

  start(rawOptions) {
    if (this.active) return null;
    const options = captureOptions(rawOptions);
    const mark = this.recorder.mark();
    const trace = {
      format: 1,
      id: ++this.serial,
      manual: this.surface.catalog.identity,
      environment: environmentInfo(),
      options,
      start: mark,
      status: 'recording',
      reason: '',
      margin: this.surface.margin,
      samples: [traceReading(this.surface, mark.stamp)],
      analysis: null,
      timing: null,
      eligibility: null,
    };
    this.active = trace;
    this.trace = trace;
    document.addEventListener('visibilitychange', this.visibility);
    this.raf = requestAnimationFrame(stamp => this.tick(stamp));
    this.onChange(trace);
    return trace;
  }

  tick(stamp) {
    const trace = this.active;
    if (!trace) return;
    if (document.hidden) {
      this.stop('interrupted', 'Capture left the visible browser');
      return;
    }
    const elapsed = stamp - trace.start.stamp;
    const previous = trace.samples.at(-1);
    const sampled = stamp - previous.stamp >= 12;
    if (sampled) {
      trace.samples.push(traceReading(this.surface, stamp));
    }
    if (elapsed >= trace.options.duration || trace.samples.length >= maxSamples) {
      this.stop('complete');
      return;
    }
    this.raf = requestAnimationFrame(next => this.tick(next));
    if (sampled && trace.samples.length % 12 === 0) this.onChange(trace);
  }

  stop(status = 'complete', reason = '') {
    const trace = this.active;
    if (!trace) return null;
    this.active = null;
    cancelAnimationFrame(this.raf);
    this.raf = null;
    document.removeEventListener('visibilitychange', this.visibility);
    const stamp = performance.now();
    if (stamp > trace.samples.at(-1).stamp + .1) {
      trace.samples.push(traceReading(this.surface, stamp));
    }
    trace.status = status;
    trace.reason = reason;
    trace.timing = this.recorder.since(trace.start, trace.options.frameMs);
    trace.analysis = analyzeTrace(trace.samples, trace.timing);
    trace.eligibility = traceEligibility(trace);
    this.onChange(trace);
    return trace;
  }

  checkpoint(index) {
    const trace = this.trace;
    if (!trace?.eligibility?.ok) {
      return { ok: false, reason: trace?.eligibility?.reason || 'Record a scroll trace first' };
    }
    const sample = trace.samples[index];
    if (!sample) return { ok: false, reason: 'Checkpoint does not exist' };
    if (this.surface.catalog.manual.id !== trace.manual.manual ||
        this.surface.catalog.manual.edition !== trace.manual.edition) {
      return { ok: false, reason: 'Checkpoint belongs to another manual' };
    }
    return { ok: true, place: { ...sample.anchor } };
  }
}

const defaults = Object.freeze({
  stations: 5,
  frames: 8,
  maxNodes: 240,
  frameMs: 24,
  stationMs: 8000,
});

export function walkOptions(raw = {}) {
  const options = { ...defaults };
  for (const [key, low, high] of [
    ['stations', 2, 30],
    ['frames', 3, 90],
    ['maxNodes', 12, 5000],
    ['frameMs', 8, 120],
  ]) {
    if (raw[key] === undefined) continue;
    const value = Number(raw[key]);
    if (!Number.isInteger(value) || value < low || value > high) {
      throw new RangeError(key + ' must be an integer between ' + low + ' and ' + high);
    }
    options[key] = value;
  }
  // The per-station stabilization budget accepts the canonical name and the
  // common aliases used by callers and tests.
  const timeoutRaw = raw.stationMs ?? raw.settleMs ?? raw.stabilityMs ??
    raw.stationTimeoutMs ?? raw.settleTimeoutMs;
  if (timeoutRaw !== undefined) options.stationMs = normalizeStationTimeout(timeoutRaw);
  return options;
}

function nextFrame(signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const ticket = requestAnimationFrame(stamp => {
      signal.removeEventListener('abort', abort);
      resolve(stamp);
    });
    function abort() {
      cancelAnimationFrame(ticket);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

// Frame pump used by the walk. Browsers use requestAnimationFrame; runtimes
// without it (plain Node unit harnesses) fall back to a timer so the same
// loop is exercisable with fake surfaces. Tests may inject a deterministic
// pump through the walk harness.
function waitForFrame(signal) {
  if (typeof requestAnimationFrame === 'function') return nextFrame(signal);
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve(performance.now());
    }, 16);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

// One evidence frame: the full inspection plus the compact viewport state
// the stability gate compares. Geometry is read live from the DOM, so a
// disclosure reflow is visible immediately even before the observer index
// catches up; off-screen reports never appear here unless they move a
// visible box or the read point.
export function readStationFrame(surface, key, stamp) {
  const sample = surface.inspect();
  const position = surface.position(key);
  const target = sample.entries.find(entry => entry.key === key) ?? null;
  const visibleEntries = sample.entries.filter(entry => entry.visible > 0);
  return {
    stamp,
    nodes: sample.dom,
    resident: sample.resident,
    visible: sample.visible,
    present: Boolean(position?.measured && target?.visible > 0),
    measured: Boolean(position?.measured),
    targetKey: key,
    targetHeight: target?.height ?? null,
    targetTop: target?.top ?? null,
    targetVisible: target?.visible ?? null,
    targetResident: Boolean(position?.resident),
    scrollTop: sample.scrollTop,
    width: sample.width,
    viewportHeight: sample.viewport,
    epoch: sample.epoch,
    anchorKey: sample.anchor?.key ?? null,
    anchorOffset: sample.anchor?.offset ?? null,
    visibleKeys: visibleEntries.map(entry => entry.key),
    visibleBoxes: visibleEntries.map(entry => ({
      key: entry.key,
      top: entry.top,
      height: entry.height,
      visible: entry.visible,
    })),
    layoutReadMs: sample.layoutReadMs,
    boxReports: sample.observer.boxReports,
  };
}

export function classifyStation(readings, timing, options) {
  if (!readings.length || timing.lost || !timing.intervals.count) {
    return { status: 'incomplete', reason: 'Insufficient measurements' };
  }
  if (readings.some(item => !item.present)) {
    return { status: 'incomplete', reason: 'Target left the measured viewport' };
  }
  const nodes = Math.max(...readings.map(item => item.nodes));
  const slow = timing.intervals.p95 > options.frameMs;
  if (nodes > options.maxNodes && slow) return { status: 'over', reason: 'DOM and frame limits exceeded' };
  if (nodes > options.maxNodes) return { status: 'over', reason: 'DOM limit exceeded' };
  if (slow) return { status: 'over', reason: 'Frame limit exceeded' };
  return { status: 'within', reason: 'Station within both limits' };
}

export function summarizeWalk(stations) {
  const counts = { within: 0, over: 0, incomplete: 0 };
  const nodes = [];
  const costs = [];
  for (const station of stations) {
    counts[station.status]++;
    for (const reading of station.readings) {
      nodes.push(reading.nodes);
      costs.push(reading.layoutReadMs);
    }
  }
  return {
    ...counts,
    sampled: stations.length,
    nodes: describeNumbers(nodes),
    layoutReadMs: describeNumbers(costs),
  };
}

export class ResidencyWalk {
  constructor(surface, navigation, recorder, onChange, harness = {}) {
    this.surface = surface;
    this.navigation = navigation;
    this.recorder = recorder;
    this.onChange = onChange;
    this.harness = harness ?? {};
    this.controller = null;
    this.report = null;
  }

  now() {
    if (typeof this.harness.now === 'function') return this.harness.now();
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }

  pumpFrame(signal) {
    if (typeof this.harness.frame === 'function') return this.harness.frame(signal);
    return waitForFrame(signal);
  }

  cancel(message = 'Walk stopped') {
    if (!this.controller) return false;
    this.controller.abort(new Error(message));
    if (this.navigation.pending?.purpose === 'walk') {
      this.navigation.cancel(message);
    }
    return true;
  }

  async sample(key, options, signal, onProgress) {
    const started = this.recorder.mark();
    const move = await this.navigation.travel(this.navigation.place(key), {
      purpose: 'walk',
      remember: false,
    });
    signal.throwIfAborted();
    if (!move.ok) {
      return {
        key,
        move,
        readings: [],
        stability: null,
        status: 'incomplete',
        reason: move.reason,
        timing: this.recorder.since(started, options.frameMs),
      };
    }
    const arrival = this.recorder.mark();
    const gate = new StationStability({
      frames: options.frames,
      timeoutMs: options.stationMs,
      now: () => this.now(),
    });
    let ticks = 0;
    let result;
    // Stability-gated sampling: every frame is compared with the previous
    // viewport state. A change restarts the required run; only the final
    // `options.frames` identical, target-present frames become evidence.
    for (;;) {
      const stamp = await this.pumpFrame(signal);
      signal.throwIfAborted();
      ticks++;
      const reading = readStationFrame(this.surface, key, stamp);
      result = gate.observe(reading);
      if (typeof onProgress === 'function') {
        onProgress({
          key,
          stable: gate.run.length,
          frames: options.frames,
          resets: gate.resets,
          lastChangeKind: gate.lastChangeKind,
          ticks,
          status: result.status,
        });
      }
      if (result.complete || result.timedOut) break;
    }
    const readings = gate.run.slice();
    const stability = gate.summary();
    const timing = this.recorder.since(arrival, options.frameMs);
    const station = {
      key,
      move,
      readings,
      ticks,
      stability,
      timing,
      approachMs: arrival.stamp - started.stamp,
    };
    if (gate.outcome === 'timeout') {
      station.status = 'incomplete';
      station.reason = 'Station did not stabilize within ' + options.stationMs +
        ' ms after ' + gate.resets + ' viewport change' + (gate.resets === 1 ? '' : 's');
      return station;
    }
    Object.assign(station, classifyStation(readings, timing, options));
    return station;
  }

  async run(rawOptions) {
    if (this.controller) throw new Error('A walk is already running');
    const options = walkOptions(rawOptions);
    const order = this.surface.catalog.stations(options.stations);
    const controller = new AbortController();
    this.controller = controller;
    const report = {
      version: 1,
      manual: this.surface.catalog.identity,
      started: new Date().toISOString(),
      environment: environmentInfo(),
      options,
      order,
      status: 'running',
      current: null,
      sampling: null,
      stations: [],
      baseline: this.surface.inspect(),
    };
    this.report = report;
    try {
      for (const key of order) {
        controller.signal.throwIfAborted();
        report.current = key;
        report.sampling = null;
        this.onChange(report);
        const station = await this.sample(key, options, controller.signal, progress => {
          report.sampling = progress;
          this.onChange(report);
        });
        controller.signal.throwIfAborted();
        report.sampling = null;
        report.stations.push(station);
        this.onChange(report);
        if (station.status === 'incomplete') {
          report.status = 'incomplete';
          report.reason = station.reason;
          break;
        }
      }
      if (report.status === 'running') report.status = 'complete';
    } catch (error) {
      report.status = controller.signal.aborted ? 'cancelled' : 'failed';
      report.reason = error.message;
    } finally {
      report.current = null;
      report.sampling = null;
      report.finished = new Date().toISOString();
      report.summary = summarizeWalk(report.stations);
      this.controller = null;
      this.onChange(report);
    }
    return report;
  }
}
