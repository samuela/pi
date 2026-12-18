import { fauxAssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	MessageStartEvent,
	SendUserMessageOptions,
	UserMessageSubmissionStatus,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, getUserTexts, type Harness, type HarnessOptions } from "./harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

async function createExtensionHarness(options: HarnessOptions = {}, configure?: (pi: ExtensionAPI) => void) {
	const apis: ExtensionAPI[] = [];
	const factory = (pi: ExtensionAPI) => {
		apis.push(pi);
		configure?.(pi);
	};
	let extensions = await createTestExtensionsResult([factory]);
	const resourceLoader = createTestResourceLoader({ extensionsResult: extensions });
	resourceLoader.getExtensions = () => extensions;
	resourceLoader.reload = async () => {
		extensions = await createTestExtensionsResult([factory]);
	};
	const harness = await createHarness({ ...options, resourceLoader });
	harnesses.push(harness);
	return { ...harness, pi: apis[0] };
}

function startPausedRun(harness: Harness) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	harness.setResponses([
		async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("first reply");
		},
	]);
	const run = harness.session.prompt("start");
	return { started: started.promise, release: release.resolve, run };
}

function observeSubmission(
	pi: ExtensionAPI,
	content: Parameters<ExtensionAPI["sendUserMessage"]>[0],
	options?: Pick<SendUserMessageOptions, "expandPromptTemplates">,
) {
	const statuses: UserMessageSubmissionStatus[] = [];
	pi.sendUserMessage(content, {
		...options,
		deliverAs: "followUp",
		onSubmissionStatus: (status) => {
			statuses.push(status);
		},
	});
	return statuses;
}

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kvH0AAAAASUVORK5CYII=";

