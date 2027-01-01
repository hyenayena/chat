import type {ChatProvider} from '../contract/provider.js';
import type {WorkPlace} from '../work.js';
import type {CloseListeners} from './close-listeners.js';
import type {Held} from './held.js';
import {folderOf, TASK_MAX, type Sub, type Subchats} from './subchats.js';

/** The chat that gives the work, its main chat, and the subchat it is, if it is one. */
type Giver = {from: Held; main: Held; self: Sub | undefined; assistant: boolean; subs: Subchats};

type PlaceHost = {
	/** The chat is still open here. */
	held(h: Held): boolean;
	providers(id: string): ChatProvider | undefined;
	show: WorkPlace['show'];
	closed: CloseListeners;
};

export function workPlaceOf({from, main, self, assistant, subs}: Giver, host: PlaceHost): WorkPlace {
	return {
		chat: main.id,
		self: self?.id,
		assistant,
		asked: !assistant || self !== undefined || from.followUps.userTurn,
		provider: from.provider.id,
		session: main.opened.session.sessionId,
		start: async ({provider: id, ...req}) => {
			if (!host.held(from)) throw new Error('The chat ended meanwhile');
			if (req.title.trim() === '' || req.task.trim() === '') throw new Error('The title and the task cannot be empty');
			if (req.task.length > TASK_MAX) throw new Error(`The task is longer than ${TASK_MAX} characters`);
			const provider = host.providers(id);
			if (!provider) throw new Error(`Unknown chat provider "${id.slice(0, 32)}"`);
			const sub = await subs.start(from, {...req, provider});
			return {
				id: sub.id,
				name: sub.name,
				get tokens() {
					return sub.tokens;
				},
				get took() {
					return subs.took(sub);
				},
				get folder() {
					return folderOf(sub).folder;
				},
				get followUps() {
					try {
						sub.chat?.opened.admitSend('report');
						return true;
					} catch {
						// quiet: this is the answer
						return false;
					}
				},
				send: (text, files) => subs.send(sub, text, files),
				grant: more => subs.open(from, sub, more),
				mark: mark => subs.mark(sub, mark),
				accept: () => subs.accept(sub),
				stop: async () => {
					await subs.stop(sub);
					// Who waited for its reports is gone: if the user writes to it later, the answer goes to their chat.
					delete sub.onReport;
				},
			};
		},
		places: () => subs.places(),
		write: self && [...self.write],
		show: host.show,
		report: item => {
			if (host.held(main)) main.followUps.add({kind: 'report', ...item});
		},
		onClosed: cb => {
			host.closed.add(main.id, cb);
			return () => host.closed.delete(main.id, cb);
		},
	};
}
