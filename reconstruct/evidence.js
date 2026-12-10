// 值守终端校时证据：带最大误差的区间锚点与联合时间约束求解。
//
// 采集内的 type-2 时钟帧是“精确锚点”，仍由 ./clock.js 的既有契约处理；
// 本模块只在受理了终端校时证据时启用。终端证据把某个设备计数器坐标上的
// 真实墙钟时间约束在 [readMs - errorMs, readMs + errorMs] 内。
//
// 同一段运行中的所有信号共享同一组锚点变量，因此这里构建的是覆盖整条
// 锚点链的差值约束网络（2% 计数速率契约与 clock.js 一致），再把每个
// 采样坐标的可行时间区间投影出来。所有查询都基于同一个网络，故两个信号
// 的不确定性是相关的，不会被当成互不相关的 ±error 独立区间。

import { partitionEpochs } from './epochs.js';
import { isWord } from '../capture/frame.js';

export const CLOCK_EVIDENCE_VERSION = 1;
export const EVIDENCE_LIMIT = 2 * 1024 * 1024;
const MAX_ANCHORS = 10_000;
const RATE_NUMERATOR = 20_000;
const RATE_DENOMINATOR = 1_000_000;

const utf8 = new TextDecoder('utf-8', { fatal: true });

function hasOwn(value, key) {
  return value !== null && typeof value === 'object' &&
    Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined;
}

function pick(raw, keys) {
  for (const key of keys) {
    if (hasOwn(raw, key)) return raw[key];
  }
  return undefined;
}

function nonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

// 与 clock.js 的 acceptable() 同一判据，返回整数毫秒增量允许的闭区间。
// |d - delta| * 1e6 <= delta * 20000  =>  delta - floor(delta/50) <= d <= delta + floor(delta/50)
export function rateBounds(delta) {
  if (!Number.isSafeInteger(delta) || delta <= 0) return null;
  const slack = Math.floor((delta * RATE_NUMERATOR) / RATE_DENOMINATOR);
  return { lo: delta - slack, hi: delta + slack };
}

export function rateIncrementAccepted(delta, increment) {
  const bounds = rateBounds(delta);
  return bounds !== null && increment >= bounds.lo && increment <= bounds.hi;
}

// 解析终端校时证据文档。字段名保持宽松，便于不同值守终端导出格式接入；
// 语义模型始终是：设备 + 采集位置（或原始计数坐标）+ 读到的时间 + 最大误差。
export function readClockEvidence(document) {
  let doc = document;
  if (Buffer.isBuffer(doc) || doc instanceof Uint8Array) {
    const bytes = Buffer.isBuffer(doc) ? doc : Buffer.from(doc);
    if (bytes.length > EVIDENCE_LIMIT) throw new RangeError('clock evidence exceeds document limit');
    try {
      doc = JSON.parse(utf8.decode(bytes));
    } catch (error) {
      throw new Error(`invalid clock evidence JSON: ${error.message}`, { cause: error });
    }
  } else if (typeof doc === 'string') {
    const trimmed = doc.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      throw new TypeError('clock evidence must be a JSON document or a file path');
    }
    try {
      doc = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`invalid clock evidence JSON: ${error.message}`, { cause: error });
    }
  }
  if (Array.isArray(doc)) doc = { version: CLOCK_EVIDENCE_VERSION, anchors: doc };
  if (!doc || typeof doc !== 'object') {
    throw new TypeError('clock evidence must contain version 1 and 1–10000 anchors');
  }
  const version = doc.version ?? CLOCK_EVIDENCE_VERSION;
  if (version !== CLOCK_EVIDENCE_VERSION) {
    throw new TypeError('clock evidence must contain version 1');
  }
  const rawAnchors = pick(doc, ['anchors', 'evidence', 'readings', 'entries', 'corrections', 'records']);
  if (!Array.isArray(rawAnchors) || rawAnchors.length < 1 || rawAnchors.length > MAX_ANCHORS) {
    throw new TypeError('clock evidence must contain 1–10000 anchors');
  }
  return { version: CLOCK_EVIDENCE_VERSION, anchors: rawAnchors.map(readAnchor) };
}

