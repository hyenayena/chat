import {useCallback} from 'react';
import {sanitizeMultilineInput} from '../../deps/core.js';
import {type EditorAction, type EditorState, MAX_INPUT} from '../editor.js';
import {droppedImagePath, type ImageSource} from '../../image-source.js';
import {type ChatController, type ChatImage, NO_IMAGES_MESSAGE} from '../../public.js';
import {holdImage} from '../held-images.js';
import {setNotice, type TranscriptState} from '../transcript.js';
import type {ChatViewProps} from '../ChatView.js';
import type {Scrub} from '../tool-args.js';

export type UsePastedScope = {
	props: ChatViewProps;
	controller: ChatController;
	scrub: Scrub;
	tRef: React.RefObject<TranscriptState>;
	edRef: React.RefObject<EditorState>;
	closedRef: React.RefObject<boolean>;
	setT: (next: TranscriptState) => void;
	edit: (...actions: EditorAction[]) => void;
};

/** Pasted text and pictures. */
export function usePasted({props, controller, scrub, tRef, edRef, closedRef, setT, edit}: UsePastedScope) {
	const insertPasted = useCallback(
		(raw: string) => {
			const before = edRef.current;
			edit({type: 'insert', text: sanitizeMultilineInput(raw)});
			const after = edRef.current;
			const requested = sanitizeMultilineInput(raw).length;
			if (after.truncated || after.text.length - before.text.length < requested) {
				setT(setNotice(tRef.current, `Input truncated to ${MAX_INPUT} characters`));
			}
		},
		[edit, setT],
	);

	const imageSource = props.images;
	const starting = props.start !== undefined;
	// Puts a picture into the draft as its mark; `none` runs when there is no picture to read.
	const attach = useCallback(
		(read: (source: ImageSource) => Promise<ChatImage | undefined>, none: () => void): void => {
			if (!imageSource) return none();
			read(imageSource).then(
				image => {
					if (closedRef.current) return;
					if (!image) return none();
					insertPasted(`${holdImage(image)} `);
				},
				(error: unknown) => {
					if (!closedRef.current) setT(setNotice(tRef.current, scrub(error instanceof Error ? error.message : String(error))));
				},
			);
		},
		[imageSource, insertPasted, scrub, setT],
	);
	const attachClipboard = useCallback(() => {
		// The starting view does not know yet; the send checks again.
		if (!starting && !controller.takesImages) return setT(setNotice(tRef.current, NO_IMAGES_MESSAGE));
		attach(s => s.clipboard(), () => setT(setNotice(tRef.current, 'No picture in the clipboard')));
	}, [attach, controller, setT, starting]);
	const paste = useCallback(
		(text: string) => {
			const takes = imageSource !== undefined && (starting || controller.takesImages === true);
			// A terminal pastes nothing when the clipboard holds only a picture, and the path when a file is dropped.
			if (takes && text === '') return attachClipboard();
			const file = takes ? droppedImagePath(text) : undefined;
			if (file === undefined) return insertPasted(text);
			attach(s => s.file(file), () => insertPasted(text));
		},
		[attach, attachClipboard, controller, imageSource, insertPasted, starting],
	);

	return {attachClipboard, insertPasted, paste};
}
