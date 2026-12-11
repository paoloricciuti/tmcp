/**
 * Tests for the plugin API: registration rules, new methods, capabilities,
 * and the hooks around requests, tools/prompts/resources, lists, input
 * requests, outgoing notifications, and subscriptions.
 */
import { describe, expect, it, vi } from 'vitest';
import { InMemorySubscriptionManager } from '../../session-manager/src/index.js';
// import through the package name so the test also checks the published
// declarations (`tmcp/plugin` reuses the types exported by `tmcp`)
import {
	McpServer,
	MISSING_REQUIRED_CLIENT_CAPABILITY,
	isInputRequired,
} from 'tmcp';
import { JsonSchemaAdapter } from 'tmcp/adapter';
import { definePlugin } from 'tmcp/plugin';

/**
 * @import { Plugin, PluginApi } from 'tmcp';
 */

const PER_REQUEST_VERSION = '2026-07-28';
const PV = 'io.modelcontextprotocol/protocolVersion';
const CC = 'io.modelcontextprotocol/clientCapabilities';
const SUBSCRIPTION_ID = 'io.modelcontextprotocol/subscriptionId';
const EXT = 'com.example/ext';

const server_info = { name: 'plugins-test', version: '1.0.0' };

/**
 * @returns {any}
 */
function mock_schema() {
	return {
		'~standard': {
			validate: (/** @type {unknown} */ input) => ({ value: input }),
			vendor: 'mock',
			version: 1,
		},
	};
}

/** @augments {JsonSchemaAdapter<any>} */
class MockAdapter extends JsonSchemaAdapter {
	async toJsonSchema() {
		return {
			type: /** @type {const} */ ('object'),
			properties: { answer: { type: /** @type {const} */ ('string') } },
		};
	}
}

/**
 * @param {Array<Plugin<any>>} plugins
 * @param {Partial<ConstructorParameters<typeof McpServer>[1]>} [options]
 * @returns {McpServer<any, any>}
 */
function create_server(plugins, options = {}) {
	return new McpServer(server_info, {
		adapter: new MockAdapter(),
		capabilities: {
			tools: { listChanged: true },
			prompts: { listChanged: true },
			resources: { listChanged: true, subscribe: true },
		},
		plugins,
		...options,
	});
}

/**
 * @param {string} method
 * @param {Record<string, unknown>} [params]
 * @param {Record<string, unknown>} [capabilities]
 * @param {string | number} [id]
 */
function stateless(method, params = {}, capabilities = {}, id = 1) {
	return {
		jsonrpc: /** @type {const} */ ('2.0'),
		id,
		method,
		params: {
			...params,
			_meta: { [PV]: PER_REQUEST_VERSION, [CC]: capabilities },
		},
	};
}

/**
 * @param {string} method
 * @param {Record<string, unknown>} [params]
 * @param {string | number} [id]
 */
function session(method, params = {}, id = 1) {
	return { jsonrpc: /** @type {const} */ ('2.0'), id, method, params };
}

/**
 * @param {Record<string, unknown>} [capabilities]
 */
function session_ctx(capabilities = {}) {
	return {
		sessionId: 'session-1',
		sessionInfo: { clientCapabilities: capabilities },
	};
}

describe('plugin registration', () => {
	it('definePlugin returns the plugin as is', () => {
		const plugin = { name: 'com.example/a', setup() {} };
		expect(definePlugin(plugin)).toBe(plugin);
	});

	it('runs setup once, in array order, with pre and post plugins moved', () => {
		/** @type {string[]} */
		const order = [];
		/** @param {string} name @param {'pre' | 'post'} [enforce] */
		const plugin = (name, enforce) =>
			definePlugin({
				name,
				enforce,
				setup() {
					order.push(name);
				},
			});
		create_server([
			plugin('a'),
			plugin('post', 'post'),
			plugin('b'),
			plugin('pre', 'pre'),
		]);
		expect(order).toEqual(['pre', 'a', 'b', 'post']);
	});

	it('rejects duplicate plugin names and invalid plugins', () => {
		expect(() =>
			create_server([
				{ name: 'com.example/a', setup() {} },
				{ name: 'com.example/a', setup() {} },
			]),
		).toThrow('Duplicate plugin name "com.example/a"');
		expect(() =>
			create_server([/** @type {any} */ ({ setup() {} })]),
		).toThrow('non-empty "name"');
		expect(() =>
			create_server([/** @type {any} */ ({ name: 'com.example/a' })]),
		).toThrow('"setup" function');
	});

	it('validates extension ids', () => {
		for (const id of ['ui', 'io.modelcontextprotocol/', '1io/ui', 'a/b-']) {
			expect(() =>
				create_server([
					{
						name: 'p',
						capabilities: { extensions: { [id]: {} } },
						setup() {},
					},
				]),
			).toThrow('invalid extension id');
		}
		expect(() =>
			create_server([
				{
					name: 'p',
					setup(api) {
						api.method('x/y', () => ({}), { requires: 'nope' });
					},
				},
			]),
		).toThrow('invalid extension id');
		expect(() =>
			create_server([
				{
					name: 'p',
					capabilities: {
						extensions: { 'io.modelcontextprotocol/my_ext.v2': {} },
					},
					setup() {},
				},
			]),
		).not.toThrow();
	});

	it('does not allow plugins to register core methods', () => {
		for (const method of [
			'tools/call',
			'initialize',
			'completion/complete',
			// not registered on this server (no logging capability) but still core
			'logging/setLevel',
		]) {
			expect(() =>
				create_server([
					{
						name: 'p',
						setup(api) {
							api.method(method, () => ({}));
						},
					},
				]),
			).toThrow('it is a core method');
		}
	});

	it('rejects methods registered by two plugins', () => {
		expect(() =>
			create_server([
				{ name: 'a', setup: (api) => api.method('x/get', () => ({})) },
				{ name: 'b', setup: (api) => api.method('x/get', () => ({})) },
			]),
		).toThrow('plugin "a" already registered it');
	});

	it('only allows registrations during setup', () => {
		/** @type {PluginApi<any> | undefined} */
		let saved;
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					saved = api;
				},
			},
		]);
		expect(server).toBeDefined();
		expect(() => saved?.method('x/late', () => ({}))).toThrow(
			'after setup',
		);
		expect(() => saved?.handle((_, next) => next())).toThrow('after setup');
	});

	it('rejects async setup without an unhandled rejection', async () => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		try {
			expect(() =>
				create_server([
					{
						name: 'p',
						async setup() {
							throw new Error('boom');
						},
					},
				]),
			).toThrow('async "setup"');
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});
});

