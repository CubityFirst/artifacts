import { crc32 } from "node:zlib";

/**
 * A streaming .zip writer. An artifact can hold 200 MB and a Worker has 128 MB of memory, so nothing here holds
 * more than one chunk of a file at a time: each file is read from its stream while the archive is being sent.
 *
 * Entries are stored, not compressed. Most large files in artifacts (images, video, audio, PDFs) are already
 * compressed, deflating them would only spend CPU time, and stored entries keep the archive's size known up front
 * (see zipLength), so the response can say how big the download is.
 *
 * Each entry sets general-purpose flag bit 3: its CRC-32 is only known once its bytes have streamed past, so the
 * local header leaves CRC and sizes at zero and a data descriptor after the bytes carries them. The central
 * directory at the end repeats everything, which is what unzip tools read. Bit 11 marks names as UTF-8.
 *
 * No ZIP64: plain zip fields hold offsets and sizes up to 4 GiB - 1 and 65,535 entries. An artifact version is
 * capped at 200 MB and 2,000 files (LIMITS in artifacts.ts), and even with the longest paths the headers add only
 * a few MB, so the limits are far off. zipLength refuses an archive that would pass them rather than write a
 * corrupt one, should those caps ever be raised.
 */

export interface ZipEntry {
	/** Path inside the archive, with forward slashes. */
	name: string;
	/** Exact byte length of the file; the stream must produce exactly this many bytes. */
	size: number;
	/** Modification time, ms since epoch. */
	modified: number;
	/** Opens the file's bytes. Called only when the archive reaches this entry; null if the bytes are missing. */
	open(): Promise<ReadableStream<Uint8Array> | null>;
}

const LOCAL_HEADER = 30;
const DATA_DESCRIPTOR = 16;
const CENTRAL_HEADER = 46;
const END_OF_CENTRAL_DIRECTORY = 22;
const MAX_U32 = 0xffff_ffff;
const MAX_U16 = 0xffff;

/** Bit 3: sizes and CRC follow the data in a descriptor. Bit 11: names are UTF-8. */
const FLAGS = (1 << 3) | (1 << 11);
/** 2.0: the first version with data descriptors. */
const VERSION_NEEDED = 20;
/** Made by Unix (3), spec 2.0, so the external attributes below are read as a Unix mode. */
const VERSION_MADE_BY = (3 << 8) | VERSION_NEEDED;
/** A regular file, rw-r--r--. Without it, some Unix unzip tools extract files with no permissions at all. */
const EXTERNAL_ATTRIBUTES = (0o100644 << 16) >>> 0;

const utf8 = new TextEncoder();

/**
 * The name as stored in the archive. APPNOTE 4.4.17.1: no drive letter and no leading slash. Artifact paths never
 * start with a slash, but "C:" is a valid first folder name in an artifact; its colon becomes "_" so no tool
 * mistakes it for a drive.
 */
function archiveName(name: string): Uint8Array {
	return utf8.encode(name.replace(/^\/+/, "").replace(/^([A-Za-z]):(?=\/|$)/, "$1_"));
}

/** The archive's exact size in bytes. Throws if it would need ZIP64. */
export function zipLength(entries: readonly ZipEntry[]): number {
	if (entries.length > MAX_U16) throw new Error("Too many files for a zip archive");
	let local = 0;
	let central = 0;
	for (const e of entries) {
		const name = archiveName(e.name).byteLength;
		if (name > MAX_U16) throw new Error(`File name too long for a zip archive: ${e.name.slice(0, 40)}…`);
		local += LOCAL_HEADER + name + e.size + DATA_DESCRIPTOR;
		central += CENTRAL_HEADER + name;
	}
	// Every offset and size field is at most this sum, so checking the total covers them all.
	const total = local + central + END_OF_CENTRAL_DIRECTORY;
	if (total > MAX_U32) throw new Error("Archive too large for a zip without ZIP64");
	return total;
}

/**
 * Streams the archive. Files are opened one at a time, in order, as the reader asks for more, so only one
 * file is ever open. A file that is missing, or whose length doesn't match `size`, errors the stream: the
 * download fails instead of delivering an archive with a silently broken file in it.
 */
