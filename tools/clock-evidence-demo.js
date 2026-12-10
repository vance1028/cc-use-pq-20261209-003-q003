// 生成校时证据专项可重放样例：同一设备相邻两场、边界附近的辅助声道，
// 以及粗误差 / 精确 / 矛盾三份证据文档。默认写入 work/clock-evidence-demo，
// 随后可按打印的命令运行 analyze / ingest / compare / investigate。
//
// 用法：node tools/clock-evidence-demo.js [输出目录]
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  buildClockScenarioCapture, clockScenarioSymbols, clockScenarioSchedule,
  clockScenarioCoarseEvidence, clockScenarioPreciseEvidence,
  clockScenarioConflictEvidence
} from '../capture/clock-scenario.js';

const directory = resolve(process.argv[2] ?? 'work/clock-evidence-demo');
await mkdir(directory, { recursive: true });
const scenario = buildClockScenarioCapture();
const files = {
  'boundary.lux': Buffer.concat(scenario.frames),
  'symbols.json': JSON.stringify(clockScenarioSymbols(), null, 2) + '\n',
  'schedule.json': JSON.stringify(clockScenarioSchedule(), null, 2) + '\n',
  'evidence-coarse.json': JSON.stringify(clockScenarioCoarseEvidence(scenario.offsets), null, 2) + '\n',
  'evidence-precise.json': JSON.stringify(clockScenarioPreciseEvidence(scenario.offsets), null, 2) + '\n',
  'evidence-conflict.json': JSON.stringify(clockScenarioConflictEvidence(scenario.offsets), null, 2) + '\n'
};
for (const [name, content] of Object.entries(files)) {
  await writeFile(resolve(directory, name), content);
}
console.log(JSON.stringify({
  directory,
  captureBytes: files['boundary.lux'].length,
  terminalClockOffset: scenario.offsets.terminalClock,
  files: Object.keys(files),
  next: [
    `node bin/projection.js analyze --capture ${directory}/boundary.lux --symbols ${directory}/symbols.json --schedule ${directory}/schedule.json --clock-evidence ${directory}/evidence-coarse.json`,
    `node bin/projection.js analyze --capture ${directory}/boundary.lux --symbols ${directory}/symbols.json --schedule ${directory}/schedule.json --clock-evidence ${directory}/evidence-precise.json`
  ]
}, null, 2));
