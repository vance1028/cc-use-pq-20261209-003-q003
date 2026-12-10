import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { encodeFrame } from '../capture/frame.js';
import { decodeCapture } from '../capture/decoder.js';
import { trainingCapture } from '../capture/controller.js';
import { analyzeCapture } from '../screening/analyze.js';
import {
  readClockEvidence, resolveClockEvidence, rateBounds
} from '../reconstruct/evidence.js';
import { ingestCase, replayCase } from '../archive/case.js';
import { compareCases } from '../archive/compare.js';
import { investigateCase } from '../archive/investigate.js';
import { readSchedule } from '../screening/schedule.js';
import { assessScreenings } from '../screening/assessment.js';
import {
  buildClockScenarioCapture, buildJointResolutionCapture,
  clockScenarioSymbols, clockScenarioSchedule,
  clockScenarioCoarseEvidence, clockScenarioPreciseEvidence,
  clockScenarioConflictEvidence
} from '../capture/clock-scenario.js';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../bin/projection.js', import.meta.url));
const fixtureSymbols = await readFile(new URL('../fixtures/symbols.json', import.meta.url));
const fixtureSchedule = await readFile(new URL('../fixtures/schedule.json', import.meta.url));

const O = 1_800_000_000_000;
const scenarioSymbols = Buffer.from(JSON.stringify(clockScenarioSymbols()));
const scenarioSchedule = Buffer.from(JSON.stringify(clockScenarioSchedule()));

function evidenceBuffer(doc) {
  return Buffer.from(JSON.stringify(doc));
}

test('clock evidence documents accept tolerant schemas and reject malformed input', () => {
  const parsed = readClockEvidence({
    version: 1,
    anchors: [{ device: 2, seq: 3, readMs: 1000, errorMs: 5 }]
  });
  assert.equal(parsed.anchors[0].location.type, 'seq');
  assert.deepEqual([parsed.anchors[0].loMs, parsed.anchors[0].hiMs], [995, 1005]);

  const aliases = readClockEvidence({
    evidence: [{ deviceId: 9, frameOffset: 280, observedMs: O + 2000, maxErrorMs: 15 }]
  });
  assert.equal(aliases.anchors[0].device, 9);
  assert.equal(aliases.anchors[0].location.value, 280);
  assert.equal(aliases.anchors[0].errorMs, 15);

  // 规范化输出再次受理保持幂等。
  const planDoc = readClockEvidence(parsed);
  assert.equal(planDoc.anchors[0].location.type, 'seq');

  assert.throws(() => readClockEvidence({ version: 2, anchors: [] }), /version 1/);
  assert.throws(() => readClockEvidence({ anchors: [] }), /1–10000/);
  assert.throws(() => readClockEvidence({ anchors: [{ device: 0, errorMs: 1 }] }), /device/);
  assert.throws(() => readClockEvidence({ anchors: [{ device: 1, offset: 0, errorMs: -1 }] }), /error/);
  assert.throws(() => readClockEvidence({ anchors: [{ device: 1, errorMs: 1 }] }), /locator/);
  assert.deepEqual(rateBounds(100), { lo: 98, hi: 102 });
  assert.deepEqual(rateBounds(10), { lo: 10, hi: 10 });
});

