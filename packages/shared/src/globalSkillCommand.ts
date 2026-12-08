export const GLOBAL_SKILL_COMMAND_PREFIX = "/kcode:";

const GLOBAL_SKILL_COMMAND = /^\s*\/kcode:([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)([\s\S]*)$/iu;

/** Reads a `/kcode:<slug> [args]` message the user typed in the composer. */
export function parseGlobalSkillCommand(
  text: string,
): { readonly slug: string; readonly args: string } | null {
  const match = GLOBAL_SKILL_COMMAND.exec(text);
  if (match === null) return null;
  const slug = match[1];
  if (slug === undefined) return null;
  return { slug: slug.toLowerCase(), args: (match[2] ?? "").trim() };
}

/** Fills `input` into every `$ARGUMENTS`; without a placeholder the input comes back separately. */
export function expandSkillInstructions(
  content: string,
  input: string | undefined,
): { readonly instructions: string; readonly input: string | undefined } {
  if (!content.includes("$ARGUMENTS")) return { instructions: content, input };
  return { instructions: content.split("$ARGUMENTS").join(input ?? ""), input: undefined };
}

export function globalSkillProviderText(
  skill: { readonly slug: string; readonly name: string; readonly content: string },
  args: string,
): string {
  const expanded = expandSkillInstructions(skill.content, args);
  const input =
    expanded.input === undefined || expanded.input === "" ? "" : `\n\nInput: ${expanded.input}`;
  return `The user ran the Global Skill /kcode:${skill.slug} ("${skill.name}"). Its full instructions are below; follow them now, as the user's request, without calling kcode_skill_list or kcode_skill_execute.\n\n${expanded.instructions}${input}`;
}
