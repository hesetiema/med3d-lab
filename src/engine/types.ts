import type { MeshStats, Vec3 } from '@/core/types';
import type { ColorRampId } from '@/core/color/ramp';

export type ModelKind = 'bone' | 'implant' | 'phantom' | 'other';

/** 顶点标量场的元信息（可序列化，进 Pinia 安全） */
export interface ScalarFieldInfo {
  name: string;
  label: string;
  /** 量纲：曲率 1/mm、厚度 mm、HU 无量纲 */
  unit: string;
  min: number;
  max: number;
}

/** 顶点标量场本体：values 与顶点一一对应 */
export interface ScalarField extends ScalarFieldInfo {
  values: Float32Array;
}

/** 全局着色器设置（UI 可调的每一项都有临床或工程含义） */
export interface ShaderSettings {
  pseudoColor: boolean;
  ramp: ColorRampId;
  rangeMode: 'auto' | 'manual';
  rangeMin: number;
  rangeMax: number;
  /** 0 = 原材质，1 = 完全伪彩 */
  pseudoMix: number;
  fresnel: boolean;
  fresnelStrength: number;
  fresnelPower: number;
  fresnelColor: string;
  screenEdge: boolean;
  edgeThreshold: number;
  edgeStrength: number;
  edgeColor: string;
  twoPassTransparency: boolean;
}

/** UI 可见的模型摘要。不含任何 THREE 对象，可安全放进 Pinia。 */
export interface ModelSummary {
  id: string;
  name: string;
  kind: ModelKind;
  visible: boolean;
  opacity: number;
  stats: MeshStats;
  /** 文件解析耗时，ms */
  parseMs: number;
  /** BVH 构建耗时，ms */
  bvhMs: number;
  /** 数据版本：顶点变更后递增，BVH 与统计据此失效 */
  dataVersion: number;
  /** boolean 表示由布尔运算派生而来 */
  source: 'sample' | 'file' | 'imaging' | 'boolean';
  format: string;
  position: Vec3;
  rotationYDeg: number;
  /** 已计算的标量场（曲率、厚度……） */
  scalarFields: ScalarFieldInfo[];
  /** 当前用于伪彩的标量场名；null 表示未启用 */
  activeScalar: string | null;
  /** LOD 档位状态 */
  lod: {
    enabled: boolean;
    levels: { ratio: number; triangles: number }[];
    active: number;
    suspended: string | null;
  };
}

export interface RenderStats {
  fps: number;
  /** 1% low：窗口内最慢 1% 帧的平均 fps，避免只看均值 */
  fpsLow: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  /** Chrome 专有 API，不可用时为 null */
  heapMB: number | null;
  /** 最近一帧到下一帧的间隔，ms */
  frameMs: number;
  /** 按需渲染下当前统计窗口内没有任何绘制；此时 fps 等字段保留上一次实测值 */
  idle: boolean;
  /** 自启动以来真正提交渲染的帧数 */
  renderedFrames: number;
  /** 自启动以来被调度器跳过的帧数（这些帧没有任何 GPU 负载） */
  skippedFrames: number;
}

export interface SectionSummary {
  segments: number;
  loops: number;
  perimeter: number;
  netArea: number;
  hasOpenEnds: boolean;
  computeMs: number;
}

export type ToolId = 'orbit' | 'measure-distance' | 'measure-angle' | 'marker';

export type AnnotationKind = 'distance' | 'angle' | 'marker';

export interface Annotation {
  id: string;
  kind: AnnotationKind;
  points: Vec3[];
  /** 距离 mm / 角度 度；marker 为 null */
  value: number | null;
  label: string;
  createdAt: number;
}
