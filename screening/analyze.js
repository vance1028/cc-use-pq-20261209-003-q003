import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { decodeCapture } from '../capture/decoder.js';
import { readSymbols } from '../reconstruct/symbols.js';
import { readSchedule } from './schedule.js';
import { reconstruct } from '../reconstruct/timeline.js';
import { assessScreenings } from './assessment.js';
import { readClockEvidence, resolveClockEvidence, summarizeClockEvidence } from '../reconstruct/evidence.js';

export const JSON_LIMIT = 2 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function parseDocument(bytes, name) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    throw new RangeError(`${name} must be bytes`);
  }
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buffer.length > JSON_LIMIT) {
    throw new RangeError(`${name} exceeds document limit`);
  }
  try {
    return JSON.parse(utf8.decode(buffer));
  } catch (error) {
    throw new Error(`invalid ${name} JSON: ${error.message}`, { cause: error });
  }
}

export async function readDocument(path, name) {
  const pieces = [];
  let length = 0;
  for await (const chunk of createReadStream(path)) {
    length += chunk.length;
    if (length > JSON_LIMIT) throw new RangeError(`${name} exceeds document limit`);
    pieces.push(chunk);
  }
  return Buffer.concat(pieces, length);
}

// 校时证据入参可以是：证据文件字节、已解析文档对象、JSON 文本、文件路径，
// 或 { clockEvidence | evidence | clock-evidence: <上述任一形式> } 包装。
async function normalizeEvidenceInput(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'object' && !Buffer.isBuffer(input) && !(input instanceof Uint8Array) &&
      !Array.isArray(input) && !input.anchors && !input.evidence && !input.readings) {
    const wrapped = input['clockEvidence'] ?? input['clock-evidence'] ?? input.evidence ?? null;
    if (wrapped !== null && wrapped !== undefined) return normalizeEvidenceInput(wrapped);
  }
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    return { bytes: Buffer.isBuffer(input) ? input : Buffer.from(input), document: readClockEvidence(input) };
  }
  if (typeof input === 'object') {
    const document = readClockEvidence(input);
    return { bytes: Buffer.from(JSON.stringify(document) + '\n', 'utf8'), document };
  }
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const bytes = Buffer.from(input, 'utf8');
      return { bytes, document: readClockEvidence(bytes) };
    }
    const bytes = await readDocument(input, 'clock evidence');
    return { bytes, document: readClockEvidence(bytes) };
  }
  throw new TypeError('clock evidence must be a JSON document, bytes or a file path');
}

export async function analyzeCapture(capture, symbolsBytes, scheduleBytes, clockEvidenceInput = null) {
  const images = readSymbols(parseDocument(symbolsBytes, 'symbols'));
  const schedule = readSchedule(parseDocument(scheduleBytes, 'schedule'));
  const decoded = await decodeCapture(capture);

  let evidencePlan = null;
  let clockEvidence = null;
  const evidence = await normalizeEvidenceInput(clockEvidenceInput);
  if (evidence) {
    evidencePlan = resolveClockEvidence(decoded, evidence.document);
    const digest = createHash('sha256').update(evidence.bytes).digest('hex');
    clockEvidence = summarizeClockEvidence(evidencePlan, digest);
    clockEvidence.status = 'accepted';
  }

  const timeline = reconstruct(decoded, images, evidencePlan);
  const assessment = assessScreenings(schedule, timeline, evidencePlan);
  const { boundaries, ...assessmentRest } = assessment;
  if (clockEvidence) {
    const seen = new Set();
    clockEvidence.boundaries = boundaries.filter(boundary => {
      const key = `${boundary.device}:${boundary.boundaryMs}:${boundary.previousScreening}:${boundary.nextScreening}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  const timing = {
    mode: clockEvidence ? 'uncertain-evidence' : 'exact-anchors',
    boundaries: clockEvidence?.boundaries ?? [],
    screenings: assessmentRest.screenings.map(screening => ({
      id: screening.id,
      device: screening.device,
      resolution: screening.timing?.resolution ?? 'exact',
      state: screening.timing?.state ?? screening.timing?.resolution ?? 'exact'
    }))
  };
  return {
    version: 1,
    capture: {
      bytes: decoded.byteLength, frames: decoded.records.length,
      issueCount: decoded.issueCount, issues: decoded.issues
    },
    reconstruction: { ...timeline.stats, issues: timeline.issues, coverage: timeline.coverage },
    clockEvidence,
    timing,
    ...assessmentRest
  };
}

// 语义化别名：受理带校时证据的采集分析（证据作为第四入参）。
export const analyzeWithClockEvidence = analyzeCapture;

export async function analyzeFiles(paths) {
  const [symbols, schedule] = await Promise.all([
    readDocument(paths.symbols, 'symbols'),
    readDocument(paths.schedule, 'schedule')
  ]);
  const evidencePath = paths['clock-evidence'] ?? paths.clockEvidence ??
    paths['time-evidence'] ?? paths.evidence ?? null;
  const clockEvidence = evidencePath ? await readDocument(evidencePath, 'clock evidence') : null;
  return analyzeCapture(createReadStream(paths.capture), symbols, schedule, clockEvidence);
}
