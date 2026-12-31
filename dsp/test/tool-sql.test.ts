import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import { tableFromRows, type Table } from "../src/core/table.ts";
import type { BodyPlan, PlanStep } from "../src/protocol/plan.ts";
import { TRUNCATED_HINT, sqlTool } from "../src/tools/sql.ts";
import {
  FakePermissionPort,
  FakeQueryPort,
  assertLocated,
  callerPrincipal,
  expectDsp,
  makeCall,
  makeRuntime,
  makeStep,
  ordersTable,
  queryWithTables,
  rowsTable,
  timeoutError,
} from "./tools-helpers.ts";

type SqlBody = Extract<BodyPlan, { kind: "sql" }>;

const SQL = "SELECT id, region, amount FROM orders WHERE amount > 50";

/** 一个引用 orders 表的 sql 步骤。 */
function sqlStep(body: Partial<SqlBody> = {}, extra: Partial<PlanStep> = {}): PlanStep {
  return makeStep(
    "sql",
    {
      kind: "sql",
      renderSql: (scope) => SQL.replace("50", String(scope.min ?? 50)),
      dialect: "mysql",
      datasource: "dw",
      maxRows: 500,
      onTruncate: "error",
      tables: ["orders"],
      columns: { orders: ["id", "region", "amount"] },
      ...body,
    },
    extra,
  );
}

/** 返回固定行数的查询端口。 */
function queryRows(count: number): FakeQueryPort {
  const table = rowsTable(count);
  return queryWithTables({ orders: table });
}

/** 产物里表格的行数。 */
function rowLength(value: unknown): number {
  return (value as Table).rows.length;
}

describe("sql：正常路径", () => {
  test("渲染语句交给查询端口，返回表格且保留查询端口给的列类型", async () => {
    const typed: Table = tableFromRows(ordersTable.rows, [
      { name: "id", type: "number" },
      { name: "region", type: "string" },
      { name: "amount", type: "number" },
    ]);
    const query = queryWithTables({ orders: typed });
    const rt = makeRuntime({ ports: { query } });
    const result = await sqlTool.run(makeCall(sqlStep({}, { timeoutMs: 2500 }), { rt, inputs: { min: 50 } }));

    assert.equal(result.truncated, undefined);
    assert.deepEqual(result, { products: { out: typed } });
    assert.equal(query.calls.length, 1);
    const req = query.calls[0];
    assert.ok(req !== undefined);
    assert.equal(req.datasource, "dw");
    assert.equal(req.sql, SQL);
    // 多取一行用来判断截断。
    assert.deepEqual(req.options, { maxRows: 501, timeoutMs: 2500 });
    assert.deepEqual(req.context, { runId: "run-1", principal: callerPrincipal, signal: rt.signal });
    assert.equal(rt.dbCalls, 1);
  });

  test("入参经作用域进入语句", async () => {
    const query = queryRows(1);
    await sqlTool.run(makeCall(sqlStep(), { rt: makeRuntime({ ports: { query } }), inputs: { min: 70 } }));
    assert.equal(query.calls[0]?.sql, "SELECT id, region, amount FROM orders WHERE amount > 70");
  });

  test("步骤没有声明超时时用本次运行的上限", async () => {
    const query = queryRows(1);
    const rt = makeRuntime({ ports: { query }, limits: { timeoutMs: 1234 } });
    await sqlTool.run(makeCall(sqlStep(), { rt }));
    assert.equal(query.calls[0]?.options.timeoutMs, 1234);
  });

  test("行数上限取步骤声明与平台上限的小者，请求时再多取一行", async () => {
    const query = queryRows(1);
    const rt = makeRuntime({ ports: { query }, limits: { maxRowsPerSource: 1000 } });
    await sqlTool.run(makeCall(sqlStep({ maxRows: 5000 }), { rt }));
    assert.equal(query.calls[0]?.options.maxRows, 1001);
  });

  test("语句引用的表逐张交给权限端口，带上各自的列与上下文", async () => {
    const permission = new FakePermissionPort();
    const query = queryRows(1);
    const step = sqlStep({ tables: ["orders", "users", "orders"], columns: { orders: ["id", "amount"], users: [] } });
    const rt = makeRuntime({ ports: { query, permission } });
    await sqlTool.run(makeCall(step, { rt }));

    assert.equal(permission.calls.length, 1);
    const request = permission.calls[0];
    assert.ok(request !== undefined);
    assert.equal(request.principal, callerPrincipal);
    assert.deepEqual(request.tables, [
      { table: "orders", columns: ["id", "amount"] },
      { table: "users", columns: [] },
    ]);
    assert.deepEqual(request.context, { runId: "run-1", principal: callerPrincipal, signal: rt.signal });
  });

  test("语句不引用任何表时不拦截，照常执行", async () => {
    const permission = new FakePermissionPort();
    const query = queryRows(1);
    const step = sqlStep({ tables: [], columns: {} });
    await sqlTool.run(makeCall(step, { rt: makeRuntime({ ports: { query, permission } }) }));
    assert.deepEqual(permission.calls[0]?.tables, []);
    assert.equal(query.calls.length, 1);
  });
});

