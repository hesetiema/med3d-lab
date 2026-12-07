/**
 * Marching Cubes 等值面提取（Lorensen & Cline, 1987）。
 *
 * 与 vtk.js 的 `vtkImageMarchingCubes` 对应：输入规则体数据 + 阈值，输出三角网格。
 * 这里不依赖 three，输出坐标是 LPS 毫米，由 `reconstruct.ts` 再换到 Y-up 世界系。
 *
 * 三个工程上的选择：
 * 1. **索引化输出**：同一条棱上的顶点只生成一次（用全局棱 ID 做哈希），
 *    相比"每个三角形独立顶点"省一半内存，也让后续平滑能直接复用拓扑。
 * 2. **可降采样**：`step > 1` 时按体素步长跳采，处理 700 万体素不必等十几秒，
 *    代价是细节丢失，因此 UI 上把档位明确标成"精细/标准/快速"。
 * 3. **分片让出主线程**：按 z 层分批，每批结束 await 一次，配合进度回调。
 */
import type { VolumeData } from './types';
import { TRI_TABLE } from './mcTables';
import { voxelToLps } from './volume';

export interface IsoSurfaceOptions {
  /** 阈值，单位与体素值一致（CT 为 HU） */
  isoValue: number;
  /** 采样步长，1 = 逐体素；>1 时降采样 */
  step?: number;
}

export interface IsoSurfaceResult {
  /** 顶点位置，LPS 毫米，xyz 连续存放 */
  position: Float32Array;
  /** 三角形索引 */
  index: Uint32Array;
  vertexCount: number;
  triangleCount: number;
  /** 有等值面穿过的体素单元数，用于说明"表面有多稀疏" */
  activeCells: number;
}

/** 角点相对体素单元的偏移，与 TRI_TABLE 的编号约定一致 */
const CORNER_OFFSET: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 0],
  [1, 0, 0],
  [1, 1, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 0, 1],
  [1, 1, 1],
  [0, 1, 1],
];

/** 12 条棱的两个端点角点编号；顺序与 TRI_TABLE 一致 */
const EDGE_CORNERS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 0],
  [4, 5],
  [5, 6],
  [6, 7],
  [7, 4],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];

class GrowFloat {
  data: Float32Array;
  length = 0;

  constructor(capacity = 8192) {
    this.data = new Float32Array(capacity);
  }

  private ensure(extra: number): void {
    if (this.length + extra <= this.data.length) return;
    let next = this.data.length * 2;
    while (next < this.length + extra) next *= 2;
    const grown = new Float32Array(next);
    grown.set(this.data.subarray(0, this.length));
    this.data = grown;
  }

  push3(a: number, b: number, c: number): void {
    this.ensure(3);
    const d = this.data;
    d[this.length] = a;
    d[this.length + 1] = b;
    d[this.length + 2] = c;
    this.length += 3;
  }
}

class GrowInt {
  data: Uint32Array;
  length = 0;

  constructor(capacity = 16384) {
    this.data = new Uint32Array(capacity);
  }

  private ensure(extra: number): void {
    if (this.length + extra <= this.data.length) return;
    let next = this.data.length * 2;
    while (next < this.length + extra) next *= 2;
    const grown = new Uint32Array(next);
    grown.set(this.data.subarray(0, this.length));
    this.data = grown;
  }

  push(v: number): void {
    this.ensure(1);
    this.data[this.length++] = v;
  }
}

class IsoSurfaceBuilder {
  private readonly vol: VolumeData;
  private readonly iso: number;
  private readonly step: number;
  private readonly grid: [number, number, number];
  private readonly verts = new GrowFloat();
  private readonly tris = new GrowInt();
  private readonly edgeMap = new Map<number, number>();
  private readonly cornerMap = new Map<number, number>();
  private activeCells = 0;

  constructor(vol: VolumeData, options: IsoSurfaceOptions) {
    this.vol = vol;
    this.iso = options.isoValue;
    this.step = Math.max(1, Math.floor(options.step ?? 1));
    this.grid = [
      Math.floor((vol.dims[0] - 1) / this.step) + 1,
      Math.floor((vol.dims[1] - 1) / this.step) + 1,
      Math.floor((vol.dims[2] - 1) / this.step) + 1,
    ];
  }

  get layerCount(): number {
    return Math.max(0, this.grid[2] - 1);
  }

  /** 处理第 gk 层（即 gk 与 gk+1 之间的体素单元） */
  processLayer(gk: number): void {
    const { grid, step, iso, vol } = this;
    const [gx, gy] = grid;
    const nx = vol.dims[0];
    const ny = vol.dims[1];
    const data = vol.data;
    const values = new Float32Array(8);

    for (let gj = 0; gj < gy - 1; gj++) {
      for (let gi = 0; gi < gx - 1; gi++) {
        // 8 个角点的体素下标
        let cubeindex = 0;
        for (let c = 0; c < 8; c++) {
          const off = CORNER_OFFSET[c];
          const i = (gi + off[0]) * step;
          const j = (gj + off[1]) * step;
          const k = (gk + off[2]) * step;
          const v = data[(k * ny + j) * nx + i];
          values[c] = v;
          if (v < iso) cubeindex |= 1 << c;
        }
        if (cubeindex === 0 || cubeindex === 255) continue;
        this.activeCells += 1;

        const base = cubeindex * 16;
        for (let t = base; TRI_TABLE[t] !== -1; t += 3) {
          this.tris.push(this.edgeVertex(values, gi, gj, gk, TRI_TABLE[t]));
          this.tris.push(this.edgeVertex(values, gi, gj, gk, TRI_TABLE[t + 1]));
          this.tris.push(this.edgeVertex(values, gi, gj, gk, TRI_TABLE[t + 2]));
        }
      }
    }
  }

