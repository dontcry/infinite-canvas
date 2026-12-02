// 模型级生图尺寸规范化。
// 画布把宽高比（如 "1:1"）按 quality 折算成具体像素尺寸，但部分上游模型
// 只接受固定尺寸白名单或设了像素上限，直接透传会被上游拒绝。这里在请求
// 构造阶段按模型做最后一次规范化，避免 "image_size must be one of..." /
// "width * height must not exceed ..." 这类本可避免的失败。

export type ImageSizeRule = {
    // 比例 -> 上游接受的合法尺寸。
    allowedSizes?: Record<string, string>;
    fallbackSize?: string;
    // 像素总数上限（width * height）。
    maxPixels?: number;
};

// 键为模型名小写精确匹配。硅基渠道的 OpenMOSS / Qwen-Image 是当前已知两例。
export const MODEL_IMAGE_SIZE_RULES: Record<string, ImageSizeRule> = {
    // 硅基 OpenMOSS-Team/MOSS-Image 只接受这 8 种 image_size。
    "openmoss-team/moss-image": {
        allowedSizes: {
            "1:1": "1024x1024",
            "2:3": "832x1216",
            "3:2": "1216x832",
            "3:4": "896x1152",
            "4:3": "1152x896",
            "9:16": "768x1344",
            "16:9": "1344x768",
            "21:9": "1568x672",
        },
        fallbackSize: "1024x1024",
    },
    // 硅基 Qwen/Qwen-Image 限制 width * height <= 2073600（即 1920*1080）。
    "qwen/qwen-image": {
        maxPixels: 2073600,
    },
};

const DIMENSION_RE = /^(\d+)x(\d+)$/i;

function parseRatio(value: string): number | null {
    const v = (value || "").trim().toLowerCase();
    if (!v || v === "auto") return null;
    const ratio = v.match(/^(\d+):(\d+)$/);
    if (ratio) {
        const w = Number(ratio[1]);
        const h = Number(ratio[2]);
        return w > 0 && h > 0 ? w / h : null;
    }
    const dims = v.match(DIMENSION_RE);
    if (dims) {
        const w = Number(dims[1]);
        const h = Number(dims[2]);
        return w > 0 && h > 0 ? w / h : null;
    }
    return null;
}

function closestAllowedSize(ratio: number, rule: ImageSizeRule): string {
    let best = rule.fallbackSize || "1024x1024";
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const [ratioKey, size] of Object.entries(rule.allowedSizes || {})) {
        const parsed = parseRatio(ratioKey);
        if (parsed == null) continue;
        const diff = Math.abs(parsed - ratio);
        if (diff < bestDiff) {
            bestDiff = diff;
            best = size;
        }
    }
    return best;
}

/**
 * 按模型规范化尺寸。
 * @param model 模型名（大小写不敏感，精确匹配规则表）
 * @param configSize 用户在画布选择的原始尺寸/比例（如 "1:1" 或 "2048x2048"）
 * @param resolvedSize 画布按 quality 折算出的具体尺寸（如 "2048x2048"）
 * @returns 规范化后的尺寸；无匹配规则时原样返回 resolvedSize
 */
export function normalizeModelImageSize(model: string, configSize: string, resolvedSize: string | undefined): string | undefined {
    const rule = MODEL_IMAGE_SIZE_RULES[model.trim().toLowerCase()];
    if (!rule) return resolvedSize;

    const raw = (configSize || "").trim();
    const size = (resolvedSize || "").trim();

    if (rule.allowedSizes) {
        const allowed = new Set(Object.values(rule.allowedSizes));
        // 已经是合法尺寸，不必改。
        if (allowed.has(raw)) return raw;
        if (allowed.has(size)) return size;
        // 比例精确映射优先。
        if (rule.allowedSizes[raw.toLowerCase()]) return rule.allowedSizes[raw.toLowerCase()];
        // 其余情况按比例近似（configSize 优先，其次从折算尺寸反推）。
        const ratio = parseRatio(raw) ?? parseRatio(size);
        if (ratio != null) return closestAllowedSize(ratio, rule);
        return rule.fallbackSize || "1024x1024";
    }

    if (rule.maxPixels && size) {
        const dims = size.match(DIMENSION_RE);
        if (dims) {
            const w = Number(dims[1]);
            const h = Number(dims[2]);
            if (w > 0 && h > 0 && w * h > rule.maxPixels) {
                const scale = Math.sqrt(rule.maxPixels / (w * h));
                // 按 8 像素对齐（多数上游要求 8 或 16 的倍数）；若取整略微超限，再向下取一档。
                const roundedW = Math.max(8, Math.round((w * scale) / 8) * 8);
                const roundedH = Math.max(8, Math.round((h * scale) / 8) * 8);
                if (roundedW * roundedH <= rule.maxPixels) return `${roundedW}x${roundedH}`;
                const floorW = Math.max(8, Math.floor((w * scale) / 8) * 8);
                const floorH = Math.max(8, Math.floor((h * scale) / 8) * 8);
                return `${floorW}x${floorH}`;
            }
        }
    }

    return resolvedSize;
}
