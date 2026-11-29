// Push the phone assistant's setup from this folder to Telnyx, so the repo and the live assistant stay the same.
//   TELNYX_API_KEY=… TELNYX_ASSISTANT_ID=… pnpm tsx scripts/assistant/push.mts speech [--dry]   speech + noise + fallback only
//   … pnpm tsx scripts/assistant/push.mts all [--dry]      everything: also instructions.txt, tools.json, the call summary
// Run `all` right after the CRM that matches it is deployed: the instructions and the tools' servers change together.
// It re-reads the assistant and edits it in place: other sessions change it too.
import { readFileSync } from "node:fs";

const KEY = process.env.TELNYX_API_KEY, ID = process.env.TELNYX_ASSISTANT_ID;
const [what, dry] = [process.argv[2], process.argv.includes("--dry")];
if (!KEY || !ID || (what !== "speech" && what !== "all")) { console.error("usage: TELNYX_API_KEY=… TELNYX_ASSISTANT_ID=… tsx scripts/assistant/push.mts speech|all [--dry]"); process.exit(1); }
const here = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");
const APP = process.env.APP_URL ?? "https://app.etccrew.ca";

type Json = Record<string, unknown>;
async function api(method: string, path: string, body?: unknown): Promise<Json> {
  if (dry && method !== "GET") { console.log(`[dry] ${method} ${path}`, JSON.stringify(body).slice(0, 300)); return {}; }
  const res = await fetch(`https://api.telnyx.com/v2/ai${path}`, { method, headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : {};
}

// Words callers say that the transcriber gets wrong ("Ever Willow", "Miami" for "money"). Deepgram takes a comma-separated list.
const KEYTERMS = ["etc", "e-Transfer", "ice melt", "every snowfall", "one-time", "Everwillow", "Evergreen", "Bridlewood", "Shawnessy", "Millrise", "Somerset", "Silverado", "Woodbine", "Shawnee Slopes", "Canyon Meadows",
  "Cedarbrae", "Braeside", "Oakridge", "Haysboro", "Acadia", "Sundance", "Walden", "Legacy", "Lake Bonavista", "Chaparral", "Midnapore", "Altadore", "Marda Loop", "Southwest", "Northwest", "Southeast", "Northeast"].join(", ");
// If the assistant's own model is down, calls carry on with this one (same family, and one Telnyx allows for assistants).
const FALLBACK = "zai-org/GLM-5.2";
// Used when the CRM doesn't answer the call-start webhook in time. Without one the placeholder is read out loud.
const DEFAULTS = { account: "not loaded; call my_account" };
const SUMMARY = {
  instructions: "Summarize this phone call for the owner in one to three plain sentences: who called, what they wanted, and what was done. Set needs_follow_up to true only if the caller still needs something from a person, and say what in follow_up. "
    + "Set dropped_booking to true only if the caller was partway through booking and the call ended before it was booked, without them changing their mind. "
    + "Set outcome to how the call ended: booked (something was booked), changed (a visit or plan was moved, paused, cancelled or had an add-on changed), answered (they only wanted information and got it), callback (a call back was left for the team), transferred (they were put through to the office), hung_up (they left before saying what they wanted or before it was done), or other.",
  json_schema: { type: "object", additionalProperties: false, required: ["summary", "needs_follow_up", "follow_up", "dropped_booking", "outcome"], properties: { summary: { type: "string" }, needs_follow_up: { type: "boolean" }, follow_up: { type: "string" }, dropped_booking: { type: "boolean" }, outcome: { type: "string", enum: ["booked", "changed", "answered", "callback", "transferred", "hung_up", "other"] } } },
};

const got = await api("GET", `/assistants/${ID}`), a = (got.data ?? got) as Json;
const obj = (v: unknown) => (v && typeof v === "object" ? (v as Json) : {});
const transcription = obj(a.transcription), telephony = obj(a.telephony_settings);
const update: Json = {
  transcription: { ...transcription, settings: { ...obj(transcription.settings), keyterm: KEYTERMS } },
  telephony_settings: { ...telephony, noise_suppression: "krisp" },
  fallback_config: { ...obj(a.fallback_config), model: FALLBACK },
};

if (what === "all") {
  type Def = { description: string; properties: Json; required: string[] };
  const defs = JSON.parse(here("./tools.json")) as Record<string, Def>;
  const attached = (a.tools as { tool_id?: string; type: string; webhook?: { name: string } }[]) ?? [];
  const ids = attached.flatMap((t) => (t.tool_id ? [t.tool_id] : []));
  for (const [name, d] of Object.entries(defs)) {
    const webhook = {
      name, description: d.description, url: `${APP}/api/telnyx/assistant/${name}`, method: "POST",
      path_parameters: { type: "object", properties: {}, additionalProperties: false }, query_parameters: { type: "object", properties: {}, additionalProperties: false },
      body_parameters: { type: "object", properties: d.properties, required: d.required, additionalProperties: false },
      // Presets, not parameters: the model can't change who is calling or which call it is.
      headers: [], async: false, preset_body_fields: {}, preset_query_params: { caller: "{{telnyx_end_user_target}}", call: "{{call_control_id}}" },
    };
    const has = attached.find((t) => t.webhook?.name === name);
    if (has?.tool_id) await api("PATCH", `/tools/${has.tool_id}`, { webhook });
    else {
      const made = await api("POST", "/tools", { type: "webhook", display_name: name, timeout_ms: 5000, webhook });
      const id = (obj(made.data).id ?? made.id) as string | undefined;
      if (id) ids.push(id); else if (!dry) throw new Error(`no id for new tool ${name}`);
    }
    console.log(has ? "updated" : "created", name);
  }
  Object.assign(update, { instructions: here("./instructions.txt").trim(), dynamic_variables: { ...DEFAULTS, ...obj(a.dynamic_variables) }, tool_ids: ids });
  const group = obj(a.insight_settings).insight_group_id;
  const insight = group ? ((obj((await api("GET", `/conversations/insight-groups/${group}`)).data).insights as { id: string }[] | undefined) ?? [])[0] : null;
  if (insight) await api("PUT", `/conversations/insights/${insight.id}`, SUMMARY); else console.warn("no call-summary insight found: outcome not added");
}

await api("POST", `/assistants/${ID}`, update);
console.log(dry ? "dry run: nothing changed" : `pushed ${what} to ${ID}`);
