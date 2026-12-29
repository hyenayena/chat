import type {Dialog} from '../../../../src/api.js';
import type {ChatProvider} from '../contract/provider.js';
import type {PickerItem} from '../ui/picker-model.js';
import {plain} from './passthrough.js';

export const CHOICE_CHARS = 200;

export const CHOICES = 50;

/** A picker as the yena app's choice prompt: each item a line of its own (its label, then what the picker shows beside it). */
export async function pickInApp(dialog: Dialog, what: {title: string; empty: string; items: readonly PickerItem[]}, print: (text: string) => void): Promise<string | undefined> {
	if (what.items.length === 0) {
		print(what.empty);
		return undefined;
	}
	const byChoice = new Map<string, string>();
	for (const item of what.items.slice(0, CHOICES)) {
		const text = plain(`${item.label.replace(/\s+/g, ' ').trim()}${item.meta ? ` · ${item.meta}` : ''}`);
		let choice = Array.from(text).slice(0, CHOICE_CHARS - 6).join('');
		for (let n = 2; byChoice.has(choice); n++) choice = `${Array.from(text).slice(0, CHOICE_CHARS - 6).join('')} (${n})`;
		byChoice.set(choice, item.id);
	}
	const picked = await dialog.prompt({kind: 'choice', label: what.title, choices: [...byChoice.keys()]});
	return picked === undefined ? undefined : byChoice.get(picked);
}

export type MenuSession = Awaited<ReturnType<ChatProvider['sessions']>>[number] & {providerId: string};
