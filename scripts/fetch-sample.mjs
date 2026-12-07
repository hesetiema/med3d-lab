/**
 * 下载内置影像样本 `public/data/CTA-Brain-small.mha`。
 *
 * 为什么需要它：该样本来自 Kitware 公共数据平台，其许可不允许本仓库再分发，
 * 因此 `.gitignore` 排除了 `public/data/*.mha`，克隆后需要手动补齐。
 * 缺少它时「载入示例 CTA」与 `scripts/verify.mjs` 第 8、9 步会失败，
 * 其余功能（网格导入、剖切、布尔、减面、导出）不受影响。
 *
 * 用法：`npm run fetch-sample`
 *
 * 实现要点（都来自 `public/data/SOURCES.md` 记录的真实踩坑）：
 * 1. 大陆网络直连该域名偶发 `server closed abruptly`，因此按 Range 分块下载并重试；
 * 2. 下载完成后校验字节数，截断的文件比缺失的文件更难排查。
 */
import { mkdirSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

const URL = 'https://data.kitware.com/api/v1/file/669159bbfc04afad43733c24/download';
const OUT = 'public/data/CTA-Brain-small.mha';
/** 期望字节数，取自 SOURCES.md */
const EXPECTED_BYTES = 2_149_752;
/** 分块大小：384 KB，兼顾断点续传粒度与请求数 */
const CHUNK = 384 * 1024;
const MAX_RETRY = 5;

mkdirSync(dirname(OUT), { recursive: true });

try {
  if (statSync(OUT).size === EXPECTED_BYTES) {
    console.log(`已存在且大小正确：${OUT}（${EXPECTED_BYTES} 字节），跳过下载`);
    process.exit(0);
  }
  console.log(`发现残缺文件，重新下载：${OUT}`);
  rmSync(OUT);
} catch {
  // 文件不存在，正常下载
}

console.log(`下载 ${URL}`);
console.log(`目标 ${OUT} · 期望 ${EXPECTED_BYTES.toLocaleString()} 字节 · 分块 ${CHUNK / 1024} KB`);

const chunks = [];
let downloaded = 0;
let guard = 0;

while (downloaded < EXPECTED_BYTES && guard++ < 200) {
  const end = Math.min(downloaded + CHUNK, EXPECTED_BYTES) - 1;
  let ok = false;

  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    try {
      const res = await fetch(URL, {
        headers: { Range: `bytes=${downloaded}-${end}` },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok && res.status !== 206) {
        throw new Error(`HTTP ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error('空响应');
      chunks.push(buf);
      downloaded += buf.length;
      ok = true;
      break;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.log(`  第 ${attempt}/${MAX_RETRY} 次失败（${reason}），重试中`);
      if (attempt === MAX_RETRY) {
        console.error(`\n下载失败：连续 ${MAX_RETRY} 次无法获取 ${downloaded}-${end} 字节`);
        process.exit(1);
      }
    }
  }

  if (!ok) break;
  const pct = Math.min(100, (downloaded / EXPECTED_BYTES) * 100);
  process.stdout.write(`\r  ${downloaded.toLocaleString()} / ${EXPECTED_BYTES.toLocaleString()} 字节（${pct.toFixed(1)}%）`);
}

process.stdout.write('\n');

const data = Buffer.concat(chunks);
if (data.length !== EXPECTED_BYTES) {
  console.error(`\n字节数不符：得到 ${data.length}，期望 ${EXPECTED_BYTES}（下载被截断）`);
  process.exit(1);
}

writeFileSync(OUT, data);
console.log(`完成：${OUT}（${data.length.toLocaleString()} 字节）`);
console.log('提示：该文件为 zlib 压缩流，解压后应为 250 × 250 × 113 × 2 = 14,125,000 字节');