describe("sql：数据权限", () => {
  test("某张表被拒时报 FORBIDDEN，列出被拒的表，不调用查询端口", async () => {
    const permission = new FakePermissionPort();
    permission.denied = { orders: "机密级" };
    const query = queryRows(1);
    const rt = makeRuntime({ ports: { query, permission } });
    const step = sqlStep();

    const error = await expectDsp(() => sqlTool.run(makeCall(step, { rt })), "FORBIDDEN", (e) => {
      assert.match(e.message, /orders（机密级）/);
      assert.match(e.hint ?? "", /需要取得数据表 orders 的读取权限/);
      assert.deepEqual(e.detail, { tables: ["orders"] });
    });
    assert.equal(query.calls.length, 0);
    assert.equal(rt.dbCalls, 0);
    assertLocated(error, step);
  });

  test("多张表里只有一张被拒时，错误只列被拒的那张", async () => {
    const permission = new FakePermissionPort();
    permission.denied = { users: true };
    const step = sqlStep({ tables: ["orders", "users"] });
    const call = makeCall(step, { rt: makeRuntime({ ports: { permission } }) });
    await expectDsp(() => sqlTool.run(call), "FORBIDDEN", (e) => assert.deepEqual(e.detail, { tables: ["users"] }));
  });

  test("没有权限端口时同样拒绝，说明没有接数据权限端口", async () => {
    const query = queryRows(1);
    const rt = makeRuntime({ ports: { query, permission: null } });
    await expectDsp(() => sqlTool.run(makeCall(sqlStep(), { rt })), "FORBIDDEN", (e) =>
      assert.match(e.message, /没有接数据权限端口/),
    );
    assert.equal(query.calls.length, 0);
  });

  test("权限端口没有给出某张表的判定时按拒绝处理", async () => {
    const permission = new FakePermissionPort();
    permission.silent = ["orders"];
    const query = queryRows(1);
    const rt = makeRuntime({ ports: { query, permission } });
    await expectDsp(() => sqlTool.run(makeCall(sqlStep(), { rt })), "FORBIDDEN", (e) =>
      assert.deepEqual(e.detail, { tables: ["orders"] }),
    );
    assert.equal(query.calls.length, 0);
  });

  test("权限端口抛错时不执行查询", async () => {
    const permission = new FakePermissionPort();
    permission.failure = new Error("permission service down");
    const query = queryRows(1);
    const rt = makeRuntime({ ports: { query, permission } });
    await expectDsp(() => sqlTool.run(makeCall(sqlStep(), { rt })), "FORBIDDEN", (e) =>
      assert.match(e.message, /permission service down/),
    );
    assert.equal(query.calls.length, 0);
  });

  test("权限端口抛出的 DspError 原样返回", async () => {
    const permission = new FakePermissionPort();
    permission.failure = new DspError({ code: "RATE", message: "权限服务限流" });
    const rt = makeRuntime({ ports: { permission } });
    await expectDsp(() => sqlTool.run(makeCall(sqlStep(), { rt })), "RATE", (e) => assert.equal(e.message, "权限服务限流"));
  });

  test("开发模式跳过权限校验，权限端口不会被调用", async () => {
    const permission = new FakePermissionPort();
    permission.denied = { orders: true };
    const query = queryRows(1);
    const rt = makeRuntime({ ports: { query, permission }, devNoPermissionCheck: true });
    const result = await sqlTool.run(makeCall(sqlStep(), { rt }));
    assert.equal(permission.calls.length, 0);
    assert.equal(query.calls.length, 1);
    assert.equal(rowLength(result.products.out), 1);
  });
});

