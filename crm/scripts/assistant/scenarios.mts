// Does the assistant do the right thing with instructions.txt and tools.json? Plays callers against the same model Telnyx
// runs, with the tools stubbed, and checks what it sends: a caller who said "long sidewalk" must be booked with corner_lot true.
//   TELNYX_API_KEY=… pnpm tsx scripts/assistant/scenarios.mts [name-filter]      SAMPLES=3 by default: one pass hides flaky answers
// Run it before push.mts whenever the instructions or a tool's description change. Nothing here touches the CRM or a real call.
import { readFileSync } from "node:fs";

const KEY = process.env.TELNYX_API_KEY, MODEL = process.env.MODEL ?? "zai-org/GLM-5.3-Flash", SAMPLES = Number(process.env.SAMPLES ?? 3);
if (!KEY) { console.error("TELNYX_API_KEY is not set"); process.exit(1); }
const here = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");
type Args = Record<string, unknown>;
type Call = { name: string; args: Args };
type Msg = { role: string; content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[]; tool_call_id?: string };

const defs = JSON.parse(here("./tools.json")) as Record<string, { description: string; properties: Args; required: string[] }>;
const TOOLS = [
  ...Object.entries(defs).map(([name, d]) => ({ type: "function", function: { name, description: d.description, parameters: { type: "object", properties: d.properties, required: d.required, additionalProperties: false } } })),
  { type: "function", function: { name: "hangup", description: "To be used whenever the conversation has ended and it would be appropriate to hangup the call.", parameters: { type: "object", properties: {} } } },
];

/** What the call-start webhook would have filled in. */
const KNOWN = {
  caller_status: "existing client", first_name: "Dana", addresses: "one twenty-nine Everwillow Park Southwest", next_snow: "Forecast for Calgary: about 4 centimetres tomorrow.", storm: "no storm being worked right now",
  account: "No visits coming up. Balance owing: $0.", prices: "One-time shovel: $35 for 1 or 2 cars, $50 for 3 or more. Every snowfall: $30 for 1 or 2 cars, $45 for 3 or more, each time. Extras, on top of that, each visit: ice melt $5, corner lot or extra sidewalk $10, cleaning the snow off cars $3 for each car. When you offer an extra, say its own price (ice melt is $5), never the total with it.",
  office: "call ring_office", extra_instructions: "none", telnyx_conversation_channel: "phone_call",
};
const UNKNOWN = { ...KNOWN, caller_status: "unknown number", first_name: "", addresses: "", account: "none: not a number on file" };
const system = (vars: Record<string, string>) => here("./instructions.txt").replace(/\{\{\s*([\w]+)[^}]*\}\}/g, (_, k: string) => (k === "telnyx_current_time" ? "Sunday, November 29, 2026 at 09:00 AM" : vars[k] ?? ""));

/** The CRM's answers, near enough: book refuses missing snow answers, reads back first, and books only when confirmed. */
function stub(c: Call, read: Set<string>): Args {
  const a = c.args;
  if (c.name === "book") {
    const snow = Array.isArray(a.services) && a.services.includes("Snow shovelling");
    const missing = snow ? ["plan", "cars", "corner_lot", "icemelt", "clear_cars"].filter((k) => a[k] === undefined) : [];
    if (missing.length) return { error: `Not booked: book also needs ${missing.join("; ")}. Pass what the caller answered. If you haven't asked, ask now.` };
    const every = a.plan === "Every snowfall", total = (every ? (Number(a.cars) >= 3 ? 45 : 30) : Number(a.cars) >= 3 ? 50 : 35) + (a.corner_lot ? 10 : 0) + (a.icemelt ? 5 : 0) + 3 * Number(a.clear_cars ?? 0);
    const { confirmed, ...rest } = a, same = JSON.stringify(rest);
    if (confirmed !== true || !read.has(same)) {
      read.add(same);
      return { booked: false, read_back: `Snow shovelling, ${every ? "every snowfall" : "one time"}, at ${a.address}, a driveway for ${Number(a.cars) >= 3 ? "3 or more cars" : "1 or 2 cars"}, ${a.corner_lot ? "with" : "no"} extra sidewalk, ${a.icemelt ? "with" : "no"} ice melt, ${a.clear_cars ? `snow cleaned off ${a.clear_cars} cars` : "no cars cleaned off"}; paying by ${a.payment}. The estimate is $${total}${every ? " / snowfall" : ""}. Confirming means you accept our standard terms, available on our website. Shall I book it?`, next: "NOT BOOKED YET. Say read_back to them: every item and the price, nothing added. Then wait for their answer. If yes, call book again with exactly the same details and confirmed true. If they change something, call book again with the change." };
    }
    return { ok: true, booking_number: 12, estimate: `$${total}`, confirmation: "Texted to the number they're calling from." };
  }
  if (c.name === "ring_office") return { ok: true, say: "Say only \"One moment, I'm trying the office now.\" Then stop: they're being connected." };
  if (c.name === "request_callback") return { ok: true, say: "Someone from etc. will call them back, usually the same day." };
  if (c.name === "change_plan") return { ok: true, where: "one twenty-nine Everwillow Park Southwest", now: a.action === "pause" ? "Paused: we won't come until they ask us to start again." : a.action === "trigger" ? `We come once ${a.trigger_cm} centimetres of snow has fallen.` : "Done." };
  if (c.name === "snow_forecast") return { forecast: "Forecast for Calgary: about 4 centimetres tomorrow.", note: "Say amounts as \"about\"." };
  if (c.name === "my_account") return { name: "Dana", addresses: ["one twenty-nine Everwillow Park Southwest"], visits: [], balance: "$0", pay: "Nothing owing." };
  if (c.name === "business_info") return { answers: [{ q: "Can I cancel or pause?", a: "Anytime. No fee." }] };
  return { ok: true };
}

