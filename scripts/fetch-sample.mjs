/**
 * 下载内置真实医学影像样本到 `public/data/`。
 *
 * 包含 5 组主流公开数据集（CT / CTA / MRI，覆盖 MetaImage 与 NIfTI 格式）：
 * 1. CTA-Brain-small.mha  —— Kitware Data 头颈部 CTA（250×250×113，2.1 MB）
 * 2. mni152.nii.gz        —— MNI152 标准人脑 T1 MRI 模板（NiiVue 公共库）
 * 3. CT_Abdo.nii.gz       —— 3D Slicer 经典腹部 CT（含脊柱/肋骨/腹腔器官）
 * 4. CT_AVM.nii.gz        —— 脑动静脉畸形 CT 血管造影（NiiVue 公共库）
 * 5. chris_t1.nii.gz      —— 临床头颅 T1 MRI（NiiVue 公共库）
 *
 * 用法：`npm run fetch-sample`
 */
import { mkdirSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

const SAMPLES = [
  {
    name: 'CTA-Brain-small.mha',
    out: 'public/data/CTA-Brain-small.mha',
    url: 'https://data.kitware.com/api/v1/file/669159bbfc04afad43733c24/download',
    expectedBytes: 2_149_752,
    chunked: true,
  },
  {
    name: 'mni152.nii.gz',
    out: 'public/data/mni152.nii.gz',
    url: 'https://niivue.github.io/niivue-demo-images/mni152.nii.gz',
    expectedBytes: null,
    chunked: false,
  },
  {
    name: 'CT_Abdo.nii.gz',
    out: 'public/data/CT_Abdo.nii.gz',
    url: 'https://niivue.github.io/niivue-demo-images/CT_Abdo.nii.gz',
    expectedBytes: null,
    chunked: false,
  },
  {
    name: 'CT_AVM.nii.gz',
    out: 'public/data/CT_AVM.nii.gz',
    url: 'https://niivue.github.io/niivue-demo-images/CT_AVM.nii.gz',
    expectedBytes: null,
    chunked: false,
  },
  {
    name: 'chris_t1.nii.gz',
    out: 'public/data/chris_t1.nii.gz',
    url: 'https://niivue.github.io/niivue-demo-images/chris_t1.nii.gz',
    expectedBytes: null,
    chunked: false,
  },
];

const CHUNK = 384 * 1024;
const MAX_RETRY = 4;

async function downloadChunked(url, expectedBytes) {
  const chunks = [];
  let downloaded = 0;
  let guard = 0;

  while (downloaded < expectedBytes && guard++ < 200) {
    const end = Math.min(downloaded + CHUNK, expectedBytes) - 1;
    let ok = false;

    for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
      try {
        const res = await fetch(url, {
          headers: { Range: `bytes=${downloaded}-${end}` },
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0) throw new Error('空响应');
        chunks.push(buf);
        downloaded += buf.length;
        ok = true;
        break;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.log(`  第 ${attempt}/${MAX_RETRY} 次失败（${reason}），重试中`);
        if (attempt === MAX_RETRY) throw err;
      }
    }
    if (!ok) break;
    const pct = Math.min(100, (downloaded / expectedBytes) * 100);
    process.stdout.write(`\r  ${downloaded.toLocaleString()} / ${expectedBytes.toLocaleString()} 字节（${pct.toFixed(1)}%）`);
  }
  process.stdout.write('\n');
  const data = Buffer.concat(chunks);
  if (data.length !== expectedBytes) {
    throw new Error(`字节数不符：得到 ${data.length}，期望 ${expectedBytes}`);
  }
  return data;
}

async function downloadDirect(url) {
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(45_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1024) throw new Error(`文件异常过小（${buf.length} 字节）`);
      return buf;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.log(`  第 ${attempt}/${MAX_RETRY} 次失败（${reason}），重试中`);
      if (attempt === MAX_RETRY) throw err;
    }
  }
  throw new Error('下载失败');
}

mkdirSync(dirname(SAMPLES[0].out), { recursive: true });

let failed = 0;
for (const sample of SAMPLES) {
  try {
    const existingSize = statSync(sample.out).size;
    if (
      (sample.expectedBytes !== null && existingSize === sample.expectedBytes) ||
      (sample.expectedBytes === null && existingSize > 1024)
    ) {
      console.log(`✓ 已存在：${sample.out}（${existingSize.toLocaleString()} 字节），跳过`);
      continue;
    }
    console.log(`发现残缺文件，重新下载：${sample.out}`);
    rmSync(sample.out);
  } catch {
    // 文件不存在，继续下载
  }

  console.log(`↓ 下载 ${sample.name} ← ${sample.url}`);
  try {
    const data = sample.chunked && sample.expectedBytes
      ? await downloadChunked(sample.url, sample.expectedBytes)
      : await downloadDirect(sample.url);
    writeFileSync(sample.out, data);
    console.log(`✓ 完成：${sample.out}（${(data.length / 1024 / 1024).toFixed(2)} MB）`);
  } catch (err) {
    failed += 1;
    console.error(`✗ 失败：${sample.name}（${err instanceof Error ? err.message : String(err)}）`);
  }
}

if (failed > 0) {
  console.error(`\n有 ${failed} 个样本下载失败（可稍后重试 npm run fetch-sample）`);
  process.exit(1);
}
console.log('\n全部医学影像样本已就绪。');
