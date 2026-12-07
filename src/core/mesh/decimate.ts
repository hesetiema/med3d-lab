/**
 * QEM 网格减面（Garland & Heckbert 1997）。
 *
 * 为什么不用 three 的 SimplifyModifier：它每次塌缩都要重算全网格邻接，
 * 十万面级模型要几十秒；而"处理前后对比"需要在交互时间内反复简化。
 *
 * 实现要点：
 * - 二次误差度量决定塌缩顺序，而不是按边长排序——最短边往往落在曲率大处，
 *   先塌它会把骨脊磨平；
 * - 惰性堆 + 版本号：每次塌缩只重推受影响顶点的边，过期条目出堆时按版本丢弃，
 *   避免"从堆中间删除"这种没有高效实现的操作；
 * - 三道守卫：共享面数（1 或 2）、链接条件、法线翻转/零面积，宁可少塌一条边，
 *   也不产出非流形网格——下游的截面提取与布尔运算都依赖流形输入。
 *
 * 输出索引化 `MeshData`（顶点已压实、无孤立点），法线交给下游重算。
 */
import type { MeshData } from '../types';
import { weldVertices } from './weld';

export interface DecimateOptions {
  /** 保留比例 0.02～0.99；与 targetTriangles 二选一，后者优先 */
  ratio?: number;
  /** 目标三角面数 */
  targetTriangles?: number;
  /** 是否禁止塌缩边界边（默认 true，避免开放模型的边界被吃掉） */
  preserveBoundary?: boolean;
  /** 允许的法线最大偏转角（度），默认 60 */
  maxNormalFlipDeg?: number;
  /**
   * 特征边保护阈值（度），默认 60：两侧面法线夹角超过该值的边不塌缩，
   * 否则骨脊、骨皮质断端这些锐利结构会被磨圆。设为 180 可关闭。
   */
  featureAngleDeg?: number;
  /** 进度回调（0～1），每几千次塌缩调用一次 */
  onProgress?: (ratio: number) => void;
}

export interface DecimateResult {
  data: MeshData;
  before: { vertices: number; triangles: number };
  after: { vertices: number; triangles: number };
  collapses: number;
  /** 最后一次被接受的塌缩误差，用于判断简化是否已经伤到形状 */
  maxError: number;
  ms: number;
}

/** 对称 4×4 二次型压成 10 个数：a² ab ac ad b² bc bd c² cd d² */
const Q = 10;
/** 单线程内复用，避免每条边都分配临时数组 */
const SCRATCH_Q = new Float64Array(Q);
const SCRATCH_POS = new Float64Array(3);
const NORMAL_A = new Float64Array(3);
const NORMAL_B = new Float64Array(3);