function readAnchor(raw, index) {
  const label = `clock evidence anchor ${index}`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`invalid ${label}`);
  }
  const device = pick(raw, ['device', 'deviceId', 'deviceNumber', 'controller']);
  if (!isWord(device) || device === 0) {
    throw new TypeError(`invalid device in ${label}`);
  }
  const id = pick(raw, ['id', 'anchorId', 'evidenceId', 'name']);
  if (id !== undefined && id !== null &&
      (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id))) {
    throw new TypeError(`invalid anchor id in ${label}`);
  }

  let location = null;
  if (raw.location && typeof raw.location === 'object' &&
      ['offset', 'seq', 'tick', 'elapsed'].includes(raw.location.type) &&
      (raw.location.type === 'tick'
        ? isWord(raw.location.value)
        : nonNegativeSafeInteger(raw.location.value))) {
    // 已经过本模块规范化的锚点（重复受理/内部传递时保持幂等）。
    location = { type: raw.location.type, value: raw.location.value };
  } else {
    const offset = pick(raw, ['offset', 'frameOffset', 'byteOffset', 'atOffset', 'at',
      'position', 'frame', 'framePosition']);
    const seq = pick(raw, ['seq', 'sequence', 'deviceSeq', 'frameSeq', 'sequenceNumber']);
    const tick = pick(raw, ['tick', 'rawTick', 'counter', 'counterTick', 'tickMs', 'rawCounter']);
    const elapsed = pick(raw, ['elapsed', 'elapsedMs', 'coordinate', 'runElapsed', 'offsetMs']);
    if (offset !== undefined) {
      if (!nonNegativeSafeInteger(offset) || offset > Number.MAX_SAFE_INTEGER - 40) {
        throw new TypeError(`invalid offset in ${label}`);
      }
      location = { type: 'offset', value: offset };
    } else if (seq !== undefined) {
      if (!nonNegativeSafeInteger(seq)) throw new TypeError(`invalid seq in ${label}`);
      location = { type: 'seq', value: seq };
    } else if (tick !== undefined) {
      if (!isWord(tick)) throw new TypeError(`invalid tick in ${label}`);
      location = { type: 'tick', value: tick };
    } else if (elapsed !== undefined) {
      if (!nonNegativeSafeInteger(elapsed)) throw new TypeError(`invalid elapsed in ${label}`);
      location = { type: 'elapsed', value: elapsed };
    } else {
      throw new TypeError(`${label} needs an offset, seq, tick or elapsed locator`);
    }
  }

  const readMs = pick(raw, ['readMs', 'observedMs', 'wallMs', 'timeMs', 'readTimeMs',
    'terminalMs', 'timestampMs', 'ms', 'time', 'readAtMs', 'clockMs']);
  if (readMs !== undefined && readMs !== null && !nonNegativeSafeInteger(readMs)) {
    throw new TypeError(`invalid read time in ${label}`);
  }
  const errorMs = pick(raw, ['errorMs', 'maxErrorMs', 'maximumErrorMs', 'uncertaintyMs',
    'error', 'toleranceMs', 'marginMs', 'maxError', 'uncertainty', 'errorBoundMs', 'plusMinusMs']);
  if (!nonNegativeSafeInteger(errorMs)) {
    throw new TypeError(`invalid maximum error in ${label}`);
  }
  const epochRaw = pick(raw, ['epoch', 'epochId']);
  const epoch = epochRaw === undefined || epochRaw === null ? null : epochRaw;
  if (epoch !== null && !isWord(epoch)) throw new TypeError(`invalid epoch in ${label}`);
  const runRaw = pick(raw, ['run', 'runIndex']);
  const run = runRaw === undefined || runRaw === null ? null : runRaw;
  if (run !== null && !nonNegativeSafeInteger(run)) throw new TypeError(`invalid run in ${label}`);

  const center = readMs ?? null;
  return {
    id: typeof id === 'string' ? id : null,
    device,
    location,
    epoch,
    run,
    readMs: center,
    errorMs,
    loMs: center === null ? null : center - errorMs,
    hiMs: center === null ? null : center + errorMs
  };
}

export function runKeyOf(device, epochId, runIndex) {
  return `${device}/${epochId}/${runIndex}`;
}

// 整数目标值的四舍五入，语义对齐 clock.js 的 Math.round（非负）。
function roundRatio(numerator, denominator) {
  if (numerator < 0n) {
    return Number(-((-numerator * 2n + BigInt(denominator)) / (2n * BigInt(denominator))));
  }
  const rounded = (numerator * 2n + BigInt(denominator)) / (2n * BigInt(denominator));
  return Number(rounded);
}

function addVertex(points, a, b) {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return;
  if (!points.some(point => point.a === a && point.b === b)) points.push({ a, b });
}

