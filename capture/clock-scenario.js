// 校时证据专项训练场景：同一台设备的一次连续采集中，午场紧接晚场，
// 辅助声道样本与午场截止点、两场分界点靠得很近。场景字节固定，证据文档
// 可分别给出“粗误差锚点 / 精确锚点 / 矛盾锚点”，用于重放与重复受理。
//
// 时间坐标约定：设备计数器从 0 起按毫秒 1:1 前进（无回绕、无缺口），
// 相对原点 O 的墙钟为 O + coord。两场窗口在 O+2000 处首尾相接。

import { encodeFrame } from './frame.js';

export const CLOCK_SCENARIO_ORIGIN = 1_800_000_000_000;
export const CLOCK_SCENARIO_DEVICE = 9;
export const CLOCK_SCENARIO_IMAGE = 9;
export const CLOCK_SCENARIO_BASE = 0x101000;

const O = CLOCK_SCENARIO_ORIGIN;
const DEVICE = CLOCK_SCENARIO_DEVICE;

// 符号映射：基址 + 位移 0/4/8/12 分别对应 request/picture/assist/stop。
export function clockScenarioSymbols() {
  return {
    version: 1,
    images: [{
      id: CLOCK_SCENARIO_IMAGE,
      name: 'boundary-training-controller',
      ranges: [
        { start: 0, span: 4, cue: 'request' },
        { start: 4, span: 4, cue: 'picture' },
        { start: 8, span: 4, cue: 'assist' },
        { start: 12, span: 4, cue: 'stop' }
      ]
    }]
  };
}

export function clockScenarioSchedule() {
  return {
    version: 1,
    screenings: [
      {
        id: 'boundary-matinee', venue: 'Boundary Training Hall', device: DEVICE,
        opensMs: O + 1000, closesMs: O + 2000,
        pictureDueMs: O + 1150, assistDueMs: O + 1990, assistRequired: true
      },
      {
        id: 'boundary-evening', venue: 'Boundary Training Hall', device: DEVICE,
        opensMs: O + 2000, closesMs: O + 3000,
        pictureDueMs: O + 2150, assistDueMs: O + 2990, assistRequired: true
      }
    ]
  };
}

class FrameBuilder {
  #seq = 0;
  frames = [];

  emit(kind, tick, payload = {}) {
    const frame = encodeFrame({
      kind, device: DEVICE, seq: this.#seq++, tick: tick >>> 0, ...payload
    });
    this.frames.push(frame);
    return this.frames.length - 1; // 单设备顺序拼接时的帧下标
  }

  signal(cue, coord, value = 0) {
    const displacement = { request: 0, picture: 4, assist: 8, stop: 12 }[cue];
    if (displacement === undefined) throw new Error(`unknown cue ${cue}`);
    return this.emit('sample', coord, { pc: CLOCK_SCENARIO_BASE + displacement, value });
  }
}

// 返回 { frames, offsets }；offsets 是关键帧的物理字节偏移（40 * 帧下标）。
export function buildClockScenarioCapture() {
  const builder = new FrameBuilder();
  const index = {};
  index.boot = builder.emit('boot', 0, { epoch: 1 });
  index.clockStart = builder.emit('clock', 0, { wallMs: O + 1000 });
  index.load = builder.emit('load', 0, {
    image: CLOCK_SCENARIO_IMAGE, base: CLOCK_SCENARIO_BASE, span: 0x100, generation: 1
  });
  index.matineeRequest = builder.signal('request', 20);
  index.matineePicture = builder.signal('picture', 60);
  // 歧义辅助声道：名义 O+1995，距午场 assist 截止 O+1990 仅 5ms，
  // 距两场分界 O+2000 仅 5ms；粗误差下可落在任一场、可准时可晚到。
  index.matineeAssist = builder.signal('assist', 995);
  // 午场结束信号紧贴分界之前（名义 O+1998）。
  index.matineeStop = builder.signal('stop', 998);
  // 值守终端补写的校时钟帧：读数 O+2000（恰在分界点）。
  index.terminalClock = builder.emit('clock', 1000, { wallMs: O + 2000 });
  index.eveningRequest = builder.signal('request', 1050);
  index.eveningPicture = builder.signal('picture', 1100);
  index.eveningAssist = builder.signal('assist', 1980);
  index.eveningStop = builder.signal('stop', 1995);
  index.clockEnd = builder.emit('clock', 2000, { wallMs: O + 3000 });
  index.unload = builder.emit('unload', 2000, { generation: 1 });

  const offsets = Object.fromEntries(
    Object.entries(index).map(([name, frameIndex]) => [name, frameIndex * 40])
  );
  return { frames: builder.frames, offsets, origin: O, device: DEVICE };
}