export function decimate(input: MeshData, options: DecimateOptions = {}): DecimateResult {
  const started = performance.now();
  const maxFlipCos = Math.cos(((options.maxNormalFlipDeg ?? 60) * Math.PI) / 180);
  const featureCos = Math.cos(((options.featureAngleDeg ?? 60) * Math.PI) / 180);
  const preserveBoundary = options.preserveBoundary ?? true;

  // 非索引网格先焊接：三角汤里每条边都"唯一"，直接跑 QEM 一条也塌不了
  const source = input.index ? input : weldVertices(input, 1e-5).mesh;

  const verts = source.position.length / 3;
  const faces = (source.index?.length ?? 0) / 3;
  if (verts === 0 || faces === 0) {
    return {
      data: source,
      before: { vertices: verts, triangles: faces },
      after: { vertices: verts, triangles: faces },
      collapses: 0,
      maxError: 0,
      ms: 0,
    };
  }

  const target = Math.max(
    4,
    Math.min(
      faces - 1,
      options.targetTriangles ?? Math.floor(faces * clamp(options.ratio ?? 0.5, 0.02, 0.99)),
    ),
  );

  const px = new Float64Array(verts);
  const py = new Float64Array(verts);
  const pz = new Float64Array(verts);
  for (let i = 0; i < verts; i++) {
    px[i] = source.position[i * 3];
    py[i] = source.position[i * 3 + 1];
    pz[i] = source.position[i * 3 + 2];
  }

  const tris = new Int32Array(faces * 3);
  for (let i = 0; i < faces * 3; i++) tris[i] = source.index![i];

  const faceAlive = new Uint8Array(faces).fill(1);
  const vertAlive = new Uint8Array(verts).fill(1);
  const vertFaces: number[][] = Array.from({ length: verts }, () => []);
  for (let f = 0; f < faces; f++) {
    vertFaces[tris[f * 3]].push(f);
    vertFaces[tris[f * 3 + 1]].push(f);
    vertFaces[tris[f * 3 + 2]].push(f);
  }

  const vertVersion = new Int32Array(verts);
  const quadrics = new Float64Array(verts * Q);
  accumulateQuadrics(px, py, pz, tris, faces, quadrics);

  const heap = new EdgeHeap(Math.max(1024, faces * 4));
  const seen = new Set<number>();
  for (let f = 0; f < faces; f++) {
    for (let e = 0; e < 3; e++) {
      const a = tris[f * 3 + e];
      const b = tris[f * 3 + ((e + 1) % 3)];
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const key = lo * verts + hi;
      if (seen.has(key)) continue;
      seen.add(key);
      pushEdge(heap, lo, hi, quadrics, vertVersion, px, py, pz);
    }
  }
  seen.clear();

  // 链接条件用的标记数组：每次检查换代，避免反复 new Set 造成的 GC 抖动
  const mark = new Int32Array(verts);
  let stamp = 0;

  let aliveFaces = faces;
  let collapses = 0;
  let maxError = 0;

  while (aliveFaces > target) {
    const entry = heap.pop();
    if (!entry) break;
    const { a, b, va, vb, cost } = entry;

    if (a === b || !vertAlive[a] || !vertAlive[b]) continue;
    if (vertVersion[a] !== va || vertVersion[b] !== vb) continue;

    const shared = sharedFaceCount(a, b, vertFaces, faceAlive, tris);
    if (shared === 0 || shared > 2) continue;
    if (preserveBoundary && shared !== 2) continue;
    // 特征边保护：两侧面夹角过大说明这里是一条棱（骨脊、断端、植入物边缘），
    // 塌掉它会把锐利结构磨圆——这是医疗模型减面最容易被一眼看出的失真
    if (shared === 2 && featureCos > -1 && isFeatureEdge(a, b, tris, vertFaces, faceAlive, px, py, pz, featureCos)) {
      continue;
    }

    // 链接条件：公共邻居数必须等于共享面数，否则会把两片不该相连的曲面缝在一起
    stamp += 1;
    for (const f of vertFaces[a]) {
      if (!faceAlive[f]) continue;
      mark[tris[f * 3]] = stamp;
      mark[tris[f * 3 + 1]] = stamp;
      mark[tris[f * 3 + 2]] = stamp;
    }
    let common = 0;
    for (const f of vertFaces[b]) {
      if (!faceAlive[f]) continue;
      for (let e = 0; e < 3; e++) {
        const v = tris[f * 3 + e];
        if (v !== a && v !== b && mark[v] === stamp) {
          mark[v] = -stamp; // 同一邻居只计一次
          common += 1;
        }
      }
    }
    if (common !== shared) continue;

    // 目标位置：解 A·v = -b；奇异（近平面/单面）时在端点与中点里取误差最小者
    sumQuadric(a, b, quadrics, SCRATCH_Q);
    if (!solveOptimal(SCRATCH_Q, SCRATCH_POS)) {
      pickBestOfCandidates(SCRATCH_Q, px, py, pz, a, b, SCRATCH_POS);
    }

    if (!normalSafe(a, b, SCRATCH_POS, px, py, pz, tris, vertFaces, faceAlive, maxFlipCos)) continue;

    const removed = collapse(a, b, SCRATCH_POS, px, py, pz, tris, vertFaces, faceAlive, vertAlive, quadrics, vertVersion);
    aliveFaces -= removed;
    collapses += 1;
    if (cost > maxError) maxError = cost;
    if ((collapses & 0x7ff) === 0) {
      options.onProgress?.((faces - aliveFaces) / Math.max(1, faces - target));
    }

    // 只重推与新顶点 a 相连的边；b 已死，与它相关的边自然失效
    for (const f of vertFaces[a]) {
      if (!faceAlive[f]) continue;
      for (let e = 0; e < 3; e++) {
        const v1 = tris[f * 3 + e];
        const v2 = tris[f * 3 + ((e + 1) % 3)];
        const lo = v1 < v2 ? v1 : v2;
        const hi = v1 < v2 ? v2 : v1;
        pushEdge(heap, lo, hi, quadrics, vertVersion, px, py, pz);
      }
    }
  }

  const compacted = compact(px, py, pz, tris, faceAlive, verts, faces);
  return {
    data: compacted,
    before: { vertices: verts, triangles: faces },
    after: {
      vertices: compacted.position.length / 3,
      triangles: (compacted.index?.length ?? 0) / 3,
    },
    collapses,
    maxError,
    ms: performance.now() - started,
  };
}

