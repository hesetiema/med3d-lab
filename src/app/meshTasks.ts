/**
 * 重型网格任务的主线程封装。
 *
 * 目前只有减面：50 万面需要数秒，必须离开主线程。接口保持 Promise + 进度回调，
 * UI 不需要感知下面是不是 Worker。
 *
 * 降级策略：Worker 不可用（或被环境禁用）时退回同步计算。宁可卡一下，
 * 也不要让功能凭空消失——但会在返回值里标出来，便于 UI 如实提示。
 */
import DecimateWorker from '@/workers/decimate.worker?worker';
import GeometryWorker from '@/workers/geometry.worker?worker';
import ThreeWorker from '@/workers/three.worker?worker';
import type { MeshData, PlaneLike } from '@/core/types';
import { decimate, type DecimateOptions, type DecimateResult } from '@/core/mesh/decimate';
import { computeCurvature, type CurvatureResult } from '@/core/geometry/curvature';
import { extractSection } from '@/core/geometry/section';
import {
  reconstructSurface,
  type ReconstructOptions,
  type ReconstructResult,
} from '@/core/imaging/reconstruct';
import type { VolumeData } from '@/core/imaging/types';
import { laplacianSmooth, taubinSmooth, type LaplacianResult } from '@/core/mesh/laplacian';
import { repairMesh, type RepairOptions, type RepairResult } from '@/core/mesh/repair';
import { booleanOperate, type BooleanOperation, type BooleanResult } from '@/boolean/csg';
import {
  analyzeInterference,
  computePenetrationDepth,
  type InterferenceResult,
  type PenetrationDepthResult,
} from '@/boolean/interference';
import {
  detectFormat,
  MeshLoadError,
  parseMeshFile,
  type ParsedMesh,
} from '@/io/loaders/createLoader';
import type { DecimateResponse } from '@/workers/protocol';
import type { GeometryWorkerRequest, GeometryWorkerResponse } from '@/workers/geometry.worker';
import type { ThreeWorkerRequest, ThreeWorkerResponse } from '@/workers/three.worker';

interface PendingTask {
  resolve: (result: DecimateResult) => void;
  reject: (error: Error) => void;
  onProgress?: (ratio: number) => void;
}

let worker: Worker | null = null;
let workerBroken = false;
let sequence = 0;
const pending = new Map<number, PendingTask>();

function ensureWorker(): Worker | null {
  if (worker) return worker;
  if (workerBroken) return null;
  try {
    const created = new DecimateWorker();
    created.onmessage = (event: MessageEvent<DecimateResponse>) => {
      const message = event.data;
      const task = pending.get(message.id);
      if (!task) return;

      if (message.type === 'progress') {
        task.onProgress?.(message.ratio);
        return;
      }
      pending.delete(message.id);
      if (message.type === 'error') {
        task.reject(new Error(message.message));
        return;
      }
      task.resolve({
        data: { position: message.position, index: message.index },
        ...message.meta,
      });
    };
    created.onerror = () => {
      // Worker 整体失效：让所有等待中的任务改用同步路径，而不是永远挂住
      workerBroken = true;
      worker = null;
      const waiting = Array.from(pending.values());
      pending.clear();
      for (const task of waiting) task.reject(new Error('Worker 不可用'));
    };
    worker = created;
    return worker;
  } catch {
    workerBroken = true;
    return null;
  }
}

/** 任务实际执行位置：让 UI 能如实标注，而不是假装永远是 Worker */
export type TaskMode = 'worker' | 'sync';

/**
 * 减面。优先在 Worker 中执行；Worker 失效时同步重试一次。
 *
 * @param forceSync 强制走主线程。**只给性能基准用**——它存在的意义是当对照组，
 *                  用来量化"如果这件事不放 Worker，界面会冻多久"。生产路径不会传。
 */
