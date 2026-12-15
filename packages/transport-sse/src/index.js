/**
 * @import { AuthInfo, McpServer } from "tmcp";
 * @import { OAuth } from "@tmcp/auth";
 * @import { StreamSessionManager, InfoSessionManager } from "@tmcp/session-manager";
 * @import { OptionalizeSessionManager } from "./type-utils.js"
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
	InMemoryStreamSessionManager,
	InMemoryInfoSessionManager,
} from '@tmcp/session-manager';
import { DEV } from 'esm-env';

/**
 * Checks that the MIME type essence of a Content-Type header is exactly
 * `application/json`. A substring check is not enough: a value like
 * `text/plain; charset=application/json` is a CORS-safelisted content type, so
 * browsers send it cross-origin without a preflight.
 *
 * @param {string | null} content_type
 */
function is_json_content_type(content_type) {
	if (!content_type) return false;
	return (
		content_type.split(';')[0].trim().toLowerCase() === 'application/json'
	);
}

/**
 * Default cap for POST request bodies (4 MiB).
 */
const DEFAULT_MAX_REQUEST_BODY_SIZE = 4 * 1024 * 1024;

/**
 * @param {unknown} value
 * @returns {number}
 */
function normalize_max_request_body_size(value) {
	if (value === undefined) return DEFAULT_MAX_REQUEST_BODY_SIZE;
	if (
		typeof value !== 'number' ||
		Number.isNaN(value) ||
		value < 0 ||
		(Number.isFinite(value) && !Number.isInteger(value))
	) {
		throw new TypeError(
			'`maxRequestBodySize` must be a non-negative integer number of bytes (or Infinity to disable the limit)',
		);
	}
	return value;
}

/**
 * Reads the request body as text without ever buffering more than
 * `max_size` bytes. A declared `Content-Length` above the limit is rejected
 * before reading; otherwise the stream is consumed chunk by chunk and cancelled
 * as soon as the limit is exceeded (covers chunked bodies and lying headers).
 *
 * @param {Request} request
 * @param {number} max_size
 * @returns {Promise<string | null>} the body text, or `null` if it exceeds `max_size`
 */
async function read_body_with_limit(request, max_size) {
	const declared_length = Number(request.headers.get('content-length'));
	if (Number.isFinite(declared_length) && declared_length > max_size) {
		// not awaited: on a cloned (tee'd) body the cancel promise only settles
		// once the other branch is cancelled too, which would hang forever
		request.body?.cancel().catch(() => {});
		return null;
	}
	if (!request.body) return '';
	const reader = request.body.getReader();
	const decoder = new TextDecoder();
	let received = 0;
	let text = '';
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		received += value.byteLength;
		if (received > max_size) {
			// not awaited, see above
			reader.cancel().catch(() => {});
			return null;
		}
		text += decoder.decode(value, { stream: true });
	}
	text += decoder.decode();
	return text;
}

/**
 * @typedef {{
 * 	origin?: string | string[] | boolean
 * 	methods?: string[]
 * 	allowedHeaders?: string[]
 * 	exposedHeaders?: string[]
 * 	credentials?: boolean
 * 	maxAge?: number
 * }} CorsConfig
 */

/**
 * @typedef {{
 * 	getSessionId?: () => string
 * 	path?: string | null
 * 	endpoint?: string
 * 	oauth?: OAuth<"built">
 * 	cors?: CorsConfig | boolean
 * 	allowedOrigins?: string | string[]
 * 	sessionManager?: { streams?: StreamSessionManager, info?: OptionalizeSessionManager<InfoSessionManager> }
 * 	maxRequestBodySize?: number
 * }} SseTransportOptions
 */

/**
 * @template {Record<string, unknown> | undefined} [TCustom=undefined]
 */
export class SseTransport {
	/**
	 * @typedef {NonNullable<Required<Pick<SseTransportOptions, "sessionManager">["sessionManager"]>>} SessionManager
	 */

	/**
	 * @type {McpServer<any, TCustom>}
	 */
	#server;

	/**
	 * @type {Required<Omit<SseTransportOptions, 'oauth' | 'cors' | 'allowedOrigins' | 'sessionManager'>> & { cors?: CorsConfig | boolean, allowedOrigins?: string | string[], sessionManager: SessionManager }}
	 */
	#options;

	/**
	 * @type {string | null}
	 */
	#path;

	/**
	 * @type {string}
	 */
	#endpoint;

	/**
	 * @type {OAuth<"built"> | undefined}
	 */
	#oauth;

	#text_encoder = new TextEncoder();

	/**
	 * @type {AsyncLocalStorage<string>}
	 */
	#session_id_storage = new AsyncLocalStorage();

