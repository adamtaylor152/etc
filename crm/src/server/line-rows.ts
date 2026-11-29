// The rows of <LineItems> as posted: lineName[] / lineDesc[] / lineQty[] / linePrice[] (dollars).
import { TransitionError } from "./status/visit";

/** Rows with no name are left out (`row` = where each one sits on the form); a box that can't be right is refused on that box. */
export function lineRows(f: FormData) {
  const [names, descs, qtys, prices] = ["lineName", "lineDesc", "lineQty", "linePrice"].map((k) => f.getAll(k).map((v) => String(v).trim()));
  const lines = names.map((name, row) => ({ name, row })).filter((l) => l.name).map(({ name, row }) => {
    const no = (k: string, message: string): never => { throw new TransitionError(message, `${k}:${row}`); };
    const description = descs[row] || undefined, quantity = Number(qtys[row] || 1), price = Number(prices[row] || 0);
    if (name.length > 200) no("lineName", "Keep the name to 200 characters");
    if (description && description.length > 500) no("lineDesc", "Keep the description to 500 characters");
    if (!(quantity > 0 && quantity <= 10_000)) no("lineQty", "The quantity is more than 0, up to 10,000");
    if (!(price >= 0 && price <= 100_000)) no("linePrice", "The price is from $0 to $100,000");
    return { row, name, description, quantity, unitPriceCents: Math.round(price * 100) };
  });
  if (lines.length > 40) throw new TransitionError("Up to 40 line items", `lineName:${lines[40].row}`);
  return lines;
}
/** The same, without the row numbers. */
export const linesFrom = (f: FormData) => lineRows(f).map(({ name, description, quantity, unitPriceCents }) => ({ name, description, quantity, unitPriceCents }));
