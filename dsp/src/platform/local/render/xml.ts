// xml.ts — 写 XML 的几个小帮手，xlsx、docx、pptx、svg 共用。
export const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

/** 属性值与文本节点都能用的转义。 */
export const esc = (text: string): string => text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);

/** 只转义文本节点需要的三个字符（属性值另算时用）。 */
export const escText = (text: string): string => text.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char] ?? char);

/** XML 声明，带独立声明与换行，与 Office 自己写出的一致。 */
export const XML_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;

export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** 去掉 XML 不允许的控制字符（制表、换行、回车除外）。 */
export const xmlSafe = (text: string): string => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "");
