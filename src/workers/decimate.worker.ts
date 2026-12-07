/**
 * 减面 Worker。
 *
 * 50 万面的 QEM 需要数秒，放在主线程会让整个界面冻结（连进度条都刷不出来）。
 * 这里只做一件事：收网格 → 调 `core/mesh/decimate` → 回传结果，算法本身
 * 与单测共用同一份实现，不存在"Worker 里另写一套"的问题。
 */
import { decimate } from '@/core/mesh/decimate';
import type { DecimateRequest, DecimateResponse } from './protocol';

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<DecimateRequest>) => void) | null;
  postMessage: (message: DecimateResponse, transfer?: Transferable[]) => void;
};

ctx.onmessage = (event) => {
  const { id, position, index, options } = event.data;
  try {
    const result = decimate(
      { position, index: index ?? undefined },
      {
        ...options,
        onProgress: (ratio) => ctx.postMessage({ id, type: 'progress', ratio }),
      },
    );
    const { data, ...meta } = result;
    const outIndex = data.index ?? new Uint32Array(0);
    ctx.postMessage(
      { id, type: 'done', position: data.position, index: outIndex, meta },
      [data.position.buffer, outIndex.buffer],
    );
  } catch (error) {
    ctx.postMessage({ id, type: 'error', message: (error as Error).message });
  }
};
