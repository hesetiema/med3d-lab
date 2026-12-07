import { describe, expect, it } from 'vitest';
import {
  GL_RESOURCE_KINDS,
  installGlResourceProbe,
  type GlResourceCounts,
} from '@/engine/perf/GlResourceProbe';

/** 最小可用的假上下文：只实现被包装的方法对，返回可区分的句柄对象 */
function createFakeContext(options: { vertexArray?: boolean } = {}) {
  let seq = 0;
  const gl: Record<string, unknown> = {
    createBuffer: () => ({ id: `buffer-${++seq}` }),
    deleteBuffer: () => undefined,
    createTexture: () => ({ id: `texture-${++seq}` }),
    deleteTexture: () => undefined,
    createProgram: () => ({ id: `program-${++seq}` }),
    deleteProgram: () => undefined,
    createShader: () => ({ id: `shader-${++seq}` }),
    deleteShader: () => undefined,
    createFramebuffer: () => ({ id: `framebuffer-${++seq}` }),
    deleteFramebuffer: () => undefined,
    createRenderbuffer: () => ({ id: `renderbuffer-${++seq}` }),
    deleteRenderbuffer: () => undefined,
  };
  if (options.vertexArray !== false) {
    gl.createVertexArray = () => ({ id: `vao-${++seq}` });
    gl.deleteVertexArray = () => undefined;
  }
  return gl as Record<string, (...args: unknown[]) => unknown>;
}

function liveOf(snapshot: { live: GlResourceCounts }): GlResourceCounts {
  return snapshot.live;
}

describe('GlResourceProbe（驱动视角的 GL 对象计数）', () => {
  it('create 后存活数 +1，delete 后回落', () => {
    const gl = createFakeContext();
    const probe = installGlResourceProbe(gl);

    const buffer = gl.createBuffer();
    const texture = gl.createTexture();
    expect(liveOf(probe.snapshot()).buffer).toBe(1);
    expect(liveOf(probe.snapshot()).texture).toBe(1);

    gl.deleteBuffer(buffer);
    expect(liveOf(probe.snapshot()).buffer).toBe(0);
    expect(liveOf(probe.snapshot()).texture).toBe(1);

    gl.deleteTexture(texture);
    expect(liveOf(probe.snapshot()).texture).toBe(0);
    probe.restore();
  });

  it('累计 created − deleted 恒等于存活数', () => {
    const gl = createFakeContext();
    const probe = installGlResourceProbe(gl);

    const handles = [gl.createBuffer(), gl.createBuffer(), gl.createBuffer()];
    gl.deleteBuffer(handles[0]);
    gl.deleteBuffer(handles[1]);

    const snapshot = probe.snapshot();
    expect(snapshot.totals.buffer.created).toBe(3);
    expect(snapshot.totals.buffer.deleted).toBe(2);
    expect(snapshot.live.buffer).toBe(snapshot.totals.buffer.created - snapshot.totals.buffer.deleted);
    probe.restore();
  });

  it('重复删除同一个句柄只计一次删除，存活数不会变成负数', () => {
    const gl = createFakeContext();
    const probe = installGlResourceProbe(gl);

    const buffer = gl.createBuffer();
    gl.deleteBuffer(buffer);
    gl.deleteBuffer(buffer);
    gl.deleteBuffer(null);

    const snapshot = probe.snapshot();
    expect(snapshot.live.buffer).toBe(0);
    expect(snapshot.totals.buffer.deleted).toBe(1);
    probe.restore();
  });

  it('删除一个不是探针创建的对象不改变计数', () => {
    const gl = createFakeContext();
    const probe = installGlResourceProbe(gl);

    gl.deleteBuffer({ id: 'foreign' });
    expect(probe.snapshot().live.buffer).toBe(0);
    expect(probe.snapshot().totals.buffer.deleted).toBe(0);
    probe.restore();
  });

  it('create 返回 null（上下文丢失）时不计数', () => {
    const gl = createFakeContext();
    gl.createBuffer = () => null;
    const probe = installGlResourceProbe(gl);

    expect(gl.createBuffer()).toBeNull();
    expect(probe.snapshot().live.buffer).toBe(0);
    expect(probe.snapshot().totals.buffer.created).toBe(0);
    probe.restore();
  });

  it('restore 之后方法回到原始实现，计数清零且不再统计', () => {
    const gl = createFakeContext();
    const original = gl.createBuffer;
    const probe = installGlResourceProbe(gl);
    expect(gl.createBuffer).not.toBe(original);

    probe.restore();
    expect(gl.createBuffer).toBe(original);
    expect(probe.installed).toBe(false);

    // 还原后创建的句柄不再进入统计
    gl.createBuffer();
    expect(probe.snapshot().live.buffer).toBe(0);
  });

  it('WebGL1（没有 VAO 方法）时跳过该类，其余照常统计', () => {
    const gl = createFakeContext({ vertexArray: false });
    const probe = installGlResourceProbe(gl);

    gl.createBuffer();
    const snapshot = probe.snapshot();
    expect(snapshot.live.buffer).toBe(1);
    expect(snapshot.live.vertexArray).toBe(0);
    expect(GL_RESOURCE_KINDS).toContain('vertexArray');
    probe.restore();
  });

  it('包装后方法仍然透传参数与返回值', () => {
    const gl = createFakeContext();
    const calls: unknown[][] = [];
    gl.createBuffer = (...args: unknown[]) => {
      calls.push(args);
      return { id: 'buffer-x' };
    };
    gl.deleteBuffer = (...args: unknown[]) => {
      calls.push(args);
      return 'deleted';
    };
    const probe = installGlResourceProbe(gl);

    const handle = gl.createBuffer('a', 'b');
    expect(handle).toEqual({ id: 'buffer-x' });
    expect(gl.deleteBuffer(handle)).toBe('deleted');
    expect(calls).toEqual([['a', 'b'], [handle]]);
    probe.restore();
  });
});
