import type {HostFrame} from './wire.js';

export type EventLog = {seq: number; items: {seq: number; frame: HostFrame; bytes: number}[]; bytes: number};

// What a chat's log keeps for a window that comes back (a night of work fits; more and the window is told it missed some).
export const LOG_LIMITS = {bytes: 8 * 1024 * 1024, events: 50_000} as const;

/** Numbers an event and keeps it; the oldest go when the log is full. */
export function logEvent(log: EventLog, event: Extract<HostFrame, {t: 'event'}>['event'], at = Date.now()): HostFrame {
	const frame: HostFrame = {t: 'event', event, seq: ++log.seq, at};
	const bytes = JSON.stringify(event).length + 32;
	log.items.push({seq: log.seq, frame, bytes});
	log.bytes += bytes;
	while (log.items.length > 0 && (log.bytes > LOG_LIMITS.bytes || log.items.length > LOG_LIMITS.events)) log.bytes -= log.items.shift()!.bytes;
	return frame;
}