// 采样坐标落在两个相邻锚点之间时，按既有线性插值约定求可行时间包络。
// 端点满足收紧后的区间域与该段速率增量约束；线性目标的极值在多边形顶点。
function interpolatedEnvelope(left, right, edge, xCoord) {
  const delta = right.coord - left.coord;
  const d = xCoord - left.coord;
  if (delta <= 0 || d <= 0 || d >= delta) return null;
  const points = [];
  const lines = [
    { kind: 'a', value: left.lo }, { kind: 'a', value: left.hi },
    { kind: 'b', value: right.lo }, { kind: 'b', value: right.hi },
    { kind: 'diag', c: edge.lo }, { kind: 'diag', c: edge.hi }
  ];
  const feasible = (a, b) =>
    a >= left.lo && a <= left.hi && b >= right.lo && b <= right.hi &&
    b - a >= edge.lo && b - a <= edge.hi;
  const consider = (a, b) => {
    if (feasible(a, b)) addVertex(points, a, b);
  };
  for (const a of [left.lo, left.hi]) for (const b of [right.lo, right.hi]) consider(a, b);
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const l1 = lines[i]; const l2 = lines[j];
      if (l1.kind === l2.kind) continue;
      if (l1.kind === 'a' && l2.kind === 'b') consider(l1.value, l2.value);
      else if (l1.kind === 'b' && l2.kind === 'a') consider(l2.value, l1.value);
      else if (l1.kind === 'a' && l2.kind === 'diag') consider(l1.value, l1.value + l2.c);
      else if (l1.kind === 'diag' && l2.kind === 'a') consider(l2.value, l2.value + l1.c);
      else if (l1.kind === 'b' && l2.kind === 'diag') consider(l2.value - l1.c, l2.value);
      else if (l1.kind === 'diag' && l2.kind === 'b') consider(l2.value - l1.c, l2.value);
    }
  }
  if (!points.length) {
    const minN = BigInt(delta - d) * BigInt(left.lo) + BigInt(d) * BigInt(right.lo);
    const maxN = BigInt(delta - d) * BigInt(left.hi) + BigInt(d) * BigInt(right.hi);
    return { loMs: roundRatio(minN, delta), hiMs: roundRatio(maxN, delta) };
  }
  let minNumerator = null;
  let maxNumerator = null;
  for (const { a, b } of points) {
    const numerator = BigInt(delta - d) * BigInt(a) + BigInt(d) * BigInt(b);
    if (minNumerator === null || numerator < minNumerator) minNumerator = numerator;
    if (maxNumerator === null || numerator > maxNumerator) maxNumerator = numerator;
  }
  return {
    loMs: roundRatio(minNumerator, delta),
    hiMs: roundRatio(maxNumerator, delta)
  };
}

