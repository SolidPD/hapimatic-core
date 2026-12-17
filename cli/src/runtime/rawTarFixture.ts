// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Test-only: builds a gzip tar archive byte by byte, without the `tar` package
 * (#7324). The containment tests in `toolExtraction.security.test.ts` need
 * archives that a well-behaved writer would never produce (a link entry named
 * `x/.`, a directory named `A\B`, a member that climbs out with `..`), and they
 * must build the same bytes under every major version of `tar`, so the archive
 * that proves a version lets an entry through is the same archive that proves
 * the next version refuses it.
 *
 * Each entry is one 512-byte ustar header (name and link name up to 100 bytes,
 * owner 0, mtime 0) followed by its body padded to a whole block; two zero
 * blocks end the archive. Nothing here is used outside tests.
 */
import { gzipSync } from "node:zlib";

export type RawTarEntryType = "File" | "Directory" | "SymbolicLink" | "Link";

export interface RawTarEntry {
  path: string;
  type: RawTarEntryType;
  /** The link target, for a SymbolicLink or a (hard) Link. */
  linkpath?: string;
  /** The file's content, for a File. */
  body?: string;
  mode?: number;
}

const BLOCK = 512;

const TYPE_FLAG: Record<RawTarEntryType, string> = {
  File: "0",
  Link: "1",
  SymbolicLink: "2",
  Directory: "5",
};

const DEFAULT_MODE: Record<RawTarEntryType, number> = {
  File: 0o644,
  Link: 0o644,
  SymbolicLink: 0o777,
  Directory: 0o755,
};

/** Writes `text` at `offset`, refusing text longer than the field. */
function writeText(
  header: Uint8Array,
  offset: number,
  length: number,
  text: string,
  field: string
): void {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > length) {
    throw new Error(
      `rawTarGz: ${field} "${text}" is ${bytes.length} bytes, the field holds ${length}`
    );
  }
  header.set(bytes, offset);
}

/** A numeric field: zero-padded octal digits filling all but the last byte, then NUL. */
function writeOctal(
  header: Uint8Array,
  offset: number,
  length: number,
  value: number,
  field: string
): void {
  const digits = value.toString(8).padStart(length - 1, "0");
  writeText(header, offset, length - 1, digits, field);
}

function headerFor(entry: RawTarEntry, size: number): Uint8Array {
  const header = new Uint8Array(BLOCK);
  writeText(header, 0, 100, entry.path, "path");
  writeOctal(header, 100, 8, entry.mode ?? DEFAULT_MODE[entry.type], "mode");
  writeOctal(header, 108, 8, 0, "uid");
  writeOctal(header, 116, 8, 0, "gid");
  writeOctal(header, 124, 12, size, "size");
  writeOctal(header, 136, 12, 0, "mtime");
  writeText(header, 156, 1, TYPE_FLAG[entry.type], "typeflag");
  writeText(header, 157, 100, entry.linkpath ?? "", "linkpath");
  writeText(header, 257, 6, "ustar\0", "magic");
  writeText(header, 263, 2, "00", "version");
  // The checksum is the sum of every header byte with the checksum field itself
  // read as eight spaces, written as six octal digits, a NUL and a space.
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) {
    sum += byte;
  }
  writeText(
    header,
    148,
    8,
    `${sum.toString(8).padStart(6, "0")}\0 `,
    "checksum"
  );
  return header;
}

/** A gzip tar archive holding `entries` in order. */
export function rawTarGz(entries: RawTarEntry[]): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    if (
      (entry.type === "SymbolicLink" || entry.type === "Link") &&
      entry.linkpath === undefined
    ) {
      throw new Error(
        `rawTarGz: ${entry.type} "${entry.path}" has no linkpath`
      );
    }
    const body =
      entry.type === "File"
        ? new TextEncoder().encode(entry.body ?? "")
        : new Uint8Array(0);
    blocks.push(headerFor(entry, body.length));
    if (body.length > 0) {
      const padded = new Uint8Array(Math.ceil(body.length / BLOCK) * BLOCK);
      padded.set(body);
      blocks.push(padded);
    }
  }
  blocks.push(new Uint8Array(BLOCK * 2));
  const total = blocks.reduce((length, block) => length + block.length, 0);
  const archive = new Uint8Array(total);
  let offset = 0;
  for (const block of blocks) {
    archive.set(block, offset);
    offset += block.length;
  }
  return new Uint8Array(gzipSync(archive));
}
