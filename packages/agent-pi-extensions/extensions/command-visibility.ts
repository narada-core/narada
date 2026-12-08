import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const commandName = "command-visibility";

export default function (pi: ExtensionAPI) {
	const hidden = new Set<string>();
	const customNames = () => pi.getCommands()
		.filter((command) => command.source === "extension" && command.name !== commandName)
		.map((command) => command.name).sort();

	pi.on("session_start", (_event, ctx) => {
		ctx.ui.addAutocompleteProvider((current) => ({
			async getSuggestions(...args) {
				const result = await current.getSuggestions(...args);
				if (!result || !/^\/\S*$/.test(result.prefix)) return result;
				const items = result.items.filter((item) => !hidden.has(item.value));
				return items.length ? { ...result, items } : null;
			},
			applyCompletion: (...args) => current.applyCompletion(...args),
			shouldTriggerFileCompletion: (...args) => current.shouldTriggerFileCompletion?.(...args) ?? true,
		}));
	});

	pi.registerCommand(commandName, {
		description: "Show or hide custom commands in the slash menu without disabling them",
		handler: async (args, ctx) => {
			const names = customNames();
			const setVisibility = (name: string, hide: boolean) => {
				if (hide) hidden.add(name);
				else hidden.delete(name);
			};
			if (!args.trim()) {
				while (names.length) {
					const labels = names.map((name) => `${hidden.has(name) ? "[ ]" : "[x]"} /${name}`);
					const choice = await ctx.ui.select("Slash menu visibility — select to toggle", [...labels, "Done"]);
					const index = choice === undefined ? -1 : labels.indexOf(choice);
					if (index < 0) break;
					const name = names[index]!;
					setVisibility(name, !hidden.has(name));
				}
				return;
			}
			const [action, rawName, extra] = args.trim().split(/\s+/);
			const name = rawName?.replace(/^\//, "") ?? "";
			if (extra || (action !== "show" && action !== "hide") || !names.includes(name)) {
				ctx.ui.notify("Usage: /command-visibility [show|hide <custom-command>]", "warning");
				return;
			}
			setVisibility(name, action === "hide");
			ctx.ui.notify(`/${name} ${action === "hide" ? "hidden from" : "shown in"} the slash menu.`, "info");
		},
	});
}
