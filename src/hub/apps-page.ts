import type { AppKeyView } from "./apps.ts";
import { connectSnippets, copyScript, document, escapeHtml, snippet } from "./page.ts";
import { en, fill, type Strings } from "./strings.ts";

/** A page that only says one thing, with a way back. */
export function renderMessagePage(options: {
  nonce: string;
  title: string;
  sentence: string;
  back?: { href: string; text: string };
  status?: "error" | "plain";
  t?: Strings;
}): string {
  const t = options.t ?? en;
  const back = options.back
    ? `<a class="btn" href="${escapeHtml(options.back.href)}">${escapeHtml(options.back.text)}</a>`
    : "";
  const body = `<main class="gate">
<div class="gate-card">
<h1>${escapeHtml(options.title)}</h1>
<p${options.status === "error" ? ' class="error" role="alert"' : ""}>${escapeHtml(options.sentence)}</p>
${back}
</div>
</main>`;
  return document({ nonce: options.nonce, lang: t.htmlLang, title: options.title, body });
}

/** "14 Dec 2026", in the page's language, from an ISO time; the raw text when it is not one. */
function shortDate(iso: string, t: Strings): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(t.htmlLang, { day: "numeric", month: "short", year: "numeric" });
}

export interface AppsPageOptions {
  nonce: string;
  label: string;
  keys: AppKeyView[];
  /** The form's anti-forgery token for this session and number. */
  csrf: string;
  /** A refusal to show above the list. */
  error?: "expired" | "full" | "failed" | null;
  t?: Strings;
}

/** A number's connected apps: each with a revoke button, and the form that makes a new key. */
export function renderAppsPage(options: AppsPageOptions): string {
  const t = options.t ?? en;
  const { label } = options;
  const action = `/_hub/apps/${escapeHtml(label)}`;
  const csrf = `<input type="hidden" name="csrf" value="${escapeHtml(options.csrf)}">`;
  const rows = options.keys
    .map((key) => {
      const used = key.last_used_at
        ? fill(t.apps.lastUsed, { date: shortDate(key.last_used_at, t) })
        : t.apps.neverUsed;
      const when = `${fill(t.apps.created, { date: shortDate(key.created_at, t) })} · ${used}`;
      return `<li class="app-row">
<div><p class="app-name">${escapeHtml(key.name)}</p><p class="app-when">${escapeHtml(when)}</p></div>
<form method="post" action="${action}">${csrf}<input type="hidden" name="do" value="revoke"><input type="hidden" name="id" value="${escapeHtml(key.id)}"><button class="btn btn-danger" type="submit">${escapeHtml(t.apps.revoke)}</button></form>
</li>`;
    })
    .join("\n");
  const error = options.error
    ? `<p class="error" role="alert">${escapeHtml(fill(t.apps[options.error], { label }))}</p>`
    : "";
  const body = `<main class="gate">
<div class="gate-card apps">
<h1>${escapeHtml(fill(t.apps.title, { label }))}</h1>
${error}
<p>${escapeHtml(fill(t.apps.intro, { label }))}</p>
${rows ? `<ul class="app-list">${rows}</ul>` : `<p class="app-none">${escapeHtml(t.apps.none)}</p>`}
<form method="post" action="${action}">
<h2>${escapeHtml(t.apps.newTitle)}</h2>
${csrf}<input type="hidden" name="do" value="create">
<label for="name">${escapeHtml(t.apps.nameField)}</label>
<input id="name" class="pin" name="name" type="text" maxlength="60" autocomplete="off" required>
<button class="btn" type="submit">${escapeHtml(t.apps.create)}</button>
</form>
<a class="cancel" href="/">${escapeHtml(t.apps.home)}</a>
</div>
</main>`;
  return document({
    nonce: options.nonce,
    lang: t.htmlLang,
    title: fill(t.apps.title, { label }),
    body,
  });
}

/** The one time a new key is shown: the snippets with the key in place of the placeholder. */
export function renderNewKeyPage(options: {
  nonce: string;
  label: string;
  name: string;
  key: string;
  publicUrl: string;
  t?: Strings;
}): string {
  const t = options.t ?? en;
  const { label } = options;
  const title = fill(t.apps.keyTitle, { name: options.name });
  const body = `<main class="gate">
<div class="gate-card apps">
<h1>${escapeHtml(title)}</h1>
<p class="error" role="alert">${escapeHtml(t.apps.keyOnce)}</p>
${snippet(`key-${label}`, t.apps.keyTitleField, options.key, t)}
${connectSnippets(label, options.publicUrl, options.key, t)}
<a class="btn" href="/_hub/apps/${escapeHtml(label)}">${escapeHtml(t.apps.back)}</a>
</div>
</main>`;
  return document({
    nonce: options.nonce,
    lang: t.htmlLang,
    title,
    body,
    script: copyScript(t),
  });
}

export interface ConsentPageOptions {
  nonce: string;
  label: string;
  /** The app asking: the host of its callback, as the instance reported it. */
  app: string;
  request: string;
  /** The form's anti-forgery token for this request. */
  token: string;
  error?: "wrongPin" | "locked" | "full" | "failed" | null;
  t?: Strings;
}

/** "Connect an app to {label}?": who asks, the PIN, and allow or don't. */
export function renderConsentPage(options: ConsentPageOptions): string {
  const t = options.t ?? en;
  const { label } = options;
  const error = options.error
    ? `<p class="error" role="alert">${escapeHtml(fill(t.consent[options.error], { label }))}</p>`
    : "";
  const body = `<main class="gate">
<form class="gate-card consent" method="post" action="/_hub/connect/${escapeHtml(label)}">
<h1>${escapeHtml(fill(t.consent.title, { label }))}</h1>
${error}
<p class="who">${escapeHtml(fill(t.consent.asking, { app: options.app, label }))}</p>
<p>${escapeHtml(t.consent.check)}</p>
<label for="pin">${escapeHtml(t.consent.pinField)}</label>
<input id="pin" class="pin" name="pin" type="password" autocomplete="current-password" autofocus>
<input type="hidden" name="request" value="${escapeHtml(options.request)}">
<input type="hidden" name="token" value="${escapeHtml(options.token)}">
<button class="btn" type="submit" name="answer" value="allow">${escapeHtml(t.consent.allow)}</button>
<button class="btn btn-quiet" type="submit" name="answer" value="deny" formnovalidate>${escapeHtml(t.consent.deny)}</button>
</form>
</main>`;
  return document({
    nonce: options.nonce,
    lang: t.htmlLang,
    title: fill(t.consent.title, { label }),
    body,
  });
}

/**
 * After an answer on the consent page: back to the app's own callback. A page, not a redirect,
 * because the form's `form-action 'self'` would block a redirect to another site.
 */
export function renderReturnPage(options: {
  nonce: string;
  app: string;
  location: string;
  allowed: boolean;
  t?: Strings;
}): string {
  const t = options.t ?? en;
  const title = options.allowed ? t.consent.allowedTitle : t.consent.deniedTitle;
  const body = `<main class="gate">
<div class="gate-card">
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(fill(t.consent.returning, { app: options.app }))}</p>
<a class="btn" href="${escapeHtml(options.location)}">${escapeHtml(t.consent.continue)}</a>
</div>
</main>`;
  return document({
    nonce: options.nonce,
    lang: t.htmlLang,
    title,
    body,
    refreshTo: options.location,
  });
}
