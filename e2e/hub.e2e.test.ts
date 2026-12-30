import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type E2ePage, openPage } from "./support/browser.ts";
import { type E2eHub, runHubExpectingExit, startHub } from "./support/hub.ts";
import { type E2eServer, startServer } from "./support/server.ts";

/** A made-up number: of it, only the last four digits may ever reach the hub's pages. */
const FAKE_NUMBER = "5500000001234";
const LABELS = ["personal", "empresa"] as const;
const DESCRIPTIONS = { personal: "Personal line", empresa: "Company line" };
/** The secret the hub and both servers share, so the hub may ask them to unlink. */
const INSTANCE_SECRET = "e2e-instance-secret-0123456789abcdef0123";

let servers: Record<(typeof LABELS)[number], E2eServer>;
let hub: E2eHub;
let portugueseHub: E2eHub;
const dataDirs: string[] = [];

/** The pairing a number would have on disk. The servers never connect, so they write none. */
function fakePairing(): string {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "whatsapp-hub-e2e-data-"));
  dataDirs.push(dataDir);
  fs.mkdirSync(path.join(dataDir, "auth_info"));
  for (const name of ["creds.json", "app-state-sync-key-1.json", "pre-key-1.json"]) {
    fs.writeFileSync(path.join(dataDir, "auth_info", name), randomBytes(512));
  }
  return dataDir;
}

/** What the pairing files hold, by name: equal before and after means nothing was touched. */
function pairingOf(server: E2eServer): Record<string, string> {
  const dir = path.join(server.dataDir, "auth_info");
  return Object.fromEntries(
    fs
      .readdirSync(dir)
      .sort()
      .map((name) => [
        name,
        createHash("sha256")
          .update(fs.readFileSync(path.join(dir, name)))
          .digest("hex"),
      ]),
  );
}

beforeAll(async () => {
  const [personal, empresa] = await Promise.all(
    LABELS.map((label) =>
      startServer({
        dataDir: fakePairing(),
        env: {
          INSTANCE_LABEL: label,
          INSTANCE_DESCRIPTION: DESCRIPTIONS[label],
          EXPECTED_WA_NUMBER: FAKE_NUMBER,
          HUB_INSTANCE_SECRET: INSTANCE_SECRET,
        },
      }),
    ),
  );
  servers = { personal, empresa };
  const options = {
    instances: LABELS.map((label) => ({ label, url: servers[label].qrUrl })),
    pin: "e2e-pin-4821",
  };
  hub = await startHub({ ...options, env: { HUB_INSTANCE_SECRET: INSTANCE_SECRET } });
  portugueseHub = await startHub({
    ...options,
    env: { HUB_INSTANCE_SECRET: INSTANCE_SECRET, HUB_LANG: "pt-BR" },
  });
});

afterAll(async () => {
  await hub?.stop();
  await portugueseHub?.stop();
  await Promise.all(Object.values(servers ?? {}).map((server) => server.stop()));
  for (const dir of dataDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function login(target: E2eHub = hub): Promise<string> {
  const res = await fetch(`${target.url}/_hub/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ pin: target.pin }),
  });
  expect(res.status).toBe(303);
  return (res.headers.get("set-cookie") ?? "").split(";")[0];
}

/** What a browser does: open the confirmation page of `label`, then post its form back. */
async function unlink(
  target: E2eHub,
  cookie: string,
  label: string,
  typed: Record<string, string> = {},
): Promise<{ status: number; html: string }> {
  const page = await fetch(`${target.url}/_hub/unlink/${label}`, { headers: { cookie } });
  const csrf = /name="csrf" value="([0-9a-f]{64})"/.exec(await page.text())?.[1] ?? "";
  const res = await fetch(`${target.url}/_hub/unlink/${label}`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, pin: target.pin, label, ...typed }),
  });
  return { status: res.status, html: await res.text() };
}

/** Longest stretch of `FAKE_NUMBER` that appears in `text`, in digits. */
function longestRunOfTheNumber(text: string): number {
  let longest = 0;
  for (let start = 0; start < FAKE_NUMBER.length; start++) {
    let end = start;
    while (end < FAKE_NUMBER.length && text.includes(FAKE_NUMBER.slice(start, end + 1))) end++;
    longest = Math.max(longest, end - start);
  }
  return longest;
}

describe("without a session", () => {
  it.each(["/", "/personal", "/empresa", "/_hub/status.json", "/_hub/qr/empresa.png"])(
    "answers %s with the PIN form and nothing about the numbers",
    async (path) => {
      const res = await fetch(`${hub.url}${path}`, { redirect: "manual" });
      const body = await res.text();

      expect(res.status).toBe(401);
      expect(body).toContain('action="/_hub/login"');
      for (const word of ["personal", "empresa", "Personal line", "Company line", "1234"]) {
        if (path.includes(word)) continue; // the path itself comes back as the `next` value
        expect(body).not.toContain(word);
      }
    },
  );

  it("refuses a wrong PIN with the same form", async () => {
    const res = await fetch(`${hub.url}/_hub/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ pin: "not-the-pin" }),
    });

    expect(res.status).toBe(401);
    expect(await res.text()).toContain("That PIN did not work.");
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});

