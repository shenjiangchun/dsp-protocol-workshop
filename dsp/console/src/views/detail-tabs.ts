/**
 * 服务详情页的页签内容：概览、步骤、协议、版本、调用记录、调试与试调用。
 */
import type { ServiceDetail } from "../../../src/adapters/console/types.ts";
import { activateFlow, deleteVersionFlow } from "../actions.ts";
import { api, describeError, withBase } from "../api.ts";
import { callsTable, statusPill } from "../calls.ts";
import { historyList, inputForm, kv, stepList } from "../components.ts";
import type { InputForm } from "../components.ts";
import { debugPanel } from "../debug.ts";
import { go, state, user } from "../state.ts";
import { button, confirm, copyButton, errorCard, fmt, h, icon, jsonBlock, modal, riskTag, table, tag, toast, xmlBlock } from "../ui.ts";
import type { Child } from "../ui.ts";
import { caliberPanel } from "./caliber-panel.ts";
import type { DetailContext } from "./detail.ts";

/** 某个版本的口径指纹（详情接口随版本一并给了）；没有时为 undefined。 */
const fingerprintOf = (detail: ServiceDetail, version: number): string | undefined => detail.caliber.history.find((item) => item.version === version)?.fingerprint;

export function tabPanel(ctx: DetailContext, id: string): HTMLElement {
  switch (ctx.tab) {
    case "steps":
      return h("section", { class: "cell" }, h("div", { class: "panel-head" }, h("h2", null, "执行步骤"), h("span", { class: "sub" }, `${ctx.detail.steps.length} 步 · 按协议里的顺序`)), h("div", { class: "panel-body" }, stepList(ctx.detail.steps)));
    case "protocol":
      return protocol(ctx);
    case "versions":
      return versions(ctx, id);
    case "calls":
      return calls(ctx, id);
    case "debug":
      return debug(ctx, id);
    default:
      return overview(ctx);
  }
}

// ───────────── 概览 ─────────────

export function overview(ctx: DetailContext): HTMLElement {
  const { detail } = ctx;
  const grid = h("div", { class: "detail-grid" });

  grid.appendChild(h("section", { class: "cell" }, h("div", { class: "panel-head" }, h("h2", null, "入参")),
    table(["入参", "类型", "必填", "默认值", "范围"], detail.inputs.map((param) => [
      h("span", null, h("b", null, param.label ?? param.name), h("span", { class: "mono muted small" }, ` ${param.name}`)),
      param.type === "enum" ? `枚举（${param.source ?? ""}）` : param.type, param.required ? "必填" : "可选", param.default ?? "—", param.range ?? "—",
    ]), { empty: "没有入参。" })));

  grid.appendChild(h("section", { class: "cell" }, h("div", { class: "panel-head" }, h("h2", null, "输出与暴露方式")), exposeBody(detail)));

  const facts: Array<readonly [string, Child]> = [
    ["密级", riskTag(detail.facts.risk)],
    ["计算", detail.steps.some((step) => step.layer === "datasource") ? "SQL 在数据源执行；加工在内存层" : "不查数据源"],
    ["脚本 / 大模型 / 写操作", `${detail.facts.usesScript ? "含脚本" : "无脚本"} · ${detail.facts.usesLlm ? "含大模型" : "无大模型"} · ${detail.facts.hasWrite ? "含写操作" : "只读"}`],
    ["凭据", `${detail.facts.usesSecretCred ? "密钥凭据" : "无密钥凭据"} · ${detail.facts.usesCallerCred ? "调用者凭据" : "无调用者凭据"}`],
    ["缓存", cacheNote(detail.facts)],
    ["MCP 资格", detail.facts.mcpEligible ? "有资格" : `没有资格：${detail.facts.mcpIneligibleReasons.join("、") || "没有 mcp 暴露"}`],
  ];
  grid.appendChild(h("section", { class: "cell" }, h("div", { class: "panel-head" }, h("h2", null, "运行信息")), h("div", { class: "panel-body" }, kv(facts))));

  grid.appendChild(h("section", { class: "cell" }, h("div", { class: "panel-head" }, h("h2", null, "激活资格与验收用例")), gateBody(detail, ctx)));

  const deps = detail.dependents.length === 0
    ? h("p", { class: "muted small" }, "没有服务嵌套调用它。")
    : h("ul", { class: "dep-list" }, ...detail.dependents.map((dep) => h("li", null, h("a", { href: `#/service/${encodeURIComponent(dep.serviceId)}` }, dep.name), ` · v${dep.version} · ${dep.enabled ? "已启用" : "已禁用"}`)));
  grid.appendChild(caliberPanel(detail));
  grid.appendChild(h("section", { class: "cell span-2" }, h("div", { class: "panel-head" }, h("h2", null, "依赖方与最近操作")), h("div", { class: "panel-body stack" }, deps, auditList(ctx))));
  return grid;
}