describe('plugin methods', () => {
	it('registers methods callable on session and per-request requests', async () => {
		const handler = vi.fn((params, request) => ({
			echo: params.value,
			method: request.method,
			id: request.id,
			session: request.ctx.sessionId,
		}));
		const server = create_server([
			{ name: 'p', setup: (api) => api.method('x/echo', handler) },
		]);

		const session_response = await server.receive(
			session('x/echo', { value: 1 }, 7),
			{ sessionId: 's1' },
		);
		expect(session_response.result).toEqual({
			echo: 1,
			method: 'x/echo',
			id: 7,
			session: 's1',
		});

		const stateless_response = await server.receive(
			stateless('x/echo', { value: 2 }),
		);
		expect(stateless_response.result).toMatchObject({
			echo: 2,
			resultType: 'complete',
		});
		// not cacheable unless the plugin opts in
		expect(stateless_response.result.ttlMs).toBeUndefined();
	});

	it('returns an empty result when the handler returns undefined', async () => {
		const server = create_server([
			{ name: 'p', setup: (api) => api.method('x/void', () => {}) },
		]);
		const response = await server.receive(session('x/void'));
		expect(response.result).toEqual({});
	});

	it('applies the session and stateless policies', async () => {
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.method('x/session-only', () => ({}), {
						stateless: false,
					});
					api.method('x/stateless-only', () => ({}), {
						session: false,
					});
				},
			},
		]);
		expect(server.isMethodAllowed('x/session-only', false)).toBe(true);
		expect(server.isMethodAllowed('x/session-only', true)).toBe(false);
		expect(server.isMethodAllowed('x/stateless-only', false)).toBe(false);
		expect(server.isMethodAllowed('x/stateless-only', true)).toBe(true);
		// core policy is preserved
		expect(server.isMethodAllowed('ping', true)).toBe(false);
		expect(server.isMethodAllowed('server/discover', false)).toBe(false);

		const rejected_stateless = await server.receive(
			stateless('x/session-only'),
		);
		expect(rejected_stateless.error.code).toBe(-32601);
		const rejected_session = await server.receive(
			session('x/stateless-only'),
		);
		expect(rejected_session.error.code).toBe(-32601);
	});

	it('answers -32021 when the client did not declare a required extension', async () => {
		const handler = vi.fn(() => ({ ok: true }));
		const server = create_server([
			{
				name: 'p',
				setup: (api) =>
					api.method('x/needs-ext', handler, { requires: EXT }),
			},
		]);

		const missing = await server.receive(stateless('x/needs-ext'));
		expect(missing.error).toEqual({
			code: MISSING_REQUIRED_CLIENT_CAPABILITY,
			message: expect.any(String),
			data: { requiredCapabilities: { extensions: { [EXT]: {} } } },
		});
		const missing_session = await server.receive(
			session('x/needs-ext'),
			session_ctx(),
		);
		expect(missing_session.error.code).toBe(
			MISSING_REQUIRED_CLIENT_CAPABILITY,
		);
		expect(handler).not.toHaveBeenCalled();

		const supported = await server.receive(
			stateless('x/needs-ext', {}, { extensions: { [EXT]: {} } }),
		);
		expect(supported.result.ok).toBe(true);
	});

	it('adds cache fields only to methods that opt in', async () => {
		const server = create_server(
			[
				{
					name: 'p',
					setup: (api) =>
						api.method('x/cached', () => ({}), { cache: true }),
				},
			],
			{ cache: { ttlMs: 1000, cacheScope: 'public' } },
		);
		const response = await server.receive(stateless('x/cached'));
		expect(response.result.ttlMs).toBe(1000);
		expect(response.result.cacheScope).toBe('public');
	});

	it('allows multi round-trip input on methods with inputRequests', async () => {
		/** @type {McpServer<any, any>} */
		let server;
		server = create_server([
			{
				name: 'p',
				setup(api) {
					api.method(
						'x/ask',
						async () => {
							const answer = await server.elicitation(
								'question?',
								mock_schema(),
							);
							return { answer: answer.content };
						},
						{ inputRequests: true },
					);
					api.method('x/no-input', async () => {
						await server.elicitation('question?', mock_schema());
						return {};
					});
				},
			},
		]);
		const capabilities = { elicitation: {} };

		const first = await server.receive(
			stateless('x/ask', {}, capabilities),
		);
		expect(first.result.resultType).toBe('input_required');
		expect(first.result.inputRequests['1'].method).toBe(
			'elicitation/create',
		);

		const retry = await server.receive(
			stateless(
				'x/ask',
				{
					inputResponses: {
						1: { action: 'accept', content: { answer: 'yes' } },
					},
				},
				capabilities,
			),
		);
		expect(retry.result).toMatchObject({
			resultType: 'complete',
			answer: { answer: 'yes' },
		});

		const no_input = await server.receive(
			stateless('x/no-input', {}, capabilities),
		);
		expect(no_input.error.message).toContain(
			'only available inside tools/call',
		);
	});

	it('does not mutate the objects returned by plugins', async () => {
		const shared = Object.freeze({ value: 1 });
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.method('x/get', () => shared);
					api.handle(() => shared, { methods: ['x/handled'] });
					api.method('x/handled', () => ({}));
				},
			},
		]);
		const method = await server.receive(stateless('x/get'));
		expect(method.result).toMatchObject({
			value: 1,
			resultType: 'complete',
		});
		const handled = await server.receive(stateless('x/handled'));
		expect(handled.result).toMatchObject({
			value: 1,
			resultType: 'complete',
		});
		expect(shared).toEqual({ value: 1 });
	});

	it('does not mutate the objects returned by wrap middleware', async () => {
		const shared = Object.freeze({ content: [] });
		const server = create_server([
			{
				name: 'p',
				setup: (api) => api.wrap('tool', () => shared),
			},
		]);
		server.tool({ name: 't', description: 't' }, () => ({ content: [] }));
		const response = await server.receive(
			stateless('tools/call', { name: 't' }),
		);
		expect(response.result).toMatchObject({
			content: [],
			resultType: 'complete',
		});
		expect(shared).toEqual({ content: [] });
	});

	it('passes inputResponses and requestState to methods without inputRequests', async () => {
		const handler = vi.fn(() => ({}));
		const server = create_server([
			{
				name: 'p',
				setup: (api) => api.method('x/update', handler),
			},
		]);
		const params = {
			taskId: 't1',
			inputResponses: { 1: { action: 'decline' } },
			requestState: 'opaque',
		};

		const per_request = await server.receive(stateless('x/update', params));
		expect(per_request.result).toBeDefined();
		expect(handler).toHaveBeenLastCalledWith(
			expect.objectContaining(params),
			expect.anything(),
		);

		const in_session = await server.receive(
			session('x/update', params),
			session_ctx(),
		);
		expect(in_session.result).toBeDefined();
		expect(handler).toHaveBeenLastCalledWith(
			expect.objectContaining(params),
			expect.anything(),
		);
	});

	it('still rejects inputResponses on core methods without input requests', async () => {
		const server = create_server([
			{
				name: 'p',
				setup: (api) =>
					api.method('x/ask', () => ({}), { inputRequests: true }),
			},
		]);
		const response = await server.receive(
			stateless('tools/list', {
				inputResponses: { 1: { action: 'decline' } },
			}),
		);
		expect(response.error.message).toContain('x/ask');
	});

	it('registers notifications', async () => {
		const handler = vi.fn();
		const server = create_server([
			{
				name: 'p',
				setup: (api) => api.notification('notifications/x', handler),
			},
		]);
		const response = await server.receive({
			jsonrpc: '2.0',
			method: 'notifications/x',
			params: { value: 1 },
		});
		expect(response).toBeNull();
		expect(handler).toHaveBeenCalledWith(
			{ value: 1 },
			expect.objectContaining({
				method: 'notifications/x',
				id: undefined,
			}),
		);
	});

	it('rejects requests to notification handlers', async () => {
		const handler = vi.fn();
		const server = create_server([
			{
				name: 'p',
				setup: (api) => api.notification('notifications/x', handler),
			},
		]);
		const response = await server.receive({
			jsonrpc: '2.0',
			id: 1,
			method: 'notifications/x',
			params: {},
		});
		expect(response.error).toMatchObject({ code: -32601 });
		expect(handler).not.toHaveBeenCalled();
	});

	it('exposes mcpNameHeader values for the HTTP transport', () => {
		const server = create_server([
			{
				name: 'p',
				setup: (api) =>
					api.method('x/get', () => ({}), {
						mcpNameHeader: (params) => params.taskId,
					}),
			},
		]);
		expect(server.mcpNameHeader('x/get', { taskId: 'abc' })).toBe('abc');
		expect(server.mcpNameHeader('x/get', undefined)).toBeUndefined();
		expect(
			server.mcpNameHeader('tools/call', { name: 'x' }),
		).toBeUndefined();
	});

	it('converts schemas with the server adapter', async () => {
		/** @type {PluginApi<any> | undefined} */
		let plugin_api;
		const plugin = {
			name: 'p',
			/** @param {PluginApi<any>} api */
			setup(api) {
				plugin_api = api;
			},
		};
		const schema = /** @type {any} */ ({});
		create_server([plugin]);
		await expect(plugin_api?.toJsonSchema(schema)).resolves.toEqual({
			type: 'object',
			properties: { answer: { type: 'string' } },
		});

		create_server([plugin], { adapter: undefined });
		await expect(plugin_api?.toJsonSchema(schema)).rejects.toThrow(
			'Plugin "p" called toJsonSchema() but the server has no "adapter"',
		);
	});

	it('exposes mcpParamHeaders values for the HTTP transport', async () => {
		const input_schema = {
			type: 'object',
			properties: {
				region: { type: 'string', 'x-mcp-header': 'Region' },
			},
		};
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.method('x/sync', () => ({}), {
						mcpParamHeaders: (params) => ({
							inputSchema: input_schema,
							arguments: params.arguments,
						}),
					});
					api.method('x/async', () => ({}), {
						mcpParamHeaders: async (params) =>
							params.arguments
								? {
										inputSchema: input_schema,
										arguments: params.arguments,
									}
								: undefined,
					});
					api.method('x/none', () => ({}));
					// type check: the JSON Schema returned by api.toJsonSchema()
					api.method('x/adapter', () => ({}), {
						mcpParamHeaders: async (params) => ({
							inputSchema: await api.toJsonSchema(
								/** @type {any} */ ({}),
							),
							arguments: params.arguments,
						}),
					});
				},
			},
		]);
		const args = { region: 'eu' };
		await expect(
			server.mcpParamHeaders('x/sync', { arguments: args }),
		).resolves.toEqual({ inputSchema: input_schema, arguments: args });
		await expect(
			server.mcpParamHeaders('x/async', { arguments: args }),
		).resolves.toEqual({ inputSchema: input_schema, arguments: args });
		await expect(
			server.mcpParamHeaders('x/async', undefined),
		).resolves.toBeUndefined();
		await expect(
			server.mcpParamHeaders('x/none', { arguments: args }),
		).resolves.toBeUndefined();
		await expect(
			server.mcpParamHeaders('tools/call', { name: 'x' }),
		).resolves.toBeUndefined();
	});
});

