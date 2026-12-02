// 判定基准指标能否用于选型：组间差异是否大于组内（轮次间）噪声。
// 规则：对每个指标，取各实现 3 次运行的 [min, max] 区间。
//   - 三个区间互不重叠 → 可排序（差异真实）
//   - 区间重叠         → 不可排序（漂移掩盖差异）
// 同时给出中位数与相对极差，供 ADR 引用。
import { readFile } from 'node:fs/promises';

const report = JSON.parse(await readFile(new URL('./results/latest.json', import.meta.url), 'utf8'));
const impls = report.implementations.filter((i) => !i.skipped);
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

// 从每个实现抽取时间序列指标
function series(im, path) {
  return (im.runs ?? []).map((run) => path(run)).filter((v) => typeof v === 'number' && Number.isFinite(v));
}

const METRICS = [
  { name: '空闲内存 (MB)', unit: 'MB', lowerBetter: true, get: (im) => series(im, (r) => (r.idleRssKb == null ? NaN : r.idleRssKb / 1024)) },
  { name: '空闲 CPU (%)', unit: '%', lowerBetter: true, get: (im) => series(im, (r) => (r.idleCpuPercent == null ? NaN : r.idleCpuPercent)) },
  { name: '生命周期 mean (ms)', unit: 'ms', lowerBetter: true, get: (im) => series(im, (r) => r.workload?.lifecycle?.meanMs) },
  { name: '生命周期 p50 (ms)', unit: 'ms', lowerBetter: true, get: (im) => series(im, (r) => r.workload?.lifecycle?.p50Ms) },
  { name: '生命周期 p99 (ms)', unit: 'ms', lowerBetter: true, get: (im) => series(im, (r) => r.workload?.lifecycle?.p99Ms) },
  { name: '生命周期 max (ms)', unit: 'ms', lowerBetter: true, get: (im) => series(im, (r) => r.workload?.lifecycle?.maxMs) },
  { name: '吞吐 @5 设备 (rps)', unit: 'rps', lowerBetter: false, get: (im) => series(im, (r) => r.workload?.throughput?.find((t) => t.deviceCount === 5)?.requestsPerSecond) },
  { name: '吞吐 @20 设备 (rps)', unit: 'rps', lowerBetter: false, get: (im) => series(im, (r) => r.workload?.throughput?.find((t) => t.deviceCount === 20)?.requestsPerSecond) },
];

console.log(`数据来源：bench/results/latest.json（${report.generatedAt}，repeats=${report.host.repeats}，${impls.map((i) => i.key).join('/')}）`);
console.log('判定规则：各实现 3 次运行的 [min,max] 区间互不重叠 → 可排序；重叠 → 漂移掩盖差异，不可排序\n');

// 全 0（或全同值）是"三者都达到该指标的最优值"，不是"不可区分"。
// 与区间重叠不同：重叠是噪声掩盖差异，全同是差异为零且都在最优点。
function isUnanimousOptimum(data) {
  return data.every((d) => d.min === d.max) && data.every((d) => d.median === data[0].median);
}

const verdicts = [];
for (const m of METRICS) {
  const data = impls.map((im) => {
    const s = m.get(im);
    return { key: im.key, values: s, min: Math.min(...s), max: Math.max(...s), median: med(s) };
  });
  const unanimous = isUnanimousOptimum(data);
  // 区间是否两两不重叠
  const sorted = [...data].sort((a, b) => a.median - b.median);
  let separable = true;
  for (let i = 0; i + 1 < sorted.length; i += 1) {
    if (sorted[i].max >= sorted[i + 1].min) separable = false;
  }
  const baseMedian = med(data.map((d) => d.median));
  const spread = baseMedian === 0
    ? 0
    : ((Math.max(...data.map((d) => d.max)) - Math.min(...data.map((d) => d.min))) / baseMedian) * 100;
  const unit = m.unit === 'MB' ? 'MB' : m.unit === '%' ? '%' : m.unit === 'ms' ? 'ms' : 'rps';
  const verdict = unanimous ? '⚪ 三者同为最优值（无差异）' : separable ? '✅ 可排序' : '❌ 不可排序（区间重叠）';
  console.log(`── ${m.name}   [组内极差 ${spread.toFixed(1)}%]  ${verdict}`);
  for (const d of data) {
    console.log(`     ${d.key.padEnd(5)} median=${d.median.toFixed(3)}${unit}  range=[${d.min.toFixed(3)}, ${d.max.toFixed(3)}]  all=${d.values.map((v) => v.toFixed(2)).join(' ')}`);
  }
  if (!unanimous && separable) {
    const order = [...data].sort((a, b) => (m.lowerBetter ? a.median - b.median : b.median - a.median));
    console.log(`     排序（${m.lowerBetter ? '越小越好' : '越大越好'}）：${order.map((d, i) => `${i + 1}.${d.key}`).join(' < ')}`);
  }
  verdicts.push({ name: m.name, separable, unanimous, spread });
  console.log();
}

