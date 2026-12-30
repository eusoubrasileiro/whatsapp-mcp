/** A real hub in front of one stub instance that answers the media list. */
import { afterEach, beforeEach } from "vitest";
import { type FakeInstance, startFakeInstance } from "./fake-instance.ts";
import { type HubHarness, type HubHarnessOptions, startHubHarness } from "./hub-harness.ts";
import { mediaAnswer } from "./media-answer.ts";

/**
 * Gives each test of the calling file a fresh stub, prepared by `prepare`, and closes it and the
 * hub afterwards.
 */
export function hubWithMedia(prepare: (fake: FakeInstance) => void) {
  let fake: FakeInstance;
  let hub: HubHarness | undefined;

  beforeEach(async () => {
    fake = await startFakeInstance({
      status: "connected",
      instance: { label: "personal", description: "Personal line" },
      phone_last4: "5678",
    });
    fake.setMediaAnswer(200, mediaAnswer());
    prepare(fake);
  });

  afterEach(async () => {
    await hub?.close();
    hub = undefined;
    await fake.close();
  });

  return {
    fake: () => fake,
    /** The hub, polled once, and the cookie of a session. */
    async start(options: Partial<HubHarnessOptions> = {}) {
      hub = await startHubHarness({
        instances: [{ label: "personal", baseUrl: fake.url }],
        media: true,
        ...options,
      });
      await hub.poller.pollOnce();
      return { h: hub, cookie: await hub.login() };
    },
  };
}
