import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { escapeMarkdown } from "../src/template/escape.ts";
import { markdownToHtml, renderInline } from "../src/template/markdown.ts";

const html = (source: string): string => markdownToHtml(source).replace(/\n/g, "⏎");

describe("Markdown 转 HTML", () => {
  describe("块", () => {
    test("段落与软换行", () => {
      assert.equal(html("第一段\n第二行\n\n第二段"), "<p>第一段⏎第二行</p>⏎<p>第二段</p>");
    });

    test("标题：末尾的 # 去掉，但 C# 里的 # 保留", () => {
      assert.equal(html("## 标题 ##\n\n# C#"), "<h2>标题</h2>⏎<h1>C#</h1>");
      assert.equal(html("####### 七级不是标题"), "<p>####### 七级不是标题</p>");
    });

    test("分隔线", () => {
      assert.equal(html("---\n\n***\n\n- - -"), "<hr>⏎<hr>⏎<hr>");
    });

    test("围栏代码：内容原样保留并转义，语言成为 class", () => {
      const source = "```sql\nSELECT 1 < 2\nFROM t -- 说明\n```";
      assert.equal(html(source), '<pre><code class="language-sql">SELECT 1 &lt; 2⏎FROM t -- 说明</code></pre>');
    });

    test("没有闭合的围栏到末尾为止", () => {
      assert.equal(html("```\na < b"), "<pre><code>a &lt; b</code></pre>");
    });

    test("引用", () => {
      assert.equal(html("> 引用\n> 第二行"), "<blockquote>⏎<p>引用⏎第二行</p>⏎</blockquote>");
    });

    test("无序清单", () => {
      assert.equal(html("- 甲\n- 乙\n* 丙"), "<ul>⏎<li>甲</li>⏎<li>乙</li>⏎</ul>⏎<ul>⏎<li>丙</li>⏎</ul>");
    });

    test("有序清单：起始序号不是 1 时带 start", () => {
      assert.equal(html("3. 三\n4. 四"), '<ol start="3">⏎<li>三</li>⏎<li>四</li>⏎</ol>');
      assert.equal(html("1) 一\n2) 二"), "<ol>⏎<li>一</li>⏎<li>二</li>⏎</ol>");
    });

    test("嵌套清单：缩进更深一层的清单进上一条目", () => {
      const source = "- 华东\n  - 上海\n  - 江苏\n    - 南京\n- 华北";
      const want = [
        "<ul>",
        "<li>",
        "<p>华东</p>",
        "<ul>",
        "<li>上海</li>",
        "<li>",
        "<p>江苏</p>",
        "<ul>",
        "<li>南京</li>",
        "</ul>",
        "</li>",
        "</ul>",
        "</li>",
        "<li>华北</li>",
        "</ul>",
      ].join("⏎");
      assert.equal(html(source), want);
    });

    test("条目之间的空行不拆开清单；条目的续行并入同一段", () => {
      assert.equal(html("- 甲\n\n- 乙"), "<ul>⏎<li>甲</li>⏎<li>乙</li>⏎</ul>");
      assert.equal(html("- 甲\n第二行\n- 乙"), "<ul>⏎<li>甲⏎第二行</li>⏎<li>乙</li>⏎</ul>");
    });

    test("清单在空行与普通段落处结束", () => {
      assert.equal(html("- 甲\n\n说明\n- 乙"), "<ul>⏎<li>甲</li>⏎</ul>⏎<p>说明</p>⏎<ul>⏎<li>乙</li>⏎</ul>");
    });

    test("段落后面紧跟清单：段落不被吃进清单", () => {
      assert.equal(html("说明：\n- 甲"), "<p>说明：</p>⏎<ul>⏎<li>甲</li>⏎</ul>");
    });

    test("表格：对齐、单元格数不一致时补齐与丢弃", () => {
      const source = "| 大区 | 销售额 | 备注 |\n| --- | ---: | :-: |\n| 华东 | 1,200 |\n| 华北 | 900 | *高* | 多余 |";
      const want = [
        "<table>",
        "<thead>",
        '<tr><th>大区</th><th style="text-align:right">销售额</th><th style="text-align:center">备注</th></tr>',
        "</thead>",
        "<tbody>",
        '<tr><td>华东</td><td style="text-align:right">1,200</td><td style="text-align:center"></td></tr>',
        '<tr><td>华北</td><td style="text-align:right">900</td><td style="text-align:center"><em>高</em></td></tr>',
        "</tbody>",
        "</table>",
      ].join("⏎");
      assert.equal(html(source), want);
    });

    test("不是对齐行的竖线文本仍是段落", () => {
      assert.equal(html("a | b\n-x- | -y-"), "<p>a | b⏎-x- | -y-</p>");
    });

    test("Windows 换行符按一行处理", () => {
      assert.equal(html("# 标题\r\n\r\n正文"), "<h1>标题</h1>⏎<p>正文</p>");
    });
  });

  describe("行内", () => {
    test("行内代码、强调、粗体、删除线；下划线在单词里不是强调", () => {
      const source = "`a<b` *斜* **粗** ~~删~~ __下划线__ snake_case_name a*b*c";
      assert.equal(
        html(source),
        "<p><code>a&lt;b</code> <em>斜</em> <strong>粗</strong> <del>删</del> <strong>下划线</strong> snake_case_name a<em>b</em>c</p>",
      );
    });

    test("星号两侧是空白时不是强调", () => {
      assert.equal(html("2 * 3 * 4"), "<p>2 * 3 * 4</p>");
    });

    test("链接：外部地址带 rel；不安全的地址只留文字", () => {
      const source = '[平台](https://example.com/a "标题") [站内](/dsp/files/1) [坏](javascript:alert(1)) [数据](data:text/html,x)';
      assert.equal(
        html(source),
        '<p><a href="https://example.com/a" title="标题" rel="noopener noreferrer">平台</a> <a href="/dsp/files/1">站内</a> 坏 数据</p>',
      );
    });

    test("链接文字里的强调照样解析；地址里的括号与转义", () => {
      assert.equal(html("[**粗**链接](https://example.com/a\\(b\\))"), '<p><a href="https://example.com/a(b)" rel="noopener noreferrer"><strong>粗</strong>链接</a></p>');
    });

    test("图片：位图的 data 地址放行，svg 与脚本地址不放行", () => {
      const source = "![图](https://x/a.png) ![坏](javascript:alert(1)) ![内嵌](data:image/svg+xml;base64,AAAA) ![位图](data:image/png;base64,iVBORw0KGgo=)";
      assert.equal(
        html(source),
        '<p><img src="https://x/a.png" alt="图"> 坏 内嵌 <img src="data:image/png;base64,iVBORw0KGgo=" alt="位图"></p>',
      );
    });

    test("自动链接：地址与邮箱", () => {
      assert.equal(html("<https://auto.link/a> 与 <a@b.c>"), '<p><a href="https://auto.link/a" rel="noopener noreferrer">https://auto.link/a</a> 与 <a href="mailto:a@b.c" rel="noopener noreferrer">a@b.c</a></p>');
    });

    test("原始 HTML 一律按文字显示，事件属性不会生效", () => {
      assert.equal(html('<div onclick="x">hi</div>'), "<p>&lt;div onclick=&quot;x&quot;&gt;hi&lt;/div&gt;</p>");
      assert.equal(html("<script>alert(1)</script>"), "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
      assert.equal(html('<img src=x onerror="alert(1)">'), "<p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt;</p>");
    });

    test("硬换行：行尾两个空格或反斜杠", () => {
      assert.equal(html("第一行  \n第二行\\\n第三行\n第四行"), "<p>第一行<br>⏎第二行<br>⏎第三行⏎第四行</p>");
    });

    test("反斜杠转义还原成字面字符", () => {
      assert.equal(renderInline("\\*不是强调\\* \\| a\\<b"), "*不是强调* | a&lt;b");
    });

    test("被 Markdown 转义的数据值渲染后显示为原文", () => {
      const value = escapeMarkdown("a|b*c<d>&e");
      const row = `| 值 |\n| --- |\n| ${value} |`;
      assert.ok(html(row).includes("<td>a|b*c&amp;lt;d&amp;gt;&amp;amp;e</td>"), html(row));
    });

    test("没有闭合的反引号按文字显示", () => {
      assert.equal(html("`没有闭合"), "<p>`没有闭合</p>");
    });
  });
});
