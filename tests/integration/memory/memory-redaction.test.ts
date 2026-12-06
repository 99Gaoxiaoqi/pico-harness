import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isCredentialShapedQuery,
  redactMemoryContent,
} from "@pico/pico-host/memory-redaction";

test("redactMemoryContent masks credential shapes without touching ordinary text", () => {
  const cases: readonly [string, string, RegExp][] = [
    [
      "labelled api key",
      "The deploy key is api_key=sk-live-4f9c2d7e1a8b3c6d5e0f and it rotates",
      /sk-live-4f9c2d7e1a8b3c6d5e0f/u,
    ],
    [
      "openai style token",
      "use sk-ant-api03-QF6x8ZK2mN4pR7tY1uW3vB5cD9eG0hJ2 for requests",
      /sk-ant-api03/u,
    ],
    [
      "bearer token",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlSGVyZQ",
      /eyJhbGciOiJIUzI1NiJ9/u,
    ],
    [
      "bare jwt",
      "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlSGVyZQ captured",
      /eyJhbGciOiJIUzI1NiJ9/u,
    ],
    [
      "private key block",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----",
      /MIIEowIBAAKCAQEA1234/u,
    ],
    [
      "connection string credentials",
      "postgres://app:hunter2SuperSecret@db.internal:5432/main",
      /hunter2SuperSecret/u,
    ],
    [
      "bare high entropy token",
      "cached Xq3_f9Lm2-Pz8Rt4Wv6Yb1Nc5Kd7 value",
      /Xq3_f9Lm2-Pz8Rt4Wv6Yb1Nc5Kd7/u,
    ],
  ];
  for (const [label, input, expected] of cases) {
    const output = redactMemoryContent(input);
    assert.ok(output.includes("[REDACTED]"), `${label}: output must carry a mask`);
    assert.doesNotMatch(output, expected, `${label}: original credential must be gone`);
  }
  const ordinary = "The deploy target is staging and it rotates every Friday.";
  assert.equal(redactMemoryContent(ordinary), ordinary);
});

test("isCredentialShapedQuery rejects credential-shaped queries before matching", () => {
  for (const query of [
    "sk-ant-api03-QF6x8ZK2mN4pR7tY1uW3vB5cD9eG0hJ2",
    "api_key=sk-live-4f9c2d7e1a8b3c6d5e0f",
    "token=abc123",
    "password",
    "-----BEGIN RSA PRIVATE KEY-----",
    "postgres://app:hunter2@db.internal/main",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlSGVyZQ",
    "Xq3_f9Lm2-Pz8Rt4Wv6Yb1Nc5Kd7",
  ])
    assert.equal(isCredentialShapedQuery(query), true, query);

  for (const query of [
    "how do I reset my router",
    "查询项目目录结构",
    "memory_search 的参数",
    "git commit message convention",
  ])
    assert.equal(isCredentialShapedQuery(query), false, query);
});

test("prefix-expansion oracle cannot reach the secret that redaction removes", () => {
  const secret = "sk-live-Zq7Yp3Rt9Wv2Kd8Nc4Mb6";
  const stored = `Production deploy credential: api_key=${secret}`;
  const redacted = redactMemoryContent(stored);
  assert.ok(!redacted.includes(secret));
  assert.ok(!redacted.includes("sk-live-"));
  // The same prefix the attacker would probe is itself credential-shaped and denied.
  assert.equal(isCredentialShapedQuery(secret.slice(0, 12)), true);
});