describe('plugin capabilities', () => {
	/** @param {McpServer<any, any>} server */
	async function initialize(server) {
		const response = await server.receive(
			session('initialize', {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'client', version: '1.0.0' },
			}),
		);
		return response.result;
	}

	it('adds extensions to initialize and server/discover', async () => {
		const server = create_server([
			{
				name: 'a',
				capabilities: { extensions: { [EXT]: {} } },
				setup() {},
			},
			{
				name: 'b',
				capabilities: (ctx) => ({
					experimental: {},
					extensions: {
						'com.example/dynamic': {
							stateless: ctx.protocolVersion,
						},
					},
				}),
				setup() {},
			},
		]);

		const init = await initialize(server);
		expect(init.capabilities).toEqual({
			tools: { listChanged: true },
			prompts: { listChanged: true },
			resources: { listChanged: true, subscribe: true },
			experimental: {},
			extensions: {
				[EXT]: {},
				'com.example/dynamic': { stateless: undefined },
			},
		});
		expect(init.plugins).toBeUndefined();

		const discover = await server.receive(stateless('server/discover'));
		expect(discover.result.capabilities).toEqual({
			tools: {},
			prompts: {},
			resources: {},
			experimental: {},
			extensions: {
				[EXT]: {},
				'com.example/dynamic': { stateless: PER_REQUEST_VERSION },
			},
		});
	});

	it('evaluates capabilities with the initializing client', async () => {
		/** @type {unknown[]} */
		const seen = [];
		const server = create_server([
			{
				name: 'p',
				capabilities: (ctx) => {
					seen.push(ctx.sessionInfo?.clientInfo?.name);
					return ctx.sessionInfo?.clientCapabilities?.extensions?.[
						EXT
					]
						? { extensions: { [EXT]: {} } }
						: {};
				},
				setup() {},
			},
		]);
		const response = await server.receive(
			session('initialize', {
				protocolVersion: '2025-06-18',
				capabilities: { extensions: { [EXT]: {} } },
				clientInfo: { name: 'client', version: '1.0.0' },
			}),
		);
		expect(response.result.capabilities.extensions).toEqual({ [EXT]: {} });
		expect(seen).toEqual(['client']);
	});

	it('does not emit initialize when capabilities fail', async () => {
		const server = create_server([
			{
				name: 'p',
				capabilities: () => {
					throw new Error('capabilities failed');
				},
				setup() {},
			},
		]);
		const on_initialize = vi.fn();
		server.on('initialize', on_initialize);
		const response = await server.receive(
			session('initialize', {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'client', version: '1.0.0' },
			}),
		);
		expect(response.error).toMatchObject({ code: -32603 });
		expect(on_initialize).not.toHaveBeenCalled();
	});

	it('does not let plugins set core capabilities', async () => {
		expect(() =>
			create_server([
				{
					name: 'p',
					// @ts-expect-error core capabilities are rejected by the type too
					capabilities: { logging: {} },
					setup() {},
				},
			]),
		).toThrow('core capabilities');

		expect(() =>
			create_server([
				{
					name: 'p',
					// @ts-expect-error testing invalid input
					capabilities: ['experimental'],
					setup() {},
				},
			]),
		).toThrow('invalid "capabilities"');

		const server = create_server(
			[
				{
					name: 'p',
					capabilities: () => ({
						tools: { listChanged: false },
						logging: {},
						experimental: {},
					}),
					setup() {},
				},
			],
			{ capabilities: { tools: { listChanged: true } } },
		);
		const init = await initialize(server);
		expect(init.capabilities).toEqual({
			tools: { listChanged: true },
			experimental: {},
		});
	});

	it('keeps the initialize result unchanged without plugins', async () => {
		const server = create_server([]);
		const init = await initialize(server);
		expect(init.capabilities).toEqual({
			tools: { listChanged: true },
			prompts: { listChanged: true },
			resources: { listChanged: true, subscribe: true },
		});
	});
});

