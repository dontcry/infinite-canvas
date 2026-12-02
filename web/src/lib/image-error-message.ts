// 上游生图错误的可读化提示。只做文案转换，不改变错误传播逻辑。
// 需求背景：方舟内容审核拒绝（copyright restrictions）是上游安全策略，
// 无法从技术上绕过，只能在文案上明确原因与可行操作（改提示词/换模型）。

export function humanizeImageError(message: string): string {
    if (!message) return message;
    const text = message.trim();

    if (/copyright restrictions/i.test(text)) {
        return "方舟内容审核拒绝：输出图片被上游安全策略拦截（可能涉及版权/受限内容）。这不是参数错误，改尺寸或重试无效；请改写提示词（避免品牌、名人、受版权保护的角色或作品）或换其他模型。";
    }
    if (/image_size must be one of/i.test(text)) {
        return "模型不接受当前尺寸：上游只接受固定尺寸白名单。画布已按该模型自动映射尺寸；若仍报错，请改用比例输入（如 1:1、16:9）或换模型。";
    }
    if (/width\s*\*\s*height must not exceed/i.test(text)) {
        return "图片像素超过模型上限：画布已按该模型自动缩小到允许范围；若仍报错，请选择更小的尺寸或换模型。";
    }
    if (/missing required key:\s*image/i.test(text)) {
        return "该模型是图生图专用模型，必须上传参考图；纯文生图会失败。请在参考图区域上传一张图片后重试。";
    }
    if (/insufficient|balance is insufficient|资源包不足|余额不足/i.test(text)) {
        return "渠道账户余额或资源包不足，请求被上游拒绝；请充值/购买资源包，或换一个可用渠道。";
    }

    return message;
}
