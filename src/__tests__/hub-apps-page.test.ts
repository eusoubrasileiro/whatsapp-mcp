import { describe, expect, it } from "vitest";
import { renderAppsPage, renderMessagePage } from "../hub/apps-page.ts";

const nonce = "bm9uY2Utbm9uY2Utbm9uY2U=";

describe("the apps pages", () => {
  it("says no app is connected when the list is empty, and lists none", () => {
    const page = renderAppsPage({ nonce, label: "pessoal", keys: [], csrf: "c" });
    expect(page).toContain("No app is connected yet.");
    expect(page).not.toContain('class="app-list"');
  });

  it("lists the apps, and then does not say none are connected", () => {
    const page = renderAppsPage({
      nonce,
      label: "pessoal",
      keys: [
        {
          id: "0123456789ab",
          name: "claude.ai",
          created_at: "2026-12-01T10:00:00Z",
          last_used_at: null,
        },
      ],
      csrf: "c",
    });
    expect(page).toContain('class="app-list"');
    expect(page).not.toContain("No app is connected yet.");
  });

  it("marks a message as an alert only when it is an error", () => {
    const plain = renderMessagePage({ nonce, title: "T", sentence: "All good." });
    const error = renderMessagePage({ nonce, title: "T", sentence: "Broke.", status: "error" });
    expect(plain).toContain("<p>All good.</p>");
    expect(plain).not.toContain('role="alert"');
    expect(error).toContain('<p class="error" role="alert">Broke.</p>');
  });
});
