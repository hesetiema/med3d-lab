import type { MeshData, PlaneLike, SectionLoop, SectionResult, SectionSegment, Vec3 } from '../types';
import { intersectTriangle } from '../math/plane';
import { anyOrthogonal, cross, distance, dot, normalize, sub } from '../math/vec3';

export interface SectionOptions {
  /** 端点焊接容差，默认按包围盒对角线自适应 */
  weldTolerance?: number;
  /** 是否抽取闭环（关闭可省一半时间，用于拖动时的快速预览） */
  buildLoops?: boolean;
}

interface WeldTable {
  ids: Map<string, number>;
  points: Vec3[];
}

/** 坐标量化后作为焊接键：保证相邻三角形的共享端点落在同一个 key 上 */
function weldKey(p: Vec3, inv: number): string {
  return `${Math.round(p[0] * inv)},${Math.round(p[1] * inv)},${Math.round(p[2] * inv)}`;
}

function bboxDiagonal(position: Float32Array): number {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < position.length; i += 3) {
    const x = position[i], y = position[i + 1], z = position[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return 0;
  return Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
}

/**
 * 提取网格与平面的交线（CLIP-002 的核心实现）。
 *
 * 步骤：三角形求交 → 端点焊接 → 邻接表串联闭环 → 周长/面积。
 * 复杂度 O(T)，T 为三角形数；一百万面量级请放到 Worker 执行。
 */
export function extractSection(
  mesh: MeshData,
  plane: PlaneLike,
  options: SectionOptions = {},
): SectionResult {
  const { position, index } = mesh;
  const triCount = index ? index.length / 3 : position.length / 9;
  const diagonal = bboxDiagonal(position);
  // 容差取对角线的 1e-7，小模型（<10mm）也不会过粗
  const eps = Math.max(diagonal * 1e-7, 1e-7);
  const weldTol = options.weldTolerance ?? Math.max(diagonal * 1e-5, 1e-5);
  const invWeld = 1 / weldTol;
  const buildLoops = options.buildLoops !== false;

  const segments: SectionSegment[] = [];
  const weld: WeldTable = { ids: new Map(), points: [] };
  const segEnds: Array<[number, number]> = [];
  // 平面正好穿过网格顶点时，同一条截面边会被上下两侧的三角形各产出一份；
  // 用无向端点对去重，否则邻接表度数变成 4，串联闭环时会走错分支。
  const emitted = new Set<string>();

  const getId = (p: Vec3): number => {
    const key = weldKey(p, invWeld);
    const existing = weld.ids.get(key);
    if (existing !== undefined) return existing;
    const id = weld.points.length;
    weld.points.push(p);
    weld.ids.set(key, id);
    return id;
  };

  const p0: Vec3 = [0, 0, 0];
  const p1: Vec3 = [0, 0, 0];
  const p2: Vec3 = [0, 0, 0];

  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index[t * 3] : t * 3;
    const i1 = index ? index[t * 3 + 1] : t * 3 + 1;
    const i2 = index ? index[t * 3 + 2] : t * 3 + 2;
    const o0 = i0 * 3, o1 = i1 * 3, o2 = i2 * 3;
    // 直接按下标写入，避免每个三角形分配临时数组
    p0[0] = position[o0]; p0[1] = position[o0 + 1]; p0[2] = position[o0 + 2];
    p1[0] = position[o1]; p1[1] = position[o1 + 1]; p1[2] = position[o1 + 2];
    p2[0] = position[o2]; p2[1] = position[o2 + 1]; p2[2] = position[o2 + 2];

    // 同侧快速剔除：绝大多数三角形在这一步被跳过，避免进入完整的求交流程
    const d0 = dot(plane.normal, p0) + plane.constant;
    const d1 = dot(plane.normal, p1) + plane.constant;
    const d2 = dot(plane.normal, p2) + plane.constant;
    if ((d0 > eps && d1 > eps && d2 > eps) || (d0 < -eps && d1 < -eps && d2 < -eps)) continue;

    const hit = intersectTriangle(plane, p0, p1, p2, eps);
    if (!hit) continue;

    const ia = getId(hit[0]);
    const ib = getId(hit[1]);
    if (ia === ib) continue;
    const dupKey = ia < ib ? `${ia},${ib}` : `${ib},${ia}`;
    if (emitted.has(dupKey)) continue;
    emitted.add(dupKey);

    segments.push({ a: hit[0], b: hit[1] });
    segEnds.push([ia, ib]);
  }

  let totalPerimeter = 0;
  for (const s of segments) totalPerimeter += distance(s.a, s.b);

  const loops = buildLoops ? assembleLoops(weld.points, segEnds, plane) : [];
  let netArea = 0;
  for (const loop of loops) netArea += loop.area;

  return {
    segments,
    loops,
    totalPerimeter,
    netArea,
    plane,
    hasOpenEnds: buildLoops ? loops.some((l) => !l.closed) : false,
  };
}

