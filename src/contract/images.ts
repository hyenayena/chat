// Pictures a user puts into a message. The text keeps a mark (`[Image #1]`) where each one stands; the bytes go beside it.

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

/** One picture of a message; `data` is base64. */
export type ChatImage = {mediaType: ImageType; data: string};

/** A file the model made (a generated picture), kept by its provider; `ChatSession.file(id)` gives its bytes. */
export type ChatFile = {id: string; name: string; path: string; mediaType: ImageType; size: number};

export const IMAGE_LIMITS = {
	// Pictures in one message, and their base64 together: a chat host frame (4 MiB) holds them with the text.
	count: 8,
	dataChars: 3 * 1024 * 1024,
	// A generated file a window can fetch in one frame.
	fileBytes: 2.8 * 1024 * 1024,
} as const;

export const NO_IMAGES_MESSAGE = 'This chat does not take pictures';

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
export const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

/** The type the bytes themselves show, whatever the file is called. */
export function imageTypeOf(b: Uint8Array): ImageType | undefined {
	const at = (i: number, ...bytes: number[]): boolean => bytes.every((x, n) => b[i + n] === x);
	if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
	if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
	if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
	if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
	return undefined;
}

/** The longest side of a PNG or JPEG in pixels, when its header tells. */
export function longestSide(b: Uint8Array): number | undefined {
	const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const type = imageTypeOf(b);
	if (type === 'image/png') return b.length >= 24 ? Math.max(v.getUint32(16), v.getUint32(20)) : undefined;
	if (type !== 'image/jpeg') return undefined;
	for (let at = 2; at + 9 <= b.length && b[at] === 0xff; ) {
		const mark = b[at + 1]!;
		// A frame header (SOF); C4, C8 and CC are other segments.
		if (mark >= 0xc0 && mark <= 0xcf && mark !== 0xc4 && mark !== 0xc8 && mark !== 0xcc) return Math.max(v.getUint16(at + 5), v.getUint16(at + 7));
		at += 2 + v.getUint16(at + 2);
	}
	return undefined;
}

/** Checks the pictures of a message; throws with a text the user can read. */
export function checkImages(images: readonly ChatImage[]): void {
	if (images.length > IMAGE_LIMITS.count) throw new Error(`A message takes at most ${IMAGE_LIMITS.count} pictures`);
	let chars = 0;
	for (const i of images) {
		if (!IMAGE_TYPES.includes(i.mediaType) || typeof i.data !== 'string' || i.data.length % 4 !== 0 || !BASE64.test(i.data)) throw new Error('A picture is not valid');
		if (imageTypeOf(Buffer.from(i.data.slice(0, 24), 'base64')) !== i.mediaType) throw new Error('A picture is not valid');
		chars += i.data.length;
	}
	if (chars > IMAGE_LIMITS.dataChars) throw new Error('The pictures are too large together; send fewer in one message');
}

/** Pictures from another process, checked; undefined when there are none. */
export function readImages(v: unknown): ChatImage[] | undefined {
	if (v === undefined) return undefined;
	if (!Array.isArray(v) || v.length > IMAGE_LIMITS.count) throw new Error('images');
	const out = v.map((i: unknown): ChatImage => {
		const o = (typeof i === 'object' && i !== null ? i : {}) as Record<string, unknown>;
		return {mediaType: o['mediaType'] as ImageType, data: o['data'] as string};
	});
	checkImages(out);
	return out.length > 0 ? out : undefined;
}

export const imageMark = (n: number): string => `[Image #${n}]`;
const MARK = /\[Image #(\d{1,6})\]/g;

/** The numbers of the marks in a text, each once, in order. */
export function imageMarks(text: string): number[] {
	return [...new Set([...text.matchAll(MARK)].map(m => Number(m[1])))];
}
