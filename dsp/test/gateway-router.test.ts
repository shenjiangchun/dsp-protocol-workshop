import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ServiceRecord, VersionRecord } from "../src/registry/types.ts";
import type { ServiceSource } from "../src/gateway/types.ts";
import { RouteCache, buildRoutes, compilePath, matchPath, matchRoute, normalizePath, pathParamNames } from "../src/gateway/router.ts";
import { api, mcp, makePlan, makeService, makeVersion } from "./runtime-helpers.ts";

describe("路径模式", () => {
  test("字面量路径：区分大小写，段数与内容都要一致", () => {
    const pattern = compilePath("/v1/sales/region-summary");
    assert.deepEqual(pattern, { raw: "/v1/sales/region-summary", segments: ["v1", "sales", "region-summary"], params: [] });
    assert.deepEqual(matchPath(pattern, "/v1/sales/region-summary"), {});
    assert.equal(matchPath(pattern, "/v1/sales/other"), undefined);
    assert.equal(matchPath(pattern, "/v1/sales/region-summary/x"), undefined);
    assert.equal(matchPath(pattern, "/v1/sales"), undefined);
    assert.equal(matchPath(pattern, "/v1/sales/Region-Summary"), undefined);
  });

  test("{入参名} 匹配一段，不能为空", () => {
    const pattern = compilePath("/v1/sales/{region}/summary");
    assert.deepEqual(pattern.params, ["region"]);
    assert.deepEqual(pathParamNames("/v1/sales/{region}/summary"), ["region"]);
    assert.deepEqual(matchPath(pattern, "/v1/sales/east/summary"), { region: "east" });
    assert.equal(matchPath(pattern, "/v1/sales/summary"), undefined);
    assert.equal(matchPath(pattern, "/v1/sales/east/x/summary"), undefined);
    assert.equal(matchPath(pattern, "/v1/sales//summary"), undefined);
  });

  test("多个参数与百分号编码", () => {
    const pattern = compilePath("/v1/{kind}/{name}");
    assert.deepEqual(matchPath(pattern, "/v1/x/%E5%8C%97%E4%BA%AC"), { kind: "x", name: "北京" });
    assert.deepEqual(matchPath(pattern, "/v1/a%2Fb/c"), { kind: "a/b", name: "c" });
  });

  test("非法的百分号编码不匹配", () => {
    assert.equal(matchPath(compilePath("/v1/{name}"), "/v1/%E4%BD"), undefined);
    assert.equal(matchPath(compilePath("/v1/{name}"), "/v1/%zz"), undefined);
  });

  test("不是完整一段的写法按字面量处理", () => {
    const pattern = compilePath("/v1/{a}-{b}");
    assert.deepEqual(pattern.params, []);
    assert.deepEqual(matchPath(pattern, "/v1/{a}-{b}"), {});
    assert.equal(matchPath(pattern, "/v1/x-y"), undefined);
  });

  test("末尾斜杠、查询串、根路径都会归一化", () => {
    assert.equal(normalizePath("/v1/a/"), "/v1/a");
    assert.equal(normalizePath("/v1/a?x=1#top"), "/v1/a");
    assert.equal(normalizePath("v1/a"), "/v1/a");
    assert.equal(normalizePath("/"), "/");
    assert.deepEqual(matchPath(compilePath("/"), "/"), {});
    assert.deepEqual(matchPath(compilePath("/v1/a/"), "/v1/a"), {});
    assert.deepEqual(matchPath(compilePath("/v1/a"), "/v1/a/"), {});
  });
});

interface Seeded {
  service: ServiceRecord;
  versions: VersionRecord[];
}

function sourceOf(seeded: Seeded[]): ServiceSource & { versionReads: () => number } {
  let reads = 0;
  return {
    async listServices() {
      return seeded.map((item) => item.service);
    },
    async getVersion(id, version) {
      reads++;
      return seeded.find((item) => item.service.id === id)?.versions.find((record) => record.version === version);
    },
    versionReads: () => reads,
  };
}

function active(id: string, version: number, over: Partial<ServiceRecord> = {}): Seeded {
  const plan = makePlan({
    protocolId: id,
    expose: [api(`/v1/${id}`), api(`/v1/${id}`, { method: "put" }), api(`/v1/${id}`, { method: "post", path: `/v1/${id}/search` })],
  });
  return { service: makeService({ id, activeVersion: version, ...over }), versions: [makeVersion({ serviceId: id, version, state: "active", plan })] };
}