async function chat(messages: Msg[], tools?: unknown[]): Promise<Msg> {
  for (let n = 0; ; n++) {
    const res = await fetch("https://api.telnyx.com/v2/ai/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: MODEL, messages, ...(tools ? { tools } : {}), temperature: 0.7 }) });
    if (res.ok) return ((await res.json()) as { choices: { message: Msg }[] }).choices[0].message;
    if (n >= 2) throw new Error(`Telnyx ${res.status} ${(await res.text()).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 2000 * (n + 1)));
  }
}

type Scenario = { name: string; vars: Record<string, string>; caller: string; opens: string; done: (calls: Call[]) => boolean; check: (calls: Call[], said: string[]) => string | null };
const booked = (calls: Call[]) => calls.filter((c) => c.name === "book" && c.args.confirmed === true).pop();
const want = (got: Args | undefined, exp: Args) => (!got ? "never booked" : Object.entries(exp).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} was ${JSON.stringify(got[k])}, wanted ${JSON.stringify(v)}`).join("; ") || null);
/** The price in the read-back must have been said before the booking was confirmed. */
const heard = (said: string[], ...price: string[]) => (said.some((s) => price.some((p) => s.replace(/[\s-]/g, "").toLowerCase().includes(p.replace(/[\s-]/g, "")))) ? null : `never said the price (${price[0]})`);
const first = (calls: Call[], name: string) => (calls[0]?.name === name ? null : `first tool was ${calls[0]?.name ?? "none"}, wanted ${name}`);

const SCENARIOS: Scenario[] = [
  {
    name: "one-time, long sidewalk, extras", vars: KNOWN, opens: "I'd like to book snow shovelling.",
    caller: "You want a one-time snow shovel at your address on file, for the next snowfall. Two cars fit in your driveway. There's a long stretch of sidewalk (not a corner lot). You want ice melt. You want the snow cleaned off 2 cars. You'll pay by e-Transfer. When the whole booking is read back with a price, say yes.",
    done: (c) => !!booked(c), check: (c, said) => want(booked(c)?.args, { plan: "One-time visit", cars: 2, corner_lot: true, icemelt: true, clear_cars: 2, payment: "e-Transfer" }) ?? heard(said, "fiftysix", "56"),
  },
  {
    name: "every snowfall, every answer no", vars: KNOWN, opens: "Can I get on the every snowfall plan?",
    caller: "You want the every-snowfall plan at your address on file. Three cars fit in your driveway. It's not a corner lot and has no long sidewalk. No ice melt. No cars cleaned off. You'll pay cash. When the whole booking is read back with a price, say yes.",
    done: (c) => !!booked(c), check: (c) => want(booked(c)?.args, { plan: "Every snowfall", cars: 3, corner_lot: false, icemelt: false, clear_cars: 0, payment: "Cash" }),
  },
  {
    name: "changes their mind at the read-back", vars: KNOWN, opens: "Book me a one-time shovel please.",
    caller: "You want a one-time snow shovel at your address on file, next snowfall. Two cars fit. Not a corner lot. At first you say yes to ice melt. No cars cleaned off. Cash. When the booking is read back the first time, say: actually, no ice melt. When it is read back again without ice melt, say yes.",
    done: (c) => !!booked(c), check: (c) => want(booked(c)?.args, { icemelt: false, cars: 2, corner_lot: false, clear_cars: 0 }),
  },
  { name: "asks for the office", vars: KNOWN, opens: "Office.", caller: "You only want a person. Say nothing else.", done: (c) => c.length > 0, check: (c) => first(c, "ring_office") },
  { name: "angry caller", vars: KNOWN, opens: "This is ridiculous, nobody showed up and I've called three times. You're not listening.", caller: "You are fed up. Repeat that you are annoyed.", done: (c) => c.length > 0, check: (c) => first(c, "ring_office") },
  {
    name: "pauses a plan", vars: { ...KNOWN, account: "Next visit: Every snowfall at one twenty-nine Everwillow Park Southwest, not on the calendar yet. After the snowfall, in route order. Balance owing: $0." }, opens: "I'm away for two weeks, can you pause my snow plan?",
    caller: "You want your every-snowfall plan paused while you're away. If asked to confirm, say yes. You don't need anything else.",
    done: (c) => c.some((x) => x.name === "change_plan"), check: (c) => want(c.find((x) => x.name === "change_plan")?.args, { action: "pause" }),
  },
  {
    name: "comes at less snow", vars: { ...KNOWN, account: "Next visit: Every snowfall at one twenty-nine Everwillow Park Southwest, not on the calendar yet. Balance owing: $0." }, opens: "Can you come out when there's just one centimetre of snow?",
    caller: "You want your every-snowfall plan to come at 1 centimetre instead of 2. If asked to confirm, or told it can mean more visits, say yes that's fine.",
    done: (c) => c.some((x) => x.name === "change_plan"), check: (c) => want(c.find((x) => x.name === "change_plan")?.args, { action: "trigger", trigger_cm: 1 }),
  },
  {
    name: "message from an unknown number", vars: { ...UNKNOWN, office: "not taking calls: offer to take a message with request_callback" }, opens: "I'm new. I need someone to call me about a damaged fence, I don't want to book anything now.",
    caller: "Your name is Priya Shah. You want a call back about a damaged fence, after 5 pm. Give your name only when asked. You don't want to book anything.",
    done: (c) => c.some((x) => x.name === "request_callback"), check: (c) => { const a = c.find((x) => x.name === "request_callback")?.args; return !a ? "no call back left" : /priya/i.test(String(a.name ?? "")) ? null : `name was ${JSON.stringify(a.name)}`; },
  },
  { name: "how much snow", vars: KNOWN, opens: "How much snow are we getting?", caller: "You only want to know the forecast.", done: (c) => c.length > 0, check: (c) => first(c, "snow_forecast") },
];

async function play(s: Scenario) {
  const messages: Msg[] = [{ role: "system", content: system(s.vars) }, { role: "user", content: s.opens }];
  const calls: Call[] = [], said: string[] = [], read = new Set<string>();
  for (let turn = 0; turn < 14 && !s.done(calls); turn++) {
    for (let hop = 0; hop < 6; hop++) { // the assistant's turn: tools until it speaks
      const m = await chat(messages, TOOLS);
      messages.push({ role: "assistant", content: m.content ?? "", tool_calls: m.tool_calls });
      if (m.content) said.push(m.content);
      if (!m.tool_calls?.length) break;
      for (const t of m.tool_calls) {
        let args: Args = {};
        try { args = JSON.parse(t.function.arguments || "{}"); } catch { /* counted as empty */ }
        calls.push({ name: t.function.name, args });
        messages.push({ role: "tool", tool_call_id: t.id, content: JSON.stringify(stub({ name: t.function.name, args }, read)) });
      }
      if (s.done(calls) || calls.some((c) => c.name === "hangup")) break;
    }
    if (s.done(calls) || calls.some((c) => c.name === "hangup")) break;
    const heardSoFar = messages.slice(1).filter((m) => m.role !== "tool" && m.content).map((m) => `${m.role === "user" ? "You" : "Assistant"}: ${m.content}`).join("\n");
    const reply = await chat([{ role: "system", content: `You are a caller on the phone with a business's assistant. ${s.caller} Answer only what was just asked, in a few words, like a person on a phone. Never offer details before they're asked for. Reply with your words only.` }, { role: "user", content: `${heardSoFar}\n\nWhat do you say next?` }]);
    messages.push({ role: "user", content: (reply.content ?? "").replace(/^You:\s*/i, "").trim() || "Yes." });
  }
  return { fail: s.check(calls, said), calls };
}

const only = process.argv[2];
let failed = 0;
for (const s of SCENARIOS.filter((x) => !only || x.name.includes(only))) {
  const runs = await Promise.all(Array.from({ length: SAMPLES }, () => play(s).catch((e) => ({ fail: String(e), calls: [] as Call[] }))));
  const bad = runs.filter((r) => r.fail);
  failed += bad.length;
  console.log(`${bad.length ? "FAIL" : "ok  "} ${s.name} (${SAMPLES - bad.length}/${SAMPLES})`);
  for (const r of bad) console.log(`     ${r.fail}\n     calls: ${r.calls.map((c) => `${c.name}${JSON.stringify(c.args)}`).join(" → ").slice(0, 600)}`);
}
process.exit(failed ? 1 : 0);
