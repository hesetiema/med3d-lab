/**
 * 影像体数据类型。
 *
 * 与 vtk.js 的 vtkImageData 对应关系（刻意保持同构，便于对照阅读）：
 * - dims     ↔ vtkImageData.getDimensions()
 * - spacing  ↔ getSpacing()
 * - origin   ↔ getOrigin()
 * - axes     ↔ 由 getDirection() 的 3×3 矩阵列向量得到
 * - data     ↔ getPointData().getScalars().getData()
 *
 * 差异：vtkImageData 的世界坐标由 3×3 direction 矩阵承载，允许剪切（shear）；
 * 本项目只接受正交基，非正交（如斜切 MR）会在解析阶段报错而不是画出错误形状。
 *
 * 坐标约定：`origin` / `axes` 全部使用 DICOM 的 **LPS** 世界坐标（x 左、y 后、z 上），
 * 单位 mm。渲染用的 Y-up 坐标由 `core/imaging/volume.ts` 的 `lpsToApp` 统一换算，
 * 换算只在这一处出现，避免每个模块各自记一套轴。
 */
import type { Vec3 } from '../types';

export type VoxelArray =
  | Int8Array
  | Uint8Array
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array;

export interface VolumeGeometry {
  /** 体素维度 [nx, ny, nz] */
  dims: [number, number, number];
  /** 体素间距 mm，沿数组三个轴 */
  spacing: [number, number, number];
  /** 体素 (0,0,0) 中心的 LPS 坐标，mm */
  origin: Vec3;
  /** 三个数组轴在 LPS 世界中的单位方向（与 spacing 相乘才是 mm 步长） */
  axes: [Vec3, Vec3, Vec3];
}

export interface VolumeMeta {
  /** 展示用名称，通常是文件名或序列描述 */
  sourceName: string;
  /** 源格式：DICOM / NIfTI / MHA / 内置样本 */
  format: string;
  /** CT / MR / CTA ... */
  modality: string;
  /**
   * 体素值的物理单位。
   * CT 经 Rescale Slope/Intercept 换算后是 HU；MR 没有绝对单位，标为 a.u.。
   * 这个字段决定 UI 是否显示"阈值 (HU)"而不是"阈值"。
   */
  valueUnit: 'HU' | 'a.u.';
  /** 解析耗时，ms */
  parseMs: number;
  /** 非致命问题：层间距不一致、字段缺失等，必须展示给用户而不是静默修正 */
  warnings: string[];
  /** 中性描述，如 "250×250×113 · 0.83 mm 各向同性" */
  notes: string[];
  /** DICOM 标签或估计算法给出的初始窗宽窗位 */
  suggestedWindow?: { center: number; width: number };
}

export interface VolumeData extends VolumeGeometry {
  data: VoxelArray;
  /** 物理值范围（已应用 rescale） */
  min: number;
  max: number;
  meta: VolumeMeta;
}

/** 窗宽窗位设置 */
export interface WindowLevel {
  center: number;
  width: number;
}

/** MPR 单个视图的切片数据 */
export interface SliceView {
  /** 固定的数组轴：0=x(矢状) 1=y(冠状) 2=z(轴位) */
  axis: 0 | 1 | 2;
  /** 该轴上的体素下标 */
  index: number;
  cols: number;
  rows: number;
  /** 每 +1 列 / +1 行（向下）对应的 LPS 世界位移，mm */
  colStep: Vec3;
  rowStep: Vec3;
  /** 显示左上角像素中心的 LPS 坐标 */
  originWorld: Vec3;
  /** 物理值，行优先（行 0 在显示顶部） */
  values: Float32Array;
  /** 层序号文本，如 "z = 57 / 113 · 47.1 mm" */
  label: string;
}
