/** 视口像素 → 宠物中心的归一化坐标。 */
export interface PickPositionPoint {
    x: number;
    y: number;
}
/** 一次位置请求的结果；失败时带可显示的 message。 */
export interface PickPositionResult {
    ok: boolean;
    message?: string;
}
/** 选点请求使用的 fetch 形状；测试可注入替身。 */
export type PickPositionFetcher = (url: string, init?: RequestInit) => Promise<Response>;
/**
 * 把视口像素坐标换成宠物中心的归一化坐标（0~1）。
 *
 * @param clientX - 点击的视口横坐标（px）。
 * @param clientY - 点击的视口纵坐标（px）。
 * @param width - 视口宽度（px）。
 * @param height - 视口高度（px）。
 */
export declare function pickPositionPoint(clientX: number, clientY: number, width: number, height: number): PickPositionPoint;
/**
 * 发一次「指定位置」：line 模式 + 当前宠物移动池随机动画，目标使用视口归一化中心坐标。
 *
 * @param petId - 目标宠物 id。
 * @param point - 点击位置的归一化中心坐标。
 * @param fetcher - fetch 实现；缺省全局 fetch。
 */
export declare function sendPickPosition(petId: string, point: PickPositionPoint, fetcher?: PickPositionFetcher): Promise<PickPositionResult>;
/** 选点层的启动参数。 */
export interface PositionPickerOptions {
    /** 目标宠物 id。 */
    petId: string;
    /** 选点层关闭时调用；可能因左键确认、右键取消或外部卸载触发。 */
    onClose?: () => void;
    /** 选点失败提示；用于调用方日志或测试观察，不需要时留空。 */
    onError?: (message: string) => void;
    /** 测试注入：默认全局 document。 */
    doc?: Document;
    /** 测试注入：默认全局 window。 */
    win?: Window;
    /** 测试注入：默认全局 fetch。 */
    fetcher?: PickPositionFetcher;
}
/** 已挂载的选点层句柄。 */
export interface PositionPicker {
    /** 选点层根节点。 */
    el: HTMLElement;
    /** 关闭并清理；重复调用无副作用。 */
    close: () => void;
}
/**
 * 挂载一次性的指定位置选点层。
 *
 * @param options - 目标宠物、初始光标位置与可注入依赖。
 * @returns 可随时关闭的句柄。
 */
export declare function mountPositionPicker(options: PositionPickerOptions): PositionPicker;
