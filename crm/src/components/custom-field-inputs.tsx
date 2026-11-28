// The owner's own fields (Settings › Custom fields) as form inputs named `cf_<id>`. Plain markup, no hooks, so both
// the client form and the property form can use it. Values arrive already as strings ("yes"/"no" for yes-or-no).
import { Field, inputCls } from "./ui";

export type FieldInput = { id: string; name: string; type: "TEXT" | "NUMBER" | "YESNO" | "CHOICE"; options: string[]; value: string };

export function CustomFieldInputs({ fields }: { fields: FieldInput[] }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {fields.map((f) => (
        <Field key={f.id} label={f.name}>
          {f.type === "YESNO" || f.type === "CHOICE" ? (
            <select name={`cf_${f.id}`} defaultValue={f.value} className={inputCls}>
              <option value="">Not set</option>
              {f.type === "YESNO" ? <><option value="yes">Yes</option><option value="no">No</option></> : (f.value && !f.options.includes(f.value) ? [f.value, ...f.options] : f.options).map((o) => <option key={o}>{o}</option>)}
            </select>
          ) : f.type === "NUMBER" ? (
            <input name={`cf_${f.id}`} type="text" inputMode="decimal" pattern="-?[0-9,]*\.?[0-9]*" defaultValue={f.value} className={`${inputCls} tabular-nums`} />
          ) : (
            <input name={`cf_${f.id}`} maxLength={500} defaultValue={f.value} className={inputCls} />
          )}
        </Field>
      ))}
    </div>
  );
}
