// The same item and size asked for in several lines or requests (2 tippers and a water bowser): one order line,
// quantities added; the supplier only needs the total. "For" lists every build it covers. Lines for different
// jobs stay apart, so each job keeps its materials, and so do lines at different prices.

const priceOf = (l) => (l.unit_price === null || l.unit_price === undefined ? '' : Number(l.unit_price));

/** Lines with the same key belong on one order line. */
export const lineKey = (l) => [l.item_id, Number(l.length ?? 0), Number(l.width ?? 0), l.size_unit ?? '', l.job_id ?? '', priceOf(l)].join('|');

/** `line` with the quantity of `more` added; its amount is worked out again. */
export function addTo(line, more) {
  const out = { ...line, quantity: Math.round((Number(line.quantity) + Number(more.quantity)) * 1000) / 1000 };
  const price = priceOf(line);
  if (price !== '') out.amount = Math.round(out.quantity * Number(line.area_sq_ft ?? 1) * price * 100) / 100;
  if (!line.job_id && more.for_text && !String(line.for_text ?? '').split(', ').includes(more.for_text)) {
    const joined = line.for_text ? `${line.for_text}, ${more.for_text}` : more.for_text;
    out.for_text = joined.length > 60 ? `${joined.slice(0, 59)}…` : joined;
  }
  return out;
}

export function combine(lines) {
  const out = new Map();
  for (const l of lines) {
    const key = lineKey(l);
    out.set(key, out.has(key) ? addTo(out.get(key), l) : { ...l });
  }
  return [...out.values()];
}
