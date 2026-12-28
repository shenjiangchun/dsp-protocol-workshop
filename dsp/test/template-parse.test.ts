import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ExprError } from "../src/expr/errors.ts";
import type { TNode } from "../src/template/ast.ts";
import { parseTemplate, positionAt } from "../src/template/parse.ts";

function outputOf(source: string): string[] {
  return parseTemplate(source)
    .filter((node: TNode) => node.type === "output")
    .map((node) => (node.type === "output" ? node.expr : ""));
}

/** 模板里的文本：条件取第一个分支，循环的正文取一次。用来检查空白处理。 */
function textOf(source: string): string {
  const walk = (nodes: TNode[]): string => {
    let out = "";
    for (const node of nodes) {
      if (node.type === "text") out += node.text;
      else if (node.type === "if") out += walk(node.branches[0]?.body ?? []);
      else if (node.type === "each") out += walk(node.body);
    }
    return out;
  };
  return walk(parseTemplate(source));
}

/** 断言解析抛出 ExprError，并返回它供进一步断言。 */
function errorOf(source: string): ExprError {
  try {
    parseTemplate(source);
  } catch (error) {
    assert.ok(error instanceof ExprError, `应抛出 ExprError，实际为：${String(error)}`);
    return error;
  }
  assert.fail(`应抛出 ExprError，但解析成功了：${JSON.stringify(source)}`);
}

