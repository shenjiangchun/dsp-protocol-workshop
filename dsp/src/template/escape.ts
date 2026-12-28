// 转义：按输出目标把数据值变成可以安全写出的文本。
//
// 模板正文是协议作者（智能体）写的，按原样输出；插值进来的数据值一律经过这里的转义。
// 只有不转义的文本（SafeString）可以绕过转义，而它只能由已登记的助手函数与分片产生。

const HTML_ENTITIES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** 不转义的文本。输出时原样写出，不再按目标转义。 */
export class SafeString {
  readonly value: string;

  constructor(value: string) {
    this.value = value;
  }

  toString(): string {
    return this.value;
  }

  toJSON(): string {
    return this.value;
  }
}

export function isSafe(value: unknown): value is SafeString {
  return value instanceof SafeString;
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ENTITIES[ch] ?? ch);
}

/** Markdown 里有结构含义的 ASCII 标点：前面加反斜杠后按字面显示。 */
const MARKDOWN_PUNCTUATION = /[`*_[\](){}#+\-.!|~"]/g;

/** 控制字符：换行类换成空格，其余去掉。一个数据值不能靠换行把自己变成多行结构。 */
const CONTROL = /[\r\n\t\u2028\u2029]+/g;
const OTHER_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * Markdown 目标用的转义：一个数据值在渲染后只能是一段行内文字。
 * 换行换成空格；&、<、> 写成实体（即使渲染器放行原始 HTML 也注入不进去）；其余有结构含义的标点加反斜杠。
 */
export function escapeMarkdown(text: string): string {
  return text
    .replace(CONTROL, " ")
    .replace(OTHER_CONTROL, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(MARKDOWN_PUNCTUATION, (ch) => `\\${ch}`);
}
