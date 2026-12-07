import { describe, expect, it } from 'vitest';
import type { VolumeData } from '@/core/imaging/types';
import { windowToUnit, estimateWindow, sliceToRGBA } from '@/core/imaging/window';
import {
  extractSlice,
  projectToSlice,
  sliceIndexAtWorld,
  pixelToWorld,
  sliceEdgeLabels,
} from '@/core/imaging/mpr';
import { extractIsoSurface, extractIsoSurfaceAsync } from '@/core/imaging/marchingCubes';
import { reconstructSurface } from '@/core/imaging/reconstruct';
import { computeMeshStats } from '@/core/geometry/meshStats';
import { voxelToLps, lpsToApp, lpsToVoxelContinuous } from '@/core/imaging/volume';
import { otsuThreshold, percentile } from '@/core/imaging/histogram';

/** 构造一个恒等方向的体数据：origin 在原点，三轴对齐 LPS */
function makeVolume(
  dims: [number, number, number],
  spacing: [number, number, number],
  fill: (i: number, j: number, k: number) => number,
): VolumeData {
  const [nx, ny, nz] = dims;
  // 用 float 保存解析解场：整数化会把等值面整体偏移约半个体素，放大体积误差
  const data = new Float32Array(nx * ny * nz);
  let min = Infinity;
  let max = -Infinity;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const v = fill(i, j, k);
        data[(k * ny + j) * nx + i] = v;
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
  }
  return {
    dims,
    spacing,
    origin: [0, 0, 0],
    axes: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    data,
    min,
    max,
    meta: {
      sourceName: 'test',
      format: 'test',
      modality: 'CT',
      valueUnit: 'HU',
      parseMs: 0,
      warnings: [],
      notes: [],
    },
  };
}

/** 球体标量场：值为"到球心距离 - 半径"，阈值为 0 时等值面就是球面 */
function makeSphereVolume(radius: number, spacing = 1): VolumeData {
  const half = radius + 4;
  const n = Math.ceil((half * 2) / spacing) + 1;
  const center = (n - 1) / 2;
  return makeVolume([n, n, n], [spacing, spacing, spacing], (i, j, k) => {
    const dx = (i - center) * spacing;
    const dy = (j - center) * spacing;
    const dz = (k - center) * spacing;
    return Math.round((Math.hypot(dx, dy, dz) - radius) * 100) / 100;
  });
}

describe('window / level', () => {
  it('中心值映射到 0.5，两端截断', () => {
    const wl = { center: 40, width: 400 };
    // DICOM 线性 VOI 公式下中心值略高于 0.5（窗底 = c-0.5-(w-1)/2），这里按公式取值
    expect(windowToUnit(40, wl)).toBeCloseTo(0.5, 2);
    expect(windowToUnit(-1000, wl)).toBe(0);
    expect(windowToUnit(3000, wl)).toBe(1);
    // 窗底 = c - 0.5 - (w-1)/2 = 40 - 0.5 - 199.5 = -160
    expect(windowToUnit(-160, wl)).toBeCloseTo(0, 6);
    expect(windowToUnit(240, wl)).toBeCloseTo(1, 6);
  });

  it('RGBA 输出为不透明灰度', () => {
    const values = new Float32Array([-1000, 40, 3000]);
    const out = new Uint8ClampedArray(values.length * 4);
    sliceToRGBA(values, out, { center: 40, width: 400 });
    expect(Array.from(out)).toEqual([0, 0, 0, 255, 128, 128, 128, 255, 255, 255, 255, 255]);
  });

  it('直方图分位数不会被极端值拉爆', () => {
    // 99% 的体素在 0～100，1% 是金属伪影 30000
    const values = new Float32Array(10000);
    for (let i = 0; i < 9900; i++) values[i] = (i % 100) + 0;
    for (let i = 9900; i < 10000; i++) values[i] = 30000;
    const wl = estimateWindow(values, 0, 30000);
    expect(wl.width).toBeLessThan(3000);
    expect(wl.center).toBeGreaterThan(0);
  });
});