/* ---------- 内部实现 ---------- */

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function accumulateQuadrics(
  px: Float64Array,
  py: Float64Array,
  pz: Float64Array,
  tris: Int32Array,
  faces: number,
  quadrics: Float64Array,
): void {
  for (let f = 0; f < faces; f++) {
    const ia = tris[f * 3];
    const ib = tris[f * 3 + 1];
    const ic = tris[f * 3 + 2];
    const abx = px[ib] - px[ia];
    const aby = py[ib] - py[ia];
    const abz = pz[ib] - pz[ia];
    const acx = px[ic] - px[ia];
    const acy = py[ic] - py[ia];
    const acz = pz[ic] - pz[ia];
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-12) continue; // 退化三角形不贡献约束
    nx /= len;
    ny /= len;
    nz /= len;
    const d = -(nx * px[ia] + ny * py[ia] + nz * pz[ia]);
    // 面积加权：大表面对形状的约束更强，避免平坦区域先被压掉
    const w = len * 0.5;
    const q0 = nx * nx;
    const q1 = nx * ny;
    const q2 = nx * nz;
    const q3 = nx * d;
    const q4 = ny * ny;
    const q5 = ny * nz;
    const q6 = ny * d;
    const q7 = nz * nz;
    const q8 = nz * d;
    const q9 = d * d;
    for (let v = 0; v < 3; v++) {
      const base = tris[f * 3 + v] * Q;
      quadrics[base] += q0 * w;
      quadrics[base + 1] += q1 * w;
      quadrics[base + 2] += q2 * w;
      quadrics[base + 3] += q3 * w;
      quadrics[base + 4] += q4 * w;
      quadrics[base + 5] += q5 * w;
      quadrics[base + 6] += q6 * w;
      quadrics[base + 7] += q7 * w;
      quadrics[base + 8] += q8 * w;
      quadrics[base + 9] += q9 * w;
    }
  }
}

function sumQuadric(a: number, b: number, quadrics: Float64Array, out: Float64Array): void {
  const ba = a * Q;
  const bb = b * Q;
  for (let i = 0; i < Q; i++) out[i] = quadrics[ba + i] + quadrics[bb + i];
}

function quadricCost(q: Float64Array, x: number, y: number, z: number): number {
  return (
    q[0] * x * x +
    2 * q[1] * x * y +
    2 * q[2] * x * z +
    2 * q[3] * x +
    q[4] * y * y +
    2 * q[5] * y * z +
    2 * q[6] * y +
    q[7] * z * z +
    2 * q[8] * z +
    q[9]
  );
}

/** 解 3×3 方程组求误差最小点；矩阵奇异时返回 false，交给候选点回退 */
function solveOptimal(q: Float64Array, out: Float64Array): boolean {
  const a11 = q[0];
  const a12 = q[1];
  const a13 = q[2];
  const a22 = q[4];
  const a23 = q[5];
  const a33 = q[7];
  const b1 = -q[3];
  const b2 = -q[6];
  const b3 = -q[8];

  const det =
    a11 * (a22 * a33 - a23 * a23) - a12 * (a12 * a33 - a23 * a13) + a13 * (a12 * a23 - a22 * a13);
  const scale = Math.max(Math.abs(a11), Math.abs(a22), Math.abs(a33), 1);
  if (Math.abs(det) < 1e-9 * scale * scale * scale) return false;

  const inv = 1 / det;
  out[0] = (b1 * (a22 * a33 - a23 * a23) - a12 * (b2 * a33 - a23 * b3) + a13 * (b2 * a23 - a22 * b3)) * inv;
  out[1] = (a11 * (b2 * a33 - a23 * b3) - b1 * (a12 * a33 - a23 * a13) + a13 * (a12 * b3 - b2 * a13)) * inv;
  out[2] = (a11 * (a22 * b3 - b2 * a23) - a12 * (a12 * b3 - b2 * a13) + b1 * (a12 * a23 - a22 * a13)) * inv;
  return true;
}

