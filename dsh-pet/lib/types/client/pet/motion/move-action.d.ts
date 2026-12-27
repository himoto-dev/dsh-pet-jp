/**
 * 走位规划：自主走位选动作、方向与随机距离，显式目标走位只按动作名取参数并走请求坐标。
 * 距离按宠物尺寸等比缩放（`minDist`/`maxDist` 是基准宽度下的像素），越界就返回 `null` 让调用方退回原地动作。
 * 纯规划：占用判定（rAF 是否在跑）留在调用方，因为那是 ref 状态。
 * @module dsh-pet/src/client/pet/motion/move-action
 */
import { type MovePlan } from '../../../shared/motion.ts';
import type { MovesConfig, MoveSpec } from '../../../shared/types.ts';
/** 一次待执行的走位：几何比例 + 方向与首尾留白（秒）。 */
export interface PendingMove extends MovePlan {
    /** 1 = 向右，-1 = 向左。 */
    dir: 1 | -1;
    /** 动作开头多少秒内不位移（起脚）。 */
    leadSec: number;
    /** 动作结尾多少秒前就到位（收脚）。 */
    tailSec: number;
    /** 显式目标走位的纵向终点比例；缺省沿用起点（自主走位不改 y）。 */
    targetYRatio?: number;
}
/** 规划输入。 */
export interface MoveActionInput {
    /** 该宠物的走位池。 */
    moves: MovesConfig;
    /** 菜单点播指定的动作名；缺省随机。 */
    preferredName?: string;
    /** 当前朝向，决定走位方向。 */
    facing: 'left' | 'right';
    /** 宠物宽度（px）。 */
    size: number;
    /** 当前宠物中心（px）。 */
    center: {
        x: number;
        y: number;
    };
    /** 视口尺寸（px）。 */
    viewport: {
        width: number;
        height: number;
    };
    /** 盒的半宽。 */
    halfW: number;
    /** 身体相对视频盒左右各留的像素（透明边）。 */
    sideAllow: number;
    /** 随机源，默认 `Math.random`；注入以便测试。 */
    random?: () => number;
}
/** 规划结果：`null` = 没有可用动作或落点越界。 */
export interface MoveAction {
    /** 要播的走位动作名。 */
    anim: string;
    /** 待执行的走位（rAF 驱动时才消费）。 */
    pending: PendingMove;
}
/** 合并移动动作的 default 与单项 params；未写的字段继续取 default。 */
export declare function moveParamsFor(moves: MovesConfig, action: MoveSpec): Record<string, number>;
/**
 * 规划一次自主走位。
 *
 * @param input - 走位池、朝向、尺寸与视口。
 * @returns 动作名与待执行走位；无法移动时返回 `null`。
 */
export declare function planMoveAction(input: MoveActionInput): MoveAction | null;
/**
 * 规划一次指定目标的移动动画走位。
 *
 * 目标坐标由 `/position` 给定，`minDist`／`maxDist`／`margin` 只服务自主漫游，不参与这里；
 * 动画只提供名称和首尾静止时间。
 */
export declare function planPositionMove(input: {
    moves: MovesConfig;
    animName: string;
    center: {
        x: number;
        y: number;
    };
    viewport: {
        width: number;
        height: number;
    };
    target: {
        rx: number;
        ry: number;
    };
}): MoveAction | null;