describe("sql：截断", () => {
  test("结果超过上限且 onTruncate=error 时报 TRUNCATED 并附下推建议", async () => {
    const query = queryRows(501);
    const step = sqlStep();
    const error = await expectDsp(() => sqlTool.run(makeCall(step, { rt: makeRuntime({ ports: { query } }) })), "TRUNCATED", (e) => {
      assert.match(e.message, /超过 500 行/);
      assert.equal(e.hint, TRUNCATED_HINT);
      assert.deepEqual(e.detail, { maxRows: 500, rows: 501 });
    });
    assertLocated(error, step);
  });

  test("onTruncate=allow 时截到上限并标记截断", async () => {
    const query = queryRows(501);
    const result = await sqlTool.run(
      makeCall(sqlStep({ onTruncate: "allow" }), { rt: makeRuntime({ ports: { query } }) }),
    );
    const table = result.products.out as Table;
    assert.equal(table.rows.length, 500);
    assert.equal(table.rows[499]?.id, 500);
    assert.equal(result.truncated, true);
  });

  test("结果正好等于上限、且上限低于平台上限时不算截断", async () => {
    const result = await sqlTool.run(makeCall(sqlStep(), { rt: makeRuntime({ ports: { query: queryRows(500) } }) }));
    assert.equal(rowLength(result.products.out), 500);
    assert.equal(result.truncated, undefined);
  });

  test("上限等于平台上限、返回正好平台上限那么多行时当作可能被截断", async () => {
    const query = queryRows(10_000);
    const rt = makeRuntime({ ports: { query } });
    await expectDsp(() => sqlTool.run(makeCall(sqlStep({ maxRows: 10_000 }), { rt })), "TRUNCATED", (e) =>
      assert.match(e.message, /达到平台上限 10000 行，可能被截断/),
    );
    // 仍然按 maxRows + 1 向上游要。
    assert.equal(query.calls[0]?.options.maxRows, 10_001);
  });

  test("上限等于平台上限、allow 时保留全部行并标记截断", async () => {
    const result = await sqlTool.run(
      makeCall(sqlStep({ maxRows: 10_000, onTruncate: "allow" }), { rt: makeRuntime({ ports: { query: queryRows(10_001) } }) }),
    );
    assert.equal(rowLength(result.products.out), 10_000);
    assert.equal(result.truncated, true);
  });

  test("上限等于平台上限、返回比平台上限少一行时不算截断", async () => {
    const result = await sqlTool.run(makeCall(sqlStep({ maxRows: 10_000 }), { rt: makeRuntime({ ports: { query: queryRows(9_999) } }) }));
    assert.equal(result.truncated, undefined);
  });
});

describe("sql：端口与错误", () => {
  test("没有查询端口时报 TOOL", async () => {
    await expectDsp(() => sqlTool.run(makeCall(sqlStep(), { rt: makeRuntime({ ports: { query: null } }) })), "TOOL", (e) =>
      assert.match(e.message, /没有接查询端口/),
    );
  });

  test("端口抛出的超时转成 TIMEOUT，可重试类别是 timeout", async () => {
    const query = new FakeQueryPort();
    query.respond = () => {
      throw timeoutError();
    };
    const step = sqlStep({}, { timeoutMs: 3000 });
    const error = await expectDsp(() => sqlTool.run(makeCall(step, { rt: makeRuntime({ ports: { query } }) })), "TIMEOUT", (e) => {
      assert.deepEqual(e.detail, { retryable: ["timeout"] });
      assert.match(e.message, /上限 3000 毫秒/);
    });
    assertLocated(error, step);
  });

  test("端口抛出的其他错误转成 TOOL，带上原因", async () => {
    const query = new FakeQueryPort();
    query.respond = () => {
      throw new Error("Unknown column 'x' in 'field list'");
    };
    await expectDsp(() => sqlTool.run(makeCall(sqlStep(), { rt: makeRuntime({ ports: { query } }) })), "TOOL", (e) => {
      assert.match(e.message, /查询执行失败/);
      assert.match(e.message, /Unknown column 'x'/);
    });
  });

  test("端口抛出的 DspError 原样返回", async () => {
    const query = new FakeQueryPort();
    const limit = new DspError({ code: "LIMIT", message: "结果集太大" });
    query.respond = () => {
      throw limit;
    };
    const error = await expectDsp(() => sqlTool.run(makeCall(sqlStep(), { rt: makeRuntime({ ports: { query } }) })), "LIMIT");
    assert.equal(error, limit);
  });

  test("端口返回的不是表格时报 TOOL", async () => {
    const query = new FakeQueryPort();
    query.respond = () => ({ table: null, elapsedMs: 1 }) as never;
    await expectDsp(() => sqlTool.run(makeCall(sqlStep(), { rt: makeRuntime({ ports: { query } }) })), "TOOL", (e) =>
      assert.match(e.message, /不是表格/),
    );
  });

  test("超过数据源调用次数上限时，引擎的 LIMIT 原样抛出且不查询", async () => {
    const query = queryRows(1);
    const rt = makeRuntime({ ports: { query }, limits: { maxDbCalls: 0 } });
    await expectDsp(() => sqlTool.run(makeCall(sqlStep(), { rt })), "LIMIT");
    assert.equal(query.calls.length, 0);
  });

  test("运行已被取消时，端口的中止错误原样返回", async () => {
    const query = new FakeQueryPort();
    const abort = new Error("The operation was aborted");
    abort.name = "AbortError";
    query.respond = () => {
      throw abort;
    };
    const controller = new AbortController();
    controller.abort();
    const call = makeCall(sqlStep(), { rt: makeRuntime({ ports: { query }, signal: controller.signal }) });
    await assert.rejects(sqlTool.run(call), (error: unknown) => error === abort);
  });
});