function pickBestOfCandidates(
  q: Float64Array,
  px: Float64Array,
  py: Float64Array,
  pz: Float64Array,
  a: number,
  b: number,
  out: Float64Array,
): void {
  let best = quadricCost(q, px[a], py[a], pz[a]);
  out[0] = px[a];
  out[1] = py[a];
  out[2] = pz[a];

  const bx = px[b];
  const by = py[b];
  const bz = pz[b];
  let cost = quadricCost(q, bx, by, bz);
  if (cost < best) {
    best = cost;
    out[0] = bx;
    out[1] = by;
    out[2] = bz;
  }

  const mx = (px[a] + bx) / 2;
  const my = (py[a] + by) / 2;
  const mz = (pz[a] + bz) / 2;
  cost = quadricCost(q, mx, my, mz);
  if (cost < best) {
    out[0] = mx;
    out[1] = my;
    out[2] = mz;
  }
}

function sharedFaceCount(
  a: number,
  b: number,
  vertFaces: number[][],
  faceAlive: Uint8Array,
  tris: Int32Array,
): number {
  let count = 0;
  for (const f of vertFaces[a]) {
    if (!faceAlive[f]) continue;
    if (tris[f * 3] === b || tris[f * 3 + 1] === b || tris[f * 3 + 2] === b) count += 1;
  }
  return count;
}

/** 两条共享面法线夹角超过阈值 → 这是一条特征边 */
function isFeatureEdge(
  a: number,
  b: number,
  tris: Int32Array,
  vertFaces: number[][],
  faceAlive: Uint8Array,
  px: Float64Array,
  py: Float64Array,
  pz: Float64Array,
  cosLimit: number,
): boolean {
  let first = -1;
  let second = -1;
  for (const f of vertFaces[a]) {
    if (!faceAlive[f]) continue;
    if (tris[f * 3] === b || tris[f * 3 + 1] === b || tris[f * 3 + 2] === b) {
      if (first < 0) first = f;
      else {
        second = f;
        break;
      }
    }
  }
  if (first < 0 || second < 0) return false;

  if (!faceNormalAt(first, tris, px, py, pz, NORMAL_A)) return false;
  if (!faceNormalAt(second, tris, px, py, pz, NORMAL_B)) return false;
  const dot =
    NORMAL_A[0] * NORMAL_B[0] + NORMAL_A[1] * NORMAL_B[1] + NORMAL_A[2] * NORMAL_B[2];
  return dot < cosLimit;
}

function faceNormalAt(
  f: number,
  tris: Int32Array,
  px: Float64Array,
  py: Float64Array,
  pz: Float64Array,
  out: Float64Array,
): boolean {
  const i0 = tris[f * 3];
  const i1 = tris[f * 3 + 1];
  const i2 = tris[f * 3 + 2];
  const ux = px[i1] - px[i0];
  const uy = py[i1] - py[i0];
  const uz = pz[i1] - pz[i0];
  const vx = px[i2] - px[i0];
  const vy = py[i2] - py[i0];
  const vz = pz[i2] - pz[i0];
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-12) return false;
  out[0] = nx / len;
  out[1] = ny / len;
  out[2] = nz / len;
  return true;
}

