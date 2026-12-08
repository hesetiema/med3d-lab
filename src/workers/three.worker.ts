/**
 * Three.js 无 WebGL 几何 Worker：
 * 承载布尔 CSG 运算、完整干涉分析、穿透深度计算、以及 STL/OBJ/PLY 解析与焊接。
 * 与主线程之间只传 TypedArray / ArrayBuffer 与纯对象。
 */
import { booleanOperate, type BooleanOperation, type BooleanResult } from '@/boolean/csg';
import {
  analyzeInterference,
  computePenetrationDepth,
  type InterferenceResult,
  type PenetrationDepthResult,
} from '@/boolean/interference';
import { parseMeshBuffer, type MeshFormat, type ParsedMesh } from '@/io/loaders/createLoader';

export type ThreeWorkerRequest =
  | {
      id: number;
      kind: 'boolean';
      aPos: Float32Array;
      aIdx: Uint32Array | null;
      bPos: Float32Array;
      bIdx: Uint32Array | null;
      operation: BooleanOperation;
      labels: [string, string];
    }
  | {
      id: number;
      kind: 'interference';
      aPos: Float32Array;
      aIdx: Uint32Array | null;
      bPos: Float32Array;
      bIdx: Uint32Array | null;
      labels: [string, string];
    }
  | {
      id: number;
      kind: 'penetration';
      targetPos: Float32Array;
      targetIdx: Uint32Array | null;
      refPos: Float32Array;
      refIdx: Uint32Array | null;
    }
  | {
      id: number;
      kind: 'parseMesh';
      format: MeshFormat;
      payload: ArrayBuffer | string;
    };

export type ThreeWorkerResponse =
  | { id: number; type: 'done'; kind: 'boolean'; outcome: BooleanResult }
  | { id: number; type: 'done'; kind: 'interference'; result: InterferenceResult }
  | { id: number; type: 'done'; kind: 'penetration'; result: PenetrationDepthResult }
  | { id: number; type: 'done'; kind: 'parseMesh'; parsed: ParsedMesh }
  | { id: number; type: 'error'; message: string };

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<ThreeWorkerRequest>) => void) | null;
  postMessage: (message: ThreeWorkerResponse, transfer?: Transferable[]) => void;
};

ctx.onmessage = (event) => {
  const req = event.data;
  try {
    if (req.kind === 'boolean') {
      const outcome = booleanOperate(
        { position: req.aPos, index: req.aIdx ?? undefined },
        { position: req.bPos, index: req.bIdx ?? undefined },
        req.operation,
        { labels: req.labels },
      );
      const transfer: Transferable[] = [];
      if (outcome.data) {
        transfer.push(outcome.data.position.buffer);
        if (outcome.data.index) transfer.push(outcome.data.index.buffer);
      }
      ctx.postMessage({ id: req.id, type: 'done', kind: 'boolean', outcome }, transfer);
      return;
    }

    if (req.kind === 'interference') {
      const result = analyzeInterference(
        { position: req.aPos, index: req.aIdx ?? undefined },
        { position: req.bPos, index: req.bIdx ?? undefined },
        { labels: req.labels },
      );
      ctx.postMessage({ id: req.id, type: 'done', kind: 'interference', result });
      return;
    }

    if (req.kind === 'penetration') {
      const result = computePenetrationDepth(
        { position: req.targetPos, index: req.targetIdx ?? undefined },
        { position: req.refPos, index: req.refIdx ?? undefined },
      );
      ctx.postMessage(
        { id: req.id, type: 'done', kind: 'penetration', result },
        [result.depths.buffer],
      );
      return;
    }

    if (req.kind === 'parseMesh') {
      const parsed = parseMeshBuffer(req.format, req.payload);
      const transfer: Transferable[] = [parsed.data.position.buffer];
      if (parsed.data.index) transfer.push(parsed.data.index.buffer);
      ctx.postMessage({ id: req.id, type: 'done', kind: 'parseMesh', parsed }, transfer);
    }
  } catch (error) {
    ctx.postMessage({ id: req.id, type: 'error', message: (error as Error).message });
  }
};
