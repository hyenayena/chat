import type {PermissionRequest} from './permission.js';

/** A subchat's question shown in its main chat: the id names the subchat's chat, so an answer finds its way back. */
const PREFIX = 'sub:';
const RELAYED = /^sub:([0-9a-f]{16}):(.+)$/s;

export const isRelayed = (id: string): boolean => id.startsWith(PREFIX);
export const relayId = (chat: string, id: string): string => `${PREFIX}${chat}:${id}`;

export function readRelayId(id: string): {chat: string; id: string} | undefined {
	const m = RELAYED.exec(id);
	return m ? {chat: m[1]!, id: m[2]!} : undefined;
}

/** The request as the main chat shows it: it says which subchat asks. */
export function relayRequest(chat: string, name: string, title: string, req: PermissionRequest): PermissionRequest {
	const id = relayId(chat, req.id);
	if (req.kind === 'question') return {...req, id, questions: req.questions.map(q => ({...q, header: `${name} · ${q.header}`}))};
	return {...req, id, highlights: [{level: 'info', text: `Subchat ${name}: ${title}`}, ...req.highlights]};
}