/** 用例入参的展示文本：文件 data URL 不把 base64 全文铺在页面上，显示媒体类型与字节数。 */
function paramText(value: string): string {
  if (value.startsWith("data:")) {
    const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(value);
    const raw = m?.[3] ?? "";
    const size = m?.[2] === undefined ? raw.length : Math.floor(raw.replace(/=+$/, "").length * 3 / 4);
    return `内嵌文件 ${m?.[1] ?? "application/octet-stream"}（${size} 字节）`;
  }
  return value.length > 60 ? `${value.slice(0, 57)}…` : value;
}

function renameTestFlow(ctx: DetailContext, oldName: string, oldLabel: string | undefined): void {
  const nameInput = h("input", { type: "text", value: oldName, "aria-label": "用例名" });
  const labelInput = h("input", { type: "text", value: oldLabel ?? "", "aria-label": "用例标签" });
  nameInput.style.width = "300px";
  labelInput.style.width = "300px";
  const errorBox = h("div", { class: "stack" });
  const handle = modal({
    title: "改名验收用例",
    body: [h("div", { class: "stack" }, h("label", { class: "row small" }, "用例名（字母、数字、下划线、连字符）", nameInput), h("label", { class: "row small" }, "用例标签（一句话说明）", labelInput), errorBox)],
    actions: [
      { label: "取消", onClick: () => handle.close() },
      {
        label: "保存", kind: "primary",
        onClick: async () => {
          handle.setBusy(true);
          try {
            const out = await api.renameTest(ctx.detail.service.id, ctx.detail.version, oldName, nameInput.value.trim(), labelInput.value.trim());
            handle.close();
            toast(out.message);
            const version = out.result.version;
            if (version !== ctx.detail.version) go(`#/service/${encodeURIComponent(ctx.detail.service.id)}?tab=overview&version=${version}`);
            else ctx.refresh();
          } catch (err) {
            const described = describeError(err);
            errorBox.replaceChildren(errorCard({ code: described.code, message: described.title, hint: described.hint }));
            handle.setBusy(false);
          }
        },
      },
    ],
  });
  nameInput.focus();
  nameInput.select();
}

async function deleteTestFlow(ctx: DetailContext, name: string): Promise<void> {
  const ok = await confirm({ title: `删除验收用例「${name}」？`, okLabel: "删除用例", okKind: "danger", body: [h("p", null, "删除会改写当前草稿的 tests 段并保存；生效/历史版本不能直接改。")] });
  if (!ok) return;
  try {
    const out = await api.deleteTest(ctx.detail.service.id, ctx.detail.version, name);
    toast(out.message);
    const version = out.result.version;
    if (version !== ctx.detail.version) go(`#/service/${encodeURIComponent(ctx.detail.service.id)}?tab=overview&version=${version}`);
    else ctx.refresh();
  } catch (err) {
    const described = describeError(err);
    toast(described.hint === undefined ? described.title : `${described.title}。${described.hint}`, "danger");
  }
}

