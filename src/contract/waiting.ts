import type {EventBus} from '../../../../src/api.js';
import type {PermissionDecision, PermissionRequest} from './permission.js';

/**
 * What waits for the user, and the outputs that show it to them: the pin, the consoles, whatever is added later. Both
 * sides answer an event on the host's bus with what they have now, so neither has to know the other, the order they load
 * in does not matter, and a reload of one loses nothing. The `io` module brings them together; without it nobody asks.
 */

/** Its payload is a `Collector<Waiting>`: whoever has questions for the user adds them, at once. */
export const WAITING_TOPIC = 'io.waiting';
/** Its payload is a `Collector<Output>`: whoever can show them adds itself, at once. */
export const OUTPUTS_TOPIC = 'io.outputs';
/** Something of the two changed. */
export const IO_CHANGED_TOPIC = 'io.changed';

export type Collector<T> = {add(item: T): void};

/** A question or a permission only the user can answer; one that is still decided below them is not among these. */
export type Waiting = {
	/** Stays the same for as long as it waits. */
	id: string;
	/** Who asks, in words for the user: the title of the chat, the name of a run. */
	from: string;
	/** Safe to show. A plain question is a `question` with no options. */
	request: PermissionRequest;
	/** Windows of the console that show it now: these need no other word of it. */
	windows: number;
	/** False: it no longer waits. */
	answer(decision: PermissionDecision): boolean;
};

export type Output = {
	/** Kept in the user's settings. */
	id: string;
	label: string;
	description?: string;
	/** The user cannot switch it off. */
	always?: true;
	/** Whether it reaches the user now, in a few words ("online"). */
	state(): string;
	/** All that waits now, each time it changes; empty when the user switched the output off. */
	show(waiting: readonly Waiting[]): void;
	/** Nobody calls `show` any more. */
	release?(): void;
};

const collect = <T>(events: EventBus, topic: string): T[] => {
	const found: T[] = [];
	const collector: Collector<T> = {add: item => void found.push(item)};
	events.emit(topic, collector);
	return found;
};

export const waitingNow = (events: EventBus): Waiting[] => collect(events, WAITING_TOPIC);
export const outputsNow = (events: EventBus): Output[] => collect(events, OUTPUTS_TOPIC);
export const ioChanged = (events: EventBus | undefined): void => events?.emit(IO_CHANGED_TOPIC, undefined);

/** Adds what `list` gives each time it is asked for; the return value takes it back. */
export const offerWaiting = (events: EventBus, list: () => readonly Waiting[]): (() => void) =>
	events.on(WAITING_TOPIC, c => list().forEach(w => (c as Collector<Waiting>).add(w)));
export const offerOutput = (events: EventBus, output: Output): (() => void) => events.on(OUTPUTS_TOPIC, c => (c as Collector<Output>).add(output));
