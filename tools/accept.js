import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  buildClockScenarioCapture, clockScenarioSymbols, clockScenarioSchedule,
  clockScenarioCoarseEvidence, clockScenarioPreciseEvidence
} from '../capture/clock-scenario.js';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../bin/projection.js', import.meta.url));
const symbols = fileURLToPath(new URL('../fixtures/symbols.json', import.meta.url));
const schedule = fileURLToPath(new URL('../fixtures/schedule.json', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'projection-accept-'));
const archive = join(directory, 'archive');
const input = profile => join(directory, profile + '.lux');
const common = profile => ['--capture', input(profile), '--symbols', symbols, '--schedule', schedule];

async function command(...args) {
  const { stdout } = await exec(process.execPath, [entry, ...args],
    { maxBuffer: 4 * 1024 * 1024, timeout: 10_000, windowsHide: true });
  return JSON.parse(stdout);
}

const start = performance.now();
try {
  await mkdir(archive);
  for (const profile of ['incident', 'clear', 'incomplete']) {
    await command('capture', '--out', input(profile), '--profile', profile);
    assert.ok((await readFile(input(profile))).length > 100);
  }
  const healthy = await command('analyze', ...common('clear'));
  assert.equal(healthy.screenings.find(slot => slot.id === 'hill-matinee').disposition, 'clear');
  const damaged = await command('analyze', ...common('incomplete'));
  const city = damaged.screenings.find(slot => slot.id === 'city-matinee');
  assert.equal(city.disposition, 'insufficient');
  assert.equal(city.picture.state, 'undetermined');
  assert.ok(damaged.capture.issues.some(issue => issue.code === 'bad-crc'));
  const saved = await command('ingest', '--archive', archive, ...common('incident'));
  const repeated = await command('ingest', '--archive', archive, ...common('incident'));
  assert.equal(repeated.id, saved.id);
  const checked = await command('replay', '--archive', archive, '--id', saved.id);
  assert.deepEqual(checked.report.totals, { clear: 1, review: 1, insufficient: 0 });
  const detail = await command('investigate', '--archive', archive, '--id', saved.id,
    '--screening', 'city-matinee');
  assert.ok(detail.checks.some(item => item.kind === 'deadline-observed' && item.detail.delayMs === 5));
  const interruption = detail.checks.find(item => item.kind === 'signal-interruption');
  assert.equal(interruption.detail.durationMs, 22);
  assert.ok(detail.frames.some(frame => frame.record.kind === 'load'));
  assert.ok(detail.frames.every(frame => frame.status === 'verified-frame'));

  // 校时证据专项：同设备相邻两场 + 截止点附近样本，粗锚点两可、精确锚点消歧。
  const evidenceDir = join(directory, 'evidence');
  await mkdir(evidenceDir, { recursive: true });
  const scenario = buildClockScenarioCapture();
  const evCapture = join(evidenceDir, 'boundary.lux');
  const evSymbols = join(evidenceDir, 'symbols.json');
  const evSchedule = join(evidenceDir, 'schedule.json');
  const evCoarse = join(evidenceDir, 'coarse.json');
  const evPrecise = join(evidenceDir, 'precise.json');
  const evArchive = join(evidenceDir, 'archive');
  await writeFile(evCapture, Buffer.concat(scenario.frames));
  await writeFile(evSymbols, JSON.stringify(clockScenarioSymbols()));
  await writeFile(evSchedule, JSON.stringify(clockScenarioSchedule()));
  await writeFile(evCoarse, JSON.stringify(clockScenarioCoarseEvidence(scenario.offsets)));
  await writeFile(evPrecise, JSON.stringify(clockScenarioPreciseEvidence(scenario.offsets)));
  const evCommon = ['--capture', evCapture, '--symbols', evSymbols, '--schedule', evSchedule];
  const coarseReport = await command('analyze', ...evCommon, '--clock-evidence', evCoarse);
  const coarseBoundary = coarseReport.clockEvidence.boundaries[0];
  assert.equal(coarseBoundary.resolution, 'both-possible');
  assert.equal(coarseReport.screenings.find(slot => slot.id === 'boundary-matinee').assist.state, 'undetermined');
  assert.equal(coarseReport.screenings.find(slot => slot.id === 'boundary-evening').disposition, 'clear');
  const preciseReport = await command('analyze', ...evCommon, '--clock-evidence', evPrecise);
  const preciseMatinee = preciseReport.screenings.find(slot => slot.id === 'boundary-matinee');
  assert.equal(preciseMatinee.timing.resolution, 'unique');
  assert.equal(preciseMatinee.assist.state, 'late');
  assert.equal(preciseMatinee.assist.delayMs, 5);
  assert.equal(preciseReport.clockEvidence.boundaries[0].resolution, 'unique');
  const evSaved = await command('ingest', '--archive', evArchive, ...evCommon, '--clock-evidence', evCoarse);
  const evRepeated = await command('ingest', '--archive', evArchive, ...evCommon, '--clock-evidence', evCoarse);
  assert.equal(evRepeated.id, evSaved.id);
  const evPreciseSaved = await command('ingest', '--archive', evArchive, ...evCommon, '--clock-evidence', evPrecise);
  assert.notEqual(evPreciseSaved.id, evSaved.id);
  const evCompare = await command('compare', '--archive', evArchive, '--before', evSaved.id, '--after', evPreciseSaved.id);
  const evMatineeCompare = evCompare.screenings.find(row => row.id === 'boundary-matinee');
  assert.equal(evMatineeCompare.timing.before, 'ambiguous');
  assert.equal(evMatineeCompare.timing.after, 'unique');
  const evDetail = await command('investigate', '--archive', evArchive, '--id', evPreciseSaved.id,
    '--screening', 'boundary-matinee');
  assert.ok(evDetail.checks.some(item => item.kind === 'clock-attribution-determined'));
  assert.ok(evDetail.frames.some(frame =>
    frame.purposes.includes('clock-evidence') && frame.offset === scenario.offsets.terminalClock));
  assert.ok(evDetail.frames.every(frame => frame.status === 'verified-frame'));

  const elapsedMs = Math.round(performance.now() - start);
  assert.ok(elapsedMs < 25_000);
  console.log(JSON.stringify({
    profiles: ['incident', 'clear', 'incomplete'],
    totals: checked.report.totals,
    corroboratingFrames: detail.frames.length,
    clockEvidence: {
      coarseBoundary: coarseBoundary.resolution,
      preciseBoundary: preciseReport.clockEvidence.boundaries[0].resolution,
      compareTransition: [evMatineeCompare.timing.before, evMatineeCompare.timing.after],
      evidenceFrames: evDetail.frames.length
    },
    elapsedMs
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
