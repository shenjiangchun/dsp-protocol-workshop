import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { InputParamPlan } from "../src/protocol/plan.ts";
import { localDate, parseDate, parseDateRange, validateInputs } from "../src/gateway/inputs.ts";
import type { ValidateOptions, ValidationOutcome } from "../src/gateway/inputs.ts";
import { makeParam } from "./runtime-helpers.ts";

/** 上海时间 2026-12-26 10:00。 */
const NOW = new Date("2026-12-26T02:00:00.000Z");
const ABSENT = Symbol("没有传这个入参");

async function run(param: InputParamPlan, raw: unknown, options: ValidateOptions = {}): Promise<ValidationOutcome> {
  const record = raw === ABSENT ? {} : { [param.name]: raw };
  return validateInputs([param], record, { now: () => NOW, ...options });
}

/** 断言通过，并返回这个入参的值。 */
async function value(param: InputParamPlan, raw: unknown, options?: ValidateOptions): Promise<unknown> {
  const outcome = await run(param, raw, options);
  assert.ok(outcome.ok, `应当通过，实际：${outcome.ok === false ? outcome.issues.map((i) => i.message).join("；") : ""}`);
  return outcome.values[param.name];
}

/** 断言不通过，并返回唯一的问题。 */
async function failure(param: InputParamPlan, raw: unknown, message: RegExp, options?: ValidateOptions): Promise<string> {
  const outcome = await run(param, raw, options);
  assert.ok(outcome.ok === false, `应当拒绝：${param.name} = ${JSON.stringify(raw)}`);
  assert.equal(outcome.issues.length, 1);
  const issue = outcome.issues[0];
  assert.ok(issue);
  assert.equal(issue.code, "INPUT");
  assert.equal(issue.path, `inputs/param[@name='${param.name}']`);
  assert.match(issue.message, message);
  return issue.hint ?? "";
}

describe("入参校验：必填与默认值", () => {
  test("必填入参缺失：INPUT，写明是哪个入参", async () => {
    const hint = await failure(makeParam("region", "enum", { required: true, label: "大区" }), ABSENT, /入参「region」必填/);
    assert.match(hint, /大区/);
  });

  test("可选入参缺失：不出现在入参里", async () => {
    const outcome = await run(makeParam("region"), ABSENT);
    assert.deepEqual(outcome, { ok: true, values: {} });
  });

  test("空串、null、空数组都算缺失", async () => {
    const required = makeParam("region", "enum", { required: true });
    for (const empty of ["", null, []]) await failure(required, empty, /必填/);
  });

  test("默认值按类型解析后生效", async () => {
    assert.equal(await value(makeParam("months", "integer", { defaultValue: "12" }), ABSENT), 12);
    assert.equal(await value(makeParam("flag", "boolean", { defaultValue: "true" }), ABSENT), true);
    assert.deepEqual(await value(makeParam("range", "daterange", { defaultValue: "last_3_days" }), ABSENT), { start: "2026-12-24", end: "2026-12-26" });
    assert.deepEqual(await value(makeParam("tags", "string", { multiple: true, defaultValue: "a" }), ABSENT), ["a"]);
  });

  test("默认值不合法：报出协议的问题", async () => {
    await failure(makeParam("months", "integer", { defaultValue: "abc" }), ABSENT, /入参「months」的默认值不合法/);
  });

  test("调用方给了值时默认值不生效", async () => {
    assert.equal(await value(makeParam("months", "integer", { defaultValue: "12" }), "3"), 3);
  });
});

