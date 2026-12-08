import { DoubleSide, Ray, Vector3 } from 'three';
import type { BufferGeometry } from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { computeCurvature, type CurvatureResult } from '@/core/geometry/curvature';
import { computeVertexThickness, type CastFn } from '@/core/geometry/thickness';
import { computeFieldStats } from '@/core/geometry/fieldStats';
import type { MeshData } from '@/core/types';
import type { ScalarField } from '../types';

/**
 * 几何分析服务（P0-3）：把 core 层的曲率/厚度算法接到引擎的 BVH 上。
 *
 * 射线求交必须走模型自己的 BVH，不能借用 Picker：
 * Picker 对"所有可见模型"求交，测厚时会把别的模型（植入物、对侧骨骼）算进来，
 * 读数变成"到最近物体的距离"，不再是壁厚。
 *
 * 坐标全部在模型局部空间：MeshData 存的是局部坐标，BVH 也是，
 * 因此这里不需要任何矩阵变换。
 */

export type AnalysisKind = 'curvature' | 'thickness';

export interface AnalysisOutcome {
  kind: AnalysisKind;
  fields: ScalarField[];
  /** 本次实际计算耗时，ms */
  ms: number;
  /** 发射的射线数（仅厚度） */
  rays: number;
  /** 靠锥形兜底才拿到读数的顶点数（仅厚度） */
  fallbacks: number;
  /** 被判定为不可信、用字段均值填充的顶点数 */
  filled: number;
}

export function analyzeModel(
  geometry: BufferGeometry,
  data: MeshData,
  kind: AnalysisKind,
): AnalysisOutcome {
  const started = performance.now();

  if (kind === 'curvature') {
    const curvature = computeCurvature(data);
    return curvatureToOutcome(curvature, performance.now() - started);
  }

  const curvature = computeCurvature(data);
  const bvh = (geometry as BufferGeometry & { boundsTree?: MeshBVH }).boundsTree;
  if (!bvh) throw new Error('模型尚未构建 BVH，无法测厚');

  const ray = new Ray();
  const origin = new Vector3();
  const direction = new Vector3();
  const cast: CastFn = (o, d, maxDistance) => {
    origin.set(o[0], o[1], o[2]);
    direction.set(d[0], d[1], d[2]).normalize();
    ray.origin.copy(origin);
    ray.direction.copy(direction);
    // 双面求交：内表面绕向与外表面相反，单面求交会漏掉对侧内壁
    const hit = bvh.raycastFirst(ray, DoubleSide, 0, maxDistance);
    return hit ? hit.distance : null;
  };

  const field = computeVertexThickness(data, curvature.normals, cast);
  const fields = [toField('thickness', '局部厚度', 'mm', field.values, field.valid)];

  return {
    kind,
    fields,
    ms: performance.now() - started,
    rays: field.rays,
    fallbacks: field.fallback.reduce((sum, v) => sum + (v === 1 ? 1 : 0), 0),
    filled: field.valid.reduce((sum, v) => sum + (v === 1 ? 0 : 1), 0),
  };
}

/** 把核心层曲率结果打包为引擎 AnalysisOutcome（供主线程与 Worker 路径共用） */
export function curvatureToOutcome(curvature: CurvatureResult, ms: number): AnalysisOutcome {
  const fields = [
    toField('mean-curvature', '平均曲率 H', '1/mm', curvature.mean, curvature.valid),
    toField('gaussian-curvature', '高斯曲率 K', '1/mm²', curvature.gaussian, curvature.valid),
    toField('principal-k1', '最大主曲率 k₁', '1/mm', curvature.k1, curvature.valid),
    toField('principal-k2', '最小主曲率 k₂', '1/mm', curvature.k2, curvature.valid),
  ];
  return {
    kind: 'curvature',
    fields,
    ms,
    rays: 0,
    fallbacks: 0,
    filled: curvature.valid.reduce((sum: number, v: number) => sum + (v === 1 ? 0 : 1), 0),
  };
}

/**
 * 打包成可挂到顶点上的标量场。
 *
 * 无效顶点用字段均值填充：伪彩着色器会对每个顶点查 LUT，
 * 留着不可信的原始值会在开放边界上渲染出刺眼的极值色块，
 * 而"没有读数"与"读数是均值"在图上无法区分——所以面板必须同时显示被填充的顶点数。
 */
function toField(
  name: string,
  label: string,
  unit: string,
  values: Float32Array,
  valid: Uint8Array,
): ScalarField {
  const stats = computeFieldStats(values, valid);
  const filled = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) filled[i] = valid[i] === 1 ? values[i] : stats.mean;
  return { name, label, unit, values: filled, min: stats.min, max: stats.max };
}
