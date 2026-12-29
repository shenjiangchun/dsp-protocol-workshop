/**
 * 改动对比：两段协议 XML 之间，按 meta、入参、步骤、输出、暴露方式、用例逐项列出增、删、改。
 * 给创建流右侧的“改了什么”用；兼容性判断另由注册表的 compare 负责。
 */
import { allSteps } from "../../../protocol/graph.ts";
import type { InputParam, ProtocolDoc, StepNode } from "../../../protocol/model.ts";
import type { Change } from "../types.ts";
import { loadXml, opText } from "../views.ts";

/** 折叠结构空白（决策 D175）：引号（单引号、双引号、反引号）内部的空白原样保留，引号外的连续空白折成一个空格。 */
function foldCode(text: string): string {
  let out = "";
  let quote: string | undefined;
  let pending = false;
  for (const ch of text) {
    if (quote !== undefined) {
      out += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      if (pending) out += " ";
      out += ch;
      quote = ch;
      pending = false;
      continue;
    }
    if (/\s/.test(ch)) {
      pending = true;
      continue;
    }
    if (pending && out !== "") out += " ";
    pending = false;
    out += ch;
  }
  return out;
}

/** 步骤的“内容指纹”：工具、数据源与正文；SQL、脚本、模板只折叠引号外的空白——引号内的空白参与比较。 */
function stepBody(step: StepNode): string {
  const body = step.body;
  switch (body.kind) {
    case "sql":
      return `sql ${step.datasource ?? ""}\n${foldCode(body.sql)}`;
    case "formula":
      return `formula\n${body.ops.map(opText).join("\n")}`;
    case "expr":
      return `expr ${foldCode(body.expr)}`;
    case "protocol":
      return `protocol ${body.call.id} v${body.call.version ?? "active"}(${body.args.map((arg) => `${arg.name}=${arg.value}`).join(",")})`;
    case "http":
      return `http ${body.request.method} ${body.request.url}`;
    case "llm":
      return `llm ${body.model ?? ""} ${foldCode(body.prompt)}`;
    case "script":
      return `script ${body.lang} ${foldCode(body.code)}`;
    case "render":
      return `render ${foldCode(body.template ?? body.sheets?.map((sheet) => sheet.name).join(",") ?? "")}`;
    case "none":
      return "none";
  }
}

const inputText = (param: InputParam): string =>
  `${param.type}${param.required ? " 必填" : "可选"}${param.default === undefined ? "" : `，默认 ${param.default}`}${param.range === undefined ? "" : `，范围 ${param.range}`}`;

function firstDiff(before: string, after: string): { before: string; after: string } {
  const a = before.split("\n");
  const b = after.split("\n");
  const at = a.findIndex((line, index) => line !== b[index]);
  return at < 0 ? { before, after } : { before: a.slice(0, at + 1).join("\n"), after: (b.slice(0, at + 1).join("\n") || after) };
}

