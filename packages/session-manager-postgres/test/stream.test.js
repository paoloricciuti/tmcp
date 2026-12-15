import { beforeEach, describe, expect, it, vi } from 'vitest';

const postgres = vi.hoisted(() => {
	/** @type {Array<{ sql: string, parameters: unknown[] }>} */
	const queries = [];
	const clients = new Set();
	/** @type {Map<string, Set<any>>} */
	const listeners = new Map();
	const sessions = new Set();

	class Client {
		#listeners = new Map();

		constructor() {
			clients.add(this);
		}

		connect() {
			return Promise.resolve();
		}

		on(event, callback) {
			this.#listeners.set(event, callback);
		}

		emit(event, value) {
			this.#listeners.get(event)?.(value);
		}

		/**
		 * @param {string} sql
		 * @param {unknown[]} [parameters]
		 */
		async query(sql, parameters = []) {
			queries.push({ sql, parameters });
			const listen = /^(UN)?LISTEN "((?:[^"]|"")*)"$/.exec(sql);
			if (listen) {
				const channel = listen[2].replaceAll('""', '"');
				if (listen[1]) {
					listeners.get(channel)?.delete(this);
				} else {
					if (!listeners.has(channel))
						listeners.set(channel, new Set());
					listeners.get(channel)?.add(this);
				}
				return { rows: [], rowCount: 0 };
			}
			if (sql.startsWith('SELECT pg_notify')) {
				const [channel, payload] = parameters;
				for (const client of listeners.get(String(channel)) ?? []) {
					client.emit('notification', { channel, payload });
				}
				return { rows: [], rowCount: 1 };
			}
			if (sql.startsWith('INSERT INTO')) {
				sessions.add(parameters[0]);
				return { rows: [], rowCount: 1 };
			}
			if (sql.startsWith('SELECT 1 FROM')) {
				const found = sessions.has(parameters[0]);
				return { rows: found ? [{}] : [], rowCount: found ? 1 : 0 };
			}
			if (sql.startsWith('SELECT id FROM')) {
				const rows = [...sessions].map((id) => ({ id }));
				return { rows, rowCount: rows.length };
			}
			if (sql.startsWith('DELETE FROM')) {
				if (parameters[0] !== undefined) sessions.delete(parameters[0]);
				return { rows: [], rowCount: 0 };
			}
			if (sql.startsWith('CREATE TABLE') || sql.startsWith('UPDATE')) {
				return { rows: [], rowCount: 0 };
			}
			throw new Error(`Unexpected query: ${sql}`);
		}
	}

	return {
		Client,
		queries,
		reset() {
			queries.length = 0;
			clients.clear();
			listeners.clear();
			sessions.clear();
		},
	};
});

vi.mock('pg', () => ({ Client: postgres.Client }));

import { PostgresStreamSessionManager } from '../src/index.js';

const malicious_id =
	"x\"; CREATE TABLE pwned (src text); INSERT INTO pwned VALUES ('pwned'); --";

function controller() {
	const chunks = /** @type {string[]} */ ([]);
	const decoder = new TextDecoder();
	return {
		chunks,
		closed: false,
		enqueue(/** @type {Uint8Array} */ chunk) {
			chunks.push(decoder.decode(chunk));
		},
		close() {
			this.closed = true;
		},
	};
}

describe('PostgresStreamSessionManager', () => {
	beforeEach(() => postgres.reset());

	it('never interpolates session ids or payloads into SQL text', async () => {
		const manager = new PostgresStreamSessionManager({
			connectionString: 'postgresql://test',
		});
		const stream = controller();
		const data = "', 'x'); DROP TABLE pwned; --";
		await manager.create(malicious_id, /** @type {any} */ (stream));
		await manager.has(malicious_id);
		await manager.send([malicious_id], data);
		await manager.send(undefined, data);
		await manager.delete(malicious_id);

		expect(postgres.queries.length).toBeGreaterThan(0);
		for (const { sql } of postgres.queries) {
			expect(sql).not.toContain('pwned');
			expect(sql).not.toContain('DROP');
			expect(sql).not.toContain(';');
		}
		for (const { sql } of postgres.queries.filter(({ sql }) =>
			/^(UN)?LISTEN/.test(sql),
		)) {
			expect(sql).toMatch(
				/^(UN)?LISTEN "(delete:)?session:[0-9a-f]{32}"$/,
			);
		}
	});

	it('delivers notifications and closes the stream on delete', async () => {
		const options = { connectionString: 'postgresql://test' };
		const owner = new PostgresStreamSessionManager(options);
		const other = new PostgresStreamSessionManager(options);
		const stream = controller();
		const id = 'session-"with":quotes';
		await owner.create(id, /** @type {any} */ (stream));

		await other.send([id], 'event: message\ndata: {"a":1}\n\n');
		await vi.waitFor(() =>
			expect(stream.chunks).toEqual([
				'event: message\ndata: {"a":1}\n\n',
			]),
		);

		await other.delete(id);
		await vi.waitFor(() => expect(stream.closed).toBe(true));
		expect(await owner.has(id)).toBe(false);
	});

	it('closes the stream when deleted from the owning instance', async () => {
		const manager = new PostgresStreamSessionManager({
			connectionString: 'postgresql://test',
		});
		const stream = controller();
		await manager.create('abc', /** @type {any} */ (stream));
		await manager.delete('abc');
		await vi.waitFor(() => expect(stream.closed).toBe(true));
	});
});
