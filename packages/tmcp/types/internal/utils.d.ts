export function event<Key extends keyof McpEvents>(type: Key, detail: Parameters<McpEvents[Key]>[0]): CustomEvent<Parameters<McpEvents[Key]>[0]>;
export function assert_extension_id(extension_id: string, plugin_name: string): void;
export function extension_required_error(extension_id: string): import("../validation/index.js").McpError;
export function is_plain_object(value: unknown): value is Record<string, unknown>;
/**
 * Deep merge two capability objects into a new object. Nested objects are
 * merged; every other value from `source` replaces the one in `target`.
 */
export function merge_capabilities(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown>;
/**
 * Encode a cursor for pagination
 */
export function encode_cursor(offset: number): Promise<string>;
/**
 * Decode a cursor from pagination
 */
export function decode_cursor(cursor: string): Promise<number>;
export function safe_enabled(enabled: () => boolean | Promise<boolean>): Promise<boolean>;
import type { McpEvents } from "./internal.js";
//# sourceMappingURL=utils.d.ts.map