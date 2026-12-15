import { describe, expect, it } from "vitest";
import { renderUploadLinkPage, wordsFor } from "../upload-link-page.ts";

describe("upload link page", () => {
  it("speaks Portuguese to a browser that prefers it, English otherwise", () => {
    expect(wordsFor("pt-BR,pt;q=0.9,en;q=0.8").lang).toBe("pt-BR");
    expect(wordsFor(["pt"]).lang).toBe("pt-BR");
    expect(wordsFor("en-US,pt;q=0.5").lang).toBe("en");
    expect(wordsFor("ptx").lang).toBe("en");
    expect(wordsFor(undefined).lang).toBe("en");
  });

  it("offers a file picker that posts to the same link while it is open", () => {
    const html = renderUploadLinkPage("open", "en");
    expect(html).toMatch(/^<!doctype html><html lang="en">/);
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain("<h1>Upload a file</h1>");
    expect(html).toContain('<button id="send" type="button">Upload</button>');
    expect(html).toContain('fetch(location.href,{method:"POST",body:file})');
    expect(html).toContain(`file.size>${16 * 1024 * 1024}`);
    expect(html).toContain('"done":"File received. You can close this page."');
  });

  it("has no picker once the link is used or gone", () => {
    const used = renderUploadLinkPage("uploaded", "pt");
    expect(used).toContain("Já enviaram um arquivo por este link.");
    expect(used).not.toContain("<input");
    const gone = renderUploadLinkPage("unknown", undefined);
    expect(gone).toContain("This link has expired. Ask for a new one.");
    expect(gone).not.toContain("<script>");
  });
});