describe('handle middleware', () => {
	it('wraps every method with the first plugin outermost', async () => {
		/** @type {string[]} */
		const order = [];
		/** @param {string} name @param {'pre' | 'post'} [enforce] */
		const plugin = (name, enforce) =>
			definePlugin({
				name,
				enforce,
				setup(api) {
					api.handle(async (request, next) => {
						order.push(`${name}:before:${request.method}`);
						const result = await next();
						order.push(`${name}:after`);
						return result;
					});
				},
			});
		const server = create_server([
			plugin('b'),
			plugin('post', 'post'),
			plugin('pre', 'pre'),
		]);
		server.tool({ name: 't', description: 't' }, () => ({ content: [] }));
		await server.receive(session('tools/call', { name: 't' }));
		expect(order).toEqual([
			'pre:before:tools/call',
			'b:before:tools/call',
			'post:before:tools/call',
			'post:after',
			'b:after',
			'pre:after',
		]);
	});

	it('can filter methods, change params, and short-circuit', async () => {
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.method('x/echo', (params) => params);
					api.handle((request, next) =>
						next({ ...request.params, changed: true }),
					);
					api.handle(() => ({ short: true }), {
						methods: ['x/short'],
					});
					api.method('x/short', () => ({ short: false }));
				},
			},
		]);
		const echo = await server.receive(session('x/echo', { a: 1 }));
		expect(echo.result).toEqual({ a: 1, changed: true });
		const short = await server.receive(session('x/short'));
		expect(short.result).toEqual({ short: true });
	});

	it('maps thrown errors to JSON-RPC errors', async () => {
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.handle(() => {
						throw new Error('rate limited');
					});
				},
			},
		]);
		const response = await server.receive(session('ping'));
		expect(response.error.message).toBe('rate limited');
	});

	it('names the plugin that swallowed the input-required signal', async () => {
		const server = create_server([
			{
				name: 'com.example/bad',
				setup(api) {
					api.handle(async (_, next) => {
						try {
							return await next();
						} catch {
							return { content: [] };
						}
					});
				},
			},
		]);
		server.tool(
			{ name: 'ask', description: 'x', replayable: true },
			async () => {
				await server.elicitation('q', mock_schema());
				return { content: [] };
			},
		);
		const response = await server.receive(
			stateless('tools/call', { name: 'ask' }, { elicitation: {} }),
		);
		expect(response.error.message).toContain('plugin "com.example/bad"');
	});

	it('lets the input-required signal through middleware that rethrows it', async () => {
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.handle(async (_, next) => {
						try {
							return await next();
						} catch (error) {
							if (isInputRequired(error)) throw error;
							return { content: [] };
						}
					});
				},
			},
		]);
		server.tool(
			{ name: 'ask', description: 'x', replayable: true },
			async () => {
				await server.elicitation('q', mock_schema());
				return { content: [] };
			},
		);
		const response = await server.receive(
			stateless('tools/call', { name: 'ask' }, { elicitation: {} }),
		);
		expect(response.result.resultType).toBe('input_required');
	});
});