test('coarse terminal anchor leaves adjacent-window signals with two legal explanations', async () => {
  const scenario = buildClockScenarioCapture();
  const report = await analyzeCapture(
    scenario.frames, scenarioSymbols, scenarioSchedule,
    evidenceBuffer(clockScenarioCoarseEvidence(scenario.offsets))
  );
  assert.deepEqual(report.totals, { clear: 1, review: 0, insufficient: 1 });
  assert.equal(report.clockEvidence.summary.contradictoryRuns, 0);

  const matinee = report.screenings.find(row => row.id === 'boundary-matinee');
  const evening = report.screenings.find(row => row.id === 'boundary-evening');
  assert.equal(matinee.disposition, 'insufficient');
  assert.equal(matinee.timing.resolution, 'ambiguous');
  assert.equal(matinee.request.state, 'observed');
  assert.equal(matinee.picture.state, 'on-time');
  // 名义上晚到 5ms 的辅助声道，在粗误差下可能准时也可能落入晚场，不能充当肯定凭证。
  assert.equal(matinee.assist.state, 'undetermined');
  assert.equal(matinee.assist.evidence[0].offset, scenario.offsets.matineeAssist);
  assert.equal(matinee.assist.timing.resolution, 'ambiguous');
  assert.deepEqual(matinee.assist.timing.range, { loMs: O + 1980, hiMs: O + 2010 });
  assert.equal(matinee.stop.state, 'undetermined');
  assert.deepEqual(matinee.stop.timing.range, { loMs: O + 1983, hiMs: O + 2013 });

  // 晚场自己的证据远离边界且区间确定，结论不被同设备边界歧义改写。
  assert.equal(evening.disposition, 'clear');
  assert.equal(evening.timing.resolution, 'unique');
  assert.equal(evening.assist.state, 'on-time');

  assert.equal(report.clockEvidence.boundaries.length, 1);
  const boundary = report.clockEvidence.boundaries[0];
  assert.equal(boundary.boundaryMs, O + 2000);
  assert.equal(boundary.resolution, 'both-possible');
  assert.equal(boundary.bothPossible, true);
  assert.deepEqual(boundary.signals.map(signal => signal.offset).sort((a, b) => a - b),
    [scenario.offsets.matineeAssist, scenario.offsets.matineeStop].sort((a, b) => a - b));
  const assistSide = boundary.signals.find(signal => signal.offset === scenario.offsets.matineeAssist);
  assert.equal(assistSide.sides['boundary-matinee'].feasible, true);
  assert.equal(assistSide.sides['boundary-evening'].feasible, true);
});

test('a more precise re-submitted anchor resolves the ambiguity and confirms the late assist', async () => {
  const scenario = buildClockScenarioCapture();
  const report = await analyzeCapture(
    scenario.frames, scenarioSymbols, scenarioSchedule,
    evidenceBuffer(clockScenarioPreciseEvidence(scenario.offsets))
  );
  assert.deepEqual(report.totals, { clear: 1, review: 1, insufficient: 0 });
  const matinee = report.screenings.find(row => row.id === 'boundary-matinee');
  assert.equal(matinee.disposition, 'review');
  assert.equal(matinee.timing.resolution, 'unique');
  assert.equal(matinee.assist.state, 'late');
  assert.equal(matinee.assist.delayMs, 5);
  assert.deepEqual(matinee.assist.delayRangeMs, { min: 5, max: 5 });
  assert.equal(matinee.stop.state, 'observed');
  const boundary = report.clockEvidence.boundaries[0];
  assert.equal(boundary.resolution, 'unique');
  assert.equal(boundary.unique, true);
  const evening = report.screenings.find(row => row.id === 'boundary-evening');
  assert.equal(evening.disposition, 'clear');
});

test('a clearly attributed companion clock in the same run jointly eliminates ambiguity', async () => {
  const joint = buildJointResolutionCapture();
  const report = await analyzeCapture(
    joint.frames, scenarioSymbols, scenarioSchedule,
    evidenceBuffer(clockScenarioCoarseEvidence(joint.offsets))
  );
  assert.deepEqual(report.totals, { clear: 1, review: 1, insufficient: 0 });
  const matinee = report.screenings.find(row => row.id === 'boundary-matinee');
  assert.equal(matinee.assist.state, 'late');
  assert.equal(matinee.assist.delayMs, 5);
  assert.equal(matinee.assist.timing.resolution, 'unique');
  assert.deepEqual(matinee.assist.timing.range, { loMs: O + 1995, hiMs: O + 1995 });
  assert.equal(report.clockEvidence.boundaries[0].resolution, 'unique');
});

