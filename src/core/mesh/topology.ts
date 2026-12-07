import type { MeshData } from '../types';

export interface EdgeReport {
  openEdges: number;
  nonManifoldEdges: number;
  /** 有向边重复，说明相邻三角形绕向相反，法线不一致 */
  inconsistentEdges: number;
}

/**
 * 边的拓扑统计。
 *
 * 只用"有向边"做一次扫描即可同时得到三类问题：
 * - 某条有向边出现超过 1 次 → 绕向不一致
 * - 反向边缺失 → 开放边
 * - 一对顶点间有向边总数超过 2 → 非流形
 */
export function analyzeEdges(mesh: MeshData): EdgeReport {
  const { position, index } = mesh;
  const vertexCount = Math.floor(position.length / 3);
  const triangleCount = index ? Math.floor(index.length / 3) : Math.floor(vertexCount / 3);
  const stride = Math.max(vertexCount, 1);

  const directed = new Map<number, number>();
  let openEdges = 0;
  let nonManifoldEdges = 0;
  let inconsistentEdges = 0;

  const key = (a: number, b: number) => a * stride + b;

  const bump = (a: number, b: number) => {
    const k = key(a, b);
    directed.set(k, (directed.get(k) ?? 0) + 1);
  };

  for (let t = 0; t < triangleCount; t++) {
    const i0 = index ? index[t * 3] : t * 3;
    const i1 = index ? index[t * 3 + 1] : t * 3 + 1;
    const i2 = index ? index[t * 3 + 2] : t * 3 + 2;
    bump(i0, i1);
    bump(i1, i2);
    bump(i2, i0);
  }

  const seen = new Set<number>();
  for (const [k, count] of directed) {
    if (count > 1) inconsistentEdges += count - 1;
    const a = Math.floor(k / stride);
    const b = k % stride;
    const pairKey = Math.min(a, b) * stride + Math.max(a, b);
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);

    const forward = count;
    const backward = directed.get(key(b, a)) ?? 0;
    const total = forward + backward;
    if (total === 1) openEdges++;
    else if (total > 2) nonManifoldEdges++;
  }

  return { openEdges, nonManifoldEdges, inconsistentEdges };
}

export interface CSGValidation {
  valid: boolean;
  reasons: string[];
}

/**
 * 布尔运算前置校验（GEO-003）。
 *
 * three-bvh-csg 对输入非常敏感：非闭合、绕向不一致、含退化三角形都会
 * 产出破碎结果。与其让用户"点了才失败"，不如在这里拦截并给出具体原因。
 */
export function validateForCSG(mesh: MeshData): CSGValidation {
  const reasons: string[] = [];
  const { position, index } = mesh;

  if (position.length === 0) {
    reasons.push('网格为空');
    return { valid: false, reasons };
  }

  if (!index || index.length === 0) {
    reasons.push('网格缺少索引，请先执行索引化或顶点焊接');
    return { valid: false, reasons };
  }

  const report = analyzeEdges(mesh);
  if (report.openEdges > 0) reasons.push(`存在 ${report.openEdges} 条开放边，网格未闭合`);
  if (report.nonManifoldEdges > 0) reasons.push(`存在 ${report.nonManifoldEdges} 条非流形边`);
  if (report.inconsistentEdges > 0) reasons.push(`存在 ${report.inconsistentEdges} 条绕向不一致的边`);

  return { valid: reasons.length === 0, reasons };
}