describe("入参校验：整数与数字", () => {
  const months = makeParam("months", "integer", { range: "1,24" });

  test("字符串按整数解析；JSON 数字原样接受", async () => {
    assert.equal(await value(months, "12"), 12);
    assert.equal(await value(months, 24), 24);
    assert.equal(await value(makeParam("offset", "integer"), "+3"), 3);
    assert.equal(await value(makeParam("offset", "integer"), "-1"), -1);
    assert.equal(await value(makeParam("big", "integer"), 1e3), 1000);
  });

  test("不是整数：拒绝，错误写明类型", async () => {
    await failure(months, "12.5", /入参「months」必须是整数，实际是 12.5/);
    await failure(months, 12.5, /必须是整数，实际是 12.5/);
    await failure(months, "abc", /必须是整数，实际是字符串/);
    await failure(months, true, /实际是布尔值/);
    await failure(months, {}, /实际是对象/);
    await failure(months, "1e3", /必须是整数，实际是 1e3/);
  });

  test("超出 range：拒绝，错误写明范围与实际值", async () => {
    const hint = await failure(months, "30", /入参「months」超出取值范围 1 到 24，实际是 30/);
    assert.match(hint, /1 到 24/);
    await failure(months, 0, /实际是 0/);
    await value(months, "1");
    await value(months, 1);
  });

  test("只给下界或只给上界的范围", async () => {
    const atLeast = makeParam("page", "integer", { range: "1," });
    await value(atLeast, 999);
    await failure(atLeast, 0, /取值范围 1 到 不限/);
    const atMost = makeParam("size", "integer", { range: ",100"});
    await value(atMost, -5);
    await failure(atMost, 101, /取值范围 不限 到 100/);
  });

  test("超出安全整数范围：拒绝", async () => {
    await failure(makeParam("id", "integer"), "9007199254740993", /超出支持的整数范围/);
  });

  test("数字：接受小数与科学计数法", async () => {
    const amount = makeParam("amount", "number", { range: "0,1000" });
    assert.equal(await value(amount, "1.5"), 1.5);
    assert.equal(await value(amount, "1e3"), 1000);
    assert.equal(await value(amount, 2.5), 2.5);
    assert.equal(await value(makeParam("delta", "number"), "-2.5e-1"), -0.25);
    await failure(amount, "abc", /必须是数字/);
    await failure(amount, "1001", /超出取值范围 0 到 1000/);
  });
});

describe("入参校验：布尔、日期、日期范围", () => {
  test("布尔：接受 true/false/1/0", async () => {
    const flag = makeParam("flag", "boolean");
    assert.equal(await value(flag, "true"), true);
    assert.equal(await value(flag, "TRUE"), true);
    assert.equal(await value(flag, "1"), true);
    assert.equal(await value(flag, true), true);
    assert.equal(await value(flag, "false"), false);
    assert.equal(await value(flag, "0"), false);
    assert.equal(await value(flag, false), false);
    await failure(flag, "yes", /必须是布尔值/);
    await failure(flag, 1, /必须是布尔值/);
  });

  test("日期：YYYY-MM-DD，且是真实存在的日期", async () => {
    const date = makeParam("bizDate", "date");
    assert.equal(await value(date, "2026-02-28"), "2026-02-28");
    assert.equal(await value(date, "2024-02-29"), "2024-02-29");
    await failure(date, "2026-02-30", /不是有效的日期/);
    await failure(date, "2026-13-01", /不是有效的日期/);
    await failure(date, "2026/01/01", /不是有效的日期/);
    await failure(date, "2026-1-1", /不是有效的日期/);
    await failure(date, 20260101, /必须是日期字符串/);
  });

  test("日期范围：起止日期", async () => {
    const range = makeParam("period", "daterange");
    assert.deepEqual(await value(range, "2026-01-01,2026-03-31"), { start: "2026-01-01", end: "2026-03-31" });
    assert.deepEqual(await value(range, "2026-01-01, 2026-03-31"), { start: "2026-01-01", end: "2026-03-31" });
    await failure(range, "2026-03-31,2026-01-01", /起始日期 2026-03-31 晚于结束日期 2026-01-01/);
    await failure(range, "2026-02-30,2026-03-31", /不是有效的日期范围/);
    await failure(range, 202601, /必须是日期范围字符串/);
  });

  test("日期范围：last_N_days 含今天在内共 N 天", async () => {
    const range = makeParam("period", "daterange");
    assert.deepEqual(await value(range, "last_7_days"), { start: "2026-12-20", end: "2026-12-26" });
    assert.deepEqual(await value(range, "last_1_days"), { start: "2026-12-26", end: "2026-12-26" });
  });

  test("日期范围：last_N_months 是本月及前 N-1 个自然月，到今天为止", async () => {
    const range = makeParam("period", "daterange");
    assert.deepEqual(await value(range, "last_3_months"), { start: "2026-10-01", end: "2026-12-26" });
    assert.deepEqual(await value(range, "last_1_months"), { start: "2026-12-01", end: "2026-12-26" });
  });

  test("日期范围：不认识的写法拒绝", async () => {
    const range = makeParam("period", "daterange");
    for (const bad of ["last_0_days", "last_7_weeks", "last_100001_days", "last_7days", "最近7天", "last_-1_days"]) {
      await failure(range, bad, /不是有效的日期范围/);
    }
  });

  test("相对日期按协议时区算“今天”", async () => {
    // UTC 是 26 日 17:00，上海已经是 27 日凌晨 1 点。
    const now = () => new Date("2026-12-26T17:00:00.000Z");
    const shanghai = await run(makeParam("period", "daterange"), "last_1_days", { now, timeZone: "Asia/Shanghai" });
    const utc = await run(makeParam("period", "daterange"), "last_1_days", { now, timeZone: "UTC" });
    assert.ok(shanghai.ok && utc.ok);
    assert.equal((shanghai.values.period as { end: string }).end, "2026-12-27");
    assert.equal((utc.values.period as { end: string }).end, "2026-12-26");
  });

  test("无效的时区退回 UTC", () => {
    assert.deepEqual(localDate(new Date("2026-12-26T17:00:00.000Z"), "Mars/Olympus_Mons"), { y: 2026, m: 12, d: 26 });
  });

  test("parseDate 与 parseDateRange", () => {
    assert.deepEqual(parseDate("2026-12-26"), { y: 2026, m: 12, d: 26 });
    assert.equal(parseDate("2026-12-26T00:00:00Z"), undefined);
    assert.deepEqual(parseDateRange("last_2_months", { y: 2026, m: 1, d: 15 }), { start: "2025-12-01", end: "2026-01-15" });
    assert.deepEqual(parseDateRange("last_5_days", { y: 2026, m: 3, d: 2 }), { start: "2026-02-26", end: "2026-03-02" });
    assert.deepEqual(parseDateRange("2024-02-27,2024-03-01", { y: 2026, m: 1, d: 1 }), { start: "2024-02-27", end: "2024-03-01" });
    assert.equal(parseDateRange("x", { y: 2026, m: 1, d: 1 }), undefined);
  });
});

