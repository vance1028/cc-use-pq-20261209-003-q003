function lowerBound(spans, closesMs) {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (spans[middle].startMs < closesMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function lane(row) {
  return `${row.bootOffset}/${row.run}`;
}

export class CoverageIndex {
  #devices = new Map();

  constructor(spans) {
    for (const span of spans) {
      let records = this.#devices.get(span.device);
      if (!records) {
        records = { spans: [], maxEnd: [] };
        this.#devices.set(span.device, records);
      }
      records.spans.push(span);
    }
    for (const { spans, maxEnd } of this.#devices.values()) {
      spans.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
      let ceiling = 0;
      for (const span of spans) {
        ceiling = Math.max(ceiling, span.endMs);
        maxEnd.push(ceiling);
      }
    }
  }

  inspect(slot, plan = null) {
    const records = this.#devices.get(slot.device);
    if (!records) return { distinctRuns: 0, spans: [], complete: false, certainComplete: false };
    const { spans, maxEnd } = records;
    const intersecting = [];
    for (let i = lowerBound(spans, slot.closesMs) - 1; i >= 0 && maxEnd[i] > slot.opensMs; i--) {
      if (spans[i].endMs > slot.opensMs) intersecting.push(spans[i]);
    }
    intersecting.reverse();
    const distinctRuns = new Set(intersecting.map(lane)).size;
    const complete = distinctRuns === 1 && intersecting.some(span =>
      span.startMs <= slot.opensMs && span.endMs >= slot.closesMs);
    // 校时证据下，覆盖必须在所有相容解释中成立：起点的最晚可能时间仍不晚于
    // 开场，终点的最早可能时间仍不早于闭场。无不确定性端点按精确锚点处理。
    let certainComplete = complete;
    if (complete && plan) {
      certainComplete = intersecting.every(span => {
        const startRange = plan.byOffset?.get(span.startOffset);
        const endRange = plan.byOffset?.get(span.endOffset);
        const startHi = startRange?.status === 'ok' && startRange.hiMs != null
          ? startRange.hiMs : span.startMs;
        const endLo = endRange?.status === 'ok' && endRange.loMs != null
          ? endRange.loMs : span.endMs;
        if (startRange?.status === 'contradictory' || endRange?.status === 'contradictory') return false;
        return startHi <= slot.opensMs && endLo >= slot.closesMs;
      });
    }
    return { distinctRuns, spans: intersecting, complete, certainComplete };
  }
}
