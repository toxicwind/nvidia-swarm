#!/usr/bin/env bun
// classify.test.ts — unit tests for nvidia-nim classification layer
import { describe, it, expect } from "bun:test";
import { classifyNim, replyOfNim, hasContent } from "../bin/nvidia-nim.ts";

describe("classifyNim verdict matrix", () => {
  it("429 => limit", () => {
    expect(classifyNim("rate limited", "429")).toBe("limit");
  });

  it("LIMIT body => limit", () => {
    expect(classifyNim("governor triggered", "200")).toBe("limit");
    expect(classifyNim("too many requests", "200")).toBe("limit");
    expect(classifyNim("exceeded quota", "200")).toBe("limit");
    expect(classifyNim("busy", "200")).toBe("limit");
    expect(classifyNim("try again later", "200")).toBe("limit");
    expect(classifyNim("concurrency_limit reached", "200")).toBe("limit");
  });

  it("410 => gone", () => {
    expect(classifyNim("anything", "410")).toBe("gone");
  });

  it("403/401 with GONE body => gone", () => {
    expect(classifyNim("authorization failed", "403")).toBe("gone");
    expect(classifyNim("invalid jwt", "401")).toBe("gone");
    expect(classifyNim("entitlement missing", "403")).toBe("gone");
  });

  it("404 => gone", () => {
    expect(classifyNim("unknown model", "404")).toBe("gone");
    expect(classifyNim("not found", "404")).toBe("gone");
  });

  it("non-200 with error => bad", () => {
    expect(classifyNim("some error", "500")).toBe("bad");
    expect(classifyNim("failure", "400")).toBe("bad");
  });

  it("200 with choices => ok", () => {
    expect(classifyNim('{"choices":[{}]}', "200")).toBe("ok");
    expect(classifyNim('choices present here', "200")).toBe("ok");
  });

  it("200 without choices and no error => bad", () => {
    expect(classifyNim("hello world", "200")).toBe("bad");
  });
});

describe("replyOfNim extraction", () => {
  it("extracts content", () => {
    expect(
      replyOfNim('{"choices":[{"message":{"content":"hello"}}]}')
    ).toBe("hello");
  });

  it("extracts reasoning_content when content empty", () => {
    expect(
      replyOfNim('{"choices":[{"message":{"reasoning_content":"think"}}]}')
    ).toContain("[reasoning] think");
  });

  it("returns raw when no choices", () => {
    const out = replyOfNim('{"error":"boom"}');
    expect(out).toBe('{"error":"boom"}');
  });

  it("handles non-JSON gracefully", () => {
    expect(replyOfNim("not json")).toBe("not json");
  });
});

describe("hasContent", () => {
  it("true when content non-empty", () => {
    expect(hasContent('{"choices":[{"message":{"content":"hi"}}]}')).toBe(true);
  });

  it("false when content empty", () => {
    expect(
      hasContent('{"choices":[{"message":{"content":""}}]}')
    ).toBe(false);
  });

  it("false when no message", () => {
    expect(hasContent('{"choices":[{}]}')).toBe(false);
  });

  it("false on bad JSON", () => {
    expect(hasContent("not json")).toBe(false);
  });
});