export async function decimateMesh(
  data: MeshData,
  options: DecimateOptions,
  onProgress?: (ratio: number) => void,
  forceSync = false,
): Promise<DecimateResult & { mode: TaskMode }> {
  const target = forceSync ? null : ensureWorker();
  if (!target) {
    return { ...decimate(data, { ...options, onProgress }), mode: 'sync' };
  }

  try {
    return { ...(await runInWorker(target, data, options, onProgress)), mode: 'worker' };
  } catch (error) {
    if (workerBroken) return { ...decimate(data, { ...options, onProgress }), mode: 'sync' };
    throw error;
  }
}

function runInWorker(
  target: Worker,
  data: MeshData,
  options: DecimateOptions,
  onProgress?: (ratio: number) => void,
): Promise<DecimateResult> {
  sequence += 1;
  const id = sequence;
  return new Promise<DecimateResult>((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    try {
      target.postMessage({
        id,
        position: data.position,
        index: data.index ?? null,
        options: {
          ratio: options.ratio,
          targetTriangles: options.targetTriangles,
          preserveBoundary: options.preserveBoundary,
          maxNormalFlipDeg: options.maxNormalFlipDeg,
        },
      });
    } catch (error) {
      pending.delete(id);
      reject(error as Error);
    }
  });
}

let geoWorker: Worker | null = null;
let geoBroken = false;
let geoSeq = 0;
const geoPending = new Map<
  number,
  {
    resolve: (res: GeometryWorkerResponse) => void;
    reject: (err: Error) => void;
    onProgress?: (ratio: number) => void;
  }
>();

function ensureGeoWorker(): Worker | null {
  if (geoWorker) return geoWorker;
  if (geoBroken) return null;
  try {
    const created = new GeometryWorker();
    created.onmessage = (event: MessageEvent<GeometryWorkerResponse>) => {
      const msg = event.data;
      const task = geoPending.get(msg.id);
      if (!task) return;
      if (msg.type === 'progress') {
        task.onProgress?.(msg.ratio);
        return;
      }
      geoPending.delete(msg.id);
      if (msg.type === 'error') {
        task.reject(new Error(msg.message));
      } else {
        task.resolve(msg);
      }
    };
    created.onerror = () => {
      geoBroken = true;
      geoWorker = null;
      const waiting = Array.from(geoPending.values());
      geoPending.clear();
      for (const t of waiting) t.reject(new Error('几何 Worker 不可用'));
    };
    geoWorker = created;
    return geoWorker;
  } catch {
    geoBroken = true;
    return null;
  }
}

type GeoPayload = GeometryWorkerRequest extends infer R
  ? R extends GeometryWorkerRequest
    ? Omit<R, 'id'>
    : never
  : never;

function runGeoWorker(
  reqWithoutId: GeoPayload,
  onProgress?: (ratio: number) => void,
): Promise<GeometryWorkerResponse> {
  const target = ensureGeoWorker();
  if (!target) return Promise.reject(new Error('几何 Worker 不可用'));
  geoSeq += 1;
  const id = geoSeq;
  return new Promise((resolve, reject) => {
    geoPending.set(id, { resolve, reject, onProgress });
    try {
      target.postMessage({ ...reqWithoutId, id } as GeometryWorkerRequest);
    } catch (error) {
      geoPending.delete(id);
      reject(error as Error);
    }
  });
}

export async function curvatureAsync(data: MeshData): Promise<CurvatureResult & { mode: TaskMode }> {
  try {
    const res = await runGeoWorker({
      kind: 'curvature',
      position: data.position,
      index: data.index ?? null,
    });
    if (res.type === 'done' && res.kind === 'curvature') {
      return {
        mean: res.mean,
        gaussian: res.gaussian,
        k1: res.k1,
        k2: res.k2,
        normals: res.normals,
        valid: res.valid,
        vertexCount: res.vertexCount,
        ms: res.ms,
        mode: 'worker',
      };
    }
  } catch {
    // Worker 失败时自动回退同步执行
  }
  return { ...computeCurvature(data), mode: 'sync' };
}

