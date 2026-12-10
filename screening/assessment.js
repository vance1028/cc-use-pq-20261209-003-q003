import { assignEvents } from './schedule.js';
import { CoverageIndex, lane } from './coverage.js';
import { buildSlotTiming, analyzeBoundaries, gateMarker, timingPlanFromEvents } from './attribution.js';

function evidence(event) {
  return {
    wallMs: event.wallMs, seq: event.seq, offset: event.offset, device: event.device,
    epoch: event.epoch, bootOffset: event.bootOffset, run: event.run, pc: event.pc,
    loadOffset: event.symbol.loadOffset,
    clockOffsets: event.clockOffsets,
    wallBasis: event.wallBasis ?? 'exact-anchors',
    ...(event.timeRange ? { timeRange: { ...event.timeRange } } : {}),
    ...(event.evidenceOffsets?.length ? { evidenceOffsets: [...event.evidenceOffsets] } : {})
  };
}

function result(state, entries = [], details = {}) {
  return { state, evidence: entries.map(evidence), ...details };
}

function milestone(event, deadline, complete, blocked) {
  if (event) return result(event.wallMs <= deadline ? 'on-time' : 'late', [event],
    { delayMs: Math.max(0, event.wallMs - deadline) });
  return result(complete && !blocked ? 'missing' : 'undetermined');
}

class CueFlow {
  request;
  picture;
  assist;
  stop;
  unsettled = false;
  notices = [];
  interruptions = [];
  #pending;

  observe(event) {
    const { symbol } = event;
    if (symbol.status !== 'resolved') {
      this.unsettled = true;
      this.#notice('unresolved-cue', event);
      return;
    }
    const kind = symbol.cue;
    if (kind === 'request') {
      if (this.request) {
        this.#notice('repeated-request', event);
        this.unsettled = true;
      } else {
        this.request = event;
      }
      return;
    }
    if (!this.request) {
      this.#notice('cue-before-request', event);
      return;
    }
    if (lane(this.request) !== lane(event)) {
      this.#notice('cue-outside-request-run', event);
      this.unsettled = true;
      return;
    }
    if (this.stop) {
      this.#notice('cue-after-stop', event);
      return;
    }
    switch (kind) {
      case 'picture':
        this.#milestone('picture', event);
        break;
      case 'assist':
        this.#milestone('assist', event);
        break;
      case 'underrun':
        if (!this.picture) {
          this.#notice('underrun-before-picture', event);
        } else if (this.#pending) {
          this.#notice('repeated-underrun', event);
        } else {
          this.#pending = event;
        }
        break;
      case 'restore':
        if (this.#pending) this.#interruptEnd('restored', event);
        else this.#notice('restore-without-underrun', event);
        break;
      case 'stop':
        this.stop = event;
        if (this.#pending) this.#interruptEnd('stopped-before-restore', event);
        break;
    }
  }

  #milestone(key, event) {
    if (!this[key]) this[key] = event;
    else this.#notice(`repeated-${key}`, event);
  }

  #notice(code, event) {
    this.notices.push({ code, ...evidence(event) });
  }

