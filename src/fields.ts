export const fieldTypes = ['string', 'text', 'number', 'boolean', 'select', 'multiselect', 'date', 'url', 'json'] as const;
export type Field = {
  type: typeof fieldTypes[number]; label?: string; required?: boolean; default?: unknown;
  options?: string[]; min?: number; max?: number; showOnCard?: boolean;
};
export type Fields = Record<string, Field>;

function check(name: string, field: Field, value: unknown) {
  const invalid = () => { throw new Error(`${name}: expected ${field.type}`); };
  if (value === undefined || value === null || value === '') {
    if (field.required) throw new Error(`${name} is required`);
    return;
  }
  switch (field.type) {
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return invalid();
      if (value < (field.min ?? -Infinity) || value > (field.max ?? Infinity)) throw new Error(`${name} outside allowed range`);
      break;
    case 'boolean': if (typeof value !== 'boolean') invalid(); break;
    case 'select': if (typeof value !== 'string' || !field.options?.includes(value)) invalid(); break;
    case 'multiselect':
      if (!Array.isArray(value) || (field.required && !value.length) || value.some(v => !field.options?.includes(v))) invalid();
      break;
    case 'date':
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value) invalid();
      break;
    case 'url': if (typeof value !== 'string' || !URL.canParse(value)) invalid(); break;
    case 'json': break;
    default: if (typeof value !== 'string' || (field.required && !value.trim())) invalid();
  }
}

export function validateFields(fields: Fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Expected a field definition object');
  for (const [name, field] of Object.entries(fields)) {
    if (!/^[\w.-]+$/.test(name) || Object.hasOwn(Object.prototype, name) || !fieldTypes.includes(field?.type)) {
      throw new Error(`Invalid field name or type: ${name}`);
    }
    if ((field.label !== undefined && typeof field.label !== 'string') ||
        [field.required, field.showOnCard].some(v => v !== undefined && typeof v !== 'boolean') ||
        [field.min, field.max].some(v => v !== undefined && !Number.isFinite(v)) ||
        (field.min ?? -Infinity) > (field.max ?? Infinity)) throw new Error(`Invalid field settings: ${name}`);
    if (field.type === 'select' || field.type === 'multiselect') {
      if (!Array.isArray(field.options) || !field.options.length || field.options.some(v => typeof v !== 'string' || !v.trim()) ||
          new Set(field.options).size !== field.options.length) throw new Error(`${name} needs unique options`);
    }
    if (field.default !== undefined) check(name, field, field.default);
  }
}

export function fieldValues(fields: Fields = {}, input: Record<string, unknown> = {}) {
  const result = { ...input };
  for (const [name, field] of Object.entries(fields)) {
    if (!Object.hasOwn(result, name) && field.default !== undefined) result[name] = field.default;
    check(name, field, result[name]);
  }
  return result;
}
