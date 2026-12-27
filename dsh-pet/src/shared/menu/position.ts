/**
 * 面板落点几何：决定级联子菜单摆在父面板的哪一侧，保证不与任何已展开面板重叠。
 * 纯函数，不碰 DOM；调用方只负责读矩形与写样式。
 * @module dsh-pet/src/shared/menu/position
 */

/** 面板矩形（只需定位用到的边）。 */
export interface PanelBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** {@link pickPanelPosition} 的入参。 */
export interface PanelPositionInput {
  /** 待摆放面板的尺寸。 */
  panel: { w: number; h: number };
  /** 触发它的菜单项。 */
  item: { left: number; right: number; top: number };
  /** 它所属的那一层面板：子面板平级挂载，只有 DOM 父节点能给出正确的层。 */
  parent: { left: number; right: number; top: number };
  /** 其它已展开面板的矩形：新面板不得与其中任何一个相交。 */
  others: PanelBox[];
  /** 允许显示的范围（窗口 ∩ 工作区，视口坐标）。 */
  clamp: { x: number; y: number; w: number; h: number };
}

/** 面板与边界、面板之间的间距（px）。 */
const PANEL_GAP = 4;

/**
 * 决定子面板的落点：优先不与任何已展开面板重叠，其次贴边。
 *
 * @param input - 面板尺寸、触发项/父面板矩形、其它面板矩形与 clamp 范围。
 * @returns 面板左上角在视口坐标里的落点。
 */
export function pickPanelPosition(input: PanelPositionInput): { left: number; top: number } {
  const { panel, item, parent, others, clamp } = input;
  const minLeft = clamp.x + PANEL_GAP;
  const minTop = clamp.y + PANEL_GAP;
  const maxLeft = clamp.x + clamp.w - PANEL_GAP - panel.w;
  const maxTop = clamp.y + clamp.h - PANEL_GAP - panel.h;
  /** 夹进 clamp；面板比 clamp 还宽/高时贴左上角。 */
  const clampX = (v: number): number => Math.max(minLeft, Math.min(v, Math.max(minLeft, maxLeft)));
  const clampY = (v: number): number => Math.max(minTop, Math.min(v, Math.max(minTop, maxTop)));
  const hitsOther = (left: number, top: number): boolean =>
    others.some((b) => left < b.right && left + panel.w > b.left && top < b.bottom && top + panel.h > b.top);
  const fitsClamp = (left: number, top: number): boolean =>
    left >= minLeft - 0.5 && left <= maxLeft + 0.5 && top >= minTop - 0.5 && top <= maxTop + 0.5;
  const topAtItem = clampY(item.top);
  const topAtParent = clampY(parent.top);
  // 以父面板（不是触发项）为基准：触发项长在父面板里，按它往左翻必然盖回父面板。
  const cands = [
    { left: parent.right + PANEL_GAP, top: topAtItem },
    { left: parent.left - PANEL_GAP - panel.w, top: topAtItem },
    { left: parent.right + PANEL_GAP, top: topAtParent },
    { left: parent.left - PANEL_GAP - panel.w, top: topAtParent },
  ];
  const ideal = cands.find((cd) => fitsClamp(cd.left, cd.top) && !hitsOther(cd.left, cd.top));
  if (ideal) return ideal;
  // 次优：夹进 clamp 后仍要避开其它面板——贴边但不重叠，好过完整落位但压住上层。
  const fitted = cands
    .map((cd) => ({ left: clampX(cd.left), top: clampY(cd.top) }))
    .find((cd) => !hitsOther(cd.left, cd.top));
  if (fitted) return fitted;
  // 兜底：窗口太窄，任何落点都会压到——贴父面板右侧夹取，宁可贴边也不叠在一起。
  return { left: clampX(parent.right + PANEL_GAP), top: clampY(topAtItem) };
}
/** ルートメニュー（右クリック直後）の配置入力。 */
export interface RootPanelPositionInput {
  /** ルートパネルの実測サイズ。 */
  panel: { w: number; h: number };
  /** 右クリック位置（クランプ範囲と同じ座標系）。 */
  cursor: { x: number; y: number };
  /** 表示を許す矩形（ブラウザはビューポート、デスクトップはウィンドウ∩作業領域）。 */
  clamp: { x: number; y: number; w: number; h: number };
  /** パネルに設定済みの最大高さ（あれば）。 */
  maxHeight?: number;
}

/** ルートメニューの配置結果。maxHeight は高さを詰めたときだけ返す。 */
export interface RootPanelPosition {
  left: number;
  top: number;
  maxHeight?: number;
}

/**
 * ルートメニューをカーソルのそばに置く。
 *
 * 下に収まらなければ上へ反転し、どちらにも収まらなければ余裕のある側へ寄せて
 * 高さだけを詰める（スクロール可能）。従来の「clamp の上端へ押し戻す」挙動だと、
 * デスクトップ Helper の小窓ではメニューがペットから離れた画面端に飛んでいた。
 *
 * @param input - パネル寸法・カーソル位置・クランプ矩形・設定済み最大高さ。
 * @returns 左上座標と、必要なら詰めた最大高さ。
 */
export function pickRootPanelPosition(input: RootPanelPositionInput): RootPanelPosition {
  const { panel, cursor, clamp } = input;
  const minLeft = clamp.x + PANEL_GAP;
  const maxLeft = clamp.x + clamp.w - PANEL_GAP - panel.w;
  const left = Math.max(minLeft, Math.min(cursor.x, Math.max(minLeft, maxLeft)));
  const minTop = clamp.y + PANEL_GAP;
  const maxBottom = clamp.y + clamp.h - PANEL_GAP;
  const usable = Math.max(1, maxBottom - minTop);
  const cap = Math.min(input.maxHeight ?? panel.h, usable);
  const height = Math.min(panel.h, cap);
  const cursorY = Math.max(minTop, Math.min(cursor.y, maxBottom));
  const below = Math.max(0, maxBottom - cursorY);
  const above = Math.max(0, cursorY - minTop);

  if (height <= below) return { left, top: cursorY };
  if (height <= above) return { left, top: cursorY - height };

  // どちらにも現在の高さでは収まらない: 余裕のある側に寄せ、はみ出す分だけ高さを詰める。
  const minUsable = Math.min(120, usable);
  const chosen = Math.max(minUsable, Math.min(cap, Math.max(below, above)));
  const actual = Math.min(panel.h, chosen);
  let top = below >= above ? cursorY : cursorY - actual;
  top = Math.max(minTop, Math.min(top, Math.max(minTop, maxBottom - actual)));
  return { left, top, maxHeight: chosen };
}
