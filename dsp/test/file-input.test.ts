/**
 * 文件入参：本机解析器、网关的三种给法与限制、上传接口、经真实 HTTP 跑通一个「名单比对」，以及本地目录的产物库。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { startConsole } from "../src/adapters/console/index.ts";
import type { ConsoleHandle } from "../src/adapters/console/index.ts";
import { createFileArtifactStore } from "../src/platform/local/file-artifacts.ts";
import { createLocalFileParser, decodeText, parseDelimited, parseFile } from "../src/platform/local/file-input.ts";
import { DspError } from "../src/core/errors.ts";
import { validateInputs } from "../src/gateway/inputs.ts";
import type { FileUpload } from "../src/gateway/inputs.ts";
import type { FileParseRequest, FileParserPort } from "../src/platform/ports.ts";
import type { InputParamPlan } from "../src/protocol/plan.ts";

const encoder = new TextEncoder();
const bytes = (text: string): Uint8Array => encoder.encode(text);
const b64 = (content: Uint8Array): string => Buffer.from(content).toString("base64");
const file = (content: Uint8Array, over: Partial<FileParseRequest> = {}): FileParseRequest => ({ name: "roster.csv", media: "text/csv", content, maxRows: 10_000, ...over });

/** 跑一下，等到它抛出的 DspError（同步抛与异步拒绝都算）。 */
async function dsp(run: () => unknown): Promise<DspError> {
  try {
    await run();
  } catch (err) {
    assert.ok(err instanceof DspError, `应抛 DspError，实际是 ${String(err)}`);
    return err;
  }
  throw new Error("应当抛错，却没有");
}

