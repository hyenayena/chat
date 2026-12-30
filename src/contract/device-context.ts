/** Where a message came from when it was not written in one of yena's windows; it goes unseen as the message's `context`. */
export type MessageSource = {
	/** The device as yena's modules know it: "pin". */
	device: string;
	/** Said aloud: speech recognition wrote it down, and the answer is read aloud. */
	spoken: boolean;
};

export const DEVICE_CONTEXT_PREFIX = 'Message source (from yena): ';

const SPOKEN =
	'said aloud, written down by speech recognition (words may be misheard), and your answer is read aloud. ' +
	'Answer this message briefly: one to three short spoken sentences, the result first, without tables, lists, code, links or paths. ' +
	'Do the work itself as fully as ever; offer details instead of listing them, and still say what failed or needs a decision.';

const TYPED = 'typed on its small screen, where your answer is shown. Answer this message briefly, in plain text without tables or long code.';

export const formatDeviceContext = ({device, spoken}: MessageSource): string =>
	`${DEVICE_CONTEXT_PREFIX}the user's ${device.replace(/[^\w -]/g, '').slice(0, 40)}, ${spoken ? SPOKEN : TYPED}`;