export async function repairMeshAsync(
  data: MeshData,
  options?: RepairOptions,
): Promise<RepairResult & { mode: TaskMode }> {
  try {
    const res = await runGeoWorker({
      kind: 'repair',
      position: data.position,
      index: data.index ?? null,
      options,
    });
    if (res.type === 'done' && res.kind === 'repair') {
      return {
        mesh: { position: res.position, index: res.index, normal: res.normal },
        ...res.meta,
        mode: 'worker',
      };
    }
  } catch {
    // 回退同步执行
  }
  return { ...repairMesh(data, options), mode: 'sync' };
}

export async function smoothMeshAsync(
  data: MeshData,
  mode: 'laplacian' | 'taubin',
  iterations = 5,
): Promise<LaplacianResult & { execMode: TaskMode }> {
  try {
    const res = await runGeoWorker({
      kind: 'smooth',
      position: data.position,
      index: data.index ?? null,
      mode,
      iterations,
    });
    if (res.type === 'done' && res.kind === 'smooth') {
      return {
        mesh: { ...data, position: res.position },
        boundaryVertexCount: res.boundaryVertexCount,
        maxDisplacement: res.maxDisplacement,
        execMode: 'worker',
      };
    }
  } catch {
    // 回退同步执行
  }
  const syncRes =
    mode === 'taubin'
      ? taubinSmooth(data, { iterations, lambda: 0.5 })
      : laplacianSmooth(data, { iterations, lambda: 0.3 });
  return { ...syncRes, execMode: 'sync' };
}

export async function extractSectionAsync(
  data: MeshData,
  plane: PlaneLike,
): Promise<ReturnType<typeof extractSection>> {
  try {
    const res = await runGeoWorker({
      kind: 'section',
      position: data.position,
      index: data.index ?? null,
      plane,
    });
    if (res.type === 'done' && res.kind === 'section') {
      return res.result;
    }
  } catch {
    // 回退同步执行
  }
  return extractSection(data, plane);
}

export async function reconstructSurfaceAsync(
  vol: VolumeData,
  options: ReconstructOptions,
): Promise<ReconstructResult & { mode: TaskMode }> {
  try {
    const res = await runGeoWorker(
      {
        kind: 'reconstruct',
        volume: vol,
        isoValue: options.isoValue,
        step: options.step ?? 1,
        smoothIterations: options.smoothIterations ?? 0,
      },
      options.onProgress,
    );
    if (res.type === 'done' && res.kind === 'reconstruct') {
      return {
        data: { position: res.position, index: res.index },
        stats: res.meta.stats,
        iso: {
          position: res.position,
          index: res.index,
          vertexCount: res.meta.vertexCount,
          triangleCount: res.meta.triangleCount,
          activeCells: res.meta.activeCells,
        },
        ms: res.meta.ms,
        extractMs: res.meta.extractMs,
        smoothed: res.meta.smoothed,
        mode: 'worker',
      };
    }
  } catch {
    // 回退同步/分片路径
  }
  return { ...(await reconstructSurface(vol, options)), mode: 'sync' };
}

// ---- Three.js 无 WebGL Worker（布尔 / 干涉 / 穿透深度 / 文件解析） ----

let threeWorker: Worker | null = null;
let threeBroken = false;
let threeSeq = 0;
const threePending = new Map<
  number,
  { resolve: (res: ThreeWorkerResponse) => void; reject: (err: Error) => void }
>();

function ensureThreeWorker(): Worker | null {
  if (threeWorker) return threeWorker;
  if (threeBroken) return null;
  try {
    const created = new ThreeWorker();
    created.onmessage = (event: MessageEvent<ThreeWorkerResponse>) => {
      const msg = event.data;
      const task = threePending.get(msg.id);
      if (!task) return;
      threePending.delete(msg.id);
      if (msg.type === 'error') task.reject(new Error(msg.message));
      else task.resolve(msg);
    };
    created.onerror = () => {
      threeBroken = true;
      threeWorker = null;
      const waiting = Array.from(threePending.values());
      threePending.clear();
      for (const t of waiting) t.reject(new Error('Three Worker 不可用'));
    };
    threeWorker = created;
    return threeWorker;
  } catch {
    threeBroken = true;
    return null;
  }
}

