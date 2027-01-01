import {useEffect} from 'react';
import {addPanelTab, panelTabsShown, subscribePanelTabs, type PanelTabHandle} from '../deps/core.js';
import {planListRows, planTitle, planVisible, type PlanView} from './plan-widget.js';
import type {Store} from './store.js';
import type {Scrub} from './tool-args.js';

/** The tab over the console that shows the plan of the open chat; it is there only while there is a plan. */
export function keepPlanTab(store: Store<PlanView>, scrub: Scrub): () => void {
	let tab: PanelTabHandle | undefined;
	const close = (): void => {
		tab?.remove();
		tab = undefined;
	};
	const changed = (): void => {
		if (!planVisible(store.get())) return close();
		if (tab) return tab.update();
		tab = addPanelTab({
			id: 'chat.plan',
			title: () => planTitle(store.get().items),
			rows: look => planListRows(store.get(), {...look, scrub}),
			live: () => store.get().running && store.get().items.some(i => i.status === 'in_progress'),
		});
	};
	// The row over the conversation stands in for the tab while that is not on the screen.
	const place = (): void => {
		const inTab = panelTabsShown();
		if ((store.get().inTab === true) !== inTab) store.set({...store.get(), inTab});
	};
	const offs = [store.subscribe(changed), subscribePanelTabs(place)];
	changed();
	place();
	return () => {
		for (const off of offs) off();
		close();
	};
}

export const usePlanTab = (store: Store<PlanView>, scrub: Scrub): void => useEffect(() => keepPlanTab(store, scrub), [store, scrub]);
