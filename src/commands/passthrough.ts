import type {Subcommand} from '../../../../src/api.js';
import {makeScrub} from '../contract/scrub.js';
import {SLOT_WORD} from './spec.js';

export const passthroughUsage = (name: string, hint: string | undefined, label: string): Pick<Subcommand, 'usage' | 'args'> => {
	const words = (hint ?? '').trim().split(/\s+/u).filter(w => w !== '');
	const slots = words.map(w => {
		const m = SLOT_WORD.exec(w);
		return m?.[1] ?? m?.[2];
	});
	if (slots.every((s): s is string => s !== undefined)) {
		return {
			usage: ['chat', name, ...words].join(' '),
			args: [...new Set(slots)].map(s => ({name: s, description: `Argument of the ${label} command`})),
		};
	}
	return {
		usage: `chat ${name} [args…]`,
		args: [{name: 'args', description: `Arguments, as ${label} describes them: ${Array.from(words.join(' ')).slice(0, 80).join('')}`}],
	};
};

export const passthroughDescription = (text: string | undefined, label: string): string => {
	const clean = (text ?? '').replace(/\s+/gu, ' ').trim().replace(/\.+$/u, '');
	if (clean === '') return `${label} command (runs in the open chat)`;
	const chars = Array.from(`${label}: ${clean}`);
	return chars.length <= 90 ? chars.join('') : `${chars.slice(0, 89).join('')}…`;
};

export const plain = makeScrub(s => s);
