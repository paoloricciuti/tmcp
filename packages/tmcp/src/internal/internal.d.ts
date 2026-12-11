import { StandardSchemaV1 } from '@standard-schema/spec';
import { JSONRPCRequest } from 'json-rpc-2.0';
import type { JSONSchema7 } from 'json-schema';
import { JsonSchemaAdapter } from '../adapter.js';
import {
	GetPromptResult,
	CallToolResult,
	ReadResourceResult,
	CompleteResult,
	InitializeRequestParams,
	Resource,
	ServerCapabilities,
	LoggingLevel,
	ToolAnnotations,
	Icons,
	McpError,
	SubscriptionFilter,
	RequestId,
	DiscoverRequestParams,
	CreateMessageRequestParams,
	ListToolsResult,
	ListPromptsResult,
	ListResourceTemplatesResult,
} from '../validation/index.js';
import { ExtractURITemplateVariables } from './uri-template.js';
import {
	ToolExtensions,
	PromptExtensions,
	ResourceExtensions,
	TemplateExtensions,
} from './extensions.js';
import type { ChangedArgs, McpServer, Context } from '../index.js';

// Global, as they were with the previous bundled declarations: the
// declarations of already published libraries reference them by name.
declare global {
	const created_tool: unique symbol;
	const created_prompt: unique symbol;
	const created_resource: unique symbol;
	const created_template: unique symbol;
}

export type AllSame<T, U> = [T] extends [U] ? true : false;

/** @internal Work data used only while one request is running. */
export type MrtrState = {
	input_responses: Record<string, unknown> | undefined;
	incoming_state: unknown;
	ordinal: number;
	used_keys: Set<string>;
	pending: Map<
		string,
		Promise<{ method: string; params: Record<string, unknown> }>
	>;
	consumed_responses: Map<string, unknown>;
	outgoing_state: unknown;
	registration:
		| { kind: string; name: string; replayable: boolean }
		| undefined;
	input_error: McpError | undefined;
	signal: Error;
	signal_at_boundary: boolean;
	/** Name of the plugin whose middleware swallowed the input-required signal. */
	swallowed_by: string | undefined;
};

export type SubscriptionOrigin = string;

export type Subscription = {
	id: RequestId;
	origin: SubscriptionOrigin;
	filters: SubscriptionFilter;
};

export type SubscriptionCallbacks = {
	acknowledge: () => void | Promise<void>;
	send: (notification: JSONRPCRequest) => void | Promise<void>;
	close: (reason: 'closed' | 'cancelled') => void | Promise<void>;
	/**
	 * Whether a notification belongs on this subscription stream. It combines
	 * the core filters with filters registered by plugins. Managers should use
	 * it when present instead of matching the filters themselves.
	 */
	matches?: (notification: JSONRPCRequest) => boolean;
};

export type SubscriptionManager = {
	create(
		subscription: Subscription,
		callbacks: SubscriptionCallbacks,
	): boolean | Promise<boolean>;
	send(notification: JSONRPCRequest): void | Promise<void>;
	close(
		id: RequestId,
		origin: SubscriptionOrigin,
		reason: 'closed' | 'cancelled',
	): boolean | Promise<boolean>;
	closeAll(
		origin?: SubscriptionOrigin,
		reason?: 'closed' | 'cancelled',
	): void | Promise<void>;
};

export type Replayable = {
	/**
	 * Allow tmcp to run this handler again after asking the client for input.
	 *
	 * For standalone requests, the server cannot pause and wait for the client.
	 * It returns the questions to the client, which then retries the original
	 * request with the answers. The handler starts again FROM THE TOP on every
	 * retry. This means work done before an input call, such as database writes,
	 * emails, or payments, may happen more than once. Set `replayable: true`
	 * only when that work is safe to repeat or is delayed until all answers are
	 * available.
	 *
	 * Without this flag, tmcp returns an error rather than risk repeating work.
	 * This is a tmcp safety check, not an MCP requirement. Requests using an
	 * open client session are unaffected because their handlers do not restart.
	 */
	replayable?: boolean;
};

export type PromptOptions<
	TSchema extends StandardSchemaV1 | undefined = undefined,
