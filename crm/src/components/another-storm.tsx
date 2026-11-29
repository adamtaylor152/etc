/** The tick that says a second storm, on top of the one already going, is meant. The server refuses the start without it. */
export function AnotherStorm() {
  return (
    <label className="flex min-h-11 cursor-pointer items-start gap-2.5 text-sm font-medium">
      <input type="checkbox" name="another" required className="mt-0.5 size-5 shrink-0" />Yes, start a second storm as well
    </label>
  );
}
