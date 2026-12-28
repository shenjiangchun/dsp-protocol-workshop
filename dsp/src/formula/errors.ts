// 算子执行错误。
//
// 类定义在 src/core/errors.ts：表格辅助函数（core）也要抛它，而 formula 依赖 core。
// 这里原样再导出，算子与工具照旧从本文件引用。
export { FormulaError } from "../core/errors.ts";
