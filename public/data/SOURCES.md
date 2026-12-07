# 影像样本来源

## CTA-Brain-small.mha

| 项 | 值 |
| --- | --- |
| 文件名 | `CTA-Brain-small.mha` |
| 内容 | 匿名头颈部 CTA（CT 血管造影），MET_SHORT + zlib 压缩 |
| 维度 | 250 × 250 × 113 体素 |
| 间距 | 0.83 × 0.83 × 0.83 mm（各向同性） |
| 值域 | 0 ～ 1128（**未标定 HU**，MetaImage 头无 `ElementType` 单位信息） |
| 方向 | `TransformMatrix = [1 0 0; 0 -1 0; 0 0 1]`，第二轴反向前后 |
| 字节数 | 2 149 752 |
| 下载地址 | `https://data.kitware.com/api/v1/file/669159bbfc04afad43733c24/download` |
| 平台条目 | Kitware Data，item `669159bbfc04afad43733c23` |
| 取用日期 | 2026-12（工程实现 M6 时下载） |

### 获取方式

该文件**不随仓库提交**（`.gitignore` 排除 `public/data/*.mha`），克隆后执行：

```bash
npm run fetch-sample
```

脚本按 384 KB Range 分块下载并重试，完成后校验字节数必须等于 `2 149 752`，不符则判定截断并报错退出。已存在且大小正确的文件会被跳过，可重复执行。

### 用途与限制

- 仅用于**本地功能演示与自动化验收**（`scripts/verify.mjs` 第 8、9 步），不宣称临床可用。
- 该条目在平台上的许可以其条目页标注为准；本仓库不再分发该文件用于其他用途。如需替换为自有数据，删除本文件并把 `src/app/imagingService.ts` 的 `SAMPLE_VOLUME` 指向新地址即可。
- 因未标定 HU，界面上的窗宽窗位预设（骨窗 400/1800 等）与阈值按**相对强度**处理，`VolumeMeta.valueUnit` 记为 `'a.u.'`；接入真正标定过 HU 的 DICOM 序列时该字段为 `'HU'`，预设才具有临床含义。

### 校验方式

原始文件为 zlib 压缩流（`CompressedData = True`）。解压后应为 `250 × 250 × 113 × 2 = 14 125 000` 字节；若长度不符，说明下载被截断（大陆网络下直连该域名偶发 `server closed abruptly`，`scripts/fetch-sample.mjs` 采用 384 KB Range 分块 + 重试）。
