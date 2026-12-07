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
import type { MeshData } from '@/core/types';
import { decimate, type DecimateOptions, type DecimateResult } from '@/core/mesh/decimate';
import type { DecimateResponse } from '@/workers/protocol';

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
