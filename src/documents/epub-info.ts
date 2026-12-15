import { readFile, stat } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

/** What the Replace / Keep question needs to know about one copy of a document (S5). */
export type FileInfo = {
  sizeBytes: number;
  /** Epoch ms of the file's modification time. */
  modifiedAt: number;
  /** Chapters, only for a FanFicFare EPUB from AO3 (what the follow feature delivers). */
  ao3Chapters?: number;
};

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

type ZipEntry = { name: string; method: number; compressedSize: number; localOffset: number };

/** The entries of a zip, from its central directory; `undefined` when `buf` is not a readable zip. */
function listEntries(buf: Buffer): ZipEntry[] | undefined {
  // The end-of-central-directory record is within the last 22 + 65535 bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return undefined;
  const count = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== CENTRAL) return undefined;
    const nameLength = buf.readUInt16LE(pos + 28);
    const extraLength = buf.readUInt16LE(pos + 30);
    const commentLength = buf.readUInt16LE(pos + 32);
    entries.push({
      name: buf.toString("utf8", pos + 46, pos + 46 + nameLength),
      method: buf.readUInt16LE(pos + 10),
      compressedSize: buf.readUInt32LE(pos + 20),
      localOffset: buf.readUInt32LE(pos + 42),
    });
    pos += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Largest inflated entry read (the OPF of a real fic is a few KB). */
const MAX_ENTRY_BYTES = 1024 * 1024;

function readEntry(buf: Buffer, entry: ZipEntry): Buffer | undefined {
  const at = entry.localOffset;
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== LOCAL) return undefined;
  const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
  const body = buf.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return body;
  // Capped: a crafted entry must not inflate gigabytes on the event loop (review R1-001); throws past it.
  if (entry.method === 8) return inflateRawSync(body, { maxOutputLength: MAX_ENTRY_BYTES });
  return undefined;
}

/**
 * The chapter count of a FanFicFare EPUB from AO3, or `undefined` when `bytes` is anything else
 * (another site, another tool, not an EPUB, damaged). Read minimally from the zip: the OPF must name
 * FanFicFare and an `archiveofourown.org/works/` source, and the chapters are the `fileNNNN.xhtml`
 * files FanFicFare writes one per chapter (next to `title_page`, `log_page`).
 */
export function readAo3Chapters(bytes: Buffer): number | undefined {
  try {
    const entries = listEntries(bytes);
    const opfEntry = entries?.find((e) => e.name.toLowerCase().endsWith(".opf"));
    if (entries === undefined || opfEntry === undefined) return undefined;
    const opf = readEntry(bytes, opfEntry)?.toString("utf8");
    if (opf === undefined || !/fanficfare/i.test(opf) || !/archiveofourown\.org\/works\/\d+/i.test(opf)) return undefined;
    const chapters = entries.filter((e) => /(^|\/)file\d+\.x?html$/i.test(e.name)).length;
    return chapters > 0 ? chapters : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Size, modification time and (for an `.epub` only) the AO3 chapter count of a local file. Rejects when
 * the file cannot be read; a file that is not a FanFicFare AO3 EPUB just has no `ao3Chapters`.
 */
export async function inspectFile(path: string): Promise<FileInfo> {
  const info = await stat(path);
  const base = { sizeBytes: info.size, modifiedAt: info.mtimeMs };
  if (!path.toLowerCase().endsWith(".epub")) return base;
  const chapters = readAo3Chapters(await readFile(path));
  return chapters === undefined ? base : { ...base, ao3Chapters: chapters };
}