function gateBody(detail: ServiceDetail, ctx: DetailContext): HTMLElement {
  const box = h("div", { class: "panel-body stack" });
  box.appendChild(h("div", { class: "policy-line" }, h("span", null, h("b", null, detail.gate.canActivate ? "你可以激活这个版本" : "你不能激活这个版本"), `：${detail.gate.hint ?? ""}`)));
  if (detail.gate.problems.length > 0) box.appendChild(h("div", null, h("b", null, "你不能激活的原因"), h("ul", { class: "steps-inline" }, ...detail.gate.problems.map((problem) => h("li", { class: "danger-text" }, problem)))));
  if (detail.gate.needsSecondPerson) {
    box.appendChild(h("div", null, h("b", null, "须第二人激活的原因"),
      h("ul", { class: "steps-inline" }, ...detail.gate.reasons.map((reason) => h("li", null, reason))),
      h("div", { class: "row" }, h("p", { class: "small muted" }, "激活人不能是创建人，且必须是管理员或拥有评审角色 dsp-reviewer 的同事；可在服务列表按「待我激活」找到它。"),
        copyButton(() => `${window.location.origin}${window.location.pathname}#/service/${encodeURIComponent(detail.service.id)}?tab=overview&version=${detail.version}`, "复制评审链接"))));
  }
  box.appendChild(h("b", null, `验收用例（${detail.tests.length} 个）`));
  if (detail.tests.length === 0) box.appendChild(h("p", { class: "small danger-text" }, "没有验收用例的版本不能激活。"));
  else {
    const editable = (detail.versions.find((version) => version.version === detail.version)?.state ?? "draft") === "draft";
    const header = editable ? ["用例", "入参", "断言", "操作"] : ["用例", "入参", "断言"];
    box.appendChild(table(header, detail.tests.map((test) => {
      const cells: Child[] = [
        h("span", null, h("b", { class: "mono" }, test.name), h("span", { class: "small muted" }, ` ${test.label ?? ""}`)),
        Object.keys(test.params).length === 0 ? h("span", { class: "muted" }, "默认入参") : h("div", { class: "chips" }, ...Object.entries(test.params).map(([key, value]) => h("span", { class: "chip", title: value.startsWith("data:") ? "文件内容已内嵌在协议 tests 段" : undefined }, `${key}=${paramText(value)}`))),
        h("ul", { class: "steps-inline small" }, ...test.expects.map((expect) => h("li", null, expect))),
      ];
      if (editable) cells.push(h("div", { class: "row-actions" },
        button("改名", { size: "sm", onClick: () => renameTestFlow(ctx, test.name, test.label) }),
        button("删除", { size: "sm", onClick: () => { void deleteTestFlow(ctx, test.name); } })));
      return cells;
    })));
    if (!editable) box.appendChild(h("p", { class: "small muted" }, "生效版本与历史版本的用例只读；先在版本页签用草稿版本修改，或生成新版本后再改。"));
  }
  return box;
}

function auditList(ctx: DetailContext): HTMLElement {
  const box = h("div", { class: "stack" }, h("b", null, "最近操作"), h("div", { class: "muted small" }, "正在加载…"));
  void api.audit({ serviceId: ctx.detail.service.id, limit: 8 }).then((page) => box.replaceChildren(h("b", null, "最近操作"), historyList(page.audit)));
  return box;
}

