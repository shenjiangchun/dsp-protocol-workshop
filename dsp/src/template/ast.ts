// 模板语法树的节点。line、column 是节点在模板里的位置，从 1 开始，列按 Unicode 码点计。

export interface Pos {
  line: number;
  column: number;
}

export type TNode =
  | ({ type: "text"; text: string } & Pos)
  | ({ type: "output"; expr: string } & Pos)
  | ({ type: "if"; branches: TBranch[] } & Pos)
  | ({ type: "each"; expr: string; body: TNode[] } & Pos)
  | ({ type: "partial"; name: string; params: TParam[] } & Pos);

/** 条件的一个分支。expr 为 null 表示 else。 */
export interface TBranch {
  expr: string | null;
  body: TNode[];
  line: number;
  column: number;
}

/** 分片的一个参数：名字与作为值的表达式。 */
export interface TParam {
  name: string;
  expr: string;
  line: number;
  column: number;
}

export type BlockNode = Extract<TNode, { type: "if" | "each" }>;
