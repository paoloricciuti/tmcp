/**
 * @import SqidsType from "sqids";
 * @import {McpEvents} from "./internal.js"
 */
import { missing_required_client_capability_error } from '../validation/index.js';

/**
 *	@template {keyof McpEvents} Key
 * @param {Key} type
 * @param {Parameters<McpEvents[Key]>[0]} detail
 * @returns
 */
export function event(type, detail) {
	return new CustomEvent(type, { detail });
}

/**
 * Same rules as `_meta` key prefixes, with a mandatory prefix: dot-separated
 * labels that start with a letter and end with a letter or digit, then `/`
 * and a name that starts and ends with a letter or digit.
 */
const EXTENSION_ID =
	/^[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z](?:[a-z0-9-]*[a-z0-9])?)*\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;

/**
 * @param {string} extension_id
 * @param {string} plugin_name
 */
export function assert_extension_id(extension_id, plugin_name) {
	if (typeof extension_id !== 'string' || !EXTENSION_ID.test(extension_id)) {
		throw new TypeError(
			`Plugin "${plugin_name}" uses an invalid extension id ${JSON.stringify(extension_id)}: expected the "{vendor-prefix}/{name}" format, e.g. "com.example/my-extension"`,
		);
	}
}

/**
 * @param {string} extension_id
 */
export function extension_required_error(extension_id) {
	return missing_required_client_capability_error({
		extensions: { [extension_id]: {} },
	});
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function is_plain_object(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Deep merge two capability objects into a new object. Nested objects are
 * merged; every other value from `source` replaces the one in `target`.
 * @param {Record<string, unknown>} target
 * @param {Record<string, unknown>} source
 * @returns {Record<string, unknown>}
 */
export function merge_capabilities(target, source) {
	/** @type {Record<string, unknown>} */
	const merged = { ...target };
	for (const [key, value] of Object.entries(source)) {
		const current = merged[key];
		merged[key] =
			is_plain_object(current) && is_plain_object(value)
				? merge_capabilities(current, value)
				: value;
	}
	return merged;
}

/**
 * @type {SqidsType | undefined}
 */
let Sqids;

async function get_sqids() {
	if (!Sqids) {
		Sqids = new (await import('sqids')).default();
	}
	return Sqids;
}

/**
 * Encode a cursor for pagination
 * @param {number} offset
 */
export async function encode_cursor(offset) {
	return (await get_sqids()).encode([offset]);
}

/**
 * Decode a cursor from pagination
 * @param {string} cursor
 */
export async function decode_cursor(cursor) {
	const [decoded] = (await get_sqids()).decode(cursor);
	return decoded;
}

/**
 * @param {()=>boolean | Promise<boolean>} enabled
 */
export async function safe_enabled(enabled) {
	try {
		return await enabled();
	} catch {
		return false;
	}
}
