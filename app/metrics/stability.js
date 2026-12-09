// Station stability gate for the reading walk.
//
// A station is accepted only after `frames` consecutive animation frames in
// which the viewport state that actually matters to the measurement is
// unchanged:
//   - the layout generation / content width (a resize invalidates indexed
//     measurements and bumps the HeightIndex epoch),
//   - the logical read point (manual anchor key + offset),
//   - the station target's box relative to the viewport,
//   - the ordered set and live boxes of the visible readings (the visible
//     residency).
//
// Measurement reports for blocks outside the visible window are deliberately
// absent from this signature: an off-screen BoxObserver delivery that only
// corrects bookkeeping must not erase frames already accumulated. Any
// signature change restarts the run, so the full configured frame count is
// re-waited from the last viewport-affecting change (two disclosure
// expansions therefore collapse into one final wait after the second).
//
// A hard wall-clock deadline bounds a station that never settles; the walk
// then records that station as incomplete and ends, keeping earlier
// stations available.

export const STABILITY_EPSILON_PX = 1;
export const DEFAULT_STATION_TIMEOUT_MS = 8000;
export const MIN_STATION_TIMEOUT_MS = 200;
export const MAX_STATION_TIMEOUT_MS = 60000;

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

// Normalize one frame observation into the small plain shape the comparison
// works on. Missing geometry is preserved as null so that "unknown" never
// compares equal to a real box.
export function normalizeObservation(input = {}) {
  const rawBoxes = Array.isArray(input.visibleBoxes) ? input.visibleBoxes : [];
  const visibleBoxes = rawBoxes.map(box => ({
    key: box?.key ?? null,
    top: finiteNumber(box?.top),
    height: finiteNumber(box?.height),
    visible: finiteNumber(box?.visible),
  }));
  const visibleKeys = Array.isArray(input.visibleKeys) && input.visibleKeys.length
    ? [...input.visibleKeys]
    : visibleBoxes.map(box => box.key).filter(Boolean);
  return {
    stamp: finiteNumber(input.stamp),
    width: finiteNumber(input.width),
    epoch: Number.isInteger(input.epoch) ? input.epoch : null,
    scrollTop: finiteNumber(input.scrollTop),
    anchorKey: input.anchorKey ?? null,
    anchorOffset: finiteNumber(input.anchorOffset),
    targetKey: input.targetKey ?? null,
    targetTop: finiteNumber(input.targetTop),
    targetHeight: finiteNumber(input.targetHeight),
    targetVisible: finiteNumber(input.targetVisible),
    present: Boolean(input.present),
    visibleKeys,
    visibleBoxes,
  };
}

function boxesClose(a, b, epsilon) {
  if (a.key !== b.key) return false;
  if (a.top === null || b.top === null) {
    if (a.top !== b.top) return false;
  } else if (Math.abs(a.top - b.top) > epsilon) {
    return false;
  }
  if (a.height === null || b.height === null) {
    if (a.height !== b.height) return false;
  } else if (Math.abs(a.height - b.height) > epsilon) {
    return false;
  }
  if (a.visible === null || b.visible === null) {
    if (a.visible !== b.visible) return false;
  } else if (Math.abs(a.visible - b.visible) > epsilon) {
    return false;
  }
  return true;
}

// Compare two normalized observations. Numeric viewport geometry tolerates
// sub-pixel rounding; identity, ordering, width generation and presence are
// exact.
export function sameViewportState(left, right, epsilonPx = STABILITY_EPSILON_PX) {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.epoch !== right.epoch) return false;
  if (left.width !== right.width) return false;
  if (left.anchorKey !== right.anchorKey) return false;
  if (left.targetKey !== right.targetKey) return false;
  if (left.present !== right.present) return false;
  if (left.anchorOffset === null || right.anchorOffset === null) {
    if (left.anchorOffset !== right.anchorOffset) return false;
  } else if (Math.abs(left.anchorOffset - right.anchorOffset) > epsilonPx) {
    return false;
  }
  for (const field of ['targetTop', 'targetHeight', 'targetVisible']) {
    const a = left[field];
    const b = right[field];
    if (a === null || b === null) {
      if (a !== b) return false;
    } else if (Math.abs(a - b) > epsilonPx) {
      return false;
    }
  }
  if (left.visibleKeys.length !== right.visibleKeys.length) return false;
  for (let i = 0; i < left.visibleKeys.length; i++) {
    if (left.visibleKeys[i] !== right.visibleKeys[i]) return false;
  }
  if (left.visibleBoxes.length !== right.visibleBoxes.length) return false;
  for (let i = 0; i < left.visibleBoxes.length; i++) {
    if (!boxesClose(left.visibleBoxes[i], right.visibleBoxes[i], epsilonPx)) return false;
  }
  return true;
}

// A compact string key for logs and deterministic tests.
export function signatureKey(observation, epsilonPx = STABILITY_EPSILON_PX) {
  const state = normalizeObservation(observation);
  const quant = value => (value === null ? '?' : String(Math.round(value / epsilonPx) * epsilonPx));
  return [
    'w=' + state.width,
    'e=' + state.epoch,
    'a=' + state.anchorKey + '@' + quant(state.anchorOffset),
    't=' + state.targetKey + ':' + quant(state.targetTop) + ':' + quant(state.targetHeight),
    'p=' + String(state.present),
    'v=' + state.visibleKeys.join(','),
    'b=' + state.visibleBoxes.map(box =>
      box.key + '[' + quant(box.top) + ',' + quant(box.height) + ']').join('|'),
  ].join('//');
}