function exposeBody(detail: ServiceDetail): HTMLElement {
  const body = h("div", { class: "panel-body stack" });
  body.append(h("b", null, "输出"), table(["名称", "来源", "交付方式"], detail.outputs.map((output) => [output.name, output.from, output.as + (output.filename === undefined ? "" : ` · ${output.filename}`)]), { empty: "没有输出。" }));
  body.appendChild(h("b", null, "对外暴露"));
  if (detail.expose.length === 0) {
    body.appendChild(h("div", { class: "note-line" }, detail.facts.risk === "confidential" ? "密级为机密，按协议规则不能对外暴露，只能在控制台内调试与即席使用。" : "这个服务没有声明 expose，不对外提供接口、MCP 或定时任务。"));
    return body;
  }
  const exampleQuery = detail.inputs.filter((param) => param.default !== undefined || param.required).map((param) => `${param.name}=${param.default ?? ""}`).join("&");
  const cookie = state.session?.cookieName ?? "dsp_session";
  for (const expose of detail.expose) {
    const row = h("div", { class: "expose-row" });
    if (expose.kind === "api") {
      const url = `${window.location.origin}${withBase(expose.path ?? "")}${exampleQuery === "" ? "" : `?${exampleQuery}`}`;
      const curl = `curl -b "${cookie}=<你的会话令牌>" "${url}"`;
      row.append(tag(expose.method ?? "GET", "method"), h("span", { class: "mono" }, expose.path), expose.rate === undefined ? "" : h("span", { class: "muted small" }, `限流 ${expose.rate}`), copyButton(() => curl, "复制 curl"), h("pre", { class: "code wrap small" }, curl));
    } else if (expose.kind === "mcp") {
      const args = Object.fromEntries(detail.inputs.filter((param) => param.default !== undefined).map((param) => [param.name, Number(param.default ?? "0")]));
      const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: expose.tool, arguments: args } }, null, 2);
      row.append(tag("MCP", "tag-mcp"), h("span", { class: "mono" }, expose.tool), copyButton(() => `curl -b "${cookie}=<你的会话令牌>" -H "Content-Type: application/json" -d '${rpc}' ${window.location.origin}${withBase("/mcp")}`, "复制调用"), h("pre", { class: "code wrap small" }, rpc));
    } else {
      row.append(tag("定时", "tag-schedule"), h("span", null, expose.detail ?? ""), h("span", { class: "mono small" }, expose.cron ?? ""), expose.tz === undefined ? "" : h("span", { class: "muted small" }, expose.tz));
      if (expose.next !== undefined) row.appendChild(h("span", { class: "small next-fire" }, `下次触发 ${fmt.short(expose.next)}`));
      else if (expose.nextProblem !== undefined) row.appendChild(h("span", { class: "muted small" }, expose.nextProblem));
      if (expose.args !== undefined && Object.keys(expose.args).length > 0) row.appendChild(h("span", { class: "muted small" }, `入参 ${Object.entries(expose.args).map(([key, value]) => `${key}=${value}`).join("，")}`));
    }
    body.appendChild(row);
  }
  return body;
}

// ───────────── 协议 ─────────────

function protocol(ctx: DetailContext): HTMLElement {
  const { detail } = ctx;
  const issues = h("div", { class: "stack" });
  for (const issue of [...detail.loadErrors, ...detail.versions.find((version) => version.version === detail.version)?.issues ?? []]) issues.appendChild(errorCard(issue, { title: issue.message }));
  return h("div", { class: "stack" },
    detail.steps.length > 0 ? "" : issues,
    h("section", { class: "cell" },
      h("div", { class: "panel-head" }, h("h2", null, `协议 v${detail.version}`), h("span", { class: "sub" }, `${detail.xml.split("\n").length} 行 · ${fmt.bytes(detail.xml)} · ${detail.steps.length} 步 · ${detail.tests.length} 个用例`), copyButton(() => detail.xml)),
      xmlBlock(detail.xml)),
    issues);
}

// ───────────── 版本 ─────────────

