// 生图模型能力标记：区分"纯文生图 / 图生图专用 / 两者都支持"。
// 用途：①模型下拉里的能力角标；②生图提交前的前置校验弹窗，避免带错参考图导致提交后失败。
//
// 分类依据来自画布各渠道 adapter 的白名单与实测结论：
// - 百炼 adapter：bailianImageEditModels（qwen-image-* 支持 image），z-image-turbo/wan2.7 纯文生图。
// - 硅基 adapter：siliconTextOnlyImageModels（MOSS/Qwen-Image/Kolors/Z-Image 纯文生图），
//   Qwen-Image-Edit / Edit-2509 图生图专用。
// - 智谱：image.ts 里 isZhipuImageModel 早有"仅支持文生图"限制。
// - 方舟 Seedream / gpt-image / gemini / agnes-image：实测文生图、图生图均可。

export type ImageModelCapability = "text-only" | "edit-only" | "both";

// 仅文生图：带参考图会失败（上游无图生图能力或强塞 image 会被拒）。
const TEXT_ONLY_PATTERNS: RegExp[] = [
    /^glm-image$/i,
    /^cogview-/i,
    /^(openmoss-team\/)?moss-image$/i,
    /^qwen\/qwen-image$/i,
    /^kwai-kolors\/kolors$/i,
    /^tongyi-mai\/z-image(-turbo)?$/i,
    /^z-image-turbo$/i,
    /^wan2\.7-image(-pro)?$/i,
    /^wan2\.2-t2i-/i,
    /^wan2\.6-t2i$/i,
];

// 图生图专用：不带参考图会报 "Missing required key: image"。
const EDIT_ONLY_PATTERNS: RegExp[] = [
    /^qwen\/qwen-image-edit(-2509)?$/i,
    /^qwen-image-edit(-2509)?$/i,
];

export function getImageModelCapability(model?: string): ImageModelCapability {
    const value = (model || "").trim();
    if (!value) return "both";
    if (EDIT_ONLY_PATTERNS.some((re) => re.test(value))) return "edit-only";
    if (TEXT_ONLY_PATTERNS.some((re) => re.test(value))) return "text-only";
    return "both";
}

export function imageCapabilityLabel(capability: ImageModelCapability): string {
    if (capability === "text-only") return "文";
    if (capability === "edit-only") return "图";
    return "文/图";
}

export type ImageCapabilityIssue = {
    kind: "text-only-with-reference" | "edit-only-without-reference";
    message: string;
};

// 提交前校验：返回 null 表示组合合法，否则给出可读提示。
export function validateImageCapability(model: string, referencesCount: number): ImageCapabilityIssue | null {
    const capability = getImageModelCapability(model);
    if (capability === "text-only" && referencesCount > 0) {
        return {
            kind: "text-only-with-reference",
            message: `「${model}」仅支持文生图，不能带参考图。请移除参考图，或换一个支持图生图的模型（如 qwen-image-3.0-pro、doubao-seedream）。`,
        };
    }
    if (capability === "edit-only" && referencesCount === 0) {
        return {
            kind: "edit-only-without-reference",
            message: `「${model}」是图生图专用模型，必须上传参考图。请先在参考图区域上传一张图片，或换一个支持文生图的模型。`,
        };
    }
    return null;
}