// Name the kind of viewport change between two states, for the station
// report and the UI.
export function classifyViewportChange(previous, next, epsilonPx = STABILITY_EPSILON_PX) {
  if (previous.epoch !== next.epoch || previous.width !== next.width) return 'width';
  if (previous.anchorKey !== next.anchorKey) return 'read-point';
  const keysChanged = previous.visibleKeys.length !== next.visibleKeys.length ||
    previous.visibleKeys.some((key, index) => key !== next.visibleKeys[index]);
  if (keysChanged) return 'visible-residency';
  for (let i = 0; i < next.visibleBoxes.length; i++) {
    const before = previous.visibleBoxes[i];
    const after = next.visibleBoxes[i];
    if (!before || !boxesClose(before, after, epsilonPx)) return 'visible-reflow';
  }
  for (const field of ['targetTop', 'targetHeight', 'targetVisible']) {
    const a = previous[field];
    const b = next[field];
    if (a === null || b === null ? a !== b : Math.abs(a - b) > epsilonPx) return 'target';
  }
  if (previous.present !== next.present) return 'target-presence';
  return 'layout';
}

export function normalizeStationTimeout(raw) {
  if (raw === undefined || raw === null) return DEFAULT_STATION_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_STATION_TIMEOUT_MS || value > MAX_STATION_TIMEOUT_MS) {
    throw new RangeError('stationMs must be an integer between ' +
      MIN_STATION_TIMEOUT_MS + ' and ' + MAX_STATION_TIMEOUT_MS + ' ms');
  }
  return value;
}

// The state machine itself only needs a positive finite budget; callers with
// injected clocks (deterministic tests) may use sub-second budgets. The
// user-facing walk options apply the wider normalizeStationTimeout range.
function normalizeGateTimeout(raw) {
  if (raw === undefined || raw === null) return DEFAULT_STATION_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError('timeoutMs must be a positive finite number');
  }
  return value;
}

// State machine fed one frame observation per animation frame.
//
// Usage:
//   const gate = new StationStability({ frames: options.frames, timeoutMs: options.stationMs });
//   while (true) {
//     const reading = inspectFrame();
//     const result = gate.observe(reading);
//     if (result.complete) break;
//     if (result.timedOut) break;
//     await nextFrame();
//   }
//
// `gate.run` holds exactly the frames of the current stable run (the accepted
// evidence); a change replaces it with the new frame.
export class StationStability {
  constructor(options = {}) {
    const frames = options.frames ?? 8;
    if (!positiveInteger(frames)) {
      throw new RangeError('frames must be a positive integer');
    }
    this.requiredFrames = frames;
    this.timeoutMs = normalizeGateTimeout(options.timeoutMs ?? options.stationMs);
    this.epsilonPx = Number.isFinite(options.epsilonPx) ? options.epsilonPx : STABILITY_EPSILON_PX;
    this.now = typeof options.now === 'function'
      ? options.now
      : () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
    this.startedAt = this.now();
    this.deadlineAt = this.startedAt + this.timeoutMs;
    this.run = [];
    this.state = null;
    this.changes = [];
    this.resets = 0;
    this.lastChangeAt = this.startedAt;
    this.lastChangeKind = null;
    this.outcome = 'running'; // 'stable' | 'timeout' | 'running'
  }

  get elapsedMs() {
    return this.now() - this.startedAt;
  }

  get timedOut() {
    return this.now() >= this.deadlineAt;
  }

  observe(rawReading) {
    const reading = rawReading ?? {};
    const state = normalizeObservation(reading);
    const stamp = finiteNumber(reading.stamp) ?? this.now();
    let changed = false;
    let kind = null;
    if (this.state !== null && !sameViewportState(this.state, state, this.epsilonPx)) {
      changed = true;
      kind = classifyViewportChange(this.state, state, this.epsilonPx);
    }
    if (changed) {
      this.resets += 1;
      this.lastChangeAt = stamp;
      this.lastChangeKind = kind;
      this.changes.push({
        at: stamp,
        elapsedMs: Math.max(0, stamp - this.startedAt),
        kind,
        framesBeforeReset: this.run.length,
      });
      this.run = [reading];
      this.state = state;
    } else {
      this.run.push(reading);
      this.state = state;
    }
    if (this.run.length >= this.requiredFrames && state.present) {
      this.outcome = 'stable';
      return {
        status: 'stable',
        complete: true,
        timedOut: false,
        changed,
        kind,
        runLength: this.run.length,
        resets: this.resets,
      };
    }
    if (this.timedOut) {
      this.outcome = 'timeout';
      return {
        status: 'timeout',
        complete: false,
        timedOut: true,
        changed,
        kind,
        runLength: this.run.length,
        resets: this.resets,
      };
    }
    return {
      status: 'running',
      complete: false,
      timedOut: false,
      changed,
      kind,
      runLength: this.run.length,
      resets: this.resets,
    };
  }

  // Compact serializable summary for the station report.
  summary() {
    return {
      requiredFrames: this.requiredFrames,
      stableFrames: this.run.length,
      resets: this.resets,
      lastChangeKind: this.lastChangeKind,
      changes: this.changes.map(change => ({ ...change })),
      timeoutMs: this.timeoutMs,
      elapsedMs: Math.round(this.elapsedMs),
      settled: this.outcome === 'stable',
      outcome: this.outcome,
    };
  }
}