function versions(ctx: DetailContext, id: string): HTMLElement {
  const { detail } = ctx;
  const list = h("ul", { class: "versions" });
  for (const version of detail.versions) {
    const stateTag = version.state === "active" ? tag("生效中", "tag-on", "check") : version.state === "draft" ? tag("草稿", "tag-warn") : tag("历史", "tag-off");
    const compat = version.compat === undefined || version.state === "active" ? "" : version.compat.compatible ? tag("兼容升级", "tag-compat") : tag("不兼容升级", "tag-breaking");
    const breaking = version.compat !== undefined && !version.compat.compatible ? h("ul", { class: "steps-inline small" }, ...version.compat.breaking.map((line) => h("li", { class: "danger-text" }, line))) : "";
    const pending = version.pending === undefined ? "" : h("span", { class: "small warn-text" }, `不兼容升级被拦下，等待确认（${fmt.time(version.pending.at)}）`);
    const review = version.review === undefined ? "" : h("span", { class: "small muted" }, `第二人激活：${version.review.reviewerName} 于 ${fmt.time(version.review.at)}`);
    const tags = h("div", { class: "tags" }, stateTag, compat, version.needsSecondPerson ? tag("须第二人", "tag-second") : "", version.issues.length > 0 ? tag(`${version.issues.length} 处问题`, "tag-danger") : "");
    const actions = h("div", { class: "act" });
    if (version.version !== detail.version) actions.appendChild(h("button", { class: "btn btn-sm", type: "button", onClick: () => { window.location.hash = ctx.href("versions", version.version); } }, "查看"));
    // 被换下来的旧版本也能重新激活（不兼容时弹层里要先勾选确认）：一键回退只回到兼容的旧版本，别的要从这里回去
    if (version.state === "draft" && version.activatable) actions.appendChild(h("button", { class: "btn btn-sm btn-primary", type: "button", onClick: () => { void activateFlow(id, version.version, ctx.refresh); } }, "激活"));
    if (version.state === "retired" && version.activatable) actions.appendChild(h("button", { class: "btn btn-sm", type: "button", onClick: () => { void activateFlow(id, version.version, ctx.refresh); } }, "激活此版本"));
    if (version.state !== "active" && detail.versions.length > 1) actions.appendChild(h("button", { class: "btn btn-sm btn-danger", type: "button", onClick: () => { void deleteVersionFlow(id, version.version, version.version === detail.version, ctx.refresh); } }, "删除"));
    list.appendChild(h("li", null,
      h("span", { class: "v mono" }, `v${version.version}`),
      h("div", { class: "note" }, tags, h("span", null, version.note ?? "（没有版本说明）"), breaking, pending, review, h("span", { class: "small muted" }, `${fmt.time(version.createdAt)} · ${version.createdByName} · ${version.warnings.length} 条告警 · 口径指纹 ${fingerprintOf(detail, version.version) ?? "—"}`)),
      actions));
  }
  return h("section", { class: "cell" }, h("div", { class: "panel-head" }, h("h2", null, "版本历史"), h("span", { class: "sub" }, "列表只显示最新版本；这里能看全部")), h("div", { class: "panel-body" }, list, auditList(ctx)));
}

/** 结果缓存：与网关同一套判断——引用了时钟或请求号、结果依赖调用者、协议没配缓存时长、有下载类输出的不缓存。 */
function cacheNote(facts: ServiceDetail["facts"]): string {
  if (facts.nondeterministic) return "不缓存（引用了时钟或请求号）";
  if (facts.dependsOnCaller) return "不缓存（结果依赖调用者）";
  if (facts.cacheTtlMs === undefined) return "不缓存（协议没有配缓存时长）";
  if (facts.downloadOutput) return "不缓存（有下载类输出，文件下载不进结果缓存）";
  return `缓存 ${fmt.duration(facts.cacheTtlMs)}（时长内同样的入参直接返回上次的结果）`;
}

// ───────────── 调用记录 ─────────────

