// 行列计算：换行符识别 \n、\r\n、\r；列按 Unicode 码点计数（一个汉字、一个 emoji 都算一列）。

export interface LineCol {
  line: number;
  col: number;
}

/**
 * 把偏移（UTF-16 代码单元）换算成行列。行首位置与列号都是增量维护的：
 * 解析过程中按递增顺序查询时总代价是线性的，即使整份文件只有一行。
 * 向后查询也正确，只是需要从行首重新数列。
 */
export class LineIndex {
  private readonly src: string;
  /** 每一行第一个字符的偏移；下标即行号减一。 */
  private readonly lineStarts: number[] = [0];
  /** 已经扫描过的偏移（不含）。 */
  private scanned: number = 0;
  /** 上一次算出列号的偏移，以及该处的列号。 */
  private colOffset: number = 0;
  private colValue: number = 1;
  /** 文件开头是否有 BOM；BOM 不可见，不占列。 */
  private readonly bom: boolean;

  constructor(src: string) {
    this.src = src;
    this.bom = src.charCodeAt(0) === 0xfeff;
  }

  at(offset: number): LineCol {
    this.scanTo(offset);
    const starts = this.lineStarts;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      const start = starts[mid];
      if (start !== undefined && start <= offset) lo = mid;
      else hi = mid - 1;
    }
    const lineStart = starts[lo] ?? 0;
    // 上次算过的位置与 offset 在同一行且在其前，就从那里接着数；否则从行首数。
    const reusable = this.colOffset >= lineStart && this.colOffset <= offset;
    let col = reusable ? this.colValue : 1;
    for (let i = reusable ? this.colOffset : lineStart; i < offset; i++) {
      if (i === 0 && this.bom) continue;
      // 代理对的后半部分不单独占一列。
      const c = this.src.charCodeAt(i);
      if (c < 0xdc00 || c > 0xdfff) col++;
    }
    this.colOffset = offset;
    this.colValue = col;
    return { line: lo + 1, col };
  }

  /** 向前扫描到 offset，记录其中每个换行符之后的位置。 */
  private scanTo(offset: number): void {
    const src = this.src;
    const end = Math.min(offset, src.length);
    let i = this.scanned;
    while (i < end) {
      const c = src.charCodeAt(i);
      if (c === 0x0a) {
        this.lineStarts.push(i + 1);
        i += 1;
      } else if (c === 0x0d) {
        if (src.charCodeAt(i + 1) === 0x0a) {
          this.lineStarts.push(i + 2);
          i += 2;
        } else {
          this.lineStarts.push(i + 1);
          i += 1;
        }
      } else {
        i += 1;
      }
    }
    if (i > this.scanned) this.scanned = i;
  }
}