  #interruptEnd(state, event) {
    this.interruptions.push(result(state, [this.#pending, event], {
      durationMs: event.wallMs - this.#pending.wallMs,
      reasonCode: this.#pending.value
    }));
    this.#pending = null;
  }

  finish(complete) {
    if (this.#pending) {
      this.interruptions.push(result(complete && !this.unsettled ? 'unrestored' : 'end-undetermined',
        [this.#pending], { durationMs: null, reasonCode: this.#pending.value }));
      this.#pending = null;
    }
  }
}

function exactTimingBlock() {
  return {
    mode: 'exact-anchors',
    resolution: 'exact',
    status: 'exact',
    state: 'exact',
    verdict: 'exact',
    determination: 'exact',
    classification: 'exact',
    certainty: 'exact',
    signals: [],
    selected: {},
    missingCandidates: { request: [], picture: [], assist: [], stop: [] },
    boundaries: [],
    conflicts: []
  };
}

function applyMarkerGate(name, base, event, slot, timing) {
  const gate = gateMarker(name, base, event, slot, timing);
  if (!gate.changed) {
    const kept = { ...base };
    if (gate.certainty) kept.certainty = gate.certainty;
    if (gate.view) kept.timing = summarizeMarkerView(gate.view, slot.id);
    if (gate.delayRangeMs) kept.delayRangeMs = gate.delayRangeMs;
    return kept;
  }
  const downgraded = result('undetermined', event ? [event] : base.evidence, {
    downgradedFrom: base.state,
    timingReason: gate.reason,
    timing: gate.view ? summarizeMarkerView(gate.view, slot.id) : null
  });
  return downgraded;
}

function summarizeMarkerView(view, screeningId) {
  return {
    offset: view.offset, cue: view.cue, resolution: view.resolution,
    range: view.range,
    outcomes: view.outcomes.map(outcome => ({
      screeningId: outcome.screeningId, necessary: outcome.necessary,
      punctuality: outcome.punctuality, deadlineMs: outcome.deadlineMs ?? null
    })),
    forScreening: screeningId
  };
}

function assessSlot(slot, events, coverage, deviceSlots, deviceEvents, plan, boundaries) {
  const coverageResult = coverage.inspect(slot, plan);
  const { complete, distinctRuns, spans, certainComplete } = coverageResult;
  const flow = new CueFlow();
  if (distinctRuns > 1 || new Set(events.map(lane)).size > 1) flow.unsettled = true;
  for (const event of events) flow.observe(event);
  flow.finish(complete);

  const timing = plan
    ? buildSlotTiming({ slot, deviceSlots, bucketEvents: events, flow, deviceEvents, plan, coverage: coverageResult, boundaries })
    : exactTimingBlock();

  const eventByOffset = new Map(deviceEvents.map(event => [event.offset, event]));
  const candidateEvents = role =>
    timing.missingCandidates[role]
      .map(candidate => eventByOffset.get(candidate.offset))
      .filter(Boolean);

  const absenceReliable = complete && certainComplete && !flow.unsettled &&
    timing.missingCandidates.request.length === 0 &&
    timing.missingCandidates.picture.length === 0 &&
    timing.missingCandidates.assist.length === 0 &&
    timing.missingCandidates.stop.length === 0;
  const reliableAbsence = absenceReliable;

  let request;
  if (flow.request) {
    request = applyMarkerGate('request', result('observed', [flow.request]), flow.request, slot, timing);
  } else if (timing.missingCandidates.request.length) {
    request = result('undetermined', candidateEvents.request, {
      timingReason: 'candidate-assignment', timing: { candidates: timing.missingCandidates.request }
    });
  } else {
    request = result(reliableAbsence ? 'missing' : 'undetermined');
  }

  let picture;
  if (flow.picture) {
    picture = applyMarkerGate('picture',
      milestone(flow.picture, slot.pictureDueMs, reliableAbsence, !flow.request),
      flow.picture, slot, timing);
  } else if (timing.missingCandidates.picture.length) {
    picture = result('undetermined', candidateEvents.picture, {
      timingReason: 'candidate-assignment', timing: { candidates: timing.missingCandidates.picture }
    });
  } else {
    picture = milestone(null, slot.pictureDueMs, reliableAbsence, !flow.request);
  }

  let assist;
  if (!slot.assistRequired) {
    assist = result('not-required', flow.assist ? [flow.assist] : []);
  } else if (flow.assist) {
    assist = applyMarkerGate('assist',
      milestone(flow.assist, slot.assistDueMs, reliableAbsence, !flow.request),
      flow.assist, slot, timing);
  } else if (timing.missingCandidates.assist.length) {
    assist = result('undetermined', candidateEvents.assist, {
      timingReason: 'candidate-assignment', timing: { candidates: timing.missingCandidates.assist }
    });
  } else {
    assist = milestone(null, slot.assistDueMs, reliableAbsence, !flow.request);
  }

  let stop;
  if (flow.stop) {
    stop = applyMarkerGate('stop', result('observed', [flow.stop]), flow.stop, slot, timing);
  } else if (timing.missingCandidates.stop.length) {
    stop = result('undetermined', candidateEvents.stop, {
      timingReason: 'candidate-assignment', timing: { candidates: timing.missingCandidates.stop }
    });
  } else {
    stop = result(reliableAbsence && flow.request ? 'missing' : 'undetermined');
  }

  const states = [request.state, picture.state, assist.state, stop.state];
  let disposition;
  if (states.some(state => state === 'late' || state === 'missing') || flow.interruptions.length) {
    disposition = 'review';
  } else if (!reliableAbsence || states.includes('undetermined')) {
    disposition = 'insufficient';
  } else {
    disposition = 'clear';
  }
  // 证据矛盾本身是需要值守人员处置的异常，但结论状态仍以标记裁决为准；
  // 若所有标记都已确定且无中断，矛盾不会凭空制造 review。
  if (timing.resolution === 'contradictory' && disposition === 'clear') disposition = 'insufficient';

  return {
    id: slot.id, venue: slot.venue, device: slot.device,
    window: { opensMs: slot.opensMs, closesMs: slot.closesMs },
    coverage: complete ? 'complete' : spans.length ? 'partial' : 'unconfirmed',
    coverageCertain: certainComplete,
    timing,
    attribution: timing,
    request, picture, assist, stop,
    disposition, interruptions: flow.interruptions, notices: flow.notices
  };
}

export function assessScreenings(schedule, timeline, timingPlan = null) {
  const effectivePlan = timingPlan ?? timingPlanFromEvents(timeline);
  const { byScreening, unattached } = assignEvents(schedule, timeline.events);
  const coverage = new CoverageIndex(timeline.coverage);
  const eventsByDevice = new Map();
  for (const event of timeline.events) {
    const list = eventsByDevice.get(event.device) ?? [];
    list.push(event);
    eventsByDevice.set(event.device, list);
  }
  const boundariesByScreening = new Map();
  if (effectivePlan) {
    for (const [device, slots] of schedule.entries()) {
      const boundaries = analyzeBoundaries(slots, effectivePlan, eventsByDevice.get(device) ?? []);
      for (const boundary of boundaries) {
        for (const id of [boundary.previousScreening, boundary.nextScreening]) {
          const list = boundariesByScreening.get(id) ?? [];
          list.push(boundary);
          boundariesByScreening.set(id, list);
        }
      }
    }
  }
  const screenings = [];
  for (const slots of schedule.values()) {
    for (const slot of slots) {
      screenings.push(assessSlot(
        slot,
        byScreening.get(slot.id) ?? [],
        coverage,
        slots,
        eventsByDevice.get(slot.device) ?? [],
        effectivePlan,
        boundariesByScreening.get(slot.id) ?? []
      ));
    }
  }
  screenings.sort((a, b) => a.window.opensMs - b.window.opensMs || a.id.localeCompare(b.id, 'en'));
  const totals = { clear: 0, review: 0, insufficient: 0 };
  for (const screening of screenings) totals[screening.disposition]++;
  const boundaries = [...boundariesByScreening.values()].flat();
  return { screenings, totals, unattached, boundaries };
}
