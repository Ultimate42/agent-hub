// A very small stand-in for the browser's document, enough to build and read back what chat/markdown.js and chat/message-view.js draw.
// It does what the real DOM does that matters here: text given to textContent / createTextNode is TEXT (the serialisation escapes it),
// attributes are strings, and innerHTML is kept as it was given (only icons.js constants may be put there).
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

class Text {
  constructor(data) { this.nodeType = 3; this.data = String(data); }
  get textContent() { return this.data; }
  toHTML() { return esc(this.data); }
}

class El {
  constructor(tag) { this.nodeType = 1; this.tag = tag; this.attrs = {}; this.children = []; this.listeners = {}; this.raw = null; this.style = {}; }
  set className(v) { this.attrs.class = String(v); }
  get className() { return this.attrs.class || ''; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  append(...nodes) { for (const n of nodes) this.children.push(typeof n === 'string' ? new Text(n) : n); }
  appendChild(n) { this.append(n); return n; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  remove() {}
  set textContent(v) { this.children = [new Text(v)]; this.raw = null; }
  get textContent() { return this.raw !== null ? '' : this.children.map((c) => c.textContent).join(''); }
  set innerHTML(v) { this.raw = String(v); this.children = []; }
  get innerHTML() { return this.raw ?? this.children.map((c) => c.toHTML()).join(''); }
  toHTML() {
    const attrs = Object.entries(this.attrs).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
    return `<${this.tag}${attrs}>${this.innerHTML}</${this.tag}>`;
  }
  /** Every element below (and this one) for which pred is true. */
  find(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.children) if (c.nodeType === 1) c.find(pred, out); return out; }
  byTag(tag) { return this.find((n) => n.tag === tag); }
  byClass(cls) { return this.find((n) => n.className.split(/\s+/).includes(cls)); }
}

export function createDocument() {
  return { createElement: (tag) => new El(tag), createTextNode: (t) => new Text(t) };
}
