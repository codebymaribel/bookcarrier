import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectFile, readAo3Chapters } from "./epub-info.js";

/** A minimal zip writer (stored or deflated entries): enough for the reader's tests. */
function zip(entries: { name: string; data: string; deflate?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const raw = Buffer.from(e.data);
    const body = e.deflate === true ? deflateRawSync(raw) : raw;
    const method = e.deflate === true ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

const OPF_AO3 =
  '<package><metadata><dc:identifier id="fanficfare-uid">fanficfare-uid:archiveofourown.org-65164981</dc:identifier>' +
  "<dc:source>https://archiveofourown.org/works/65164981</dc:source></metadata></package>";

const chapters = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ name: `OEBPS/file${String(i).padStart(4, "0")}.xhtml`, data: "<html/>" }));

const fic = (n: number, opf = OPF_AO3) =>
  zip([
    { name: "mimetype", data: "application/epub+zip" },
    { name: "OEBPS/content.opf", data: opf, deflate: true },
    { name: "OEBPS/title_page.xhtml", data: "<html/>" },
    ...chapters(n),
    { name: "OEBPS/log_page.xhtml", data: "<html/>" },
  ]);

describe("readAo3Chapters", () => {
  it("counts the chapter files of a FanFicFare EPUB from AO3 (stored and deflated entries)", () => {
    expect(readAo3Chapters(fic(14))).toBe(14);
    expect(readAo3Chapters(fic(1))).toBe(1);
  });

  it("is undefined for an EPUB from another site, or not made by FanFicFare", () => {
    const ffn = OPF_AO3.replaceAll("archiveofourown.org/works/65164981", "www.fanfiction.net/s/1/1").replace(
      "archiveofourown.org-65164981",
      "fanfiction.net-1",
    );
    expect(readAo3Chapters(fic(5, ffn))).toBeUndefined();
    expect(readAo3Chapters(fic(5, "<package><dc:source>https://archiveofourown.org/works/1</dc:source></package>"))).toBeUndefined();
  });

  it("is undefined for no chapters, a zip without an OPF, or bytes that are not a zip", () => {
    expect(readAo3Chapters(fic(0))).toBeUndefined();
    expect(readAo3Chapters(zip([{ name: "a.txt", data: "x" }]))).toBeUndefined();
    expect(readAo3Chapters(Buffer.from("%PDF-1.7 not a zip at all"))).toBeUndefined();
    expect(readAo3Chapters(Buffer.alloc(0))).toBeUndefined();
  });

  it("an OPF that inflates past 1 MB is not read (zip bomb guard, review R1-001)", () => {
    expect(readAo3Chapters(fic(14, OPF_AO3 + " ".repeat(2 * 1024 * 1024)))).toBeUndefined();
    expect(readAo3Chapters(fic(14, OPF_AO3 + " ".repeat(512 * 1024)))).toBe(14);
  });
});

describe("inspectFile", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bookcarrier-info-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reports size, modified time and the AO3 chapter count of an .epub", async () => {
    const path = join(dir, "Fic.epub");
    const bytes = fic(3);
    await writeFile(path, bytes);
    await utimes(path, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    expect(await inspectFile(path)).toEqual({ sizeBytes: bytes.length, modifiedAt: 1_700_000_000_000, ao3Chapters: 3 });
  });

  it("a PDF (or any non-epub) has size and time only, whatever its bytes", async () => {
    const path = join(dir, "Libro.pdf");
    await writeFile(path, fic(3));
    expect(await inspectFile(path)).not.toHaveProperty("ao3Chapters");
  });

  it("rejects when the file cannot be read", async () => {
    await expect(inspectFile(join(dir, "missing.epub"))).rejects.toThrow();
  });
});
