import type { ProviderId } from '../shared/protocol.js';

type Schema = Record<string, unknown>;

function record(value: unknown): value is Schema {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function alternatives(schema: Schema): Schema[] | undefined {
  const variants = schema.anyOf ?? schema.oneOf;
  return Array.isArray(variants) ? variants.filter(record) : undefined;
}

export function usesOptionalPlaceholders(id: ProviderId): boolean {
  return id === 'openai' || id === 'gemini';
}

export function schemaForProvider(id: ProviderId, schema: Schema): Schema {
  if (id === 'ollama' || id === 'lmstudio') return schema;
  const requiredNullableFields = usesOptionalPlaceholders(id);
  // Zod keeps the application constraints. These cloud adapters use the common
  // grammar subset, with validation for lengths, patterns and ranges at runtime.
  function convert(node: Schema): Schema {
    const variants = alternatives(node);
    if (variants) return { anyOf: variants.map(convert) };
    const converted: Schema = { type: node.type };
    if ('const' in node) converted.enum = [node.const];
    else if (Array.isArray(node.enum)) converted.enum = node.enum;
    if (typeof node.description === 'string') converted.description = node.description;
    if (node.type === 'array' && record(node.items)) {
      converted.items = convert(node.items);
      if (node.maxItems === 0 && id !== 'anthropic') converted.maxItems = 0;
    }
    if (node.type === 'object' && record(node.properties)) {
      const properties = Object.entries(node.properties).filter((entry): entry is [string, Schema] => record(entry[1]));
      const required = Array.isArray(node.required) ? node.required : [];
      converted.properties = Object.fromEntries(properties.map(([name, value]) => {
        const child = convert(value);
        return [name, requiredNullableFields && !required.includes(name) ? { anyOf: [child, { type: 'null' }] } : child];
      }));
      converted.additionalProperties = false;
      converted.required = requiredNullableFields ? properties.map(([name]) => name) : required;
    }
    return converted;
  }
  return convert(schema);
}

function acceptsNull(schema: Schema): boolean {
  return schema.type === 'null' || (Array.isArray(schema.type) && schema.type.includes('null'))
    || alternatives(schema)?.some(acceptsNull) === true;
}

function matchesVariant(value: unknown, schema: Schema): boolean {
  const variants = alternatives(schema);
  if (variants) return variants.some(variant => matchesVariant(value, variant));
  if ('const' in schema) return value === schema.const;
  if (schema.type === 'object' && record(schema.properties)) {
    const required = Array.isArray(schema.required) ? schema.required : [];
    const discriminator = schema.properties.type;
    return record(value) && required.every(key => typeof key === 'string' && Object.hasOwn(value, key))
      && (!record(discriminator) || matchesVariant(value.type, discriminator));
  }
  if (schema.type === 'null') return value === null;
  if (schema.type === 'array') return Array.isArray(value);
  const type = schema.type === 'integer' ? 'number' : schema.type;
  return typeof value === type;
}

function unpack(value: unknown, schema: Schema): unknown {
  const variants = alternatives(schema);
  if (variants) {
    const variant = variants.find(candidate => matchesVariant(value, candidate));
    return variant ? unpack(value, variant) : value;
  }
  const items = schema.items;
  if (Array.isArray(value) && record(items)) return value.map(item => unpack(item, items));
  const properties = schema.properties;
  if (!record(value) || !record(properties)) return value;
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.fromEntries(Object.entries(value).flatMap(([name, field]) => {
    const child = Object.hasOwn(properties, name) ? properties[name] : undefined;
    if (!record(child)) return [[name, field]];
    if (field === null && !required.includes(name) && !acceptsNull(child)) return [];
    return [[name, unpack(field, child)]];
  }));
}

export function unpackSchemaOptionals(id: ProviderId, schema: Schema | undefined, text: string): string {
  if (!schema || !usesOptionalPlaceholders(id)) return text;
  // Pass malformed JSON through so the tutor reports an application schema
  // error after completion. Only remove placeholders added by the wire dialect.
  try {
    return JSON.stringify(unpack(JSON.parse(text), schema));
  } catch {
    return text;
  }
}
