import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendExtendedCommand,
  commandGroupName,
  createExtendedCommand,
  DEFAULT_COMMAND_GROUP,
  groupCommands,
  MAX_EXTENDED_COMMANDS,
  removeCommandGroup,
} from './commands';
import type { ExtendedCommand } from '../types/serial';

function cmd(id: string, group: string, extra: Partial<ExtendedCommand> = {}): ExtendedCommand {
  return { id, name: `name-${id}`, payload: `P-${id}`, isHex: false, delayMs: 300, group, ...extra };
}

test('groups keep the order in which groups and commands first appear', () => {
  const groups = groupCommands([cmd('1', 'B'), cmd('2', 'A'), cmd('3', 'B'), cmd('4', 'C')]);
  assert.deepEqual(groups.map((g) => g.name), ['B', 'A', 'C']);
  assert.deepEqual(groups[0].commands.map((c) => c.id), ['1', '3']);
  assert.deepEqual(groups[1].commands.map((c) => c.id), ['2']);
  assert.deepEqual(groups[2].commands.map((c) => c.id), ['4']);
});

test('blank group names are put in the default group, next to an explicitly named one', () => {
  const groups = groupCommands([cmd('1', '  '), cmd('2', '自定义'), cmd('3', '')]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, DEFAULT_COMMAND_GROUP);
  assert.deepEqual(groups[0].commands.map((c) => c.id), ['1', '2', '3']);
  assert.equal(commandGroupName('   '), DEFAULT_COMMAND_GROUP);
  assert.equal(commandGroupName(null), DEFAULT_COMMAND_GROUP);
  assert.equal(commandGroupName('  Modbus RTU '), 'Modbus RTU');
});

test('removing a group removes only its commands and leaves the input alone', () => {
  const list = [cmd('1', 'A'), cmd('2', 'B'), cmd('3', 'A')];
  assert.deepEqual(removeCommandGroup(list, 'A').map((c) => c.id), ['2']);
  assert.deepEqual(removeCommandGroup(list, 'missing').map((c) => c.id), ['1', '2', '3']);
  assert.deepEqual(list.map((c) => c.id), ['1', '2', '3']);
});

test('removing the default group also removes commands stored with a blank group', () => {
  const list = [cmd('1', ''), cmd('2', ' 自定义 '), cmd('3', 'X')];
  assert.deepEqual(removeCommandGroup(list, DEFAULT_COMMAND_GROUP).map((c) => c.id), ['3']);
});

test('createExtendedCommand trims fields, fills the group and floors the delay at 50 ms', () => {
  const created = createExtendedCommand(
    { name: ' AT ', payload: ' AT\\r\\n ', isHex: false, delayMs: 10, group: '  ' },
    'fixed-id'
  );
  assert.deepEqual(created, {
    id: 'fixed-id',
    name: 'AT',
    payload: 'AT\\r\\n',
    isHex: false,
    delayMs: 50,
    group: DEFAULT_COMMAND_GROUP,
  });
  const rounded = createExtendedCommand(
    { name: 'x', payload: 'x', isHex: true, delayMs: 249.6, group: ' G ' },
    'id-2'
  );
  assert.equal(rounded.delayMs, 250);
  assert.equal(rounded.group, 'G');
  assert.equal(rounded.isHex, true);
});

test('appendExtendedCommand adds at the end and refuses past the 600 command limit', () => {
  const full = Array.from({ length: MAX_EXTENDED_COMMANDS }, (_, i) => cmd(`c${i}`, 'G'));
  const refused = appendExtendedCommand(full, {
    name: 'new',
    payload: 'x',
    isHex: false,
    delayMs: 300,
    group: 'G',
  });
  assert.equal(refused, full);
  const added = appendExtendedCommand(
    full.slice(0, MAX_EXTENDED_COMMANDS - 1),
    { name: ' new ', payload: ' AA 55 ', isHex: true, delayMs: 300, group: 'New Group' },
    'new-id'
  );
  assert.equal(added.length, MAX_EXTENDED_COMMANDS);
  assert.deepEqual(added[added.length - 1], {
    id: 'new-id',
    name: 'new',
    payload: 'AA 55',
    isHex: true,
    delayMs: 300,
    group: 'New Group',
  });
  assert.equal(added[0], full[0]);
});

test('created ids are unique', () => {
  const ids = new Set<string>();
  for (let i = 0; i < 50; i++) {
    ids.add(
      createExtendedCommand({ name: 'a', payload: 'b', isHex: false, delayMs: 300, group: 'G' }).id
    );
  }
  assert.equal(ids.size, 50);
});