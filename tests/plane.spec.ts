import { describe, expect, it } from 'vitest';
import { fromNormalAndPoint, fromThreePoints, intersectTriangle, signedDistance } from '@/core/math/plane';
import type { Vec3 } from '@/core/types';

const Y0 = fromNormalAndPoint([0, 1, 0], [0, 0, 0]);

describe('plane', () => {
  it('由法线与点构造平面，constant 满足 n·p + c = 0', () => {
    const p = fromNormalAndPoint([0, 2, 0], [0, 5, 0]);
    expect(p.normal).toEqual([0, 1, 0]);
    expect(signedDistance(p, [0, 5, 0])).toBeCloseTo(0, 12);
    expect(signedDistance(p, [0, 7, 0])).toBeCloseTo(2, 12);
    expect(signedDistance(p, [0, 1, 0])).toBeCloseTo(-4, 12);
  });

  it('三点共线时返回 null', () => {
    const a: Vec3 = [0, 0, 0];
    const b: Vec3 = [1, 1, 1];
    const c: Vec3 = [2, 2, 2];
    expect(fromThreePoints(a, b, c)).toBeNull();
  });

  it('三角形与平面相交得到一条线段', () => {
    const hit = intersectTriangle(Y0, [-1, -1, 0], [1, -1, 0], [0, 1, 0]);
    expect(hit).not.toBeNull();
    const [a, b] = hit!;
    // 交点应落在 y=0 上
    expect(a[1]).toBeCloseTo(0, 9);
    expect(b[1]).toBeCloseTo(0, 9);
  });

  it('三角形整体在一侧时不返回线段', () => {
    expect(intersectTriangle(Y0, [0, 1, 0], [1, 1, 0], [0, 2, 0])).toBeNull();
  });

  it('三角形共面时不返回线段（避免零长度碎片）', () => {
    expect(intersectTriangle(Y0, [0, 0, 0], [1, 0, 0], [0, 0, 1])).toBeNull();
  });
});
