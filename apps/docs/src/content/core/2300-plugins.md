---
title: Plugins
description: Extend the server with new methods, capabilities, and hooks.
section: Core
---

<script>
	import { Callout } from "@svecodocs/kit";
</script>

Plugins let you extend `McpServer` without changing tmcp itself. A plugin can add new JSON-RPC methods, advertise [MCP extensions](https://modelcontextprotocol.io/extensions/overview), and run code around requests, tools, prompts, resources, input requests, and notifications.

## Registering plugins

Create a plugin with `definePlugin` and pass it to the `plugins` option. Plugins can only be registered when the server is created.

```ts
import { McpServer } from 'tmcp';
import { definePlugin } from 'tmcp/plugin';

const telemetry = (tracer) =>
	definePlugin({
		name: 'com.example/telemetry',
		setup(api) {
			api.handle(async (request, next) => {
				const span = tracer.startSpan(request.method);
				try {
					return await next();
				} finally {
					span.end();
				}
			});
		},
	});

const server = new McpServer(
	{ name: 'my-server', version: '1.0.0' },
	{
		adapter,
		capabilities: { tools: {} },
		plugins: [telemetry(tracer)],
	},
);
```

A plugin has these fields:

- `name`: a unique name. A reverse-DNS name such as `com.example/telemetry` is recommended. Duplicate names throw.
- `setup(api)`: called once, when the server is created. Register methods and hooks here; calling them later throws. `setup` must be synchronous: returning a promise throws.
- `enforce` (optional): `'pre'` runs the plugin before the others and `'post'` after them. Plugins keep their array order within each group.
- `capabilities` (optional): capabilities and extensions to advertise, as an object or a function that receives `ctx`. See [Capabilities](#capabilities).

Plugins run `setup` in order, and the middleware of the first plugin is the outermost.

## Adding methods

`api.method(name, handler, options)` adds a JSON-RPC method, and `api.notification(name, handler, options)` adds a notification handler. The handler receives the params and `{ id, method, ctx }`.

```ts
api.method('tasks/get', ({ taskId }) => store.get(taskId), {
	requires: 'io.modelcontextprotocol/tasks',
	mcpNameHeader: (params) => params.taskId,
});
```

Plugins can't replace core methods such as `tools/call`. Use the hooks below to change how they behave.

| Option            | Default | Description                                                                                                                                                                                                                               |
| ----------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session`         | `true`  | Allow the method on session-negotiated requests.                                                                                                                                                                                          |
| `stateless`       | `true`  | Allow the method on per-request (stateless) requests.                                                                                                                                                                                     |
| `requires`        |         | Extension id the client must declare. Otherwise tmcp answers with `-32021` before running any middleware.                                                                                                                                 |
| `cache`           | `false` | Add `ttlMs` and `cacheScope` to per-request results. The values come from the server `cache` option.                                                                                                                                      |
| `inputRequests`   | `false` | Let `elicitation()` and `message()` end a per-request call with an `InputRequiredResult`. The handler runs again from the top on every retry. Without it, `inputResponses` and `requestState` are passed to the handler as normal params. |
| `mcpNameHeader`   |         | Returns the value the `Mcp-Name` HTTP header must match.                                                                                                                                                                                  |
| `mcpParamHeaders` |         | Returns `{ inputSchema, arguments }` (or a promise of it). The `x-mcp-header` annotations in `inputSchema` declare the `Mcp-Param-*` HTTP headers, and their values must match `arguments`. Return `undefined` when the request has none. |

The HTTP transport checks `mcpNameHeader` and `mcpParamHeaders` on per-request calls before running the method, and rejects a mismatch with HTTP 400 and `-32020`. For example, a method whose arguments follow a schema with `x-mcp-header` annotations, like the events extension's `events/poll`. `api.toJsonSchema()` converts the schema with the server `adapter`:

```ts
api.method('events/poll', poll, {
	mcpNameHeader: (params) => params.name,
	mcpParamHeaders: async (params) => {
		const event = await registry.get(params.name);
		return event
			? {
					inputSchema: await api.toJsonSchema(event.schema),
					arguments: params.arguments ?? {},
				}
			: undefined;
	},
});
```

## Capabilities

The `capabilities` field of a plugin is merged into the capabilities sent by `initialize` and `server/discover`. It can be an object, or a function of `ctx` that returns one. During `initialize`, `ctx.sessionInfo` describes the initializing client.

Advertise [MCP extensions](https://modelcontextprotocol.io/extensions/overview) under `extensions`, keyed by an id in the `{vendor-prefix}/{name}` format. In an object, an invalid id throws.

Plugins can't set the core `tools`, `prompts`, `resources`, and `logging` capabilities, because they enable core features: those come only from the server `capabilities` option. Passing them in an object throws, and a function's values for them are ignored.

```ts
definePlugin({
	name: 'com.example/feature',
	// advertise the newer version only to clients known to support it
	capabilities: (ctx) => ({
		extensions: {
			'com.example/feature': {
				version:
					ctx.sessionInfo?.clientInfo?.name === 'my-client' ? 2 : 1,
			},
		},
	}),
	setup(api) {
		// ...
	},
});
```

## Hooks

### `handle`

Middleware around every method handler. Call `next()` to run the handler, or `next(params)` to change its params. Return a value without calling `next()` to answer the request yourself. Use `{ methods: [...] }` to limit the middleware to some methods.

```ts
api.handle(
	async (request, next) => {
		if (await limiter.isLimited(request.ctx.sessionId)) {
			throw new McpError(-32000, 'Too many requests');
		}
		return next();
	},
	{ methods: ['tools/call'] },
);
```

<Callout type="warning">

When the server has no open session, `elicitation()` and `message()` stop the handler with a private error and tmcp asks the client to retry. Middleware that catches errors must rethrow it. Use `isInputRequired(error)` to detect it. If a middleware swallows it, the error message names the plugin.

</Callout>

### `wrap`

Middleware around the execution of a tool, prompt, or resource. It runs after the registration is found and its input is validated, so "not found" and invalid arguments don't reach it. The middleware receives the `registration` (the object passed to `server.tool()` and the others), the validated `input`, and `ctx`.

`next()` accepts two overrides:

- `input`: replace the input passed to the handler.
- `signal`: run the handler with this value as `server.ctx.signal`. Use it when the handler keeps running after the response has been sent.

```ts
api.wrap('tool', async ({ registration }, next) => {
	if (!registration.taskSupport) return next();
	const task = await store.create();
	// keep running after the response has been sent
	next({ signal: task.signal }).then(
		(result) => store.complete(task.id, result),
		(error) => store.fail(task.id, error),
	);
	return { resultType: 'task', taskId: task.id };
});
```

<Callout type="note">

Only tmcp can return `resultType: 'input_required'`. A result with that value is turned into an error. Other values, like `'task'`, are kept.

</Callout>

### `list`

Change the entries of `tools/list`, `prompts/list`, `resources/list`, and `resources/templates/list` (`'tool'`, `'prompt'`, `'resource'`, and `'template'`). Return `null` to hide an entry. Transforms run before pagination, so hidden entries don't leave gaps in pages.

```ts
declare module 'tmcp' {
	interface ToolExtensions {
		ui?: { resourceUri: string; appOnly?: boolean };
	}
}

api.list('tool', (entry, tool, ctx) => {
	if (!tool.ui) return entry;
	if (tool.ui.appOnly && !api.clientSupports('io.modelcontextprotocol/ui')) {
		return null;
	}
	return {
		...entry,
		_meta: { ...entry._meta, ui: { resourceUri: tool.ui.resourceUri } },
	};
});
```

See [Typing custom fields](#typing-custom-fields) for how plugins declare fields like `ui`.

### `input`

Middleware around `elicitation()` and `message()`. It receives `{ method, params, key }`. Call `next()` to use the default behavior, or return the client's answer yourself; tmcp validates it like any other answer.

The hook runs after tmcp checks the client capabilities, but before the check that limits per-request input to the methods that support it: `tools/call`, `prompts/get`, `resources/read`, and plugin methods registered with `inputRequests: true`. This lets a plugin answer input requests in other places, such as a task running in the background.

```ts
api.input((request, next) => {
	const task = current_task.get();
	return task ? store.awaitInput(task.id, request) : next();
});
```

### `outgoing`

Middleware around outgoing notifications, such as progress, log messages, and list changes. It receives `{ method, params, broadcast }`. Change `params` before calling `next()`, or skip `next()` to drop the notification. Notifications are fire-and-forget: if the middleware returns a promise, tmcp doesn't wait for it and ignores its rejection.

```ts
api.outgoing((message, next) => {
	if (current_task.get() && message.method === 'notifications/progress') {
		return;
	}
	next();
});
```

### `subscriptions`

Add a key to the `notifications` filter of `subscriptions/listen`. `accept` validates and reduces the requested value; the result is stored on the subscription and sent back in the acknowledgement. Return `undefined` to ignore the key. `matches` decides whether a notification belongs on the stream; it also receives core notifications that the core filters didn't select.

```ts
api.subscriptions({
	key: 'taskIds',
	accept: (ids, ctx) =>
		Array.isArray(ids)
			? ids.filter((id) => store.canAccess(id, ctx))
			: undefined,
	matches: (ids, notification) =>
		notification.method === 'notifications/tasks' &&
		ids.includes(notification.params.taskId),
});
```

Subscription managers use the `matches` callback that tmcp passes to `create()`. If you write your own manager, call `callbacks.matches(notification)` when it exists.

## Helpers

- `api.server`: the `McpServer` instance.
- `api.notify(method, params)`: send a notification to the client of the current request.
- `api.broadcast(method, params, { subscriptionOnly })`: send a notification to every client and subscription stream.
- `api.clientSupports(id)`: whether the client of the current request declared the extension.
- `api.requireExtension(id)`: throw `-32021` unless the client declared the extension.
- `api.toJsonSchema(schema)`: convert a schema to JSON Schema with the server `adapter`, for example to list the input schema of a new primitive. Rejects when the server has no adapter.
- `api.local()`: a value bound to the current async context, with `get()` and `run(value, fn)`.

## Typing custom fields

Plugins can add fields to tools, prompts, resources, and templates with declaration merging. tmcp stores the options object as given, so hooks receive these fields on `registration`.

```ts
declare module 'tmcp' {
	interface ToolExtensions {
		taskSupport?: 'optional' | 'required';
	}
}

server.tool(
	{ name: 'render', description: 'Render a video', taskSupport: 'optional' },
	async () => {
		// ...
	},
);
```

The same works for `PromptExtensions`, `ResourceExtensions`, and `TemplateExtensions`.