function evidenceDoc(anchors) {
  return { version: 1, anchors };
}

// 粗误差锚点：终端只能保证 ±15ms，边界信号存在两种合法解释。
export function clockScenarioCoarseEvidence(offsets) {
  return evidenceDoc([{
    id: 'terminal-coarse-001',
    device: DEVICE,
    offset: offsets.terminalClock,
    readMs: O + 2000,
    errorMs: 15
  }]);
}

// 新送来的更精确锚点：同一校时位置误差收敛到 0，歧义被消除。
export function clockScenarioPreciseEvidence(offsets) {
  return evidenceDoc([{
    id: 'terminal-precise-002',
    device: DEVICE,
    offset: offsets.terminalClock,
    readMs: O + 2000,
    errorMs: 0
  }]);
}

// 矛盾锚点：终端读数与采集内精确时钟链（起点 O+1000 / 终点 O+3000）
// 在 2% 速率契约下无法相容。
export function clockScenarioConflictEvidence(offsets) {
  return evidenceDoc([{
    id: 'terminal-conflict-003',
    device: DEVICE,
    offset: offsets.terminalClock,
    readMs: O + 2050,
    errorMs: 2
  }]);
}

// 联合消歧场景：在边界锚点之后另有一份原有的精确时钟证词
// （coord 1005 → O+2005），以 5ms 间隔与 2% 契约把终端误差压回中心，
// 使边界辅助信号只剩一种合法解释（归属午场且必然晚到 5ms）。
export function buildJointResolutionCapture() {
  const builder = new FrameBuilder();
  const index = {};
  const emit = (name, kind, tick, payload = {}) => {
    index[name] = builder.emit(kind, tick, payload);
  };
  const signal = (name, cue, coord, value = 0) => {
    const displacement = { request: 0, picture: 4, assist: 8, stop: 12 }[cue];
    index[name] = builder.emit('sample', coord, {
      pc: CLOCK_SCENARIO_BASE + displacement, value
    });
  };
  emit('boot', 'boot', 0, { epoch: 1 });
  emit('clockStart', 'clock', 0, { wallMs: O + 1000 });
  emit('load', 'load', 0, { image: CLOCK_SCENARIO_IMAGE, base: CLOCK_SCENARIO_BASE, span: 0x100, generation: 1 });
  signal('matineeRequest', 'request', 20);
  signal('matineePicture', 'picture', 60);
  signal('matineeAssist', 'assist', 995);
  signal('matineeStop', 'stop', 998);
  emit('terminalClock', 'clock', 1000, { wallMs: O + 2000 });
  emit('companionClock', 'clock', 1005, { wallMs: O + 2005 });
  signal('eveningRequest', 'request', 1050);
  signal('eveningPicture', 'picture', 1100);
  signal('eveningAssist', 'assist', 1980);
  signal('eveningStop', 'stop', 1995);
  emit('clockEnd', 'clock', 2000, { wallMs: O + 3000 });
  emit('unload', 'unload', 2000, { generation: 1 });
  const offsets = Object.fromEntries(
    Object.entries(index).map(([name, frameIndex]) => [name, frameIndex * 40])
  );
  return { frames: builder.frames, offsets, origin: O, device: DEVICE };
}
