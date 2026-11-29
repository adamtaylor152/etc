// The pieces of a person's record: their colour, and where their route starts and ends.
import { AddressField } from "@/components/address-field";
import { mapsKey } from "@/server/clients";
import { TEAM_COLORS } from "@/server/ops/team";

const COLOR_NAMES: Record<string, string> = { "#1d6fd8": "Blue", "#0f766e": "Teal", "#b45309": "Amber", "#7c3aed": "Violet", "#be123c": "Rose", "#15803d": "Green", "#0e7490": "Cyan", "#4b5563": "Grey" };

/** The colour swatches. A colour that isn't one of the eight keeps its own swatch. */
export function Swatches({ current }: { current: string }) {
  return (
    <fieldset>
      <legend className="mb-1 block text-sm font-semibold">Colour on the schedule</legend>
      <div className="flex min-h-10 flex-wrap items-center gap-1.5">
        {[...new Set([...TEAM_COLORS, current])].map((c) => (
          <label key={c} title={COLOR_NAMES[c] ?? c} className="relative grid size-9 cursor-pointer place-items-center rounded-full max-sm:size-11">
            <input type="radio" name="color" value={c} defaultChecked={c === current} className="peer sr-only" />
            <span aria-hidden className="size-6 rounded-full ring-offset-2 ring-offset-white peer-checked:ring-2 peer-checked:ring-navy peer-focus-visible:ring-2 peer-focus-visible:ring-blue" style={{ background: c }} />
            <span className="sr-only">{COLOR_NAMES[c] ?? c}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Route start / end: blank = the business depot. Only an address picked from the suggestions has a map pin. */
export function RoutePoint({ label, prefix, address, lat }: { label: string; prefix: string; address?: string | null; lat?: number | null }) {
  return (
    <div>
      <span className="mb-1 block text-sm font-semibold">{label}</span>
      <AddressField mapsKey={mapsKey()} prefix={prefix} required={false} defaults={{ formatted: address ?? "" }} />
      <span className="mt-1 block text-xs text-ink-soft">{!address ? "Blank = the depot." : lat != null ? "Pinned on the map." : "No map pin yet (the depot is used): pick the address from the suggestions."}</span>
    </div>
  );
}