describe("文件解析器", () => {
  test("CSV：引号里的逗号、换行与两个引号；CRLF 与 BOM；末尾空行不算", () => {
    const table = parseFile(file(bytes("\uFEFFcustomer_id,note\r\nC1,\"a,b\"\r\nC2,\"line1\nline2\"\r\nC3,\"say \"\"hi\"\"\"\r\n")));
    assert.deepEqual(table.columns, [{ name: "customer_id", type: "string" }, { name: "note", type: "string" }]);
    assert.deepEqual(table.rows, [
      { customer_id: "C1", note: "a,b" },
      { customer_id: "C2", note: "line1\nline2" },
      { customer_id: "C3", note: 'say "hi"' },
    ]);
  });

  test("分隔符自动识别：制表符、分号、竖线；按扩展名认 TSV", () => {
    assert.deepEqual(parseFile(file(bytes("a\tb\n1\t2"))).rows, [{ a: "1", b: "2" }]);
    assert.deepEqual(parseFile(file(bytes("a;b|c\n1;2|3"))).rows, [{ a: "1", "b|c": "2|3" }]);
    assert.deepEqual(parseFile(file(bytes("a|b\n1|2"))).rows, [{ a: "1", b: "2" }]);
    assert.deepEqual(parseFile(file(bytes("a\tb\nx\ty"), { name: "roster.tsv" })).columns, [{ name: "a", type: "string" }, { name: "b", type: "string" }]);
  });

  test("fields 决定列的顺序与类型；没声明的列按字符串放在后面；空单元格是 null；千分位与科学计数认得", () => {
    const csv = "name,amount,active,day,extra\n甲,\"1,234.5\",true,2026-01-31,x\n乙,1e3,no,,y\n";
    const table = parseFile(file(bytes(csv), { fields: { amount: "number", active: "boolean", day: "date", name: "string" } }));
    assert.deepEqual(table.columns, [
      { name: "amount", type: "number" }, { name: "active", type: "boolean" }, { name: "day", type: "date" }, { name: "name", type: "string" }, { name: "extra", type: "string" },
    ]);
    assert.deepEqual(table.rows, [
      { amount: 1234.5, active: true, day: "2026-01-31", name: "甲", extra: "x" },
      { amount: 1000, active: false, day: null, name: "乙", extra: "y" },
    ]);
  });

  test("声明了文件里没有的列、类型不认识、表头重复、值不是声明的类型、引号没闭合、文件是空的：都是 INPUT 并说明怎么改", async () => {
    const cases: Array<[() => unknown, RegExp]> = [
      [() => parseFile(file(bytes("a,b\n1,2"), { fields: { c: "string" } })), /没有列「c」.*文件里的列是：a、b/],
      [() => parseFile(file(bytes("a,b\n1,2"), { fields: { a: "money" } })), /「a」的类型「money」不认识/],
      [() => parseFile(file(bytes("a,a\n1,2"))), /重复的列：a/],
      [() => parseFile(file(bytes("a\nxyz"), { fields: { a: "integer" } })), /第 2 行的「a」不是数字：「xyz」/],
      [() => parseFile(file(bytes("a\n2026-13-40"), { fields: { a: "date" } })), /第 2 行的「a」不是日期/],
      [() => parseFile(file(bytes('a\n"open'))), /没闭合的引号/],
      [() => parseFile(file(bytes("   \n"))), /是空的/],
    ];
    for (const [index, [run, pattern]] of cases.entries()) {
      const error = await dsp(run);
      assert.equal(error.code, "INPUT", `用例 ${index}：${error.message}`);
      assert.ok(error.hint !== undefined, "有修复提示");
      assert.match(`${error.message}｜${error.hint ?? ""}`, pattern);
      assert.ok(error.hint !== undefined, "有修复提示");
    }
  });

  test("行数超过上限报 LIMIT；Excel 给出接平台解析器的提示", async () => {
    const limit = await dsp(() => parseFile(file(bytes("a\n1\n2\n3"), { maxRows: 2 })));
    assert.equal(limit.code, "LIMIT");
    assert.match(limit.message, /3 行，超过 2 行/);
    assert.deepEqual(limit.detail, { rows: 3, maxRows: 2 });
    const excel = await dsp(() => parseFile(file(bytes("x"), { name: "roster.xlsx", media: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" })));
    assert.equal(excel.code, "INPUT");
    assert.match(excel.hint ?? "", /Excel/);
  });

  test("编码：UTF-8、带 BOM 的 UTF-8、UTF-16、GB18030", () => {
    assert.equal(decodeText(bytes("客户")), "客户");
    assert.equal(decodeText(bytes("\uFEFF客户")), "客户");
    assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0xa2, 0x5b, 0x37, 0x62])), "客户");
    // 「客户」的 GB18030 编码
    assert.equal(decodeText(new Uint8Array([0xbf, 0xcd, 0xbb, 0xa7])), "客户");
  });

  test("JSON：对象数组、二维数组、不是数组、不是合法 JSON", async () => {
    const objects = parseFile(file(bytes('[{"customer_code":"C1","amount":12.5,"ok":true},{"customer_code":"C2","amount":3,"ok":false}]'), { media: "application/json", name: "roster.json", fields: { amount: "number" } }));
    assert.deepEqual(objects.columns.map((column) => [column.name, column.type]), [["amount", "number"], ["customer_code", "string"], ["ok", "string"]]);
    assert.deepEqual(objects.rows, [{ amount: 12.5, customer_code: "C1", ok: "true" }, { amount: 3, customer_code: "C2", ok: "false" }]);
    const grid = parseFile(file(bytes('[["a","b"],["1","2"]]'), { media: "application/json", name: "grid.json" }));
    assert.deepEqual(grid.rows, [{ a: "1", b: "2" }]);
    assert.match((await dsp(() => parseFile(file(bytes('{"a":1}'), { media: "application/json" })))).message, /顶层要是数组/);
    assert.match((await dsp(() => parseFile(file(bytes("[not json]"), { media: "application/json" })))).message, /不是合法的 JSON/);
  });

  test("纯文本：每行一列 line；分行的辅助函数单独可测", () => {
    const text = parseFile(file(bytes("a\nb\n\n"), { media: "text/plain", name: "notes.txt" }));
    assert.deepEqual(text, { columns: [{ name: "line", type: "string" }], rows: [{ line: "a" }, { line: "b" }] });
    assert.deepEqual(parseDelimited('a,b\n,"x""y"\n', ","), [["a", "b"], ["", 'x"y']]);
    assert.deepEqual(createLocalFileParser().accepts(), ["text/csv", "text/tab-separated-values", "text/plain", "application/json", "application/octet-stream"]);
  });
});

