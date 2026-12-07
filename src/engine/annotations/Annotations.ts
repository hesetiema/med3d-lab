import {
  BufferAttribute,
  BufferGeometry,
  Group,
  Line,
  LineBasicMaterial,
  Mesh,
  MeshBasicMaterial,
  SphereGeometry,
} from 'three';
import { CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import type { Annotation } from '../types';
import type { Vec3 } from '@/core/types';

const ACCENT = 0xffc857;
const LINE_COLOR = 0x37e0c8;

/**
 * 测量与标记的渲染层（MEAS-002 / MEAS-003）。
 *
 * 采用"每次重建"策略：注释数量是个位数量级，重建比维护增量 diff 更可靠。
 * 所有几何/材质在重建前显式 dispose，避免反复测量导致的显存累积。
 */
export class Annotations {
  readonly group = new Group();
  private owned: Array<{ dispose: () => void }> = [];

  constructor() {
    this.group.name = 'annotations';
  }

  sync(items: Annotation[], pending: Vec3[]): void {
    this.clear();

    for (const item of items) {
      if (item.kind === 'marker') {
        const p = item.points[0];
        if (!p) continue;
        this.addBullet(p, ACCENT);
        this.addLabel(p, item.label, 'marker');
      } else if (item.kind === 'distance' && item.points.length >= 2) {
        const [a, b] = item.points;
        this.addSegment(a, b);
        this.addBullet(a, LINE_COLOR);
        this.addBullet(b, LINE_COLOR);
        const mid: Vec3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
        this.addLabel(mid, `${(item.value ?? 0).toFixed(2)} mm`, 'measure');
      } else if (item.kind === 'angle' && item.points.length >= 3) {
        const [a, v, c] = item.points;
        this.addSegment(v, a);
        this.addSegment(v, c);
        this.addBullet(v, ACCENT);
        this.addLabel(v, `${(item.value ?? 0).toFixed(1)}°`, 'measure');
      }
    }

    for (const p of pending) this.addBullet(p, ACCENT, 0.85);
  }

  private addBullet(p: Vec3, color: number, scale = 1): void {
    const geometry = new SphereGeometry(1.1 * scale, 14, 10);
    const material = new MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.95 });
    const mesh = new Mesh(geometry, material);
    mesh.position.set(p[0], p[1], p[2]);
    mesh.renderOrder = 20;
    mesh.frustumCulled = false;
    this.group.add(mesh);
    this.owned.push(geometry, material);
  }

  private addSegment(a: Vec3, b: Vec3): void {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      'position',
      new BufferAttribute(new Float32Array([a[0], a[1], a[2], b[0], b[1], b[2]]), 3),
    );
    const material = new LineBasicMaterial({ color: LINE_COLOR, depthTest: false, transparent: true });
    const line = new Line(geometry, material);
    line.renderOrder = 19;
    line.frustumCulled = false;
    this.group.add(line);
    this.owned.push(geometry, material);
  }

  private addLabel(p: Vec3, text: string, variant: 'measure' | 'marker'): void {
    const div = document.createElement('div');
    div.className = `anno-label anno-label--${variant}`;
    div.textContent = text;
    const label = new CSS2DObject(div);
    label.position.set(p[0], p[1], p[2]);
    this.group.add(label);
    this.owned.push({
      dispose: () => {
        label.removeFromParent();
        div.remove();
      },
    });
  }

  private clear(): void {
    for (const child of [...this.group.children]) this.group.remove(child);
    for (const item of this.owned) item.dispose();
    this.owned = [];
  }

  dispose(): void {
    this.clear();
  }
}
