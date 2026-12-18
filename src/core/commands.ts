import type { ExtendedCommand } from '../types/serial';

/** The command list is capped at 600 entries, as the extended commands page says. */
export const MAX_EXTENDED_COMMANDS = 600;
/** Group used for a command whose group name is left blank. */
export const DEFAULT_COMMAND_GROUP = '自定义';

export interface CommandGroup {
  name: string;
  commands: ExtendedCommand[];
}

/** The group a command belongs to; a blank name goes to the default group. */
export function commandGroupName(group: string | null | undefined): string {
  const trimmed = (group ?? '').trim();
  return trimmed || DEFAULT_COMMAND_GROUP;
}

/** Commands grouped in the order each group first appears; commands keep their order. */
export function groupCommands(commands: ExtendedCommand[]): CommandGroup[] {
  const byName = new Map<string, CommandGroup>();
  for (const cmd of commands) {
    const name = commandGroupName(cmd.group);
    let group = byName.get(name);
    if (!group) {
      group = { name, commands: [] };
      byName.set(name, group);
    }
    group.commands.push(cmd);
  }
  return Array.from(byName.values());
}

/** A command ready to store: trimmed, grouped, with a delay of at least 50 ms and an id. */
export function createExtendedCommand(
  cmd: Omit<ExtendedCommand, 'id'>,
  id: string = `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
): ExtendedCommand {
  const delay = Number.isFinite(cmd.delayMs) ? cmd.delayMs : 50;
  return {
    ...cmd,
    id,
    name: cmd.name.trim(),
    payload: cmd.payload.trim(),
    group: commandGroupName(cmd.group),
    delayMs: Math.max(50, Math.round(delay)),
  };
}

/** Appends a command unless the list is already full. Returns the same array when full. */
export function appendExtendedCommand(
  commands: ExtendedCommand[],
  cmd: Omit<ExtendedCommand, 'id'>,
  id?: string
): ExtendedCommand[] {
  if (commands.length >= MAX_EXTENDED_COMMANDS) return commands;
  return [...commands, createExtendedCommand(cmd, id)];
}

/** Removes every command in the named group (a blank name means the default group). */
export function removeCommandGroup(commands: ExtendedCommand[], group: string): ExtendedCommand[] {
  const name = commandGroupName(group);
  return commands.filter((cmd) => commandGroupName(cmd.group) !== name);
}