> = {
	name: string;
	description: string;
	title?: string;
	enabled?: () => boolean | Promise<boolean>;
	schema?: StandardSchemaV1.InferInput<
		TSchema extends undefined ? never : TSchema
	> extends Record<string, unknown>
		? TSchema
		: never;
	complete?: NoInfer<
		TSchema extends undefined
			? never
			: Partial<
					Record<
						keyof StandardSchemaV1.InferInput<
							TSchema extends undefined ? never : TSchema
						>,
						Completion
					>
				>
	>;
} & PromptExtensions &
	Icons &
	Replayable;

export type ToolOptions<
	TSchema extends StandardSchemaV1 | undefined = undefined,
	TOutputSchema extends StandardSchemaV1 | undefined = undefined,
> = {
	name: string;
	_meta?: Record<string, any>;
	description: string;
	title?: string;
	enabled?: () => boolean | Promise<boolean>;
	schema?: StandardSchemaV1.InferInput<
		TSchema extends undefined ? never : TSchema
	> extends Record<string, unknown>
		? TSchema
		: never;
	outputSchema?: StandardSchemaV1.InferOutput<
		TOutputSchema extends undefined ? never : TOutputSchema
	> extends Record<string, unknown>
		? TOutputSchema
		: never;
	annotations?: ToolAnnotations;
} & ToolExtensions &
	Icons &
	Replayable;

export type ResourceOptions = {
	name: string;
	description: string;
	title?: string;
	uri: string;
	mimeType?: string;
	enabled?: () => boolean | Promise<boolean>;
} & ResourceExtensions &
	Icons &
	Replayable;

export type TemplateOptions<
	TUri extends string = string,
	TVariables extends string = ExtractURITemplateVariables<TUri>,
> = {
	name: string;
	description: string;
	title?: string;
	mimeType?: string;
	enabled?: () => boolean | Promise<boolean>;
	uri: TUri;
	complete?: NoInfer<
		TVariables extends never
			? never
			: Partial<Record<TVariables, Completion>>
	>;
	list?: () => Promise<Array<Resource>> | Array<Resource>;
} & TemplateExtensions &
	Icons &
	Replayable;

export type Tool<
	TSchema extends StandardSchemaV1 = StandardSchemaV1<any>,
	TOutputSchema extends StandardSchemaV1 = StandardSchemaV1<any>,
> = ToolOptions<TSchema, TOutputSchema> & {
	execute: (
		input?: StandardSchemaV1.InferInput<TSchema>,
	) => Promise<CallToolResult<any>> | CallToolResult<any>;
};

export type Completion = (
	query: string,
	context: { arguments: Record<string, string> },
) => CompleteResult | Promise<CompleteResult>;

export type Prompt<TSchema extends StandardSchemaV1 = StandardSchemaV1<any>> =
	PromptOptions<TSchema> & {
		execute: (
			input?: StandardSchemaV1.InferInput<TSchema>,
		) => Promise<GetPromptResult> | GetPromptResult;
	};

export type StoredResource =
	| (TemplateOptions<string, string> & {
			template: true;
			list_resources?: () => Promise<Array<Resource>> | Array<Resource>;
			execute: (
				uri: string,
				params: Record<string, string | string[]>,
			) => Promise<ReadResourceResult> | ReadResourceResult;
	  })
	| (ResourceOptions & {
			template: false;
			execute: (
				uri: string,
			) => Promise<ReadResourceResult> | ReadResourceResult;
	  });

export type CachePolicy = {
	/**
	 * Time-to-live in milliseconds for cacheable results (>= 0). Defaults to 0 (no caching).
	 */
	ttlMs?: number;
	/**
	 * Cache scope for cacheable results. Defaults to 'private'. `public` must be
	 * explicitly opted into: `enabled` callbacks, auth context, and dynamic
	 * resource/template listings can make otherwise identical lists user-specific.
	 */
	cacheScope?: 'public' | 'private';
};