test('contradictory terminal evidence is reported as a distinct conflict state without crashing', async () => {
  const scenario = buildClockScenarioCapture();
  const report = await analyzeCapture(
    scenario.frames, scenarioSymbols, scenarioSchedule,
    evidenceBuffer(clockScenarioConflictEvidence(scenario.offsets))
  );
  assert.equal(report.capture.issueCount, 0);
  assert.deepEqual(report.totals, { clear: 0, review: 0, insufficient: 2 });
  assert.equal(report.clockEvidence.summary.contradictoryRuns, 1);
  assert.ok(report.clockEvidence.issues.some(issue =>
    issue.code === 'clock-evidence-conflict' && issue.device === 9));
  for (const id of ['boundary-matinee', 'boundary-evening']) {
    const screening = report.screenings.find(row => row.id === id);
    assert.equal(screening.timing.resolution, 'contradictory');
    assert.equal(screening.coverageCertain, false);
    for (const marker of ['request', 'picture', 'assist', 'stop']) {
      assert.equal(screening[marker].state, 'undetermined');
    }
    assert.equal(screening.timing.boundaries[0].resolution, 'contradictory');
  }
});

test('terminal-only anchors propagate uncertainty outward and preserve a confirmed late cue', async () => {
  const W = 2_000_000_000_000;
  const symbols = Buffer.from(JSON.stringify({
    version: 1,
    images: [{ id: 11, name: 'terminal-only', ranges: [
      { start: 0, span: 4, cue: 'request' },
      { start: 4, span: 4, cue: 'picture' },
      { start: 8, span: 4, cue: 'assist' }
    ] }]
  }));
  const schedule = Buffer.from(JSON.stringify({
    version: 1,
    screenings: [{
      id: 'terminal-only-show', venue: 'Duty Terminal Hall', device: 11,
      opensMs: W + 100, closesMs: W + 200,
      pictureDueMs: W + 130, assistDueMs: W + 180, assistRequired: true
    }]
  }));
  const frames = [
    encodeFrame({ kind: 'boot', seq: 0, device: 11, tick: 0, epoch: 1 }),
    encodeFrame({ kind: 'load', seq: 1, device: 11, tick: 0, image: 11, base: 100, span: 16, generation: 1 }),
    encodeFrame({ kind: 'sample', seq: 2, device: 11, tick: 10, pc: 100, value: 0 }),
    encodeFrame({ kind: 'sample', seq: 3, device: 11, tick: 85, pc: 108, value: 0 })
  ];
  const tight = Buffer.from(JSON.stringify({
    version: 1,
    anchors: [{ id: 't', device: 11, offset: 0, readMs: W + 100, errorMs: 2 }]
  }));
  const tightReport = await analyzeCapture(frames, symbols, schedule, tight);
  const tightShow = tightReport.screenings[0];
  assert.equal(tightShow.assist.state, 'late');
  assert.equal(tightShow.assist.delayMs, 5);
  assert.equal(tightShow.assist.timing.resolution, 'unique');
  assert.deepEqual(tightShow.assist.delayRangeMs, { min: 2, max: 8 });

  const wide = Buffer.from(JSON.stringify({
    version: 1,
    anchors: [{ id: 'w', device: 11, offset: 0, readMs: W + 100, errorMs: 30 }]
  }));
  const wideReport = await analyzeCapture(frames, symbols, schedule, wide);
  const wideShow = wideReport.screenings[0];
  assert.equal(wideShow.assist.state, 'undetermined');
  assert.equal(wideShow.assist.timing.resolution, 'ambiguous');
});

