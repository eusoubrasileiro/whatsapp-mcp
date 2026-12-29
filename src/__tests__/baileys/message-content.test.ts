import type { WAMessage } from "@whiskeysockets/baileys";
import { describe, expect, it } from "vitest";
import { extractMessageContent } from "../../baileys/message-content.ts";

type MsgContent = NonNullable<WAMessage["message"]>;

describe("extractMessageContent", () => {
  it("returns null for null content", () => {
    expect(extractMessageContent(null)).toBeNull();
  });

  it("returns null for undefined content", () => {
    expect(extractMessageContent(undefined)).toBeNull();
  });

  it("returns null for empty object", () => {
    expect(extractMessageContent({} as MsgContent)).toBeNull();
  });

  it("extracts conversation text", () => {
    expect(extractMessageContent({ conversation: "Hello world" } as MsgContent)).toBe(
      "Hello world",
    );
  });

  it("extracts extendedTextMessage text", () => {
    expect(
      extractMessageContent({
        extendedTextMessage: { text: "Extended text" },
      } as MsgContent),
    ).toBe("Extended text");
  });

  it("extracts image with caption", () => {
    expect(
      extractMessageContent({
        imageMessage: { caption: "look", mimetype: "image/jpeg" },
      } as MsgContent),
    ).toBe("[Image] look");
  });

  it("falls back to [Image] when image has no caption", () => {
    expect(
      extractMessageContent({
        imageMessage: { mimetype: "image/jpeg" },
      } as MsgContent),
    ).toBe("[Image]");
  });

  it("extracts video with caption", () => {
    expect(
      extractMessageContent({
        videoMessage: { caption: "clip", mimetype: "video/mp4" },
      } as MsgContent),
    ).toBe("[Video] clip");
  });

  it("falls back to [Video] when video has no caption", () => {
    expect(
      extractMessageContent({
        videoMessage: { mimetype: "video/mp4" },
      } as MsgContent),
    ).toBe("[Video]");
  });

  it("extracts document with caption (caption preferred over fileName)", () => {
    expect(
      extractMessageContent({
        documentMessage: {
          caption: "important",
          fileName: "report.pdf",
          mimetype: "application/pdf",
        },
      } as MsgContent),
    ).toBe("[Document] important");
  });

  it("extracts document with only fileName", () => {
    expect(
      extractMessageContent({
        documentMessage: {
          fileName: "report.pdf",
          mimetype: "application/pdf",
        },
      } as MsgContent),
    ).toBe("[Document] report.pdf");
  });

  it("falls back to [Document] when document has no caption or fileName", () => {
    expect(
      extractMessageContent({
        documentMessage: { mimetype: "application/pdf" },
      } as MsgContent),
    ).toBe("[Document]");
  });

  it("extracts audio as [Audio]", () => {
    expect(
      extractMessageContent({
        audioMessage: { mimetype: "audio/ogg; codecs=opus" },
      } as MsgContent),
    ).toBe("[Audio]");
  });

  it("extracts ptt audio as [Audio] (same label)", () => {
    expect(
      extractMessageContent({
        audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true },
      } as MsgContent),
    ).toBe("[Audio]");
  });

  it("extracts sticker as [Sticker]", () => {
    expect(
      extractMessageContent({
        stickerMessage: { mimetype: "image/webp" },
      } as MsgContent),
    ).toBe("[Sticker]");
  });

  it("extracts location with address", () => {
    expect(
      extractMessageContent({
        locationMessage: { address: "Av. Paulista, 1000" },
      } as MsgContent),
    ).toBe("[Location] Av. Paulista, 1000");
  });

  it("returns null for location without address", () => {
    expect(
      extractMessageContent({
        locationMessage: { degreesLatitude: -23.5, degreesLongitude: -46.6 },
      } as MsgContent),
    ).toBeNull();
  });

  it("extracts contact with displayName", () => {
    expect(
      extractMessageContent({
        contactMessage: { displayName: "Alice" },
      } as MsgContent),
    ).toBe("[Contact] Alice");
  });

  describe("shared contact phone numbers", () => {
    const card = (lines: string[]) => ["BEGIN:VCARD", "VERSION:3.0", ...lines, "END:VCARD"];
    const contact = (displayName: string | undefined, lines: string[], eol = "\n") =>
      extractMessageContent({
        contactMessage: { displayName, vcard: card(lines).join(eol) },
      } as MsgContent);

    it("reads the number of an Android vCard", () => {
      expect(
        contact("Alice", [
          "N:;Alice;;;",
          "FN:Alice",
          "TEL;type=CELL;waid=5511999990001:+55 11 99999-0001",
        ]),
      ).toBe("[Contact] Alice (+55 11 99999-0001)");
    });

    it("reads the grouped field of an iPhone vCard", () => {
      expect(
        contact(
          "Bob",
          [
            "N:Silva;Bob;;;",
            "FN:Bob Silva",
            "item1.TEL;waid=5511999990002:+55 11 99999-0002",
            "item1.X-ABLabel:Celular",
          ],
          "\r\n",
        ),
      ).toBe("[Contact] Bob (+55 11 99999-0002)");
    });

    it("lists every number once, in card order", () => {
      expect(
        contact("Carol", [
          "TEL;type=CELL:+55 11 99999-0003",
          "TEL;type=WORK:+55 11 3333-0003",
          "item2.TEL:+5511999990003",
        ]),
      ).toBe("[Contact] Carol (+55 11 99999-0003, +55 11 3333-0003)");
    });

    it("stores the number alone when there is no name", () => {
      expect(contact(undefined, ["TEL:+55 11 99999-0004"])).toBe("[Contact] +55 11 99999-0004");
    });

    it("joins a folded line before reading it", () => {
      expect(
        contact("Dave", ["TEL;type=CELL;waid=5511999990005:+55 11 9", " 9999-0005"], "\r\n"),
      ).toBe("[Contact] Dave (+55 11 99999-0005)");
    });

    it("drops the tel: prefix of a vCard 4 number", () => {
      expect(contact("Erin", ["TEL;VALUE=uri:tel:+55-11-99999-0006"])).toBe(
        "[Contact] Erin (+55-11-99999-0006)",
      );
    });

    it("ignores an empty number and fields that only contain TEL", () => {
      expect(contact("Frank", ["TEL;type=CELL:", "X-TEL:123", "NOTE:TEL:456"])).toBe(
        "[Contact] Frank",
      );
    });
  });

  it("returns null for contact with neither a name nor a number", () => {
    expect(
      extractMessageContent({
        contactMessage: { vcard: "BEGIN:VCARD\nEND:VCARD" },
      } as MsgContent),
    ).toBeNull();
  });

  it("extracts poll with name", () => {
    expect(
      extractMessageContent({
        pollCreationMessage: { name: "Lunch?" },
      } as MsgContent),
    ).toBe("[Poll] Lunch?");
  });

  it("returns null for poll without name", () => {
    expect(
      extractMessageContent({
        pollCreationMessage: { options: [{ optionName: "yes" }] },
      } as MsgContent),
    ).toBeNull();
  });

  it("returns null for unknown message type", () => {
    expect(
      extractMessageContent({
        someUnknownMessage: { foo: "bar" },
      } as unknown as MsgContent),
    ).toBeNull();
  });

  it("prefers conversation over imageMessage when both present", () => {
    expect(
      extractMessageContent({
        conversation: "text wins",
        imageMessage: { caption: "ignored", mimetype: "image/jpeg" },
      } as MsgContent),
    ).toBe("text wins");
  });
});