describe("with a session", () => {
  it("shows both numbers, each with its label, description, last four digits and state", async () => {
    const cookie = await login();

    const res = await fetch(`${hub.url}/`, { headers: { cookie } });
    const html = await res.text();

    expect(res.status).toBe(200);
    for (const label of LABELS) {
      expect(html).toMatch(new RegExp(`data-label="${label}" data-state="disconnected"`));
      expect(html).toContain(DESCRIPTIONS[label]);
    }
    expect(html.match(/data-role="digits">number ending 1234<\/p>/g)).toHaveLength(2);
    expect(html.match(/<article\b/g)).toHaveLength(2);
    expect(html).toContain("Disconnected");
  });

  it("serves the status JSON with exactly the documented keys", async () => {
    const cookie = await login();

    const res = await fetch(`${hub.url}/_hub/status.json`, { headers: { cookie } });
    const body = await res.json();

    expect(res.status).toBe(200);
    // The media facts are read on their own clock: they may or may not be there yet.
    for (const instance of body.instances) delete instance.facts;
    expect(body).toEqual({
      instances: LABELS.map((label) => ({
        label,
        description: DESCRIPTIONS[label],
        phone_last4: "1234",
        state: "disconnected",
        down_for_s: null,
        qr_rev: null,
        mcp_url: `${hub.url}/${label}/mcp`,
      })),
    });
  });

  it("has no QR to show where WhatsApp was never connected", async () => {
    const cookie = await login();

    for (const label of LABELS) {
      const res = await fetch(`${hub.url}/_hub/qr/${label}.png`, { headers: { cookie } });
      expect(res.status).toBe(404);
    }
  });

  it("marks the card of /<label>", async () => {
    const cookie = await login();

    const html = await (await fetch(`${hub.url}/empresa`, { headers: { cookie } })).text();

    expect(html).toMatch(/<article class="card is-target" id="card-empresa"/);
  });

  it("repeats nothing of the number but its last four digits, and no instance token", async () => {
    const cookie = await login();
    const responses = await Promise.all(
      ["/", "/personal", "/empresa", "/_hub/status.json", "/_hub/unlink/personal"].map((path) =>
        fetch(`${hub.url}${path}`, { headers: { cookie } }),
      ),
    );

    for (const res of responses) {
      const everything = `${await res.text()}\n${[...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}`;
      expect(longestRunOfTheNumber(everything)).toBeLessThanOrEqual(4);
      for (const server of Object.values(servers)) expect(everything).not.toContain(server.token);
      expect(everything).not.toContain(hub.pin);
      expect(everything).not.toContain(INSTANCE_SECRET);
    }
  });
});