describe("网关：文件入参的三种给法", () => {
  const param = (over: Partial<InputParamPlan> = {}): InputParamPlan => ({ name: "roster", type: "file", label: "名单", required: true, multiple: false, accept: ["text/csv"], fields: { a: "integer" }, ...over });
  const uploads = new Map<string, FileUpload>();
  const files = {
    parser: createLocalFileParser() as FileParserPort,
    maxBytes: 1000,
    load: async (handle: string): Promise<FileUpload | undefined> => uploads.get(handle),
  };

  test("没接文件解析端口：INPUT，提示装配时接上", async () => {
    const outcome = await validateInputs([param()], { roster: { handle: "h" } });
    assert.equal(outcome.ok, false);
    assert.match(outcome.issues[0]?.message ?? "", /文件入参未启用/);
    assert.match(outcome.issues[0]?.hint ?? "", /GatewayOptions.files/);
  });

  test("句柄、base64 对象、data URL 三种给法解析成同一张表", async () => {
    const csv = "a,note\n1,x\n2,y\n";
    uploads.set("h1", { name: "roster.csv", media: "text/csv", content: bytes(csv) });
    const base64 = b64(bytes(csv));
    for (const raw of [{ handle: "h1" }, { name: "r.csv", media: "text/csv", base64 }, `data:text/csv;base64,${base64}`, { name: "r.csv", media: "text/csv;charset=utf-8", base64: base64.slice(0, 20) + "\n" + base64.slice(20) }]) {
      const outcome = await validateInputs([param()], { roster: raw }, { files });
      assert.ok(outcome.ok === true, JSON.stringify(outcome.ok === false ? outcome.issues : []));
      assert.deepEqual(outcome.values.roster, { columns: [{ name: "a", type: "number" }, { name: "note", type: "string" }], rows: [{ a: 1, note: "x" }, { a: 2, note: "y" }] });
    }
  });

  test("句柄不存在、base64 解不开、缺 media、类型不被 accept、解析器不支持、文件超限、文件内容不对：各自报错", async () => {
    const message = async (raw: unknown, over: Partial<InputParamPlan> = {}): Promise<string> => {
      const outcome = await validateInputs([param(over)], { roster: raw }, { files });
      assert.ok(outcome.ok === false, JSON.stringify(outcome));
      return `${outcome.issues[0]?.message ?? ""}｜${outcome.issues[0]?.hint ?? ""}`;
    };
    assert.match(await message({ handle: "nope" }), /「nope」不存在或已过期.*只对上传者与管理员有效/);
    assert.match(await message("just text"), /要给 \{ handle \}/);
    assert.match(await message({ name: "r.csv", media: "text/csv", base64: "!!!" }), /base64 解不开/);
    assert.match(await message({ name: "r.csv", base64: "YQ==" }), /没给 media/);
    assert.match(await message({ name: "a/b.csv", media: "text/csv", base64: "YQ==" }), /文件名.*不合法/);
    assert.match(await message({ name: "a\\b.csv", media: "text/csv", base64: "YQ==" }), /文件名.*不合法/);
    assert.match(await message({ name: "a\0b.csv", media: "text/csv", base64: "YQ==" }), /文件名.*不合法/);
    assert.match(await message({ name: "r.pdf", media: "application/pdf", base64: "YQ==" }), /「application\/pdf」不被接受.*协议只接受：text\/csv/);
    assert.match(await message({ name: "r.pdf", media: "application/pdf", base64: "YQ==" }, { accept: ["application/pdf"] }), /解析器不支持/);
    assert.match(await message({ name: "r.csv", media: "text/csv", base64: b64(bytes("a\nx")) }), /「a」不是数字/);
    const big = await dsp(() => validateInputs([param()], { roster: { name: "r.csv", media: "text/csv", base64: b64(bytes("a\n" + "1,".repeat(600))) } }, { files }));
    assert.equal(big.code, "LIMIT");
    assert.match(big.message, /超过 1000 字节的上限/);
  });
});

