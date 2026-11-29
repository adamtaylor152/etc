// Answering in the browser opens the caller's page. Telnyx is faked: its socket logs the phone in, then rings it.
import { expect, test } from "@playwright/test";
import { newClient, STATE } from "./helpers";

test.use({ storageState: STATE.owner, permissions: ["microphone"], launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

// The browser phone shows only where it is set up; run with the TELNYX_* variables set (any values).
test.skip(!process.env.TELNYX_SOFTPHONE_CONNECTION_ID, "browser phone not set up");

test("answering a call opens the customer", async ({ page }) => {
  const c = await newClient(page, "Caller");
  const call = { id: "call-1", direction: "IN", state: "RINGING", mine: false, here: false, offered: false, returning: false, by: null, onHold: false, target: null, leaving: false, since: new Date().toISOString(), card: { name: c.name, number: "403-555-0100", known: true, href: `/clients/${c.id}` } };
  let calls: object[] = [];
  await page.route("**/api/phone/state", (r) => r.fulfill({ json: { enabled: true, calls, people: [], office: false } }));
  await page.route("**/api/phone/token", (r) => r.fulfill({ json: { token: "h.e30.s" } }));
  let ring = () => {};
  await page.routeWebSocket(/telnyx\.com/, (ws) => {
    ring = () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 900, method: "telnyx_rtc.invite", params: {
      callID: "11111111-1111-4111-8111-111111111111", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n", caller_id_number: "+14035550100", caller_id_name: "", callee_id_number: "x", callee_id_name: "", telnyx_session_id: "s", telnyx_leg_id: "l",
      dialogParams: { custom_headers: [{ name: "X-Etc-Call", value: "call-1" }] },
    } }));
    ws.onMessage((raw) => {
      const m = JSON.parse(String(raw)) as { id: unknown; method?: string };
      if (!m.method) return;
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { message: "ok", sessid: "s1" } }));
      if (m.method === "login") ws.send(JSON.stringify({ jsonrpc: "2.0", id: 901, method: "telnyx_rtc.gatewayState", params: {}, result: { params: { state: "REGED" } } })); // registered
    });
  });
  await page.goto("/schedule");
  await page.getByRole("button", { name: "Phone, off" }).click();
  await page.getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(page.getByRole("button", { name: "Phone, on" })).toBeVisible();
  calls = [call];
  ring();
  await page.getByRole("region", { name: "Phone" }).getByRole("button", { name: "Answer" }).click();
  await expect(page).toHaveURL(new RegExp(`/clients/${c.id}$`));
  await expect(page.getByRole("heading", { level: 1, name: c.name })).toBeVisible();
});