describe('reserved result types', () => {
	it('rejects results with resultType "input_required" not produced by core', async () => {
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.method('x/fake', () => ({
						resultType: 'input_required',
					}));
				},
			},
		]);
		const response = await server.receive(stateless('x/fake'));
		expect(response.error.code).toBe(-32603);
		expect(response.error.message).toContain('reserved');
	});
});

describe('wrap middleware', () => {
	it('wraps tool execution with the registration and validated input', async () => {
		const middleware = vi.fn(async (call, next) => {
			const result = await next({ input: { answer: 'changed' } });
			return { ...result, isError: false };
		});
		const server = create_server([
			{ name: 'p', setup: (api) => api.wrap('tool', middleware) },
		]);
		const execute = vi.fn((input) => ({
			content: [{ type: 'text', text: input.answer }],
		}));
		server.tool(
			/** @type {any} */ ({
				name: 'echo',
				description: 'echo',
				schema: mock_schema(),
				custom: 'field',
			}),
			/** @type {any} */ (execute),
		);
		const response = await server.receive(
			session('tools/call', {
				name: 'echo',
				arguments: { answer: 'original' },
			}),
		);
		expect(response.result.content[0].text).toBe('changed');
		expect(middleware).toHaveBeenCalledWith(
			expect.objectContaining({
				registration: expect.objectContaining({ custom: 'field' }),
				input: { answer: 'original' },
			}),
			expect.any(Function),
		);
	});

	it('does not wrap unknown tools or invalid arguments', async () => {
		const middleware = vi.fn((_, next) => next());
		const server = create_server([
			{ name: 'p', setup: (api) => api.wrap('tool', middleware) },
		]);
		server.tool(
			/** @type {any} */ ({
				name: 'strict',
				description: 'x',
				schema: {
					'~standard': {
						validate: () => ({ issues: [{ message: 'no' }] }),
						vendor: 'mock',
						version: 1,
					},
				},
			}),
			() => ({ content: [] }),
		);
		const missing = await server.receive(
			session('tools/call', { name: 'missing' }),
		);
		expect(missing.result.isError).toBe(true);
		const invalid = await server.receive(
			session('tools/call', { name: 'strict', arguments: {} }),
		);
		expect(invalid.result.isError).toBe(true);
		expect(middleware).not.toHaveBeenCalled();
	});

	it('can return a different result type and keep running in the background', async () => {
		const controller = new AbortController();
		/** @type {Promise<unknown> | undefined} */
		let background;
		/** @type {AbortSignal | undefined} */
		let seen_signal;
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.wrap('tool', (_, next) => {
						background = next({ signal: controller.signal });
						return { resultType: 'task', taskId: 'task-1' };
					});
				},
			},
		]);
		server.tool({ name: 'slow', description: 'x' }, async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			seen_signal = server.ctx.signal;
			return { content: [{ type: 'text', text: 'done' }] };
		});
		const response = await server.receive(
			stateless('tools/call', { name: 'slow' }),
		);
		expect(response.result).toMatchObject({
			resultType: 'task',
			taskId: 'task-1',
		});
		expect(seen_signal).toBeUndefined();
		expect(await background).toEqual({
			content: [{ type: 'text', text: 'done' }],
		});
		expect(seen_signal).toBe(controller.signal);
	});

	it('wraps prompts and resources', async () => {
		/** @type {string[]} */
		const calls = [];
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.wrap('prompt', (call, next) => {
						calls.push(`prompt:${call.registration.name}`);
						return next();
					});
					api.wrap('resource', (call, next) => {
						calls.push(
							`resource:${call.input.uri}:${JSON.stringify(call.input.params)}`,
						);
						return next();
					});
				},
			},
		]);
		server.prompt({ name: 'greet', description: 'x' }, () => ({
			messages: [],
		}));
		server.resource(
			{ name: 'static', description: 'x', uri: 'file:///a' },
			(uri) => ({ contents: [{ uri, text: 'a' }] }),
		);
		server.template(
			{ name: 'dynamic', description: 'x', uri: 'file:///{name}' },
			(uri) => ({ contents: [{ uri, text: 'b' }] }),
		);
		await server.receive(session('prompts/get', { name: 'greet' }));
		await server.receive(session('resources/read', { uri: 'file:///a' }));
		const template = await server.receive(
			session('resources/read', { uri: 'file:///b' }),
		);
		expect(template.result.contents[0].text).toBe('b');
		expect(calls).toEqual([
			'prompt:greet',
			'resource:file:///a:undefined',
			'resource:file:///b:{"name":"b"}',
		]);
	});
});

