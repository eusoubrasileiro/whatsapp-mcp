/** A made-up `GET /internal/media` answer, as an instance gives it. */
export const CHAT_ID = "aaaaaaaaaaaaaaaaaaaaaa";
const OTHER_ID = "bbbbbbbbbbbbbbbbbbbbbb";

export function mediaAnswer(over: Record<string, unknown> = {}) {
  return {
    autosave: true,
    saved: { files: 340, bytes: 1_500_000_000 },
    not_saved: { files: 3, gone: 1, failed: 0, too_big: 2, no_space: 0 },
    transcription: { enabled: true, seconds: 720, max_seconds: 144_000 },
    chats: [
      {
        id: CHAT_ID,
        name: "Project Falcon",
        kind: "group",
        files: 300,
        bytes: 1_200_000_000,
        last: "2026-12-28",
        save: true,
      },
      {
        id: OTHER_ID,
        name: null,
        last4: "4321",
        kind: "person",
        files: 40,
        bytes: 300_000_000,
        last: "2026-12-20",
        save: false,
      },
    ],
    ...over,
  };
}
