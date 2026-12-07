import { describe, expect, it } from 'vitest';
import { PerspectiveCamera, type BufferGeometry } from 'three';
import { ModelManager } from '@/engine/ModelManager';
import { createBox, createSphere } from '@/io/samples/procedural';
import type { ModelChangeEvent } from '@/engine/ModelManager';

function addBox(models: ModelManager, name = '立方体') {
  return models.add(createBox(100), {
    name,
    kind: 'phantom',
    format: 'procedural',
    source: 'sample',
    parseMs: 0,
  });
}

/** 记录几何体是否被 dispose 过 */
function trackDispose(geometry: BufferGeometry) {
  const state = { disposed: false };
  geometry.addEventListener('dispose', () => {
    state.disposed = true;
  });
  return state;
}

describe('ModelManager 资源生命周期', () => {
  it('删除模型时同步发出 removed 事件（外部引用必须在下一次渲染前解除）', () => {
    const models = new ModelManager();
    const events: ModelChangeEvent[] = [];
    const stop = models.onChange((event) => events.push(event));

    const summary = addBox(models);
    models.remove(summary.id);

    expect(events).toEqual([{ kind: 'removed', id: summary.id }]);
    expect(models.list()).toHaveLength(0);
    stop();
  });

  it('替换几何时同步发出 geometry 事件，并释放旧几何与旧 BVH', () => {
    const models = new ModelManager();
    const events: ModelChangeEvent[] = [];
    models.onChange((event) => events.push(event));

    const summary = addBox(models);
    const record = models.get(summary.id)!;
    const oldGeometry = record.geometry;
    const oldState = trackDispose(oldGeometry);

    const next = models.replaceGeometry(summary.id, createSphere(50, 16, 8));

    expect(next?.dataVersion).toBe(summary.dataVersion + 1);
    expect(events).toEqual([{ kind: 'geometry', id: summary.id }]);
    expect(oldState.disposed).toBe(true);
    expect(record.geometry).not.toBe(oldGeometry);
    expect(record.mesh.geometry).toBe(record.geometry);
    expect(record.pickMesh.geometry).toBe(record.geometry);
    expect(record.geometry.boundsTree).toBeTruthy();
  });

  it('重建 LOD 档位时，显示网格不会继续引用已 dispose 的档位几何', () => {
    const models = new ModelManager();
    const summary = addBox(models);
    const record = models.get(summary.id)!;

    // 先建一档，并把相机拉到很远，让显示网格真正切到档位上
    models.setLodLevels(summary.id, [{ ratio: 0.5, data: createBox(100) }]);
    models.setLodEnabled(summary.id, true);
    const camera = new PerspectiveCamera(42, 1, 0.5, 5000);
    camera.position.set(0, 0, 100000);
    models.updateLod(camera);

    const levelGeometry = record.mesh.geometry;
    expect(levelGeometry).not.toBe(record.geometry);
    const levelState = trackDispose(levelGeometry);

    // 重建档位：旧档位几何被 dispose，显示网格必须立刻换回全分辨率
    models.setLodLevels(summary.id, [{ ratio: 0.25, data: createBox(100) }]);

    expect(levelState.disposed).toBe(true);
    expect(record.mesh.geometry).toBe(record.geometry);
  });

  it('清空 LOD 后显示网格回到全分辨率', () => {
    const models = new ModelManager();
    const summary = addBox(models);
    const record = models.get(summary.id)!;

    models.setLodLevels(summary.id, [{ ratio: 0.5, data: createBox(100) }]);
    models.setLodEnabled(summary.id, true);
    const camera = new PerspectiveCamera(42, 1, 0.5, 5000);
    camera.position.set(0, 0, 100000);
    models.updateLod(camera);
    expect(record.mesh.geometry).not.toBe(record.geometry);

    models.clearLod(summary.id);
    expect(record.mesh.geometry).toBe(record.geometry);
    expect(models.lodSummaryOf(summary.id)?.levels).toHaveLength(1);
  });

  it('重建档位与清空档位都会发出 lod 事件', () => {
    const models = new ModelManager();
    const events: ModelChangeEvent[] = [];
    models.onChange((event) => events.push(event));

    const summary = addBox(models);
    models.setLodLevels(summary.id, [{ ratio: 0.5, data: createBox(100) }]);
    models.clearLod(summary.id);

    expect(events.map((e) => e.kind)).toEqual(['lod', 'lod']);
  });

  it('退订后不再收到事件', () => {
    const models = new ModelManager();
    const events: ModelChangeEvent[] = [];
    const stop = models.onChange((event) => events.push(event));
    stop();

    const summary = addBox(models);
    models.remove(summary.id);

    expect(events).toHaveLength(0);
  });

  it('dispose 之后不再通知已退订的监听者，也不会抛错', () => {
    const models = new ModelManager();
    const events: ModelChangeEvent[] = [];
    models.onChange((event) => events.push(event));

    addBox(models);
    models.dispose();

    expect(events.map((e) => e.kind)).toEqual(['removed']);
    expect(models.list()).toHaveLength(0);
  });
});
