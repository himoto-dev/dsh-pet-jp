/**
 * 位置 / 抛掷指令（`POST /dsh-pet-7340/position`、`POST /dsh-pet-7340/throw`）的纯决策层。
 *
 * 与 ./anim 同一分工：只判定该不该受理、受理成什么，不碰 HTTP、不碰 S，可完全离线单测。
 * 不负责运动学：抛掷复用 startThrow，位置三条模式与可选移动动画走渲染端既有路径；本层只校验
 * 参数、解析动画名并夹取坐标。必须始终成立：`?pet=` 必填且必须真实存在，绝不默认退到列表第一只。
 * 契约见 API.md 与 openapi.yaml。
 * @module dsh-pet/src/host/motion-cue
 */
/** 受理失败的分类（路由原样透出给调用方，与 ./anim 同一套词汇）。 */
export type MotionFailure = 'bad-request' | 'pet-required' | 'unknown-pet';
/**
 * 位置指令的运动模式（三选一）。
 * 与 shared/state.ts 的同名联合体是两份（宿主不 import src/shared），改动时两边要一起改。
 */
export type PositionMode = 'instant' | 'spring' | 'line';
/** 合法模式集合：校验与错误信息共用一份。 */
export declare const POSITION_MODES: readonly PositionMode[];
/** 位置决策结论：通过则给出最终要写进 S 的内容（`duration` 为 `null` = 该模式不用时间）。 */
export type PositionDecision = {
    ok: true;
    petId: string;
    x: number;
    y: number;
    mode: PositionMode;
    duration: number | null;
    /** 已解析为具体动作名；只有 line 模式且请求带 anim 时存在。 */
    anim?: string;
} | {
    ok: false;
    reason: MotionFailure;
    message: string;
};
/** 抛掷决策结论。 */
export type ThrowDecision = {
    ok: true;
    petId: string;
    angle: number;
    power: number;
} | {
    ok: false;
    reason: MotionFailure;
    message: string;
};
/**
 * 把外部给的位置请求核对成一个结论。
 *
 * `x`/`y` 是宠物中心的归一化坐标（0~1）：前端持久位置 `customPos` 存的就是中心，调用方也不必
 * 知道宠物多大。`duration` 只有 `line` 模式要求（非负有限数，`0` = 立即到位），另两种模式给了也
 * 不看——调用方常把 body 模板整个复用，为此报错只会逼他们删字段。`anim` 可选，只供 line 使用；
 * 带了它时位移时长由视频决定，`duration` 不参与。
 * 校验顺序：x/y → mode → anim/duration → 宠物 → 动画名；参数是调用方的错，先纠它。
 *
 * @param args - 定位参数：`requested` 是 `?pet=` 原值（空串 → `pet-required`）；`mode` 必填
 *   （`instant` / `spring` / `line`）；`duration` 仅 `line` 模式必填（毫秒）。
 *   `anim` 为可选移动动作名或 `random`；`random` 用于测试注入，缺省 `Math.random`。
 */
export declare function decidePosition(args: {
    cfg: Record<string, Record<string, unknown>>;
    /** `?pet=` 的原值（必填：空串 → `pet-required`） */
    requested: string;
    x: unknown;
    y: unknown;
    /** 必填：`instant` / `spring` / `line` */
    mode?: unknown;
    /** 仅 `line` 模式必填：行程时间（毫秒），非负有限数，`0` = 立即到位 */
    duration?: unknown;
    /** 可选：`animations.moves.actions` 的名称，或 `random`；仅 line 模式有效 */
    anim?: unknown;
    /** 随机源，缺省 `Math.random`；只影响 `anim: 'random'` */
    random?: () => number;
}): PositionDecision;
/**
 * 决策结论 → 写进 S 叶子的载荷。非 `line` 模式不带 `duration`；带 `anim` 时也不带
 * `duration`（时长由视频决定）。叶子形状本身就是语义。
 */
export declare const positionLeafData: (d: {
    x: number;
    y: number;
    mode: PositionMode;
    duration: number | null;
    anim?: string;
}) => Record<string, unknown>;
/**
 * 把外部给的抛掷请求核对成一个结论。
 *
 * `angle` 单位度，`0` = 正右、逆时针为正（屏幕坐标 y 向下，所以「往上抛」写 90）；这里不做角度
 * 归一化——前端换算成 vx/vy 时 sin/cos 对任意实数都成立。`power` 是力度倍率（`1.0` = 1200 px/s
 * 软钳速之前，实际初速会被既有软上限压到约 1021）。不设死区：拖拽松手时低于 500 px/s 算
 * 「温柔放下」，那是拖拽语义；接口是明确命令，再小也照抛。
 *
 * @param args - 抛掷参数：`requested` 是 `?pet=` 原值（空串 → `pet-required`）；`angle` 单位度；
 *   `power` 是力度倍率，必须大于 0。
 */
export declare function decideThrow(args: {
    cfg: Record<string, Record<string, unknown>>;
    /** `?pet=` 的原值（必填：空串 → `pet-required`） */
    requested: string;
    angle: unknown;
    power: unknown;
}): ThrowDecision;
