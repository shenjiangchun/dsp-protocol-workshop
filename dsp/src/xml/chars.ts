// 字符分类：XML 空白、名称字符、合法的 XML 字符，以及用于错误信息的字符描述。

/** XML 规范定义的空白字符：空格、制表符、换行、回车。 */
export function isXmlSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

type Range = readonly [number, number];

/** XML 1.0 NameStartChar 的码点区间（含两端），按升序排列。 */
const NAME_START_RANGES: readonly Range[] = [
  [0x3a, 0x3a], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a], [0xc0, 0xd6], [0xd8, 0xf6],
  [0xf8, 0x2ff], [0x370, 0x37d], [0x37f, 0x1fff], [0x200c, 0x200d], [0x2070, 0x218f],
  [0x2c00, 0x2fef], [0x3001, 0xd7ff], [0xf900, 0xfdcf], [0xfdf0, 0xfffd], [0x10000, 0xeffff],
];

/** 名称首字符之外，允许出现在名称后续位置的码点区间（数字、连字符、句点等）。 */
const NAME_EXTRA_RANGES: readonly Range[] = [
  [0x2d, 0x2d], [0x2e, 0x2e], [0x30, 0x39], [0xb7, 0xb7], [0x300, 0x36f], [0x203f, 0x2040],
];

function inRanges(cp: number, ranges: readonly Range[]): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const range = ranges[mid];
    if (range === undefined) return false;
    if (cp < range[0]) hi = mid - 1;
    else if (cp > range[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** 是否可以作为名称的首字符：字母（含非 ASCII 字母）、下划线、冒号。 */
export function isNameStartCodePoint(cp: number): boolean {
  return inRanges(cp, NAME_START_RANGES);
}

/** 是否可以出现在名称的首字符之后。 */
export function isNameCodePoint(cp: number): boolean {
  return inRanges(cp, NAME_START_RANGES) || inRanges(cp, NAME_EXTRA_RANGES);
}

/** 是否是 XML 1.0 允许出现的字符（Char 产生式）。 */
export function isXmlChar(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

export interface IllegalChar {
  offset: number;
  reason: string;
}

/** 查找整个输入中第一个 XML 1.0 不允许的字符（控制字符、孤立代理项、U+FFFE/U+FFFF）。 */
export function findIllegalChar(src: string): IllegalChar | undefined {
  const len = src.length;
  for (let i = 0; i < len; i++) {
    const c = src.charCodeAt(i);
    if (c < 0x20) {
      if (c !== 0x09 && c !== 0x0a && c !== 0x0d) {
        return { offset: i, reason: `非法的控制字符 U+${hex4(c)}` };
      }
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < len ? src.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return { offset: i, reason: `孤立的代理项 U+${hex4(c)}（不是合法的 Unicode 字符）` };
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return { offset: i, reason: `孤立的代理项 U+${hex4(c)}（不是合法的 Unicode 字符）` };
    } else if (c === 0xfffe || c === 0xffff) {
      return { offset: i, reason: `非法的字符 U+${hex4(c)}` };
    }
  }
  return undefined;
}

function hex4(cp: number): string {
  return cp.toString(16).toUpperCase().padStart(4, "0");
}

/** 不可见字符（空白分隔符、控制符、格式字符、代理项等）按码点显示，其余原样加引号。 */
const INVISIBLE = /[\p{Z}\p{C}]/u;

/** 把一个字符描述成适合放进错误信息的形式；undefined 表示输入结束。 */
export function describeChar(ch: string | undefined): string {
  if (ch === undefined) return "输入结束";
  switch (ch) {
    case " ":
      return "空格";
    case "\t":
      return "制表符";
    case "\n":
      return "换行符";
    case "\r":
      return "回车符";
    default:
      break;
  }
  if (INVISIBLE.test(ch)) return `U+${hex4(ch.codePointAt(0) ?? 0)}`;
  return `"${ch === '"' || ch === "\\" ? `\\${ch}` : ch}"`;
}