function calls(ctx: DetailContext, id: string): HTMLElement {
  const { detail } = ctx;
  const box = h("div", { class: "panel-body stack" }, h("div", { class: "muted small" }, "正在加载…"));
  const statusSel = h("select", { "aria-label": "按状态过滤", onChange: () => { void load(); } }, h("option", { value: "" }, "全部状态"), h("option", { value: "ok" }, "成功"), h("option", { value: "error" }, "失败"));
  const hours = h("select", { "aria-label": "时间范围", onChange: () => { void load(); } }, h("option", { value: "24" }, "近 24 小时"), h("option", { value: "168" }, "近 7 天"), h("option", { value: "720" }, "近 30 天"), h("option", { value: "2160" }, "近 90 天"));
  const load = async (): Promise<void> => {
    const from = new Date(Date.now() - Number(hours.value) * 3_600_000).toISOString();
    box.replaceChildren(h("div", { class: "muted small" }, "正在加载…"));
    try {
      const page = await api.calls({ serviceId: id, from, status: statusSel.value === "" ? undefined : statusSel.value, limit: 100 });
      box.replaceChildren(h("div", { class: "row small muted" }, h("span", null, `${page.calls.length} 条（含被嵌套调用的记录）`), h("span", { class: "grow" }), page.note === "" ? "" : h("span", null, "含启动时合成的演示历史")), callsTable(page.calls));
    } catch (err) {
      box.replaceChildren(errorCard({ code: "LOAD", message: describeError(err).title }));
    }
  };
  void load();
  return h("section", { class: "cell" },
    h("div", { class: "panel-head" }, h("h2", null, "调用记录"), h("span", { class: "sub" }, detail.service.id), h("label", { class: "row small" }, "时间", hours), h("label", { class: "row small" }, "状态", statusSel)),
    box);
}

// ───────────── 调试与试调用 ─────────────

function debug(ctx: DetailContext, id: string): HTMLElement {
  const { detail } = ctx;
  const panel = debugPanel({ getXml: () => detail.xml, title: `调试 v${detail.version}` });
  panel.setProtocol(detail.inputs, detail.steps.map((step) => ({ key: step.key, id: step.id, tool: step.tool, summary: step.summary, datasource: step.datasource })));

  // 试调用：走真正的网关，以当前登录人的身份鉴权，会写调用记录
  const tryBox = h("section", { class: "cell" });
  const apis = detail.expose.filter((expose) => expose.kind === "api");
  if (apis.length === 0) {
    tryBox.append(h("div", { class: "panel-head" }, h("h2", null, "试调用")), h("div", { class: "panel-body muted" }, detail.facts.risk === "confidential" ? "机密服务不对外暴露，没有接口可以试调用。" : "这个服务没有 api 暴露。"));
  } else {
    tryBox.appendChild(tryCall(detail, id));
  }
  const mcpBox = h("section", { class: "cell" });
  const mcps = detail.expose.filter((expose) => expose.kind === "mcp");
  if (mcps.length === 0) mcpBox.append(h("div", { class: "panel-head" }, h("h2", null, "MCP 调用")), h("div", { class: "panel-body muted" }, "这个服务没有 mcp 暴露，或没有 MCP 资格。"));
  else mcpBox.appendChild(mcpCall(detail, mcps.map((expose) => expose.tool ?? "")));
  return h("div", { class: "stack" }, h("div", { class: "note-line" }, icon("info"), h("span", null, h("b", null, "调试"), "不经注册表、不写调用记录；", h("b", null, "试调用"), "走真正的网关，以当前登录人的身份鉴权，会出现在调用记录里。")), panel.el, tryBox, mcpBox);
}

