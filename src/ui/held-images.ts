import {imageMark, imageMarks, type ChatImage} from '../contract/images.js';

// The pictures put into the input in this run of yena, by the number of their mark. They outlive the view (the starting
// view hands its text to the ready one, a sent message comes back with ↑), and the oldest go first.
const KEPT_CHARS = 24 * 1024 * 1024;
const held = new Map<number, ChatImage>();
let last = 0;
let chars = 0;

/** Keeps a picture and gives the mark that stands for it in the text. */
export function holdImage(image: ChatImage): string {
	held.set(++last, image);
	chars += image.data.length;
	for (const [n, old] of held) {
		if (chars <= KEPT_CHARS || n === last) break;
		held.delete(n);
		chars -= old.data.length;
	}
	return imageMark(last);
}

/** The pictures whose marks the text has; a mark nothing is held for is plain text. */
export const imagesIn = (text: string): ChatImage[] => imageMarks(text).flatMap(n => held.get(n) ?? []);

export function clearHeldImages(): void {
	held.clear();
	last = 0;
	chars = 0;
}
