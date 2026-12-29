import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { readJson } from "../internal-route.ts";

const posted = (body: string) => Readable.from([Buffer.from(body)]) as IncomingMessage;

describe("readJson", () => {
  it("reads an object", async () => {
    expect(await readJson(posted('{"id":"a"}'))).toEqual({ id: "a" });
  });

  it.each(["[]", "7", '"a"', "null", "not json"])("answers null for %s", async (body) => {
    expect(await readJson(posted(body))).toBeNull();
  });

  it("takes a body of 2048 bytes and refuses a longer one", async () => {
    const sized = (bytes: number) => posted(`{"p":"${"x".repeat(bytes - 8)}"}`);
    expect(await readJson(sized(2048))).not.toBeNull();
    expect(await readJson(sized(2049))).toBeNull();
  });
});
