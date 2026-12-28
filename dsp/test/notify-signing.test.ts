// 通知端口（决策 D140）与接口签名（决策 D139）。
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOutboxNotifyPort } from "../src/platform/index.ts";
import { SIGNATURE_HEADER, signatureHeader, signingPayload, signRequest, verifySignature, verifySignatureHeader } from "../src/gateway/signing.ts";

const context = () => ({ runId: "r", principal: { kind: "owner" as const, ownerId: "a" }, signal: new AbortController().signal });

test("通知替身：每封通知写一个发件箱文件，内容完整", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsp-notify-"));
  try {
    const port = createOutboxNotifyPort({ dir, now: () => new Date("2026-12-28T10:00:00.000Z") });
    await port.send({ to: ["alice@example.com"], subject: "各大区销售简报", body: "# 简报\n\n内容", context: context() });
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    const record = JSON.parse(readFileSync(join(dir, files[0] ?? ""), "utf8")) as { to: string[]; subject: string; body: string };
    assert.deepEqual(record.to, ["alice@example.com"]);
    assert.equal(record.subject, "各大区销售简报");
    assert.match(record.body, /简报/);
    assert.match(files[0] ?? "", /^2026-12-28T10-00-00-000Z-/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("接口签名：签验往返、篡改与过期都被拒（决策 D139）", () => {
  const secret = "dsp-secret";
  const input = { method: "GET", path: "/v1/x", body: "" };
  const { timestamp, signature } = signRequest(secret, { ...input, timestamp: 1_700_000_000_000 });
  // 固定向量：与 node:crypto 手工算的一致（防实现自己跟自己绕圈）
  assert.equal(signingPayload({ ...input, timestamp: 1_700_000_000_000 }), "v1\n1700000000000\nGET\n/v1/x\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(signature, "21bcf82e766ec285a7a0c8d9683f976cb3348e667b801b918f9b5baa65108c96");
  assert.equal(verifySignature(secret, { ...input, timestamp: 1_700_000_000_000 }, timestamp, signature, Infinity), true, "固定时刻的签名应验过（放宽容差只看签名本身）");
  // 请求体变了：签名对不上
  assert.equal(verifySignature(secret, { ...input, body: "被改过", timestamp: 1_700_000_000_000 }, timestamp, signature), false);
  // 时间戳过期（容差 5 分钟）
  assert.equal(verifySignature(secret, input, timestamp, signature), false, "旧时间戳超出容差");
  // 头格式往返
  const header = signatureHeader(secret, input);
  assert.match(header, /^t=\d+,v1=[0-9a-f]+$/);
  assert.equal(verifySignatureHeader(secret, input, header), true);
  assert.equal(verifySignatureHeader(secret, { ...input, method: "POST" }, header), false, "方法变了签名对不上");
  assert.equal(verifySignatureHeader(secret, input, undefined), false);
  assert.equal(verifySignatureHeader(secret, input, "v1=abc"), false, "格式不对");
  assert.equal(SIGNATURE_HEADER, "x-dsp-signature");
});