describe("saving a chat's media, in a real browser at phone width", () => {
  const CHATS = [
    ["120363000000000001@g.us", "Project Falcon"],
    ["120363000000000002@g.us", "Team lunch"],
  ];
  let server: E2eServer;
  let mediaHub: E2eHub;
  let page: E2ePage;

  /** A group with messages but no file. */
  const QUIET = ["120363000000000003@g.us", "Quiet corner"];

  /** Two groups with one saved file each, and one with none, in the real server's database. */
  function seedGroups(dataDir: string): void {
    const db = new Database(path.join(dataDir, "data", "whatsapp.db"));
    try {
      const at = new Date().toISOString();
      for (const [index, [jid, name]] of CHATS.entries()) {
        db.prepare("INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)").run(
          jid,
          name,
          at,
        );
        db.prepare(
          "INSERT INTO messages (id, chat_jid, timestamp, media_type, file_length, media_object_key) VALUES (?, ?, ?, 'document', ?, 'k')",
        ).run(`m${index}`, jid, at, 2_000_000 - index);
      }
      db.prepare("INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)").run(
        ...QUIET,
        at,
      );
      db.prepare("INSERT INTO messages (id, chat_jid, timestamp) VALUES ('quiet', ?, ?)").run(
        QUIET[0],
        at,
      );
    } finally {
      db.close();
    }
  }

  beforeAll(async () => {
    // With the dev RustFS: without a store nothing is saved on arrival and the switches are off.
    server = await startServer({
      s3: true,
      env: { INSTANCE_LABEL: "personal", HUB_INSTANCE_SECRET: INSTANCE_SECRET },
    });
    seedGroups(server.dataDir);
    mediaHub = await startHub({
      instances: [{ label: "personal", url: server.qrUrl }],
      env: { HUB_INSTANCE_SECRET: INSTANCE_SECRET },
    });
    page = await openPage({ width: 360, height: 800 });
  });

  afterAll(async () => {
    await page?.close();
    await mediaHub?.stop();
    await server?.stop();
  });

  const SEARCH = `document.querySelector('[data-role="media-search"]')`;
  /** The names of the listed chats, in the order shown. */
  const NAMES = `[...document.querySelectorAll(".chat-name")].map((n) => n.textContent).join()`;
  /** The switch whose label is this chat's name. */
  const switchOf = (name: string) =>
    `[...document.querySelectorAll(".switch")].find((s) => s.labels[0].textContent === ${JSON.stringify(name)})`;
  const sideways = "document.documentElement.scrollWidth - window.innerWidth";
  const statusReads = `performance.getEntriesByType("resource").filter((e) => e.name.endsWith("/_hub/status.json")).length`;

  async function openSection(listed = 2): Promise<void> {
    await page.evaluate(`document.querySelector("details.media summary").click()`);
    await page.until(`document.querySelectorAll(".chat").length === ${listed}`);
  }

  it("opens, searches, switches a chat off by keyboard, and it is still off after a reload", async () => {
    await page.goto(mediaHub.url);
    await page.evaluate(`document.querySelector("#pin").focus()`);
    await page.type(mediaHub.pin);
    await page.press("Enter");
    await page.until(`!!document.querySelector("details.media")`);
    await openSection();
    expect(await page.evaluate(NAMES)).toBe("Project Falcon,Team lunch");
    expect(await page.evaluate(sideways)).toBeLessThanOrEqual(0);

    await page.evaluate(`${SEARCH}.focus()`);
    await page.type("falcon");
    expect(await page.evaluate(NAMES)).toBe("Project Falcon");
    const falcon = switchOf("Project Falcon");
    // Past the four filter buttons to the only switch left.
    for (let tab = 0; tab < 5; tab++) await page.press("Tab");
    expect(await page.evaluate(`document.activeElement === ${falcon}`)).toBe(true);
    await page.press("Space");
    await page.until(`document.querySelector(".chat-message").textContent === ""`);
    expect(await page.evaluate(`${falcon}.checked`)).toBe(false);

    // Two live refreshes: the section, the search and the focus stay as they were.
    const before = await page.evaluate<number>(statusReads);
    await page.until(`${statusReads} >= ${before + 2}`);
    expect(await page.evaluate(`document.querySelector("details.media").open`)).toBe(true);
    expect(await page.evaluate(`${SEARCH}.value`)).toBe("falcon");
    expect(await page.evaluate(`document.activeElement === ${falcon}`)).toBe(true);

    await page.reload();
    await openSection();
    expect(await page.evaluate(`${falcon}.checked`)).toBe(false);
    expect(await page.evaluate(`${switchOf("Team lunch")}.checked`)).toBe(true);
  });

  const UNLISTED = `document.querySelector('[data-role="media-unlisted"]')`;

  it("leaves out a chat without files until it is searched for and switched off", async () => {
    await page.reload();
    await openSection();
    expect(await page.evaluate(NAMES)).toBe("Project Falcon,Team lunch");
    expect(await page.evaluate(`${UNLISTED}.textContent`)).toBe(
      "1 chat without files is not listed. The search finds it.",
    );

    await page.evaluate(`${SEARCH}.focus()`);
    await page.type("quiet");
    expect(await page.evaluate(NAMES)).toBe("Quiet corner");
    await page.evaluate(`${switchOf("Quiet corner")}.click()`);
    await page.until(`document.querySelector(".chat-message").textContent === ""`);

    await page.reload();
    await openSection(3);
    expect(await page.evaluate(NAMES)).toBe("Project Falcon,Team lunch,Quiet corner");
    expect(await page.evaluate(`${switchOf("Quiet corner")}.checked`)).toBe(false);
    expect(await page.evaluate(`${UNLISTED}.hidden`)).toBe(true);
    expect(await page.evaluate(sideways)).toBeLessThanOrEqual(0);
  });
});

