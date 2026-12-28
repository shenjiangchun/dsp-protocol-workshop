/**
 * 重复识别：新建服务之前，看已有的服务里有没有和这份协议做同一件事的。
 *
 * 纯函数：一份协议（或从协议折算出的画像）+ 一组已有服务的画像 → 按相似度排序的候选，每个候选带一句“为什么像”。
 * 不碰注册表：取已有服务、取版本是装配层的事（见 adapters/console/similar.ts）。
 *
 * 规则（四路信号各自加权，相加后封顶 1；低于 SIMILAR_MIN 的不列出）：
 *   1. 表    0.45 × 重叠度。同一个数据源的同名表算同一张表；重叠度 = 共有的表 ÷ 两边较少一边的表数。
 *            两边都要查表才计：都不查表（纯 formula、嵌套调用）时没有这一路。
 *   2. 接口  0.50：方法相同且路径相同（花括号里的路径参数名不计，/v1/x/{id} 与 /v1/x/{code} 算同一条）；
 *            否则静态段有一半以上相同（/v1/sales/region-summary 与 /v1/sales/region-summary-v2）记 0.2。
 *   3. 文字  0.35 × 重叠度。名称、描述、标签、意图问题的关键词：中文按相邻两个汉字、英文按单词，去掉填充词；
 *            重叠度算法同表。
 *   4. 标识  0.60：协议 id 只差后缀（sales.region.summary 与 sales.region.summary-v2、_v2、.v2、2，分隔符与大小写不计）；
 *            否则 id 的段落有一半以上相同（sales.region.summary 与 sales.region.brief）记 0.15。
 * 表与接口是硬信号：重叠度高时单独一路就过线。文字与标识是软信号：权重大的一档（id 只差后缀）能单独过线，
 * 其余要两路同时命中，或叠加在表、接口上才过线——只凭“都提到客户”不会提示重复。
 */
import { caliberOf } from "../protocol/caliber.ts";
import type { CaliberOptions } from "../protocol/caliber.ts";
import type { ProtocolDoc } from "../protocol/model.ts";

/** 参与比较的一份协议：要新建的草稿，或已有服务的某个版本。 */
export interface SimilarProfile {
  id: string;
  name: string;
  description: string;
  tags: string[];
  /** sql 步骤用到的数据源。 */
  datasources: string[];
  /** sql 步骤用到的表（数据源加表名才算同一张表）。 */
  tables: Array<{ datasource: string; table: string }>;
  /** 对外的接口：方法与路径。 */
  apis: Array<{ method: string; path: string }>;
  /** 意图问题与改写。 */
  questions: string[];
  /** 已有服务的状态与版本号；草稿没有。只是原样带到候选里给页面显示。 */
  status?: string;
  version?: number;
}

export interface SimilarCandidate {
  serviceId: string;
  name: string;
  /** 0 到 1。 */
  score: number;
  /** 为什么像：一句话，由命中的信号按强弱拼成。 */
  reason: string;
  /** 命中的信号，每条一句。 */
  signals: string[];
  status?: string;
  version?: number;
}

/** 各路的权重。 */
export const SIMILAR_WEIGHT = Object.freeze({ tables: 0.45, path: 0.5, pathAlike: 0.2, text: 0.35, idStem: 0.6, idSegments: 0.15 });
/** 过线的最低相似度。 */
export const SIMILAR_MIN = 0.3;
/** 默认最多列出几个候选。 */
export const SIMILAR_LIMIT = 5;

export interface SimilarOptions {
  /** 不参与比较的服务标识：给已有服务出新版本时把它自己排除掉。 */
  excludeId?: string;
  limit?: number;
}

// ───────────── 画像 ─────────────

const tableKey = (table: { datasource: string; table: string }): string => `${table.datasource.toLowerCase()}\u0000${table.table.toLowerCase()}`;

/** 协议 → 画像。解析不出协议时返回 undefined。 */
export function profileOf(doc: ProtocolDoc | undefined, extra: Pick<SimilarProfile, "status" | "version"> = {}, options: CaliberOptions = {}): SimilarProfile | undefined {
  if (doc === undefined) return undefined;
  const seen = new Set<string>();
  const tables: SimilarProfile["tables"] = [];
  for (const table of caliberOf(doc, options).tables) {
    if (seen.has(tableKey(table))) continue;
    seen.add(tableKey(table));
    tables.push({ datasource: table.datasource, table: table.table });
  }
  return {
    id: doc.id,
    name: doc.meta.name,
    description: doc.meta.description ?? "",
    tags: [...doc.meta.tags],
    datasources: [...new Set(tables.map((table) => table.datasource).filter((datasource) => datasource !== ""))].sort(),
    tables,
    apis: doc.expose.flatMap((expose) => (expose.kind === "api" ? [{ method: expose.method.toUpperCase(), path: expose.urlPath }] : [])),
    questions: doc.intent === undefined ? [] : [doc.intent.question, ...doc.intent.paraphrases].filter((question) => question.trim() !== ""),
    ...extra,
  };
}

