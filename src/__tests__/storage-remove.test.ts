/** `removeMedia`, and the turns it takes with `putMedia` on one key. */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { putMedia, removeMedia, resetStorageClient, setStorageClient } from "../storage.ts";
import { memoryStore, tempData } from "./helpers/media.ts";

let store: ReturnType<typeof memoryStore>;
let data: ReturnType<typeof tempData>;
let events: string[];
let file: string;

/** Waits until it is called. */
function latch() {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

const put = (messageId = "m1") =>
  putMedia({
    chatJid: "1@lid",
    messageId,
    ext: "ogg",
    mimetype: "audio/ogg",
    path: file,
    onStored: () => events.push(`row set ${messageId}`),
  });
const keyOf = (messageId: string) => `t/default/1@lid/${messageId}.ogg`;

beforeEach(async () => {
  data = tempData();
  store = memoryStore();
  events = [];
  file = path.join(data.dir, "a.ogg");
  await writeFile(file, "voice");
  setStorageClient(store.client);
});
afterEach(() => {
  resetStorageClient();
  data.remove();
});

/** A store whose removals wait for `gate`. */
function slowRemoval(gate: Promise<void>) {
  const client = store.client as unknown as {
    removeObject: (bucket: string, key: string) => Promise<void>;
  };
  const real = client.removeObject;
  client.removeObject = async (bucket, key) => {
    await gate;
    await real(bucket, key);
  };
}

describe("removeMedia", () => {
  it("removes the object and then clears the row", async () => {
    await put();
    await removeMedia(keyOf("m1"), () => events.push("row cleared"));
    expect(store.objects.size).toBe(0);
    expect(events).toEqual(["row set m1", "row cleared"]);
  });

  it.each(["NoSuchKey", "NotFound"])(
    "counts an object that is not there (%s) as removed",
    async (code) => {
      (store.client as { removeObject: unknown }).removeObject = async () => {
        throw Object.assign(new Error("missing"), { code });
      };
      await removeMedia("t/x", () => events.push("row cleared"));
      expect(events).toEqual(["row cleared"]);
    },
  );

  it("leaves the row when the store refuses, and the next one still has its turn", async () => {
    store.faults.down = true;
    await expect(removeMedia("t/x", () => events.push("row cleared"))).rejects.toThrow("down");
    expect(events).toEqual([]);
    store.faults.down = false;
    await removeMedia("t/x", () => events.push("row cleared"));
    expect(events).toEqual(["row cleared"]);
  });

  it("makes an upload of the same key wait until the row is cleared", async () => {
    const gate = latch();
    await put();
    events = [];
    slowRemoval(gate.wait);
    const removal = removeMedia(keyOf("m1"), () => events.push("row cleared"));
    const upload = put();
    await settle();
    expect(events).toEqual([]);
    gate.open();
    await Promise.all([removal, upload]);
    expect(events).toEqual(["row cleared", "row set m1"]);
    expect(store.objects.has(keyOf("m1"))).toBe(true);
  });

  it("removes a file whose upload came first, after its row was set", async () => {
    const upload = put();
    const removal = removeMedia(keyOf("m1"), () => events.push("row cleared"));
    await Promise.all([upload, removal]);
    expect(events).toEqual(["row set m1", "row cleared"]);
    expect(store.objects.size).toBe(0);
  });

  it("never makes another key wait", async () => {
    const gate = latch();
    slowRemoval(gate.wait);
    const removal = removeMedia(keyOf("m1"), () => {});
    await put("m2");
    expect(events).toEqual(["row set m2"]);
    gate.open();
    await removal;
  });
});
