const TEL_LINE = /^(?:[a-z0-9-]+\.)?tel(?:;[^:]*)?:(.*)$/i;

/**
 * The phone numbers of a vCard as they were typed, in card order, each once.
 *
 * Handles folded lines (a line that starts with a space or tab continues the
 * one before) and the grouped fields iPhones export (`item1.TEL`).
 */
export function extractVCardPhones(vcard: string | null | undefined): string[] {
  if (!vcard) return [];

  const phones = new Map<string, string>();
  for (const line of vcard.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    const phone = TEL_LINE.exec(line)?.[1].replace(/^tel:/i, "").trim();
    const digits = phone?.replace(/\D/g, "");
    if (phone && digits && !phones.has(digits)) phones.set(digits, phone);
  }
  return [...phones.values()];
}
