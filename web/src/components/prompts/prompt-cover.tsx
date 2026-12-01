"use client";

// 提示词封面：优先加载真实 coverUrl，加载失败（裂图）时回退到内联 SVG 占位图。
// 内联 SVG 零网络请求，作为兜底，保证任何情况下都不出现裂图。

import { useEffect, useState } from "react";

const PLACEHOLDER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="400" height="300">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#eef2ff"/>
      <stop offset="0.55" stop-color="#e0e7ff"/>
      <stop offset="1" stop-color="#dbeafe"/>
    </linearGradient>
    <linearGradient id="card" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="1" stop-color="#f8fafc"/>
    </linearGradient>
  </defs>
  <rect width="400" height="300" fill="url(#bg)"/>
  <circle cx="338" cy="46" r="78" fill="#c7d2fe" opacity="0.45"/>
  <circle cx="48" cy="278" r="94" fill="#bfdbfe" opacity="0.4"/>
  <circle cx="352" cy="252" r="36" fill="#a5b4fc" opacity="0.3"/>
  <g transform="translate(0,-8)">
    <rect x="152" y="88" width="96" height="124" rx="12" fill="url(#card)" stroke="#6366f1" stroke-width="4"/>
    <rect x="152" y="88" width="96" height="30" rx="12" fill="#6366f1"/>
    <rect x="152" y="106" width="96" height="12" fill="#6366f1"/>
    <circle cx="168" cy="103" r="4" fill="#ffffff"/>
    <circle cx="182" cy="103" r="4" fill="#ffffff" opacity="0.7"/>
    <circle cx="196" cy="103" r="4" fill="#ffffff" opacity="0.45"/>
    <rect x="172" y="138" width="56" height="6" rx="3" fill="#818cf8"/>
    <rect x="172" y="158" width="56" height="6" rx="3" fill="#a5b4fc"/>
    <rect x="172" y="178" width="40" height="6" rx="3" fill="#c7d2fe"/>
  </g>
  <text x="200" y="252" text-anchor="middle" font-family="ui-sans-serif,system-ui,sans-serif" font-size="21" font-weight="700" letter-spacing="3" fill="#4f46e5">PROMPT</text>
</svg>`;

export const PROMPT_PLACEHOLDER = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(PLACEHOLDER_SVG)}`;

export function PromptCover({ src, alt = "", className }: { src?: string; alt?: string; className?: string }) {
    const [currentSrc, setCurrentSrc] = useState(src || PROMPT_PLACEHOLDER);
    useEffect(() => setCurrentSrc(src || PROMPT_PLACEHOLDER), [src]);
    return <img src={currentSrc} alt={alt} className={className} onError={() => setCurrentSrc(PROMPT_PLACEHOLDER)} />;
}
