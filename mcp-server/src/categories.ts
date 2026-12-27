/// Managed project categories, kept in meta['categories'] as
/// {"names": [...], "updated_at": ms} and synced with the app
/// (last write wins on updated_at). Also the default stage template and
/// the branch presets, mirroring lib/data/models.dart.

export const DEFAULT_CATEGORIES = ['زیرساخت', 'تجاری', 'شخصی'];

export const DEFAULT_STAGES = ['ایده', 'اجرا', 'بهبود و باگ‌گیری', 'انتشار'];

export const BRANCH_PRESETS: Record<string, string[]> = {
  'توسعه': ['آلفا', 'بتا', 'نسخهٔ اصلی'],
  'تجاری و مارکتینگ': ['شناخت مشتری', 'قیمت‌گذاری', 'جذب', 'فروش', 'نگه‌داشتن مشتری'],
};

export interface Categories {
  names: string[];
  updated_at: number;
}

/** Reads a stored or pushed value; null when missing or malformed. */
export function parseCategories(raw: unknown): Categories | null {
  let v = raw;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.names)) return null;
  const names: string[] = [];
  for (const n of o.names) {
    if (typeof n === 'string' && n.trim() !== '' && !names.includes(n.trim())) names.push(n.trim());
  }
  const at = Number(o.updated_at);
  return { names, updated_at: Number.isFinite(at) ? Math.round(at) : 0 };
}

/** Stores [c] unless the stored list is newer. */
export function categoriesStatement(db: D1Database, c: Categories): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO meta (key, value) VALUES ('categories', ?1)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE coalesce(json_extract(meta.value, '$.updated_at'), 0) <= ?2`,
    )
    .bind(JSON.stringify(c), c.updated_at);
}
