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

---

## NiiVue / 3D Slicer 公共医学影像样例（NIfTI `.nii.gz`）

以下 4 组公开数据集来自社区广泛使用的 `niivue-demo-images`（BSD-2-Clause / 开源教学数据，均支持本地 `npm run fetch-sample` 下载，并支持浏览器在线 CORS 回退加载）：

| 文件名 | 模态 | 部位与特点 | 来源 URL |
| --- | --- | --- | --- |
| `mni152.nii.gz` | T1 MRI | 国际标准 MNI152 人脑模板，适合三视图 MPR 定位与脑表面重建 | `https://niivue.github.io/niivue-demo-images/mni152.nii.gz` |
| `CT_Abdo.nii.gz` | 增强 CT | 3D Slicer 经典腹部 CT，清晰呈现脊柱、肋骨与腹腔实质器官 | `https://niivue.github.io/niivue-demo-images/CT_Abdo.nii.gz` |
| `CT_AVM.nii.gz` | 脑血管 CTA | 脑动静脉畸形血管造影，适合高密度血管与颅骨阈值分割对比 | `https://niivue.github.io/niivue-demo-images/CT_AVM.nii.gz` |
| `chris_t1.nii.gz` | T1 MRI | 临床头颅 T1 磁共振，高软组织对比度，适合脑沟回与脑室读片 | `https://niivue.github.io/niivue-demo-images/chris_t1.nii.gz` |

> 上述 `.nii.gz` 文件同样由 `.gitignore` 排除，执行 `npm run fetch-sample` 可一次性拉取到本地 `public/data/` 离线使用；在静态部署站点（如 GitHub Pages）上未命中本地文件时会自动回退到上述远程 HTTPS 源。
