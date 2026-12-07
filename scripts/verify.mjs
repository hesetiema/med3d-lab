/**
 * 本地验收脚本（开发期使用，不进入生产构建）。
 *
 * 用系统已安装的 Edge 以无头模式打开开发服务器，按 PRD 第 15 章的
 * 演示脚本走一遍核心流程，断言关键数值并输出截图。
 *
 * 用法：先 `npm run dev`，再执行 `node scripts/verify.mjs`
 */
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';

const URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/';
const OUT = '.shots';
mkdirSync(OUT, { recursive: true });

const failures = [];
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(`${label} ${detail}`);
    console.log(`  ✗ ${label} ${detail}`);
  }
}

/* ---------- 构造最小 DICOM 序列（Explicit VR LE），用于验证真实导入路径 ---------- */

function ascii(text, pad = 0x20) {
  const length = text.length + (text.length % 2);
  const buf = Buffer.alloc(length, pad);
  buf.write(text, 0, 'latin1');
  return buf;
}

function u16(value) {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(value, 0);
  return buf;
}

function u32(value) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value, 0);
  return buf;
}

function element(group, elem, vr, value) {
  const tag = Buffer.alloc(4);
  tag.writeUInt16LE(group, 0);
  tag.writeUInt16LE(elem, 2);
  const padded = value.length % 2 === 0 ? value : Buffer.concat([value, Buffer.alloc(1)]);
  const longVr = ['OB', 'OW', 'OF', 'SQ', 'UT', 'UN'].includes(vr);
  return longVr
    ? Buffer.concat([tag, ascii(vr), u16(0), u32(padded.length), padded])
    : Buffer.concat([tag, ascii(vr), u16(padded.length), padded]);
}

function buildDicomSlice({ instance, ipp, rows, cols, pixels }) {
  const metaBody = element(0x0002, 0x0010, 'UI', ascii('1.2.840.10008.1.2.1', 0));
  const meta = Buffer.concat([element(0x0002, 0x0000, 'UL', u32(metaBody.length)), metaBody]);

  const pixelBytes = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const dataset = Buffer.concat([
    element(0x0008, 0x0060, 'CS', ascii('CT')),
    element(0x0008, 0x103e, 'LO', ascii('Verify Series')),
    element(0x0018, 0x0050, 'DS', ascii('2.5')),
    element(0x0020, 0x0013, 'IS', ascii(String(instance))),
    element(0x0020, 0x0032, 'DS', ascii(ipp.join('\\'))),
    element(0x0020, 0x0037, 'DS', ascii('1\\0\\0\\0\\1\\0')),
    element(0x0028, 0x0008, 'IS', ascii('1')),
    element(0x0028, 0x0010, 'US', u16(rows)),
    element(0x0028, 0x0011, 'US', u16(cols)),
    element(0x0028, 0x0030, 'DS', ascii('0.8\\0.8')),
    element(0x0028, 0x0100, 'US', u16(16)),
    element(0x0028, 0x0101, 'US', u16(16)),
    element(0x0028, 0x0103, 'US', u16(1)),
    element(0x0028, 0x1052, 'DS', ascii('-1024')),
    element(0x0028, 0x1053, 'DS', ascii('1')),
    element(0x0028, 0x1050, 'DS', ascii('400')),
    element(0x0028, 0x1051, 'DS', ascii('1800')),
    element(0x7fe0, 0x0010, 'OW', pixelBytes),
  ]);

  return Buffer.concat([Buffer.alloc(128), ascii('DICM'), meta, dataset]);
}

function writeDicomSeries(dir) {
  mkdirSync(dir, { recursive: true });
  const rows = 32;
  const cols = 32;
  const depth = 4;
  const files = [];
  for (let k = 0; k < depth; k++) {
    const pixels = new Int16Array(rows * cols);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        // 造一个可辨认的结构：中心高密度球 + 层方向渐变，MPR 上能直接看出方向
        const d = Math.hypot(x - cols / 2, y - rows / 2, k - depth / 2);
        pixels[y * cols + x] = d < 7 ? 900 + k * 20 : 120 + k * 30 + x * 2;
      }
    }
    const bytes = buildDicomSlice({
      instance: k + 1,
      ipp: [0, 0, k * 2.5],
      rows,
      cols,
      pixels,
    });
    const path = `${dir}/slice-${String(k + 1).padStart(2, '0')}.dcm`;
    writeFileSync(path, bytes);
    files.push(path);
  }
  return files;
}

const browser = await chromium.launch({
  channel: 'msedge',
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });

const errors = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`[console] ${msg.text()}`);
});
page.on('pageerror', (err) => errors.push(`[pageerror] ${err.message}`));

await page.goto(URL, { waitUntil: 'load' });
await page.waitForTimeout(2200);

console.log('1) 空场景启动');
// 首帧在软件渲染下可能要一两秒，先等 FPS 出现再断言，避免冷启动误报
await page
  .waitForFunction(() => Number(document.querySelector('.fps__value')?.textContent ?? 0) > 0, {
    timeout: 20000,
  })
  .catch(() => {});
check('渲染循环有帧率', Number(await page.locator('.fps__value').textContent()) > 0);
await page.screenshot({ path: `${OUT}/01-empty.png` });

console.log('2) 加载 100mm 立方体（解析解基准）');
await page.getByText('立方体 100mm').click();
await page.waitForTimeout(900);
const inspector = await page.locator('.inspector').innerText();
check('三角面 12', inspector.includes('12'), inspector.slice(0, 60));
check('体积 1,000,000 mm³', inspector.includes('1,000,000'));
check('判定为闭合流形', inspector.includes('闭合流形'));
check('模型树出现条目', (await page.locator('.node').count()) === 1);