describe("pi.sendUserMessage follow-up submission status", () => {
	it("advertises the status version when the extension loads", async () => {
		await createExtensionHarness({}, (pi) => {
			expect(pi.userMessageSubmissionStatusVersion).toBe(1);
		});
	});

	// Covers the submission-correlation portion of #12333.
	it("correlates identical inputs to their own session entries or queue clear", async () => {
		let userMessagesStarted = 0;
		const harness = await createExtensionHarness({}, (pi) => {
			pi.on("input", (event) => {
				if (event.source === "extension") return { action: "transform", text: "transformed" };
			});
			pi.on("message_start", ({ message }) => {
				if (message.role === "user" && ++userMessagesStarted === 3) harness.session.clearQueue();
			});
		});
		harness.session.setFollowUpMode("one-at-a-time");
		const paused = startPausedRun(harness);
		await paused.started;
		harness.appendResponses([fauxAssistantMessage("second reply"), fauxAssistantMessage("third reply")]);
		const submissions = Array.from({ length: 3 }, () => observeSubmission(harness.pi, "identical"));
		try {
			await vi.waitFor(() =>
				expect(submissions).toEqual(
					Array.from({ length: 3 }, () => [{ kind: "queued", provenance: "transformed" }]),
				),
			);
		} finally {
			paused.release();
			await paused.run;
		}

		const entries = harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "message" && entry.message.role === "user");
		expect(getUserTexts(harness)).toEqual(["start", "transformed", "transformed"]);
		const [first, second, cleared] = submissions;
		for (const [statuses, entry] of [
			[first, entries[1]],
			[second, entries[2]],
		] as const) {
			expect(statuses).toEqual([
				{ kind: "queued", provenance: "transformed" },
				{ kind: "selected", provenance: "transformed" },
				{ kind: "picked_up", provenance: "transformed" },
				{ kind: "appended", provenance: "transformed", entryId: entry.id },
			]);
		}
		expect(entries[1].id).not.toBe(entries[2].id);
		expect(cleared).toEqual([
			{ kind: "queued", provenance: "transformed" },
			{ kind: "cleared", provenance: "transformed" },
		]);
	});

	it.each(["identity", "restored"] as const)(
		"tracks original and %s transforms separately for identical payloads submitted in the same tick",
		async (transform) => {
			let inputs = 0;
			const harness = await createExtensionHarness({}, (pi) => {
				pi.on("input", ({ source, text }) => {
					if (source === "extension" && ++inputs === 2) {
						return { action: "transform", text: transform === "identity" ? text : `changed ${text}` };
					}
				});
				pi.on("input", ({ text }) => {
					if (text.startsWith("changed ")) return { action: "transform", text: text.slice(8) };
				});
			});
			harness.session.setFollowUpMode("all");
			const paused = startPausedRun(harness);
			await paused.started;
			harness.appendResponses([fauxAssistantMessage("second reply")]);
			const original = observeSubmission(harness.pi, "identical");
			const transformed = observeSubmission(harness.pi, "identical");
			try {
				await vi.waitFor(() => {
					expect(original).toEqual([{ kind: "queued", provenance: "original" }]);
					expect(transformed).toEqual([{ kind: "queued", provenance: "transformed" }]);
				});
			} finally {
				paused.release();
				await paused.run;
			}
			const entries = harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "message" && entry.message.role === "user");
			expect(getUserTexts(harness)).toEqual(["start", "identical", "identical"]);
			for (const [statuses, provenance, entry] of [
				[original, "original", entries[1]],
				[transformed, "transformed", entries[2]],
			] as const) {
				expect(statuses).toEqual([
					{ kind: "queued", provenance },
					{ kind: "selected", provenance },
					{ kind: "picked_up", provenance },
					{ kind: "appended", provenance, entryId: entry.id },
				]);
			}
			expect(entries[1].id).not.toBe(entries[2].id);
		},
	);

	it.each(["input", "before_agent_start", "message_start", "message_end"] as const)(
		"keeps delivering when reading a %s field for provenance throws",
		async (event) => {
			const getter = {
				get: vi.fn(() => {
					throw new Error("provenance unavailable");
				}),
			};
			const harness = await createExtensionHarness({}, (pi) => {
				const unreadableMessage = (event: Pick<MessageStartEvent, "message">) => {
					Object.defineProperty(event, "message", getter);
				};
				if (event === "input") {
					pi.on(event, (event) => {
						Object.defineProperty(event, "text", getter);
					});
				} else if (event === "before_agent_start") {
					pi.on(event, (event) => {
						Object.defineProperty(event, "images", getter);
					});
				} else if (event === "message_start") pi.on(event, unreadableMessage);
				else pi.on(event, unreadableMessage);
			});
			const errors = vi.fn();
			await harness.session.bindExtensions({ onError: errors });
			harness.setResponses([fauxAssistantMessage("reply")]);
			const statuses = observeSubmission(harness.pi, "unchanged");
			await vi.waitFor(() => expect(statuses.at(-1)?.kind).toBe("appended"));
			await harness.session.waitForIdle();
			expect(statuses.map(({ kind, provenance }) => [kind, provenance])).toEqual([
				["picked_up", event === "input" || event === "before_agent_start" ? "unknown" : "original"],
				["appended", "unknown"],
			]);
			expect(getUserTexts(harness)).toEqual(["unchanged"]);
			expect(getter.get).not.toHaveBeenCalled();
			expect(errors).not.toHaveBeenCalled();
		},
	);

	it("keeps delivering when the submitted text signature cannot be read", async () => {
		const harness = await createExtensionHarness();
		const errors = vi.fn();
		await harness.session.bindExtensions({ onError: errors });
		harness.setResponses([fauxAssistantMessage("reply")]);
		const getSignature = vi.fn(() => {
			throw new Error("signature unavailable");
		});
		const content = { type: "text" as const, text: "unchanged" };
		Object.defineProperty(content, "textSignature", { get: getSignature });
		const statuses = observeSubmission(harness.pi, [content]);
		await vi.waitFor(() => expect(statuses.at(-1)?.kind).toBe("appended"));
		await harness.session.waitForIdle();
		expect(statuses.map(({ kind, provenance }) => [kind, provenance])).toEqual([
			["picked_up", "unknown"],
			["appended", "unknown"],
		]);
		expect(getUserTexts(harness)).toEqual(["unchanged"]);
		expect(getSignature).not.toHaveBeenCalled();
		expect(errors).not.toHaveBeenCalled();
	});

	it("leaves an image data accessor for normalization to read", async () => {
		let reads = 0;
		const harness = await createExtensionHarness({ settings: { images: { autoResize: false } } });
		harness.setResponses([fauxAssistantMessage("reply")]);
		const statuses = observeSubmission(harness.pi, [
			{ type: "text", text: "with image" },
			{
				type: "image",
				mimeType: "image/png",
				get data() {
					if (++reads > 1) throw new Error("image data already read");
					return TINY_PNG;
				},
			},
		]);
		await vi.waitFor(() => expect(statuses.at(-1)?.kind).toBe("appended"));
		await harness.session.waitForIdle();
		const entry = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "user");
		expect(reads).toBe(1);
		expect(entry?.type === "message" && entry.message.role === "user" && entry.message.content).toContainEqual({
			type: "image",
			data: TINY_PNG,
			mimeType: "image/png",
		});
		expect(statuses).toEqual([
			{ kind: "picked_up", provenance: "unknown" },
			{ kind: "appended", provenance: "unknown", entryId: entry?.id },
		]);
	});

	it("does not read an input result action again for provenance", async () => {
		let reads = 0;
		const harness = await createExtensionHarness({}, (pi) => {
			pi.on("input", () => ({
				get action(): "transform" {
					if (++reads > 2) throw new Error("extra action read");
					return "transform";
				},
				text: "transformed",
			}));
		});
		const errors = vi.fn();
		await harness.session.bindExtensions({ onError: errors });
		harness.setResponses([fauxAssistantMessage("reply")]);
		const statuses = observeSubmission(harness.pi, "submitted");
		await vi.waitFor(() => expect(statuses.at(-1)?.kind).toBe("appended"));
		await harness.session.waitForIdle();
		expect(reads).toBeLessThanOrEqual(2);
		expect(getUserTexts(harness)).toEqual(["transformed"]);
		expect(statuses.map(({ provenance }) => provenance)).toEqual(["transformed", "transformed"]);
		expect(errors).not.toHaveBeenCalled();
	});

	it("reports selection without pickup when next-turn preparation fails", async () => {
		const harness = await createExtensionHarness();
		harness.session.agent.prepareNextTurnWithContext = () => {
			throw new Error("next turn failed");
		};
		const paused = startPausedRun(harness);
		await paused.started;
		const statuses = observeSubmission(harness.pi, "not picked up");
		try {
			await vi.waitFor(() => expect(statuses).toEqual([{ kind: "queued", provenance: "original" }]));
		} finally {
			paused.release();
			await paused.run;
		}
		expect(statuses).toEqual([
			{ kind: "queued", provenance: "original" },
			{ kind: "selected", provenance: "original" },
			{ kind: "unknown", provenance: "unknown" },
		]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
		expect(getUserTexts(harness)).toEqual(["start"]);
	});

	it("ends a selected observation when the final transcript flush throws", async () => {
		const harness = await createExtensionHarness();
		const appendMessage = harness.sessionManager.appendMessage.bind(harness.sessionManager);
		vi.spyOn(harness.sessionManager, "appendMessage").mockImplementation((message) => {
			if (message.role === "bashExecution") throw new Error("bash append failed");
			return appendMessage(message);
		});
		harness.session.agent.prepareNextTurnWithContext = () => {
			harness.session.recordBashResult("test command", {
				output: "",
				exitCode: 0,
				cancelled: false,
				truncated: false,
			});
			throw new Error("next turn failed before pickup");
		};
		const paused = startPausedRun(harness);
		const failure = expect(paused.run).rejects.toThrow("bash append failed");
		await paused.started;
		const statuses = observeSubmission(harness.pi, "not picked up");
		try {
			await vi.waitFor(() => expect(statuses).toEqual([{ kind: "queued", provenance: "original" }]));
		} finally {
			paused.release();
			await failure;
		}
		expect(statuses).toEqual([
			{ kind: "queued", provenance: "original" },
			{ kind: "selected", provenance: "original" },
			{ kind: "unknown", provenance: "unknown" },
		]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
		expect(getUserTexts(harness)).toEqual(["start"]);
		expect(harness.session.isIdle).toBe(true);
	});

	it("isolates observer throws and rejections on an idle prompt without queue events", async () => {
		const harness = await createExtensionHarness();
		harness.setResponses([fauxAssistantMessage("reply")]);
		const statuses: UserMessageSubmissionStatus[] = [];
		harness.pi.sendUserMessage("idle submission", {
			deliverAs: "followUp",
			onSubmissionStatus: (status) => {
				statuses.push(status);
				if (status.kind === "picked_up") throw new Error("observer threw");
				return Promise.reject(new Error("observer rejected"));
			},
		});
		await vi.waitFor(() => expect(statuses).toHaveLength(2));
		await harness.session.waitForIdle();
		const entry = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "user");
		expect(entry).toBeDefined();
		expect(statuses).toEqual([
			{ kind: "picked_up", provenance: "original" },
			{ kind: "appended", provenance: "original", entryId: entry?.id },
		]);
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("does not await a pending observer before draining or reporting later statuses", async () => {
		const harness = await createExtensionHarness();
		const paused = startPausedRun(harness);
		await paused.started;
		harness.appendResponses([fauxAssistantMessage("follow-up reply")]);
		const queued = Promise.withResolvers<void>();
		const observer = Promise.withResolvers<void>();
		const statuses: UserMessageSubmissionStatus[] = [];
		harness.pi.sendUserMessage("follow-up", {
			deliverAs: "followUp",
			async onSubmissionStatus(status) {
				statuses.push(status);
				if (status.kind === "queued") {
					queued.resolve();
					await observer.promise;
				}
			},
		});
		try {
			await queued.promise;
			paused.release();
			await paused.run;
			expect(statuses.map((status) => status.kind)).toEqual(["queued", "selected", "picked_up", "appended"]);
		} finally {
			observer.resolve();
			paused.release();
		}
	});

	it.each(["agent_end", "agent_settled"] as const)("observes follow-ups submitted from %s", async (event) => {
		let statuses: UserMessageSubmissionStatus[] | undefined;
		const harness = await createExtensionHarness({}, (pi) => {
			const submitOnce = () => {
				statuses ??= observeSubmission(pi, "after first reply");
			};
			if (event === "agent_end") pi.on("agent_end", submitOnce);
			else pi.on("agent_settled", submitOnce);
		});
		harness.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
		await harness.session.prompt("start");
		expect(statuses?.map((status) => status.kind)).toEqual(
			event === "agent_end" ? ["queued", "selected", "picked_up", "appended"] : ["picked_up", "appended"],
		);
		expect(getUserTexts(harness)).toEqual(["start", "after first reply"]);
	});

	it("does not dispatch a skipped follow-up on a later run when a settled listener throws", async () => {
		let statuses: UserMessageSubmissionStatus[] | undefined;
		const harness = await createExtensionHarness({}, (pi) => {
			pi.on("agent_settled", () => {
				statuses ??= observeSubmission(pi, "skipped submission");
			});
		});
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== "agent_settled") return;
			unsubscribe();
			throw new Error("settled listener failed");
		});
		harness.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
		await expect(harness.session.prompt("start")).rejects.toThrow("settled listener failed");
		const statusesAfterFailure = statuses?.slice();
		await harness.session.prompt("later run");
		expect(statusesAfterFailure).toEqual([{ kind: "unknown", provenance: "unknown" }]);
		expect(statuses).toEqual(statusesAfterFailure);
		expect(getUserTexts(harness)).toEqual(["start", "later run"]);
	});

	it("reports rejection before admission, including an unsupported delivery mode", async () => {
		const harness = await createExtensionHarness({ withConfiguredAuth: false }, (pi) => {
			pi.on("input", ({ text }) => {
				if (text === "transform before rejection") return { action: "transform", text: "transformed" };
			});
		});
		const errors: string[] = [];
		await harness.session.bindExtensions({
			onError: ({ event }) => {
				errors.push(event);
			},
		});
		const noAuth = observeSubmission(harness.pi, "no auth");
		const transformed = observeSubmission(harness.pi, "transform before rejection");
		const wrongMode: UserMessageSubmissionStatus[] = [];
		harness.pi.sendUserMessage("wrong mode", {
			deliverAs: "steer",
			onSubmissionStatus: (status) => {
				wrongMode.push(status);
			},
		});
		await vi.waitFor(() => expect(errors).toEqual(["send_user_message", "send_user_message", "send_user_message"]));
		expect(noAuth).toEqual([{ kind: "rejected", provenance: "original" }]);
		expect(transformed).toEqual([{ kind: "rejected", provenance: "transformed" }]);
		expect(wrongMode).toEqual([{ kind: "rejected", provenance: "original" }]);
		expect(harness.sessionManager.getEntries()).toEqual([]);
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("reports handled input and extension commands as unknown", async () => {
		const command = vi.fn();
		const harness = await createExtensionHarness({}, (pi) => {
			pi.on("input", () => ({ action: "handled" }));
			pi.registerCommand("test-command", {
				handler: async () => {
					command();
				},
			});
		});
		const handled = observeSubmission(harness.pi, "handled input");
		const dispatched: UserMessageSubmissionStatus[] = [];
		harness.pi.sendUserMessage("/test-command", {
			deliverAs: "followUp",
			expandPromptTemplates: true,
			onSubmissionStatus: (status) => {
				dispatched.push(status);
			},
		});
		await vi.waitFor(() => {
			expect(handled).toEqual([{ kind: "unknown", provenance: "unknown" }]);
			expect(dispatched).toEqual([{ kind: "unknown", provenance: "unknown" }]);
		});
		expect(command).toHaveBeenCalledOnce();
		expect(getUserTexts(harness)).toEqual([]);
	});

	it("tracks template expansion as transformed and keeps its entry ID", async () => {
		const harness = await createExtensionHarness();
		vi.spyOn(harness.session, "promptTemplates", "get").mockReturnValue([
			{
				name: "example",
				description: "Example template",
				content: "Expanded: $1",
				filePath: "example.md",
				sourceInfo: createSyntheticSourceInfo("example.md", { source: "local" }),
			},
		]);
		harness.setResponses([fauxAssistantMessage("reply")]);
		const statuses = observeSubmission(harness.pi, "/example argument", { expandPromptTemplates: true });
		await vi.waitFor(() => expect(statuses).toHaveLength(2));
		await harness.session.waitForIdle();
		const entry = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "user");
		expect(getUserTexts(harness)).toEqual(["Expanded: argument"]);
		expect(statuses).toEqual([
			{ kind: "picked_up", provenance: "transformed" },
			{ kind: "appended", provenance: "transformed", entryId: entry?.id },
		]);
	});

	it.each(["idle", "queued"] as const)(
		"allows built-in image normalization for an %s submission",
		async (delivery) => {
			const harness = await createExtensionHarness({ settings: { images: { autoResize: false } } });
			const paused = delivery === "queued" ? startPausedRun(harness) : undefined;
			await paused?.started;
			harness.appendResponses([fauxAssistantMessage("reply")]);
			const statuses = observeSubmission(harness.pi, [
				{ type: "text", text: "look at this" },
				{ type: "image", data: TINY_PNG, mimeType: "IMAGE/PNG" },
			]);
			if (paused) {
				try {
					await vi.waitFor(() => expect(statuses).toEqual([{ kind: "queued", provenance: "original" }]));
				} finally {
					paused.release();
					await paused.run;
				}
			}
			await vi.waitFor(() => expect(statuses.at(-1)?.kind).toBe("appended"));
			await harness.session.waitForIdle();
			expect(statuses.map(({ provenance }) => provenance)).toEqual(
				Array.from({ length: paused ? 4 : 2 }, () => "original"),
			);
			const appended = statuses.at(-1);
			const entry = appended?.kind === "appended" ? harness.sessionManager.getEntry(appended.entryId) : undefined;
			expect(entry?.type === "message" && entry.message.role === "user" && entry.message.content).toContainEqual({
				type: "image",
				data: TINY_PNG,
				mimeType: "image/png",
			});
		},
	);

	it.each(["input", "before_agent_start", "message_start", "message_end"] as const)(
		"does not attest to an image mutated in %s and restored before dispatch completes",
		async (event) => {
			const mutateAndRestore = (image: ImageContent | undefined) => {
				if (!image) return;
				image.data = "temporary mutation";
				queueMicrotask(() => {
					image.data = TINY_PNG;
				});
			};
			const harness = await createExtensionHarness({ settings: { images: { autoResize: false } } }, (pi) => {
				if (event === "input") pi.on(event, ({ images }) => mutateAndRestore(images?.[0]));
				else if (event === "before_agent_start") {
					pi.on(event, (event) => {
						if (event.messageType === "user") mutateAndRestore(event.images?.[0]);
					});
				} else {
					const observeMessage = ({ message }: Pick<MessageStartEvent, "message">) => {
						if (message.role === "user" && typeof message.content !== "string") {
							mutateAndRestore(message.content.find((block) => block.type === "image"));
						}
					};
					if (event === "message_start") pi.on("message_start", observeMessage);
					else pi.on("message_end", observeMessage);
				}
			});
			harness.setResponses([fauxAssistantMessage("reply")]);
			const statuses = observeSubmission(harness.pi, [
				{ type: "text", text: "with image" },
				{ type: "image", data: TINY_PNG, mimeType: "image/png" },
			]);
			await vi.waitFor(() => expect(statuses).toHaveLength(2));
			await harness.session.waitForIdle();
			const entry = harness.sessionManager
				.getEntries()
				.find((entry) => entry.type === "message" && entry.message.role === "user");
			expect(statuses).toEqual([
				{
					kind: "picked_up",
					provenance: event === "input" || event === "before_agent_start" ? "transformed" : "original",
				},
				{ kind: "appended", provenance: "transformed", entryId: entry?.id },
			]);
			expect(entry?.type === "message" && entry.message.role === "user" && entry.message.content).toContainEqual({
				type: "image",
				data: TINY_PNG,
				mimeType: "image/png",
			});
		},
	);

	it("tracks an explicit message_end replacement with the same object as transformed", async () => {
		const harness = await createExtensionHarness({}, (pi) => {
			pi.on("message_end", ({ message }) => {
				if (message.role === "user") return { message };
			});
		});
		harness.setResponses([fauxAssistantMessage("reply")]);
		const statuses = observeSubmission(harness.pi, "original");
		await vi.waitFor(() => expect(statuses).toHaveLength(2));
		await harness.session.waitForIdle();
		const entry = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "user");
		expect(statuses).toEqual([
			{ kind: "picked_up", provenance: "original" },
			{ kind: "appended", provenance: "transformed", entryId: entry?.id },
		]);
	});

	it("does not attribute a message_end substitution to the original submission", async () => {
		const harness = await createExtensionHarness({}, (pi) => {
			pi.on("message_end", ({ message }) => {
				if (message.role === "user") return { message: { ...message, content: "substituted" } };
			});
		});
		harness.setResponses([fauxAssistantMessage("reply")]);
		const statuses = observeSubmission(harness.pi, "original");
		await vi.waitFor(() =>
			expect(statuses).toEqual([
				{ kind: "picked_up", provenance: "original" },
				{ kind: "unknown", provenance: "unknown" },
			]),
		);
		await harness.session.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["substituted"]);
	});

	it.each(["different object", "wrong entry ID", "missing entry"] as const)(
		"does not report an append for %s",
		async (failure) => {
			const harness = await createExtensionHarness();
			const append = harness.sessionManager.appendMessage.bind(harness.sessionManager);
			const getEntry = harness.sessionManager.getEntry.bind(harness.sessionManager);
			let reportedId: string | undefined;
			vi.spyOn(harness.sessionManager, "appendMessage").mockImplementation((message) => {
				const id = append(message);
				if (message.role !== "user") return id;
				reportedId = failure === "different object" ? append({ ...message }) : id;
				return reportedId;
			});
			vi.spyOn(harness.sessionManager, "getEntry").mockImplementation((id) => {
				const entry = getEntry(id);
				if (id !== reportedId || !entry) return entry;
				if (failure === "wrong entry ID") return { ...entry, id: `${id}-wrong` };
				return failure === "missing entry" ? undefined : entry;
			});
			harness.setResponses([fauxAssistantMessage("reply")]);
			const statuses = observeSubmission(harness.pi, "test append");
			await vi.waitFor(() => expect(statuses).toHaveLength(2));
			await harness.session.waitForIdle();
			expect(reportedId).toBeDefined();
			expect(statuses).toEqual([
				{ kind: "picked_up", provenance: "original" },
				{ kind: "unknown", provenance: "unknown" },
			]);
		},
	);

	it("does not interrupt persistence or delivery when the pre-append leaf lookup throws", async () => {
		let afterMessageEnd = false;
		const harness = await createExtensionHarness({}, (pi) => {
			pi.on("message_end", ({ message }) => {
				if (message.role === "user") afterMessageEnd = true;
			});
		});
		const getLeafId = harness.sessionManager.getLeafId.bind(harness.sessionManager);
		vi.spyOn(harness.sessionManager, "getLeafId").mockImplementation(() => {
			if (!afterMessageEnd) return getLeafId();
			afterMessageEnd = false;
			throw new Error("leaf evidence unavailable");
		});
		harness.setResponses([fauxAssistantMessage("reply")]);
		const statuses = observeSubmission(harness.pi, "test append");
		await vi.waitFor(() => expect(statuses).toHaveLength(2));
		await harness.session.waitForIdle();
		expect(statuses).toEqual([
			{ kind: "picked_up", provenance: "original" },
			{ kind: "unknown", provenance: "unknown" },
		]);
		expect(getUserTexts(harness)).toEqual(["test append"]);
		expect(harness.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({
				type: "message",
				message: expect.objectContaining({ role: "user", content: [{ type: "text", text: "test append" }] }),
			}),
		);
		expect(harness.faux.state.callCount).toBe(1);
	});

	it.each([
		{ first: "clearQueue", second: "dispose", terminal: "cleared" },
		{ first: "dispose", second: "clearQueue", terminal: "unknown" },
	] as const)(
		"reports $terminal when $first precedes $second in the same tick",
		async ({ first, second, terminal }) => {
			const harness = await createExtensionHarness();
			const paused = startPausedRun(harness);
			await paused.started;
			const statuses = observeSubmission(harness.pi, "queued follow-up");
			try {
				await vi.waitFor(() => expect(statuses).toEqual([{ kind: "queued", provenance: "original" }]));
				harness.session[first]();
				harness.session[second]();
				expect(statuses).toEqual([{ kind: "queued", provenance: "original" }]);
			} finally {
				paused.release();
				await paused.run;
			}
			expect(statuses).toEqual([
				{ kind: "queued", provenance: "original" },
				{ kind: terminal, provenance: terminal === "cleared" ? "original" : "unknown" },
			]);
			expect(harness.session.agent.hasQueuedMessages()).toBe(false);
		},
	);

	it.each(["admission", "pickup"] as const)(
		"keeps provenance when queue_update listeners edit and restore at %s",
		async (phase) => {
			const harness = await createExtensionHarness({ settings: { images: { autoResize: false } } });
			const paused = startPausedRun(harness);
			await paused.started;
			harness.appendResponses([fauxAssistantMessage("reply")]);
			const image: ImageContent = { type: "image", data: TINY_PNG, mimeType: "image/png" };
			const count = phase === "admission" ? 1 : 0;
			harness.session.subscribe((event) => {
				if (event.type === "queue_update" && event.followUp.length === count) image.data = "temporary edit";
			});
			harness.session.subscribe((event) => {
				if (event.type === "queue_update" && event.followUp.length === count) image.data = TINY_PNG;
			});
			const statuses = observeSubmission(harness.pi, [{ type: "text", text: "queued with image" }, image]);
			const queuedProvenance = phase === "admission" ? "transformed" : "original";
			try {
				await vi.waitFor(() => expect(statuses).toEqual([{ kind: "queued", provenance: queuedProvenance }]));
			} finally {
				paused.release();
				await paused.run;
			}
			const entry = harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "message" && entry.message.role === "user")
				.at(-1);
			expect(getUserTexts(harness)).toEqual(["start", "queued with image"]);
			expect(entry?.type === "message" && entry.message.role === "user" && entry.message.content).toContainEqual(
				image,
			);
			expect(statuses).toEqual([
				{ kind: "queued", provenance: queuedProvenance },
				{ kind: "selected", provenance: queuedProvenance },
				{ kind: "picked_up", provenance: queuedProvenance },
				{ kind: "appended", provenance: "transformed", entryId: entry?.id },
			]);
		},
	);

	it("checks the payload at native clear before a same-tick edit can be undone", async () => {
		const harness = await createExtensionHarness();
		const paused = startPausedRun(harness);
		await paused.started;
		const statuses = observeSubmission(harness.pi, "queued follow-up");
		try {
			await vi.waitFor(() => expect(statuses).toEqual([{ kind: "queued", provenance: "original" }]));
			const [message] = harness.session.agent.peekQueuedMessages();
			if (message?.role !== "user") throw new Error("Expected a queued user message");
			const original = message.content;
			message.content = "changed at exit";
			harness.session.clearQueue();
			message.content = original;
			harness.session.dispose();
			expect(statuses).toEqual([{ kind: "queued", provenance: "original" }]);
		} finally {
			paused.release();
			await paused.run;
		}
		expect(statuses).toEqual([
			{ kind: "queued", provenance: "original" },
			{ kind: "cleared", provenance: "transformed" },
		]);
	});

	it("retains selection evidence when disposed before its observer can run", async () => {
		const harness = await createExtensionHarness();
		const paused = startPausedRun(harness);
		await paused.started;
		const statuses = observeSubmission(harness.pi, "queued follow-up");
		try {
			await vi.waitFor(() => expect(statuses).toEqual([{ kind: "queued", provenance: "original" }]));
		} finally {
			const stopping = harness.session.abort();
			paused.release();
			await Promise.all([paused.run, stopping]);
		}
		harness.appendResponses([fauxAssistantMessage("follow-up reply")]);
		const [message] = harness.session.agent.peekQueuedMessages();
		if (message?.role !== "user") throw new Error("Expected a queued user message");
		const original = message.content;
		message.content = "changed at exit";
		const continuation = harness.session.agent.continue();
		message.content = original;
		harness.session.dispose();
		expect(statuses).toEqual([{ kind: "queued", provenance: "original" }]);
		await continuation;
		expect(statuses).toEqual([
			{ kind: "queued", provenance: "original" },
			{ kind: "selected", provenance: "transformed" },
			{ kind: "unknown", provenance: "unknown" },
		]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
	});

	it.each(["reload", "dispose"] as const)(
		"ends observation on %s without clearing a still-queued message",
		async (end) => {
			const harness = await createExtensionHarness();
			const paused = startPausedRun(harness);
			await paused.started;
			const statuses = observeSubmission(harness.pi, "still pending");
			try {
				await vi.waitFor(() => expect(statuses).toEqual([{ kind: "queued", provenance: "original" }]));
			} finally {
				const stopping = harness.session.abort();
				paused.release();
				await Promise.all([paused.run, stopping]);
			}
			expect(statuses).toEqual([{ kind: "queued", provenance: "original" }]);
			await harness.session[end]();
			await vi.waitFor(() =>
				expect(statuses).toEqual([
					{ kind: "queued", provenance: "original" },
					{ kind: "unknown", provenance: "unknown" },
				]),
			);
			expect(harness.session.agent.hasQueuedMessages()).toBe(true);
			expect(harness.session.clearQueue().followUp).toEqual(["still pending"]);
			await Promise.resolve();
			expect(statuses).toEqual([
				{ kind: "queued", provenance: "original" },
				{ kind: "unknown", provenance: "unknown" },
			]);
		},
	);
});
