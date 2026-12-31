// 模型版智能体的前半段：提示词、示例、回复解析、生成与修复回路。模型一律用假的，测试不碰网关。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createConsoleState } from "../src/adapters/console/index.ts";
import type { ConsoleState } from "../src/adapters/console/state.ts";
import { EXAMPLES, QUERY_CUSTOMER_RANK } from "../src/adapters/console/agent/model/examples.ts";
import { generate, remindMessage, repairMessage } from "../src/adapters/console/agent/model/generate.ts";
import { systemPrompt } from "../src/adapters/console/agent/model/prompt.ts";
import { historyEntry, parseReply } from "../src/adapters/console/agent/model/reply.ts";
import type { CompleteRequest } from "../src/platform/model-gateway/client.ts";
import { createCompiler } from "../src/adapters/compiler.ts";
import type { CompileResult } from "../src/runtime-contract.ts";
import { consoleEnv } from "../src/adapters/console/demodata.ts";

/** 按剧本回答的假模型：每次调用取下一条；用完了重复最后一条。记下每次的请求，供断言。 */
function fakeModel(script: readonly string[]): { complete(req: CompleteRequest): Promise<CompleteResult>; requests: CompleteRequest[] } {
  const requests: CompleteRequest[] = [];
  let index = 0;
  return {
    requests,
    async complete(req) {
      requests.push(req);
      const text = script[Math.min(index, script.length - 1)] ?? "";
      index += 1;
      return { text, stopReason: "end_turn", tokensIn: 120, tokensOut: 240, elapsedMs: 4 };
    },
  };
}

interface CompleteResult {
  text: string;
  stopReason: string;
  tokensIn: number;
  tokensOut: number;
  elapsedMs: number;
}

const reply = (prose: string, xml?: string, meta?: unknown): string =>
  [prose, ...(xml === undefined ? [] : ["```xml", xml.trim(), "```"]), ...(meta === undefined ? [] : ["```json", JSON.stringify(meta), "```"])].join("\n\n");

const FIXED_NOW = (): Date => new Date("2026-12-26T08:00:00Z");

