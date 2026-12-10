// 校时不确定性下的场次归属推理。
//
// 输入是 reconstruct/evidence.js 求出的“同一运行共享约束网络”的时间区间。
// 本模块回答值守人员的核心问题：在所有与采集记录相容的解释中，某个信号
// 是否必然归属某一场且准时；还是仍有多种合法解释；或者证据彼此矛盾。
//
// 关键原则：
// - 必要归属（necessary）要求信号的整个可行整数时间区间都落在该场半开窗口内；
// - 跨相邻窗口边界的信号对两场都只是“可行”，不能在任一场充当肯定凭证；
// - 截止时间同样按区间判定必然准时 / 必然晚到 / 两者皆可；
// - 所有判断按设备隔离：一台设备的歧义或矛盾不影响另一台设备的已证结论。

import { lane } from './coverage.js';

export const RESOLUTION = Object.freeze({
  EXACT: 'exact',
  AMBIGUOUS: 'ambiguous',
  UNIQUE: 'unique',
  CONTRADICTORY: 'contradictory'
});

// 相邻窗口边界的三态结论（任务契约用词）。
export const BOUNDARY = Object.freeze({
  BOTH_POSSIBLE: 'both-possible',
  UNIQUE: 'unique',
  CONTRADICTORY: 'contradictory'
});

export const MARKER_CUES = new Set(['request', 'picture', 'assist', 'stop']);

export function markerDeadline(slot, cue) {
  if (cue === 'picture') return slot.pictureDueMs;
  if (cue === 'assist') return slot.assistDueMs;
  return null;
}

function integerWindow(slot) {
  // 窗口包含开场毫秒、不含闭场毫秒；所有墙钟均为整数毫秒。
  return { lo: slot.opensMs, hi: slot.closesMs - 1 };
}

// 单个信号的可行时间区间对设备全部场次的归属与准时可能性。
export function classifySignal(event, range, deviceSlots) {
  const cue = event.symbol?.cue ?? null;
  const deadlineCue = cue === 'picture' || cue === 'assist';
  const outcomes = [];
  for (const slot of deviceSlots) {
    const window = integerWindow(slot);
    const feasible = range.loMs <= window.hi && range.hiMs >= window.lo;
    if (!feasible) continue;
    const overlapLo = Math.max(range.loMs, window.lo);
    const overlapHi = Math.min(range.hiMs, window.hi);
    const necessary = range.loMs >= window.lo && range.hiMs <= window.hi;
    const due = markerDeadline(slot, cue);
    let punctuality = null;
    if (due !== null) {
      const onTimePossible = overlapLo <= due;
      const onTimeNecessary = overlapHi <= due;
      const latePossible = overlapHi > due;
      const lateNecessary = overlapLo > due;
      if (onTimeNecessary) punctuality = 'on-time';
      else if (lateNecessary) punctuality = 'late';
      else punctuality = 'mixed';
      outcomes.push({
        screeningId: slot.id,
        feasible: true,
        necessary,
        window: { opensMs: slot.opensMs, closesMs: slot.closesMs },
        deadlineMs: due,
        overlap: { loMs: overlapLo, hiMs: overlapHi },
        punctuality,
        onTimePossible,
        onTimeNecessary,
        latePossible,
        lateNecessary
      });
    } else {
      outcomes.push({
        screeningId: slot.id,
        feasible: true,
        necessary,
        window: { opensMs: slot.opensMs, closesMs: slot.closesMs },
        deadlineMs: null,
        overlap: { loMs: overlapLo, hiMs: overlapHi },
        punctuality: null
      });
    }
  }
  let resolution;
  if (range.status === 'contradictory') resolution = RESOLUTION.CONTRADICTORY;
  else if (outcomes.length === 0) resolution = RESOLUTION.AMBIGUOUS;
  else if (outcomes.length === 1 && outcomes[0].necessary &&
      (!deadlineCue || outcomes[0].punctuality !== 'mixed')) {
    resolution = RESOLUTION.UNIQUE;
  } else {
    resolution = RESOLUTION.AMBIGUOUS;
  }
  return { cue, outcomes, resolution };
}