describe('阈值估计', () => {
  it('Otsu 能分开背景与组织两个峰', () => {
    // 70% 背景（0～10）+ 30% 组织（55～65），与真实 CT 的分布结构一致
    const values = new Float32Array(10000);
    for (let i = 0; i < 7000; i++) values[i] = i % 10;
    for (let i = 7000; i < 10000; i++) values[i] = 55 + (i % 10);
    const t = otsuThreshold(values, 0, 65);
    // 最优分界应落在背景峰值(9)之上、组织峰值(55)之下
    expect(t).toBeGreaterThan(9);
    expect(t).toBeLessThan(55);
  });

  it('分位数落在高密度尾部', () => {
    const values = new Float32Array(1000);
    for (let i = 0; i < 1000; i++) values[i] = i;
    const p = percentile(values, 0.99, 0, 999);
    expect(p).toBeGreaterThan(950);
  });
});

describe('MPR', () => {
  const vol = makeVolume([10, 20, 30], [0.5, 0.8, 1.5], (i, j, k) => i * 100 + j * 10 + k);

  it('轴位切片的尺寸、层号与像素排布正确', () => {
    const slice = extractSlice(vol, 2, 7);
    expect(slice.cols).toBe(10);
    expect(slice.rows).toBe(20);
    expect(slice.index).toBe(7);

    // 屏幕左上角 = 最小 i、最小 j（前方），屏幕下方向为 +y（后方）
    expect(slice.values[0]).toBe(0 * 100 + 0 * 10 + 7);
    expect(slice.values[1]).toBe(1 * 100 + 0 * 10 + 7);
    expect(slice.values[slice.cols]).toBe(0 * 100 + 1 * 10 + 7);
    // 原点世界坐标 = 体素 (0,0,7) 的中心
    expect(slice.originWorld).toEqual([0, 0, 7 * 1.5]);
    expect(slice.rowStep).toEqual([0, 0.8, 0]);
  });

  it('冠状位与矢状位尺寸正确，且上方为头侧', () => {
    const coronal = extractSlice(vol, 1, 5);
    expect([coronal.cols, coronal.rows]).toEqual([10, 30]);
    // 行方向朝下 = -z，因此左上角应是 k 最大的一端
    expect(coronal.originWorld[2]).toBeCloseTo(29 * 1.5, 6);
    expect(coronal.rowStep[2]).toBeCloseTo(-1.5, 6);

    const sagittal = extractSlice(vol, 0, 3);
    expect([sagittal.cols, sagittal.rows]).toEqual([20, 30]);
    expect(sagittal.colStep).toEqual([0, 0.8, 0]);
  });

  it('世界坐标与像素坐标可互相换算（十字线联动的基础）', () => {
    const slice = extractSlice(vol, 2, 5);
    const world = voxelToLps(vol, 3, 7, 5);
    const { col, row } = projectToSlice(slice, world);
    expect(col).toBeCloseTo(3, 6);
    expect(row).toBeCloseTo(7, 6);

    const back = pixelToWorld(slice, col, row);
    expect(back[0]).toBeCloseTo(world[0], 6);
    expect(back[1]).toBeCloseTo(world[1], 6);
    expect(back[2]).toBeCloseTo(world[2], 6);

    expect(sliceIndexAtWorld(vol, 2, world)).toBe(5);
    expect(sliceIndexAtWorld(vol, 2, [0, 0, 1000])).toBe(29); // 越界夹到末层
  });

  it('数组 y 轴与 LPS 反向时，轴位图仍是前方朝上', () => {
    // 真实 CTA 样本的 TransformMatrix 就是 1 0 0 / 0 -1 0 / 0 0 1，
    // 若按固定符号显示，图像会上下颠倒但方位标签仍然"自洽"，极难发现
    const flipped: VolumeData = {
      ...makeVolume([10, 20, 30], [0.5, 0.8, 1.5], (_i, j) => j),
      axes: [
        [1, 0, 0],
        [0, -1, 0],
        [0, 0, 1],
      ],
    };
    const axial = extractSlice(flipped, 2, 5);
    const labels = sliceEdgeLabels(axial);
    expect(labels.top).toBe('A');
    expect(labels.bottom).toBe('P');
    expect(labels.left).toBe('R');
    expect(labels.right).toBe('L');
    // 顶部对应数组 j 最大的一行
    expect(axial.values[0]).toBe(19);
    expect(axial.values[axial.values.length - axial.cols]).toBe(0);
  });

  it('LPS → Y-up 换算是纯旋转', () => {
    expect(lpsToApp([1, 2, 3])).toEqual([1, 3, -2]);
    expect(lpsToVoxelContinuous(vol, [1, 1.6, 3])).toEqual([2, 2, 2]);
  });
});