describe("模板解析", () => {
  describe("文本与输出", () => {
    test("纯文本是一个文本节点", () => {
      assert.deepEqual(parseTemplate("你好，世界"), [{ type: "text", text: "你好，世界", line: 1, column: 1 }]);
    });

    test("空模板得到空数组", () => {
      assert.deepEqual(parseTemplate(""), []);
    });

    test("插值：表达式两端的空白被去掉", () => {
      assert.deepEqual(outputOf("a {{  amount + 1 }} b"), ["amount + 1"]);
    });

    test("字符串里的 }} 不会被当成标签结束", () => {
      assert.deepEqual(outputOf('{{ concat("}}", "x") }}'), ['concat("}}", "x")']);
      assert.deepEqual(outputOf("{{ replace(s, '}}', '') }}"), ["replace(s, '}}', '')"]);
    });

    test("正文里落单的 }} 原样保留", () => {
      assert.deepEqual(parseTemplate("a }} b"), [{ type: "text", text: "a }} b", line: 1, column: 1 }]);
    });

    test("位置：行从 1 开始，列按码点计", () => {
      assert.deepEqual(positionAt("ab\nc中文{{x}}", 6), { line: 2, column: 4 });
      const nodes = parseTemplate("ab\nc中文{{ x }}");
      const last = nodes[nodes.length - 1];
      assert.equal(last?.line, 2);
      assert.equal(last?.column, 4);
    });
  });

  describe("条件与循环", () => {
    test("if / else if / else", () => {
      const [node] = parseTemplate("{{#if a}}A{{else if b}}B{{else}}C{{/if}}");
      assert.ok(node?.type === "if");
      assert.deepEqual(
        node.branches.map((b) => [b.expr, b.body.length]),
        [
          ["a", 1],
          ["b", 1],
          [null, 1],
        ],
      );
    });

    test("elseif 与 else if 等价", () => {
      const [node] = parseTemplate("{{#if a}}{{elseif b}}B{{/if}}");
      assert.ok(node?.type === "if");
      assert.equal(node.branches[1]?.expr, "b");
    });

    test("嵌套的块", () => {
      const [outer] = parseTemplate("{{#each list}}{{#if ok}}x{{/if}}{{/each}}");
      assert.ok(outer?.type === "each");
      assert.equal(outer.expr, "list");
      const inner = outer.body[0];
      assert.ok(inner?.type === "if");
      assert.equal(inner.branches[0]?.expr, "ok");
    });

    test("独占一行的块标签连同所在行一起去掉", () => {
      const source = ["表头", "{{#if show}}", "内容", "{{/if}}", "表尾", "", "{{#each list}}", "行", "{{/each}}", "结束"].join("\n");
      assert.equal(textOf(source), "表头\n内容\n表尾\n\n行\n结束");
    });

    test("缩进的块标签同样整行去掉，且只去掉标签自己那行的缩进", () => {
      const source = "  {{#if a}}\n    x\n  {{/if}}\ny";
      assert.equal(textOf(source), "    x\ny");
    });

    test("行内写法的块标签不动空白", () => {
      const source = "WHERE 1=1\n  {{#if region}} AND r = {{ region }}{{/if}}\nORDER BY 1";
      const [first, ...rest] = parseTemplate(source);
      assert.ok(first?.type === "text");
      assert.equal(first.text, "WHERE 1=1\n  ");
      assert.equal(rest[0]?.line, 2);
    });

    test("模板末尾的块标签后面只剩空白时也去掉", () => {
      assert.equal(textOf("x\n{{#if a}}\ny\n{{/if}}  \n"), "x\ny\n");
    });
  });

  describe("分片", () => {
    test("名字与参数", () => {
      const [node] = parseTemplate('{{> layout title="各大区 报告" subtitle=\'年度\' }}');
      assert.ok(node?.type === "partial");
      assert.equal(node.name, "layout");
      assert.deepEqual(
        node.params.map((p) => [p.name, p.expr]),
        [
          ["title", '"各大区 报告"'],
          ["subtitle", "'年度'"],
        ],
      );
    });

    test("参数值可以是不带空白的名字或数字", () => {
      const [node] = parseTemplate("{{> card title=report.name count=3 }}");
      assert.ok(node?.type === "partial");
      assert.deepEqual(
        node.params.map((p) => p.expr),
        ["report.name", "3"],
      );
    });

    test("没有参数的分片", () => {
      const [node] = parseTemplate("{{> footer}}");
      assert.ok(node?.type === "partial");
      assert.equal(node.name, "footer");
      assert.deepEqual(node.params, []);
    });
  });

  describe("语法错误", () => {
    test("标签没有结束的 }}，位置指向标签开始处", () => {
      const error = errorOf("第一行\nabc {{ a + 1");
      assert.equal(error.code, "EXPR");
      assert.equal(error.line, 2);
      assert.equal(error.column, 5);
      assert.match(error.message, /缺少结束/);
    });

    test("引号不闭合时也算没有结束", () => {
      assert.match(errorOf('{{ concat("a }}').message, /缺少结束/);
    });

    test("空的插值", () => {
      assert.match(errorOf("{{   }}").message, /没有表达式/);
    });

    test("不认识的块标签", () => {
      const error = errorOf("{{#for x in y}}");
      assert.match(error.message, /不认识的模板标签 #for/);
      assert.match(error.hint ?? "", /#if/);
    });

    test("不认识的结束标签", () => {
      assert.match(errorOf("{{/for}}").message, /不认识的模板标签/);
    });

    test("结束标签前面没有对应的开始", () => {
      assert.match(errorOf("{{/if}}").message, /前面没有对应的/);
      assert.match(errorOf("{{#each a}}{{/if}}").message, /前面没有对应的/);
    });

    test("else 只能出现在 if 里", () => {
      assert.match(errorOf("{{#each a}}{{else}}").message, /只能出现在 \{\{#if\}\} 里/);
      assert.match(errorOf("{{else}}").message, /只能出现在/);
    });

    test("else 后面既不是正文也不是条件", () => {
      assert.match(errorOf("{{#if a}}{{else what}}").message, /else 后面/);
    });

    test("#if 与 #each 后面必须有表达式", () => {
      assert.match(errorOf("{{#if}}").message, /要写条件/);
      assert.match(errorOf("{{#each}}").message, /要写要遍历的数组/);
    });

    test("没有结束标签时提示补上，并指出是哪一种块", () => {
      const error = errorOf("{{#each a}}x");
      assert.match(error.message, /#each\}\} 块没有结束标签/);
      assert.match(error.hint ?? "", /\{\{\/each\}\}/);
    });

    test("分片没有名字", () => {
      assert.match(errorOf("{{>}}").message, /要写分片的名字/);
    });

    test("分片参数缺少名字或重复", () => {
      assert.match(errorOf('{{> layout "标题"}}').message, /缺少名字/);
      assert.match(errorOf("{{> layout a=1 a=2 }}").message, /写重复了/);
    });

    test("嵌套超过上限时报 LIMIT", () => {
      const depth = 33;
      const source = "{{#if a}}".repeat(depth) + "x" + "{{/if}}".repeat(depth);
      const error = errorOf(source);
      assert.equal(error.code, "LIMIT");
      assert.match(error.message, /嵌套超过/);
    });
  });
});
