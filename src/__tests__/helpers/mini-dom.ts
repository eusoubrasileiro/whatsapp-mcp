/** As much of a DOM as the hub's media script touches, for running it under `node:vm`. */
export class Node {
  children: Node[] = [];
  attrs: Record<string, string> = {};
  listeners: Record<string, (event?: unknown) => void> = {};
  className = "";
  textContent = "";
  value = "";
  type = "";
  hidden = false;
  checked = false;
  disabled = false;
  open = false;
  readonly tag: string;
  private readonly doc: Doc;

  constructor(tag: string, doc: Doc) {
    this.tag = tag;
    this.doc = doc;
  }
  set id(value: string) {
    this.attrs.id = value;
  }
  get id() {
    return this.attrs.id;
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  getAttribute(name: string) {
    return this.attrs[name];
  }
  addEventListener(name: string, listener: (event?: unknown) => void) {
    this.listeners[name] = listener;
  }
  fire(name: string, event?: unknown) {
    this.listeners[name]?.(event);
  }
  get firstChild(): Node | null {
    return this.children[0] ?? null;
  }
  appendChild(child: Node) {
    this.children.push(child);
  }
  removeChild(child: Node) {
    this.children.splice(this.children.indexOf(child), 1);
    if (this.doc.activeElement && child.contains(this.doc.activeElement)) {
      this.doc.activeElement = null;
    }
  }
  contains(other: Node): boolean {
    return other === this || this.children.some((child) => child.contains(other));
  }
  focus() {
    this.doc.activeElement = this;
  }
  /** Every descendant, this node included. */
  all(): Node[] {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
}

export class Doc {
  activeElement: Node | null = null;
  createElement = (tag: string) => new Node(tag, this);
}
