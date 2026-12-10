// Slash command registry, parsing and the pure completion dropdown state.

export interface SlashCommand {
  readonly name: string;
  readonly description: string;
  readonly argsHint?: string;
  readonly aliases?: readonly string[];
}

export type SlashCommandRegistry = readonly SlashCommand[];

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: "help", description: "Show available commands" },
  { name: "model", description: "Show or set the model", argsHint: "[model]" },
  { name: "advisor", description: "Show or set the advisor", argsHint: "[advisor]" },
  { name: "status", description: "Show thread and run status" },
  { name: "history", description: "Show recent messages in this thread" },
  { name: "verbose", description: "Toggle verbose tool output", argsHint: "[on|off]" },
  { name: "skills", description: "List available skills" },
  { name: "clear", description: "Clear the screen" },
  { name: "new", description: "Start a new conversation" },
  { name: "exit", description: "Exit the CLI" },
  { name: "quit", description: "Exit the CLI" },
];

export function createSlashRegistry(
  commands: readonly SlashCommand[] = BUILTIN_SLASH_COMMANDS,
): SlashCommandRegistry {
  const seen = new Set<string>();
  const registry: SlashCommand[] = [];
  for (const command of commands) {
    if (seen.has(command.name)) continue;
    seen.add(command.name);
    registry.push(command);
  }
  return registry;
}

export interface GlobalSkillSummary {
  readonly slug: string;
  readonly name?: string;
  readonly description?: string;
}

export function withGlobalSkills(
  registry: SlashCommandRegistry,
  skills: readonly GlobalSkillSummary[],
): SlashCommandRegistry {
  const names = new Set(registry.map((command) => command.name));
  const additions: SlashCommand[] = [];
  for (const skill of skills) {
    const name = `kcode:${skill.slug}`;
    if (names.has(name)) continue;
    names.add(name);
    additions.push({
      name,
      description: skill.description ?? skill.name ?? skill.slug,
      argsHint: "[prompt]",
    });
  }
  return [...registry, ...additions];
}

export interface ParsedSlashCommand {
  readonly name: string;
  readonly args: string;
  readonly command: SlashCommand;
}

// Returns null unless the first token names a known command or alias. Unknown slash text
// such as `/path/to/file` or `/bogus` is a normal message, so the caller sends it as-is.
export function parseSlashCommand(
  input: string,
  registry: SlashCommandRegistry = BUILTIN_SLASH_COMMANDS,
): ParsedSlashCommand | null {
  if (!input.startsWith("/")) return null;
  const trimmed = input.slice(1);
  const firstSpace = trimmed.search(/\s/);
  const name = firstSpace < 0 ? trimmed : trimmed.slice(0, firstSpace);
  if (name.length === 0) return null;
  const args = firstSpace < 0 ? "" : trimmed.slice(firstSpace).trim();
  const command = registry.find(
    (candidate) => candidate.name === name || candidate.aliases?.includes(name),
  );
  if (command === undefined) return null;
  return { name: command.name, args, command };
}

export function completeSlash(registry: SlashCommandRegistry, input: string): SlashCommand[] {
  const query = input.startsWith("/") ? input.slice(1) : input;
  if (/\s/.test(query)) return [];
  const needle = query.toLowerCase();
  const prefixMatches: SlashCommand[] = [];
  const substringMatches: SlashCommand[] = [];
  for (const command of registry) {
    const names = [command.name, ...(command.aliases ?? [])];
    if (names.some((name) => name.toLowerCase().startsWith(needle))) {
      prefixMatches.push(command);
    } else if (names.some((name) => name.toLowerCase().includes(needle))) {
      substringMatches.push(command);
    }
  }
  return [...prefixMatches, ...substringMatches];
}

export interface SlashDropdownState {
  readonly items: readonly SlashCommand[];
  readonly selectedIndex: number;
}

export function initSlashDropdown(items: readonly SlashCommand[]): SlashDropdownState {
  return { items, selectedIndex: items.length === 0 ? -1 : 0 };
}

export function slashDropdownReduce(
  state: SlashDropdownState,
  action: { readonly type: "move-up" } | { readonly type: "move-down" },
): SlashDropdownState {
  if (state.items.length === 0) return state;
  const delta = action.type === "move-down" ? 1 : -1;
  const selectedIndex = (state.selectedIndex + delta + state.items.length) % state.items.length;
  return { ...state, selectedIndex };
}

// Completed input text for the selected command, with a trailing space for its arguments.
export function acceptSlashDropdown(state: SlashDropdownState): string | null {
  const command = state.items[state.selectedIndex];
  return command === undefined ? null : `/${command.name} `;
}