	/**
	 * @param {McpServer<any, TCustom>} server
	 * @param {SseTransportOptions} [options]
	 */
	constructor(server, options) {
		this.#server = server;
		const {
			getSessionId = () => crypto.randomUUID(),
			path = '/sse',
			endpoint = '/message',
			oauth,
			cors,
			allowedOrigins,
			maxRequestBodySize,
			sessionManager: _sessionManager = {
				streams: new InMemoryStreamSessionManager(),
				info: new InMemoryInfoSessionManager(),
			},
		} = options ?? {
			getSessionId: () => crypto.randomUUID(),
			endpoint: '/message',
		};

		/**
		 * @type {SessionManager}
		 */
		const sessionManager = {
			streams:
				_sessionManager.streams ?? new InMemoryStreamSessionManager(),
			info: _sessionManager.info ?? new InMemoryInfoSessionManager(),
		};

		if (options?.path === undefined && DEV) {
			// TODO: remove on 1.0.0 release
			console.warn(
				"[tmcp][transport-sse] `options.path` is `undefined`, in future versions passing `undefined` will default to respond on all paths. To keep the current behavior, explicitly set `path` to '/sse' or your desired path.",
			);
		}

		if (oauth) {
			this.#oauth = oauth;
		}
		this.#options = {
			getSessionId,
			path,
			endpoint,
			cors,
			allowedOrigins,
			sessionManager,
			maxRequestBodySize:
				normalize_max_request_body_size(maxRequestBodySize),
		};
		this.#path = this.#options.path;
		this.#endpoint = this.#options.endpoint;

