/**
 * 通用几何计算 Worker：
 * 承载曲率计算、拓扑自动修复、Taubin/Laplacian 平滑、截面提取等纯 TS 算法。
 * 输出 TypedArray 通过 Transferable 零拷贝回传主线程。
 */
import { computeCurvature } from '@/core/geometry/curvature';
import { extractSection } from '@/core/geometry/section';
import { reconstructSurface, type ReconstructResult } from '@/core/imaging/reconstruct';
import type { VolumeData } from '@/core/imaging/types';
import { laplacianSmooth, taubinSmooth } from '@/core/mesh/laplacian';
import { repairMesh, type RepairOptions, type RepairResult } from '@/core/mesh/repair';
import type { PlaneLike } from '@/core/types';

export type GeometryWorkerRequest =
  | { id: number; kind: 'curvature'; position: Float32Array; index: Uint32Array | null }
  | {
      id: number;
      kind: 'repair';
      position: Float32Array;
      index: Uint32Array | null;
      options?: RepairOptions;
    }
  | {
      id: number;
      kind: 'smooth';
      position: Float32Array;
      index: Uint32Array | null;
      mode: 'laplacian' | 'taubin';
      iterations: number;
    }
  | {
      id: number;
      kind: 'section';
      position: Float32Array;
      index: Uint32Array | null;
      plane: PlaneLike;
    }
  | {
      id: number;
      kind: 'reconstruct';
      volume: VolumeData;
      isoValue: number;
      step: number;
      smoothIterations: number;
    };

export type GeometryWorkerResponse =
  | {
      id: number;
      type: 'done';
      kind: 'curvature';
      mean: Float32Array;
      gaussian: Float32Array;
      k1: Float32Array;
      k2: Float32Array;
      normals: Float32Array;
      valid: Uint8Array;
      vertexCount: number;
      ms: number;
    }
  | {
      id: number;
      type: 'done';
      kind: 'repair';
      position: Float32Array;
      index: Uint32Array;
      normal: Float32Array;
      meta: Omit<RepairResult, 'mesh'>;
    }
  | {
      id: number;
      type: 'done';
      kind: 'smooth';
      position: Float32Array;
      boundaryVertexCount: number;
      maxDisplacement: number;
    }
  | {
      id: number;
      type: 'done';
      kind: 'section';
      result: ReturnType<typeof extractSection>;
    }
  | {
      id: number;
      type: 'progress';
      ratio: number;
    }
  | {
      id: number;
      type: 'done';
      kind: 'reconstruct';
      position: Float32Array;
      index: Uint32Array;
      meta: {
        stats: ReconstructResult['stats'];
        vertexCount: number;
        triangleCount: number;
        activeCells: number;
        ms: number;
        extractMs: number;
        smoothed: boolean;
      };
    }
  | { id: number; type: 'error'; message: string };

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<GeometryWorkerRequest>) => void) | null;
  postMessage: (message: GeometryWorkerResponse, transfer?: Transferable[]) => void;
};

ctx.onmessage = async (event) => {
  const req = event.data;
  try {
    if (req.kind === 'reconstruct') {
      const res = await reconstructSurface(req.volume, {
        isoValue: req.isoValue,
        step: req.step,
        smoothIterations: req.smoothIterations,
        onProgress: (ratio) => ctx.postMessage({ id: req.id, type: 'progress', ratio }),
      });
      const outIdx = res.data.index ?? new Uint32Array(0);
      ctx.postMessage(
        {
          id: req.id,
          type: 'done',
          kind: 'reconstruct',
          position: res.data.position,
          index: outIdx,
          meta: {
            stats: res.stats,
            vertexCount: res.iso.vertexCount,
            triangleCount: res.iso.triangleCount,
            activeCells: res.iso.activeCells,
            ms: res.ms,
            extractMs: res.extractMs,
            smoothed: res.smoothed,
          },
        },
        [res.data.position.buffer, outIdx.buffer],
      );
      return;
    }

    const mesh = { position: req.position, index: req.index ?? undefined };
    if (req.kind === 'curvature') {
      const res = computeCurvature(mesh);
      ctx.postMessage(
        {
          id: req.id,
          type: 'done',
          kind: 'curvature',
          mean: res.mean,
          gaussian: res.gaussian,
          k1: res.k1,
          k2: res.k2,
          normals: res.normals,
          valid: res.valid,
          vertexCount: res.vertexCount,
          ms: res.ms,
        },
        [
          res.mean.buffer,
          res.gaussian.buffer,
          res.k1.buffer,
          res.k2.buffer,
          res.normals.buffer,
          res.valid.buffer,
        ],
      );
      return;
    }

    if (req.kind === 'repair') {
      const res = repairMesh(mesh, req.options);
      const outIdx = res.mesh.index ?? new Uint32Array(0);
      const outNorm = res.mesh.normal ?? new Float32Array(0);
      ctx.postMessage(
        {
          id: req.id,
          type: 'done',
          kind: 'repair',
          position: res.mesh.position,
          index: outIdx,
          normal: outNorm,
          meta: { report: res.report, before: res.before, after: res.after },
        },
        [res.mesh.position.buffer, outIdx.buffer, outNorm.buffer],
      );
      return;
    }

    if (req.kind === 'smooth') {
      const res =
        req.mode === 'taubin'
          ? taubinSmooth(mesh, { iterations: req.iterations, lambda: 0.5 })
          : laplacianSmooth(mesh, { iterations: req.iterations, lambda: 0.3 });
      ctx.postMessage(
        {
          id: req.id,
          type: 'done',
          kind: 'smooth',
          position: res.mesh.position,
          boundaryVertexCount: res.boundaryVertexCount,
          maxDisplacement: res.maxDisplacement,
        },
        [res.mesh.position.buffer],
      );
      return;
    }

    if (req.kind === 'section') {
      const result = extractSection(mesh, req.plane);
      ctx.postMessage({ id: req.id, type: 'done', kind: 'section', result });
    }
  } catch (error) {
    ctx.postMessage({ id: req.id, type: 'error', message: (error as Error).message });
  }
};