describe("入参校验：字符串", () => {
  test("长度上限默认 1000", async () => {
    const keyword = makeParam("keyword");
    assert.equal(String(await value(keyword, "a".repeat(1000))).length, 1000);
    await failure(keyword, "a".repeat(1001), /长度 1001 超过上限 1000/);
  });

  test("range 是长度上下界", async () => {
    const code = makeParam("code", "string", { range: "2,5" });
    await value(code, "abc");
    await failure(code, "a", /长度 1 不足下限 2/);
    await failure(code, "abcdef", /长度 6 超过上限 5/);
    assert.equal(String(await value(makeParam("note", "string", { range: ",5000" }), "a".repeat(1500))).length, 1500);
  });

  test("接受字母、数字、下划线、连字符、点、冒号、空格、汉字与常见标点", async () => {
    const text = `各大区 销售-汇总_v2.0:a,b;c!d?e'f"g(h)i[j]@k#l%m&n+o=p/q|r~s^t$u*，。、；：？！“”‘’（）《》〈〉【】…—－·～`;
    assert.equal(await value(makeParam("keyword"), text), text);
  });

  test("拒绝控制字符", async () => {
    const keyword = makeParam("keyword");
    for (const bad of ["a\nb", "a\tb", "a\u0000b", "a\u0007b", "\u0000"]) {
      await failure(keyword, bad, /含控制字符/);
    }
  });

  test("拒绝零宽字符与不在字符集里的符号", async () => {
    const keyword = makeParam("keyword");
    for (const [bad, why] of [
      ["a\u200Bb", /控制字符或不可见字符/],
      ["<script>alert(1)</script>", /不允许的字符/],
      ["a\\b", /不允许的字符/],
      ["{{ inputs.x }}", /不允许的字符/],
      ["a\uFFFD", /不允许的字符/],
    ] as const) {
      await failure(keyword, bad, why);
    }
  });

  test("字符串入参不接受 JSON 里的数字、布尔、对象", async () => {
    const keyword = makeParam("keyword");
    await failure(keyword, 42, /必须是字符串，实际是数字/);
    await failure(keyword, true, /实际是布尔值/);
    await failure(keyword, { a: 1 }, /实际是对象/);
  });

  test("dimension 类型按字符串校验", async () => {
    assert.equal(await value(makeParam("dim", "dimension"), "region_code"), "region_code");
    await failure(makeParam("dim", "dimension"), 1, /必须是字符串/);
  });
});

