/**
 * The page a one-time upload link opens in a browser: pick a file, it is uploaded to the same
 * link, and the agent that made the link can then send it. Every word on it is fixed text, so
 * nothing a visitor sends ever reaches the page.
 */

import { MAX_MEDIA_BYTES } from "./media-input.ts";

type LinkState = "open" | "uploaded" | "unknown";

interface Words {
  lang: string;
  title: string;
  intro: string;
  send: string;
  sending: string;
  done: string;
  tooBig: string;
  failed: string;
  used: string;
  expired: string;
}

const EN: Words = {
  lang: "en",
  title: "Upload a file",
  intro: "Pick the file to send on WhatsApp. This link takes one file, up to 16 MB.",
  send: "Upload",
  sending: "Uploading…",
  done: "File received. You can close this page.",
  tooBig: "That file is over 16 MB.",
  failed: "The upload didn't go through:",
  used: "A file was already uploaded to this link. You can close this page.",
  expired: "This link has expired. Ask for a new one.",
};

const PT: Words = {
  lang: "pt-BR",
  title: "Enviar um arquivo",
  intro: "Escolha o arquivo para mandar no WhatsApp. Este link aceita um arquivo, de até 16 MB.",
  send: "Enviar",
  sending: "Enviando…",
  done: "Arquivo recebido. Pode fechar esta página.",
  tooBig: "Esse arquivo passa de 16 MB.",
  failed: "O envio não deu certo:",
  used: "Já enviaram um arquivo por este link. Pode fechar esta página.",
  expired: "Este link expirou. Peça um novo.",
};

/** Portuguese for a browser that prefers it, English otherwise. */
export function wordsFor(acceptLanguage: string | string[] | undefined): Words {
  const header = Array.isArray(acceptLanguage) ? acceptLanguage[0] : acceptLanguage;
  return /^\s*pt\b/i.test(header ?? "") ? PT : EN;
}

const STYLE =
  "body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;" +
  "line-height:1.5;color:#1a1a1a;background:#fafafa}h1{font-size:1.4rem}" +
  "button{font-size:1rem;padding:.6rem 1.2rem;margin-top:1rem}" +
  "input{display:block;margin-top:1rem;font-size:1rem}#status{margin-top:1rem}";

function script(w: Words): string {
  const say = JSON.stringify({
    sending: w.sending,
    done: w.done,
    tooBig: w.tooBig,
    failed: w.failed,
  });
  return `(function(){var w=${say};var f=document.getElementById("file");var b=document.getElementById("send");var s=document.getElementById("status");b.addEventListener("click",function(){var file=f.files&&f.files[0];if(!file)return;if(file.size>${MAX_MEDIA_BYTES}){s.textContent=w.tooBig;return;}b.disabled=true;f.disabled=true;s.textContent=w.sending;fetch(location.href,{method:"POST",body:file}).then(function(r){return r.text().then(function(t){if(r.ok){s.textContent=w.done;b.remove();f.remove();}else{s.textContent=w.failed+" "+t;b.disabled=false;f.disabled=false;}});}).catch(function(e){s.textContent=w.failed+" "+e.message;b.disabled=false;f.disabled=false;});});})();`;
}

export function renderUploadLinkPage(
  state: LinkState,
  acceptLanguage: string | string[] | undefined,
): string {
  const w = wordsFor(acceptLanguage);
  let body: string;
  if (state === "open") {
    body =
      `<p>${w.intro}</p><input type="file" id="file"><button id="send" type="button">${w.send}</button>` +
      `<p id="status" role="status"></p><script>${script(w)}</script>`;
  } else {
    body = `<p>${state === "uploaded" ? w.used : w.expired}</p>`;
  }
  return (
    `<!doctype html><html lang="${w.lang}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${w.title}</title><style>${STYLE}</style></head>` +
    `<body><h1>${w.title}</h1>${body}</body></html>`
  );
}
