/**
 * The part of the Media section's script that deletes one chat's saved files: the question in the
 * row, the requests (one after the other, until the number says nothing is left) and what the row
 * says. It runs inside `media-script.ts`'s section, whose variables it shares. Plain ES5.
 *
 * A row with an open question, a running deletion or its result is held: it stays in the list,
 * in its place, until the section is opened again or the search or the filter changes.
 */

/** How long the page waits for an answer before it takes it that none will come. */
const WAIT_MS = 30_000;

export const DELETION = `
  function within(promise, done) {
    var over = false;
    function end(answer) {
      if (over) return;
      over = true;
      clearTimeout(timer);
      done(answer);
    }
    var timer = setTimeout(function () { end({ status: 0 }); }, ${WAIT_MS});
    promise.then(end, function () { end({ status: 0 }); });
  }

  function held(chat) { return Boolean(chat.ask || chat.running || chat.note); }

  function release() {
    order = order.filter(function (chat) {
      if (chat.running) return true;
      chat.ask = null;
      chat.note = "";
      if (!chat.gone) return true;
      delete chats[chat.info.id];
      return false;
    });
  }

  /** A held row keeps its place, also when the list no longer has its chat. */
  function keepHeld(previous) {
    previous.forEach(function (chat, place) {
      if (!held(chat)) return;
      var at = order.indexOf(chat);
      if (at !== -1) {
        order.splice(at, 1);
      } else {
        chats[chat.info.id] = chat;
        if (!chat.running) {
          chat.gone = true;
          chat.ask = null;
          chat.note = M.deleteGone;
        }
      }
      order.splice(place, 0, chat);
    });
  }

  /** What a list just read changes of a row's deletion, before its numbers are taken. */
  function readDeletion(chat, info, asked) {
    // A list asked for before the last answer of a deletion knows less than that answer.
    if (asked < chat.answered) {
      info.files = chat.info.files;
      info.bytes = chat.info.bytes;
    }
    if (chat.gone) {
      chat.gone = false;
      chat.note = "";
    }
    if (chat.unsure && asked > chat.answered) {
      chat.unsure = false;
      if (chat.note) chat.note = M.deleteUnknownRead;
    }
  }

  function deletionParts(chat, id) {
    var p = chat.parts;
    function button(className, text, act) {
      var node = make("button", className, text);
      node.type = "button";
      node.addEventListener("click", function () { act(chat); });
      return node;
    }
    p.name.id = id + "-name";
    p.remove = button("chat-delete", M.deleteFiles, ask);
    p.remove.setAttribute("aria-describedby", p.name.id + " " + p.meta.id);
    p.question = make("div", "chat-question");
    p.question.setAttribute("role", "group");
    p.question.setAttribute("aria-labelledby", id + "-question");
    p.text = make("p", "chat-question-text");
    p.text.id = id + "-question";
    p.confirm = button("chat-confirm", M.deleteFiles, confirmed);
    p.cancel = button("chat-cancel", M.cancel, cancel);
    p.cancel.setAttribute("aria-describedby", p.text.id);
    p.question.addEventListener("keydown", function (event) {
      if (event.key === "Escape") cancel(chat);
    });
    p.question.appendChild(p.text);
    p.question.appendChild(p.confirm);
    p.question.appendChild(p.cancel);
    p.note = make("p", "chat-delete-note");
    p.note.setAttribute("tabindex", "-1");
    chat.row.appendChild(p.remove);
    chat.row.appendChild(p.question);
    chat.row.appendChild(p.note);
  }

  function question(chat) {
    var seen = chat.ask, one = seen.files === 1;
    var head = seen.bytes
      ? (one ? M.deleteAskOne : M.deleteAsk)
      : (one ? M.deleteAskNoSizeOne : M.deleteAskNoSize);
    var sentences = [
      seen.changed ? M.deleteChanged : "",
      fill(head, { n: number(seen.files, 0), size: size(seen.bytes), name: seen.name }),
      M.deleteStays,
      chat.want ? M.deleteStillSaving : "",
      seen.files > 100 ? M.deleteKeepOpen : ""
    ];
    return sentences.filter(Boolean).join(" ");
  }

  function paintDeletion(chat) {
    var p = chat.parts;
    p.remove.hidden = !chat.info.files || Boolean(chat.ask || chat.running);
    p.remove.disabled = Boolean(chat.gone || chat.unsure);
    p.question.hidden = !chat.ask;
    p.text.textContent = chat.ask ? question(chat) : "";
    p.note.textContent = chat.running
      ? counted(M.deletingOne, M.deleting, chat.running.left, {})
      : chat.note;
  }

  function tell(chat, text) {
    part("delete-announce").textContent = nameOf(chat.info) + ": " + text;
  }

  /** One question at a time. */
  function ask(chat, changed) {
    order.forEach(function (other) {
      if (other !== chat && other.ask) {
        other.ask = null;
        paint(other);
      }
    });
    var info = chat.info;
    chat.ask = { files: info.files, bytes: info.bytes, name: nameOf(info), changed: changed === true };
    chat.note = "";
    paint(chat);
    chat.parts.cancel.focus();
  }

  function cancel(chat) {
    chat.ask = null;
    paint(chat);
    chat.parts.remove.focus();
  }

  function confirmed(chat) {
    var seen = chat.ask;
    if (!seen) return;
    chat.ask = null;
    chat.running = { left: seen.files };
    paint(chat);
    chat.parts.note.focus();
    tell(chat, chat.parts.note.textContent);
    remove(chat, seen.files, seen.bytes);
  }

  function remove(chat, files, bytes) {
    var sent = fetch(url + "/delete", {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": token },
      body: JSON.stringify({ id: chat.info.id, files: files, bytes: bytes })
    }).then(function (r) {
      var status = r.status;
      return r.json().then(
        function (data) { return { status: status, data: data }; },
        function () { return { status: status }; }
      );
    });
    within(sent, function (answer) { answered(chat, answer); });
  }

  function numbersOf(answer) {
    var data = answer.data, status = answer.status;
    if (status !== 200 && status !== 409 && status !== 502) return null;
    var whole = data && [data.deleted, data.files, data.bytes].every(function (n) {
      return typeof n === "number" && n >= 0;
    });
    return whole ? data : null;
  }

  function answered(chat, answer) {
    var status = answer.status, data = numbersOf(answer);
    chat.answered = ++seq;
    if (data) {
      chat.info.files = data.files;
      chat.info.bytes = data.bytes;
      if (status === 200 && data.files && data.deleted) {
        chat.running.left = data.files;
        paint(chat);
        return remove(chat, data.files, data.bytes);
      }
    }
    var active = document.activeElement;
    var ours = !active || active === document.body || chat.row.contains(active);
    chat.running = null;
    if (data && status === 409 && data.files) {
      var other = document.activeElement;
      ask(chat, true);
      if (!ours) other.focus();
      return tell(chat, M.deleteChanged);
    }
    var again = false;
    if (data) {
      if (!data.files) chat.note = status === 409 ? M.deleteNothing : M.deleted;
      else chat.note = counted(M.deletePartialOne, M.deletePartial, data.files, {});
    } else if (status === 401) {
      chat.note = M.sessionEnded;
      sessionEnded();
    } else if (status === 400 || status === 403 || status === 404) {
      chat.note = M.deleteFailed;
      again = true;
    } else {
      chat.unsure = again = true;
      chat.note = M.deleteUnknown;
    }
    paint(chat);
    tell(chat, chat.note);
    if (ours) (chat.parts.box.disabled ? chat.parts.note : chat.parts.box).focus();
    if (again) load();
  }
`;