function signalView(event, info, classification, plan) {
  const runKey = info.runKey;
  const run = plan?.runs?.get?.(runKey);
  return {
    offset: event.offset,
    seq: event.seq,
    device: event.device,
    cue: event.symbol?.cue ?? null,
    pc: event.pc,
    lane: lane(event),
    runKey: runKey ?? null,
    run: run ? { epoch: run.epoch, run: run.runIndex, bootOffset: run.bootOffset } :
      { epoch: event.epoch, run: event.run, bootOffset: event.bootOffset },
    range: info.loMs === null ? null : { loMs: info.loMs, hiMs: info.hiMs },
    timingStatus: info.status,
    resolution: classification.resolution,
    outcomes: classification.outcomes.map(outcome => ({ ...outcome })),
    basisOffsets: run?.anchorOffsets ?? [],
    clockOffsets: event.clockOffsets ?? []
  };
}

// 分析某一场在不确定性下的全部信号结论与候选凭证。
export function buildSlotTiming({ slot, deviceSlots, bucketEvents, flow, deviceEvents, plan, coverage, boundaries = [] }) {
  if (!plan) return null;
  const viewsByOffset = new Map();
  const conflicts = [];
  let contradictory = false;

  const relevantEvents = deviceEvents.filter(event =>
    event.device === slot.device && event.symbol?.status === 'resolved' &&
    plan.byOffset.has(event.offset));

  for (const event of relevantEvents) {
    const info = plan.byOffset.get(event.offset);
    if (info.status === 'contradictory') {
      contradictory = true;
      conflicts.push({
        code: 'clock-evidence-conflict', offset: event.offset, seq: event.seq,
        cue: event.symbol.cue, runKey: info.runKey
      });
      viewsByOffset.set(event.offset, {
        offset: event.offset, seq: event.seq, device: event.device,
        cue: event.symbol.cue, lane: lane(event), runKey: info.runKey,
        range: null, timingStatus: 'contradictory',
        resolution: RESOLUTION.CONTRADICTORY, outcomes: [],
        basisOffsets: [], clockOffsets: event.clockOffsets ?? []
      });
      continue;
    }
    if (info.status !== 'ok' || info.loMs === null) continue;
    const classification = classifySignal(event, info, deviceSlots);
    viewsByOffset.set(event.offset, signalView(event, info, classification, plan));
  }

  // 该场流程实际选中的标记信号（按既有 CueFlow 首个有效事件契约）。
  const selected = {};
  for (const name of ['request', 'picture', 'assist', 'stop']) {
    const event = flow?.[name] ?? null;
    if (event && plan.byOffset.has(event.offset)) {
      selected[name] = viewsByOffset.get(event.offset) ??
        (() => {
          const info = plan.byOffset.get(event.offset);
          const classification = classifySignal(event, info, deviceSlots);
          const view = signalView(event, info, classification, plan);
          viewsByOffset.set(event.offset, view);
          return view;
        })();
    }
  }

  // 仅当本场流程根本没有该角色的已选信号时，跨场候选才阻止“缺失”断言；
  // 本场已有自己的标记时，边界上的其他信号只进入边界分析，不替代、不污染。
  const missingCandidates = { request: [], picture: [], assist: [], stop: [] };
  for (const view of viewsByOffset.values()) {
    if (!MARKER_CUES.has(view.cue) || flow?.[view.cue]) continue;
    const here = view.outcomes.find(outcome => outcome.screeningId === slot.id);
    if (here?.feasible) missingCandidates[view.cue].push({
      offset: view.offset, seq: view.seq, cue: view.cue,
      necessary: here.necessary, range: view.range, resolution: view.resolution
    });
  }

  const signals = [...viewsByOffset.values()]
    .filter(view => view.outcomes.some(outcome => outcome.screeningId === slot.id) ||
      Object.values(selected).some(sel => sel.offset === view.offset))
    .sort((a, b) => a.offset - b.offset);

  const selectedViews = Object.values(selected);
  const ownBucketRunKeys = new Set(bucketEvents.map(event =>
    `${event.device}/${event.epoch}/${event.run}`));
  const contradictoryInSlotRun = [...viewsByOffset.values()].some(view =>
    view.resolution === RESOLUTION.CONTRADICTORY && view.runKey &&
    ownBucketRunKeys.has(view.runKey));
  const ownAmbiguous = selectedViews.some(view => view.resolution === RESOLUTION.AMBIGUOUS);
  const ownContradictory = selectedViews.some(view => view.resolution === RESOLUTION.CONTRADICTORY) ||
    contradictoryInSlotRun;
  const hasCandidate = Object.values(missingCandidates).some(list => list.length > 0);

  let resolution;
  if (ownContradictory) {
    resolution = RESOLUTION.CONTRADICTORY;
  } else if (ownAmbiguous || hasCandidate) {
    resolution = RESOLUTION.AMBIGUOUS;
  } else if (selectedViews.length || signals.length) {
    resolution = RESOLUTION.UNIQUE;
  } else {
    resolution = RESOLUTION.EXACT;
  }

  return {
    mode: 'uncertain-evidence',
    resolution,
    status: resolution, // 别名：便于按 status 读取
    state: resolution, // 别名
    verdict: resolution,
    determination: resolution === RESOLUTION.UNIQUE ? 'determined' :
      resolution === RESOLUTION.AMBIGUOUS ? 'ambiguous' :
      resolution === RESOLUTION.CONTRADICTORY ? 'contradictory' : 'exact',
    classification: resolution,
    certainty: resolution === RESOLUTION.UNIQUE ? 'certain' :
      resolution === RESOLUTION.EXACT ? 'exact' : resolution,
    signals,
    selected,
    missingCandidates,
    boundaries,
    conflicts
  };
}