export type ServerOptions<TSchema extends StandardSchemaV1 | undefined> = {
	capabilities?: ServerCapabilities;
	instructions?: string;
	adapter: JsonSchemaAdapter<NonNullable<TSchema>> | undefined;
	pagination?: {
		tools?: { size?: number };
		resources?: { size?: number };
		prompts?: { size?: number };
	};
	logging?: {
		default: LoggingLevel;
	};
	/**
	 * Cache policy for per-request protocol cacheable results
	 * (`server/discover`, `tools/list`, `prompts/list`, `resources/list`,
	 * `resources/read`, `resources/templates/list`). Defaults to
	 * `{ ttlMs: 0, cacheScope: 'private' }`. Per-method overrides win over
	 * the top-level defaults.
	 */
	cache?: CachePolicy & {
		methods?: Record<string, CachePolicy>;
	};
	/**
	 * Convert tmcp's retry data to text before sending it to the client, and
	 * restore that data when the client retries the request. The value includes
	 * data saved by the handler and validated answers needed to restart it from
	 * the beginning. Treat the value passed to `encode` as tmcp-owned data; its
	 * internal shape may grow in future protocol versions.
	 *
	 * SECURITY: the default uses plain JSON, so the client can read, change, or
	 * replace the saved data. Do not store secrets in it or use it to make
	 * authorization decisions. Use a protected converter if the server must
	 * detect changes. That converter should also tie the data to the current
	 * user, the original request, and a short expiry time.
	 *
	 * tmcp limits the text length before calling `decode`. `decode` may be
	 * asynchronous. Custom converters should also limit the restored value if
	 * needed, because tmcp cannot measure every application-specific value.
	 */
	requestStateCodec?: {
		encode: (state: unknown) => string | Promise<string>;
		decode: (encoded: string) => unknown | Promise<unknown>;
	};
	/**
	 * Plugins that extend the server with new methods, capabilities, and
	 * hooks. Their `setup` functions run once, at construction, in array
	 * order (`enforce: 'pre'` plugins first and `enforce: 'post'` plugins
	 * last). The middleware of the first plugin is the outermost.
	 */
	plugins?: Array<Plugin<any>>;
};


type SubscriptionsKeysObj = {
	[K in keyof ChangedArgs as ChangedArgs[K]['length'] extends 0
		? 'without_args'
		: 'with_args']: K;
};

export type SubscriptionsKeys = SubscriptionsKeysObj['with_args'];

export type McpEvents = {
	send: (message: {
		request: JSONRPCRequest;
		subscriptionId?: RequestId;
		subscriptionOrigin?: SubscriptionOrigin;
	}) => void;
	broadcast: (message: {
		request: JSONRPCRequest;
		subscriptionOnly?: boolean;
	}) => void;
	initialize: (initialize_request: InitializeRequestParams) => void;
	discover: (discover_request: DiscoverRequestParams) => void;
	subscription: (subscriptions_request: {
		uri: string;
		action?: 'add' | 'remove';
	}) => void;
	loglevelchange: (change: { level: LoggingLevel }) => void;
};

/**
 * Options for a method or notification registered by a plugin.
 */
export type MethodOptions<TParams = any> = {
	/** Allowed on session-negotiated requests. Defaults to `true`. */
	session?: boolean;
	/** Allowed on per-request (stateless) requests. Defaults to `true`. */
	stateless?: boolean;
	/**
	 * Extension id the client must declare in its capabilities. When it does
	 * not, core answers with `-32021` before running any middleware.
	 */
	requires?: string;
	/**
	 * Mark per-request results as cacheable. The `ttlMs` and `cacheScope`
	 * values still come from the server `cache` option.
	 */
	cache?: boolean;
	/**
	 * Allow `elicitation()`/`message()` to end a per-request call with an
	 * `InputRequiredResult` and accept `inputResponses`/`requestState`. The
	 * handler runs again from the top on every retry. Without it, core leaves
	 * `inputResponses` and `requestState` in the params for the handler.
	 */
	inputRequests?: boolean;
	/** Value the `Mcp-Name` HTTP header must match. */
	mcpNameHeader?: (params: TParams) => string | undefined;
	/**
	 * The JSON Schema whose `x-mcp-header` annotations declare the
	 * `Mcp-Param-*` HTTP headers of the request, and the arguments those
	 * headers must match. Return `undefined` when the request has none.
	 */
	mcpParamHeaders?: (
		params: TParams,
	) => McpParamHeaders | undefined | Promise<McpParamHeaders | undefined>;
};

/**
 * A JSON Schema with `x-mcp-header` annotations and the arguments the
 * `Mcp-Param-*` HTTP headers must match.
 */
