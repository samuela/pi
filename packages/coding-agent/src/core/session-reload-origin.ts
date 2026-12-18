import type { ReloadOrigin } from "./extensions/types.ts";

export type InteractiveReloadOrigin = Exclude<ReloadOrigin, "unknown">;

// Track the exact options object created by the TUI, without inspecting SDK callers' options.
const reloadOrigins = new WeakMap<object, InteractiveReloadOrigin>();

export function createInteractiveReloadOptions(
	origin: InteractiveReloadOrigin,
	beforeSessionStart: () => void,
): { beforeSessionStart: () => void } {
	const options = { beforeSessionStart };
	reloadOrigins.set(options, origin);
	return options;
}

export function getReloadOrigin(options?: object): ReloadOrigin {
	return options === undefined ? "unknown" : (reloadOrigins.get(options) ?? "unknown");
}
