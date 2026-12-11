/**
 * Define a plugin that extends an `McpServer` with new methods, capabilities,
 * and hooks. Pass the result to the `plugins` server option.
 *
 * @example
 * const telemetry = (tracer) =>
 * 	definePlugin({
 * 		name: 'dev.example/telemetry',
 * 		setup(api) {
 * 			api.handle(async (req, next) => {
 * 				const span = tracer.startSpan(req.method);
 * 				try {
 * 					return await next();
 * 				} finally {
 * 					span.end();
 * 				}
 * 			});
 * 		},
 * 	});
 */
export function definePlugin<TCustom extends Record<string, unknown> | undefined = any>(plugin: Plugin<TCustom>): Plugin<TCustom>;
import type { Plugin } from "tmcp";
//# sourceMappingURL=plugin.d.ts.map