// ───────────── 各路信号 ─────────────

/** 重叠度：共有的 ÷ 较少一边的。任一边为空时是 0。 */
function overlap(a: ReadonlySet<string>, b: ReadonlySet<string>): { shared: number; ratio: number } {
  const smaller = Math.min(a.size, b.size);
  if (smaller === 0) return { shared: 0, ratio: 0 };
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return { shared, ratio: shared / smaller };
}

/** 路径的段落：花括号里的路径参数统一成 {}，其余小写。 */
const pathSegments = (path: string): string[] => path.split("/").filter((segment) => segment !== "").map((segment) => (/^\{.*\}$/.test(segment) ? "{}" : segment.toLowerCase()));

/** 结尾的版本、副本类后缀：v2、2、copy、backup、副本、备份……可以连续出现（-v2-copy）。 */
const ID_SUFFIX = /(?:v\d+|\d+|copy|cop\d*|backup|bak|old|new|test|demo|tmp|temp|final|副本|备份|测试|新版|旧版)+$/i;

/** 标识的主干：小写、分隔符与空白抹平，再去掉结尾的版本、副本类后缀。 */
export function idStem(id: string): string {
  let text = id.toLowerCase().replace(/[^\p{Script=Han}a-z0-9]+/gu, " ").trim();
  let previous = "";
  while (previous !== text) {
    previous = text;
    text = text.replace(ID_SUFFIX, "").trim();
  }
  return text.replace(/\s+/g, "");
}

const idSegments = (id: string): Set<string> => new Set(id.toLowerCase().split(/[^\p{Script=Han}a-z0-9]+/u).filter((segment) => segment !== ""));

/** 填充词：在哪个服务的描述里都会出现，分不出彼此。 */
const STOP_WORDS: ReadonlySet<string> = new Set([
  "the", "a", "an", "and", "or", "of", "by", "for", "to", "in", "on", "with", "from", "per", "n", "top", "v", "vs",
  "可以", "默认", "每个", "取前", "按关", "最多", "至少", "以及", "或者", "不是", "没有", "就是", "这个", "那个", "一个", "一份", "一条", "一张",
]);

/**
 * 关键词：英文与数字按单词（至少两个字符，纯数字不算），中文按相邻的两个汉字；去掉填充词。
 * 中文不分词，双字能兼顾“大区”“销售”“汇总”这类词与没见过的组合，代价是词与词的交界处会多出“区销”这样的噪声双字——两边对称，不影响重叠度。
 */
export function keywordsOf(text: string): Set<string> {
  const lowered = text.toLowerCase();
  const out = new Set<string>();
  for (const match of lowered.matchAll(/[a-z][a-z0-9_]+/g)) {
    const word = match[0];
    if (!STOP_WORDS.has(word)) out.add(word);
  }
  for (const match of lowered.matchAll(/\p{Script=Han}+/gu)) {
    const run = match[0];
    if (run.length === 1) {
      if (!STOP_WORDS.has(run)) out.add(run);
      continue;
    }
    for (let i = 0; i + 1 < run.length; i++) {
      const pair = run.slice(i, i + 2);
      if (!STOP_WORDS.has(pair)) out.add(pair);
    }
  }
  return out;
}

/**
 * 把连续命中的双字拼回词，给“为什么像”用：各大、大区、区销、销售 → 各大区销售。
 * 被更长的词包含的短词不再单列（“各大区销售汇总”已经说明了“大区”“汇总”）。
 */
function phrasesOf(shared: ReadonlySet<string>, text: string): string[] {
  const found: string[] = [];
  for (const match of text.toLowerCase().matchAll(/\p{Script=Han}+/gu)) {
    const run = match[0];
    let start = -1;
    for (let i = 0; i < run.length; i++) {
      const hit = i + 1 < run.length && shared.has(run.slice(i, i + 2));
      if (hit && start < 0) start = i;
      if (!hit && start >= 0) {
        found.push(run.slice(start, i + 1));
        start = -1;
      }
    }
    if (start >= 0) found.push(run.slice(start));
  }
  for (const match of text.toLowerCase().matchAll(/[a-z][a-z0-9_]+/g)) if (shared.has(match[0])) found.push(match[0]);
  return [...new Set(found)].filter((phrase) => !found.some((other) => other !== phrase && other.includes(phrase)));
}

const profileText = (profile: SimilarProfile): string => [profile.name, profile.description, profile.tags.join(" "), profile.questions.join(" ")].join("\n");

