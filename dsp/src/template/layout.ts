// 默认的版式分片：一份不带脚本的网页骨架。
//
// 内容安全策略写在这一页的 meta 里：不加载任何外部资源，不放行脚本；只允许内联样式与同源、内嵌的图片。
// 平台可以在装配时登记自己的 layout 模板把它换掉，模板里照常写 {{ content }} 与 {{ 标题等参数 }}。

export const DEFAULT_LAYOUT = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:">
<title>{{ title }}</title>
<style>
body { margin: 0; padding: 32px 40px 48px; font: 15px/1.75 -apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif; color: #1f2329; background: #fff; }
main { max-width: 1080px; margin: 0 auto; }
h1 { font-size: 24px; margin: 0 0 16px; }
h2 { font-size: 20px; margin: 28px 0 12px; }
h3 { font-size: 16px; margin: 20px 0 8px; }
table { border-collapse: collapse; margin: 12px 0 16px; font-variant-numeric: tabular-nums; }
th, td { border: 1px solid #dee0e3; padding: 6px 12px; text-align: left; vertical-align: top; }
th.num, td.num { text-align: right; }
th { background: #f5f6f7; font-weight: 600; }
code { background: #f5f6f7; padding: 1px 5px; border-radius: 3px; }
pre { background: #f5f6f7; padding: 12px 16px; overflow: auto; border-radius: 4px; }
pre code { padding: 0; background: none; }
blockquote { margin: 12px 0; padding: 4px 16px; border-left: 3px solid #dee0e3; color: #646a73; }
img { max-width: 100%; }
hr { border: 0; border-top: 1px solid #dee0e3; margin: 20px 0; }
</style>
</head>
<body>
<main>
{{ content }}
</main>
</body>
</html>
`;