export type McpParamHeaders = {
	/** For example the result of `api.toJsonSchema()`. */
	inputSchema: JSONSchema7 | Record<string, unknown>;
	arguments: Record<string, unknown>;
};

/** @internal How the server treats a registered method. */
export type MethodMeta = {
	session: boolean;
	stateless: boolean;
	cache: boolean;
	input_requests: boolean;
	requires?: string;
	mcp_name_header?: (params: any) => string | undefined;
	mcp_param_headers?: (
		params: any,
	) => McpParamHeaders | undefined | Promise<McpParamHeaders | undefined>;
	/** Name of the plugin that registered the method; absent for core methods. */
	plugin?: string;
	/** Registered with `api.notification()`: messages with an `id` are rejected. */
	notification?: boolean;
};

export type PluginRequest<TCustom extends Record<string, unknown> | undefined> =
	{
		id: RequestId | undefined;
		method: string;
		ctx: Context<TCustom>;
	};

export type MethodHandler<
	TCustom extends Record<string, unknown> | undefined,
	TParams = any,
> = (params: TParams, request: PluginRequest<TCustom>) => unknown;

export type HandleMiddleware<
	TCustom extends Record<string, unknown> | undefined,
> = (
	request: PluginRequest<TCustom> & { params: any },
	next: (params?: any) => Promise<unknown>,
) => unknown;

export type WrapKind = 'tool' | 'prompt' | 'resource';

export type WrapRegistrations = {
	tool: Tool<any, any>;
	prompt: Prompt<any>;
	resource: StoredResource & { uri: string };
};

export type WrapInputs = {
	tool: any;
	prompt: any;
	resource: {
		uri: string;
		params: Record<string, string | string[]> | undefined;
	};
};

export type WrapMiddleware<
	TKind extends WrapKind,
	TCustom extends Record<string, unknown> | undefined,
> = (
	call: {
		registration: WrapRegistrations[TKind];
		input: WrapInputs[TKind];
		ctx: Context<TCustom>;
	},
	next: (overrides?: {
		/** Replace the input passed to the handler. */
		input?: WrapInputs[TKind];
		/**
		 * Run the handler with this signal as `server.ctx.signal`. Use it when
		 * the handler keeps running after the response has been sent.
		 */
		signal?: AbortSignal;
	}) => Promise<unknown>,
) => unknown;

export type ListKind = 'tool' | 'prompt' | 'resource' | 'template';

export type ListEntries = {
	tool: ListToolsResult['tools'][number];
	prompt: ListPromptsResult['prompts'][number];
	resource: Resource;
	template: ListResourceTemplatesResult['resourceTemplates'][number];
};

export type ListRegistrations = {
	tool: Tool<any, any>;
	prompt: Prompt<any>;
	resource: StoredResource & { uri: string };
	template: Extract<StoredResource, { template: true }> & { uri: string };
};

export type ListTransform<
	TKind extends ListKind,
	TCustom extends Record<string, unknown> | undefined,
> = (
	entry: ListEntries[TKind],
	registration: ListRegistrations[TKind],
	ctx: Context<TCustom>,
) => ListEntries[TKind] | null | Promise<ListEntries[TKind] | null>;

export type InputRequest =
	| {
			method: 'elicitation/create';
			params: Record<string, unknown>;
			key: string | undefined;
	  }
	| {
			method: 'sampling/createMessage';
			params: CreateMessageRequestParams;
			key: string | undefined;
	  };

export type InputMiddleware = (
	request: InputRequest,
	next: () => Promise<unknown>,
) => unknown;

export type OutgoingMessage = {
	method: string;
	params: Record<string, unknown> | undefined;
	/** `true` for notifications sent to every client, such as list changes. */
	broadcast: boolean;
};

export type OutgoingMiddleware = (
	message: OutgoingMessage,
	next: () => void,
) => void;

export type PluginSubscriptionFilter<
	TCustom extends Record<string, unknown> | undefined,