interface Signal {
  weight: number;
  text: string;
}

function signalsBetween(draft: SimilarProfile, other: SimilarProfile, draftWords: Set<string>): Signal[] {
  const signals: Signal[] = [];

  // 1. 表
  const mine = new Map(draft.tables.map((table) => [tableKey(table), table]));
  const theirs = new Map(other.tables.map((table) => [tableKey(table), table]));
  const sharedTables = [...mine.keys()].filter((key) => theirs.has(key));
  if (mine.size > 0 && theirs.size > 0 && sharedTables.length > 0) {
    const ratio = sharedTables.length / Math.min(mine.size, theirs.size);
    const shown = sharedTables.slice(0, 3).map((key) => `${mine.get(key)?.datasource}.${mine.get(key)?.table}`);
    signals.push({ weight: SIMILAR_WEIGHT.tables * ratio, text: `查同样的表：${shown.join("、")}${sharedTables.length > 3 ? ` 等 ${sharedTables.length} 张` : ""}` });
  }

  // 2. 接口
  let exact: { method: string; path: string } | undefined;
  let alike: { method: string; path: string } | undefined;
  for (const api of draft.apis) {
    const segments = pathSegments(api.path);
    for (const candidate of other.apis) {
      if (candidate.method !== api.method) continue;
      const theirs2 = pathSegments(candidate.path);
      if (segments.join("/") === theirs2.join("/") && exact === undefined) exact = candidate;
      const staticMine = segments.filter((segment) => segment !== "{}");
      const staticTheirs = theirs2.filter((segment) => segment !== "{}");
      const staticShared = staticMine.filter((segment) => staticTheirs.includes(segment)).length;
      const smaller = Math.min(staticMine.length, staticTheirs.length);
      if (smaller > 0 && staticShared / smaller >= 0.5 && alike === undefined && segments.join("/") !== theirs2.join("/")) alike = candidate;
    }
  }
  if (exact !== undefined) signals.push({ weight: SIMILAR_WEIGHT.path, text: `接口相同：${exact.method} ${exact.path}` });
  else if (alike !== undefined) signals.push({ weight: SIMILAR_WEIGHT.pathAlike, text: `接口路径相近：${alike.method} ${alike.path}` });

  // 3. 文字
  const words = overlap(draftWords, keywordsOf(profileText(other)));
  if (words.shared > 0) {
    const phrases = phrasesOf(draftWords, profileText(other));
    signals.push({ weight: SIMILAR_WEIGHT.text * words.ratio, text: `名称与描述关键词重合：${phrases.slice(0, 4).join("、")}${phrases.length > 4 ? " 等" : ""}` });
  }

  // 4. 标识
  if (idStem(draft.id) === idStem(other.id)) signals.push({ weight: SIMILAR_WEIGHT.idStem, text: `标识只差后缀：${other.id}` });
  else {
    const mine2 = idSegments(draft.id);
    const theirs2 = idSegments(other.id);
    const shared = [...mine2].filter((segment) => theirs2.has(segment));
    const union = new Set([...mine2, ...theirs2]).size;
    if (shared.length > 0 && shared.length / union >= 0.5) signals.push({ weight: SIMILAR_WEIGHT.idSegments, text: `标识同出一域：${shared.join(".")}` });
  }
  return signals.sort((a, b) => b.weight - a.weight);
}

// ───────────── 对外 ─────────────

/**
 * 和 draft 相似的已有服务：按相似度从高到低（并列时按标识），最多 limit 个，低于 SIMILAR_MIN 的不列。
 * excludeId 指向的服务（通常就是草稿要升级的那个）不参与。
 */
export function findSimilar(draft: SimilarProfile, existing: readonly SimilarProfile[], options: SimilarOptions = {}): SimilarCandidate[] {
  const limit = options.limit ?? SIMILAR_LIMIT;
  const draftWords = keywordsOf(profileText(draft));
  const out: SimilarCandidate[] = [];
  for (const other of existing) {
    if (other.id === draft.id || other.id === options.excludeId) continue;
    const signals = signalsBetween(draft, other, draftWords);
    const score = Math.min(1, signals.reduce((sum, signal) => sum + signal.weight, 0));
    if (score < SIMILAR_MIN) continue;
    const candidate: SimilarCandidate = { serviceId: other.id, name: other.name, score, reason: signals.map((signal) => signal.text).join("；"), signals: signals.map((signal) => signal.text) };
    if (other.status !== undefined) candidate.status = other.status;
    if (other.version !== undefined) candidate.version = other.version;
    out.push(candidate);
  }
  return out.sort((a, b) => b.score - a.score || (a.serviceId < b.serviceId ? -1 : a.serviceId > b.serviceId ? 1 : 0)).slice(0, Math.max(0, limit));
}
