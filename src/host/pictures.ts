import {readFile} from 'node:fs/promises';
import {type ChatImage, imageTypeOf} from '../contract/images.js';

export const readShown = async (file: string): Promise<ChatImage> => {
	const bytes = await readFile(file);
	const mediaType = imageTypeOf(bytes);
	if (!mediaType) throw new Error('It is no picture');
	return {mediaType, data: bytes.toString('base64')};
};
