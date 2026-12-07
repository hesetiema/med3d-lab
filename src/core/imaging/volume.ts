/**
 * 体数据几何换算。
 *
 * 所有"体素下标 ↔ 世界坐标"的换算只在这里实现一次：
 * 解析器负责把各格式的方向信息翻译成 `axes` + `spacing` + `origin`，
 * 上层（MPR、Marching Cubes、测量读数）一律调用本模块，不自己乘矩阵。
 */
import type { Vec3 } from '../types';
import type { VoxelArray, VolumeData, VolumeGeometry } from './types';

/** 用 TypedArray 求物理值范围；NaN 会被跳过（部分格式存在无效像素） */
export function computeValueRange(data: VoxelArray): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (Number.isNaN(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (min === Infinity) return { min: 0, max: 0 };
  return { min, max };
}

/** 体素中心 → LPS 世界坐标（mm） */
export function voxelToLps(vol: VolumeGeometry, i: number, j: number, k: number): Vec3 {
  const [ax, ay, az] = vol.spacing;
  const [ux, uy, uz] = vol.axes[0];
  const [vx, vy, vz] = vol.axes[1];
  const [wx, wy, wz] = vol.axes[2];
  return [
    vol.origin[0] + ux * i * ax + vx * j * ay + wx * k * az,
    vol.origin[1] + uy * i * ax + vy * j * ay + wy * k * az,
    vol.origin[2] + uz * i * ax + vz * j * ay + wz * k * az,
  ];
}

/**
 * LPS → 渲染用 Y-up（右手系，与 Three.js 一致）。
 * x 右、y 上、z 朝观察者：左(L)→+x，上(S)→+y，前(A)→+z。
 * 该变换是纯旋转（行列式 +1），不会翻转三角形绕向。
 */
export function lpsToApp(p: Vec3): Vec3 {
  return [p[0], p[2], -p[1]];
}

/** LPS 点 → 连续体素下标（可能落在体素之间或体积外） */
export function lpsToVoxelContinuous(vol: VolumeGeometry, p: Vec3): Vec3 {
  const dx = p[0] - vol.origin[0];
  const dy = p[1] - vol.origin[1];
  const dz = p[2] - vol.origin[2];
  const out: Vec3 = [0, 0, 0];
  for (let a = 0; a < 3; a++) {
    const axis = vol.axes[a];
    // 轴为正交单位向量，投影即坐标
    out[a] = (dx * axis[0] + dy * axis[1] + dz * axis[2]) / vol.spacing[a];
  }
  return out;
}

export function volumeCenterLps(vol: VolumeGeometry): Vec3 {
  return voxelToLps(
    vol,
    (vol.dims[0] - 1) / 2,
    (vol.dims[1] - 1) / 2,
    (vol.dims[2] - 1) / 2,
  );
}

/** 三线性插值采样，用于十字线处的 HU 读数 */
export function sampleTrilinear(vol: VolumeData, i: number, j: number, k: number): number {
  const [nx, ny, nz] = vol.dims;
  const ci = Math.min(nx - 1, Math.max(0, i));
  const cj = Math.min(ny - 1, Math.max(0, j));
  const ck = Math.min(nz - 1, Math.max(0, k));
  const i0 = Math.floor(ci);
  const j0 = Math.floor(cj);
  const k0 = Math.floor(ck);
  const i1 = Math.min(nx - 1, i0 + 1);
  const j1 = Math.min(ny - 1, j0 + 1);
  const k1 = Math.min(nz - 1, k0 + 1);
  const fi = ci - i0;
  const fj = cj - j0;
  const fk = ck - k0;

  const d = vol.data;
  const at = (a: number, b: number, c: number): number => d[(c * ny + b) * nx + a];

  const c00 = at(i0, j0, k0) * (1 - fi) + at(i1, j0, k0) * fi;
  const c10 = at(i0, j1, k0) * (1 - fi) + at(i1, j1, k0) * fi;
  const c01 = at(i0, j0, k1) * (1 - fi) + at(i1, j0, k1) * fi;
  const c11 = at(i0, j1, k1) * (1 - fi) + at(i1, j1, k1) * fi;

  const c0 = c00 * (1 - fj) + c10 * fj;
  const c1 = c01 * (1 - fj) + c11 * fj;
  return c0 * (1 - fk) + c1 * fk;
}

/**
 * 校验并补齐体积定义。
 * 只接受正交归一的轴——真实数据里出现剪切（非正交 direction）时，
 * 与其画出一个悄悄变形的模型，不如在解析阶段明确拒绝。
 */
export function assertOrthonormal(vol: VolumeGeometry, source: string): void {
  for (let a = 0; a < 3; a++) {
    const [x, y, z] = vol.axes[a];
    const len = Math.hypot(x, y, z);
    if (Math.abs(len - 1) > 1e-3) {
      throw new Error(`${source}：第 ${a + 1} 个方向向量未归一化（|v|=${len.toFixed(4)}）`);
    }
  }
  for (const [a, b] of [
    [0, 1],
    [1, 2],
    [0, 2],
  ]) {
    const u = vol.axes[a];
    const v = vol.axes[b];
    const dot = u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    if (Math.abs(dot) > 1e-2) {
      throw new Error(
        `${source}：方向矩阵非正交（轴 ${a + 1} 与轴 ${b + 1} 夹角余弦 ${dot.toFixed(3)}），暂不支持斜切体数据`,
      );
    }
  }
}

/** 体数据是否各向同性（用于 UI 提示 MPR 是否有拉伸） */
export function isIsotropic(vol: VolumeGeometry, tolerance = 0.01): boolean {
  const [a, b, c] = vol.spacing;
  return (
    Math.abs(a - b) <= tolerance * Math.max(a, b) &&
    Math.abs(b - c) <= tolerance * Math.max(b, c)
  );
}

export function describeVolume(vol: VolumeGeometry): string[] {
  const [nx, ny, nz] = vol.dims;
  const [sx, sy, sz] = vol.spacing;
  const same = isIsotropic(vol);
  return [
    `${nx}×${ny}×${nz} 体素`,
    same ? `间距 ${sx.toFixed(2)} mm 各向同性` : `间距 ${sx.toFixed(2)}×${sy.toFixed(2)}×${sz.toFixed(2)} mm`,
  ];
}

/** 空间尺寸 mm */
export function volumeSizeMm(vol: VolumeGeometry): Vec3 {
  const [nx, ny, nz] = vol.dims;
  const [sx, sy, sz] = vol.spacing;
  return [nx * sx, ny * sy, nz * sz];
}
