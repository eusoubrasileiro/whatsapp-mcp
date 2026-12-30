/** A card's Media section: what the server draws of it. Its list is built by `media-script.ts`. */
import { escapeHtml } from "./page.ts";
import type { Strings } from "./strings.ts";

export function renderMedia(label: string, t: Strings): string {
  const m = (text: string) => escapeHtml(text);
  const filter = (key: "all" | "groups" | "people" | "off") =>
    `<button type="button" data-filter="${key}" aria-pressed="${key === "all"}">${m(t.media[key])}</button>`;
  return `<details class="connect media" data-role="media">
<summary>${m(t.media.summary)}</summary>
<div class="media-body">
<noscript><p>${m(t.media.needsScript)}</p></noscript>
<p class="media-note">${m(t.media.note)}</p>
<p class="media-status" data-role="media-status" role="status" hidden></p>
<a href="/" data-role="media-signin" hidden>${m(t.media.signIn)}</a>
<button class="media-button" type="button" data-role="media-retry" hidden>${m(t.media.retry)}</button>
<div class="media-body" data-role="media-controls" hidden>
<input class="media-search" type="search" data-role="media-search" aria-label="${m(t.media.search)}" placeholder="${m(t.media.search)}" autocomplete="off">
<div class="media-filters" role="group" aria-label="${m(t.media.filterName)}">
${filter("all")}${filter("groups")}${filter("people")}${filter("off")}
</div>
<p class="media-status" data-role="media-empty" hidden></p>
<ul class="chat-list" data-role="media-list" data-label="${m(label)}" tabindex="-1"></ul>
<button class="media-button" type="button" data-role="media-more" hidden></button>
<p class="media-status" data-role="media-unlisted" hidden></p>
</div>
<p class="visually-hidden" data-role="media-announce" role="status"></p>
<p class="visually-hidden" data-role="media-delete-announce" role="status"></p>
</div>
</details>`;
}
