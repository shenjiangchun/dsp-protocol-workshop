// fonts.ts — 给 png 光栅化找字体：先看 DSP_FONT_FILE，再按常见位置找一个 TrueType 中文字体（Windows、Linux、macOS）。
// 找不到时 png 里的文字画成方框（图表的其他部分照常），svg 不受影响（文字由阅读器显示）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseTrueType, type TrueTypeFont } from "./ttf.ts";

export interface FontSource {
  font: TrueTypeFont;
  /** 实际加载的文件，写进日志与自检结果。 */
  path: string;
}

/** 常见位置，按优先级排：先微软雅黑、等线，再 Noto、文泉驿等开源字体，最后兜底只含西文的字体。 */
function candidates(env: Record<string, string | undefined>): string[] {
  const windows = env["WINDIR"] ?? env["SystemRoot"] ?? "C:\\Windows";
  return [
    join(windows, "Fonts", "msyh.ttc"),
    join(windows, "Fonts", "Deng.ttf"),
    join(windows, "Fonts", "simsun.ttc"),
    join(windows, "Fonts", "simhei.ttf"),
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
    "/usr/share/fonts/wqy-microhei/wqy-microhei.ttc",
    "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
    "/usr/share/fonts/truetype/droid/DroidSansFallback.ttf",
    "/usr/share/fonts/truetype/arphic/uming.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/Library/Fonts/Arial Unicode.ttf",
    join(windows, "Fonts", "NotoSansSC-VF.ttf"),
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    join(windows, "Fonts", "arial.ttf"),
  ];
}

/** 加载字体：DSP_FONT_FILE 指定的优先，然后按常见位置找。解析不了（例如 CFF 轮廓）就试下一个。 */
export function loadChartFont(env: Record<string, string | undefined> = process.env): FontSource | undefined {
  const ordered = [env["DSP_FONT_FILE"] ?? "", ...candidates(env)].filter((path) => path !== "");
  for (const path of ordered) {
    if (!existsSync(path)) continue;
    const font = parseTrueType(new Uint8Array(readFileSync(path)));
    if (font !== undefined) return { font, path };
  }
  return undefined;
}
