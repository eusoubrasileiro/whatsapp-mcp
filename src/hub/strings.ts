/**
 * Every word the hub shows a person, in one table per language. A second language is a second
 * table with exactly the same keys (the `Strings` type makes a missing or extra key a compile
 * error); the templates and the page script take the table as an argument.
 *
 * `{name}` marks a value filled in at render time.
 */
export const en = {
  htmlLang: "en",
  title: "WhatsApp numbers",
  liveNote: "This page updates by itself.",
  summary: {
    one: "1 number connected",
    many: "{n} numbers connected",
    waitingQr: '"{label}" is waiting for you to scan its QR code',
    notConnected: '"{label}" is not connected',
    unsaved: '"{label}" has files that could not be saved',
    noSpace: '"{label}" has files waiting for disk space',
    more: "{sentence} (and {n} more)",
  },
  facts: {
    saved: "Saved",
    notSaved: "Not saved (last 31 days)",
    transcribed: "Transcribed this month",
    file: "{n} file",
    files: "{n} files",
    tooBig: "{n} too large",
    gone: "{n} already removed by WhatsApp",
    failed: "{n} failed to save",
    noSpace: "{n} waiting for disk space",
    waiting: "{n} waiting to be saved",
    hours: "{h} h",
    ofLimit: "{used} of {limit}",
  },
  media: {
    summary: "Media",
    needsScript: "This section needs JavaScript.",
    note: "Turning a chat off stops new files, and with it their transcription; saved files stay.",
    search: "Search chats",
    filterName: "Show",
    all: "All",
    groups: "Groups",
    people: "People",
    off: "Off",
    group: "Group",
    person: "Person",
    saveSwitch: "Save media",
    numberEnding: "Number ending {last4}",
    noName: "No name",
    loading: "Reading the list…",
    empty: "No chat has media yet.",
    noMatch: "No chat matches.",
    more: "Show more",
    saving: "Saving…",
    switchFailed: "That did not work. Nothing changed.",
    timedOut: "The number did not answer in time. This is what it says now.",
    noAnswer: "The number did not answer.",
    retry: "Try again",
    unavailable: "Not available for this number.",
    autosaveOff:
      "Saving files as they arrive is off for this number, so the switches are disabled.",
    truncated: "Only the {n} largest chats are listed; the search does not reach the others.",
    sessionEnded: "Your session ended.",
    signIn: "Enter the PIN again",
  },
  offline: "Lost contact with the hub. Trying again…",
  states: {
    connected: "Connected",
    waiting_qr: "Waiting for you to scan the QR code",
    starting: "Connecting…",
    disconnected: "Disconnected",
    down: "Down for {duration}",
    mismatch: "Misconfigured: this address answers as another number",
  },
  durations: {
    lessThanMinute: "less than a minute",
    minutes: "{n} min",
    hoursMinutes: "{h} h {m} min",
  },
  numberEnding: "number ending {last4}",
  scan: {
    withDigits:
      'Pick up the phone for "{label}" (number ending {last4}) and scan this code: WhatsApp → Settings → Linked devices → Link a device.',
    withoutDigits:
      'Pick up the phone for "{label}" and scan this code: WhatsApp → Settings → Linked devices → Link a device.',
    imageAlt: 'QR code to link the WhatsApp number "{label}"',
  },
  unknownLabel: 'There is no number called "{label}". These are the numbers this hub shows.',
  pin: {
    title: "Enter the PIN",
    field: "PIN",
    submit: "Open",
    wrong: "That PIN did not work.",
    lockedTitle: "Too many wrong PINs",
    locked: "Try again later.",
  },
  connect: {
    summary: "Connect a client",
    addressTitle: "MCP address",
    jsonTitle: "Config entry (add it under mcpServers)",
    commandTitle: "Command for Claude Code",
    tokenNote:
      "Easiest: paste the MCP address into the app and sign in. The app opens a page here where you type the PIN and allow it. For an app with no sign-in, make it a key under Connected apps.",
    copy: "Copy",
    copied: "Copied",
    selected: "Selected. Press Ctrl+C to copy.",
  },
  unlink: {
    open: "Unlink this number",
    title: "Unlink {label}",
    warningTitle: "Wait if the phone shows a restriction countdown",
    warning:
      "Never unlink or re-link a number while WhatsApp shows a restriction countdown on that phone. Linking again under a restriction makes it worse: a temporary restriction can turn into a longer one. Wait until the countdown ends.",
    effect:
      "What happens: {label} disconnects from this server. Agents lose access to it until someone scans a new QR code with that phone.",
    pinField: "PIN",
    labelField: 'Type "{label}" to confirm',
    submit: "Unlink {label}",
    cancel: "Cancel",
    expired: "This page expired. Open it again and retry.",
    locked: "Too many wrong PINs. Try again later.",
    wrongPin: "That PIN did not work.",
    wrongLabel: "The name you typed does not match.",
    unlinkedTitle: "Number unlinked",
    unlinked: '"{label}" was disconnected. Its card will show a new QR code shortly.',
    notConnectedTitle: "Nothing to unlink",
    notConnected: '"{label}" was not connected, so nothing changed.',
    failedTitle: "Could not unlink",
    failed:
      'The server for "{label}" did not accept the request or did not answer, so we cannot say it was unlinked. Check its card and try again if it is still connected.',
    back: "Back to the numbers",
  },
  apps: {
    open: "Connected apps",
    title: "Apps connected to {label}",
    intro:
      "Each app has its own key. Revoke one and only that app loses access to {label}. Apps that signed in on their own are listed here too.",
    none: "No app is connected yet.",
    created: "added {date}",
    lastUsed: "last used {date}",
    neverUsed: "never used",
    revoke: "Revoke",
    newTitle: "Make a key for an app",
    nameField: "App name (for example: Codex on my laptop)",
    create: "Make key",
    keyTitle: "Key for {name}",
    keyOnce:
      "Copy it now: this page is the only time it is shown. Paste the address and the key into the app.",
    keyTitleField: "Key",
    back: "Back to connected apps",
    home: "Back to the numbers",
    expired: "This page expired. Open it again and retry.",
    full: "This number already has the most keys it can hold. Revoke one first.",
    failed: "The server for {label} did not answer. Try again in a moment.",
  },
  consent: {
    title: "Connect an app to {label}?",
    asking: "The app at {app} wants to read and send WhatsApp messages as {label}.",
    check: "Allow only if you just started this connection from that app.",
    pinField: "Hub PIN",
    allow: "Allow",
    deny: "Don't allow",
    unknownTitle: "This request is no longer valid",
    unknown: "It expired or was already answered. Start the connection again from the app.",
    wrongPin: "That PIN did not work.",
    locked: "Too many wrong PINs. Try again later.",
    full: "This number already has the most keys it can hold. Revoke one under Connected apps first.",
    failed: "The server for {label} did not answer. Try again in a moment.",
    allowedTitle: "Allowed",
    deniedTitle: "Not allowed",
    returning: "Going back to {app}.",
    continue: "Continue",
  },
};

