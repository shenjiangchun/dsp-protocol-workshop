/**
 * 接口签名（决策 D139）：HMAC-SHA256，签名覆盖 版本、时间戳、方法、路径与请求体哈希，防重放由时间戳容差保证。
 *   待签字符串：`v1\n<毫秒时间戳>\n<大写方法>\n<路径>\n<请求体 SHA-256 十六进制>`
 *   头格式：X-Dsp-Signature: t=<毫秒时间戳>,v1=<十六进制签名>
 * 本模块只给签名与校验；入站验签挂在平台网关（内网对接时由平台适配器在鉴权端口里用这里的方法做）。
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-dsp-signature";
/** 时间戳容差：签名与验签两台机器的时钟偏差 + 传输时间。 */
export const DEFAULT_TOLERANCE_MS = 5 * 60 * 1000;

export interface SignInput {
  method: string;
  /** 路径，不含查询串。 */
  path: string;
  /** 原始请求体；没有请求体给空串。 */
  body?: string;
  /** 毫秒时间戳；默认取当前时间。 */
  timestamp?: number;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** 待签字符串。 */
export function signingPayload(input: SignInput): string {
  const t = String(input.timestamp ?? Date.now());
  return `v1\n${t}\n${input.method.trim().toUpperCase()}\n${input.path}\n${sha256(input.body ?? "")}`;
}

export function signRequest(secret: string, input: SignInput): { timestamp: number; signature: string } {
  const timestamp = input.timestamp ?? Date.now();
  const signature = createHmac("sha256", secret).update(signingPayload({ ...input, timestamp })).digest("hex");
  return { timestamp, signature };
}

/** 拼成请求头里的一串。 */
export function signatureHeader(secret: string, input: SignInput): string {
  const { timestamp, signature } = signRequest(secret, input);
  return `t=${timestamp},v1=${signature}`;
}

/** 校验签名：时间戳在容差内、签名一致。 */
export function verifySignature(secret: string, input: SignInput, timestamp: number, signature: string, toleranceMs = DEFAULT_TOLERANCE_MS): boolean {
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > toleranceMs) return false;
  const expected = Buffer.from(signRequest(secret, { ...input, timestamp }).signature, "hex");
  const given = Buffer.from(signature, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** 校验请求头里的那一串：格式不对或签不过都算不通过。 */
export function verifySignatureHeader(secret: string, input: SignInput, header: string | undefined, toleranceMs = DEFAULT_TOLERANCE_MS): boolean {
  if (header === undefined) return false;
  const match = /^t=(\d+),v1=([0-9a-f]+)$/i.exec(header.trim());
  if (match === null) return false;
  return verifySignature(secret, input, Number(match[1]), match[2] ?? "", toleranceMs);
}
