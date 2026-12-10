import type { SanctionsEntry } from "@settle/ports";

/**
 * `unrecognisedIds`: ids whose type names a digital currency but does not start with the exact prefix. They are
 * still entries (when they have an address), with the symbol read loosely.
 */
export type ParsedList = { entries: SanctionsEntry[]; publishDate: string | null; complete: boolean; unrecognisedIds: number };

const PREFIX = "Digital Currency Address - ";
const ROOT = "sdnList";
/** The longest construct whose start must be seen whole before it can be told apart (`<![CDATA[`). */
const LONGEST_OPENER = "<![CDATA[".length;

/**
 * Streams the SDN XML export and keeps only its digital currency addresses: each `<id>` of an `<sdnEntry>` whose
 * `<idType>` names a digital currency and whose `<idNumber>` (trimmed) is not empty gives that as `address`, and the
 * entry's own `<uid>` as `sdnUid`. A sanctioned address is never dropped for how its type is spelt: the `symbol` is
 * the rest of an idType that starts "Digital Currency Address - " exactly; otherwise (counted in `unrecognisedIds`)
 * the text after its last "-", upper-cased, or "UNKNOWN". Elements are matched by local name,
 * whatever their namespace prefix. The answer is the same whatever the chunk boundaries, even inside a tag, an
 * attribute, an entity or a value. `complete` is false unless the closing root tag came. A malformed document (end
 * tags that do not match, an entry with addresses and no whole-number uid) throws. No XML dependency.
 */
export async function extractDigitalCurrencyAddresses(chunks: AsyncIterable<string>): Promise<ParsedList> {
  const p = new SdnParser();
  for await (const chunk of chunks) p.write(chunk);
  return p.end();
}

type Capture = { field: "uid" | "idType" | "idNumber" | "publishDate"; depth: number; out: string; raw: string };
type Id = { depth: number; type: string | null; number: string | null };
type Entry = { uid: string | null; ids: Id[] };

class SdnParser {
  private buf = "";
  private readonly stack: string[] = [];
  private capture: Capture | null = null;
  private entry: Entry | null = null;
  private id: Id | null = null;
  private readonly entries: SanctionsEntry[] = [];
  private publishDate: string | null = null;
  private complete = false;
  private unrecognisedIds = 0;

  write(chunk: string): void {
    this.buf += chunk;
    this.drain();
  }

  end(): ParsedList {
    this.drain();
    return { entries: this.entries, publishDate: this.publishDate, complete: this.complete, unrecognisedIds: this.unrecognisedIds };
  }

  /** Consumes every whole construct in the buffer; a construct cut off by the chunk's end waits for the next chunk. */
  private drain(): void {
    const buf = this.buf;
    let pos = 0;
    for (;;) {
      const lt = buf.indexOf("<", pos);
      if (lt === -1) {
        this.text(buf.slice(pos));
        pos = buf.length;
        break;
      }
      if (lt > pos) this.text(buf.slice(pos, lt));
      pos = lt;
      const rest = buf.length - pos;
      if (rest < LONGEST_OPENER && buf[pos + 1] === "!" && ("<!--".startsWith(buf.slice(pos)) || "<![CDATA[".startsWith(buf.slice(pos)))) break;
      if (buf.startsWith("<!--", pos)) {
        const end = buf.indexOf("-->", pos + 4);
        if (end === -1) break;
        pos = end + 3;
      } else if (buf.startsWith("<![CDATA[", pos)) {
        const end = buf.indexOf("]]>", pos + 9);
        if (end === -1) break;
        this.literal(buf.slice(pos + 9, end));
        pos = end + 3;
      } else if (buf.startsWith("<?", pos) || buf.startsWith("<!", pos)) {
        // A processing instruction or a declaration (DOCTYPE): nothing in them is ours.
        const close = buf[pos + 1] === "?" ? "?>" : ">";
        const end = buf.indexOf(close, pos + 2);
        if (end === -1) break;
        pos = end + close.length;
      } else {
        const end = tagEnd(buf, pos + 1);
        if (end === -1) break;
        this.tag(buf.slice(pos + 1, end));
        pos = end + 1;
      }
    }
    this.buf = buf.slice(pos);
  }

