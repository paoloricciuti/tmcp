/**
 * @import { Plugin } from "tmcp";
 */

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
 * @template {Record<string, unknown> | undefined} [TCustom=any]
 * @param {Plugin<TCustom>} plugin
 * @returns {Plugin<TCustom>}
 */
export function definePlugin(plugin) {
	return plugin;
}
