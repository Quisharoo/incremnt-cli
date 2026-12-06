import { z } from 'zod';

function schemaType(schema) {
  return Array.isArray(schema?.type) ? schema.type.find((type) => type !== 'null') : schema?.type;
}

export function zodFromJsonSchema(schema = {}) {
  let field;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    field = z.enum(schema.enum);
  } else if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    field = z.union(schema.oneOf.map((item) => zodFromJsonSchema(item)));
  } else if (schemaType(schema) === 'integer') {
    field = z.number().int();
  } else if (schemaType(schema) === 'number') {
    field = z.number();
  } else if (schemaType(schema) === 'boolean') {
    field = z.boolean();
  } else if (schemaType(schema) === 'array') {
    field = z.array(zodFromJsonSchema(schema.items ?? {}));
  } else if (schemaType(schema) === 'object') {
    field = schema.properties ? z.object(zodShapeFromJsonSchema(schema)) : z.record(z.string(), z.any());
  } else {
    field = z.string();
  }

  if (typeof schema.minimum === 'number' && typeof field.min === 'function') field = field.min(schema.minimum);
  if (typeof schema.maximum === 'number' && typeof field.max === 'function') field = field.max(schema.maximum);
  if (typeof schema.minLength === 'number' && typeof field.min === 'function') field = field.min(schema.minLength);
  if (typeof schema.maxLength === 'number' && typeof field.max === 'function') field = field.max(schema.maxLength);
  if (schema.description) field = field.describe(schema.description);
  if (Array.isArray(schema.type) && schema.type.includes('null')) field = field.nullable();
  return field;
}

export function zodShapeFromJsonSchema(schema = {}) {
  const required = new Set(schema.required ?? []);
  return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([name, property]) => {
    const field = zodFromJsonSchema(property);
    return [name, required.has(name) ? field : field.optional()];
  }));
}