describe('marching cubes', () => {
  it('球体标量场的等值面体积与解析解一致', () => {
    const radius = 20;
    const vol = makeSphereVolume(radius);
    const iso = extractIsoSurface(vol, { isoValue: 0 });

    expect(iso.triangleCount).toBeGreaterThan(1000);
    const stats = computeMeshStats({ position: iso.position, index: iso.index });
    const analytic = (4 / 3) * Math.PI * radius ** 3;
    // 体素化误差约 1 个单元，体积误差控制在 3% 以内
    expect(Math.abs(stats.volume! - analytic) / analytic).toBeLessThan(0.03);
    expect(stats.isClosed).toBe(true);
    expect(stats.openEdgeCount).toBe(0);
  });

  it('索引化输出让相邻三角形共享顶点', () => {
    const vol = makeSphereVolume(12);
    const iso = extractIsoSurface(vol, { isoValue: 0 });
    // 非索引化的顶点数应等于三角形数 × 3；共享后应明显更少
    expect(iso.vertexCount).toBeLessThan(iso.triangleCount);
    expect(iso.index.length).toBe(iso.triangleCount * 3);
    expect(Math.max(...iso.index)).toBe(iso.vertexCount - 1);
  });

  it('降采样换取速度，同时保持整体尺寸', () => {
    const vol = makeSphereVolume(20);
    const fine = extractIsoSurface(vol, { isoValue: 0, step: 1 });
    const fast = extractIsoSurface(vol, { isoValue: 0, step: 3 });
    expect(fast.triangleCount).toBeLessThan(fine.triangleCount / 4);

    const stats = computeMeshStats({ position: fast.position, index: fast.index });
    // 降采样等于用粗网格做线性插值，表面会整体偏移最多一个采样单元
    expect(Math.abs(stats.size[0] - 40)).toBeLessThanOrEqual(3 * 2);
  });

  it('阈值超出值域时返回空结果而不是抛错', async () => {
    const vol = makeSphereVolume(10);
    const iso = await extractIsoSurfaceAsync(vol, { isoValue: 999 }, (r) => {
      expect(r).toBeGreaterThan(0);
    });
    expect(iso.triangleCount).toBe(0);
    expect(iso.vertexCount).toBe(0);
  });
});

describe('reconstruct', () => {
  it('输出居中、可直接进工作台的网格', async () => {
    const vol = makeSphereVolume(15);
    const result = await reconstructSurface(vol, { isoValue: 0, step: 1 });
    const stats = result.stats;
    expect(stats.triangleCount).toBeGreaterThan(0);
    // 减去体积中心后，包围盒中心应在原点附近
    for (let a = 0; a < 3; a++) {
      expect(Math.abs((stats.bboxMin[a] + stats.bboxMax[a]) / 2)).toBeLessThan(1);
    }
    expect(result.ms).toBeGreaterThan(0);
    expect(result.smoothed).toBe(false);
  });

  it('阈值取不到表面时给出可读错误', async () => {
    const vol = makeSphereVolume(8);
    await expect(reconstructSurface(vol, { isoValue: 1000 })).rejects.toThrow(/未提取到等值面/);
  });
});
