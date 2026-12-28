/**
 * 离线规则版智能体的“听话”：把一句话拆成分句，按写死的说法认出模板、目标服务与修改。
 *
 * 每条规则都是一个正则加一句话说明。认不出的分句如实回报，不猜。
 */
import type { Mods, TemplateId } from "../types.ts";

export interface ServiceRef {
  id: string;
  name: string;
}

export interface Parsed {
  template?: TemplateId;
  /** 点名要修改的已有服务。 */
  target?: string;
  mods: Mods;
  understood: string[];
  missed: string[];
}

const SPLIT = /[\n，,。；;：:！!？?]/u;

/** 模板的识别：any 里命中任意一个，且 all 里全部命中。先试专门的词，最后是大区。 */
const TEMPLATE_RULES: ReadonlyArray<{ id: TemplateId; any: RegExp[]; all: RegExp[] }> = [
  { id: "contactDetail", any: [/联系/, /电话/], all: [] },
  { id: "crmActivity", any: [/活动/, /CRM/i], all: [] },
  { id: "customerRank", any: [/排行/, /排名/, /前\s*\d+\s*名/, /top\s*\d*/i, /榜单/, /头部/], all: [/客户/] },
  { id: "regionSummary", any: [/大区/, /达成率/, /销售汇总/], all: [] },
];

/** 各模板里可以用中文点名的排序字段。 */
const SORT_FIELDS: Readonly<Record<TemplateId, Readonly<Record<string, string>>>> = {
  regionSummary: { 销售额: "amount", 同比: "yoy", 达成率: "attainment", 目标: "target", 大区: "region_code" },
  customerRank: { 销售额: "sales_amt", 订单数: "order_cnt", 占比: "share", 客户名称: "customer_name", 大区: "region_code" },
  crmActivity: { 花费: "cost_amt", 费用: "cost_amt", 成本: "cost_amt", 活动次数: "activity_cnt", 平均花费: "avg_cost", 客户: "customer_code" },
  contactDetail: { 联系日期: "last_contact_date", 客户名称: "customer_name" },
};

/** 客套话与虚词：去掉之后还剩东西才算没看懂。 */
const FILLER = [
  "能不能", "可以", "帮我做", "做一个", "做个", "弄一个", "弄个", "我想", "我要", "我们", "你好", "您好", "请", "帮我", "麻烦", "新建", "创建", "生成",
  "数据服务", "服务", "接口", "一个", "这个", "那个", "给我", "出来", "一下", "统计", "汇总", "查询", "报表", "数据", "信息", "情况", "相关", "有关",
  "的", "了", "和", "与", "及", "或", "各", "每", "等", "有", "是", "在", "把", "将", "都", "还", "再", "也", "对", "从", "到", "用", "做", "弄", "出",
  "个", "按", "看", "要", "它", "改", "我", "吧", "啊", "呢", "修改", "改一下", "改改", "优化", "调整", "更新", "升级", "一点", "些", "吗",
];

/** 模板自己的业务词：从分句里剔掉，剩下的才是没看懂的部分。 */
const TEMPLATE_WORDS: Readonly<Record<TemplateId, readonly string[]>> = {
  regionSummary: ["各大区销售汇总", "大区", "销售", "达成率", "目标", "同比", "月度", "年度", "近", "达标"],
  customerRank: ["客户销售排行", "客户", "排行", "排名", "榜单", "销售", "订单", "头部", "TOP", "top", "Top", "名", "额"],
  crmActivity: ["客户活动汇总", "活动", "CRM", "crm", "市场", "花费", "费用", "成本", "次数", "渠道", "类型"],
  contactDetail: ["客户联系明细", "联系", "电话", "明细", "客户", "记录", "最近"],
};

/** 长的客套话先剔，免得“改”把“修改”拆坏。 */
const FILLER_SORTED: readonly string[] = [...FILLER].sort((a, b) => b.length - a.length);

