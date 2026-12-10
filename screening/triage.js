const MARKERS = ['request', 'picture', 'assist', 'stop'];

function check(kind, subject, detail, offsets = []) {
  return { kind, subject, detail, offsets };
}

function offsetsOf(evidence) {
  return evidence.map(row => row.offset);
}

// 既有契约：标记状态对应的截止点/缺失/未确认检查。
function markerTimingChecks(screening) {
  const checks = [];
  for (const name of MARKERS) {
    const marker = screening[name];
    if (marker.state === 'late') {
      checks.push(check('deadline-observed', name, { delayMs: marker.delayMs }, offsetsOf(marker.evidence)));
    } else if (marker.state === 'missing') {
      checks.push(check('milestone-absent', name, { window: screening.window }));
    } else if (marker.state === 'undetermined') {
      checks.push(check('milestone-unconfirmed', name, { window: screening.window }));
    }
  }
  return checks;
}

// 校时证据不确定性对应的归属/边界检查。
function clockTimingChecks(screening) {
  const checks = [];
  const timing = screening.timing;
  if (!timing || timing.mode !== 'uncertain-evidence') return checks;
  if (timing.resolution === 'ambiguous') {
    const ambiguousSignals = timing.signals.filter(item => item.resolution === 'ambiguous');
    checks.push(check('clock-attribution-ambiguous', 'capture', {
      resolution: timing.resolution,
      signals: ambiguousSignals.map(item => ({
        offset: item.offset, cue: item.cue, range: item.range,
        outcomes: item.outcomes.map(outcome => ({
          screeningId: outcome.screeningId, necessary: outcome.necessary,
          punctuality: outcome.punctuality
        }))
      }))
    }, ambiguousSignals.map(item => item.offset)));
  } else if (timing.resolution === 'contradictory') {
    checks.push(check('clock-evidence-conflict', 'capture', {
      resolution: timing.resolution, conflicts: timing.conflicts
    }, timing.conflicts.map(item => item.offset).filter(Boolean)));
  } else if (timing.resolution === 'unique') {
    const determined = timing.signals.filter(item => item.resolution === 'unique');
    checks.push(check('clock-attribution-determined', 'capture', {
      resolution: timing.resolution,
      signals: determined.map(item => ({
        offset: item.offset, cue: item.cue, range: item.range,
        screening: item.outcomes.length === 1 ? item.outcomes[0].screeningId : null
      }))
    }, determined.map(item => item.offset)));
  }
  for (const boundary of timing.boundaries ?? []) {
    if (boundary.resolution === 'both-possible') {
      checks.push(check('adjacent-window-both-possible', 'capture', {
        boundaryMs: boundary.boundaryMs,
        previous: boundary.previousScreening, next: boundary.nextScreening,
        signals: boundary.signals.map(signal => ({
          offset: signal.offset, cue: signal.cue, range: signal.range
        }))
      }, boundary.signals.map(signal => signal.offset)));
    } else if (boundary.resolution === 'contradictory') {
      checks.push(check('adjacent-window-contradiction', 'capture', {
        boundaryMs: boundary.boundaryMs,
        previous: boundary.previousScreening, next: boundary.nextScreening
      }, boundary.signals.map(signal => signal.offset)));
    } else if (boundary.signals.length) {
      checks.push(check('adjacent-window-unique', 'capture', {
        boundaryMs: boundary.boundaryMs,
        previous: boundary.previousScreening, next: boundary.nextScreening,
        signals: boundary.signals.map(signal => ({
          offset: signal.offset, cue: signal.cue, range: signal.range,
          sides: signal.sides
        }))
      }, boundary.signals.map(signal => signal.offset)));
    }
  }
  return checks;
}

function interruptionChecks(screening) {
  return screening.interruptions.map(entry =>
    check('signal-interruption', 'picture', {
      ending: entry.state,
      durationMs: entry.durationMs,
      reasonCode: entry.reasonCode
    }, offsetsOf(entry.evidence)));
}