type Widen<T> = { [K in keyof T]: T[K] extends string ? string : Widen<T[K]> };

export type Strings = Widen<typeof en>;

const ptBR: Strings = {
  htmlLang: "pt-BR",
  title: "Números de WhatsApp",
  liveNote: "Esta página se atualiza sozinha.",
  summary: {
    one: "1 número conectado",
    many: "{n} números conectados",
    waitingQr: '"{label}" está esperando você escanear o QR code',
    notConnected: '"{label}" não está conectado',
    unsaved: '"{label}" tem arquivos que não puderam ser salvos',
    noSpace: '"{label}" tem arquivos esperando espaço em disco',
    more: "{sentence} (e mais {n})",
  },
  facts: {
    saved: "Salvos",
    notSaved: "Não salvos (últimos 31 dias)",
    transcribed: "Transcrito neste mês",
    file: "{n} arquivo",
    files: "{n} arquivos",
    tooBig: "{n} grandes demais",
    gone: "{n} já removidos pelo WhatsApp",
    failed: "{n} com falha ao salvar",
    noSpace: "{n} esperando espaço em disco",
    waiting: "{n} esperando para salvar",
    hours: "{h} h",
    ofLimit: "{used} de {limit}",
  },
  media: {
    summary: "Mídia",
    needsScript: "Esta seção precisa de JavaScript.",
    note: "Desligar uma conversa para os arquivos novos, e com eles a transcrição; os arquivos já salvos ficam.",
    search: "Buscar conversas",
    filterName: "Mostrar",
    all: "Todas",
    groups: "Grupos",
    people: "Pessoas",
    off: "Desligadas",
    group: "Grupo",
    person: "Pessoa",
    saveSwitch: "Salvar mídia",
    numberEnding: "Número terminado em {last4}",
    noName: "Sem nome",
    loading: "Lendo a lista…",
    empty: "Nenhuma conversa tem mídia ainda.",
    noMatch: "Nenhuma conversa corresponde.",
    more: "Mostrar mais",
    saving: "Salvando…",
    switchFailed: "Não deu certo. Nada mudou.",
    timedOut: "O número não respondeu a tempo. Isto é o que ele diz agora.",
    noAnswer: "O número não respondeu.",
    retry: "Tentar de novo",
    unavailable: "Não disponível para este número.",
    autosaveOff:
      "Salvar os arquivos quando chegam está desligado neste número, então os botões ficam desativados.",
    truncated: "Só as {n} maiores conversas estão na lista; a busca não alcança as outras.",
    sessionEnded: "Sua sessão terminou.",
    signIn: "Digite o PIN de novo",
  },
  offline: "Sem contato com o hub. Tentando de novo…",
  states: {
    connected: "Conectado",
    waiting_qr: "Aguardando você escanear o QR code",
    starting: "Conectando…",
    disconnected: "Desconectado",
    down: "Fora do ar há {duration}",
    mismatch: "Configuração errada: este endereço responde como outro número",
  },
  durations: {
    lessThanMinute: "menos de um minuto",
    minutes: "{n} min",
    hoursMinutes: "{h} h {m} min",
  },
  numberEnding: "número terminado em {last4}",
  scan: {
    withDigits:
      'Pegue o celular do número "{label}" (terminado em {last4}) e escaneie este código: WhatsApp → Configurações → Dispositivos conectados → Conectar dispositivo.',
    withoutDigits:
      'Pegue o celular do número "{label}" e escaneie este código: WhatsApp → Configurações → Dispositivos conectados → Conectar dispositivo.',
    imageAlt: 'QR code para vincular o número de WhatsApp "{label}"',
  },
  unknownLabel:
    'Não existe nenhum número chamado "{label}". Estes são os números que este hub mostra.',
  pin: {
    title: "Digite o PIN",
    field: "PIN",
    submit: "Abrir",
    wrong: "Esse PIN não funcionou.",
    lockedTitle: "Muitos PINs errados",
    locked: "Tente de novo mais tarde.",
  },
  connect: {
    summary: "Conectar um cliente",
    addressTitle: "Endereço MCP",
    jsonTitle: "Entrada de configuração (coloque dentro de mcpServers)",
    commandTitle: "Comando para o Claude Code",
    tokenNote:
      "Mais fácil: cole o endereço MCP no app e entre. O app abre uma página aqui onde você digita o PIN e permite. Para um app sem login, crie uma chave em Apps conectados.",
    copy: "Copiar",
    copied: "Copiado",
    selected: "Selecionado. Aperte Ctrl+C para copiar.",
  },
  unlink: {
    open: "Desvincular este número",
    title: "Desvincular {label}",
    warningTitle: "Espere se o celular mostrar uma contagem de restrição",
    warning:
      "Nunca desvincule nem vincule de novo um número enquanto o WhatsApp mostrar uma contagem regressiva de restrição no celular desse número. Vincular de novo durante a restrição piora a situação: uma restrição temporária pode virar uma restrição mais longa. Espere a contagem terminar.",
    effect:
      "O que acontece: {label} é desconectado deste servidor. Os agentes perdem o acesso a ele até alguém escanear um novo QR code com esse celular.",
    pinField: "PIN",
    labelField: 'Digite "{label}" para confirmar',
    submit: "Desvincular {label}",
    cancel: "Cancelar",
    expired: "Esta página expirou. Abra de novo e tente outra vez.",
    locked: "Muitos PINs errados. Tente de novo mais tarde.",
    wrongPin: "Esse PIN não funcionou.",
    wrongLabel: "O nome digitado não confere.",
    unlinkedTitle: "Número desvinculado",
    unlinked: '"{label}" foi desconectado. O cartão dele vai mostrar um novo QR code em instantes.',
    notConnectedTitle: "Nada para desvincular",
    notConnected: '"{label}" não estava conectado, então nada mudou.',
    failedTitle: "Não foi possível desvincular",
    failed:
      'O servidor de "{label}" não aceitou o pedido ou não respondeu, então não dá para dizer que foi desvinculado. Veja o cartão dele e tente de novo se ainda estiver conectado.',
    back: "Voltar aos números",
  },
  apps: {
    open: "Apps conectados",
    title: "Apps conectados a {label}",
    intro:
      "Cada app tem a sua própria chave. Revogue uma e só aquele app perde o acesso a {label}. Os apps que entraram sozinhos também aparecem aqui.",
    none: "Nenhum app conectado ainda.",
    created: "adicionado em {date}",
    lastUsed: "último uso em {date}",
    neverUsed: "nunca usado",
    revoke: "Revogar",
    newTitle: "Criar uma chave para um app",
    nameField: "Nome do app (por exemplo: Codex no meu notebook)",
    create: "Criar chave",
    keyTitle: "Chave para {name}",
    keyOnce:
      "Copie agora: esta página é a única vez em que ela aparece. Cole o endereço e a chave no app.",
    keyTitleField: "Chave",
    back: "Voltar para os apps conectados",
    home: "Voltar para os números",
    expired: "Esta página expirou. Abra de novo e tente outra vez.",
    full: "Este número já tem o máximo de chaves. Revogue uma antes.",
    failed: "O servidor de {label} não respondeu. Tente de novo em instantes.",
  },
  consent: {
    title: "Conectar um app a {label}?",
    asking: "O app em {app} quer ler e enviar mensagens de WhatsApp como {label}.",
    check: "Permita só se você acabou de iniciar esta conexão nesse app.",
    pinField: "PIN do hub",
    allow: "Permitir",
    deny: "Não permitir",
    unknownTitle: "Este pedido não vale mais",
    unknown: "Ele expirou ou já foi respondido. Comece a conexão de novo pelo app.",
    wrongPin: "Esse PIN não funcionou.",
    locked: "Muitos PINs errados. Tente mais tarde.",
    full: "Este número já tem o máximo de chaves. Revogue uma em Apps conectados antes.",
    failed: "O servidor de {label} não respondeu. Tente de novo em instantes.",
    allowedTitle: "Permitido",
    deniedTitle: "Não permitido",
    returning: "Voltando para {app}.",
    continue: "Continuar",
  },
};

/** The languages `HUB_LANG` accepts. The first is the default. */
export const HUB_LANGS = ["en", "pt-BR"] as const;

export type HubLang = (typeof HUB_LANGS)[number];

export function stringsFor(lang: HubLang): Strings {
  return lang === "pt-BR" ? ptBR : en;
}

/** Fills the `{name}` markers of a template. Unknown markers are left as written. */
export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (marker, name: string) =>
    name in values ? String(values[name]) : marker,
  );
}