export function diffDocs(oldDoc: ProtocolDoc, newDoc: ProtocolDoc): Change[] {
  const out: Change[] = [];
  if (oldDoc.meta.name !== newDoc.meta.name) out.push({ kind: "mod", where: "meta", id: "name", what: "服务改名", before: oldDoc.meta.name, after: newDoc.meta.name });
  if ((oldDoc.meta.description ?? "") !== (newDoc.meta.description ?? "")) out.push({ kind: "mod", where: "meta", id: "description", what: "描述变了", before: oldDoc.meta.description, after: newDoc.meta.description });
  if (oldDoc.meta.risk !== newDoc.meta.risk) out.push({ kind: "mod", where: "meta", id: "risk", what: "密级变了", before: oldDoc.meta.risk ?? "（未声明）", after: newDoc.meta.risk ?? "（未声明）" });

  const oldInputs = new Map(oldDoc.inputs.map((param) => [param.name, param]));
  const newInputs = new Map(newDoc.inputs.map((param) => [param.name, param]));
  for (const [name, param] of newInputs) {
    const old = oldInputs.get(name);
    if (old === undefined) out.push({ kind: "add", where: "inputs", id: name, what: `新增入参 ${name}：${inputText(param)}` });
    else if (inputText(old) !== inputText(param)) out.push({ kind: "mod", where: "inputs", id: name, what: `入参 ${name} 的约束变了`, before: inputText(old), after: inputText(param) });
  }
  for (const [name, param] of oldInputs) if (!newInputs.has(name)) out.push({ kind: "del", where: "inputs", id: name, what: `去掉入参 ${name}` });

  const oldSteps = new Map(allSteps(oldDoc).map((step) => [step.id, step]));
  const newSteps = new Map(allSteps(newDoc).map((step) => [step.id, step]));
  for (const [id, step] of newSteps) {
    const old = oldSteps.get(id);
    if (old === undefined) out.push({ kind: "add", where: "flow", id, what: `新增步骤 ${id}（${step.tool}）` });
    else if (stepBody(old) !== stepBody(step)) out.push({ kind: "mod", where: "flow", id, what: `步骤 ${id} 的逻辑变了`, ...firstDiff(stepBody(old), stepBody(step)) });
  }
  for (const id of oldSteps.keys()) if (!newSteps.has(id)) out.push({ kind: "del", where: "flow", id, what: `去掉步骤 ${id}` });

  const oldOutputs = new Map(oldDoc.outputs.map((output) => [output.name, `${output.from} → ${output.as}`]));
  const newOutputs = new Map(newDoc.outputs.map((output) => [output.name, `${output.from} → ${output.as}`]));
  for (const [name, text] of newOutputs) {
    const old = oldOutputs.get(name);
    if (old === undefined) out.push({ kind: "add", where: "outputs", id: name, what: `新增输出 ${name}：${text}` });
    else if (old !== text) out.push({ kind: "mod", where: "outputs", id: name, what: `输出 ${name} 变了`, before: old, after: text });
  }
  for (const name of oldOutputs.keys()) if (!newOutputs.has(name)) out.push({ kind: "del", where: "outputs", id: name, what: `去掉输出 ${name}` });

  const exposeKey = (doc: ProtocolDoc): Map<string, string> => {
    const out = new Map<string, string>();
    for (const expose of doc.expose) {
      if (expose.kind === "api") out.set(`api ${expose.method} ${expose.urlPath}`, `限流 ${expose.rate ? `${expose.rate.count} 次 / ${expose.rate.windowMs / 1000}s` : "默认"}${expose.returns ? `，返回 ${expose.returns}` : ""}`);
      else if (expose.kind === "mcp") out.set(`mcp ${expose.tool}`, expose.description ?? "");
      else if (expose.kind === "event") out.set(`event ${expose.topic}`, expose.args.map((arg) => `${arg.name}=${arg.value}`).join(", "));
      else out.set(`schedule ${expose.cron}`, expose.args.map((arg) => `${arg.name}=${arg.value}`).join(", "));
    }
    return out;
  };
  const oldExpose = exposeKey(oldDoc);
  const newExpose = exposeKey(newDoc);
  for (const [key, text] of newExpose) {
    const old = oldExpose.get(key);
    if (old === undefined) out.push({ kind: "add", where: "expose", id: key, what: `新增暴露方式 ${key}` });
    else if (old !== text) out.push({ kind: "mod", where: "expose", id: key, what: `${key} 的设置变了`, before: old, after: text });
  }
  for (const key of oldExpose.keys()) if (!newExpose.has(key)) out.push({ kind: "del", where: "expose", id: key, what: `去掉暴露方式 ${key}` });

  const policyText = (doc: ProtocolDoc): string[] => {
    const p = doc.policies;
    return [
      p.cacheTtlMs === undefined ? "不缓存" : `缓存 ${p.cacheTtlMs / 1000}s`,
      `超时 ${p.timeoutMs === undefined ? "默认" : `${p.timeoutMs / 1000}s`}`,
      p.maxRows === undefined ? "行数上限默认" : `行数上限 ${p.maxRows}`,
      p.maxDbCalls === undefined ? "" : `查库次数上限 ${p.maxDbCalls}`,
    ].filter((line) => line !== "");
  };
  const oldPolicies = policyText(oldDoc);
  const newPolicies = policyText(newDoc);
  if (oldPolicies.join("|") !== newPolicies.join("|")) {
    out.push({ kind: "mod", where: "meta", id: "policies", what: "运行策略变了", before: oldPolicies.join("，"), after: newPolicies.join("，") });
  }

  if (oldDoc.tests.length !== newDoc.tests.length) {
    out.push({ kind: "mod", where: "tests", id: "tests", what: "验收用例数量变了", before: `${oldDoc.tests.length} 个`, after: `${newDoc.tests.length} 个` });
  }
  return out;
}

/** 两段 XML 的改动；任一段解析不了时返回空数组。 */
export function diffXml(oldXml: string | undefined, newXml: string): Change[] {
  if (oldXml === undefined) return [];
  const oldDoc = loadXml(oldXml).doc;
  const newDoc = loadXml(newXml).doc;
  return oldDoc === undefined || newDoc === undefined ? [] : diffDocs(oldDoc, newDoc);
}