interface Context {
  template: TemplateId;
  target?: string;
  services: readonly ServiceRef[];
}

interface Rule {
  re: RegExp;
  /** 认出后写进修改，并返回一句话说明；返回 undefined 表示这条不适用。 */
  apply: (m: RegExpMatchArray, mods: Mods, ctx: Context) => string | undefined;
}

const CN_DIGITS: Readonly<Record<string, number>> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const NUM = "(\\d{1,3}|[一二两三四五六七八九十]{1,3})";

/** 中文数字转阿拉伯数字：支持到二十几，以及“八”“一二”这类没有“十”的写法。 */
function number(word: string | undefined): number {
  if (word === undefined) return 0;
  if (/^\d+$/u.test(word)) return Number(word);
  const digit = (ch: string): number => CN_DIGITS[ch] ?? 0;
  if (!word.includes("十")) return [...word].reduce((acc, ch) => acc * 10 + digit(ch), 0);
  const [head, tail] = word.split("十");
  const tens = head === undefined || head === "" ? 1 : digit(head);
  const ones = tail === undefined || tail === "" ? 0 : digit(tail);
  return tens * 10 + ones;
}

const RATE_UNIT: Readonly<Record<string, string>> = { s: "s", 秒: "s", min: "min", 分钟: "min", h: "h", 小时: "h" };
const CACHE_UNIT: Readonly<Record<string, string>> = { s: "s", 秒: "s", m: "m", 分钟: "m", h: "h", 小时: "h" };

const isRankOrSummary = (ctx: Context): boolean => ctx.template === "regionSummary" || ctx.template === "customerRank";

/** 定时任务的入参：按模板给一个合理的默认值。 */
function scheduleArgs(mods: Mods): Record<string, string> {
  if (mods.monthsDefault !== undefined) return { months: String(Math.min(3, mods.monthsDefault)) };
  if (mods.daysDefault !== undefined) return { days: String(Math.min(30, mods.daysDefault)) };
  return {};
}

