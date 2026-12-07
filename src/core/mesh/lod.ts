/**
 * LOD 档位选择的纯逻辑部分（不依赖 three，可在 Node 里单测）。
 *
 * 档位按"相机到包围球表面的距离 / 包围球半径"这个无量纲比值切换，
 * 而不是直接用绝对距离：同一个 100 mm 的模型与一个 2 mm 的螺钉，
 * 用同一套绝对阈值必然一个永远不降档、一个永远在最低档。
 *
 * 阈值取 8 / 16 的依据：相机 fov 为 42°，模型在屏幕上占满高度时
 * 距离约为 r / sin(21°) ≈ 2.8 r；距离超过 8 r 时模型在屏幕上已经小于 1/3，
 * 顶点数减少到一半在视觉上基本不可分辨。
 */
export interface LodLevelSpec {
  /** 保留的三角面比例，1 表示原始网格 */
  ratio: number;
  /** 实际三角面数（减面结果由守卫约束，通常略高于 ratio × 原始面数） */
  triangles: number;
}

export const LOD_DISTANCE_STEPS = [8, 16] as const;

/**
 * 计算相机到包围球表面的距离与半径的比值。
 *
 * 相机在包围球内部时比值为 0（最近距离），保证"凑近看细节"永远是最高档。
 */
export function lodDistanceRatio(distanceToCenter: number, radius: number): number {
  if (!(radius > 0)) return 0;
  return Math.max(0, distanceToCenter - radius) / radius;
}

/**
 * 选出应当显示的档位下标。
 *
 * @param ratio 相机距离比值（见 lodDistanceRatio）
 * @param levels 档位数组，必须按面数从多到少排列（levels[0] 为原始网格）
 * @param steps 各档位的切换阈值，长度应比 levels 少 1；缺省用 LOD_DISTANCE_STEPS
 * @returns 档位下标；levels 为空时返回 -1
 */
export function selectLodLevel(
  ratio: number,
  levels: readonly LodLevelSpec[],
  steps: readonly number[] = LOD_DISTANCE_STEPS,
): number {
  if (levels.length === 0) return -1;
  if (levels.length === 1) return 0;
  for (let i = 0; i < levels.length - 1; i++) {
    const threshold = steps[Math.min(i, steps.length - 1)];
    if (ratio < threshold) return i;
  }
  return levels.length - 1;
}

/**
 * 档位切换加滞回，避免相机在阈值附近轻微晃动时来回切档（每次切换都要换绑定几何）。
 *
 * @param current 当前档位
 * @param ratio 当前距离比值
 */
export function selectLodLevelWithHysteresis(
  current: number,
  ratio: number,
  levels: readonly LodLevelSpec[],
  steps: readonly number[] = LOD_DISTANCE_STEPS,
  hysteresis = 0.12,
): number {
  if (levels.length === 0) return -1;
  const target = selectLodLevel(ratio, levels, steps);
  if (target === current || current < 0 || current >= levels.length) return target;

  // 向更粗糙的档位切换需要"明显超过"阈值；向更精细的档位切换需要"明显低于"阈值
  const boundary = current < target ? steps[Math.min(current, steps.length - 1)] : steps[Math.min(target, steps.length - 1)];
  const delta = (ratio - boundary) / Math.max(boundary, 1e-6);
  if (current < target) return delta > hysteresis ? target : current;
  return delta < -hysteresis ? target : current;
}

/** 生成默认档位规格：原始网格 + 50% + 25% */
export function defaultLodRatios(): number[] {
  return [1, 0.5, 0.25];
}