/**
 * 邻接表串联：度数=2 的连通分量构成闭环，度数≠2 处断开为开放链。
 *
 * 当某个端点度数大于 2（非流形网格，或平面正好穿过顶点），
 * 按"方向最连续"选择下一条线段，而不是取第一条未访问的，
 * 否则会把两段不同轮廓串成一个自交的折线。
 */
function assembleLoops(points: Vec3[], segEnds: Array<[number, number]>, plane: PlaneLike): SectionLoop[] {
  const adjacency = new Map<number, number[]>();
  for (let s = 0; s < segEnds.length; s++) {
    const [a, b] = segEnds[s];
    if (a === b) continue; // 退化线段，焊接后两端重合
    push(adjacency, a, s);
    push(adjacency, b, s);
  }

  const visited = new Uint8Array(segEnds.length);
  const loops: SectionLoop[] = [];

  for (let s = 0; s < segEnds.length; s++) {
    if (visited[s]) continue;

    const [startA, startB] = segEnds[s];
    visited[s] = 1;
    const path: number[] = [startA, startB];
    let currentNode = startB;
    let closed = false;

    for (;;) {
      if (currentNode === startA) {
        closed = true;
        break;
      }
      const prevNode = path[path.length - 2];
      const next = pickNextSegment(adjacency, visited, currentNode, prevNode, points, segEnds);
      if (next === -1) break;
      visited[next] = 1;
      const [a, b] = segEnds[next];
      currentNode = a === currentNode ? b : a;
      path.push(currentNode);
    }

    // 闭环时路径首尾是同一个点，去掉重复的末点交给 buildLoop 自行闭合
    if (closed && path.length > 1) path.pop();
    if (path.length < 2) continue;
    loops.push(buildLoop(path.map((id) => points[id]), closed, plane));
  }

  return loops;
}

/** 在度数 > 2 的端点处，选择与来向最接近（转角最小）的未访问线段 */
function pickNextSegment(
  adjacency: Map<number, number[]>,
  visited: Uint8Array,
  currentNode: number,
  prevNode: number,
  points: Vec3[],
  segEnds: Array<[number, number]>,
): number {
  const candidates = adjacency.get(currentNode);
  if (!candidates || candidates.length === 0) return -1;

  const incoming = normalize(sub(points[currentNode], points[prevNode]));
  const hasDirection = incoming[0] !== 0 || incoming[1] !== 0 || incoming[2] !== 0;

  let best = -1;
  let bestScore = -Infinity;
  for (const id of candidates) {
    if (visited[id]) continue;
    const [a, b] = segEnds[id];
    const other = a === currentNode ? b : a;
    const outgoing = normalize(sub(points[other], points[currentNode]));
    // 转角越小方向越连续；无方向信息时退化为取第一条
    const score = hasDirection ? dot(incoming, outgoing) : 0;
    if (score > bestScore) {
      bestScore = score;
      best = id;
    }
  }
  return best;
}

function push(map: Map<number, number[]>, key: number, value: number): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** 周长 + 平面内鞋带面积（外环正、内环负） */
function buildLoop(points: Vec3[], closed: boolean, plane: PlaneLike): SectionLoop {
  let perimeter = 0;
  for (let i = 0; i < points.length - 1; i++) perimeter += distance(points[i], points[i + 1]);
  if (closed) perimeter += distance(points[points.length - 1], points[0]);

  let area = 0;
  if (closed && points.length >= 3) {
    // 构造平面局部正交基，把点投影到 2D 后做鞋带公式
    const u = anyOrthogonal(plane.normal);
    const v = cross(plane.normal, u);
    const origin = points[0];
    let sum = 0;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      const q = points[(i + 1) % points.length];
      const pu = dot(sub(p, origin), u);
      const pv = dot(sub(p, origin), v);
      const qu = dot(sub(q, origin), u);
      const qv = dot(sub(q, origin), v);
      sum += pu * qv - qu * pv;
    }
    area = Math.abs(sum) / 2;
  }

  return { points, closed, perimeter, area };
}

/** 便于 UI 使用的平面法线联动：按欧拉角生成法线 */
export function normalFromEuler(pitchDeg: number, yawDeg: number): Vec3 {
  const p = (pitchDeg * Math.PI) / 180;
  const y = (yawDeg * Math.PI) / 180;
  return normalize([Math.sin(y) * Math.cos(p), Math.sin(p), Math.cos(y) * Math.cos(p)]);
}