  private text(raw: string): void {
    if (this.capture && raw) this.capture.raw += raw;
  }

  private literal(s: string): void {
    if (!this.capture) return;
    this.capture.out += decodeEntities(this.capture.raw) + s;
    this.capture.raw = "";
  }

  private tag(content: string): void {
    if (content.startsWith("/")) {
      this.close(localName(content.slice(1)));
      return;
    }
    const selfClosing = content.endsWith("/");
    const local = localName(selfClosing ? content.slice(0, -1) : content);
    this.open(local);
    if (selfClosing) this.close(local);
  }

  private open(local: string): void {
    const parent = this.stack.at(-1);
    const grandparent = this.stack.at(-2);
    this.stack.push(local);
    const depth = this.stack.length;
    const capture = (field: Capture["field"]): void => {
      this.capture = { field, depth, out: "", raw: "" };
    };
    if (this.capture) return;
    if (local === "sdnEntry") {
      this.entry = { uid: null, ids: [] };
    } else if (this.entry && parent === "sdnEntry" && local === "uid") {
      capture("uid");
    } else if (this.entry && local === "id" && parent === "idList" && grandparent === "sdnEntry") {
      this.id = { depth, type: null, number: null };
    } else if (this.id && parent === "id" && (local === "idType" || local === "idNumber")) {
      capture(local);
    } else if (local === "Publish_Date" && parent === "publshInformation") {
      capture("publishDate");
    }
  }

  private close(local: string): void {
    const depth = this.stack.length;
    if (this.stack.at(-1) !== local) throw new Error(`malformed list: </${local}> closes <${this.stack.at(-1) ?? "nothing"}>`);
    const c = this.capture;
    if (c && c.depth === depth) {
      const value = c.out + decodeEntities(c.raw);
      this.capture = null;
      if (c.field === "uid" && this.entry) this.entry.uid = value;
      else if (c.field === "idType" && this.id) this.id.type = value;
      else if (c.field === "idNumber" && this.id) this.id.number = value;
      else if (c.field === "publishDate") this.publishDate = value.trim() || null;
    }
    if (local === "id" && this.id?.depth === depth) {
      this.entry?.ids.push(this.id);
      this.id = null;
    }
    if (local === "sdnEntry" && this.entry) {
      this.finishEntry(this.entry);
      this.entry = null;
    }
    this.stack.pop();
    if (this.stack.length === 0 && local === ROOT) this.complete = true;
  }

  private finishEntry(e: Entry): void {
    for (const id of e.ids) {
      const type = (id.type ?? "").trim();
      if (!DIGITAL_CURRENCY.test(type)) continue;
      const exact = type.startsWith(PREFIX) ? type.slice(PREFIX.length).trim() : "";
      if (!exact) this.unrecognisedIds += 1;
      const address = (id.number ?? "").trim();
      if (!address) continue;
      const symbol = exact || looseSymbol(type);
      const uid = (e.uid ?? "").trim();
      if (!/^\d{1,9}$/.test(uid)) throw new Error("malformed list: an entry with addresses has no whole-number uid");
      this.entries.push({ sdnUid: Number(uid), symbol, address });
    }
  }
}

const DIGITAL_CURRENCY = /digital currency/i;

/** The symbol of an idType not in the exact form: the text after its last "-", trimmed and upper-cased, or UNKNOWN. */
function looseSymbol(type: string): string {
  const dash = type.lastIndexOf("-");
  const rest = dash === -1 ? "" : type.slice(dash + 1).trim().toUpperCase();
  return rest || "UNKNOWN";
}

/** The index of the `>` that ends the tag starting at `from` (outside quoted attribute values), or -1. */
function tagEnd(buf: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < buf.length; i++) {
    const ch = buf[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/** `sdn:idType attr="x"` → `idType`. */
function localName(tag: string): string {
  const name = tag.trim().split(/[\s/]/, 1)[0] ?? "";
  const colon = name.indexOf(":");
  return colon === -1 ? name : name.slice(colon + 1);
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED[e] ?? m;
  });
}
