import type {PermissionRequest} from '../../src/public.js';
import {makeSession, type FakeSession} from './fake-provider.js';

/** A session that behaves: a send starts a turn, questions wait, a turn ends. */
export type Live = FakeSession & {steered: string[]; interrupts: number; answers: string[]; ask(r: PermissionRequest): void; say(text: string): void; end(outcome?: 'ok' | 'error' | 'interrupted'): void};

export function liveSession(id: string, over: object = {}): Live {
	const s = makeSession({sessionId: undefined as unknown as string, ...over}) as Live & {sessionId: string | undefined; pendingPermissions: PermissionRequest[]};
	const send = s.send.bind(s);
	Object.assign(s, {steered: [], interrupts: 0, answers: []});
	s.send = (text, o) => {
		send(text, o);
		s.state = 'running';
		s.emit({type: 'state', state: 'running'});
		s.emit({type: 'sent', text});
		if (s.sessionId === undefined) {
			s.sessionId = id;
			s.emit({type: 'ui', event: {kind: 'session', sessionId: id}});
		}
	};
	s.steer = text => {
		s.steered.push(text);
		s.emit({type: 'sent', text});
	};
	s.say = text => s.emit({type: 'ui', event: {kind: 'text', messageId: 'm', text}});
	s.end = (outcome: 'ok' | 'error' | 'interrupted' = 'ok') => {
		s.state = 'idle';
		s.emit({type: 'turn-end', outcome});
		s.emit({type: 'state', state: 'idle'});
	};
	s.ask = r => {
		s.pendingPermissions = [...s.pendingPermissions, r];
		s.emit({type: 'permission-requested', request: r, pending: s.pendingPermissions.length});
	};
	s.answerPermission = (pid, d) => {
		if (!s.pendingPermissions.some(r => r.id === pid)) return false;
		s.answers.push(`${pid}:${d.kind}`);
		s.pendingPermissions = s.pendingPermissions.filter(r => r.id !== pid);
		s.emit({type: 'permission-resolved', id: pid, pending: s.pendingPermissions.length});
		return true;
	};
	s.interrupt = async () => {
		s.interrupts++;
		if (s.state === 'running') s.end('interrupted');
	};
	return s;
}