const RULES: readonly Rule[] = [
  // 目标：点名修改哪个服务
  {
    re: /(修改|升级|更新|调整|优化|改一下|改改)\s*[「“"]?([^」”"'，。]{2,30})?[」”"]?/u,
    apply: (m, _mods, ctx) => {
      const named = (m[2] ?? "").trim();
      const hit = named === "" ? undefined : ctx.services.find((s) => named.includes(s.name) || named.includes(s.id));
      if (hit === undefined) return undefined;
      ctx.target = hit.id;
      // 认出目标不算一处修改，不进“听懂了”的清单
      return undefined;
    },
  },
  // 月数
  {
    re: new RegExp(`月数\\s*(?:的)?\\s*(?:默认|改成|改为|设为|调成)\\s*${NUM}`, "u"),
    apply: (m, mods) => {
      mods.monthsDefault = number(m[1]);
      return `统计月数默认 ${mods.monthsDefault}`;
    },
  },
  {
    re: new RegExp(`(?:默认|近|最近|统计|看)\\s*${NUM}\\s*个?\\s*月`, "u"),
    apply: (m, mods, ctx) => {
      if (!isRankOrSummary(ctx)) return undefined;
      mods.monthsDefault = number(m[1]);
      return `统计月数默认 ${mods.monthsDefault}`;
    },
  },
  {
    re: new RegExp(`月数\\s*(?:的)?\\s*范围\\s*(?:改成|改为|设为|是|为|在)?\\s*${NUM}\\s*(?:到|至|~|～|－|-|—|…|和)\\s*${NUM}`, "u"),
    apply: (m, mods) => {
      mods.monthsRange = `${number(m[1])},${number(m[2])}`;
      return `统计月数范围 ${mods.monthsRange}`;
    },
  },
  // 天数
  {
    re: new RegExp(`(?:默认|近|最近|统计|看)\\s*${NUM}\\s*天`, "u"),
    apply: (m, mods, ctx) => {
      if (ctx.template !== "crmActivity") return undefined;
      mods.daysDefault = number(m[1]);
      return `统计天数默认 ${mods.daysDefault}`;
    },
  },
  // 大区入参
  {
    re: /(?:去掉|不要|取消|删掉|不用)\s*(?:按)?大区/u,
    apply: (m, mods) => {
      mods.region = false;
      return "去掉大区入参";
    },
  },
  {
    re: /(?:可以|能|支持|加上?|带上?|恢复)\s*(?:按)?大区(?:筛选|入参|参数|过滤)?/u,
    apply: (m, mods) => {
      mods.region = true;
      return "保留按大区筛选";
    },
  },
  // 客户入参（活动汇总）
  {
    re: /(?:去掉|不要|取消|删掉|不用)\s*(?:按)?客户(?:编码)?(?:筛选|入参|参数|过滤)?/u,
    apply: (m, mods, ctx) => {
      if (ctx.template !== "crmActivity") return undefined;
      mods.customer = false;
      return "去掉客户入参";
    },
  },
  // 关键字入参（联系明细）
  {
    re: /(?:可以|能|支持)\s*(?:按|用)?\s*(?:关键字|关键词|名称|名字)\s*(?:搜|搜索|筛选|查|过滤|找)/u,
    apply: (m, mods, ctx) => {
      if (ctx.template !== "contactDetail") return undefined;
      mods.keyword = true;
      return "支持按关键字搜索";
    },
  },
  {
    re: /(?:去掉|不要|取消|删掉|不用)\s*(?:关键字|关键词)/u,
    apply: (m, mods, ctx) => {
      if (ctx.template !== "contactDetail") return undefined;
      mods.keyword = false;
      return "去掉关键字入参";
    },
  },
  // 取前几名
  {
    re: new RegExp(`(?:前|取前|默认取|默认前|只看|只要|只取|默认|返回)\\s*${NUM}\\s*(?:名|条|个客户|位|家)`, "u"),
    apply: (m, mods, ctx) => {
      if (ctx.template !== "customerRank") return undefined;
      mods.topN = number(m[1]);
      return `默认取前 ${mods.topN} 名`;
    },
  },
  {
    re: /top\s*n?\s*(?:默认|改成|改为|设为)?\s*(\d{1,3})/iu,
    apply: (m, mods, ctx) => {
      if (ctx.template !== "customerRank") return undefined;
      mods.topN = Number(m[1]);
      return `默认取前 ${mods.topN} 名`;
    },
  },
  // 排序
  {
    re: /按\s*([\u4e00-\u9fa5A-Za-z_]{2,6}?)\s*(降序|从高到低|倒序|从大到小|升序|从低到高|从小到大)/u,
    apply: (m, mods, ctx) => {
      const field = SORT_FIELDS[ctx.template][m[1] ?? ""];
      if (field === undefined) return undefined;
      const desc = /降序|高到低|倒序|大到小/u.test(m[2] ?? "");
      mods.sort = { field, desc };
      return `按${m[1]}${desc ? "降序" : "升序"}`;
    },
  },
  // MCP：否定在前；肯定里的“要”前面不能是“不”
  {
    re: /(?:不要|去掉|关闭|取消|删掉|不)\s*(?:暴露到|暴露成|发布到|发布成|开)?\s*MCP/iu,
    apply: (m, mods) => {
      mods.mcp = false;
      return "去掉 MCP 暴露";
    },
  },
  {
    re: /(?:加上?|开启|打开|同时|也|(?<![不没])要|发布到|发布成|暴露成|暴露为|暴露到)\s*(?:成|为|到)?\s*MCP/iu,
    apply: (m, mods) => {
      mods.mcp = true;
      return "同时暴露为 MCP 工具";
    },
  },
  // 接口路径
  {
    re: /(?:接口)?(?:路径|地址)\s*(?:改成|改为|设为|换成|用|是|=)?\s*(\/[\w\-./]+)/u,
    apply: (m, mods) => {
      mods.apiPath = m[1];
      return `接口路径改成 ${m[1]}`;
    },
  },
  // 限流
  {
    re: new RegExp(`限流\\s*(\\d+)\\s*\\/\\s*(s|min|h|秒|分钟|小时)`, "iu"),
    apply: (m, mods) => {
      mods.rate = `${m[1]}/${RATE_UNIT[(m[2] ?? "min").toLowerCase()] ?? "min"}`;
      return `限流 ${mods.rate}`;
    },
  },
  {
    re: /每(分钟|秒|小时)(?:最多)?\s*(\d+)\s*次/u,
    apply: (m, mods) => {
      mods.rate = `${m[2]}/${RATE_UNIT[m[1] ?? "分钟"] ?? "min"}`;
      return `限流 ${mods.rate}`;
    },
  },
  // 缓存：否定在前；数字可以在“缓存”前面
  {
    re: /(?:不要|关闭|去掉|取消|不)\s*缓存/u,
    apply: (m, mods) => {
      mods.cache = false;
      return "不缓存";
    },
  },
  {
    re: /(?:缓存\s*(\d+)\s*(秒|分钟|小时|s|m|h)|(\d+)\s*(秒|分钟|小时)\s*的?\s*缓存)/iu,
    apply: (m, mods) => {
      const count = m[1] ?? m[3] ?? "";
      const word = (m[2] ?? m[4] ?? "m").toLowerCase();
      mods.cache = `${count}${CACHE_UNIT[word] ?? "m"}`;
      return `缓存 ${count} ${m[2] ?? m[4]}`;
    },
  },
  // 定时：否定在前
  {
    re: /(?:去掉|不要|取消|删掉|不用)\s*(?:定时|每天|每周|调度)/u,
    apply: (m, mods) => {
      mods.schedule = undefined;
      return "去掉定时";
    },
  },
  {
    re: new RegExp(`每个?工作日(?:早上|上午)?\\s*(?:${NUM})?\\s*点?(?:\\s*(\\d{1,2}|[一二三四五六七八九十]{1,3})\\s*分)?`, "u"),
    apply: (m, mods) => {
      const hour = m[1] === undefined ? 8 : number(m[1]);
      mods.schedule = { cron: `${number(m[2])} ${hour} * * 1-5`, args: scheduleArgs(mods) };
      return `每个工作日 ${hour} 点定时生成`;
    },
  },
  {
    re: new RegExp(`每周([一二三四五六日天])(?:早上|上午|下午|晚上|凌晨)?\\s*(?:${NUM})?\\s*点(?:\\s*(\\d{1,2}|[一二三四五六七八九十]{1,3})\\s*分)?`, "u"),
    apply: (m, mods) => {
      const day = "日一二三四五六".indexOf(m[1] ?? "一");
      const hour = m[2] === undefined ? 8 : number(m[2]);
      mods.schedule = { cron: `${number(m[3])} ${hour} * * ${day}`, args: scheduleArgs(mods) };
      return `每周${m[1]} ${hour} 点定时生成`;
    },
  },
  {
    re: new RegExp(`每天(?:早上|上午|下午|晚上|凌晨)?\\s*(?:${NUM})\\s*点(?:\\s*(\\d{1,2}|[一二三四五六七八九十]{1,3})\\s*分)?`, "u"),
    apply: (m, mods) => {
      mods.schedule = { cron: `${number(m[2])} ${number(m[1])} * * *`, args: scheduleArgs(mods) };
      return `每天 ${number(m[1])} 点定时生成`;
    },
  },
  {
    re: /(?:加(?:上)?|(?<![不没])要|开)\s*(?:一个)?\s*定时(?:任务)?/u,
    apply: (m, mods) => {
      mods.schedule ??= { cron: "0 8 * * *", args: scheduleArgs(mods) };
      return "每天 8 点定时生成";
    },
  },
  // 达成率：否定在前；肯定里的“算”前面不能是“不”
  {
    re: /(?:不要|去掉|不用|不算|不包含)\s*(?:目标)?(?:达成率|达标率)/u,
    apply: (m, mods, ctx) => {
      if (ctx.template !== "regionSummary") return undefined;
      mods.attainment = false;
      return "不算目标达成率";
    },
  },
  {
    re: /(?:加上?|(?<![不没])要|(?<![不])算|带上?)\s*(?:上)?\s*(?:目标)?(?:达成率|达标率)/u,
    apply: (m, mods, ctx) => {
      if (ctx.template !== "regionSummary") return undefined;
      mods.attainment = true;
      return "算上目标达成率";
    },
  },
  // 名称与描述
  {
    re: /(?:改名叫|改名为|改名|名称改成|名字改成|改叫|叫(?:做)?)\s*[「“"']?([^」”"'\s，。]{2,20})/u,
    apply: (m, mods) => {
      mods.name = m[1];
      return `名称改成「${m[1]}」`;
    },
  },
  {
    re: /(?:描述|说明)\s*(?:改成|改为|设为|是)\s*[「“"']?([^」”"']{2,60})/u,
    apply: (m, mods) => {
      mods.description = m[1]?.trim();
      return "更新了描述";
    },
  },
];

/** 认模板：从专门到宽泛。 */
export function detectTemplate(message: string): TemplateId | undefined {
  for (const rule of TEMPLATE_RULES) {
    if (rule.all.every((re) => re.test(message)) && rule.any.some((re) => re.test(message))) return rule.id;
  }
  return undefined;
}

/** 分句里去掉服务名、客套话、模板业务词与已认出的说法之后剩下的内容。 */
function residue(clause: string, template: TemplateId | undefined, services: readonly ServiceRef[]): string {
  let text = clause;
  for (const service of services) text = text.split(service.name).join("").split(service.id).join("");
  for (const word of template === undefined ? [] : TEMPLATE_WORDS[template]) text = text.split(word).join("");
  for (const word of FILLER_SORTED) text = text.split(word).join("");
  for (const rule of RULES) text = text.replace(new RegExp(rule.re.source, rule.re.flags.includes("g") ? rule.re.flags : rule.re.flags + "g"), "");
  for (const word of FILLER_SORTED) text = text.split(word).join("");
  return text.replace(/[\s\d，,。.、:：/()（）「」]/gu, "").trim();
}

/**
 * 解析一句话。draft 是上一轮的草稿（接着聊时沿用模板与目标）；services 用来认点名的服务。
 * 返回的 template 在点名修改已有服务时为空，目标在 target 里。
 */
export function parseMessage(message: string, draft: { template?: TemplateId; target?: string }, services: readonly ServiceRef[]): Parsed {
  const ctx: Context = { template: draft.template ?? detectTemplate(message) ?? "regionSummary", target: draft.target, services };
  const mods: Mods = {};
  const understood: string[] = [];
  const missed: string[] = [];
  const clauses = message.split(SPLIT).map((text) => text.trim()).filter((text) => text !== "");

  for (const clause of clauses) {
    let matched = false;
    for (const rule of RULES) {
      const m = rule.re.exec(clause);
      if (m === null) continue;
      const said = rule.apply(m, mods, ctx);
      if (said === undefined) continue;
      matched = true;
      if (!understood.includes(said)) understood.push(said);
    }
    // 认出了修改的分句算听懂；其余的看去掉业务词与客套话后还剩不剩东西
    if (!matched && residue(clause, ctx.target === undefined ? ctx.template : undefined, services) !== "") missed.push(clause);
  }

  return { template: ctx.target === undefined ? ctx.template : undefined, target: ctx.target, mods, understood, missed };
}
