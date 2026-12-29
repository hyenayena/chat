import {randomUUID} from 'node:crypto';
import {lstatSync, mkdirSync, unlinkSync} from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import type {Logger} from '../../../../src/api.js';
import {ContractError} from '../contract/validate.js';
import type {Client} from './held.js';
import {createLineDecoder, encode, HOST_V, readClientFrame, type ClientFrame} from './wire.js';

// A client that does not read is dropped rather than buffered without end.
const MAX_BUFFERED = 16 * 1024 * 1024;

/** Makes the way free for the host's socket: the folder is private, a socket of an earlier host goes. */
export function clearSocket(socketPath: string, uid: number): void {
	const dir = path.dirname(socketPath);
	// The service may start the chat host before the host opens its own socket in the same folder.
	mkdirSync(dir, {recursive: true, mode: 0o700});
	const st = lstatSync(dir);
	if (!st.isDirectory() || st.isSymbolicLink() || (uid >= 0 && st.uid !== uid) || (st.mode & 0o077) !== 0) throw new Error(`The service folder ${dir} is not private`);
	try {
		if (lstatSync(socketPath).isSocket()) unlinkSync(socketPath);
	} catch {
		// quiet: none yet
	}
}

export type ClientEvents = {frame(client: Client, frame: ClientFrame): void; close(client: Client): void};

/** A window that connected: says hello, then its frames are read; one that sends nonsense or does not read is dropped. */
export function acceptClient(socket: net.Socket, log: Logger, on: ClientEvents): Client {
	const client: Client = {
		id: randomUUID().slice(0, 8),
		socket,
		held: undefined,
		shells: new Map(),
		commands: undefined,
		send: frame => {
			if (socket.destroyed) return;
			if (socket.writableLength > MAX_BUFFERED) {
				log.warn('chat host client too slow', {client: client.id});
				socket.destroy();
				return;
			}
			socket.write(encode(frame));
		},
	};
	const decode = createLineDecoder();
	let hello = false;
	socket.on('data', chunk => {
		let frames: unknown[];
		try {
			frames = decode(chunk as Buffer);
		} catch (err) {
			log.warn('chat host frame refused', {field: err instanceof ContractError ? err.message : 'data'});
			socket.destroy();
			return;
		}
		for (const raw of frames) {
			let frame: ClientFrame | undefined;
			try {
				frame = readClientFrame(raw);
			} catch (err) {
				log.warn('chat host frame refused', {field: err instanceof ContractError ? err.message : 'frame'});
				socket.destroy();
				return;
			}
			if (!frame) continue;
			if (!hello) {
				if (frame.t !== 'hello' || frame.v !== HOST_V) {
					socket.destroy();
					return;
				}
				hello = true;
				client.send({t: 'hello', v: HOST_V});
				continue;
			}
			on.frame(client, frame);
		}
	});
	// quiet: "close" follows and cleans up
	socket.on('error', () => undefined);
	socket.on('close', () => {
		on.close(client);
	});
	return client;
}