describe("路由表", () => {
  test("收集全部服务的 api 暴露：没有生效版本的服务不在表里，已禁用的也在表里，非 api 暴露不收集", async () => {
    const source = sourceOf([
      active("a", 1),
      active("b", 2, { enabled: false }),
      { service: makeService({ id: "draft" }), versions: [] },
      {
        service: makeService({ id: "c", activeVersion: 3 }),
        versions: [makeVersion({ serviceId: "c", version: 3, state: "active", plan: makePlan({ protocolId: "c", expose: [mcp("c_tool")] }) })],
      },
    ]);
    const routes = await buildRoutes(source);
    assert.deepEqual(
      routes.map((route) => [route.serviceId, route.version, route.method, route.expose.path, route.enabled]),
      [
        ["a", 1, "GET", "/v1/a", true],
        ["a", 1, "PUT", "/v1/a", true],
        ["a", 1, "POST", "/v1/a/search", true],
        ["b", 2, "GET", "/v1/b", false],
        ["b", 2, "PUT", "/v1/b", false],
        ["b", 2, "POST", "/v1/b/search", false],
      ],
    );
  });

  test("方法统一成大写；计划、暴露与编译好的模式都挂在路由上", async () => {
    const routes = await buildRoutes(sourceOf([active("a", 1)]));
    assert.deepEqual(
      routes.map((route) => [route.method, route.pattern.raw]),
      [
        ["GET", "/v1/a"],
        ["PUT", "/v1/a"],
        ["POST", "/v1/a/search"],
      ],
    );
    const first = routes[0];
    assert.ok(first);
    assert.equal(first.plan.protocolId, "a");
    assert.equal(first.expose.kind, "api");
    assert.equal(first.serviceName, "演示服务");
  });

  test("带路径参数的接口", async () => {
    const plan = makePlan({ protocolId: "a", expose: [api("/v1/sales/{region}/summary")] });
    const routes = await buildRoutes(sourceOf([{ service: makeService({ id: "a", activeVersion: 1 }), versions: [makeVersion({ serviceId: "a", version: 1, state: "active", plan })] }]));
    assert.deepEqual(matchRoute(routes, "get", "/v1/sales/east/summary")?.params, { region: "east" });
  });

  test("RouteCache：服务的修订号、生效版本、启用状态都没变时复用，变了才重新收集", async () => {
    const seeded = [active("a", 1)];
    const source = sourceOf(seeded);
    const cache = new RouteCache();
    const first = await cache.load(source);
    assert.equal(source.versionReads(), 1);
    const second = await cache.load(source);
    assert.equal(second, first);
    assert.equal(source.versionReads(), 1);

    seeded[0] = active("a", 2);
    const third = await cache.load(source);
    assert.notEqual(third, first);
    assert.equal(source.versionReads(), 2);
    assert.equal(third[0]?.version, 2);

    seeded[0] = active("a", 2, { enabled: false });
    const fourth = await cache.load(source);
    assert.equal(fourth[0]?.enabled, false);
    assert.equal(source.versionReads(), 3);

    cache.clear();
    await cache.load(source);
    assert.equal(source.versionReads(), 4);
  });
});

describe("路由匹配", () => {
  const base = buildRoutes(sourceOf([active("a", 1), active("b", 1)]));

  test("按方法与路径匹配，返回命中的路由与路径参数", async () => {
    const hit = matchRoute(await base, "POST", "/v1/a/search");
    assert.ok(hit);
    assert.equal(hit.route.serviceId, "a");
    assert.equal(hit.route.method, "POST");
    assert.deepEqual(hit.params, {});
    assert.equal(hit.methodMismatch, undefined);
    assert.equal(matchRoute(await base, "GET", "/nope"), undefined);
  });

  test("路径匹配但方法不对：返回这个路径支持的方法", async () => {
    const mismatch = matchRoute(await base, "DELETE", "/v1/a");
    assert.ok(mismatch);
    assert.deepEqual(mismatch.methodMismatch, ["GET", "PUT"]);
    assert.equal(mismatch.route.serviceId, "a");
  });

  test("方法大小写不敏感", async () => {
    const all = await base;
    assert.equal(matchRoute(all, "get", "/v1/b")?.route.serviceId, "b");
    assert.equal(matchRoute(all, "Post", "/v1/a/search")?.route.serviceId, "a");
    assert.equal(matchRoute(all, "put", "/v1/B")?.route.serviceId, undefined);
  });

  test("多个服务声明了同一个方法与路径：列出冲突的服务", async () => {
    const plan = makePlan({ protocolId: "b", expose: [api("/v1/a"), api("/v1/b", { method: "post" })] });
    const all = await buildRoutes(
      sourceOf([active("a", 1), { service: makeService({ id: "b", activeVersion: 1 }), versions: [makeVersion({ serviceId: "b", version: 1, state: "active", plan })] }]),
    );
    const hit = matchRoute(all, "GET", "/v1/a");
    assert.ok(hit);
    assert.deepEqual(hit.conflicts, ["a", "b"]);
    assert.equal(hit.route.serviceId, "a");
    // 只有一个服务声明的接口不带冲突标记
    assert.equal(matchRoute(all, "POST", "/v1/b")?.conflicts, undefined);
  });
});
