/**
 * 选择当前模型应使用的 reasoning effort，供对话与碎碎念共用。
 *
 * 不负责缓存与重试：每次调用都向 dsh-llm 问一次。优先关闭思考；模型不提供 off 时，
 * 按 DSH 声明的从低到高顺序取最低档。只有模型确实声明支持时才传 reasoningEffort——
 * dsh-llm 对「无 reasoning 元数据 + 显式传 effort」直接判 UNSUPPORTED_REASONING_EFFORT，
 * 请求发不出去，只会被适配器折叠成空流，表现为「模型未返回文本」。
 * @module dsh-pet/src/host/llm-reasoning
 */
/**
 * 选择当前 provider/model 应传的 reasoning effort：有 off 用 off，否则用声明的最低档。
 * 能力缺失、无档位声明或查询失败一律返回 undefined（= 不传，走模型默认，避免请求失败）。
 */
export declare function selectReasoningEffort(ctx: {
    llm?: unknown;
}, provider: string, model: string): Promise<string | undefined>;
