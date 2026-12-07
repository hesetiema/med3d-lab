import { Brush, Evaluator, ADDITION, INTERSECTION, SUBTRACTION } from 'three-bvh-csg';
import type { CSGOperation } from 'three-bvh-csg';
import type { MeshData } from '@/core/types';
import { validateForCSG } from '@/core/mesh/topology';
import { weldVertices } from '@/core/mesh/weld';
import { repairTJunctions } from '@/core/mesh/tjunction';
import { removeDegenerateTriangles } from '@/core/mesh/cleanup';
import { analyzeEdges } from '@/core/mesh/topology';
import { disposeGeometry, fromBufferGeometry, toBufferGeometry } from './geometry';

/**
 * 焊接容差，0.5 μm。
 *
 * 为什么不是 weldVertices 的默认 1e-4：CSG 在交线上生成的顶点带有插值误差，
 * 实测存在间距约 1e-4 mm 的顶点对，恰好落在量化桶的两侧而没被合并，
 * 结果是一批长度 1e-4 的"假开放边"。放到 5e-4 后球-盒布尔也完全闭合，
 * 再大就会开始吞掉真实的几何细节（医疗模型 mm 量级下 1 μm 仍远小于影像分辨率）。
 */
const WELD_TOLERANCE = 5e-4;

/** T-junction 判定的容差，mm */
const TJUNCTION_TOLERANCE = 1e-4;

/**
 * 网格布尔运算（GEO-003）。
 *
 * 依赖 three 与 three-bvh-csg，但**不需要 WebGL 上下文**，因此可以在 Node 里单测。
 * 这是它与 `core/**` 的分层差异：`core` 是零依赖纯算法，`boolean` 是"需要三维库但不碰渲染"。
 *
 * 输入约定：两个 MeshData 必须已经处于**同一坐标系**（世界坐标，mm）。
 * 局部坐标 + Object3D 变换的组合请先用 `core/mesh/transform` 烘进顶点。
 */

export type BooleanOperation = 'union' | 'subtract' | 'intersect';

const OPERATIONS: Record<BooleanOperation, CSGOperation> = {
  union: ADDITION,
  /** A − B：常用于"截骨"（骨 − 截骨导板）与"开窗" */
  subtract: SUBTRACTION,
  /** A ∩ B：干涉体积的直接来源 */
  intersect: INTERSECTION,
};

export interface BooleanOptions {
  /** 用于报错时区分两个输入，例如 ['骨骼', '植入物'] */
  labels?: [string, string];
}

export interface BooleanResult {
  ok: boolean;
  /** 门禁未通过或运算失败的原因；ok 为 true 时为空数组 */
  reasons: string[];
  /** 运算结果；失败时为 null */
  data: MeshData | null;
  triangles: number;
  /** 结果的开放边数量；0 表示水密。CSG 遇到极窄的碎片时可能残留少量开放边 */
  openEdges: number;
  /** 焊接合并掉的顶点数 */
  weldedVertices: number;
  /** T-junction 修复插入的顶点数；0 表示原始输出已经水密 */
  tjunctionInserted: number;
  ms: number;
}

function fail(reasons: string[], started: number): BooleanResult {
  return {
    ok: false,
    reasons,
    data: null,
    triangles: 0,
    openEdges: 0,
    weldedVertices: 0,
    tjunctionInserted: 0,
    ms: performance.now() - started,
  };
}

/**
 * 执行布尔运算。
 *
 * 前置门禁（`validateForCSG`）不是形式主义：three-bvh-csg 对输入非常敏感，
 * 非闭合、绕向不一致、含退化三角形都会产出"看起来像结果"的破碎网格。
 * 医疗场景里这种静默错误比报错危险得多——截骨面算错了但界面不报错。
 * 因此这里选择**拦截并说明原因**，而不是尽量算一个结果出来。
 *
 * 已知局限：Marching Cubes 在体数据边界被截断时重建出的网格天然不闭合，
 * 这类模型会被门禁拒绝，需要用户先做闭合处理或改用其他输入。
 */
export function booleanOperate(
  a: MeshData,
  b: MeshData,
  operation: BooleanOperation,
  options: BooleanOptions = {},
): BooleanResult {
  const started = performance.now();
  const [labelA, labelB] = options.labels ?? ['A', 'B'];

  const checkA = validateForCSG(a);
  const checkB = validateForCSG(b);
  const reasons: string[] = [];
  if (!checkA.valid) reasons.push(...checkA.reasons.map((r) => `${labelA}：${r}`));
  if (!checkB.valid) reasons.push(...checkB.reasons.map((r) => `${labelB}：${r}`));
  if (reasons.length > 0) return fail(reasons, started);

  const geometryA = toBufferGeometry(a);
  const geometryB = toBufferGeometry(b);
  const brushA = new Brush(geometryA);
  const brushB = new Brush(geometryB);
  brushA.updateMatrixWorld();
  brushB.updateMatrixWorld();

  const evaluator = new Evaluator();
  // 我们的网格没有 uv，只带 position + normal；保留 uv 会让求交阶段多算一项无用的插值
  evaluator.attributes = ['position', 'normal'];
  // 关闭分组：结果只有一个材质，分组只会让下游多一层判断
  evaluator.useGroups = false;

  let data: MeshData;
  try {
    const result = evaluator.evaluate(brushA, brushB, OPERATIONS[operation]);
    data = fromBufferGeometry(result.geometry);
    disposeGeometry(result.geometry);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    disposeGeometry(geometryA);
    disposeGeometry(geometryB);
    return fail([`布尔运算失败：${message}`], started);
  }

  brushA.disposeCacheData();
  brushB.disposeCacheData();
  disposeGeometry(geometryA);
  disposeGeometry(geometryB);

  // 后处理三步缺一不可，顺序也不能换：
  // 1) 焊接 —— CSG 按三角形逐个生成顶点，交线两侧各带一份副本，不焊接则拓扑上处处开放边；
  // 2) T-junction 修复 —— 两个面沿同一条共享边各自插入了不同的分裂点；
  // 3) 清除退化三角形 —— 第 2 步会刻意保留零面积三角形来维持闭合，它们必须留在拓扑里，
  //    但会污染面积/体积统计与非流形判定，因此在最后一步统一清掉。
  const welded = weldVertices(data, WELD_TOLERANCE);
  const repaired = repairTJunctions(welded.mesh, TJUNCTION_TOLERANCE);
  const cleaned = removeDegenerateTriangles(repaired.mesh);
  const openEdges = analyzeEdges(cleaned).openEdges;
  const triangles = cleaned.index ? Math.floor(cleaned.index.length / 3) : 0;

  return {
    ok: true,
    reasons: [],
    data: cleaned,
    triangles,
    openEdges,
    weldedVertices: welded.mergedVertices,
    tjunctionInserted: repaired.inserted,
    ms: performance.now() - started,
  };
}
