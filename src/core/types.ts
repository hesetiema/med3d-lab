/**
 * 核心数据类型。
 *
 * 约定：
 * - 坐标系：Y-up 右手系，与 Three.js 一致。
 * - 单位：mm。所有进入 core 层的数据必须已是 mm。
 * - 本文件不依赖 three，可被 Worker 与 Node 单测直接引用。
 */

export type Vec3 = [number, number, number];

/** 平面：n · p + constant = 0（与 THREE.Plane 同约定） */
export interface PlaneLike {
  normal: Vec3;
  constant: number;
}

/** 网格原始数据。索引缺省表示非索引化网格。 */
export interface MeshData {
  position: Float32Array;
  index?: Uint32Array;
  normal?: Float32Array;
}

/** 网格统计与健康度指标 */
export interface MeshStats {
  vertexCount: number;
  triangleCount: number;
  bboxMin: Vec3;
  bboxMax: Vec3;
  /** 包围盒尺寸，mm */
  size: Vec3;
  /** 表面积，mm² */
  surfaceArea: number;
  /** 体积，mm³；非闭合网格为 null */
  volume: number | null;
  isClosed: boolean;
  openEdgeCount: number;
  nonManifoldEdgeCount: number;
  degenerateTriangleCount: number;
  duplicateVertexCount: number;
  isolatedVertexCount: number;
  /** 边长中位数，用于自适应容差，mm */
  medianEdgeLength: number;
}

export interface SectionSegment {
  a: Vec3;
  b: Vec3;
}

export interface SectionLoop {
  /** 有序点列，闭环不重复首点 */
  points: Vec3[];
  closed: boolean;
  /** 周长，mm */
  perimeter: number;
  /** 平面内面积，mm²；开放环为 0 */
  area: number;
}

export interface SectionResult {
  segments: SectionSegment[];
  loops: SectionLoop[];
  /** 所有线段长度之和，mm */
  totalPerimeter: number;
  /** 所有闭合环的净面积（外环正、内环负），mm² */
  netArea: number;
  plane: PlaneLike;
  /** 是否存在开放端，通常意味着网格非封闭或平面正好切在边界 */
  hasOpenEnds: boolean;
}