test('evidence ambiguity on one device never changes another device proven result', async () => {
  const capture = await trainingCapture('incident');
  // 给 hill（设备 2）的起始精确时钟附加小误差证据；同运行末端精确锚点
  // 与 2% 速率契约仍把时间约束在原结论附近。
  const compatibleHill = Buffer.from(JSON.stringify({
    version: 1,
    anchors: [{ device: 2, offset: 120, readMs: 1795000000000, errorMs: 5 }]
  }));
  const report = await analyzeCapture(capture, fixtureSymbols, fixtureSchedule, compatibleHill);
  assert.deepEqual(report.totals, { clear: 1, review: 1, insufficient: 0 });
  const hill = report.screenings.find(row => row.id === 'hill-matinee');
  const city = report.screenings.find(row => row.id === 'city-matinee');
  assert.equal(hill.disposition, 'clear');
  assert.equal(hill.timing.resolution, 'unique');
  assert.equal(hill.picture.state, 'on-time');
  assert.equal(hill.assist.state, 'on-time');
  // 设备 1 没有任何证据约束，原精确锚点契约与已确认晚到/中断完全保留。
  assert.equal(city.timing.resolution, 'exact');
  assert.equal(city.picture.state, 'late');
  assert.equal(city.picture.delayMs, 5);
  assert.equal(city.interruptions[0].durationMs, 22);

  // 给设备 1 一份与采集时钟链矛盾的证据：冲突只落在设备 1。
  const bogusCity = Buffer.from(JSON.stringify({
    version: 1,
    anchors: [{ device: 1, offset: 80, readMs: 1795000000500, errorMs: 1 }]
  }));
  const conflictReport = await analyzeCapture(capture, fixtureSymbols, fixtureSchedule, bogusCity);
  const conflictCity = conflictReport.screenings.find(row => row.id === 'city-matinee');
  const conflictHill = conflictReport.screenings.find(row => row.id === 'hill-matinee');
  assert.equal(conflictCity.timing.resolution, 'contradictory');
  assert.ok(conflictReport.clockEvidence.issues.some(issue =>
    issue.code === 'clock-evidence-conflict' && issue.device === 1));
  // 原精确锚点算出的中断证词仍按既有契约保留。
  assert.equal(conflictCity.interruptions[0].durationMs, 22);
  assert.equal(conflictHill.disposition, 'clear');
  assert.equal(conflictHill.timing.resolution, 'exact');
  assert.equal(conflictHill.picture.state, 'on-time');
});

test('clock evidence is archived as a replayable basis and compare clarifies re-intake', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'projection-evidence-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dir = join(directory, 'case');
  await mkdir(dir, { recursive: true });
  const scenario = buildClockScenarioCapture();
  const paths = {
    capture: join(dir, 'boundary.lux'),
    symbols: join(dir, 'symbols.json'),
    schedule: join(dir, 'schedule.json'),
    'clock-evidence': join(dir, 'coarse.json')
  };
  await writeFile(paths.capture, Buffer.concat(scenario.frames));
  await writeFile(paths.symbols, JSON.stringify(clockScenarioSymbols()));
  await writeFile(paths.schedule, JSON.stringify(clockScenarioSchedule()));
  await writeFile(paths['clock-evidence'], JSON.stringify(clockScenarioCoarseEvidence(scenario.offsets)));
  const root = join(directory, 'archive');

  const coarse = await ingestCase(root, paths);
  const coarseAgain = await ingestCase(root, paths);
  assert.equal(coarseAgain.id, coarse.id);
  assert.ok(coarse.receipt.objects.clockEvidence);
  const replayed = await replayCase(root, coarse.id);
  assert.equal(replayed.report.clockEvidence.summary.anchors, 1);
  assert.equal(replayed.report.screenings.find(row => row.id === 'boundary-matinee').timing.resolution,
    'ambiguous');

  paths['clock-evidence'] = join(dir, 'precise.json');
  await writeFile(paths['clock-evidence'], JSON.stringify(clockScenarioPreciseEvidence(scenario.offsets)));
  const precise = await ingestCase(root, paths);
  assert.notEqual(precise.id, coarse.id);
  const preciseReplay = await replayCase(root, precise.id);
  const preciseMatinee = preciseReplay.report.screenings.find(row => row.id === 'boundary-matinee');
  assert.equal(preciseMatinee.timing.resolution, 'unique');
  assert.equal(preciseMatinee.assist.state, 'late');

  const comparison = await compareCases(root, coarse.id, precise.id);
  const matineeComparison = comparison.screenings.find(row => row.id === 'boundary-matinee');
  assert.equal(matineeComparison.timing.before, 'ambiguous');
  assert.equal(matineeComparison.timing.after, 'unique');
  assert.equal(comparison.clockEvidence.changed, true);

  const detail = await investigateCase(root, precise.id, 'boundary-matinee');
  assert.ok(detail.checks.some(item => item.kind === 'clock-attribution-determined'));
  assert.ok(detail.frames.every(frame => frame.status === 'verified-frame'));
  const evidenceFrame = detail.frames.find(frame =>
    frame.purposes.includes('clock-evidence') && frame.record.kind === 'clock');
  assert.equal(evidenceFrame.offset, scenario.offsets.terminalClock);
  assert.equal(evidenceFrame.record.seq, 7);
});

