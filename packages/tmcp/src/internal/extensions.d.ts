/**
 * Extra fields accepted by `server.tool()` and `defineTool()`. Plugins add
 * their own fields with declaration merging:
 *
 * ```ts
 * declare module 'tmcp' {
 * 	interface ToolExtensions {
 * 		taskSupport?: 'optional' | 'required';
 * 	}
 * }
 * ```
 *
 * The server stores the options object as given, so plugin hooks receive
 * these fields on the `registration` object.
 */
export interface ToolExtensions {}

/**
 * Extra fields accepted by `server.prompt()` and `definePrompt()`. See
 * `ToolExtensions` for how plugins extend it.
 */
export interface PromptExtensions {}

/**
 * Extra fields accepted by `server.resource()` and `defineResource()`. See
 * `ToolExtensions` for how plugins extend it.
 */
export interface ResourceExtensions {}

/**
 * Extra fields accepted by `server.template()` and `defineTemplate()`. See
 * `ToolExtensions` for how plugins extend it.
 */
export interface TemplateExtensions {}
