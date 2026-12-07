/**
 * MPR（Multi-Planar Reconstruction，多平面重建）。
 *
 * 与 vtk.js 的 `vtkImageMapper` + `vtkImageSlice` 的 `slice` / `slicePlane` 用法对应：
 * 固定一个数组轴取一层像素，其余两轴构成显示平面。
 * 这里的实现额外返回"显示平面 → 世界坐标"的两个步进向量，
 * 十字线联动、三维定位球、测量读数都靠它换算，避免各处重复推导。
 */
import type { Vec3 } from '../types';
import type { SliceView, VolumeData } from './types';
import { voxelToLps } from './volume';

export type MprAxis = 0 | 1 | 2;

interface AxisPlan {
  name: string;
  /** 固定轴的字母 */
  letter: string;
  /** 构成显示平面的两个数组轴 */
  colAxis: 0 | 1 | 2;
  rowAxis: 0 | 1 | 2;
  /** 期望的屏幕方向，LPS 单位向量 */
  colWant: Vec3;
  rowWant: Vec3;
}

/**
 * 三个视图的读片方向按放射科习惯固定：
 * - 轴位：屏幕右 = 患者左，屏幕下 = 后，即前方朝上；
 * - 冠状位：屏幕右 = 患者左，屏幕下 = 下，即上方朝上；
 * - 矢状位：屏幕右 = 后，屏幕下 = 下，即面部朝左。
 *
 * 注意这里只声明"希望朝向哪个世界方向"，实际的正负号要跟体数据自身的
 * `axes` 点乘后再定：DICOM/MetaImage 里数组轴未必对齐 LPS（本例 CTA 的
 * y 轴就是反的），写死符号会把图像上下颠倒，而标签仍然"自洽"——这种错误
 * 最难在截图里发现。
 */
const PLANS: Record<MprAxis, AxisPlan> = {
  0: { name: '矢状位', letter: 'x', colAxis: 1, rowAxis: 2, colWant: [0, 1, 0], rowWant: [0, 0, -1] },
  1: { name: '冠状位', letter: 'y', colAxis: 0, rowAxis: 2, colWant: [1, 0, 0], rowWant: [0, 0, -1] },
  2: { name: '轴位', letter: 'z', colAxis: 0, rowAxis: 1, colWant: [1, 0, 0], rowWant: [0, 1, 0] },
};

/** 数组轴沿期望方向的投影符号；近似正交时为 0，退化为正方向 */
function signTowards(axisDir: Vec3, want: Vec3): 1 | -1 {
  const d = dot(axisDir, want);
  return d < 0 ? -1 : 1;
}

export function extractSlice(vol: VolumeData, axis: MprAxis, index: number): SliceView {
  const plan = PLANS[axis];
  const [nx, ny, nz] = vol.dims;
  const dimOfAxis: [number, number, number] = [nx, ny, nz];

  const fixed = Math.min(dimOfAxis[axis] - 1, Math.max(0, Math.round(index)));
  const cols = dimOfAxis[plan.colAxis];
  const rows = dimOfAxis[plan.rowAxis];

  const colSign = signTowards(vol.axes[plan.colAxis], plan.colWant);
  const rowSign = signTowards(vol.axes[plan.rowAxis], plan.rowWant);

  const c0 = colSign > 0 ? 0 : cols - 1;
  const r0 = rowSign > 0 ? 0 : rows - 1;

  const values = new Float32Array(cols * rows);
  const idx: [number, number, number] = [0, 0, 0];
  idx[axis] = fixed;

  for (let r = 0; r < rows; r++) {
    const rIdx = r0 + rowSign * r;
    idx[plan.rowAxis] = rIdx;
    const rowOffset = r * cols;
    for (let c = 0; c < cols; c++) {
      idx[plan.colAxis] = c0 + colSign * c;
      values[rowOffset + c] = vol.data[(idx[2] * ny + idx[1]) * nx + idx[0]];
    }
  }

  const first: [number, number, number] = [0, 0, 0];
  first[axis] = fixed;
  first[plan.colAxis] = c0;
  first[plan.rowAxis] = r0;

  const colStep = scale(vol.axes[plan.colAxis], vol.spacing[plan.colAxis] * colSign);
  const rowStep = scale(vol.axes[plan.rowAxis], vol.spacing[plan.rowAxis] * rowSign);
  const originWorld = voxelToLps(vol, first[0], first[1], first[2]);

  return {
    axis,
    index: fixed,
    cols,
    rows,
    colStep,
    rowStep,
    originWorld,
    values,
    label: `${plan.name} ${plan.letter} = ${fixed + 1}/${dimOfAxis[axis]} · ${(
      fixed * vol.spacing[axis]
    ).toFixed(1)} mm`,
  };
}

