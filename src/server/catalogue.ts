import { Ctx } from './context.ts';
import { all, json } from './db.ts';

/**
 * Managed attribute catalogue (BR-01): requests and resources use the same keys,
 * and each key says how a request value is compared with a resource value.
 */
export interface AttrDef {
  key: string;
  label: string;
  kind: 'enum' | 'bool' | 'number';
  compare: 'eq' | 'gte' | 'lte' | 'has';
  allowed?: string[] | null;
  unit?: string | null;
}

export const CATALOGUE: AttrDef[] = [
  { key: 'modality', label: 'Modality', kind: 'enum', compare: 'eq', allowed: ['MRI', 'CT'] },
  { key: 'field_strength', label: 'Field strength', kind: 'enum', compare: 'eq', allowed: ['1.5T', '3T'] },
  { key: 'bore_cm', label: 'Bore width', kind: 'number', compare: 'gte', unit: 'cm' },
  { key: 'table_limit_kg', label: 'Table weight limit', kind: 'number', compare: 'gte', unit: 'kg' },
  { key: 'contrast_injector', label: 'Contrast injector', kind: 'bool', compare: 'eq' },
  { key: 'cardiac', label: 'Cardiac capable', kind: 'bool', compare: 'eq' },
  { key: 'msk_coils', label: 'MSK coils', kind: 'bool', compare: 'eq' },
  { key: 'paediatric', label: 'Paediatric', kind: 'bool', compare: 'eq' },
  { key: 'ga_capable', label: 'General anaesthesia capable', kind: 'bool', compare: 'eq' },
  { key: 'staff_language', label: 'Staff language', kind: 'enum', compare: 'has', allowed: ['en', 'fr'] },
];

export function catalogue(ctx: Ctx): AttrDef[] {
  const rows = all<any>(ctx.db, `SELECT * FROM attribute_defs ORDER BY key`);
  if (!rows.length) return CATALOGUE;
  return rows.map(r => ({ ...r, allowed: json(r.allowed, null) }));
}

export type Attrs = Record<string, string | number | boolean | string[]>;

/** Does a resource value satisfy a requested value under the catalogue rule? */
export function meets(def: AttrDef | undefined, resourceVal: unknown, wanted: unknown): boolean {
  if (wanted === undefined || wanted === null || wanted === false) return true; // "not needed"
  if (resourceVal === undefined || resourceVal === null) return false;
  switch (def?.compare ?? 'eq') {
    case 'gte': return Number(resourceVal) >= Number(wanted);
    case 'lte': return Number(resourceVal) <= Number(wanted);
    case 'has': return Array.isArray(resourceVal) ? resourceVal.includes(wanted as string) : resourceVal === wanted;
    default: return resourceVal === wanted;
  }
}

export function checkAttrs(defs: AttrDef[], resource: Attrs, wanted: Attrs) {
  const met: string[] = [];
  const missed: string[] = [];
  for (const [k, v] of Object.entries(wanted)) {
    const def = defs.find(d => d.key === k);
    (meets(def, resource[k], v) ? met : missed).push(k);
  }
  return { met, missed };
}

export function validateAttrs(defs: AttrDef[], attrs: Attrs): string[] {
  const errors: string[] = [];
  for (const [k, v] of Object.entries(attrs)) {
    const def = defs.find(d => d.key === k);
    if (!def) { errors.push(`Unknown attribute "${k}"`); continue; }
    if (def.kind === 'number' && typeof v !== 'number') errors.push(`${k} must be a number`);
    if (def.kind === 'bool' && typeof v !== 'boolean') errors.push(`${k} must be true or false`);
    if (def.kind === 'enum' && def.allowed && !(Array.isArray(v) ? v : [v]).every(x => def.allowed!.includes(String(x)))) {
      errors.push(`${k} must be one of ${def.allowed.join(', ')}`);
    }
  }
  return errors;
}