type ThreePayload = ThreeWorkerRequest extends infer R
  ? R extends ThreeWorkerRequest
    ? Omit<R, 'id'>
    : never
  : never;

function runThreeWorker(
  reqWithoutId: ThreePayload,
  transfer: Transferable[] = [],
): Promise<ThreeWorkerResponse> {
  const target = ensureThreeWorker();
  if (!target) return Promise.reject(new Error('Three Worker 不可用'));
  threeSeq += 1;
  const id = threeSeq;
  return new Promise((resolve, reject) => {
    threePending.set(id, { resolve, reject });
    try {
      target.postMessage({ ...reqWithoutId, id } as ThreeWorkerRequest, transfer);
    } catch (error) {
      threePending.delete(id);
      reject(error as Error);
    }
  });
}

export async function booleanOperateAsync(
  a: MeshData,
  b: MeshData,
  operation: BooleanOperation,
  labels: [string, string],
): Promise<BooleanResult> {
  try {
    const res = await runThreeWorker({
      kind: 'boolean',
      aPos: a.position,
      aIdx: a.index ?? null,
      bPos: b.position,
      bIdx: b.index ?? null,
      operation,
      labels,
    });
    if (res.type === 'done' && res.kind === 'boolean') return res.outcome;
  } catch {
    // 回退同步
  }
  return booleanOperate(a, b, operation, { labels });
}

export async function analyzeInterferenceAsync(
  a: MeshData,
  b: MeshData,
  labels: [string, string],
): Promise<InterferenceResult> {
  try {
    const res = await runThreeWorker({
      kind: 'interference',
      aPos: a.position,
      aIdx: a.index ?? null,
      bPos: b.position,
      bIdx: b.index ?? null,
      labels,
    });
    if (res.type === 'done' && res.kind === 'interference') return res.result;
  } catch {
    // 回退同步
  }
  return analyzeInterference(a, b, { labels });
}

export async function computePenetrationDepthAsync(
  target: MeshData,
  reference: MeshData,
): Promise<PenetrationDepthResult> {
  try {
    const res = await runThreeWorker({
      kind: 'penetration',
      targetPos: target.position,
      targetIdx: target.index ?? null,
      refPos: reference.position,
      refIdx: reference.index ?? null,
    });
    if (res.type === 'done' && res.kind === 'penetration') return res.result;
  } catch {
    // 回退同步
  }
  return computePenetrationDepth(target, reference);
}

export async function parseMeshFileAsync(file: File): Promise<ParsedMesh> {
  const format = detectFormat(file.name);
  if (!format) {
    throw new MeshLoadError(`不支持的文件类型：${file.name}（仅支持 STL / OBJ / PLY）`);
  }
  if (file.size === 0) {
    throw new MeshLoadError('文件内容为空');
  }

  try {
    if (format === 'obj') {
      const text = await file.text();
      const res = await runThreeWorker({ kind: 'parseMesh', format, payload: text });
      if (res.type === 'done' && res.kind === 'parseMesh') return res.parsed;
    } else {
      const buffer = await file.arrayBuffer();
      const res = await runThreeWorker({ kind: 'parseMesh', format, payload: buffer }, [buffer]);
      if (res.type === 'done' && res.kind === 'parseMesh') return res.parsed;
    }
  } catch (error) {
    if (error instanceof MeshLoadError) throw error;
    // 若 Worker 不可用则回退主线程解析（注意：若 buffer 已 transfer，file.arrayBuffer() 会重新读取）
  }
  return parseMeshFile(file);
}