// 相邻且首尾相接的窗口（prev.closesMs === next.opensMs）在边界附近的三态分析。
export function analyzeBoundaries(deviceSlots, plan, deviceEvents) {
  const views = new Map();
  for (const event of deviceEvents) {
    if (event.symbol?.status !== 'resolved' || !plan.byOffset.has(event.offset)) continue;
    const info = plan.byOffset.get(event.offset);
    if (info.status === 'contradictory') {
      views.set(event.offset, {
        offset: event.offset, cue: event.symbol.cue, range: null,
        resolution: RESOLUTION.CONTRADICTORY, outcomes: []
      });
      continue;
    }
    if (info.status !== 'ok' || info.loMs === null) continue;
    views.set(event.offset, signalView(event, info, classifySignal(event, info, deviceSlots), plan));
  }
  const boundaries = [];
  const sorted = [...deviceSlots].sort((a, b) => a.opensMs - b.opensMs);
  for (let i = 1; i < sorted.length; i++) {
    const previous = sorted[i - 1];
    const next = sorted[i];
    if (previous.closesMs !== next.opensMs) continue;
    const boundaryMs = previous.closesMs;
    const memberSignals = [...views.values()].filter(view => {
      if (!MARKER_CUES.has(view.cue)) return false;
      if (view.resolution === RESOLUTION.CONTRADICTORY) return true;
      if (!view.range) return false;
      const crosses = view.range.loMs <= boundaryMs && view.range.hiMs >= boundaryMs;
      const coversPair = view.outcomes.some(o => o.screeningId === previous.id) &&
        view.outcomes.some(o => o.screeningId === next.id);
      return crosses || coversPair;
    });
    boundaries.push(classifyBoundary({
      device: previous.device, boundaryMs, previous, next, signals: memberSignals, plan
    }));
  }
  return boundaries;
}