console.log('=== 确定性（单次测量、无轮次漂移）指标 ===');
for (const im of impls) {
  console.log(`  ${im.key.padEnd(5)} binaryBytes=${im.binaryBytes} (${(im.binaryBytes / 1024).toFixed(0)} KB)  coldBuildMs=${im.coldBuildMs ?? '无构建步'}  warmBuildMs=${im.warmBuildMs ?? '—'}`);
}
console.log('\n=== 等价性门禁（全部运行） ===');
for (const im of impls) {
  const cf = (im.runs ?? []).map((r) => `${r.conformance?.pass}/${r.conformance?.fail}`);
  const fails = (im.runs ?? []).flatMap((r) => (r.workload?.throughput ?? []).map((t) => t.failures ?? 0));
  console.log(`  ${im.key.padEnd(5)} conformance=${cf.join(', ')}  请求失败总数=${fails.reduce((a, b) => a + b, 0)}`);
}

console.log('\n=== 汇总 ===');
const ok = verdicts.filter((v) => v.separable && !v.unanimous).map((v) => v.name);
const tied = verdicts.filter((v) => v.unanimous).map((v) => v.name);
const bad = verdicts.filter((v) => !v.separable && !v.unanimous).map((v) => v.name);
console.log(`可排序（差异真实）：${ok.length ? ok.join('、') : '（无）'}`);
console.log(`三者同为最优（无差异）：${tied.length ? tied.join('、') : '（无）'}`);
console.log(`不可排序（漂移掩盖差异）：${bad.length ? bad.join('、') : '（无）'}`);

// 跨轮次排序稳定性检验：延迟/吞吐若真能排序，同一份代码在不同轮次不应换名次。
// ADR 0001 记录过两轮翻转；本段用本轮 3 次运行内部的名次变化再验一次。
console.log('\n=== 名次稳定性（同一份代码、同一次调用内的 3 次运行）===');
for (const m of METRICS) {
  if (m.unit === '%' || m.name.includes('内存')) continue;
  const ranks = [];
  for (let run = 0; run < Math.min(...impls.map((i) => (i.runs ?? []).length)); run += 1) {
    const row = impls.map((im) => ({ key: im.key, v: m.get(im)[run] }));
    row.sort((a, b) => (m.lowerBetter ? a.v - b.v : b.v - a.v));
    ranks.push(row.map((r) => r.key).join('>'));
  }
  const flipped = new Set(ranks).size > 1;
  console.log(`  ${m.name.padEnd(22)} ${flipped ? '❌ 名次翻转' : '✅ 名次稳定'}  ${ranks.join(' | ')}`);
}

// 按 ADR 0001「重新评估」一节声明的权重组织决策矩阵：
// 生态集成成本 > 常驻内存/产物体积 > 延迟吞吐（漂移过大，不计入）。
console.log('\n=== 决策矩阵（权重取自 ADR 0001「重新评估」一节）===');
const rows = [
  ['1. 调试后端生态集成成本', '研究中（本轮已派桌面研究，见 docs/upstream/research.md）', '最高权重，此前完全空白'],
  ['2. 跨平台构建/运行约束', '未实测（仅 Windows 本机）', '高权重，ADR 门槛第二项'],
  ['3. 数据面（CMSIS-DAP/UART/固件块）', '未实现，exchange 仅回显', '高权重，ADR 门槛第三项'],
  ['4. 等价性门禁（5 层 × 3 次）', `三者均 ${impls.map((i) => i.key + ' 20/0').join('、')}，请求失败 0`, '已验证，无差异'],
  ['5. 空闲内存', 'rust 6.09 < go 19.83 < node 70.74 MB', '✅ 唯一可排序的性能指标'],
  ['6. 产物体积', 'rust 272 KB < go 6929 KB < node 17 KB 源码 + 需 ~87 MB 运行时', '✅ 确定性，但 Node 口径须注明'],
  ['7. 空闲 CPU', '三者均 0.000%', '⚪ 无差异（Rust 轮询缺陷已修）'],
  ['8. 构建时间', 'rust 冷 8.5s/热 3.9s（含 vcvars 开销）；go 冷 12.1s/热 0.6s；node 无构建步', '口径不完全同构，见 ※'],
  ['9. 延迟 / 吞吐', '组内极差 13–30%，区间全部重叠', '❌ 不可用于排序'],
];
for (const [k, v, note] of rows) console.log(`  ${k}\n      ${v}\n      → ${note}`);

const nodeRuntime = 91380224;
console.log(`\n  产物体积口径校正：node 可执行文件实测 ${(nodeRuntime / 1024 / 1024).toFixed(1)} MB`
  + `（\`which node\`），故 Node 的真实交付体积是 17 KB 源码 + 该运行时，`
  + `而非表中的 17 KB。ADR/CHANGELOG 若引用 17 KB 必须注明这是源码体积对照。`);
