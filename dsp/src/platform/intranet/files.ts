/**
 * 内网对接 · 文件入参的解析（FileParserPort）。对接进度：用本机的解析器，没有接平台的。
 *
 * 协议的文件入参（type="file"）：调用方上传文件，经这里解析成表格交给 formula 等步骤。
 * 现在用的是本机解析器（platform/local/file-input.ts）：认 CSV、TSV、JSON、纯文本，零依赖。
 * 平台有现成的文件解析器（Excel 等）时把 createIntranetFileParser 换成真实现；accepts 列出能解析的媒体类型，
 * parse 把 FileParseRequest（文件名、媒体类型、字节、声明的列与类型、行数上限）解析成 Table。
 * 注意入参声明的列与类型在 req.fields 里；没声明的列按字符串带出来；超过 maxRows 报 LIMIT 类的错。
 */
import type { FileParserPort } from "../ports.ts";
import { createLocalFileParser } from "../local/file-input.ts";

export function createIntranetFileParser(): FileParserPort {
  return createLocalFileParser();
}