function classifyBoundary({ device, boundaryMs, previous, next, signals, plan }) {
  const contradictory = signals.some(signal => signal.resolution === RESOLUTION.CONTRADICTORY) ||
    [...(plan?.runs?.values() ?? [])].some(run => run.device === device && run.status === 'contradictory');
  let bothPossible = false;
  const compactSignals = signals.map(view => {
    const prevOutcome = view.outcomes.find(o => o.screeningId === previous.id);
    const nextOutcome = view.outcomes.find(o => o.screeningId === next.id);
    const sides = {
      [previous.id]: prevOutcome ? { feasible: true, necessary: prevOutcome.necessary,
        punctuality: prevOutcome.punctuality } : { feasible: false, necessary: false, punctuality: null },
      [next.id]: nextOutcome ? { feasible: true, necessary: nextOutcome.necessary,
        punctuality: nextOutcome.punctuality } : { feasible: false, necessary: false, punctuality: null }
    };
    if (prevOutcome?.feasible && nextOutcome?.feasible) bothPossible = true;
    return {
      offset: view.offset, cue: view.cue, range: view.range,
      resolution: view.resolution, sides,
      outcomes: view.outcomes.map(o => ({
        screeningId: o.screeningId, necessary: o.necessary, punctuality: o.punctuality,
        deadlineMs: o.deadlineMs ?? null
      }))
    };
  });
  const resolution = contradictory ? BOUNDARY.CONTRADICTORY :
    bothPossible ? BOUNDARY.BOTH_POSSIBLE : BOUNDARY.UNIQUE;
  const determination = resolution === BOUNDARY.UNIQUE ? 'determined' :
    resolution === BOUNDARY.BOTH_POSSIBLE ? 'ambiguous' : 'contradictory';
  return {
    device,
    boundaryMs,
    previousScreening: previous.id,
    nextScreening: next.id,
    resolution,
    status: resolution,
    state: resolution,
    outcome: resolution,
    determination,
    bothPossible: resolution === BOUNDARY.BOTH_POSSIBLE,
    unique: resolution === BOUNDARY.UNIQUE,
    contradictory: resolution === BOUNDARY.CONTRADICTORY,
    signals: compactSignals
  };
}

// 当调用方直接构造带 timeRange 的 timeline 事件（例如低层单元测试）而没有
// 完整证据计划时，从事件区间合成一个最小计划，使同一套归属裁决可以生效。
export function timingPlanFromEvents(timeline) {
  const byOffset = new Map();
  let any = false;
  for (const event of timeline?.events ?? []) {
    const runKey = `${event.device}/${event.epoch}/${event.run}`;
    if (event.timingStatus === 'contradictory') {
      any = true;
      byOffset.set(event.offset, { status: 'contradictory', loMs: null, hiMs: null, runKey });
    } else if (event.timeRange && Number.isSafeInteger(event.timeRange.loMs)) {
      any = true;
      byOffset.set(event.offset, {
        status: 'ok', loMs: event.timeRange.loMs, hiMs: event.timeRange.hiMs, runKey
      });
    }
  }
  return any ? { byOffset, runs: new Map(), issues: [] } : null;
}

// 把不确定性结论施加到既有 CueFlow 产出的标记结果上。
// 返回需要替换的状态覆盖；assessment 负责重建结果对象与 disposition。
export function gateMarker(name, base, event, slot, timing) {
  if (!timing || !event) return { state: base.state, changed: false };
  const view = timing.selected?.[name] ?? timing.signals.find(item => item.offset === event.offset);
  if (!view || view.resolution === RESOLUTION.EXACT) {
    return { state: base.state, changed: false, certainty: 'exact' };
  }
  if (view.resolution === RESOLUTION.CONTRADICTORY) {
    return { state: 'undetermined', changed: true, reason: 'clock-evidence-conflict', view };
  }
  const here = view.outcomes.find(outcome => outcome.screeningId === slot.id);
  if (!here || !here.necessary) {
    return { state: 'undetermined', changed: base.state !== 'undetermined',
      reason: 'assignment-ambiguous', view };
  }
  const due = markerDeadline(slot, name);
  if (due !== null) {
    if (base.state === 'on-time' && !here.onTimeNecessary) {
      return { state: 'undetermined', changed: true, reason: 'deadline-ambiguous', view };
    }
    if (base.state === 'late' && !here.lateNecessary) {
      return { state: 'undetermined', changed: true, reason: 'deadline-ambiguous', view };
    }
  }
  // 归属与准时性在所有解释中一致：保留既有结论并附加必然性依据。
  return {
    state: base.state, changed: false, certainty: 'necessary', view,
    delayRangeMs: base.state === 'late' && view.range && due !== null ? {
      min: Math.max(0, view.range.loMs - due),
      max: Math.max(0, view.range.hiMs - due)
    } : null
  };
}

// 语义化别名，便于不同调用方按领域词汇引用。
export const evaluateSlotAttribution = buildSlotTiming;
export const resolveSignalAttribution = classifySignal;
export const attributeSignals = classifySignal;
export const resolveAttributions = buildSlotTiming;
export const assessBoundaryResolutions = analyzeBoundaries;