export function zipStream(entries: readonly ZipEntry[]): ReadableStream<Uint8Array> {
	zipLength(entries);
	const names = entries.map((e) => archiveName(e.name));
	const central: Uint8Array[] = [];
	let index = 0;
	let offset = 0;
	let current: { reader: ReadableStreamDefaultReader<Uint8Array>; crc: number; read: number; start: number } | null = null;
	let cancelled = false;

	/** Releases the open file before failing: an errored stream doesn't call cancel() for us. */
	async function fail(message: string): Promise<never> {
		const reader = current?.reader;
		current = null;
		await reader?.cancel(message).catch(() => {});
		throw new Error(message);
	}

	return new ReadableStream<Uint8Array>(
		{
			// Each pull enqueues one piece: a header, one chunk of a file, a descriptor, or the closing directory.
			async pull(controller) {
				if (current) {
					const entry = entries[index]!;
					const { value, done } = await current.reader.read();
					if (!done) {
						current.read += value.byteLength;
						if (current.read > entry.size) return fail(`"${entry.name}" is longer than expected`);
						current.crc = crc32(value, current.crc);
						controller.enqueue(value);
						return;
					}
					if (current.read !== entry.size) return fail(`"${entry.name}" is shorter than expected`);
					controller.enqueue(dataDescriptor(current.crc, entry.size));
					central.push(centralHeader(entry, names[index]!, current.crc, current.start));
					offset += entry.size + DATA_DESCRIPTOR;
					current = null;
					index++;
					return;
				}
				if (index < entries.length) {
					const entry = entries[index]!;
					const body = await entry.open();
					if (!body) throw new Error(`The contents of "${entry.name}" are missing`);
					// cancel() runs as soon as the client goes away, even while this pull is still waiting for the
					// file; it found nothing open then, so close the file here instead.
					if (cancelled) return void (await body.cancel().catch(() => {}));
					current = { reader: body.getReader(), crc: 0, read: 0, start: offset };
					const header = localHeader(entry, names[index]!);
					offset += header.byteLength;
					controller.enqueue(header);
					return;
				}
				let size = 0;
				for (const c of central) size += c.byteLength;
				const tail = new Uint8Array(size + END_OF_CENTRAL_DIRECTORY);
				let at = 0;
				for (const c of central) {
					tail.set(c, at);
					at += c.byteLength;
				}
				tail.set(endOfCentralDirectory(entries.length, size, offset), at);
				controller.enqueue(tail);
				controller.close();
			},
			async cancel(reason) {
				cancelled = true;
				const reader = current?.reader;
				current = null;
				await reader?.cancel(reason);
			},
		},
		// Don't read ahead of the client: a slow download keeps only the chunk in flight in memory.
		{ highWaterMark: 0 },
	);
}

function localHeader(entry: ZipEntry, name: Uint8Array): Uint8Array {
	const out = new Uint8Array(LOCAL_HEADER + name.byteLength);
	const v = new DataView(out.buffer);
	const [time, date] = dosDateTime(entry.modified);
	v.setUint32(0, 0x04034b50, true);
	v.setUint16(4, VERSION_NEEDED, true);
	v.setUint16(6, FLAGS, true);
	v.setUint16(8, 0, true); // stored
	v.setUint16(10, time, true);
	v.setUint16(12, date, true);
	// 14..25: CRC-32 and both sizes stay zero; the data descriptor has them.
	v.setUint16(26, name.byteLength, true);
	v.setUint16(28, 0, true);
	out.set(name, LOCAL_HEADER);
	return out;
}

function dataDescriptor(crc: number, size: number): Uint8Array {
	const out = new Uint8Array(DATA_DESCRIPTOR);
	const v = new DataView(out.buffer);
	// The signature is optional in the spec, but some readers need it to find the descriptor.
	v.setUint32(0, 0x08074b50, true);
	v.setUint32(4, crc, true);
	v.setUint32(8, size, true); // compressed size: stored, so the same
	v.setUint32(12, size, true);
	return out;
}

function centralHeader(entry: ZipEntry, name: Uint8Array, crc: number, localOffset: number): Uint8Array {
	const out = new Uint8Array(CENTRAL_HEADER + name.byteLength);
	const v = new DataView(out.buffer);
	const [time, date] = dosDateTime(entry.modified);
	v.setUint32(0, 0x02014b50, true);
	v.setUint16(4, VERSION_MADE_BY, true);
	v.setUint16(6, VERSION_NEEDED, true);
	v.setUint16(8, FLAGS, true);
	v.setUint16(10, 0, true); // stored
	v.setUint16(12, time, true);
	v.setUint16(14, date, true);
	v.setUint32(16, crc, true);
	v.setUint32(20, entry.size, true);
	v.setUint32(24, entry.size, true);
	v.setUint16(28, name.byteLength, true);
	// 30..37: extra field length, comment length, disk number, internal attributes: all zero.
	v.setUint32(38, EXTERNAL_ATTRIBUTES, true);
	v.setUint32(42, localOffset, true);
	out.set(name, CENTRAL_HEADER);
	return out;
}

function endOfCentralDirectory(count: number, size: number, offset: number): Uint8Array {
	const out = new Uint8Array(END_OF_CENTRAL_DIRECTORY);
	const v = new DataView(out.buffer);
	v.setUint32(0, 0x06054b50, true);
	// 4..7: this disk and the directory's disk are both 0.
	v.setUint16(8, count, true);
	v.setUint16(10, count, true);
	v.setUint32(12, size, true);
	v.setUint32(16, offset, true);
	return out;
}

/** MS-DOS time and date, in UTC: zip has no time zone field, and UTC is at least the same for every download. */
function dosDateTime(ms: number): [time: number, date: number] {
	const d = new Date(ms);
	// DOS dates start in 1980 and end in 2107.
	const year = Math.min(Math.max(d.getUTCFullYear(), 1980), 2107);
	const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1);
	const date = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
	return [time, date];
}
