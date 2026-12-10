import { Buffer } from 'node:buffer';
import { createReadStream } from 'node:fs';
import { ObjectStore, CAPTURE_LIMIT, REPORT_LIMIT, requireDigest } from './objects.js';
import { analyzeCapture, JSON_LIMIT, parseDocument } from '../screening/analyze.js';

const RECEIPT_LIMIT = 16 * 1024;
const BASE_ROLES = ['capture', 'symbols', 'schedule', 'report'];
const EVIDENCE_ROLE = 'clockEvidence';
const OPTIONAL_ROLES = [EVIDENCE_ROLE];
const LIMITS = {
  capture: CAPTURE_LIMIT, symbols: JSON_LIMIT, schedule: JSON_LIMIT,
  report: REPORT_LIMIT, clockEvidence: JSON_LIMIT
};

function bytes(value) {
  return Buffer.from(JSON.stringify(value) + '\n', 'utf8');
}

function readReceipt(buffer) {
  const receipt = parseDocument(buffer, 'receipt');
  if (!receipt || receipt.version !== 1 || receipt.analysis !== 'projection-evidence/v1' ||
      !receipt.objects || typeof receipt.objects !== 'object') {
    throw new TypeError('invalid archive receipt');
  }
  const roles = Object.keys(receipt.objects);
  for (const role of BASE_ROLES) {
    const item = receipt.objects[role];
    if (!item || Object.keys(item).length !== 2 ||
        !Number.isSafeInteger(item.bytes) || item.bytes < 0 || item.bytes > LIMITS[role]) {
      throw new TypeError(`invalid receipt object for ${role}`);
    }
    requireDigest(item.sha256);
  }
  for (const role of OPTIONAL_ROLES) {
    const item = receipt.objects[role];
    if (item === undefined) continue;
    if (!item || Object.keys(item).length !== 2 ||
        !Number.isSafeInteger(item.bytes) || item.bytes < 0 || item.bytes > LIMITS[role]) {
      throw new TypeError(`invalid receipt object for ${role}`);
    }
    requireDigest(item.sha256);
  }
  for (const role of roles) {
    if (!BASE_ROLES.includes(role) && !OPTIONAL_ROLES.includes(role)) {
      throw new TypeError(`unknown receipt object role: ${role}`);
    }
  }
  return receipt;
}

function evidencePathOf(paths) {
  return paths['clock-evidence'] ?? paths.clockEvidence ??
    paths['time-evidence'] ?? paths.evidence ?? null;
}

async function analyzeStored(store, objects) {
  const [symbols, schedule] = await Promise.all(['symbols', 'schedule'].map(role =>
    store.read('objects', objects[role].sha256, LIMITS[role], objects[role])));
  const capture = store.streamObject(objects.capture, CAPTURE_LIMIT);
  let evidence = null;
  if (objects[EVIDENCE_ROLE]) {
    evidence = await store.read('objects', objects[EVIDENCE_ROLE].sha256,
      LIMITS[EVIDENCE_ROLE], objects[EVIDENCE_ROLE]);
  }
  return analyzeCapture(capture, symbols, schedule, evidence);
}

export async function ingestCase(root, paths) {
  const store = new ObjectStore(root);
  const objects = {};
  for (const role of ['capture', 'symbols', 'schedule']) {
    objects[role] = await store.put('objects', createReadStream(paths[role]), LIMITS[role]);
  }
  const evidencePath = evidencePathOf(paths);
  if (evidencePath) {
    objects[EVIDENCE_ROLE] = await store.put('objects',
      createReadStream(evidencePath), LIMITS[EVIDENCE_ROLE]);
  }
  const report = await analyzeStored(store, objects);
  objects.report = await store.put('objects', [bytes(report)], REPORT_LIMIT);
  const receipt = { version: 1, analysis: 'projection-evidence/v1', objects };
  const saved = await store.put('receipts', [bytes(receipt)], RECEIPT_LIMIT);
  return { id: saved.sha256, receipt, totals: report.totals };
}

export async function inspectCase(root, id) {
  const store = new ObjectStore(root);
  const receipt = readReceipt(await store.read('receipts', id, RECEIPT_LIMIT));
  const stored = receipt.objects.report;
  const report = await store.read('objects', stored.sha256, REPORT_LIMIT, stored);
  return { id, receipt, report: JSON.parse(report.toString('utf8')) };
}

export async function replayCase(root, id) {
  const store = new ObjectStore(root);
  const receipt = readReceipt(await store.read('receipts', id, RECEIPT_LIMIT));
  const stored = receipt.objects.report;
  const [saved, report] = await Promise.all([
    store.read('objects', stored.sha256, REPORT_LIMIT, stored),
    analyzeStored(store, receipt.objects)
  ]);
  if (!bytes(report).equals(saved)) throw new Error(`archived report differs from replay: ${id}`);
  return { id, receipt, report };
}
