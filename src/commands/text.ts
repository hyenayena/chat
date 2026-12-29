import type {SpanTone, StyledSpan} from '../../../../src/api.js';
import {line, span} from '../deps/core.js';
import type {RunningInfo} from '../contract/provider.js';
import {clockTime} from '../clock-time.js';

export const STATE_TONE: Record<NonNullable<RunningInfo['state']>, SpanTone> = {running: 'ok', idle: 'muted', 'waiting-permission': 'warn'};

export function runningLine(info: RunningInfo) {
	const parts: (StyledSpan | StyledSpan[])[] = [
		span(`${info.kind} (${info.where === 'background' ? 'background' : 'in yena'})`, {bold: true}),
		info.state ? span(info.state, {tone: STATE_TONE[info.state]}) : span('unresponsive', {tone: 'error'}),
		...(info.title ? [span(`"${info.title}"`)] : []),
		...(info.session8 ? [[span('session '), span(info.session8, {tone: 'accent'})]] : []),
		span(`since ${clockTime(info.startedAt)}`, {tone: 'muted'}),
		span(`pid ${info.pid}`, {tone: 'muted'}),
	];
	if (info.pending > 0) parts.push(span(`${info.pending} permission${info.pending === 1 ? '' : 's'} waiting`, {tone: 'warn'}));
	if (info.queued > 0) parts.push(span(`${info.queued} queued`));
	if (info.attached !== undefined) parts.push(info.attached ? span('attached', {tone: 'ok'}) : span('detached', {tone: 'muted'}));
	return line(...parts.flatMap((p, i) => [...(i > 0 ? [span(' · ', {tone: 'muted'})] : []), ...(Array.isArray(p) ? p : [p])]));
}