function normalSafe(
  a: number,
  b: number,
  pos: Float64Array,
  px: Float64Array,
  py: Float64Array,
  pz: Float64Array,
  tris: Int32Array,
  vertFaces: number[][],
  faceAlive: Uint8Array,
  maxFlipCos: number,
): boolean {
  const check = (f: number): boolean => {
    const i0 = tris[f * 3];
    const i1 = tris[f * 3 + 1];
    const i2 = tris[f * 3 + 2];
    const hasA = i0 === a || i1 === a || i2 === a;
    const hasB = i0 === b || i1 === b || i2 === b;
    if (hasA && hasB) return true; // 该面会因索引重复被丢弃，不必检查

    // 新旧法线都用标量直接算，避免每个面分配数组——这一步在十万面级模型上要跑几百万次
    const ox = px[i0];
    const oy = py[i0];
    const oz = pz[i0];
    const oldUx = px[i1] - ox;
    const oldUy = py[i1] - oy;
    const oldUz = pz[i1] - oz;
    const oldVx = px[i2] - ox;
    const oldVy = py[i2] - oy;
    const oldVz = pz[i2] - oz;

    const k0 = i0 === a || i0 === b;
    const k1 = i1 === a || i1 === b;
    const k2 = i2 === a || i2 === b;
    const nx0 = k0 ? pos[0] : px[i0];
    const ny0 = k0 ? pos[1] : py[i0];
    const nz0 = k0 ? pos[2] : pz[i0];
    const nx1 = k1 ? pos[0] : px[i1];
    const ny1 = k1 ? pos[1] : py[i1];
    const nz1 = k1 ? pos[2] : pz[i1];
    const nx2 = k2 ? pos[0] : px[i2];
    const ny2 = k2 ? pos[1] : py[i2];
    const nz2 = k2 ? pos[2] : pz[i2];

    const newUx = nx1 - nx0;
    const newUy = ny1 - ny0;
    const newUz = nz1 - nz0;
    const newVx = nx2 - nx0;
    const newVy = ny2 - ny0;
    const newVz = nz2 - nz0;

    let ax = oldUy * oldVz - oldUz * oldVy;
    let ay = oldUz * oldVx - oldUx * oldVz;
    let az = oldUx * oldVy - oldUy * oldVx;
    const oldLen = Math.hypot(ax, ay, az);

    let bx = newUy * newVz - newUz * newVy;
    let by = newUz * newVx - newUx * newVz;
    let bz = newUx * newVy - newUy * newVx;
    const newLen = Math.hypot(bx, by, bz);

    if (oldLen < 1e-12 || newLen < 1e-12) return false;
    ax /= oldLen;
    ay /= oldLen;
    az /= oldLen;
    bx /= newLen;
    by /= newLen;
    bz /= newLen;
    return ax * bx + ay * by + az * bz >= maxFlipCos;
  };

  for (const f of vertFaces[a]) if (faceAlive[f] && !check(f)) return false;
  for (const f of vertFaces[b]) if (faceAlive[f] && !check(f)) return false;
  return true;
}

function collapse(
  a: number,
  b: number,
  pos: Float64Array,
  px: Float64Array,
  py: Float64Array,
  pz: Float64Array,
  tris: Int32Array,
  vertFaces: number[][],
  faceAlive: Uint8Array,
  vertAlive: Uint8Array,
  quadrics: Float64Array,
  vertVersion: Int32Array,
): number {
  let removed = 0;
  const listA = vertFaces[a];

  // 先压实 a 的邻接表：被删掉的面会一直留在表里，
  // 不清掉的话后续每一次链接条件检查都要为这些死面付代价（复杂度会随塌缩次数累积）
  let write = 0;
  for (let i = 0; i < listA.length; i++) {
    if (faceAlive[listA[i]]) listA[write++] = listA[i];
  }
  listA.length = write;

  for (const f of vertFaces[b]) {
    if (!faceAlive[f]) continue;
    for (let e = 0; e < 3; e++) {
      if (tris[f * 3 + e] === b) tris[f * 3 + e] = a;
    }
    const i0 = tris[f * 3];
    const i1 = tris[f * 3 + 1];
    const i2 = tris[f * 3 + 2];
    if (i0 === i1 || i1 === i2 || i0 === i2) {
      faceAlive[f] = 0;
      removed += 1;
    } else {
      listA.push(f);
    }
  }
  vertFaces[b] = [];
  vertAlive[b] = 0;

  px[a] = pos[0];
  py[a] = pos[1];
  pz[a] = pos[2];

  const ba = a * Q;
  const bb = b * Q;
  for (let i = 0; i < Q; i++) quadrics[ba + i] += quadrics[bb + i];

  // 位置与二次型都变了：版本递增让此前推入的边全部失效，避免用旧代价决策
  vertVersion[a] += 1;
  vertVersion[b] += 1;
  return removed;
}

function compact(
  px: Float64Array,
  py: Float64Array,
  pz: Float64Array,
  tris: Int32Array,
  faceAlive: Uint8Array,
  verts: number,
  faces: number,
): MeshData {
  const remap = new Int32Array(verts).fill(-1);
  const position: number[] = [];
  const index: number[] = [];

  for (let f = 0; f < faces; f++) {
    if (!faceAlive[f]) continue;
    for (let e = 0; e < 3; e++) {
      const v = tris[f * 3 + e];
      let mapped = remap[v];
      if (mapped < 0) {
        mapped = position.length / 3;
        remap[v] = mapped;
        position.push(px[v], py[v], pz[v]);
      }
      index.push(mapped);
    }
  }

  return { position: new Float32Array(position), index: new Uint32Array(index) };
}