describe('list transforms', () => {
	it('changes and hides entries before pagination', async () => {
		const server = create_server(
			[
				{
					name: 'p',
					setup(api) {
						api.list('tool', (entry, tool) =>
							/** @type {any} */ (tool).hidden
								? null
								: { ...entry, _meta: { plugin: true } },
						);
						api.list('prompt', (entry) => ({
							...entry,
							title: 'changed',
						}));
						api.list('resource', (entry, registration) =>
							registration.template ? null : entry,
						);
						api.list('template', () => null);
					},
				},
			],
			{ pagination: { tools: { size: 2 } } },
		);
		for (const name of ['a', 'hidden', 'b', 'c']) {
			server.tool(
				/** @type {any} */ ({
					name,
					description: name,
					hidden: name === 'hidden',
				}),
				() => ({ content: [] }),
			);
		}
		server.prompt({ name: 'p', description: 'p' }, () => ({
			messages: [],
		}));
		server.resource(
			{ name: 'static', description: 'x', uri: 'file:///a' },
			(uri) => ({ contents: [{ uri, text: 'a' }] }),
		);
		server.template(
			{
				name: 'dynamic',
				description: 'x',
				uri: 'file:///{name}',
				list: () => [{ name: 'b', uri: 'file:///b' }],
			},
			(uri) => ({ contents: [{ uri, text: 'b' }] }),
		);

		const page = await server.receive(session('tools/list'));
		expect(page.result.tools.map((/** @type {any} */ t) => t.name)).toEqual(
			['a', 'b'],
		);
		expect(page.result.tools[0]._meta).toEqual({ plugin: true });
		const next_page = await server.receive(
			session('tools/list', { cursor: page.result.nextCursor }),
		);
		expect(
			next_page.result.tools.map((/** @type {any} */ t) => t.name),
		).toEqual(['c']);

		const prompts = await server.receive(session('prompts/list'));
		expect(prompts.result.prompts[0].title).toBe('changed');

		const resources = await server.receive(session('resources/list'));
		expect(
			resources.result.resources.map((/** @type {any} */ r) => r.uri),
		).toEqual(['file:///a']);

		const templates = await server.receive(
			session('resources/templates/list'),
		);
		expect(templates.result.resourceTemplates).toEqual([]);
	});
});

describe('input middleware', () => {
	it('can answer input requests outside of multi round-trip methods', async () => {
		/** @type {any[]} */
		const requests = [];
		/** @type {McpServer<any, any>} */
		let server;
		server = create_server([
			{
				name: 'p',
				setup(api) {
					api.input((request) => {
						requests.push(request);
						return {
							action: 'accept',
							content: { answer: 'from plugin' },
						};
					});
					api.method('x/ask', async () => {
						const result = await server.elicitation(
							'question?',
							mock_schema(),
							{ key: 'k' },
						);
						return { content: result.content };
					});
				},
			},
		]);
		const response = await server.receive(
			stateless('x/ask', {}, { elicitation: {} }),
		);
		expect(response.result.content).toEqual({ answer: 'from plugin' });
		expect(requests).toEqual([
			{
				method: 'elicitation/create',
				params: {
					message: 'question?',
					requestedSchema: await new MockAdapter().toJsonSchema(),
				},
				key: 'k',
			},
		]);
	});

	it('still checks the client capabilities before the hooks', async () => {
		const input = vi.fn();
		/** @type {McpServer<any, any>} */
		let server;
		server = create_server([
			{
				name: 'p',
				setup(api) {
					api.input(input);
					api.method('x/ask', async () => {
						await server.message({ messages: [], maxTokens: 1 });
						return {};
					});
				},
			},
		]);
		const response = await server.receive(stateless('x/ask'));
		expect(response.error.code).toBe(MISSING_REQUIRED_CLIENT_CAPABILITY);
		expect(input).not.toHaveBeenCalled();
	});

	it('validates values returned by plugins', async () => {
		/** @type {McpServer<any, any>} */
		let server;
		server = create_server([
			{
				name: 'p',
				setup(api) {
					api.input(() => ({ nope: true }));
					api.method('x/ask', async () => {
						await server.message({ messages: [], maxTokens: 1 });
						return {};
					});
				},
			},
		]);
		const response = await server.receive(
			stateless('x/ask', {}, { sampling: {} }),
		);
		expect(response.error.message).toContain(
			'Invalid sampling result returned by a plugin input hook',
		);
	});

	it('falls back to multi round-trip input when calling next()', async () => {
		const input = vi.fn((_, next) => next());
		const server = create_server([
			{ name: 'p', setup: (api) => api.input(input) },
		]);
		server.tool(
			{ name: 'ask', description: 'x', replayable: true },
			async () => {
				const result = await server.message({
					messages: [],
					maxTokens: 1,
				});
				return { content: [result.content] };
			},
		);
		const capabilities = { sampling: {} };
		const first = await server.receive(
			stateless('tools/call', { name: 'ask' }, capabilities),
		);
		expect(first.result.resultType).toBe('input_required');
		const retry = await server.receive(
			stateless(
				'tools/call',
				{
					name: 'ask',
					inputResponses: {
						1: {
							model: 'm',
							role: 'assistant',
							content: { type: 'text', text: 'sampled' },
						},
					},
				},
				capabilities,
			),
		);
		expect(retry.result.content).toEqual([
			{ type: 'text', text: 'sampled' },
		]);
		expect(input).toHaveBeenCalledTimes(2);
	});

	it('assigns input keys in call order, whatever the middleware timing', async () => {
		let slow = 'A';
		/** @type {McpServer<any, any>} */
		let server;
		server = create_server([
			{
				name: 'p',
				setup(api) {
					api.input(async (request, next) => {
						if (
							/** @type {any} */ (request.params).message === slow
						) {
							await new Promise((resolve) =>
								setTimeout(resolve, 20),
							);
						}
						return next();
					});
					api.method(
						'x/ask',
						async () => {
							const results = await Promise.allSettled([
								server.elicitation('A', mock_schema()),
								server.elicitation('B', mock_schema()),
							]);
							for (const result of results) {
								if (result.status === 'rejected')
									throw result.reason;
							}
							const [a, b] = /** @type {any[]} */ (
								results.map((result) =>
									result.status === 'fulfilled'
										? result.value
										: null,
								)
							);
							return { a: a.content, b: b.content };
						},
						{ inputRequests: true },
					);
				},
			},
		]);
		const capabilities = { elicitation: {} };

		const first = await server.receive(
			stateless('x/ask', {}, capabilities),
		);
		expect(first.result.inputRequests['1'].params.message).toBe('A');
		expect(first.result.inputRequests['2'].params.message).toBe('B');

		slow = 'B';
		const retry = await server.receive(
			stateless(
				'x/ask',
				{
					inputResponses: {
						1: { action: 'accept', content: { answer: 'a' } },
						2: { action: 'accept', content: { answer: 'b' } },
					},
				},
				capabilities,
			),
		);
		expect(retry.result).toMatchObject({
			a: { answer: 'a' },
			b: { answer: 'b' },
		});
	});

	it('releases the reserved input key when a plugin answer is invalid', async () => {
		let answer = /** @type {unknown} */ ({ nope: true });
		/** @type {McpServer<any, any>} */
		let server;
		server = create_server([
			{
				name: 'p',
				setup(api) {
					api.input(() => answer);
					api.method(
						'x/ask',
						async () => {
							const options = { key: 'answer' };
							const request = { messages: [], maxTokens: 1 };
							const first = await server
								.message(request, options)
								.catch((error) => error);
							expect(first.message).toContain(
								'Invalid sampling result',
							);
							answer = {
								model: 'm',
								role: 'assistant',
								content: { type: 'text', text: 'ok' },
							};
							const second = await server.message(
								request,
								options,
							);
							return { text: second.content };
						},
						{ inputRequests: true },
					);
				},
			},
		]);
		const response = await server.receive(
			stateless('x/ask', {}, { sampling: {} }),
		);
		expect(response.result).toMatchObject({
			text: { type: 'text', text: 'ok' },
		});
	});

	it('releases the reserved input key when the call fails before core', async () => {
		/** @type {McpServer<any, any>} */
		let server;
		server = create_server([
			{
				name: 'p',
				setup(api) {
					api.input((_, next) => next());
					api.method(
						'x/ask',
						async () => {
							await server
								.elicitation('bad', 'not a url', {
									key: 'question',
								})
								.catch(() => {});
							await server.elicitation(
								'good',
								'https://example.com',
								{
									key: 'question',
								},
							);
							return {};
						},
						{ inputRequests: true },
					);
				},
			},
		]);
		const response = await server.receive(
			stateless('x/ask', {}, { elicitation: { url: {} } }),
		);
		expect(response.result?.resultType).toBe('input_required');
		expect(response.result.inputRequests.question.params.message).toBe(
			'good',
		);
	});
});