describe("入参校验：枚举", () => {
  const region = makeParam("region", "enum", { source: "d.region.code" });
  const candidates = { enumValues: async () => ["east", "west"] };

  test("候选值来自注入的提供者：不在候选值里就拒绝，提示里列出候选值", async () => {
    assert.equal(await value(region, "east", candidates), "east");
    const hint = await failure(region, "north", /入参「region」的取值「north」不在候选值里/, candidates);
    assert.match(hint, /候选值：east、west/);
  });

  test("候选值很多时提示只列前 20 个", async () => {
    const many = Array.from({ length: 25 }, (_, i) => `v${i}`);
    const hint = await failure(region, "nope", /不在候选值里/, { enumValues: async () => many });
    assert.match(hint, /v19 等/);
    assert.ok(!hint.includes("v20"));
  });

  test("拿不到候选值时放行，只做字符集校验", async () => {
    assert.equal(await value(region, "north", { enumValues: async () => undefined }), "north");
    assert.equal(await value(region, "north"), "north");
    await failure(region, "a\nb", /含控制字符/, { enumValues: async () => undefined });
  });

  test("提供者给出空列表时任何值都不在候选值里", async () => {
    await failure(region, "east", /不在候选值里/, { enumValues: async () => [] });
  });
});

describe("入参校验：多值", () => {
  test("multiple：接受数组，单个值包成数组", async () => {
    const regions = makeParam("regions", "enum", { multiple: true });
    assert.deepEqual(await value(regions, ["east", "west"]), ["east", "west"]);
    assert.deepEqual(await value(regions, "east"), ["east"]);
    assert.deepEqual(await value(makeParam("ids", "integer", { multiple: true }), [1, "2"]), [1, 2]);
  });

  test("multiple：逐个校验，列表里有空值或不合法的值就拒绝", async () => {
    const ids = makeParam("ids", "integer", { multiple: true, range: "1,10" });
    await failure(ids, [1, ""], /列表里有空值/);
    await failure(ids, [1, 11], /入参「ids」超出取值范围 1 到 10，实际是 11/);
    await failure(ids, [1, "x"], /必须是整数/);
  });

  test("multiple：元素个数有上限", async () => {
    await failure(makeParam("ids", "integer", { multiple: true }), Array.from({ length: 1001 }, (_, i) => i), /最多传 1000 个值/);
  });

  test("不是 multiple 却收到数组：拒绝", async () => {
    await failure(makeParam("region", "enum"), ["east", "west"], /只接受一个值，实际收到了 2 个/);
  });
});

describe("入参校验：其他", () => {
  test("文件入参：没接文件解析端口时 INPUT，并说明装配时接哪里", async () => {
    const hint = await failure(makeParam("roster", "file"), "anything", /入参「roster」是文件入参，文件入参未启用/);
    assert.match(hint, /GatewayOptions\.files/);
  });

  test("未声明的入参：拒绝，并指出是哪个", async () => {
    const outcome = await validateInputs([makeParam("months", "integer")], { months: "3", extra: "x" });
    assert.ok(outcome.ok === false);
    assert.equal(outcome.issues[0]?.message, "未声明的入参「extra」");
    assert.equal(outcome.issues[0]?.path, "inputs");
  });

  test("选择不拒绝未声明的入参时忽略它们", async () => {
    const outcome = await validateInputs([makeParam("months", "integer")], { months: "3", extra: "x" }, { rejectUnknown: false });
    assert.deepEqual(outcome, { ok: true, values: { months: 3 } });
  });

  test("一次列出全部问题", async () => {
    const outcome = await validateInputs(
      [makeParam("months", "integer", { required: true }), makeParam("region", "enum", { required: true }), makeParam("size", "integer", { range: "1,10" })],
      { size: 99 },
    );
    assert.ok(outcome.ok === false);
    assert.deepEqual(outcome.issues.map((issue) => issue.message), ["入参「months」必填", "入参「region」必填", "入参「size」超出取值范围 1 到 10，实际是 99"]);
  });

  test("没有入参声明的计划：任何入参都是未声明的", async () => {
    const outcome = await validateInputs([], { a: 1 });
    assert.ok(outcome.ok === false);
  });

  test("原型上的属性不算传了入参", async () => {
    const raw: Record<string, unknown> = Object.create({ inherited: "x" }) as Record<string, unknown>;
    raw.region = "east";
    const outcome = await validateInputs([makeParam("region")], raw);
    assert.deepEqual(outcome, { ok: true, values: { region: "east" } });
  });
});