describe("sql：渲染", () => {
  test("渲染结果里还有 {{ 时报 SQL，不执行", async () => {
    const query = queryRows(1);
    const rt = makeRuntime({ ports: { query } });
    const step = sqlStep({ renderSql: () => "SELECT {{ name }} FROM t" });
    const error = await expectDsp(() => sqlTool.run(makeCall(step, { rt })), "SQL", (e) =>
      assert.match(e.message, /\{\{/),
    );
    assert.equal(query.calls.length, 0);
    assert.equal(rt.dbCalls, 0);
    assertLocated(error, step);
  });

  test("渲染后的语句是空的时报 SQL", async () => {
    const query = queryRows(1);
    const step = sqlStep({ renderSql: () => "   " });
    await expectDsp(() => sqlTool.run(makeCall(step, { rt: makeRuntime({ ports: { query } }) })), "SQL", (e) =>
      assert.match(e.message, /是空的/),
    );
    assert.equal(query.calls.length, 0);
  });

  test("渲染函数抛错时报 SQL", async () => {
    const step = sqlStep({ renderSql: () => {
      throw new Error("bad template");
    } });
    await expectDsp(() => sqlTool.run(makeCall(step)), "SQL", (e) => assert.match(e.message, /bad template/));
  });

  test("渲染函数抛出的 DspError 原样返回", async () => {
    const limit = new DspError({ code: "LIMIT", message: "模板输出过长" });
    const step = sqlStep({ renderSql: () => {
      throw limit;
    } });
    const error = await expectDsp(() => sqlTool.run(makeCall(step)), "LIMIT");
    assert.equal(error, limit);
  });

  test("渲染结果不是字符串时按字符串处理", async () => {
    const query = queryRows(1);
    const step = sqlStep({ renderSql: () => 42 });
    await sqlTool.run(makeCall(step, { rt: makeRuntime({ ports: { query } }) }));
    assert.equal(query.calls[0]?.sql, "42");
  });
});

describe("sql：空结果保留列结构（决策 D186）", () => {
  test("查询端口对 0 行结果没给列元数据时：声明式 query 用 outputColumns，手写 SQL 解析 SELECT 列表", async () => {
    const empty = new FakeQueryPort();
    empty.respond = () => ({ table: { columns: [], rows: [] }, elapsedMs: 1 });
    const rt = makeRuntime({ ports: { query: empty } });
    const declared = await sqlTool.run(makeCall(sqlStep({ outputColumns: ["project_id", "total_cost"] }), { rt }));
    const items = (declared.products.out as Table).columns.map((c) => c.name);
    assert.deepEqual(items, ["project_id", "total_cost"]);
    assert.equal((declared.products.out as Table).rows.length, 0);
    const handwritten = await sqlTool.run(makeCall(sqlStep({ renderSql: () => "SELECT t.project_id, SUM(t.cost) AS total_cost FROM t GROUP BY t.project_id", outputColumns: undefined }), { rt }));
    assert.deepEqual((handwritten.products.out as Table).columns.map((c) => c.name), ["project_id", "total_cost"]);
  });
});

describe("sql：契约", () => {
  test("步骤正文不是 sql 时报 TOOL", async () => {
    const step = makeStep("sql", { kind: "expr", expr: () => 1 });
    await expectDsp(() => sqlTool.run(makeCall(step)), "TOOL", (e) => {
      assert.match(e.message, /不是 sql，而是 expr/);
      assert.equal(e.stepId, "sqlStep");
      assert.equal(e.path, "flow/step[@id='sqlStep']");
    });
  });
});