		this.#server.on('initialize', ({ capabilities, clientInfo }) => {
			const sessionId = this.#session_id_storage.getStore();
			if (!sessionId) return;
			this.#options.sessionManager.info.setClientCapabilities(
				sessionId,
				capabilities,
			);
			this.#options.sessionManager.info.setClientInfo(
				sessionId,
				clientInfo,
			);
		});

		this.#server.on('subscription', async ({ uri, action }) => {
			const sessionId = this.#session_id_storage.getStore();
			if (!sessionId) return;
			if (action === 'remove') {
				this.#options.sessionManager.info.removeSubscription?.(
					sessionId,
					uri,
				);
			} else {
				this.#options.sessionManager.info.addSubscription(
					sessionId,
					uri,
				);
			}
		});

		this.#server.on('loglevelchange', ({ level }) => {
			const sessionId = this.#session_id_storage.getStore();
			if (!sessionId) return;
			this.#options.sessionManager.info.setLogLevel(sessionId, level);
		});

		this.#server.on('broadcast', async ({ request, subscriptionOnly }) => {
			if (subscriptionOnly) return;
			let sessions = undefined;
			if (request.method === 'notifications/resources/updated') {
				sessions =
					await this.#options.sessionManager.info.getSubscriptions(
						request.params.uri,
					);
			}
			await this.#options.sessionManager.streams.send(
				sessions,
				'event: message\ndata: ' + JSON.stringify(request) + '\n\n',
			);
		});

		// Listen for server send events
		this.#server.on('send', async ({ request, subscriptionOrigin }) => {
			if (subscriptionOrigin !== undefined) return;
			const session_id = this.#session_id_storage.getStore();
			if (!session_id) return;
			await this.#options.sessionManager.streams.send(
				[session_id],
				`event: message\ndata: ${JSON.stringify(request)}\n\n`,
			);
		});
	}

	/** @param {Request} request */
	#allows_origin(request) {
		const origin = request.headers.get('origin');
		if (!origin) return true;
		if (origin === new URL(request.url).origin) return true;
		const allowed = this.#options.allowedOrigins;
		if (typeof allowed === 'string') return allowed === origin;
		return Array.isArray(allowed) && allowed.includes(origin);
	}

	/**
	 * Applies CORS headers to a response based on the configuration
	 * @param {Response} response - The response to modify
	 * @param {Request} request - The original request
	 */
	#apply_cors_headers(response, request) {
		const cors_config = this.#options.cors;
		if (!cors_config) {
			return;
		}

		// Handle boolean true (allow all origins)
		if (cors_config === true) {
			response.headers.set('Access-Control-Allow-Origin', '*');
			response.headers.set(
				'Access-Control-Allow-Methods',
				'GET, POST, DELETE, OPTIONS',
			);
			response.headers.set('Access-Control-Allow-Headers', '*');
			return;
		}

		// Handle detailed configuration
		const config = /** @type {CorsConfig} */ (cors_config);
		const origin = request.headers.get('origin');

		// Handle origin
		if (config.origin !== undefined) {
			if (config.origin === true || config.origin === '*') {
				response.headers.set('Access-Control-Allow-Origin', '*');
			} else if (typeof config.origin === 'string') {
				if (origin === config.origin) {
					response.headers.set(
						'Access-Control-Allow-Origin',
						config.origin,
					);
				}
			} else if (Array.isArray(config.origin)) {
				if (origin && config.origin.includes(origin)) {
					response.headers.set('Access-Control-Allow-Origin', origin);
				}
			}
		}

		// Handle other CORS headers with defaults
		const methods = config.methods ?? ['GET', 'POST', 'DELETE', 'OPTIONS'];
		response.headers.set(
			'Access-Control-Allow-Methods',
			methods.join(', '),
		);

		const allowed_headers = config.allowedHeaders ?? '*';
		if (Array.isArray(allowed_headers)) {
			response.headers.set(
				'Access-Control-Allow-Headers',
				allowed_headers.join(', '),
			);
		} else {
			response.headers.set(
				'Access-Control-Allow-Headers',
				allowed_headers,
			);
		}

		if (config.exposedHeaders) {
			response.headers.set(
				'Access-Control-Expose-Headers',
				config.exposedHeaders.join(', '),
			);
		}

		if (config.credentials) {
			response.headers.set('Access-Control-Allow-Credentials', 'true');
		}

		if (config.maxAge !== undefined) {
			response.headers.set(
				'Access-Control-Max-Age',
				config.maxAge.toString(),
			);
		}
	}

	/**
	 * @param {string} session_id
	 */
	async #handle_get(session_id) {
		// If session already exists, close it first
		const existing_controller =
			await this.#options.sessionManager.streams.has(session_id);
		if (existing_controller) {
			return new Response(
				JSON.stringify({
					jsonrpc: '2.0',
					error: {
						code: -32000,
						message:
							'Conflict: Only one SSE stream is allowed per session',
					},
					id: null,
				}),
				{
					headers: {
						'Content-Type': 'application/json',
						'mcp-session-id': session_id,
					},
					status: 409,
				},
			);
		}

		// Create new SSE stream
		const stream = new ReadableStream({
			start: async (controller) => {
				await this.#options.sessionManager.streams.create(
					session_id,
					controller,
				);

				// Send initial endpoint event with session info
				const endpoint_url = new URL(
					this.#endpoint,
					'http://localhost',
				);
				endpoint_url.searchParams.set('session_id', session_id);

				const endpoint_event = `event: endpoint\ndata: ${endpoint_url.pathname + endpoint_url.search + endpoint_url.hash}\n\n`;

				controller.enqueue(this.#text_encoder.encode(endpoint_event));
			},
			cancel: async () => {
				await this.#options.sessionManager.streams.delete(session_id);
				await this.#options.sessionManager.info.delete(session_id);
			},
		});

		return new Response(stream, {
			headers: {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-cache',
				Connection: 'keep-alive',
				'mcp-session-id': session_id,
			},
			status: 200,
		});
	}

	/**
	 * @param {string} session_id
	 * @param {Request} request
	 * @param {AuthInfo | null} auth_info
	 * @param {TCustom} [ctx]
	 */
	async #handle_post(session_id, request, auth_info, ctx) {
		// Check Content-Type header
		const content_type = request.headers.get('content-type');
		if (!is_json_content_type(content_type)) {
			return new Response(
				JSON.stringify({
					jsonrpc: '2.0',
					error: {
						code: -32600,
						message: 'Invalid Request',
						data: 'Content-Type must be application/json',
					},
				}),
				{
					status: 415,
					headers: {
						'Content-Type': 'application/json',
						'mcp-session-id': session_id,
					},
				},
			);
		}

		try {
			const max_body_size = this.#options.maxRequestBodySize;
			// read from a clone so the caller can still consume the original body
			const text = await read_body_with_limit(
				request.clone(),
				max_body_size,
			);
			if (text === null) {
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						error: {
							code: -32600,
							message: 'Payload Too Large',
							data: `Request body exceeds maxRequestBodySize (${max_body_size} bytes)`,
						},
						id: null,
					}),
					{
						status: 413,
						headers: {
							'Content-Type': 'application/json',
							'mcp-session-id': session_id,
						},
					},
				);
			}
			const body = JSON.parse(text);

			const messages = Array.isArray(body) ? body : [body];
			const init_message = messages.find(
				(/** @type {any} */ m) => m.method === 'initialize',
			);

			const client_capabilities = init_message
				? init_message.params?.capabilities
				: await this.#options.sessionManager.info
						.getClientCapabilities(session_id)
						.catch(() => undefined);
			const client_info = init_message
				? init_message.params?.clientInfo
				: await this.#options.sessionManager.info
						.getClientInfo(session_id)
						.catch(() => undefined);
			const log_level = init_message
				? undefined
				: await this.#options.sessionManager.info
						.getLogLevel(session_id)
						.catch(() => undefined);

			const response = await this.#session_id_storage.run(
				session_id,
				() =>
					this.#server.receive(body, {
						sessionId: session_id,
						auth: auth_info ?? undefined,
						sessionInfo: {
							clientCapabilities: client_capabilities,
							clientInfo: client_info,
							logLevel: log_level,
						},
						custom: ctx,
					}),
			);

			const controller =
				await this.#options.sessionManager.streams.has(session_id);

			if (!controller) {
				return new Response('SSE connection not established', {
					status: 500,
					headers: {
						'Content-Type': 'application/json',
						'mcp-session-id': session_id,
					},
				});
			}

			if (response != null) {
				await this.#options.sessionManager.streams.send(
					[session_id],
					`event: message\ndata: ${JSON.stringify(response)}\n\n`,
				);
			}

			// Return JSON response for requests
			return new Response(null, {
				status: 202,
				headers: {
					'Content-Type': 'application/json',
					'mcp-session-id': session_id,
				},
			});
		} catch (error) {
			// Handle JSON parsing errors
			return new Response(`${error}`, {
				status: 400,
				headers: {
					'Content-Type': 'application/json',
					'mcp-session-id': session_id,
				},
			});
		}
	}

	/**
	 * @param {string} session_id
	 */
	async #handle_delete(session_id) {
		await this.#options.sessionManager.streams.delete(session_id);
		await this.#options.sessionManager.info.delete(session_id);

		return new Response(null, {
			status: 200,
			headers: {
				'mcp-session-id': session_id,
			},
		});
	}

	/**
	 * @param {string} method
	 */
	#handle_default(method) {
		return new Response(
			JSON.stringify({
				jsonrpc: '2.0',
				error: {
					code: -32601,
					message: 'Method not found',
					data: `HTTP method ${method} not supported`,
				},
			}),
			{
				status: 405,
				headers: {
					'Content-Type': 'application/json',
					Allow: 'GET, POST, DELETE, OPTIONS',
				},
			},
		);
	}

	/**
	 * @param {Request} request
	 * @param {TCustom} [ctx]
	 * @returns {Promise<Response | null>}
	 */
	async respond(request, ctx) {
		const url = new URL(request.url);
		const path_matches =
			this.#path === null ||
			(request.method === 'POST'
				? url.pathname === this.#endpoint
				: request.method === 'OPTIONS'
					? url.pathname === this.#path ||
						url.pathname === this.#endpoint
					: url.pathname === this.#path);
		if (path_matches && !this.#allows_origin(request)) {
			return new Response('Forbidden origin', { status: 403 });
		}

		/**
		 * @type {AuthInfo | null}
		 */
		let auth_info = null;

		// Check if OAuth helper should handle this request
		if (this.#oauth) {
			try {
				const response = await this.#oauth.respond(request);
				if (response) {
					return response;
				}
			} catch (error) {
				return new Response(
					JSON.stringify({
						error: 'server_error',
						error_description: /** @type {Error} */ (error).message,
					}),
					{
						status: 500,
						headers: { 'Content-Type': 'application/json' },
					},
				);
			}
			auth_info = await this.#oauth.verify(request);
		}

		// Check if the request path matches the configured SSE path
		if (!path_matches) {
			return null;
		}

		const method = request.method;
		const session_id =
			url.searchParams.get('session_id') ||
			request.headers.get('mcp-session-id') ||
			this.#options.getSessionId();

		/**
		 * @type {Response | null}
		 */
		let response = null;

		// Handle OPTIONS request - preflight CORS
		if (method === 'OPTIONS') {
			response = new Response(null, {
				status: 204,
				headers: {
					'Content-Type': 'application/json',
				},
			});
		}
		// Handle DELETE request - disconnect session
		else if (method === 'DELETE') {
			response = await this.#handle_delete(session_id);
		}
		// Handle GET request - establish SSE connection
		else if (method === 'GET') {
			response = await this.#handle_get(session_id);
		}
		// Handle POST request - process message
		else if (method === 'POST') {
			response = await this.#handle_post(
				session_id,
				request,
				auth_info,
				ctx,
			);
		}
		// Method not supported
		else {
			response = this.#handle_default(method);
		}

		// Apply CORS headers if we have a response
		if (response) {
			this.#apply_cors_headers(response, request);
		}

		return response;
	}

	/**
	 * Close all active sessions
	 */
	close() {}
}