describe("上传接口与名单比对（真实 HTTP）", () => {
  let handle: ConsoleHandle | undefined;
  after(async () => {
    await handle?.close();
  });
  const login = async (user: string): Promise<string> => {
    const res = await fetch(`${handle?.url}/console/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId: user }) });
    return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  };

  const PROTOCOL = `<protocol xmlns="urn:dsp:protocol:2" id="demo.roster.match">
  <meta name="名单比对" description="上传客户名单，返回其中每个客户近 N 个月的销售额" tags="演示,名单"/>
  <inputs>
    <param name="roster" type="file" label="客户名单" required="true" accept="text/csv" fields="customer_code:string,note:string"/>
    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
  </inputs>
  <flow>
    <step id="sales" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <query>
        <from table="dwd_customer_sales_monthly"/>
        <dim name="customer_code"/>
        <agg func="sum" name="sales_amt"/>
        <where><range name="month" grain="month" last="{{ inputs.months }}" format="month"/></where>
      </query>
    </step>
    <step id="matched" tool="formula" from="inputs.roster,sales">
      <join left="inputs.roster" right="sales" on="customer_code" type="left"/>
    </step>
  </flow>
  <outputs>
    <output name="items" from="matched"/>
  </outputs>
  <expose>
    <api method="POST" path="/v1/demo/roster-match"/>
  </expose>
  <tests>
    <case name="sample" label="样例名单能比对（用例里用 data URL 给文件）">
      <with><param name="roster">data:text/csv;base64,Y3VzdG9tZXJfY29kZSxub3RlCkMwMDAxLGE=</param></with>
      <expect from="matched" rowsMin="1" rowsMax="10"/>
    </case>
  </tests>
</protocol>`;

  test("先上传拿到句柄，再调用接口：名单里的客户都对上了销售额", async () => {
    handle = await startConsole({ history: false, port: 0 });
    const cookie = await login("alice");
    const saved = await handle.state.runtime.save({ xml: PROTOCOL, actor: { id: "alice", isAdmin: true, roles: [] } });
    assert.equal(saved.issues.length, 0, JSON.stringify(saved.issues));
    await handle.state.runtime.activate(saved.serviceId, saved.version, { id: "alice", isAdmin: true, roles: [] });
    // 从已激活的排行服务里拿两个真实存在的客户编码
    const rank = await fetch(`${handle.url}/v1/customer/sales-rank?topN=2`, { headers: { Cookie: cookie } });
    const codes = ((await rank.json()) as { items: Array<{ customer_code: string }> }).items.map((row) => row.customer_code);
    assert.equal(codes.length, 2);

    const csv = `customer_code,note\n${codes[0]},重点\nNO_SUCH_CUSTOMER,查不到\n`;
    const uploaded = await fetch(`${handle.url}/dsp/files?name=roster.csv`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "text/csv" }, body: csv });
    const uploadedText = await uploaded.text();
    assert.equal(uploaded.status, 201, uploadedText);
    const upload = JSON.parse(uploadedText) as { handle: string; name: string; media: string; size: number; expiresAt: string };
    assert.equal(upload.name, "roster.csv");
    assert.equal(upload.media, "text/csv");
    assert.equal(upload.size, bytes(csv).byteLength);

    const called = await fetch(`${handle.url}/v1/demo/roster-match`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ roster: { handle: upload.handle }, months: 12 }) });
    const calledText = await called.text();
    assert.equal(called.status, 200, calledText);
    const items = (JSON.parse(calledText) as { items: Array<{ customer_code: string; note: string; sales_amt: number | null }> }).items;
    assert.equal(items.length, 2);
    assert.deepEqual(items.map((row) => [row.customer_code, row.note]), [[codes[0], "重点"], ["NO_SUCH_CUSTOMER", "查不到"]]);
    assert.equal(typeof items[0]?.sales_amt, "number", "名单里的客户对上了销售额");
    assert.equal(items[1]?.sales_amt ?? null, null, "名单里有、库里没有的客户是左连接的空值");

    // 上传的接口：未登录、类型不支持、JSON 包装、空文件都被拒
    assert.equal((await fetch(`${handle.url}/dsp/files?name=a.csv`, { method: "POST", headers: { "Content-Type": "text/csv" }, body: "a\n1" })).status, 401);
    const pdf = await fetch(`${handle.url}/dsp/files?name=a.pdf`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/pdf" }, body: "%PDF" });
    assert.equal(pdf.status, 400);
    assert.match(((await pdf.json()) as { error: { hint: string } }).error.hint, /text\/csv/);
    const empty = await fetch(`${handle.url}/dsp/files?name=a.csv`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "text/csv" }, body: "" });
    assert.equal(empty.status, 400);

    // 别的用户拿这个句柄：取不到
    const bob = await login("bob");
    const stolen = await fetch(`${handle.url}/v1/demo/roster-match`, { method: "POST", headers: { Cookie: bob, "Content-Type": "application/json" }, body: JSON.stringify({ roster: { handle: upload.handle } }) });
    assert.equal(stolen.status, 400);
    assert.match(((await stolen.json()) as { error: { message: string } }).error.message, /不存在或已过期/);

    // base64 直接给也可以；类型不被 accept 就不行
    const inline = await fetch(`${handle.url}/v1/demo/roster-match`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ roster: { name: "r.csv", media: "text/csv", base64: b64(bytes(csv)) } }) });
    assert.equal(inline.status, 200);
    assert.equal(((await inline.json()) as { items: unknown[] }).items.length, 2);
    const wrong = await fetch(`${handle.url}/v1/demo/roster-match`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ roster: { name: "r.pdf", media: "application/pdf", base64: "YQ==" } }) });
    assert.equal(wrong.status, 400);
    assert.match(((await wrong.json()) as { error: { message: string } }).error.message, /不被接受/);
  });
});

describe("本地目录的产物库", () => {
  test("存取、重启之后还在、同样内容只存一份、过期按不存在", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsp-artifacts-"));
    try {
      let clock = 1_000_000;
      const first = createFileArtifactStore({ dir, now: () => clock });
      const ref = await first.put({ name: "报告.xlsx", media: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", content: bytes("PK\u0003\u0004abc"), ttlMs: 60_000 });
      const again = await first.put({ name: "副本.xlsx", media: "application/octet-stream", content: bytes("PK\u0003\u0004abc"), ttlMs: 60_000 });
      const text = await first.put({ name: "a.txt", media: "text/plain", content: "中文", ttlMs: 60_000 });
      assert.equal(ref.size, 7);
      assert.equal(text.size, 6, "字符串按 UTF-8 的字节数");
      assert.notEqual(ref.handle, again.handle);
      assert.equal(readdirSync(join(dir, "objects")).length, 2, "同样内容只存一份");
      assert.equal(first.count(), 3);
      // 重开：新的实例、同一个目录
      const reopened = createFileArtifactStore({ dir, now: () => clock });
      const back = await reopened.get(ref);
      assert.equal(typeof back === "string" ? back : new TextDecoder().decode(back), "PK\u0003\u0004abc");
      // 过期
      clock += 61_000;
      const gone = await dsp(() => reopened.get(ref));
      assert.equal(gone.code, "NOT_FOUND");
      assert.match(gone.message, /已过期/);
      await reopened.put({ name: "新.txt", media: "text/plain", content: "x", ttlMs: 1000 });
      for (let index = 0; index < 64; index += 1) await reopened.put({ name: `f${index}`, media: "text/plain", content: `c${index}`, ttlMs: 1000 });
      assert.equal(reopened.count(), 65, "清理时删掉过期的登记（第一份与新写入的都过期了，64 份新的还在）");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("下载链接的登记也在磁盘上：重开之后读得回，过期的读不回，清理时一并删掉", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsp-artifacts-"));
    try {
      let clock = 1_000_000;
      const first = createFileArtifactStore({ dir, now: () => clock });
      assert.ok(first.links, "目录产物库带登记的保管处");
      await first.links.put({ handle: "a".repeat(32), ownerId: "alice", name: "a.csv", media: "text/csv", size: 3, expiresAt: clock + 60_000 });
      await first.links.put({ handle: "b".repeat(32), ownerId: "bob", name: "b.csv", media: "text/csv", size: 3, expiresAt: clock + 1000 });
      await first.links.put({ handle: "不是句柄", ownerId: "eve", name: "x", media: "text/plain", size: 0, expiresAt: clock + 60_000 });
      assert.equal(readdirSync(join(dir, "links")).length, 2, "句柄不合法的不写");

      const reopened = createFileArtifactStore({ dir, now: () => clock });
      assert.deepEqual((await reopened.links?.active(clock))?.map((link) => link.ownerId).sort(), ["alice", "bob"], "重开之后两条都读得回");
      clock += 2000;
      assert.deepEqual((await reopened.links?.active(clock))?.map((link) => link.ownerId), ["alice"], "过了一秒的那条不再给出，一分钟的那条还在");
      for (let index = 0; index < 64; index += 1) await reopened.put({ name: `f${index}`, media: "text/plain", content: `c${index}`, ttlMs: 1000 });
      assert.equal(readdirSync(join(dir, "links")).length, 1, "清理时删掉过期的链接登记，没过期的留着");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