describe('outgoing middleware', () => {
	it('can change and drop notifications', async () => {
		/** @type {any[]} */
		const seen = [];
		const server = create_server(
			[
				{
					name: 'p',
					setup(api) {
						api.outgoing((message, next) => {
							seen.push({
								method: message.method,
								broadcast: message.broadcast,
							});
							if (message.method === 'notifications/progress') {
								return;
							}
							message.params = {
								...message.params,
								tagged: true,
							};
							next();
						});
					},
				},
			],
			{
				capabilities: {
					tools: { listChanged: true },
					logging: {},
				},
			},
		);
		const send = vi.fn();
		const broadcast = vi.fn();
		server.on('send', send);
		server.on('broadcast', broadcast);
		server.tool({ name: 'work', description: 'x' }, () => {
			server.progress(1);
			server.log('info', 'hello');
			return { content: [] };
		});
		await server.receive(
			{
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: { name: 'work', _meta: { progressToken: 'p' } },
			},
			{ sessionId: 's' },
		);
		server.changed('tools');

		expect(seen).toEqual([
			{ method: 'notifications/tools/list_changed', broadcast: true },
			{ method: 'notifications/progress', broadcast: false },
			{ method: 'notifications/message', broadcast: false },
			{ method: 'notifications/tools/list_changed', broadcast: true },
		]);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0][0].request).toMatchObject({
			method: 'notifications/message',
			params: { level: 'info', data: 'hello', tagged: true },
		});
		// registering the tool and `changed('tools')`
		expect(broadcast).toHaveBeenCalledTimes(2);
		expect(broadcast.mock.calls[1][0].request).toMatchObject({
			method: 'notifications/tools/list_changed',
			params: { tagged: true },
		});
	});

	it('does not cause unhandled rejections with async middleware', async () => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		try {
			const server = create_server([
				{
					name: 'p',
					setup(api) {
						api.outgoing(async () => {
							throw new Error('boom');
						});
					},
				},
			]);
			server.changed('tools');
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});

	it('does not let a throwing middleware break registration', async () => {
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.outgoing(() => {
						throw new Error('boom');
					});
				},
			},
		]);
		expect(() =>
			server.tool({ name: 'a', description: 'a' }, () => ({
				content: [],
			})),
		).not.toThrow();
		expect(() =>
			server.prompt({ name: 'b', description: 'b' }, () => ({
				messages: [],
			})),
		).not.toThrow();
		const tools = await server.receive({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/list',
			params: {},
		});
		expect(
			tools.result.tools.map((/** @type {any} */ t) => t.name),
		).toEqual(['a']);
	});
});

describe('plugin helpers', () => {
	it('checks client extensions', async () => {
		/** @type {PluginApi<any> | undefined} */
		let plugin_api;
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					plugin_api = api;
					api.method('x/check', () => {
						const supported = api.clientSupports(EXT);
						api.requireExtension(EXT);
						return { supported };
					});
				},
			},
		]);
		expect(plugin_api?.clientSupports(EXT)).toBe(false);
		const missing = await server.receive(stateless('x/check'));
		expect(missing.error.code).toBe(MISSING_REQUIRED_CLIENT_CAPABILITY);
		expect(missing.error.data).toEqual({
			requiredCapabilities: { extensions: { [EXT]: {} } },
		});
		const supported = await server.receive(
			stateless('x/check', {}, { extensions: { [EXT]: {} } }),
		);
		expect(supported.result.supported).toBe(true);
	});

	it('provides values bound to the current async context', async () => {
		/** @type {import('../src/internal/internal.js').PluginLocal<string> | undefined} */
		let local;
		create_server([
			{
				name: 'p',
				setup(api) {
					local = api.local();
				},
			},
		]);
		expect(local?.get()).toBeUndefined();
		const value = await local?.run('inside', async () => {
			await Promise.resolve();
			return local?.get();
		});
		expect(value).toBe('inside');
		expect(local?.get()).toBeUndefined();
	});
});

