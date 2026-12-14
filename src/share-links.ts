/**
 * Share links that open a viewer page, turned into the address that serves the file itself.
 *
 * People hand an agent the link they copied from Google Drive or Dropbox. Fetched as is, that
 * link returns an HTML viewer, not the file, so `send_file` would fail on bytes it cannot send.
 * Only these exact shapes are rewritten; every other URL is fetched as given.
 */

const DRIVE_HOST = "drive.google.com";
const DRIVE_FILE = /^\/file\/d\/([A-Za-z0-9_-]{10,})(?:\/[a-z]*)?\/?$/;
const DRIVE_ID = /^[A-Za-z0-9_-]{10,}$/;
const DROPBOX_HOSTS = new Set(["www.dropbox.com", "dropbox.com"]);
const DROPBOX_FILE = /^\/(?:s|scl\/fi)\//;

export function directDownloadUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return input;
  }
  if (url.protocol !== "https:") return input;

  if (url.hostname === DRIVE_HOST) {
    const id = driveFileId(url);
    if (!id) return input;
    const direct = new URL(`https://${DRIVE_HOST}/uc`);
    direct.searchParams.set("export", "download");
    direct.searchParams.set("id", id);
    const resourceKey = url.searchParams.get("resourcekey");
    if (resourceKey) direct.searchParams.set("resourcekey", resourceKey);
    return direct.href;
  }

  if (DROPBOX_HOSTS.has(url.hostname) && DROPBOX_FILE.test(url.pathname)) {
    url.searchParams.delete("raw");
    url.searchParams.set("dl", "1");
    return url.href;
  }

  return input;
}

function driveFileId(url: URL): string | null {
  const match = DRIVE_FILE.exec(url.pathname);
  if (match) return match[1];
  if (url.pathname === "/open" || url.pathname === "/uc") {
    const id = url.searchParams.get("id");
    if (id && DRIVE_ID.test(id)) return id;
  }
  return null;
}
