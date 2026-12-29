import type {Logger} from '../../../../src/api.js';
import type {HostFeeds} from '../contract/provider.js';
import {errClass} from '../log.js';
import type {Held} from './held.js';
import {pinFrame} from './snapshot.js';
import {scrubDeep} from './wire.js';

const SHELL_SNAP_MS = 100;

/** The provider's live parts of this chat, read here and sent to its windows (a snapshot at most every 100 ms). */
export function feedWindows(held: Held, log: Logger): void {
	let feeds: HostFeeds | undefined;
	try {
		feeds = held.provider.hostFeeds?.(held.opened.session);
	} catch (err) {
		log.warn('chat host feeds failed', {err: err instanceof Error ? err.name : 'error'});
	}
	if (!feeds) return;
	held.feeds = feeds;
	const scrub = held.opened.scrub;
	const offs: (() => void)[] = [];
	let timer: NodeJS.Timeout | undefined;
	if (feeds.shell) {
		const feed = feeds.shell.feed;
		offs.push(
			feed.subscribe(() => {
				timer ??= setTimeout(() => {
					timer = undefined;
					const snap = scrubDeep(feed.get(), scrub);
					for (const c of held.clients) c.send({t: 'shell', snap});
				}, SHELL_SNAP_MS);
			}),
		);
	}
	if (feeds.pin) {
		const pin = feeds.pin;
		offs.push(pin.subscribe(() => {
			for (const c of held.clients) c.send(pinFrame(pin.current(), scrub));
		}));
	}
	held.unfeed = () => {
		if (timer) clearTimeout(timer);
		for (const off of offs) off();
		try {
			feeds.dispose();
		} catch (err) {
			log.warn('chat feeds not closed', {err: errClass(err)});
		}
	};
}