describe('plugin subscriptions', () => {
	/**
	 * @param {string | number} id
	 * @param {Record<string, unknown>} notifications
	 */
	function listen(id, notifications) {
		return stateless('subscriptions/listen', { notifications }, {}, id);
	}

	it('rejects core and duplicate filter keys', () => {
		const filter = { accept: () => true, matches: () => true };
		expect(() =>
			create_server([
				{
					name: 'p',
					setup: (api) =>
						api.subscriptions({
							key: 'toolsListChanged',
							...filter,
						}),
				},
			]),
		).toThrow('handled by core');
		expect(() =>
			create_server([
				{
					name: 'a',
					setup: (api) =>
						api.subscriptions({ key: 'ids', ...filter }),
				},
				{
					name: 'b',
					setup: (api) =>
						api.subscriptions({ key: 'ids', ...filter }),
				},
			]),
		).toThrow('another plugin already registered it');
	});

	it('accepts plugin filter keys and routes matching notifications', async () => {
		/** @type {PluginApi<any> | undefined} */
		let plugin_api;
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					plugin_api = api;
					api.subscriptions({
						key: 'taskIds',
						accept: (ids) =>
							Array.isArray(ids)
								? ids.filter((id) => id !== 'forbidden')
								: undefined,
						matches: (ids, notification) =>
							notification.method === 'notifications/tasks' &&
							ids.includes(notification.params?.taskId),
					});
				},
			},
		]);
		const manager = new InMemorySubscriptionManager();
		server.on('broadcast', ({ request }) => {
			void manager.send(request);
		});
		/** @type {any[]} */
		const sent = [];
		server.on('send', (message) => {
			sent.push(message.request);
		});

		const pending = server.receive(
			listen('sub', {
				taskIds: ['t1', 'forbidden'],
				toolsListChanged: true,
			}),
			{ subscriptionOrigin: 'origin', subscriptionManager: manager },
		);
		await vi.waitFor(() => expect(sent.length).toBe(1));
		expect(sent[0]).toMatchObject({
			method: 'notifications/subscriptions/acknowledged',
			params: {
				notifications: { taskIds: ['t1'], toolsListChanged: true },
			},
		});

		plugin_api?.broadcast(
			'notifications/tasks',
			{ taskId: 't1', status: 'working' },
			{ subscriptionOnly: true },
		);
		plugin_api?.broadcast('notifications/tasks', { taskId: 'other' });
		server.changed('tools');
		await vi.waitFor(() => expect(sent.length).toBe(3));
		expect(sent[1]).toEqual({
			jsonrpc: '2.0',
			method: 'notifications/tasks',
			params: {
				taskId: 't1',
				status: 'working',
				_meta: { [SUBSCRIPTION_ID]: 'sub' },
			},
		});
		expect(sent[2].method).toBe('notifications/tools/list_changed');

		await manager.closeAll('origin', 'closed');
		const response = await pending;
		expect(response.result._meta[SUBSCRIPTION_ID]).toBe('sub');
	});

	it('lets plugin filters select core notifications', async () => {
		/** @type {McpServer<any, any>} */
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.subscriptions({
						key: 'resourcePrefix',
						accept: (prefix) =>
							typeof prefix === 'string' ? prefix : undefined,
						matches: (prefix, notification) =>
							notification.method ===
								'notifications/resources/updated' &&
							String(notification.params?.uri).startsWith(prefix),
					});
				},
			},
		]);
		const manager = new InMemorySubscriptionManager();
		server.on('broadcast', ({ request }) => {
			void manager.send(request);
		});
		/** @type {any[]} */
		const sent = [];
		server.on('send', (message) => {
			sent.push(message.request);
		});

		const pending = server.receive(
			listen('sub', { resourcePrefix: 'file:///docs/' }),
			{ subscriptionOrigin: 'origin', subscriptionManager: manager },
		);
		await vi.waitFor(() => expect(sent.length).toBe(1));

		void manager.send({
			jsonrpc: '2.0',
			method: 'notifications/resources/updated',
			params: { uri: 'file:///docs/a.md' },
		});
		void manager.send({
			jsonrpc: '2.0',
			method: 'notifications/resources/updated',
			params: { uri: 'file:///other.md' },
		});
		void manager.send({
			jsonrpc: '2.0',
			method: 'notifications/tools/list_changed',
		});
		await vi.waitFor(() => expect(sent.length).toBe(2));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(sent.length).toBe(2);
		expect(sent[1].params.uri).toBe('file:///docs/a.md');

		await manager.closeAll('origin', 'closed');
		await pending;
	});

	it('does not let outgoing middleware drop the acknowledgement', async () => {
		const server = create_server([
			{
				name: 'p',
				setup(api) {
					api.outgoing(() => {});
				},
			},
		]);
		const manager = new InMemorySubscriptionManager();
		/** @type {any[]} */
		const sent = [];
		server.on('send', (message) => {
			sent.push(message.request);
		});

		const pending = server.receive(
			listen('sub', { toolsListChanged: true }),
			{ subscriptionOrigin: 'origin', subscriptionManager: manager },
		);
		await vi.waitFor(() => expect(sent.length).toBe(1));
		expect(sent[0].method).toBe('notifications/subscriptions/acknowledged');

		await manager.closeAll('origin', 'closed');
		await pending;
	});
});