function buildRunTiming(run, entries) {
  const issues = [];
  const nodesByCoord = new Map();
  const nodeByClockOffset = new Map();

  const ensureNode = coord => {
    let node = nodesByCoord.get(coord);
    if (!node) {
      node = { coord, lo: null, hi: null, precise: true, witnesses: [], refined: false, evidence: [] };
      nodesByCoord.set(coord, node);
    }
    return node;
  };
  const intersectDomain = (node, lo, hi) => {
    node.lo = node.lo === null ? lo : Math.max(node.lo, lo);
    node.hi = node.hi === null ? hi : Math.min(node.hi, hi);
    node.precise = false;
  };

  // 采集内精确时钟锚点（与 clock.js 同一批行）。
  for (const row of run.rows) {
    if (row.kind !== 'clock') continue;
    const node = ensureNode(row.elapsed);
    if (node.lo === null) {
      node.lo = row.wallMs;
      node.hi = row.wallMs;
    } else {
      intersectDomain(node, row.wallMs, row.wallMs);
    }
    node.witnesses.push({ offset: row.offset, kind: 'clock', seq: row.seq });
    nodeByClockOffset.set(row.offset, node);
  }

  // 终端证据：指向时钟帧时，该锚点按证据区间降级为不确定（终端写入的读数
  // 不是独立精确锚点）；指向其他记录时作为新的区间锚点，同坐标取交。
  for (const entry of entries) {
    const resolvedOffset = entry.resolved.offset;
    const coord = entry.resolved.elapsed;
    const lo = Math.max(0, entry.loMs);
    const hi = entry.hiMs;
    const clockNode = nodeByClockOffset.get(resolvedOffset);
    if (clockNode && clockNode.coord === coord && entry.resolved.kind === 'clock') {
      if (!clockNode.refined) {
        clockNode.lo = lo;
        clockNode.hi = hi;
        clockNode.refined = true;
      } else {
        clockNode.lo = Math.max(clockNode.lo, lo);
        clockNode.hi = Math.min(clockNode.hi, hi);
      }
      clockNode.precise = false;
      clockNode.evidence.push({ anchorId: entry.id, errorMs: entry.errorMs, readMs: entry.readMs });
    } else {
      const node = ensureNode(coord);
      intersectDomain(node, lo, hi);
      node.witnesses.push({ offset: resolvedOffset, kind: entry.resolved.kind, seq: entry.resolved.seq,
        evidence: true, anchorId: entry.id });
      node.evidence.push({ anchorId: entry.id, errorMs: entry.errorMs, readMs: entry.readMs });
    }
  }

  const nodes = [...nodesByCoord.values()].sort((a, b) => a.coord - b.coord);

  // 相邻锚点之间的约束边。精确-精确且速率合格时使用观测增量（等价既有插值）；
  // 含不确定端点的段使用 2% 速率包络；精确锚点间速率失配则断链（沿用既有契约）。
  const edges = [];
  for (let i = 0; i < nodes.length - 1; i++) {
    const left = nodes[i];
    const right = nodes[i + 1];
    const delta = right.coord - left.coord;
    if (delta <= 0) {
      edges.push({ left, right, delta: 0, broken: true });
      continue;
    }
    if (left.precise && right.precise) {
      const observed = right.lo - left.lo;
      if (rateIncrementAccepted(delta, observed)) {
        edges.push({ left, right, delta, lo: observed, hi: observed, kind: 'exact' });
      } else {
        edges.push({ left, right, delta, broken: true, code: 'inconsistent-clock' });
      }
    } else {
      const bounds = rateBounds(delta);
      edges.push({ left, right, delta, lo: bounds.lo, hi: bounds.hi, kind: 'rate' });
    }
  }

  // 按断链切分连通分量，对路径型约束做前后向区间传播，得到每个锚点的全局可行域。
  const tightened = new Map();
  const contradictorySpans = [];
  let cursor = 0;
  while (cursor < nodes.length) {
    let end = cursor;
    while (end + 1 < nodes.length && !edges[end]?.broken) end++;
    const componentNodes = nodes.slice(cursor, end + 1);
    const componentEdges = edges.slice(cursor, end);
    const forward = [{ lo: componentNodes[0].lo, hi: componentNodes[0].hi }];
    let contradiction = componentNodes[0].lo > componentNodes[0].hi;
    for (let i = 1; i < componentNodes.length; i++) {
      const edge = componentEdges[i - 1];
      const previous = forward[i - 1];
      const node = componentNodes[i];
      const lo = Math.max(node.lo, previous.lo + edge.lo);
      const hi = Math.min(node.hi, previous.hi + edge.hi);
      forward.push({ lo, hi });
      if (lo > hi) contradiction = true;
    }
    const backward = new Array(componentNodes.length);
    backward[componentNodes.length - 1] = {
      lo: componentNodes.at(-1).lo, hi: componentNodes.at(-1).hi
    };
    for (let i = componentNodes.length - 2; i >= 0; i--) {
      const edge = componentEdges[i];
      const next = backward[i + 1];
      const node = componentNodes[i];
      const lo = Math.max(node.lo, next.lo - edge.hi);
      const hi = Math.min(node.hi, next.hi - edge.lo);
      backward[i] = { lo, hi };
      if (lo > hi) contradiction = true;
    }
    const domains = [];
    for (let i = 0; i < componentNodes.length; i++) {
      const node = componentNodes[i];
      const domain = {
        lo: Math.max(forward[i].lo, backward[i].lo),
        hi: Math.min(forward[i].hi, backward[i].hi)
      };
      domains.push(domain);
      if (domain.lo > domain.hi) contradiction = true;
      tightened.set(node.coord, domain);
    }
    if (contradiction) {
      contradictorySpans.push([componentNodes[0].coord, componentNodes.at(-1).coord]);
      issues.push({
        code: 'clock-evidence-conflict', device: run.device, runKey: run.key,
        offsets: [...new Set(componentNodes.flatMap(node => node.witnesses.map(w => w.offset)))],
        coords: componentNodes.map(node => node.coord),
        detail: 'terminal clock evidence is incompatible with the captured clock constraints'
      });
    }
    cursor = end + 1;
  }

  const rangeForRow = row => {
    const exact = tightened.get(row.elapsed);
    if (exact) return { loMs: exact.lo, hiMs: exact.hi, status: 'ok', atAnchor: true };
    const index = nodes.findIndex(node => node.coord > row.elapsed);
    if (index === -1) {
      const last = nodes.at(-1);
      const domain = tightened.get(last.coord);
      const delta = row.elapsed - last.coord;
      if (delta > 0 && domain) {
        const bounds = rateBounds(delta);
        return { loMs: domain.lo + bounds.lo, hiMs: domain.hi + bounds.hi, status: 'ok', outward: 'after' };
      }
      return null;
    }
    if (index === 0) {
      const first = nodes[0];
      const domain = tightened.get(first.coord);
      const delta = first.coord - row.elapsed;
      if (delta > 0 && domain) {
        const bounds = rateBounds(delta);
        return { loMs: domain.lo - bounds.hi, hiMs: domain.hi - bounds.lo, status: 'ok', outward: 'before' };
      }
      return null;
    }
    const left = nodes[index - 1];
    const right = nodes[index];
    const edge = edges[index - 1];
    if (!edge || edge.broken) return null;
    const leftDomain = tightened.get(left.coord);
    const rightDomain = tightened.get(right.coord);
    const envelope = interpolatedEnvelope(
      { coord: left.coord, lo: leftDomain.lo, hi: leftDomain.hi },
      { coord: right.coord, lo: rightDomain.lo, hi: rightDomain.hi },
      edge, row.elapsed
    );
    return envelope ? { ...envelope, status: 'ok' } : null;
  };

  const byOffset = new Map();
  for (const row of run.rows) {
    const inContradictionSpan = contradictorySpans.some(([lo, hi]) =>
      row.elapsed >= lo && row.elapsed <= hi);
    if (inContradictionSpan) {
      byOffset.set(row.offset, { status: 'contradictory', loMs: null, hiMs: null });
      continue;
    }
    const range = rangeForRow(row);
    if (range) byOffset.set(row.offset, range);
  }

  return {
    key: run.key, device: run.device, epoch: run.epochId, runIndex: run.runIndex,
    bootOffset: run.bootOffset, status: contradictorySpans.length ? 'contradictory' : 'ok',
    nodes: nodes.map(node => {
      const domain = tightened.get(node.coord);
      return {
        coord: node.coord,
        loMs: domain?.lo ?? node.lo, hiMs: domain?.hi ?? node.hi,
        precise: node.precise, refined: node.refined,
        offsets: node.witnesses.map(w => w.offset),
        evidence: node.evidence
      };
    }),
    anchorOffsets: [...new Set(entries.map(entry => entry.resolved.offset))],
    issues,
    byOffset
  };
}

