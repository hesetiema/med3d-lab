import type { MeshData } from '../types';

/**
 * 顶点法线重算（MESH-002）。
 *
 * 与 three 的 computeVertexNormals 相比多一个角度加权选项：
 * 医疗网格常含大量细长三角形，面积加权会让长条三角形主导法线，
 * 角度加权（按顶点处张角分配权重）在曲面上更平滑。
 */
export function computeNormals(mesh: MeshData, mode: 'area' | 'angle' = 'angle'): Float32Array {
  const { position, index } = mesh;
  const vertexCount = Math.floor(position.length / 3);
  const triangleCount = index ? Math.floor(index.length / 3) : Math.floor(vertexCount / 3);
  const normals = new Float32Array(vertexCount * 3);

  for (let t = 0; t < triangleCount; t++) {
    const i0 = index ? index[t * 3] : t * 3;
    const i1 = index ? index[t * 3 + 1] : t * 3 + 1;
    const i2 = index ? index[t * 3 + 2] : t * 3 + 2;
    if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) continue;

    const ax = position[i0 * 3], ay = position[i0 * 3 + 1], az = position[i0 * 3 + 2];
    const bx = position[i1 * 3], by = position[i1 * 3 + 1], bz = position[i1 * 3 + 2];
    const cx = position[i2 * 3], cy = position[i2 * 3 + 1], cz = position[i2 * 3 + 2];

    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    // 叉积长度 = 2 × 面积，直接用作面积权重
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const area2 = Math.hypot(nx, ny, nz);
    if (area2 < 1e-16) continue;

    if (mode === 'area') {
      accumulate(normals, i0, nx, ny, nz);
      accumulate(normals, i1, nx, ny, nz);
      accumulate(normals, i2, nx, ny, nz);
    } else {
      // 角度加权：每个顶点按其对边张角的弧度值分配
      const wa = angleBetween(abx, aby, abz, acx, acy, acz);
      const bcx = cx - bx, bcy = cy - by, bcz = cz - bz;
      const wb = angleBetween(-abx, -aby, -abz, bcx, bcy, bcz);
      const wc = Math.PI - wa - wb;
      accumulate(normals, i0, nx * wa, ny * wa, nz * wa);
      accumulate(normals, i1, nx * wb, ny * wb, nz * wb);
      accumulate(normals, i2, nx * wc, ny * wc, nz * wc);
    }
  }

  for (let v = 0; v < vertexCount; v++) {
    const o = v * 3;
    const len = Math.hypot(normals[o], normals[o + 1], normals[o + 2]);
    if (len > 1e-12) {
      normals[o] /= len;
      normals[o + 1] /= len;
      normals[o + 2] /= len;
    } else {
      normals[o] = 0;
      normals[o + 1] = 1;
      normals[o + 2] = 0;
    }
  }

  return normals;
}

function accumulate(target: Float32Array, vid: number, x: number, y: number, z: number): void {
  const o = vid * 3;
  target[o] += x;
  target[o + 1] += y;
  target[o + 2] += z;
}

function angleBetween(ax: number, ay: number, az: number, bx: number, by: number, bz: number): number {
  const dotv = ax * bx + ay * by + az * bz;
  const cx = ay * bz - az * by;
  const cy = az * bx - ax * bz;
  const cz = ax * by - ay * bx;
  return Math.atan2(Math.hypot(cx, cy, cz), dotv);
}
