import { fields, fieldOptions, modelLimits, validateOverrides, type Overrides } from './participant-settings.js';

export const permissions = {
  view: 'View participant configuration', instructions: 'Edit participant instructions',
  'default-instructions': 'Edit default instructions', name: 'Rename participants',
  add: 'Add participants', remove: 'Remove participants', replace: 'Replace participant models',
  pause: 'Pause participants', resume: 'Resume participants', publication: 'Modify publication settings',
  delivery: 'Modify delivery settings', context: 'Modify context settings', conversation: 'Modify conversation settings',
  model: 'Modify model settings', resources: 'Modify resource limits', compaction: 'Modify compaction settings',
  files: 'Modify file access', session: 'Modify session settings', defaults: 'Modify default settings',
  compact: 'Compact participant memory', 'clear-memory': 'Clear participant memory', disconnect: 'Disconnect all participants',
};
export type Permission = keyof typeof permissions;
export const permissionKeys = Object.keys(permissions) as Permission[];
export const legacyPermissions: Permission[] = ['view', 'publication', 'delivery', 'context', 'disconnect'];
export const isPermission = (key: string): key is Permission => typeof key === 'string' && Object.hasOwn(permissions, key);
export function permissionReport(grants: Set<Permission>) {
  return permissionKeys.map(k => `${k}: ${grants.has(k) ? 'On' : 'Off'} — ${permissions[k]}`).join('\n');
}

const groups: Record<string, Permission> = {
  Conversation: 'conversation', 'Context and caching': 'context', 'Model settings': 'model',
  'Resource limits': 'resources', Compaction: 'compaction',
};
export function settingChange(scope: string, field: string, value: string, current: Overrides, require: (key: Permission) => void, limits?: ReturnType<typeof modelLimits>) {
  if (!Object.hasOwn(fields, field) || field === 'instructions' || field === 'replyTiming') throw Error('Unknown setting. Use instructions for public instructions.');
  const key = field as Exclude<keyof Overrides, 'instructions'>;
  const spec = fields[key];
  if (('global' in spec && spec.global) !== (scope === 'session')) throw Error('Incorrect setting scope.');
  const permission = scope === 'session' ? 'session' : scope === 'default' ? 'defaults' : groups[spec.group];
  if (!permission) throw Error('Unknown setting group.');
  require(permission);
  const next = { ...current };
  if (value === 'inherit') delete next[key];
  else {
    if (!value) throw Error('Supply a setting value or inherit.');
    const { choices, min, max, unsupported } = fieldOptions(key, limits);
    if (unsupported) throw Error('This model does not support this override.');
    if (typeof spec.initial === 'number') {
      if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max!) throw Error(`Invalid ${spec.label}. ${min}–${max}`);
    } else if (!choices.includes(value)) throw Error(`Invalid ${spec.label}. Use ${choices.join(', ')}.`);
    Object.assign(next, { [key]: typeof spec.initial === 'number' ? Number(value) : value });
    validateOverrides(next);
  }
  return next;
}

export function instructionChange(current: Overrides, inherited: string, action: string, text: string, defaults: boolean) {
  const next = { ...current };
  if ((action === 'set' || action === 'append') && text) {
    const before = current.instructions ?? inherited;
    next.instructions = action === 'append' && before ? `${before}\n${text}` : text;
  } else if (action === 'clear' && !text) next.instructions = '';
  else if (action === 'inherit' && !defaults && !text) delete next.instructions;
  else throw Error('Use instructions SIDE|default set TEXT, append TEXT, clear or inherit (SIDE only).');
  validateOverrides(next);
  return next;
}