// 受理一份校时证据并与解码采集对齐，返回可重复计算的约束计划。
export function resolveClockEvidence(decoded, document) {
  const doc = readClockEvidence(document);
  const records = decoded?.records ?? decoded;
  const parts = partitionEpochs(records);
  const recordByOffset = new Map(records.map(record => [record.offset, record]));
  const canonicalBySeq = new Map();
  const tickIndex = new Map();
  const runs = new Map();

  for (const epoch of parts.epochs) {
    epoch.runs.forEach((run, runIndex) => {
      const runInfo = {
        key: runKeyOf(epoch.device, epoch.id, runIndex),
        device: epoch.device, epochId: epoch.id, runIndex, bootOffset: epoch.offset,
        rows: run.rows
      };
      runs.set(runInfo.key, runInfo);
      for (const row of run.rows) {
        canonicalBySeq.set(`${row.device}:${row.seq}`, { row, run: runInfo });
        const tickKey = `${row.device}:${row.tick}`;
        const list = tickIndex.get(tickKey) ?? [];
        list.push({ row, run: runInfo });
        tickIndex.set(tickKey, list);
      }
    });
  }

  const locate = entry => {
    const { location } = entry;
    if (location.type === 'offset') {
      const physical = recordByOffset.get(location.value);
      if (!physical || physical.device !== entry.device) return null;
      const canonical = canonicalBySeq.get(`${entry.device}:${physical.seq}`);
      if (!canonical) return null;
      if (entry.epoch !== null && canonical.run.epochId !== entry.epoch) return null;
      if (entry.run !== null && canonical.run.runIndex !== entry.run) return null;
      return canonical;
    }
    if (location.type === 'seq') {
      const canonical = canonicalBySeq.get(`${entry.device}:${location.value}`);
      if (!canonical) return null;
      if (entry.epoch !== null && canonical.run.epochId !== entry.epoch) return null;
      if (entry.run !== null && canonical.run.runIndex !== entry.run) return null;
      return canonical;
    }
    if (location.type === 'tick') {
      const candidates = (tickIndex.get(`${entry.device}:${location.value}`) ?? [])
        .filter(item => (entry.epoch === null || item.run.epochId === entry.epoch) &&
          (entry.run === null || item.run.runIndex === entry.run));
      return candidates.find(item => item.row.kind === 'clock') ?? candidates[0] ?? null;
    }
    for (const runInfo of runs.values()) {
      if (entry.epoch !== null && runInfo.epochId !== entry.epoch) continue;
      if (entry.run !== null && runInfo.runIndex !== entry.run) continue;
      const row = runInfo.rows.find(candidate => candidate.elapsed === location.value);
      if (row) return { row, run: runInfo };
    }
    return null;
  };

  const issues = [];
  const entries = [];
  const entriesByRun = new Map();
  doc.anchors.forEach((entry, index) => {
    const located = locate(entry);
    if (!located) {
      issues.push({
        code: 'clock-evidence-unresolved', device: entry.device,
        anchorId: entry.id ?? `#${index}`, locator: entry.location
      });
      entries.push({ ...entry, resolved: null });
      return;
    }
    const { row, run: runInfo } = located;
    const readMs = entry.readMs ?? (row.kind === 'clock' ? row.wallMs : null);
    if (readMs === null) {
      throw new TypeError(`clock evidence anchor ${entry.id ?? index} must provide readMs when it does not target a clock frame`);
    }
    const resolved = {
      offset: row.offset, seq: row.seq, kind: row.kind,
      epoch: runInfo.epochId, run: runInfo.runIndex, bootOffset: runInfo.bootOffset,
      elapsed: row.elapsed, wallMs: row.wallMs ?? null
    };
    const full = {
      ...entry, readMs,
      loMs: Math.max(0, readMs - entry.errorMs), hiMs: readMs + entry.errorMs,
      resolved
    };
    entries.push(full);
    if (!entriesByRun.has(runInfo.key)) entriesByRun.set(runInfo.key, []);
    entriesByRun.get(runInfo.key).push(full);
  });

  const runTimings = new Map();
  const byOffset = new Map();
  for (const [key, runEntries] of entriesByRun) {
    const run = runs.get(key);
    if (!run) continue;
    const timing = buildRunTiming(run, runEntries);
    runTimings.set(key, timing);
    for (const [offset, info] of timing.byOffset) {
      byOffset.set(offset, { ...info, runKey: key });
    }
    issues.push(...timing.issues);
  }

  const contradictoryRuns = [...runTimings.values()].filter(run => run.status === 'contradictory').length;
  return {
    version: CLOCK_EVIDENCE_VERSION,
    document: doc,
    entries,
    runs: runTimings,
    byOffset,
    issues,
    summary: {
      anchors: doc.anchors.length,
      resolved: entries.filter(entry => entry.resolved).length,
      unresolved: entries.filter(entry => !entry.resolved).length,
      runsWithEvidence: runTimings.size,
      contradictoryRuns
    }
  };
}