  /**
   * 取（或惰性创建）棱上的插值顶点。
   * 棱 ID = 全局网格棱编号 * 3 + 轴向，保证相邻单元共享同一条棱时命中同一顶点。
   */
  private edgeVertex(
    values: Float32Array,
    gi: number,
    gj: number,
    gk: number,
    edge: number,
  ): number {
    const [ca, cb] = EDGE_CORNERS[edge];
    const oa = CORNER_OFFSET[ca];
    const ob = CORNER_OFFSET[cb];

    // 棱沿哪个轴？取两点不同的分量
    const axis = oa[0] !== ob[0] ? 0 : oa[1] !== ob[1] ? 1 : 2;
    // 以较小端点为基准，便于相邻单元算出同一个 ID
    const bi = gi + Math.min(oa[0], ob[0]);
    const bj = gj + Math.min(oa[1], ob[1]);
    const bk = gk + Math.min(oa[2], ob[2]);

    const va = values[ca];
    const vb = values[cb];
    const denom = vb - va;
    let t = Math.abs(denom) < 1e-9 ? 0.5 : (this.iso - va) / denom;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;

    // 插值参数落在端点上，说明该角点的值恰好等于阈值——整数 HU 下极常见。
    // 这时所有经过这个角点的棱都会退化成同一个位置，若仍按"棱"建顶点，
    // 会得到一批位置相同但索引不同的顶点，网格在拓扑上是开口的、体积也算不出来。
    // 因此把这类顶点收敛为"角点顶点"，让输出保持流形。
    if (t <= 1e-6 || t >= 1 - 1e-6) {
      const cornerOffset = t <= 1e-6 ? oa : ob;
      return this.cornerVertex(gi + cornerOffset[0], gj + cornerOffset[1], gk + cornerOffset[2]);
    }

    const [gx, gy] = this.grid;
    const key = ((bk * gy + bj) * gx + bi) * 3 + axis;
    const hit = this.edgeMap.get(key);
    if (hit !== undefined) return hit;

    const step = this.step;
    const i = (bi + (axis === 0 ? t : 0)) * step;
    const j = (bj + (axis === 1 ? t : 0)) * step;
    const k = (bk + (axis === 2 ? t : 0)) * step;
    const p = voxelToLps(this.vol, i, j, k);

    const id = this.verts.length / 3;
    this.verts.push3(p[0], p[1], p[2]);
    this.edgeMap.set(key, id);
    return id;
  }

  /** 落在体素角点上的顶点，按网格坐标去重 */
  private cornerVertex(ci: number, cj: number, ck: number): number {
    const [gx, gy] = this.grid;
    const key = (ck * gy + cj) * gx + ci;
    const hit = this.cornerMap.get(key);
    if (hit !== undefined) return hit;

    const p = voxelToLps(this.vol, ci * this.step, cj * this.step, ck * this.step);
    const id = this.verts.length / 3;
    this.verts.push3(p[0], p[1], p[2]);
    this.cornerMap.set(key, id);
    return id;
  }

  finish(): IsoSurfaceResult {
    return {
      position: this.verts.data.subarray(0, this.verts.length).slice(),
      index: this.tris.data.subarray(0, this.tris.length).slice(),
      vertexCount: this.verts.length / 3,
      triangleCount: this.tris.length / 3,
      activeCells: this.activeCells,
    };
  }
}

export function extractIsoSurface(vol: VolumeData, options: IsoSurfaceOptions): IsoSurfaceResult {
  const builder = new IsoSurfaceBuilder(vol, options);
  for (let gk = 0; gk < builder.layerCount; gk++) builder.processLayer(gk);
  return builder.finish();
}

/**
 * 分片执行版本：每处理若干层让出一次事件循环，让进度条能刷新、按钮能响应。
 * 真正的多线程版本（Web Worker）留给 PERF-002，这里的 API 形状与之一致，
 * 迁移时只需把 builder 挪进 worker，调用方不用改。
 */
export async function extractIsoSurfaceAsync(
  vol: VolumeData,
  options: IsoSurfaceOptions,
  onProgress?: (ratio: number, triangleCount: number) => void,
): Promise<IsoSurfaceResult> {
  const builder = new IsoSurfaceBuilder(vol, options);
  const total = builder.layerCount;
  const chunk = Math.max(1, Math.round(8 / Math.max(1, options.step ?? 1)));

  for (let gk = 0; gk < total; gk++) {
    builder.processLayer(gk);
    if ((gk + 1) % chunk === 0 || gk === total - 1) {
      onProgress?.((gk + 1) / total, 0);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  const result = builder.finish();
  onProgress?.(1, result.triangleCount);
  return result;
}