> = {
	/** Key inside the `subscriptions/listen` `notifications` params, e.g. `taskIds`. */
	key: string;
	/**
	 * Validate and reduce the requested value. The returned value is stored on
	 * the subscription and sent back in the acknowledgement; return
	 * `undefined` to ignore the key.
	 */
	accept(requested: unknown, ctx: Context<TCustom>): unknown;
	/**
	 * Whether a notification belongs on a stream that accepted `accepted`.
	 * Also called for core notifications that the core filters didn't select.
	 */
	matches(accepted: any, notification: JSONRPCRequest): boolean;
};

export type PluginLocal<T> = {
	get(): T | undefined;
	run<R>(value: T, fn: () => R): R;
};

export interface PluginApi<
	TCustom extends Record<string, unknown> | undefined = any,
> {
	server: McpServer<any, TCustom>;

	/** Add a new JSON-RPC method. Core methods cannot be replaced. */
	method<TParams = any>(
		name: string,
		handler: MethodHandler<TCustom, TParams>,
		options?: MethodOptions<TParams>,
	): void;
	/** Add a new JSON-RPC notification handler. */
	notification<TParams = any>(
		name: string,
		handler: (
			params: TParams,
			request: PluginRequest<TCustom>,
		) => void | Promise<void>,
		options?: Omit<MethodOptions<TParams>, 'cache' | 'inputRequests'>,
	): void;
	/** Add a filter key to `subscriptions/listen`. */
	subscriptions(filter: PluginSubscriptionFilter<TCustom>): void;

	/** Middleware around every method handler, or only the listed `methods`. */
	handle(
		middleware: HandleMiddleware<TCustom>,
		options?: { methods?: string[] },
	): void;
	/** Middleware around the execution of tools, prompts, or resources. */
	wrap<TKind extends WrapKind>(
		kind: TKind,
		middleware: WrapMiddleware<TKind, TCustom>,
	): void;
	/** Change list entries before pagination. Return `null` to hide an entry. */
	list<TKind extends ListKind>(
		kind: TKind,
		transform: ListTransform<TKind, TCustom>,
	): void;
	/**
	 * Middleware around `elicitation()` and `message()`. Return a value without
	 * calling `next()` to answer the request yourself; core validates it.
	 */
	input(middleware: InputMiddleware): void;
	/** Middleware around outgoing notifications. Skip `next()` to drop one. */
	outgoing(middleware: OutgoingMiddleware): void;

	/** Send a notification to the client of the current request. */
	notify(method: string, params?: Record<string, unknown>): void;
	/** Send a notification to every client and subscription stream. */
	broadcast(
		method: string,
		params?: Record<string, unknown>,
		options?: { subscriptionOnly?: boolean },
	): void;
	/** Whether the client of the current request declared this extension. */
	clientSupports(extension_id: string): boolean;
	/**
	 * Throw `-32021` with `data.requiredCapabilities.extensions[id]` unless
	 * the client of the current request declared this extension.
	 */
	requireExtension(extension_id: string): void;
	/**
	 * Convert a schema to JSON Schema with the server `adapter`, the same way
	 * tool and prompt schemas are converted. Rejects when the server has no
	 * adapter.
	 */
	toJsonSchema(schema: StandardSchemaV1): Promise<JSONSchema7>;
	/** A value bound to the current async context (`AsyncLocalStorage`). */
	local<T>(): PluginLocal<T>;
}

export type Plugin<TCustom extends Record<string, unknown> | undefined = any> =
	{
		/** Unique name; a reverse-DNS name is recommended. */
		name: string;
		/**
		 * Move the plugin before (`'pre'`) or after (`'post'`) the other
		 * plugins. Plugins keep their array order within each group.
		 */
		enforce?: 'pre' | 'post';
		/**
		 * Merged into both the `initialize` result and `server/discover`. Add
		 * MCP extensions under `extensions`, keyed by an id in the
		 * `{vendor-prefix}/{name}` format. A function receives the `ctx` of the
		 * request: during `initialize`, `ctx.sessionInfo` describes the
		 * initializing client. The core `tools`, `prompts`, `resources`, and
		 * `logging` capabilities only come from the server options: an object
		 * setting them throws, and a function's values for them are ignored.
		 */
		capabilities?:
			| (ServerCapabilities & {
					tools?: never;
					prompts?: never;
					resources?: never;
					logging?: never;
			  })
			| ((ctx: Context<TCustom>) => ServerCapabilities);
		setup(api: PluginApi<TCustom>): void;
	};