function clipCoverage(screening, spans) {
  const { opensMs, closesMs } = screening.window;
  return spans.filter(span => span.device === screening.device &&
    span.startMs < closesMs && span.endMs > opensMs).map(span => ({
    epoch: span.epoch,
    run: span.run,
    bootOffset: span.bootOffset,
    startMs: Math.max(span.startMs, opensMs),
    endMs: Math.min(span.endMs, closesMs)
  }));
}

function planEvidence(screening, spans, clockEvidence = null) {
  const references = new Map();
  const add = (offset, purpose, fields) => {
    let entry = references.get(offset);
    if (!entry) {
      entry = { offset, purposes: [], fields };
      references.set(offset, entry);
    }
    if (!entry.purposes.includes(purpose)) entry.purposes.push(purpose);
  };
  const visit = (row, purpose) => {
    add(row.offset, purpose, { kind: 'sample', device: row.device, seq: row.seq, pc: row.pc });
    if (row.loadOffset !== undefined) {
      add(row.loadOffset, 'mapping', { kind: 'load', device: row.device });
    }
    add(row.bootOffset, 'boot', { kind: 'boot', device: row.device, epoch: row.epoch });
    for (const offset of row.clockOffsets) add(offset, 'cue-clock', { kind: 'clock', device: row.device });
    for (const offset of row.evidenceOffsets ?? []) {
      add(offset, 'clock-evidence', { device: row.device });
    }
  };
  for (const subject of MARKERS) {
    for (const row of screening[subject].evidence) visit(row, subject);
  }
  for (const entry of screening.interruptions) {
    for (const row of entry.evidence) visit(row, 'interruption');
  }
  for (const span of spans) {
    const fields = { kind: 'clock', device: screening.device };
    add(span.startOffset, 'coverage-start', fields);
    add(span.endOffset, 'coverage-end', fields);
  }
  // 终端校时锚点本身的物理帧也是可回放依据（按其实际记录类型核对字节）。
  for (const anchor of clockEvidence?.anchors ?? []) {
    const resolved = anchor.resolved;
    if (!resolved) continue;
    add(resolved.offset, 'clock-evidence', {
      kind: resolved.kind, device: anchor.device, seq: resolved.seq
    });
  }
  return [...references.values()].sort((a, b) => a.offset - b.offset);
}

export function triage(report, id) {
  const screening = report.screenings.find(row => row.id === id);
  if (!screening) throw new Error(`unknown screening: ${id}`);
  const coverage = clipCoverage(screening, report.reconstruction.coverage);
  const spans = report.reconstruction.coverage.filter(span => span.device === screening.device &&
    span.startMs < screening.window.closesMs && span.endMs > screening.window.opensMs);
  const checks = [...markerTimingChecks(screening), ...clockTimingChecks(screening),
    ...interruptionChecks(screening)];
  const evidenceDiagnostics = (report.clockEvidence?.issues ?? [])
    .filter(issue => issue.device === screening.device);
  const diagnostics = [
    ...report.reconstruction.issues.filter(issue => issue.device === screening.device),
    ...evidenceDiagnostics
  ];
  if (screening.coverage !== 'complete') {
    checks.unshift(check('coverage-unconfirmed', 'capture', {
      spans: coverage.length,
      deviceIssueCount: diagnostics.length,
      captureIssueCount: report.capture.issueCount
    }));
  }
  for (const notice of screening.notices) {
    checks.push(check('cue-order', 'capture', { code: notice.code }, [notice.offset]));
  }
  return {
    screening: screening.id, device: screening.device, disposition: screening.disposition,
    window: screening.window, coverage, coverageCertain: screening.coverageCertain ?? null,
    timing: screening.timing ?? null,
    checks, diagnostics,
    evidence: planEvidence(screening, spans, report.clockEvidence)
  };
}
