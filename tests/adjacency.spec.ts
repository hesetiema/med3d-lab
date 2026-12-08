import { describe, expect, it } from 'vitest';
import {
  buildCsrAdjacency,
  maxPositionDiff,
  packPositionsVec4,
  unpackPositionsVec4,
} from '@/core/mesh/adjacency';
import { createBox, createFlawedBox } from '@/io/samples/procedural';

describe('CSR adjacency & GPU packing', () => {
  it('闭合立方体每个顶点的度数正确且无边界顶点', () => {
    const box = createBox(100);
    const csr = buildCsrAdjacency(box);

    expect(csr.vertexCount).toBe(8);
    expect(csr.offsets.length).toBe(9);
    // 立方体每个顶点连 3 条棱 + 部分面对角线，度数应在 3～6 之间
    for (let v = 0; v < csr.vertexCount; v++) {
      const deg = csr.offsets[v + 1] - csr.offsets[v];
      expect(deg).toBeGreaterThanOrEqual(3);
      expect(deg).toBeLessThanOrEqual(6);
      expect(csr.boundary[v]).toBe(0);
    }
  });

  it('带开放边的缺陷立方体能正确标出边界顶点', () => {
    const flawed = createFlawedBox(80);
    const csr = buildCsrAdjacency(flawed);
    const boundaryCount = csr.boundary.reduce((sum, f) => sum + f, 0);
    expect(boundaryCount).toBeGreaterThanOrEqual(4);
  });

  it('vec4 打包与解包往返无损，maxPositionDiff 计算准确', () => {
    const box = createBox(50);
    const packed = packPositionsVec4(box.position);
    expect(packed.length).toBe((box.position.length / 3) * 4);
    const unpacked = unpackPositionsVec4(packed);
    expect(maxPositionDiff(box.position, unpacked)).toBe(0);

    const shifted = new Float32Array(unpacked);
    shifted[0] += 3;
    shifted[1] += 4;
    expect(maxPositionDiff(box.position, shifted)).toBeCloseTo(5, 6);
  });
});