test('CLI accepts the evidence option alias and emits the boundary report', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'projection-evidence-cli-'));
  try {
    const scenario = buildClockScenarioCapture();
    const capturePath = join(directory, 'boundary.lux');
    const symbolsPath = join(directory, 'symbols.json');
    const schedulePath = join(directory, 'schedule.json');
    const evidencePath = join(directory, 'coarse.json');
    await writeFile(capturePath, Buffer.concat(scenario.frames));
    await writeFile(symbolsPath, JSON.stringify(clockScenarioSymbols()));
    await writeFile(schedulePath, JSON.stringify(clockScenarioSchedule()));
    await writeFile(evidencePath, JSON.stringify(clockScenarioCoarseEvidence(scenario.offsets)));
    const { stdout } = await exec(process.execPath, [
      entry, 'analyze', '--capture', capturePath, '--symbols', symbolsPath,
      '--schedule', schedulePath, '--evidence', evidencePath
    ], { timeout: 15_000 });
    const report = JSON.parse(stdout);
    assert.equal(report.clockEvidence.boundaries[0].resolution, 'both-possible');
    assert.equal(report.screenings.find(row => row.id === 'boundary-matinee').assist.state, 'undetermined');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('solver plans are deterministic for the same bytes', async () => {
  const scenario = buildClockScenarioCapture();
  const decodedCapture = await decodeCapture(scenario.frames);
  const doc = clockScenarioCoarseEvidence(scenario.offsets);
  const first = resolveClockEvidence(decodedCapture, doc);
  const second = resolveClockEvidence(decodedCapture, JSON.parse(JSON.stringify(doc)));
  assert.deepEqual(
    first.byOffset.get(scenario.offsets.matineeAssist),
    second.byOffset.get(scenario.offsets.matineeAssist)
  );
  assert.equal(first.summary.contradictoryRuns, 0);
});

test('hand-built interval events drive the same attribution rules through assessScreenings', () => {
  const matrix = readSchedule({
    version: 1,
    screenings: [
      { id: 'day', venue: 'V', device: 5, opensMs: 100, closesMs: 200,
        pictureDueMs: 135, assistDueMs: 155, assistRequired: true },
      { id: 'night', venue: 'V', device: 5, opensMs: 200, closesMs: 300,
        pictureDueMs: 235, assistDueMs: 255, assistRequired: true }
    ]
  });
  const base = {
    symbol: { status: 'resolved', cue: 'assist', loadOffset: 80 },
    epoch: 1, run: 0, bootOffset: 0, device: 5, pc: 108, value: 0,
    clockOffsets: [], evidenceOffsets: []
  };
  const request = {
    ...base, symbol: { status: 'resolved', cue: 'request', loadOffset: 80 },
    offset: 120, seq: 3, wallMs: 110, timeRange: { loMs: 110, hiMs: 110 }, timingStatus: 'ok'
  };
  const boundaryAssist = {
    ...base, offset: 200, seq: 5, wallMs: 199,
    timeRange: { loMs: 190, hiMs: 210 }, timingStatus: 'ok'
  };
  const report = assessScreenings(matrix, { events: [request, boundaryAssist], coverage: [] });
  const day = report.screenings.find(row => row.id === 'day');
  const night = report.screenings.find(row => row.id === 'night');
  assert.equal(day.assist.state, 'undetermined');
  assert.equal(day.timing.resolution, 'ambiguous');
  assert.equal(night.assist.state, 'undetermined');
  assert.equal(night.timing.missingCandidates.assist.length, 1);
  assert.equal(report.boundaries[0].resolution, 'both-possible');
  // 无区间的普通事件仍走精确契约。
  const exact = assessScreenings(matrix, {
    events: [{ ...request, timeRange: undefined, timingStatus: undefined }], coverage: []
  });
  assert.equal(exact.screenings[0].timing.resolution, 'exact');
});
