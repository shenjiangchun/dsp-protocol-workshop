/**
 * 解析模型的回复：一段说明、一段协议 XML、一段 json（做了什么、没做什么）。
 *
 * 模型偶尔会把代码块的语言标错、在说明里带上标题或者把 xml 包在两层代码块里，
 * 所以这里只认 <protocol … </protocol> 这一对标签和 json 的大括号，不依赖代码块的标记。
 */
import type { ClarifyQuestion, HistoryEntry } from "../types.ts";

export interface ReplyMeta {
  done: string[];
  notDone: string[];
  /** 澄清问题（决策 D163）：缺关键信息时先问，不猜。 */
  questions?: ClarifyQuestion[];
}

export interface ParsedReply {
  /** 去掉代码块之后的说明。 */
  prose: string;
  /** 第一个 <protocol> 到最后一个 </protocol>；没写协议时为空。 */
  xml?: string;
  meta?: ReplyMeta;
}

const OPEN = "```";

/** 根元素的起始标签：<protocol> 或 <protocol xmlns=… id=…>。 */
const ROOT_OPEN = /<protocol(?=[\s>])[^>]*>/g;
const PROTOCOL_END = "</protocol>";
/** 一份协议的正文里一定有 flow 或 meta；说明文字里顺嘴提到 <protocol> 的不算。 */
const hasBody = (text: string): boolean => /<(flow|meta|inputs)\b/.test(text);

/** 取出协议：第一个带正文的 <protocol>…</protocol>；输出被截断时取到结尾。 */
function extractXml(raw: string): string | undefined {
  for (const match of raw.matchAll(ROOT_OPEN)) {
    const start = match.index;
    const end = raw.indexOf(PROTOCOL_END, start + match[0].length);
    if (end >= 0) {
      if (hasBody(raw.slice(start, end))) return raw.slice(start, end + PROTOCOL_END.length).trim();
      continue;
    }
    const partial = raw.slice(start).replace(/```\s*$/, "").trim();
    return hasBody(partial) ? partial : undefined;
  }
  return undefined;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim()) : [];

/** 取出所有代码块（含没闭合的最后一个），以及去掉它们之后的文字。 */
function splitBlocks(raw: string): { blocks: string[]; prose: string } {
  const blocks: string[] = [];
  let rest = raw;
  for (;;) {
    const start = rest.indexOf(OPEN);
    if (start < 0) break;
    const firstLine = rest.indexOf("\n", start);
    const end = rest.indexOf(OPEN, firstLine < 0 ? start + OPEN.length : firstLine);
    if (end < 0) {
      // 没闭合：输出被截断了，后面都算代码
      blocks.push(rest.slice(start + OPEN.length));
      rest = rest.slice(0, start);
      break;
    }
    blocks.push(rest.slice(start + OPEN.length, end));
    rest = `${rest.slice(0, start)}\n${rest.slice(end + OPEN.length)}`;
  }
  return { blocks, prose: rest };
}

/** 代码块的第一行可能是语言标记（xml、json、XML …）。 */
const bodyOf = (block: string): string => {
  const newline = block.indexOf("\n");
  if (newline < 0) return block;
  const head = block.slice(0, newline).trim();
  return /^[a-z][a-z0-9+#.-]*$/i.test(head) ? block.slice(newline + 1) : block;
};

const tidy = (text: string): string =>
  text
    .replace(/^#+\s*/gm, "")
    .replace(/^\s*[-*]\s+/gm, "· ")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

export function parseReply(raw: string): ParsedReply {
  const { blocks, prose } = splitBlocks(raw);
  const reply: ParsedReply = { prose: tidy(prose) };
  const xml = extractXml(raw);
  if (xml !== undefined) reply.xml = xml;
  for (const block of blocks) {
    const body = bodyOf(block).trim();
    if (!body.startsWith("{")) continue;
    try {
      const value = JSON.parse(body) as unknown;
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
      const record = value as Record<string, unknown>;
      reply.meta = { done: strings(record.done), notDone: strings(record.notDone), ...(record.questions === undefined ? {} : { questions: questionsOf(record.questions) }) };
      break;
    } catch {
      // 不是合法的 json：忽略，按没有 meta 处理
    }
  }
  return reply;
}

/** 解析澄清问题（决策 D163）：形状不对的项跳过，最多收 3 个。 */
function questionsOf(raw: unknown): ClarifyQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: ClarifyQuestion[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id : "";
    const question = typeof record.question === "string" ? record.question : "";
    const kind = record.kind === "multi" || record.kind === "text" ? record.kind : "single";
    const required = record.required === true;
    const reason = typeof record.reason === "string" ? record.reason : undefined;
    const purpose = record.purpose === "confirm" ? "confirm" : record.purpose === "clarify" ? "clarify" : undefined;
    if (id === "" || question === "") continue;
    const options = Array.isArray(record.options)
      ? record.options.filter((option): option is Record<string, unknown> => typeof option === "object" && option !== null).map((option) => ({
          value: typeof option.value === "string" ? option.value : String(option.value ?? ""),
          label: typeof option.label === "string" ? option.label : String(option.label ?? option.value ?? ""),
          ...(typeof option.description === "string" ? { description: option.description } : {}),
        }))
      : undefined;
    out.push({ id, question, kind, ...(options === undefined ? {} : { options }), required, ...(reason === undefined ? {} : { reason }), ...(purpose === undefined ? {} : { purpose }) });
    if (out.length >= 3) break;
  }
  return out;
}

/** 历史里留一小段：协议不进历史（当前协议单独给），说明只留开头几句。 */
export function historyEntry(role: HistoryEntry["role"], text: string, max = 300): HistoryEntry {
  const flat = text.replace(/\s+/g, " ").trim();
  return { role, text: flat.length > max ? `${flat.slice(0, max)}…` : flat };
}
