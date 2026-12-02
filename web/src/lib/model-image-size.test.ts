import assert from "node:assert/strict";
import test from "node:test";
import { MODEL_IMAGE_SIZE_RULES, normalizeModelImageSize } from "./model-image-size";
import { humanizeImageError } from "./image-error-message";

test("MOSS-Image 把折算出的 2048x2048 映射为白名单 1024x1024", () => {
    assert.equal(normalizeModelImageSize("OpenMOSS-Team/MOSS-Image", "1:1", "2048x2048"), "1024x1024");
    assert.equal(normalizeModelImageSize("openmoss-team/moss-image", "1:1", "2880x2880"), "1024x1024");
});

test("MOSS-Image 按比例映射到 8 种合法尺寸", () => {
    const map: Record<string, string> = {
        "1:1": "1024x1024",
        "2:3": "832x1216",
        "3:2": "1216x832",
        "3:4": "896x1152",
        "4:3": "1152x896",
        "9:16": "768x1344",
        "16:9": "1344x768",
        "21:9": "1568x672",
    };
    for (const [ratio, expected] of Object.entries(map)) {
        assert.equal(normalizeModelImageSize("OpenMOSS-Team/MOSS-Image", ratio, "2816x1584"), expected, `ratio=${ratio}`);
    }
});

test("MOSS-Image 合法尺寸原样保留，数字尺寸反推最近比例", () => {
    assert.equal(normalizeModelImageSize("OpenMOSS-Team/MOSS-Image", "1344x768", "1344x768"), "1344x768");
    // 16:9 的数字尺寸折算后仍映射到 16:9 白名单项
    assert.equal(normalizeModelImageSize("OpenMOSS-Team/MOSS-Image", "1920x1080", "2816x1584"), "1344x768");
});

test("Qwen-Image 超限尺寸缩放到 2073600 像素内", () => {
    assert.equal(normalizeModelImageSize("Qwen/Qwen-Image", "1:1", "2048x2048"), "1440x1440");
    assert.equal(normalizeModelImageSize("qwen/qwen-image", "1:1", "2880x2880"), "1440x1440");
    assert.equal(normalizeModelImageSize("Qwen/Qwen-Image", "16:9", "2048x1152"), "1920x1080");
});

test("Qwen-Image 未超限尺寸原样保留", () => {
    assert.equal(normalizeModelImageSize("Qwen/Qwen-Image", "1:1", "1024x1024"), "1024x1024");
    assert.equal(normalizeModelImageSize("Qwen/Qwen-Image", "auto", undefined), undefined);
});

test("无规则模型不受影响", () => {
    assert.equal(normalizeModelImageSize("Tongyi-MAI/Z-Image-Turbo", "1:1", "2048x2048"), "2048x2048");
    assert.equal(normalizeModelImageSize("doubao-seedream-5-5-261028", "1:1", "1024x1024"), "1024x1024");
    assert.equal(normalizeModelImageSize("Qwen/Qwen-Image-Edit", "1:1", "2048x2048"), "2048x2048");
});

test("规则表只含预期两例", () => {
    assert.deepEqual(Object.keys(MODEL_IMAGE_SIZE_RULES).sort(), ["openmoss-team/moss-image", "qwen/qwen-image"]);
});

test("copyright 错误转成人可读指引", () => {
    const raw = "The request failed because the output image may be related to copyright restrictions. Request id: 02179618426657558f1497fbd9e03fa5d60a1e5b6b4655bc1edc2";
    const msg = humanizeImageError(raw);
    assert.match(msg, /方舟内容审核拒绝/);
    assert.match(msg, /改写提示词/);
});

test("其他错误文案保持原样", () => {
    assert.equal(humanizeImageError("network timeout"), "network timeout");
    assert.equal(humanizeImageError(""), "");
});