function tryCall(detail: ServiceDetail, id: string): HTMLElement {
  const form: InputForm = inputForm(detail.inputs);
  const result = h("div", { class: "stack" });
  const apis = detail.expose.filter((expose) => expose.kind === "api");
  const pathSel = h("select", { "aria-label": "接口" }, ...apis.map((expose) => h("option", { value: expose.path ?? "" }, `${expose.method} ${expose.path}`)));
  const send = h("button", { class: "btn btn-primary", type: "button", onClick: async () => {
    send.disabled = true;
    result.replaceChildren(h("div", { class: "thinking" }, icon("spinner", "icon spin"), "正在调用…"));
    try {
      const method = apis.find((expose) => expose.path === pathSel.value)?.method ?? "GET";
      const query: Record<string, string> = {};
      const body: Record<string, unknown> = {};
      // GET 的入参放查询串；其它方法的入参放请求体。文件入参先上传，调用时给 { handle }，和真实调用方一个走法
      for (const [key, value] of Object.entries(form.values())) {
        if (isPickedFile(value)) body[key] = { handle: await uploadPicked(value) };
        else if (method === "GET") query[key] = String(value);
        else body[key] = value;
      }
      const out = await api.call(pathSel.value, query, method, Object.keys(body).length === 0 ? undefined : body);
      result.replaceChildren(h("div", { class: "response" },
        h("div", { class: "response-head" }, h("span", { class: `status-pill ${out.status < 400 ? "is-ok" : "is-bad"}` }, `HTTP ${out.status}`), h("span", { class: "muted" }, `${fmt.ms(out.elapsedMs)}（页面计时）`), out.runId === undefined ? "" : h("span", { class: "mono small" }, `运行号 ${out.runId}`)),
        jsonBlock(out.body)));
      void id;
    } catch (err) {
      result.replaceChildren(errorCard({ code: "CALL", message: describeError(err).title, hint: describeError(err).hint }));
    } finally {
      send.disabled = false;
    }
  } }, "发起调用");
  const row = h("div", { class: "row" }, h("label", { class: "row small" }, "接口", pathSel), h("span", { class: "muted small" }, `以 ${user()?.name ?? "未登录"} 的身份调用；未激活或已禁用时返回 409/404`), h("span", { class: "grow" }), send);
  return h("div", null, h("div", { class: "panel-head" }, h("h2", null, "试调用")), h("div", { class: "panel-body stack" }, form.el, row, result));
}

/** 文件入参选了文件后表单给出的形状（见 components.ts 的 inputForm）。 */
interface PickedFile {
  name: string;
  media: string;
  base64: string;
}

const isPickedFile = (value: unknown): value is PickedFile => typeof value === "object" && value !== null && typeof (value as { base64?: unknown }).base64 === "string";

/** 先上传文件（POST /dsp/files，请求体就是文件内容），返回句柄；调用时把句柄给进去。 */
async function uploadPicked(file: PickedFile): Promise<string> {
  const bytes = Uint8Array.from(atob(file.base64), (ch) => ch.charCodeAt(0));
  const res = await fetch(withBase(`/dsp/files?name=${encodeURIComponent(file.name)}`), { method: "POST", credentials: "same-origin", headers: { "Content-Type": file.media }, body: bytes });
  const parsed = (await res.json().catch(() => null)) as { handle?: string; error?: { message?: string } } | null;
  if (!res.ok || parsed?.handle === undefined) throw new Error(parsed?.error?.message ?? `上传「${file.name}」失败（HTTP ${res.status}）`);
  return parsed.handle;
}

function mcpCall(detail: ServiceDetail, tools: string[]): HTMLElement {
  const form: InputForm = inputForm(detail.inputs);
  const result = h("div", { class: "stack" });
  const toolSel = h("select", { "aria-label": "MCP 工具" }, ...tools.map((tool) => h("option", { value: tool }, tool)));
  const send = h("button", { class: "btn btn-primary", type: "button", onClick: async () => {
    send.disabled = true;
    try {
      const out = await api.mcpCall(toolSel.value, form.values());
      result.replaceChildren(h("div", { class: "response" },
        h("div", { class: "response-head" }, h("span", { class: `status-pill ${out.ok ? "is-ok" : "is-bad"}` }, out.ok ? "调用成功" : `调用失败（${out.error?.code ?? ""}）`), h("span", { class: "muted" }, fmt.ms(out.elapsedMs)), out.runId === undefined ? "" : h("span", { class: "mono small" }, `运行号 ${out.runId}`)),
        out.structured === undefined ? h("p", { class: "muted" }, out.content) : jsonBlock(out.structured)));
    } catch (err) {
      result.replaceChildren(errorCard({ code: "MCP", message: describeError(err).title, hint: describeError(err).hint }));
    } finally {
      send.disabled = false;
    }
  } }, "调用工具");
  return h("div", null, h("div", { class: "panel-head" }, h("h2", null, "MCP 调用")), h("div", { class: "panel-body stack" }, form.el, h("div", { class: "row" }, h("label", { class: "row small" }, "工具", toolSel), h("span", { class: "grow" }), send), result));
}