console.log('3) 开启剖切并核对截面几何');
await page.getByText('开启剖切').click();
await page.waitForTimeout(700);
const clipText = await page.locator('.stats').innerText();
check('截面周长 400.00 mm', clipText.includes('400.00'), clipText.replace(/\n/g, ' | '));
check('截面面积 10000.00 mm²', clipText.includes('10000.00'));
await page.screenshot({ path: `${OUT}/02-section.png` });

console.log('4) 翻转法线观察剖面封口');
await page.locator('label.slider', { hasText: '法线偏航' }).locator('input').fill('180');
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/03-cap.png` });

console.log('5) 两点测距');
await page.locator('button.tool', { hasText: '测距' }).click();
const box = await page.locator('canvas').first().boundingBox();
await page.mouse.click(box.x + box.width * 0.44, box.y + box.height * 0.46);
await page.waitForTimeout(300);
await page.mouse.click(box.x + box.width * 0.58, box.y + box.height * 0.58);
await page.waitForTimeout(600);
const items = await page.locator('.item__value').allInnerTexts();
check('生成一条距离测量', items.length === 1, items.join(','));
check('距离值非零', Number.parseFloat(items[0] ?? '0') > 1, items[0]);
await page.screenshot({ path: `${OUT}/04-measure.png` });

console.log('6) 缺陷网格的检查结果');
await page.getByText('缺陷立方体').click();
await page.waitForTimeout(900);
const flawed = await page.locator('.inspector').innerText();
check('检出开放边', /开放边\s*4/.test(flawed), flawed.match(/开放边\s*\d+/)?.[0] ?? '');
check('检出退化三角形', /退化\s*1/.test(flawed));
check('标记为非闭合', flawed.includes('非闭合'));
await page.screenshot({ path: `${OUT}/05-flawed.png` });

console.log('7) 多模型与资源释放');
await page.getByText('植入物（螺钉近似）').click();
await page.waitForTimeout(700);
check('模型树有 3 个模型', (await page.locator('.node').count()) === 3);
const beforeRemove = await page.locator('.row', { hasText: '几何体' }).innerText();
for (let i = 0; i < 3; i++) {
  await page.locator('.node').first().locator('.node__remove').click();
  await page.waitForTimeout(400);
}
await page.waitForTimeout(1400); // 等待截面重算的节流任务落地
const afterRemove = await page.locator('.row', { hasText: '几何体' }).innerText();
check('全部模型移除后清空', (await page.locator('.node').count()) === 0);
const geoBefore = Number.parseInt(beforeRemove.replace(/\D/g, ''), 10);
const geoAfter = Number.parseInt(afterRemove.replace(/\D/g, ''), 10);
check('几何体计数回落', geoAfter < geoBefore, `${geoBefore} → ${geoAfter}`);
console.log(`  · 几何体计数：删除前 ${geoBefore} → 删除后 ${geoAfter}`);
await page.screenshot({ path: `${OUT}/06-clean.png` });

console.log('8) 真实 CTA 体数据：MPR 联动');
await page.getByRole('button', { name: '影像 MPR' }).click();
await page.getByRole('button', { name: '载入示例 CTA' }).click();
await page.waitForFunction(() => !document.querySelector('.imaging__mask'), { timeout: 90000 });
await page.waitForTimeout(1500);

const volumeInfo = await page.locator('.info').innerText();
check('解析出 250 × 250 × 113 体素', volumeInfo.includes('250 × 250 × 113'), volumeInfo.slice(0, 40));
check('体素间距 0.83 mm', volumeInfo.includes('0.83'));
check('三个 MPR 视图全部出图', (await page.locator('.mpr').count()) === 3);

const axialLabels = await page.locator('.mpr').first().locator('.mpr__edge').allInnerTexts();
check('轴位方位标签为 A/P/R/L', axialLabels.join('') === 'APRL', axialLabels.join(''));

const coronalMetaBefore = await page.locator('.mpr').nth(1).locator('.mpr__meta').innerText();
const mprBox = await page.locator('.mpr').first().locator('canvas').boundingBox();
await page.mouse.click(mprBox.x + mprBox.width * 0.62, mprBox.y + mprBox.height * 0.42);
await page.waitForTimeout(500);
const coronalMetaAfter = await page.locator('.mpr').nth(1).locator('.mpr__meta').innerText();
check('点击轴位图后冠状位层号变化（十字联动）', coronalMetaBefore !== coronalMetaAfter, `${coronalMetaBefore} → ${coronalMetaAfter}`);

const axialMetaBefore = await page.locator('.mpr').first().locator('.mpr__meta').innerText();
await page.mouse.move(mprBox.x + mprBox.width / 2, mprBox.y + mprBox.height / 2);
await page.mouse.wheel(0, -400);
await page.waitForTimeout(400);
const axialMetaAfter = await page.locator('.mpr').first().locator('.mpr__meta').innerText();
check('滚轮翻层改变轴位层号', axialMetaBefore !== axialMetaAfter, `${axialMetaBefore} → ${axialMetaAfter}`);
await page.screenshot({ path: `${OUT}/07-mpr.png` });

console.log('9) 阈值重建并复用工作台能力');
// 剖切状态从步骤 3 延续过来，重建前先关掉，保证截图与模型判断不受平面影响
const clipToggle = page.getByRole('button', { name: /开启剖切|剖切已开启/ });
if ((await clipToggle.innerText()).trim().startsWith('剖切已开启')) {
  await clipToggle.click();
  await page.waitForTimeout(300);
}

await page.getByRole('button', { name: '组织表面' }).click();
await page.waitForTimeout(300);
const reconStart = Date.now();
await page.getByRole('button', { name: '生成三维模型' }).click();
await page.waitForFunction(() => !document.querySelector('.imaging'), { timeout: 120000 });
await page.waitForTimeout(1800);
const reconMs = Date.now() - reconStart;
const logText = await page.locator('.log').innerText();
const triMatch = logText.match(/结果\s*([\d,]+)\s*面/);
const triangles = Number.parseInt((triMatch?.[1] ?? '0').replace(/,/g, ''), 10);
check('重建出等值面网格', triangles > 50000, `${triangles} 面`);
check('重建耗时在预算内（< 30 s）', reconMs < 30000, `${reconMs} ms`);
check('重建结果进入模型树', (await page.locator('.node').count()) >= 1);
const reconInspector = await page.locator('.inspector').innerText();
check('重建模型被判定为骨性表面（面积/包围盒齐全）', /表面积/.test(reconInspector) && /145|\d{2},\d{3} mm²/.test(reconInspector));
await page.screenshot({ path: `${OUT}/08-recon.png` });

await clipToggle.click();
await page.waitForTimeout(1800);
const reconSection = await page
  .locator('.stats')
  .innerText()
  .catch(() => '未找到截面面板');
check(
  '重建网格可剖切并给出截面统计',
  /周长/.test(reconSection) && /面积/.test(reconSection),
  reconSection.replace(/\n/g, ' | ').slice(0, 80),
);
await page.screenshot({ path: `${OUT}/09-recon-section.png` });

console.log('9b) 同参数重复重建应替换而非叠加');
await page.getByRole('button', { name: '影像 MPR' }).click();
await page.waitForTimeout(600);
await page.getByRole('button', { name: '生成三维模型' }).click();
await page.waitForFunction(() => !document.querySelector('.imaging'), { timeout: 120000 });
await page.waitForTimeout(1200);
check('重复重建后模型树仍只有一个影像模型', (await page.locator('.node').count()) === 1, `${await page.locator('.node').count()} 个`);

console.log('10) DICOM 序列导入（覆盖非样本路径）');
// 样本走的是 MetaImage，DICOM 多文件序列是完全不同的代码路径（多文件排序、IPP 定向、Rescale），
// 必须单独验证，否则"只测了 MHA 就宣称支持 DICOM"是自欺
const dicomFiles = writeDicomSeries('.verify-tmp');
await page.getByRole('button', { name: '影像 MPR' }).click();
await page.locator('input[type=file][accept*=".dcm"]').setInputFiles(dicomFiles);
await page.waitForFunction(() => !document.querySelector('.imaging__mask'), { timeout: 60000 });
await page.waitForTimeout(1200);

const dicomInfo = await page.locator('.info').innerText();
const dicomWindow = await page
  .locator('.group', { hasText: '窗宽窗位' })
  .locator('.group__value')
  .innerText();
check('DICOM 序列解析为 32 × 32 × 4 体数据', dicomInfo.includes('32 × 32 × 4'), dicomInfo.slice(0, 48));
check('DICOM 自带窗位被采用（C400 / W1800）', /C\s*400\s*\/\s*W\s*1800/.test(dicomWindow), dicomWindow);
check('DICOM 三个 MPR 视图出图', (await page.locator('.mpr').count()) === 3);
const dicomLabels = await page.locator('.mpr').first().locator('.mpr__edge').allInnerTexts();
check('DICOM 轴位方位标签仍为 A/P/R/L', dicomLabels.join('') === 'APRL', dicomLabels.join(''));
await page.screenshot({ path: `${OUT}/10-dicom.png` });

console.log('11) 关闭影像释放体数据');
const nodesBeforeClose = await page.locator('.node').count();
await page.getByRole('button', { name: /关闭影像/ }).click();
await page.waitForTimeout(900);
check('关闭后回到三维工作台', (await page.locator('.imaging').count()) === 0);
check('关闭影像不清除已重建模型', (await page.locator('.node').count()) === nodesBeforeClose && nodesBeforeClose > 0, `${nodesBeforeClose} → ${await page.locator('.node').count()}`);
await page.screenshot({ path: `${OUT}/11-after-close.png` });
rmSync('.verify-tmp', { recursive: true, force: true });

console.log('12) Worker 内 QEM 减面（重建网格 11 万面级）');
const triBefore = Number.parseInt(
  (await page.locator('.inspector .grid').innerText()).match(/三角面\s*([\d,]+)/)?.[1]?.replace(/,/g, '') ?? '0',
  10,
);
check('减面前模型面数已知', triBefore > 50000, `${triBefore} 面`);

const t0 = Date.now();
await page.getByRole('button', { name: '保留 50%' }).click();
await page.waitForFunction(() => /→/.test(document.querySelector('.decimate__result')?.textContent ?? ''), {
  timeout: 180000,
});
const decimateMs = Date.now() - t0;
const decimateText = await page.locator('.decimate__result').innerText();
const triAfter = Number.parseInt(
  (await page.locator('.inspector .grid').innerText()).match(/三角面\s*([\d,]+)/)?.[1]?.replace(/,/g, '') ?? '0',
  10,
);
check('减面后面数降到一半左右', triAfter > 0 && triAfter <= triBefore * 0.65, `${triBefore} → ${triAfter}`);
check('减面耗时在预算内（< 30 s）', decimateMs < 30000, `${decimateMs} ms`);
check('界面给出前后对比数值', /→/.test(decimateText), decimateText.replace(/\n/g, ' '));
const bvhRow = await page.locator('.inspector .timing').innerText();
check('简化后 BVH 已重建', /BVH\s*\d/.test(bvhRow), bvhRow);
const decimateLog = await page.locator('.log').innerText();
check('减面在 Worker 线程执行（未降级）', /Worker 线程/.test(decimateLog), decimateLog.split('\n').slice(-2).join(' | '));
await page.screenshot({ path: `${OUT}/12-decimate.png` });

console.log('13) 干涉检测与实体切割（解析解对照）');
// 清场：上一步留下的是 11 万面的重建网格，这里要用有解析解的样本
while ((await page.locator('.node').count()) > 0) {
  await page.locator('.node').first().locator('.node__remove').click();
  await page.waitForTimeout(300);
}
await page.getByText('立方体 100mm').click();
await page.waitForTimeout(700);
await page.getByText('植入物（螺钉近似）').click();
await page.waitForTimeout(700);

// 植入物是 R4×60 的 24 棱柱，中心在原点 → 完全落在 100mm 立方体内部
const implantVolume = Number.parseInt(
  (await page.locator('.inspector .grid').innerText()).match(/体积\s*([\d,]+)\s*mm³/)?.[1]?.replace(/,/g, '') ?? '0',
  10,
);
check('植入物体积可读', implantVolume > 2000, `${implantVolume} mm³`);

// A 必须是立方体：加载植入物时它被自动选中，这里显式点回立方体
await page.locator('.node', { hasText: '立方体 100mm' }).click();
await page.waitForTimeout(300);
await page.locator('.bool select').selectOption({ label: '植入物（螺钉近似）' });
await page.waitForTimeout(900);

const fastChip = (await page.locator('.bool .chip').first().innerText()).trim();
check('完全包含时实时判定为"无干涉"（表面确实没有三角形相交）', fastChip === '无干涉', fastChip);

await page.getByRole('button', { name: '完整分析（含体积）' }).click();
await page.waitForTimeout(1200);
const fullText = await page.locator('.bool .stats').innerText();
check('完整分析识别出包含关系', fullText.includes('B 完全在 A 内'), fullText.replace(/\n/g, ' | '));
check('完整分析结论为有干涉', (await page.locator('.bool .chip').first().innerText()).trim() === '有干涉');
const interferenceVolume = Number.parseFloat(
  (fullText.match(/干涉体积\s*([\d,.]+)\s*mm³/)?.[1] ?? '0').replace(/,/g, ''),
);
check(
  '干涉体积等于被完全包含的植入物体积',
  Math.abs(interferenceVolume - implantVolume) / implantVolume < 0.01,
  `${interferenceVolume} vs ${implantVolume}`,
);
await page.screenshot({ path: `${OUT}/13-interference.png` });

// 把植入物移出立方体：应当既不相交也不包含，体积为 0
await page.locator('.node', { hasText: '植入物' }).click();
await page.waitForTimeout(300);
await page.locator('label.slider', { hasText: '位移 X' }).locator('input').fill('120');
await page.waitForTimeout(1000);
await page.locator('.node', { hasText: '立方体 100mm' }).click();
await page.waitForTimeout(900);
check('移出后实时判定为无干涉', (await page.locator('.bool .chip').first().innerText()).trim() === '无干涉');
await page.getByRole('button', { name: '完整分析（含体积）' }).click();
await page.waitForTimeout(1000);
const apartText = await page.locator('.bool .stats').innerText();
check('移出后干涉体积为 0', /干涉体积\s*0\s*mm³/.test(apartText), apartText.replace(/\n/g, ' | '));

// 移回内部做实体切割：立方体 − 植入物，体积应为 1e6 − 植入物体积
await page.locator('.node', { hasText: '植入物' }).click();
await page.waitForTimeout(300);
await page.locator('label.slider', { hasText: '位移 X' }).locator('input').fill('0');
await page.waitForTimeout(600);
await page.locator('.node', { hasText: '立方体 100mm' }).click();
await page.waitForTimeout(900);

const nodesBeforeBoolean = await page.locator('.node').count();
await page.getByRole('button', { name: 'A − B' }).click();
await page.waitForTimeout(1500);
check('布尔运算生成新模型', (await page.locator('.node').count()) === nodesBeforeBoolean + 1);
const cutInspector = await page.locator('.inspector').innerText();
const cutVolume = Number.parseInt(
  (cutInspector.match(/体积\s*([\d,]+)\s*mm³/)?.[1] ?? '0').replace(/,/g, ''),
  10,
);
const expectedCut = 1_000_000 - implantVolume;
check(
  '切割后体积等于 1e6 − 植入物体积',
  Math.abs(cutVolume - expectedCut) / expectedCut < 0.01,
  `${cutVolume} vs ${expectedCut}`,
);
check('切割结果为闭合流形', cutInspector.includes('闭合流形'), cutInspector.replace(/\n/g, ' | ').slice(0, 80));
const booleanLog = await page.locator('.log').innerText();
check('日志记录了布尔运算与开放边数量', /布尔运算/.test(booleanLog) && /开放边/.test(booleanLog));
await page.screenshot({ path: `${OUT}/14-boolean.png` });

console.log('14) 着色器效果与曲率/厚度伪彩（解析解对照）');
while ((await page.locator('.node').count()) > 0) {
  await page.locator('.node').first().locator('.node__remove').click();
  await page.waitForTimeout(300);
}
await page.getByText('球体 R50mm').click();
await page.waitForTimeout(900);

const analysis = page.locator('.analysis');
await analysis.scrollIntoViewIfNeeded();
await analysis.getByRole('button', { name: '计算曲率' }).click();
await page.waitForTimeout(1500);

const curvatureText = await analysis.innerText();
const meanRange = curvatureText.match(/平均曲率 H[\s\S]*?最小\s*([\d.]+)[\s\S]*?最大\s*([\d.]+)/);
const meanMin = Number.parseFloat(meanRange?.[1] ?? '0');
const meanMax = Number.parseFloat(meanRange?.[2] ?? '0');
check(
  '球面平均曲率 ≈ 1/R = 0.02（实测误差 < 1%）',
  Math.abs(meanMin / 0.02 - 1) < 0.01 && Math.abs(meanMax / 0.02 - 1) < 0.01,
  `${meanMin} ~ ${meanMax}`,
);
check('高斯曲率 ≈ 1/R² = 0.0004', /高斯曲率 K[\s\S]*?0\.0004/.test(curvatureText), curvatureText.replace(/\n/g, ' | ').slice(0, 90));

const shader = page.locator('.shader');
await shader.scrollIntoViewIfNeeded();
const ticks = await shader.locator('.legend__ticks').innerText();
check(
  '发散色带自动对称化：图例范围为 ±0.02（零点落在色带中点）',
  /-0\.02/.test(ticks) && /0\.02/.test(ticks),
  ticks.replace(/\n/g, ' '),
);
await page.screenshot({ path: `${OUT}/15-pseudo-curvature.png` });

await analysis.scrollIntoViewIfNeeded();
await analysis.getByRole('button', { name: '计算厚度' }).click();
await page.waitForTimeout(1500);
const thicknessText = await analysis.innerText();
const thicknessRange = thicknessText.match(/局部厚度[\s\S]*?最小\s*([\d.]+)[\s\S]*?最大\s*([\d.]+)/);
const tMin = Number.parseFloat(thicknessRange?.[1] ?? '0');
const tMax = Number.parseFloat(thicknessRange?.[2] ?? '0');
check(
  '实心球厚度 ≈ 直径 100 mm（未被锥形采样系统性拉低）',
  tMin > 99 && tMax < 100.5,
  `${tMin} ~ ${tMax}`,
);
await shader.scrollIntoViewIfNeeded();
const legendText = await shader.locator('.legend').innerText();
check('近乎常数的字段会给出"色带放大噪声"告警', /跨度只有/.test(legendText), legendText.replace(/\n/g, ' ').slice(0, 80));
await page.screenshot({ path: `${OUT}/16-pseudo-thickness.png` });

// 边缘提取：Fresnel + 屏幕空间 Sobel，核对 draw call 的变化
const readDrawCalls = async () =>
  Number.parseInt((await shader.locator('.perf').innerText()).match(/draw call\s*(\d+)/)?.[1] ?? '0', 10);
await page.waitForTimeout(700);
const drawCallsBase = await readDrawCalls();

await shader.locator('.block', { hasText: 'Fresnel' }).locator('input[type=checkbox]').check();
await page.waitForTimeout(900);
await page.screenshot({ path: `${OUT}/17-fresnel.png` });

await shader.locator('.block', { hasText: 'Sobel' }).locator('input[type=checkbox]').check();
await page.waitForTimeout(1500);
const drawCallsEdge = await readDrawCalls();
check(
  '屏幕空间描边多一遍 G-buffer 绘制（draw call 增加）',
  drawCallsEdge > drawCallsBase,
  `${drawCallsBase} → ${drawCallsEdge}`,
);
await page.screenshot({ path: `${OUT}/18-sobel.png` });
await shader.locator('.block', { hasText: 'Sobel' }).locator('input[type=checkbox]').uncheck();
await shader.locator('.block', { hasText: 'Fresnel' }).locator('input[type=checkbox]').uncheck();
await page.waitForTimeout(600);

// 透明度混合：半透明 + 双 pass 应当多一次绘制（背面 pass）
const inspectorPane = page.locator('.inspector');
await inspectorPane.scrollIntoViewIfNeeded();
await inspectorPane.locator('label.slider', { hasText: '不透明度' }).locator('input').fill('50');
await page.waitForTimeout(900);

const twoPassToggle = shader.locator('.block', { hasText: '双 pass' }).locator('input[type=checkbox]');
await shader.scrollIntoViewIfNeeded();
if (await twoPassToggle.isChecked()) await twoPassToggle.uncheck();
await page.waitForTimeout(900);
const drawCallsSinglePass = await readDrawCalls();
await twoPassToggle.check();
await page.waitForTimeout(900);
const drawCallsTwoPass = await readDrawCalls();
check(
  '半透明双 pass 多一次背面绘制（draw call +1）',
  drawCallsTwoPass === drawCallsSinglePass + 1,
  `${drawCallsSinglePass} → ${drawCallsTwoPass}`,
);
await page.screenshot({ path: `${OUT}/18b-transparent.png` });
await inspectorPane.scrollIntoViewIfNeeded();
await inspectorPane.locator('label.slider', { hasText: '不透明度' }).locator('input').fill('100');
await page.waitForTimeout(600);

// 截面填充：几何封口与 stencil 双 pass 可切换
const clipPanel = page.locator('.clip');
await clipPanel.scrollIntoViewIfNeeded();
const clipButton = clipPanel.getByRole('button', { name: /开启剖切|剖切已开启/ });
if ((await clipButton.innerText()).trim().startsWith('开启剖切')) {
  await clipButton.click();
}
await page.waitForTimeout(600);
await page.locator('label.slider', { hasText: '法线偏航' }).locator('input').fill('180');
await page.waitForTimeout(900);

await shader.scrollIntoViewIfNeeded();
await shader.getByRole('button', { name: 'Stencil 双 pass' }).click();
await page.waitForTimeout(1200);
const stencilText = await shader.locator('.block', { hasText: '截面填充方案' }).innerText();
check('stencil 方案对闭合模型生效', /参与封口\s*1\s*个/.test(stencilText), stencilText.replace(/\n/g, ' ').slice(0, 80));
await page.screenshot({ path: `${OUT}/19-stencil-cap.png` });

await shader.getByRole('button', { name: '几何封口' }).click();
await page.waitForTimeout(900);
const geometryCapText = await shader.locator('.block', { hasText: '截面填充方案' }).innerText();
check('切回几何封口后 stencil 计数归零', !/参与封口\s*[1-9]/.test(geometryCapText), geometryCapText.replace(/\n/g, ' ').slice(0, 80));

// 非闭合模型必须被 stencil 方案跳过，而不是渲染出破洞
await page.getByText('缺陷立方体').click();
await page.waitForTimeout(900);
await shader.scrollIntoViewIfNeeded();
await shader.getByRole('button', { name: 'Stencil 双 pass' }).click();
await page.waitForTimeout(1200);
const skippedText = await shader.locator('.block', { hasText: '截面填充方案' }).innerText();
check('非闭合模型被 stencil 方案跳过', /跳过\s*1\s*个非闭合模型/.test(skippedText), skippedText.replace(/\n/g, ' ').slice(0, 90));

console.log('15) 渲染优化：按需渲染与 LOD');
while ((await page.locator('.node').count()) > 0) {
  await page.locator('.node').first().locator('.node__remove').click();
  await page.waitForTimeout(250);
}

// 剖切 + stencil 封口会让同一个模型每帧被画三遍（主 pass + 背面计数 + 正面计数），
// LOD 的三角面对照必须是干净的一遍，所以先把这两项关掉。
const clipButton2 = page.locator('.clip').getByRole('button', { name: /开启剖切|剖切已开启/ });
if ((await clipButton2.innerText()).trim().startsWith('剖切已开启')) {
  await clipButton2.click();
  await page.waitForTimeout(400);
}
await page.locator('.shader').scrollIntoViewIfNeeded();
await page.locator('.shader').getByRole('button', { name: '几何封口' }).click();
await page.waitForTimeout(600);

const readCounters = () =>
  page.evaluate(() => {
    const s = window.__med3d.bridge.viewer.scheduler;
    return { rendered: s.renderedFrames, skipped: s.skippedFrames };
  });

// 15.1 静止时不出帧
await page.waitForTimeout(2600); // 等启动预热期结束
const c0 = await readCounters();
await page.waitForTimeout(2000);
const c1 = await readCounters();
check(
  '静止时不再提交渲染（已渲染帧数不增长）',
  c1.rendered - c0.rendered <= 2,
  `${c0.rendered} → ${c1.rendered}`,
);
check(
  '静止时 rAF 仍在跑（跳过帧数增长）',
  c1.skipped - c0.skipped >= 20,
  `${c0.skipped} → ${c1.skipped}`,
);
const stateText = (await page.locator('.fps__state').innerText()).trim();
check('性能面板标记为空闲', /空闲/.test(stateText), stateText);

// 15.2 关掉按需渲染 → 每帧都画（优化前行为的对照）
const perfPanel = page.locator('.perf-panel');
await perfPanel.scrollIntoViewIfNeeded();
const demandToggle = perfPanel.locator('.block', { hasText: '按需渲染' }).locator('input[type=checkbox]');
await demandToggle.uncheck();
await page.waitForTimeout(400);
const c2 = await readCounters();
await page.waitForTimeout(2000);
const c3 = await readCounters();
check(
  '关闭按需渲染后每帧都提交绘制（不再有跳过帧）',
  c3.rendered - c2.rendered >= 10 && c3.skipped - c2.skipped === 0,
  `rendered ${c2.rendered} → ${c3.rendered}，skipped ${c2.skipped} → ${c3.skipped}`,
);
await demandToggle.check();
await page.waitForTimeout(500);

// 15.3 LOD：面数可控的高面数球，不依赖外部数据
const highPoly = await page.evaluate(() => window.__med3d.loadHighPoly(120000));
check(
  '高面数球面数落在预期区间',
  highPoly.triangles > 100000 && highPoly.triangles < 140000,
  `${highPoly.triangles} 面 · BVH ${highPoly.bvhMs} ms`,
);
await page.waitForTimeout(1500);

const readRenderedTriangles = async () =>
  Number.parseInt((await page.locator('.row', { hasText: '渲染三角面' }).innerText()).replace(/\D/g, ''), 10);
const triFull = await readRenderedTriangles();

await perfPanel.scrollIntoViewIfNeeded();
await perfPanel.getByRole('button', { name: /生成档位/ }).click();
await page.waitForFunction(() => document.querySelectorAll('.perf-panel .level').length === 3, {
  timeout: 240000,
});
const lodLog = await perfPanel.innerText();
check('档位在 Worker 中生成并给出实测耗时', /Worker 线程/.test(lodLog), lodLog.replace(/\n/g, ' | ').slice(0, 160));

// 把相机拉远：距离/半径 比值远超 16，应当落到最粗档位
await page.evaluate(() => {
  const v = window.__med3d.bridge.viewer;
  const target = v.rig.controls.target;
  const dir = v.camera.position.clone().sub(target).normalize();
  v.camera.position.copy(target).addScaledVector(dir, 4000);
  v.rig.controls.update();
  v.requestRender();
});
await page.waitForTimeout(1500);

const activeIndex = await page.evaluate(() => {
  const items = [...document.querySelectorAll('.perf-panel .level')];
  return items.findIndex((el) => el.classList.contains('level--active'));
});
check('拉远后切到最粗档位', activeIndex === 2, `active=${activeIndex}`);
const triLod = await readRenderedTriangles();
check(
  'LOD 生效后渲染三角面显著下降',
  triLod > 0 && triLod < triFull * 0.4,
  `${triFull} → ${triLod}`,
);
await page.screenshot({ path: `${OUT}/20-lod.png` });

// 拾取必须永远走全分辨率：这是"看到的"和"量出来的"不分叉的关键
const pickTriangles = await page.evaluate(() => {
  const meshes = window.__med3d.bridge.models.getPickableMeshes();
  const geometry = meshes[0].geometry;
  return (geometry.index?.count ?? geometry.getAttribute('position').count) / 3;
});
check(
  'LOD 生效时拾取仍使用全分辨率几何',
  pickTriangles === highPoly.triangles,
  `${pickTriangles} vs ${highPoly.triangles}`,
);

// 15.4 伪彩标量场激活时必须回到全分辨率（标量与顶点一一对应）
const analysis2 = page.locator('.analysis');
await analysis2.scrollIntoViewIfNeeded();
await analysis2.getByRole('button', { name: '计算曲率' }).click();
await page.waitForTimeout(4000);
await perfPanel.scrollIntoViewIfNeeded();
const suspendedText = await perfPanel.innerText();
check('伪彩激活时 LOD 暂停并说明原因', /需全分辨率/.test(suspendedText), suspendedText.replace(/\n/g, ' | ').slice(0, 200));
const triPseudo = await readRenderedTriangles();
check('伪彩激活后渲染回到全分辨率', triPseudo === triFull, `${triFull} → ${triPseudo}`);

console.log('16) 导出：STL / OBJ / PLY 与往返');
while ((await page.locator('.node').count()) > 0) {
  await page.locator('.node').first().locator('.node__remove').click();
  await page.waitForTimeout(250);
}
await page.evaluate(() => window.__med3d.bridge.loadSample('sphere-50'));
await page.waitForTimeout(1500);

const exported = await page.evaluate(async () => {
  const b = window.__med3d.bridge;
  const id = b.models.list()[0].id;
  const src = b.models.summary(id);

  const stl = b.exportModel(id, 'stl');
  const stlAscii = b.exportModel(id, 'stl-ascii');
  const obj = b.exportModel(id, 'obj');
  const plyPlain = b.exportModel(id, 'ply', { includeScalar: false });
  b.analyzeModel(id, 'curvature');
  const plyScalar = b.exportModel(id, 'ply');
  const missing = b.exportModel('does-not-exist', 'stl');

  // 位姿烘焙：平移 100 mm 后分别导世界坐标与局部坐标
  b.setTransform(id, [100, 0, 0], 0);
  const world = b.exportModel(id, 'stl', { worldSpace: true });
  const local = b.exportModel(id, 'stl', { worldSpace: false });
  b.setTransform(id, [0, 0, 0], 0);

  /** 把导出的 blob 当成文件重新导入，取回新模型的摘要 */
  const reimport = async (outcome) => {
    await b.loadFiles([new File([outcome.blob], outcome.fileName)], 'phantom');
    const list = b.models.list();
    return list[list.length - 1];
  };
  const stlBack = await reimport(stl);
  const objBack = await reimport(obj);
  const worldBack = await reimport(world);
  const localBack = await reimport(local);

  const strip = (s) => ({
    triangles: s.stats.triangleCount,
    vertices: s.stats.vertexCount,
    closed: s.stats.isClosed,
    openEdges: s.stats.openEdgeCount,
    volume: s.stats.volume,
    area: s.stats.surfaceArea,
    cx: (s.stats.bboxMin[0] + s.stats.bboxMax[0]) / 2,
    sizeX: s.stats.size[0],
  });

  return {
    src: strip(src),
    stl: { ok: stl.ok, bytes: stl.byteLength, name: stl.fileName, triangles: stl.triangles, ms: stl.ms },
    stlAscii: { ok: stlAscii.ok, bytes: stlAscii.byteLength, name: stlAscii.fileName },
    obj: { ok: obj.ok, bytes: obj.byteLength, name: obj.fileName },
    plyPlain: { ok: plyPlain.ok, scalar: plyPlain.scalarName, bytes: plyPlain.byteLength },
    plyScalar: { ok: plyScalar.ok, scalar: plyScalar.scalarName, bytes: plyScalar.byteLength },
    missing: { ok: missing.ok, error: missing.error },
    stlBack: strip(stlBack),
    objBack: strip(objBack),
    worldBack: strip(worldBack),
    localBack: strip(localBack),
  };
});

check(
  '二进制 STL 字节数 = 84 + 面数 × 50',
  exported.stl.ok && exported.stl.bytes === 84 + exported.stl.triangles * 50,
  `${exported.stl.bytes} vs ${84 + exported.stl.triangles * 50}`,
);
check('导出文件名带扩展名且已清洗', exported.stl.name.endsWith('.stl'), exported.stl.name);
check(
  'ASCII STL 明显大于二进制',
  exported.stlAscii.ok && exported.stlAscii.bytes > exported.stl.bytes * 3,
  `${exported.stlAscii.bytes} vs ${exported.stl.bytes}`,
);
check('OBJ 导出成功', exported.obj.ok && exported.obj.name.endsWith('.obj'), exported.obj.name);
check(
  'PLY 默认不写标量场（模型尚未分析）',
  exported.plyPlain.ok && exported.plyPlain.scalar === null,
  String(exported.plyPlain.scalar),
);
check(
  'PLY 在伪彩激活时带上标量场，且文件更大',
  exported.plyScalar.ok &&
    exported.plyScalar.scalar !== null &&
    exported.plyScalar.bytes > exported.plyPlain.bytes,
  `${exported.plyScalar.scalar} · ${exported.plyPlain.bytes} → ${exported.plyScalar.bytes}`,
);
check(
  '导出不存在的模型返回失败而不是抛异常',
  exported.missing.ok === false && typeof exported.missing.error === 'string',
  String(exported.missing.error),
);
check(
  'STL 往返：面数、面积、体积一致且恢复闭合',
  exported.stlBack.triangles === exported.src.triangles &&
    exported.stlBack.closed &&
    exported.stlBack.openEdges === 0 &&
    Math.abs(exported.stlBack.area - exported.src.area) < exported.src.area * 0.01 &&
    Math.abs((exported.stlBack.volume ?? 0) - (exported.src.volume ?? 0)) <
      (exported.src.volume ?? 1) * 0.01,
  `面 ${exported.src.triangles} → ${exported.stlBack.triangles} · 开放边 ${exported.stlBack.openEdges}`,
);
check(
  'OBJ 往返：焊接后顶点数回到原值（共享拓扑不丢）',
  exported.objBack.vertices === exported.src.vertices && exported.objBack.closed,
  `${exported.src.vertices} → ${exported.objBack.vertices}`,
);
check(
  '世界坐标导出已烘焙位姿（包围盒中心落在 x=100）',
  Math.abs(exported.worldBack.cx - 100) < 0.5,
  `cx = ${exported.worldBack.cx.toFixed(3)}`,
);
check(
  '局部坐标导出忽略位姿（包围盒中心回到原点）',
  Math.abs(exported.localBack.cx) < 0.5 && Math.abs(exported.localBack.sizeX - exported.src.sizeX) < 0.5,
  `cx = ${exported.localBack.cx.toFixed(3)}`,
);

// 16.x 真实下载链路：点按钮 → 浏览器触发 download 事件
const exportPanel = page.locator('.export');
await exportPanel.scrollIntoViewIfNeeded();
await exportPanel.locator('select').selectOption('obj');
const [download] = await Promise.all([
  page.waitForEvent('download', { timeout: 15000 }),
  exportPanel.getByRole('button', { name: /^导出/ }).click(),
]);
check(
  '点击导出按钮触发浏览器下载',
  download.suggestedFilename().endsWith('.obj'),
  download.suggestedFilename(),
);
const downloadPath = await download.path();
const downloadedBytes = downloadPath ? (await import('node:fs')).statSync(downloadPath).size : 0;
check('下载文件非空', downloadedBytes > 0, `${downloadedBytes} 字节`);

console.log('17) 拾取对照：BVH 与暴力线性扫描');
// 用高面数模型，否则暴力扫描太快、加速比没有区分度
const pickModel = await page.evaluate(() => window.__med3d.loadHighPoly(120000));
const pick = await page.evaluate(
  (id) => window.__med3d.benchmarkPicking(id, 100),
  pickModel.id,
);
check(
  '两条路径命中情况完全一致（落空不一致为 0）',
  pick.presenceMismatch === 0,
  `不一致 ${pick.presenceMismatch} 条 / ${pick.rays} 条`,
);
check(
  '命中距离一致（最大差值 < 1e-3 mm）',
  pick.maxDistanceDelta < 1e-3,
  `最大差 ${pick.maxDistanceDelta} mm`,
);
check(
  'BVH 明显快于暴力扫描',
  pick.speedup > 5,
  `${pick.bvhUsPerRay} µs/条 vs ${pick.bruteUsPerRay} µs/条（${pick.speedup}×）`,
);

console.log('18) 阻塞对照：同一减面任务放主线程 vs Worker');
// 先固定渲染状态：软件渲染下渲染线程会和 Worker 抢 CPU，不固定的话结论会翻转
await page.evaluate(() => {
  const api = window.__med3d;
  const id = api.bridge.models.list()[0]?.id;
  if (id) api.bridge.setLodEnabled(id, false);
  api.bridge.setRenderOnDemand(true);
});
await page.waitForTimeout(1200);

const blockModel = await page.evaluate(() => window.__med3d.loadHighPoly(120000));
// 预热并丢弃：首次调用要付出 JIT 编译与 Worker 启动的代价
for (const mode of ['worker', 'sync']) {
  await page.evaluate(
    ([id, m]) => window.__med3d.benchmarkBlocking(id, 0.5, m),
    [blockModel.id, mode],
  );
}
const blockWorker = await page.evaluate(
  (id) => window.__med3d.benchmarkBlocking(id, 0.5, 'worker'),
  blockModel.id,
);
const blockSync = await page.evaluate(
  (id) => window.__med3d.benchmarkBlocking(id, 0.5, 'sync'),
  blockModel.id,
);

check(
  '两条路径产出同一份结果（否则阻塞时长不可比）',
  blockWorker.after.triangles === blockSync.after.triangles,
  `${blockWorker.after.triangles} vs ${blockSync.after.triangles}`,
);
check(
  'Worker 路径期间界面仍在出帧',
  blockWorker.framesDuringTask > 0 && !blockWorker.frozen,
  `期间 ${blockWorker.framesDuringTask} 帧`,
);
check(
  '主线程路径期间完全冻结（0 帧）',
  blockSync.framesDuringTask === 0 && blockSync.frozen,
  `期间 ${blockSync.framesDuringTask} 帧`,
);
check(
  '主线程路径出现明显卡顿，Worker 路径没有',
  blockSync.jank.worstStallMs > blockSync.thresholdMs && blockWorker.jank.worstStallMs === 0,
  `主线程 ${blockSync.jank.worstStallMs} ms（阈值 ${blockSync.thresholdMs} ms）· Worker ${blockWorker.jank.worstStallMs} ms`,
);
check(
  '主线程最长卡顿接近任务时长（冻结占比接近 1）',
  blockSync.stallRatio > 0.8,
  `${Math.round(blockSync.stallRatio * 100)}%`,
);
check(
  '卡顿阈值由基线推出，不低于绝对下限 50 ms',
  blockWorker.thresholdMs >= 50 && blockSync.thresholdMs >= 50,
  `${blockWorker.thresholdMs} ms / ${blockSync.thresholdMs} ms`,
);
check(
  '主线程路径下进度回调照样触发（界面不重绘，问题就在这里）',
  blockSync.progressCalls > 0,
  `${blockSync.progressCalls} 次`,
);

console.log('');
console.log(errors.length ? `运行时错误：\n${errors.join('\n')}` : '运行时错误：无');
console.log(failures.length ? `\n${failures.length} 项断言失败` : '\n全部断言通过');

await browser.close();
process.exit(failures.length ? 1 : 0);
