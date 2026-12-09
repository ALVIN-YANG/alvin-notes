/** Calendar dates for articles: frontmatter is day-only, never hours/minutes. */

export function toDateOnly(value) {
  if (value == null || value === false) return undefined;
  if (typeof value === 'string') {
    const match = value.trim().match(/^(\d{4}-\d{2}-\d{2})/);
    if (match) return match[1];
  }
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  // Frontmatter `YYYY-MM-DD` is coerced to UTC midnight; keep the authored calendar day.
  return date.toISOString().slice(0, 10);
}

export function formatZhDate(value) {
  const day = toDateOnly(value);
  if (!day) return '';
  const [year, month, date] = day.split('-').map(Number);
  return `${year}年${month}月${date}日`;
}
