import type { HotkeyEvent } from './hotkey.ts';
/** 快捷键的显示文案（菜单项右侧灰字）。与 {@link isPickPositionHotkey} 的按键保持同一份事实。 */
export declare const PICK_POSITION_HOTKEY_HINT = "G\u30AD\u30FC";
/**
 * 这次按键该不该进入「指定位置」选点。
 *
 * @param e - 键盘事件。
 * @returns 裸按 `G`（含大写）时为 true，输入框里打字则为 false。
 */
export declare function isPickPositionHotkey(e: HotkeyEvent): boolean;
