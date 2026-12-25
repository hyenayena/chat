import type {UiElement} from '../../../../src/api.js';
import {assistantPrint, assistantRows, bannerAnimates, createBannerIntro, formatBanner, formatDirection, formatFileCard, formatNotice, formatProfileLine, formatUserLine, formatSentLine, listProjectFiles, restoreSentHistory} from '../../src/public-ui.js';
import type {ChatStartProps, ChatViewProps, ListPickerProps, WaitingViewProps} from '../../src/public-ui.js';
import type {ChatUi} from '../../src/open-flow.js';

export type FakeUi = {
	ui: ChatUi;
	chats: ChatViewProps[];
	starts: ChatStartProps[];
	pickers: ListPickerProps[];
	waits: WaitingViewProps[];
	delivered: string[];
	pick?: (props: ListPickerProps) => void;
};

export function makeUi(): FakeUi {
	const f: FakeUi = {
		chats: [],
		starts: [],
		pickers: [],
		waits: [],
		delivered: [],
		ui: {
			assistantPrint,
			assistantRows,
			formatBanner,
			bannerAnimates,
			createBannerIntro,
			formatFileCard,
			formatNotice,
			formatDirection,
			formatProfileLine,
			formatUserLine,
			formatSentLine,
			listProjectFiles,
			restoreSentHistory,
			createChatElement: (props): UiElement => {
				f.chats.push(props);
				props.onInbox?.(text => void f.delivered.push(text));
				return {} as UiElement;
			},
			createPickerElement: (props): UiElement => {
				f.pickers.push(props);
				f.pick?.(props);
				return {} as UiElement;
			},
			createShellElement: () => ({}) as UiElement,
			createStartElement: (props): UiElement => {
				f.starts.push(props);
				let phase = props.store.get();
				const apply = (): void => {
					const next = props.store.get();
					if (next === phase) return;
					phase = next;
					if (next.kind === 'waiting') f.waits.push({...next.wait} as WaitingViewProps);
					if (next.kind === 'ready') {
						f.chats.push(next.props);
						next.props.onInbox?.(text => void f.delivered.push(text));
					}
				};
				props.store.subscribe(apply);
				return {} as UiElement;
			},
		},
	};
	return f;
}