describe("提示词", () => {
  it("query 风格：教 <query>，手写 <sql> 只是逃生口；带规则、示例与回复格式", () => {
    const prompt = systemPrompt("query");
    assert.match(prompt, /## sql 步骤：用 <query> 声明要什么/);
    assert.match(prompt, /### 什么时候手写 <sql>/);
    assert.match(prompt, /## 工作规则/);
    assert.match(prompt, /## 回复格式/);
    assert.match(prompt, /<query>/);
    assert.match(prompt, /id="customer\.sales\.rank"/);
    assert.doesNotMatch(prompt, /## sql 步骤：手写 SQL/);
    // 相对时间的口径写进了提示词：每次调用时算，默认只算走完的整期
    assert.match(prompt, /每次调用时按当次时间求值/);
    assert.match(prompt, /默认只算已经走完的整期/);
  });

  it("sql 风格（对照组）：只教手写，不出现 <query>", () => {
    const prompt = systemPrompt("sql");
    assert.match(prompt, /## sql 步骤：手写 SQL/);
    assert.doesNotMatch(prompt, /<query>/);
    assert.match(prompt, /上下界都要写/);
  });

  it("两种风格都不含制表符与代码块以外的反引号，长度在两万字符以内", () => {
    for (const style of ["query", "sql"] as const) {
      const prompt = systemPrompt(style);
      assert.doesNotMatch(prompt, /\t/);
      assert.equal((prompt.match(/```/g) ?? []).length, 4, `${style}：两份示例各一对代码块围栏，其余部分不用围栏`);
      assert.ok(prompt.length < 20_000, `${style} 风格的提示词 ${prompt.length} 字符，太长`);
    }
  });

  it("暴露方式跟着用户的要求走：规则写明，示例也只暴露要求的方式（模型会照抄示例）", () => {
    const prompt = systemPrompt("query");
    assert.match(prompt, /只给一个 HTTP 接口，不要自行加 MCP 工具或定时任务/);
    assert.match(prompt, /用户要的现状已经满足、不用改时[^\n]*照样输出完整的协议，并在说明的第一句讲明“已经是这样，这次没有改动”，不要写成你新加的/);
    // 下载与正文的交付方式、从外部接口的 JSON 里取字段的写法：提示词里要教，模型才会照着写
    assert.match(prompt, /csv、xlsx 等文件、用户要“下载”时写 as="download"/);
    assert.match(prompt, /md、txt 这类正文写 as="content"/);
    assert.match(prompt, /<step id="pick" tool="expr" from="rate">/);
    assert.match(prompt, /完全看不出要什么数据时[^\n]*不要猜着写协议/);
    // 比值的分子分母要各自取到数（评测第十二轮的 c16：只有当期一段数据，模型硬凑出了同比增长率）
    assert.match(prompt, /分子和分母要各自真的取到数：同比、环比先照示例多取一段、拿到对比期的数，再相除/);
    // 意图确认（D187）：未明确要求生成时先确认，确认后再生成；现状询问直接回答
    assert.match(prompt, /只是询问信息[^\n]*先用第 3 步 questions 确认：purpose="confirm"/);
    assert.match(prompt, /用户确认“生成数据服务”后下一轮直接给完整协议、不再确认/);
    assert.match(prompt, /按当前协议回答具体内容/);
    // 第一份示例的用户没提大模型：不暴露 MCP；第二份的用户要了给大模型当工具：才有
    assert.doesNotMatch(EXAMPLES["query:各大区销售汇总"] ?? "", /<mcp\b/);
    assert.doesNotMatch(EXAMPLES["sql:各大区销售汇总"] ?? "", /<mcp\b/);
    assert.match(EXAMPLES["query:客户销售排行"] ?? "", /<mcp\b/);
    assert.match(prompt, /### 用户：做一个客户销售排行，默认取前 10 名，要能给大模型当工具用/);
  });

  it("评测里踩过的两个坑写进了参考：绝对区间的两端都包含；lag 要把上一期取进来", () => {
    const query = systemPrompt("query");
    assert.match(query, /两端都包含（闭区间）/);
    assert.match(query, /from="\{\{ inputs\.year \}\}-01" to="\{\{ inputs\.year \}\}-12"/);
    assert.match(query, /只取当期这一期时 lag 永远是空值/);
    const sql = systemPrompt("sql");
    assert.match(sql, /某一年的全年用字面量/);
    assert.match(sql, /只取当期时 LAG 是 NULL/);
  });
});

describe("提示词里的示例", () => {
  let state: ConsoleState;
  it("每一份都在演示环境里编译通过、零告警，并在演示数据源上运行出结果", async () => {
    state = await createConsoleState({ history: false, now: FIXED_NOW });
    for (const [name, xml] of Object.entries(EXAMPLES)) {
      const compiled = await state.compiler.compile(xml);
      assert.deepEqual(compiled.errors.map((issue) => issue.message), [], `${name} 有编译错误`);
      assert.deepEqual(compiled.warnings.map((issue) => issue.message), [], `${name} 有告警`);
      const run = await state.runtime.runDebug({ xml, inputs: name.includes("排行") ? { months: 6, topN: 3 } : { months: 6, region: "east" } });
      assert.equal(run.status, "ok", `${name} 运行失败：${run.issues.map((issue) => issue.message).join("；")}`);
      const table = run.outputs.items?.value;
      assert.ok(typeof table === "object" && table !== null && "rows" in table, `${name} 没有输出 items`);
      assert.ok((table as { rows: unknown[] }).rows.length > 0, `${name} 没有数据`);
    }
  });
});

describe("回复解析", () => {
  it("说明、xml 代码块、json 代码块各取所需", () => {
    const parsed = parseReply(reply("好的，我来做客户销售排行。\n- 取前 N 名", QUERY_CUSTOMER_RANK, { done: ["写了排行协议"], notDone: [] }));
    assert.equal(parsed.prose, "好的，我来做客户销售排行。\n· 取前 N 名");
    assert.ok(parsed.xml?.startsWith("<protocol"));
    assert.ok(parsed.xml?.endsWith("</protocol>"));
    assert.deepEqual(parsed.meta, { done: ["写了排行协议"], notDone: [] });
  });

  it("没有 json 块时 meta 为空；json 不是对象时也忽略", () => {
    assert.equal(parseReply(reply("说明", QUERY_CUSTOMER_RANK)).meta, undefined);
    assert.equal(parseReply("说明\n```json\n[1, 2]\n```").meta, undefined);
    assert.equal(parseReply("说明\n```json\n{\"done\": \"不是数组\"}\n```").meta?.done.length, 0);
  });

  it("协议不包在代码块里、语言标写成 XML、说明里带标题，都能取出来", () => {
    const raw = `## 做了什么\n好的。\n\n\`\`\`XML\n${QUERY_CUSTOMER_RANK}\n\`\`\`\n\n\`\`\`json\n{"done": ["甲"], "notDone": ["乙"]}\n\`\`\``;
    const parsed = parseReply(raw);
    assert.equal(parsed.prose, "做了什么\n好的。");
    assert.ok(parsed.xml?.includes('<param name="topN"'));
    assert.deepEqual(parsed.meta, { done: ["甲"], notDone: ["乙"] });
  });

  it("输出被截断：没有 </protocol> 时也把写了一半的协议交出去，让编译器去报不完整", () => {
    const raw = "说明\n```xml\n<protocol xmlns=\"urn:dsp:protocol:2\" id=\"a.b.c\">\n  <inputs/>\n  <flow>\n    <step id=\"s\" tool=\"expr\">";
    const parsed = parseReply(raw);
    assert.equal(parsed.prose, "说明");
    assert.ok(parsed.xml?.startsWith("<protocol"));
    assert.doesNotMatch(parsed.xml ?? "", /```/);
    assert.equal(parseReply("只说了话，没有协议。").xml, undefined);
  });

  it("说明或 json 里顺嘴提到 <protocol> 不算给出了协议（该拒绝的要拒绝对）", () => {
    const raw = "这个做不了：协议只能读。\n\n```json\n{\"done\": [], \"notDone\": [\"在 <protocol> 里删除客户\"]}\n```";
    assert.equal(parseReply(raw).xml, undefined);
    assert.deepEqual(parseReply(raw).meta?.notDone, ["在 <protocol> 里删除客户"]);
    // 前面一段是解释里贴的空壳，后面才是正文：取带正文的那个
    const two = "说明 <protocol></protocol> 不行。\n```xml\n<protocol xmlns=\"urn:dsp:protocol:2\" id=\"a.b\">\n  <flow/>\n</protocol>\n```";
    assert.ok(parseReply(two).xml?.includes("<flow"));
  });

  it("历史条目压成一行并截断", () => {
    assert.deepEqual(historyEntry("user", " 各大区\n销售汇总 "), { role: "user", text: "各大区 销售汇总" });
    assert.equal(historyEntry("agent", "长".repeat(400)).text.length, 301);
  });
});

describe("生成与修复回路", () => {
  const compiler = createCompiler(consoleEnv());
  const compile = (xml: string): CompileResult | Promise<CompileResult> => compiler.compile(xml);
  const broken = QUERY_CUSTOMER_RANK.replace('table="dwd_customer_sales_monthly"', 'table="dwd_customer_sales"');

  it("第一版有编译错误：把问题喂回去，第二版改对就停", async () => {
    const model = fakeModel([reply("第一版", broken), reply("第二版", QUERY_CUSTOMER_RANK, { done: ["改了表名"], notDone: [] })]);
    const result = await generate({ complete: (messages) => model.complete({ messages }), request: "要求", compile });
    assert.equal(result.ok, true);
    assert.equal(result.declined, false);
    assert.equal(result.rounds.length, 2);
    assert.equal(result.rounds[0]?.errors.length, 1);
    assert.deepEqual(result.final.errors, []);
    assert.equal(model.requests.length, 2);
    const turns = model.requests[1]?.messages ?? [];
    assert.equal(turns.length, 3);
    assert.equal(turns[1]?.role, "assistant");
    assert.equal(turns[2]?.role, "user");
    assert.match(turns[2]?.content ?? "", /发现 1 处问题/);
    assert.match(turns[2]?.content ?? "", /dwd_customer_sales/);
  });

  it("一次就对只调一次模型", async () => {
    const model = fakeModel([reply("好了", QUERY_CUSTOMER_RANK)]);
    const result = await generate({ complete: (messages) => model.complete({ messages }), request: "要求", compile });
    assert.equal(result.ok, true);
    assert.equal(model.requests.length, 1);
  });

  it("模型判断做不了：没有协议就直接结束，不算失败", async () => {
    const model = fakeModel(["这个做不了：协议只能读数据。\n```json\n{\"done\": [], \"notDone\": [\"删除客户数据\"]}\n```"]);
    const result = await generate({ complete: (messages) => model.complete({ messages }), request: "把客户数据删掉", compile });
    assert.equal(result.declined, true);
    assert.equal(result.ok, false);
    assert.equal(result.final.xml, undefined);
    assert.deepEqual(result.final.meta?.notDone, ["删除客户数据"]);
    assert.equal(model.requests.length, 1);
  });

  it("话说了一半（没有协议，也没有按格式给的 json）：追问一次，第二版给了协议就用它", async () => {
    const model = fakeModel(["我来做客户销售排行。", reply("做好了。", QUERY_CUSTOMER_RANK, { done: ["写了排行"], notDone: [] })]);
    const result = await generate({ complete: (messages) => model.complete({ messages }), request: "按客户汇总销售额", compile });
    assert.equal(result.ok, true);
    assert.equal(result.declined, false);
    assert.equal(result.rounds.length, 2);
    assert.equal(result.final.xml, QUERY_CUSTOMER_RANK.trim());
    assert.match(model.requests[1]?.messages.at(-1)?.content ?? "", /你这次没有给出协议/);
    // 追问之后还是没有协议：只问一次，当作做不了
    const stubborn = fakeModel(["我来做。"]);
    const again = await generate({ complete: (messages) => stubborn.complete({ messages }), request: "按客户汇总销售额", compile });
    assert.equal(again.declined, true);
    assert.equal(stubborn.requests.length, 2);
    // 已经改到上限的那一轮不追问
    const capped = fakeModel(["我来做。"]);
    await generate({ complete: (messages) => capped.complete({ messages }), request: "按客户汇总销售额", compile, maxRepairs: 0 });
    assert.equal(capped.requests.length, 1);
  });

  it("改到上限还有错：停下，最后一版与它的问题都留着", async () => {
    const model = fakeModel([reply("还是不对", broken)]);
    const result = await generate({ complete: (messages) => model.complete({ messages }), request: "要求", compile, maxRepairs: 2 });
    assert.equal(result.ok, false);
    assert.equal(result.rounds.length, 3);
    assert.equal(result.final.xml, broken.trim());
    assert.equal(result.final.errors.length, 1);
    assert.equal(model.requests.length, 3);
  });

  it("输出被截断（stopReason 是 max_tokens）：即使没有编译错误也要求重写", async () => {
    const script = [reply("被截断了", QUERY_CUSTOMER_RANK), reply("这次完整", QUERY_CUSTOMER_RANK)];
    let call = 0;
    const complete = async (messages: { role: "user" | "assistant"; content: string }[]): Promise<CompleteResult> => {
      const text = script[Math.min(call, script.length - 1)] ?? "";
      call += 1;
      return { text, stopReason: call === 1 ? "max_tokens" : "end_turn", tokensIn: 1, tokensOut: 2, elapsedMs: 1 };
    };
    const result = await generate({ complete, request: "要求", compile });
    assert.equal(result.ok, true);
    assert.equal(result.rounds.length, 2);
  });

  it("修复要求里列出问题、位置与提示，超过十二条时收尾", () => {
    const errors = Array.from({ length: 15 }, (_, index) => ({ code: "SEMANTIC" as const, message: `问题 ${index + 1}`, hint: "提示", path: `flow/step[@id='s${index + 1}']` }));
    const text = repairMessage(errors, true);
    assert.match(text, /被截断了/);
    assert.match(text, /发现 15 处问题/);
    assert.match(text, /12\. 问题 12（位置：flow\/step\[@id='s12'\]）/);
    assert.doesNotMatch(text, /13\. 问题 13/);
    assert.match(text, /另有 3 处/);
  });

  it("编译、试运行都过了，但结果可疑：提醒模型检查一次，它坚持原样就照收", async () => {
    const model = fakeModel([reply("写好了", QUERY_CUSTOMER_RANK), reply("确认过，应该为空", QUERY_CUSTOMER_RANK)]);
    let inspections = 0;
    const result = await generate({
      complete: (messages) => model.complete({ messages }),
      request: "要求",
      compile,
      inspect: async () => { inspections += 1; return ["输出 items 的列 last_year_amt 在所有行里都是空值"]; },
    });
    assert.equal(result.ok, true);
    assert.equal(result.reminded, true);
    assert.equal(result.rounds.length, 2);
    assert.deepEqual(result.rounds[0]?.notes, ["输出 items 的列 last_year_amt 在所有行里都是空值"]);
    assert.deepEqual(result.final.notes, []);
    // 只提醒一次：第二轮通过之后不再看结果
    assert.equal(inspections, 1);
    assert.equal(model.requests.length, 2);
    const turns = model.requests[1]?.messages ?? [];
    assert.match(turns[2]?.content ?? "", /用默认入参试运行也跑通了，但有 1 处请你核对/);
    assert.match(turns[2]?.content ?? "", /last_year_amt/);
    assert.match(turns[2]?.content ?? "", /原样再输出一次协议/);
  });

  it("结果不可疑就不打扰；已经改到上限的那一轮也不提醒", async () => {
    const fine = fakeModel([reply("好了", QUERY_CUSTOMER_RANK)]);
    let inspections = 0;
    const result = await generate({ complete: (messages) => fine.complete({ messages }), request: "要求", compile, inspect: async () => { inspections += 1; return []; } });
    assert.equal(result.ok, true);
    assert.equal(result.reminded, false);
    assert.equal(inspections, 1);
    assert.equal(fine.requests.length, 1);

    const last = fakeModel([reply("改好了", QUERY_CUSTOMER_RANK)]);
    const capped = await generate({ complete: (messages) => last.complete({ messages }), request: "要求", compile, maxRepairs: 0, inspect: async () => { inspections += 1; return ["输出 items 的列 share 在所有行里都是空值"]; } });
    assert.equal(capped.ok, true);
    assert.equal(capped.reminded, false);
    assert.equal(inspections, 1);
    assert.equal(last.requests.length, 1);
  });

  it("提醒里写明可疑之处与常见原因", () => {
    const text = remindMessage(["输出 items 用默认入参试运行出来是 0 行"]);
    assert.match(text, /但有 1 处请你核对/);
    assert.match(text, /1\. 输出 items 用默认入参试运行出来是 0 行/);
    assert.match(text, /分组之后引用了已被聚合掉的列/);
  });
});