/** 世界坐标落在该视图中的像素坐标（可为小数，UI 据此画十字线） */
export function projectToSlice(
  slice: SliceView,
  lpsPoint: Vec3,
): { col: number; row: number } {
  const dx = lpsPoint[0] - slice.originWorld[0];
  const dy = lpsPoint[1] - slice.originWorld[1];
  const dz = lpsPoint[2] - slice.originWorld[2];

  const cl2 = dot(slice.colStep, slice.colStep);
  const rl2 = dot(slice.rowStep, slice.rowStep);
  return {
    col: cl2 === 0 ? 0 : (dx * slice.colStep[0] + dy * slice.colStep[1] + dz * slice.colStep[2]) / cl2,
    row: rl2 === 0 ? 0 : (dx * slice.rowStep[0] + dy * slice.rowStep[1] + dz * slice.rowStep[2]) / rl2,
  };
}

/** 视图内像素坐标 → 该视图中平面的 LPS 坐标（固定轴取当前层） */
export function pixelToWorld(slice: SliceView, col: number, row: number): Vec3 {
  return [
    slice.originWorld[0] + slice.colStep[0] * col + slice.rowStep[0] * row,
    slice.originWorld[1] + slice.colStep[1] * col + slice.rowStep[1] * row,
    slice.originWorld[2] + slice.colStep[2] * col + slice.rowStep[2] * row,
  ];
}

/** 世界坐标 → 指定轴上的层下标 */
export function sliceIndexAtWorld(vol: VolumeData, axis: MprAxis, lpsPoint: Vec3): number {
  const axisVec = vol.axes[axis];
  const dx = lpsPoint[0] - vol.origin[0];
  const dy = lpsPoint[1] - vol.origin[1];
  const dz = lpsPoint[2] - vol.origin[2];
  const t = (dx * axisVec[0] + dy * axisVec[1] + dz * axisVec[2]) / vol.spacing[axis];
  return Math.min(vol.dims[axis] - 1, Math.max(0, Math.round(t)));
}

/**
 * 由方向向量推出解剖方位字母（A/P/L/R/S/I）。
 * 取绝对值最大的分量作为主导方向，方向和屏幕/世界一致时用于四边标注。
 */
export function anatomicLabel(dir: Vec3): string {
  const [x, y, z] = dir;
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  const az = Math.abs(z);
  if (ax >= ay && ax >= az) return x >= 0 ? 'L' : 'R';
  if (ay >= ax && ay >= az) return y >= 0 ? 'P' : 'A';
  return z >= 0 ? 'S' : 'I';
}

/** 视图四边方位标签：上 / 下 / 左 / 右 */
export function sliceEdgeLabels(slice: SliceView): {
  top: string;
  bottom: string;
  left: string;
  right: string;
} {
  const up = negate(slice.rowStep);
  const right = slice.colStep;
  return {
    top: anatomicLabel(up),
    bottom: anatomicLabel(slice.rowStep),
    left: anatomicLabel(negate(right)),
    right: anatomicLabel(right),
  };
}

function scale(v: Vec3, s: number): Vec3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

function negate(v: Vec3): Vec3 {
  return [-v[0], -v[1], -v[2]];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
