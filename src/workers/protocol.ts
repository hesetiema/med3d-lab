/**
 * 主线程 ↔ Worker 的消息契约。
 *
 * 只传 TypedArray 与普通对象：Worker 里不能出现 three 对象，主线程也不需要知道
 * 算法细节——这与 `core/**` 零 three 依赖的约束是同一条边界。
 */
import type { DecimateResult } from '@/core/mesh/decimate';

export interface DecimateRequest {
  id: number;
  position: Float32Array;
  index: Uint32Array | null;
  options: {
    ratio?: number;
    targetTriangles?: number;
    preserveBoundary?: boolean;
    maxNormalFlipDeg?: number;
  };
}

/** 结果主体：TypedArray 走 transfer，元数据走结构化克隆 */
export type DecimateMeta = Omit<DecimateResult, 'data'>;

export type DecimateResponse =
  | { id: number; type: 'progress'; ratio: number }
  | { id: number; type: 'done'; position: Float32Array; index: Uint32Array; meta: DecimateMeta }
  | { id: number; type: 'error'; message: string };