function pushEdge(
  heap: EdgeHeap,
  a: number,
  b: number,
  quadrics: Float64Array,
  vertVersion: Int32Array,
  px: Float64Array,
  py: Float64Array,
  pz: Float64Array,
): void {
  if (a === b) return;
  // 边界判定留到出堆时做：这里每次塌缩要推十几条边，
  // 逐条扫描邻接表会让整体复杂度从 O(E log E) 退化成 O(E·deg)
  sumQuadric(a, b, quadrics, SCRATCH_Q);
  let cost: number;
  if (solveOptimal(SCRATCH_Q, SCRATCH_POS)) {
    cost = quadricCost(SCRATCH_Q, SCRATCH_POS[0], SCRATCH_POS[1], SCRATCH_POS[2]);
  } else {
    pickBestOfCandidates(SCRATCH_Q, px, py, pz, a, b, SCRATCH_POS);
    cost = quadricCost(SCRATCH_Q, SCRATCH_POS[0], SCRATCH_POS[1], SCRATCH_POS[2]);
  }
  heap.push(Number.isFinite(cost) ? cost : Number.MAX_VALUE, a, b, vertVersion[a], vertVersion[b]);
}

/** 二叉最小堆，惰性删除：出堆后用版本号判断条目是否还有效 */
class EdgeHeap {
  private cost: Float64Array;
  private a: Int32Array;
  private b: Int32Array;
  private va: Int32Array;
  private vb: Int32Array;
  private size = 0;

  constructor(capacity: number) {
    this.cost = new Float64Array(capacity);
    this.a = new Int32Array(capacity);
    this.b = new Int32Array(capacity);
    this.va = new Int32Array(capacity);
    this.vb = new Int32Array(capacity);
  }

  push(cost: number, a: number, b: number, va: number, vb: number): void {
    if (this.size === this.cost.length) this.grow();
    let i = this.size;
    this.cost[i] = cost;
    this.a[i] = a;
    this.b[i] = b;
    this.va[i] = va;
    this.vb[i] = vb;
    this.size += 1;

    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.cost[parent] <= this.cost[i]) break;
      this.swap(parent, i);
      i = parent;
    }
  }

  pop(): { cost: number; a: number; b: number; va: number; vb: number } | null {
    if (this.size === 0) return null;
    const top = { cost: this.cost[0], a: this.a[0], b: this.b[0], va: this.va[0], vb: this.vb[0] };
    this.size -= 1;
    if (this.size > 0) {
      this.cost[0] = this.cost[this.size];
      this.a[0] = this.a[this.size];
      this.b[0] = this.b[this.size];
      this.va[0] = this.va[this.size];
      this.vb[0] = this.vb[this.size];
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < this.size && this.cost[left] < this.cost[smallest]) smallest = left;
        if (right < this.size && this.cost[right] < this.cost[smallest]) smallest = right;
        if (smallest === i) break;
        this.swap(i, smallest);
        i = smallest;
      }
    }
    return top;
  }

  private grow(): void {
    const next = this.cost.length * 2;
    const cost = new Float64Array(next);
    cost.set(this.cost);
    const a = new Int32Array(next);
    a.set(this.a);
    const b = new Int32Array(next);
    b.set(this.b);
    const va = new Int32Array(next);
    va.set(this.va);
    const vb = new Int32Array(next);
    vb.set(this.vb);
    this.cost = cost;
    this.a = a;
    this.b = b;
    this.va = va;
    this.vb = vb;
  }

  private swap(i: number, j: number): void {
    const c = this.cost[i];
    this.cost[i] = this.cost[j];
    this.cost[j] = c;
    const ai = this.a[i];
    this.a[i] = this.a[j];
    this.a[j] = ai;
    const bi = this.b[i];
    this.b[i] = this.b[j];
    this.b[j] = bi;
    const vai = this.va[i];
    this.va[i] = this.va[j];
    this.va[j] = vai;
    const vbi = this.vb[i];
    this.vb[i] = this.vb[j];
    this.vb[j] = vbi;
  }
}
