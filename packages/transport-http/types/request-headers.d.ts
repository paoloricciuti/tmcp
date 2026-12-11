/**
 * Validate the standard headers mirrored from a per-request JSON-RPC
 * request or notification.
 * @param [mcp_name_header] Value `Mcp-Name` must match for methods that are not in core, or `undefined` when the method doesn't use it
 */
export function validate_request_headers(headers: Headers, message: Record<string, any>, mcp_name_header?: (method: string, params: unknown) => string | undefined): void;
/**
 * Validate recognized `Mcp-Param-*` headers against the annotated
 * properties of a JSON Schema (a tool `inputSchema`, or one returned by a
 * plugin method's `mcpParamHeaders`).
 */
export function validate_parameter_headers(headers: Headers, input_schema: Record<string, unknown>, args: Record<string, unknown>): void;
export type ParameterHeader = {
    name: string;
    path: string[];
    type: "string" | "boolean" | "integer";
};
//# sourceMappingURL=request-headers.d.ts.map