// 语义化别名：对解码采集受理并求解校时证据计划。
export const analyzeClockEvidence = resolveClockEvidence;
export const calibrateWithClockEvidence = resolveClockEvidence;
export const readClockEvidenceDocument = readClockEvidence;

// 供报告与档案使用的可序列化摘要（不含函数与内部 Map）。
export function summarizeClockEvidence(plan, digest = null) {
  if (!plan) return null;
  return {
    version: CLOCK_EVIDENCE_VERSION,
    digest,
    summary: { ...plan.summary },
    anchors: plan.entries.map(entry => ({
      id: entry.id,
      device: entry.device,
      readMs: entry.readMs,
      errorMs: entry.errorMs,
      loMs: entry.loMs,
      hiMs: entry.hiMs,
      locator: entry.location,
      resolved: entry.resolved ? { ...entry.resolved } : null
    })),
    runs: [...plan.runs.values()].map(run => ({
      key: run.key, device: run.device, epoch: run.epoch, run: run.runIndex,
      bootOffset: run.bootOffset, status: run.status,
      anchorOffsets: run.anchorOffsets,
      nodes: run.nodes.map(node => ({
        coord: node.coord, loMs: node.loMs, hiMs: node.hiMs,
        precise: node.precise, refined: node.refined, offsets: node.offsets
      }))
    })),
    issues: plan.issues
  };
}