describe("unlinking a number", () => {
  it("is offered on every card, and its page asks for the PIN and the name, under the restriction rule", async () => {
    const cookie = await login();

    const cards = await (await fetch(`${hub.url}/`, { headers: { cookie } })).text();
    const res = await fetch(`${hub.url}/_hub/unlink/personal`, { headers: { cookie } });
    const html = await res.text();

    for (const label of LABELS) expect(cards).toContain(`href="/_hub/unlink/${label}"`);
    expect(res.status).toBe(200);
    expect(html).toContain("Never unlink or re-link a number while WhatsApp shows a restriction");
    expect(html).toContain("number ending 1234");
    for (const field of ["pin", "label", "csrf"]) expect(html).toContain(`name="${field}"`);
  });

  it("reaches the named server with the shared secret and, as nothing was connected, deletes nothing anywhere", async () => {
    const cookie = await login();
    const before = LABELS.map((label) => pairingOf(servers[label]));

    const done = await unlink(hub, cookie, "personal");

    expect(done.status).toBe(200); // a 502 would mean the server refused the secret or did not answer
    expect(done.html).toContain("was not connected, so nothing changed");
    expect(LABELS.map((label) => pairingOf(servers[label]))).toEqual(before);
    expect(Object.keys(before[0])).toHaveLength(3);
  });

  it.each([
    ["a wrong PIN", { pin: "not-the-pin" }, 401, "That PIN did not work."],
    [
      "a name that is not the number's",
      { label: "empres" },
      400,
      "The name you typed does not match.",
    ],
  ])("refuses %s on the same page and changes nothing", async (_what, typed, status, sentence) => {
    const cookie = await login();
    const before = pairingOf(servers.empresa);

    const done = await unlink(hub, cookie, "empresa", typed);

    expect(done.status).toBe(status);
    expect(done.html).toContain(sentence);
    expect(done.html).toContain('name="csrf"');
    expect(pairingOf(servers.empresa)).toEqual(before);
  });
});

describe("with HUB_LANG=pt-BR", () => {
  it("asks for the PIN in Portuguese", async () => {
    const res = await fetch(`${portugueseHub.url}/`);
    const html = await res.text();

    expect(res.status).toBe(401);
    expect(html).toContain('<html lang="pt-BR">');
    expect(html).toContain("Digite o PIN");
    expect(html).not.toContain("Enter the PIN");
  });

  it("shows the numbers, the restriction rule and the outcome in Portuguese", async () => {
    const cookie = await login(portugueseHub);

    const cards = await (await fetch(`${portugueseHub.url}/`, { headers: { cookie } })).text();
    const confirmation = await (
      await fetch(`${portugueseHub.url}/_hub/unlink/personal`, { headers: { cookie } })
    ).text();
    const done = await unlink(portugueseHub, cookie, "personal");

    expect(cards).toContain("Desconectado");
    expect(cards).toContain("número terminado em 1234");
    expect(cards).toContain("Desvincular este número");
    expect(confirmation).toContain(
      "Nunca desvincule nem vincule de novo um número enquanto o WhatsApp mostrar uma contagem regressiva de restrição no celular desse número.",
    );
    expect(done.status).toBe(200);
    expect(done.html).toContain("não estava conectado, então nada mudou");
    for (const page of [cards, confirmation, done.html]) expect(page).not.toContain("Never unlink");
  });
});

describe("when a number stops answering", () => {
  it("shows that card as down within 6 seconds while the page stays fast and the other card stays intact", async () => {
    const cookie = await login();
    await servers.empresa.stop();

    const started = performance.now();
    const deadline = started + 6000;
    let state = "";
    let slowest = 0;
    while (performance.now() < deadline && state !== "down") {
      const before = performance.now();
      const res = await fetch(`${hub.url}/_hub/status.json`, { headers: { cookie } });
      slowest = Math.max(slowest, performance.now() - before);
      const body = await res.json();
      state = body.instances.find((i: { label: string }) => i.label === "empresa").state;
      if (state !== "down") await new Promise((resolve) => setTimeout(resolve, 200));
    }

    expect(state).toBe("down");
    expect(performance.now() - started).toBeLessThan(6000);
    const page = performance.now();
    const html = await (await fetch(`${hub.url}/`, { headers: { cookie } })).text();
    expect(performance.now() - page).toBeLessThan(2000);
    expect(slowest).toBeLessThan(2000);
    expect(html).toMatch(/data-label="empresa" data-state="down"/);
    expect(html).toContain("Down for less than a minute");
    expect(html).toMatch(/data-label="personal" data-state="disconnected"/);
    expect(html).toContain("Company line"); // the last thing it knew about the number
  });
});

describe("started with settings it cannot use", () => {
  it("exits non-zero, says which setting is wrong, and never prints the PIN", async () => {
    const run = await runHubExpectingExit({
      instances: [{ label: "personal", url: "http://127.0.0.1:1" }],
      pin: "abc",
    });

    expect(run.code).not.toBe(0);
    expect(run.code).not.toBeNull();
    expect(run.stderr).toContain("HUB_PIN");
    expect(run.stderr).not.toContain("abc");
    expect(run.stdout).not.toContain("abc");
  });

  it("exits non-zero when the attempt counters on disk are damaged", async () => {
    const run = await runHubExpectingExit({
      instances: [{ label: "personal", url: "http://127.0.0.1:1" }],
      pin: "damaged-counters-pin",
      damagedCounters: true,
    });

    expect(run.code).toBe(1);
    expect(run.stderr).toContain("pin-attempts.json");
    expect(run.stderr).not.toContain("damaged-counters-pin");
  });
});
