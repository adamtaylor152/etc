// etc. Tap to Pay: the phone is the card reader. Pick an open invoice, the client taps a credit or Interac debit card,
// and the CRM marks the invoice paid and emails the receipt. The CRM does the money logic (../crm/src/server/ops/tap.ts);
// this app only signs in, lists, and runs Stripe Terminal's Tap to Pay.
import * as Linking from "expo-linking";
import * as SecureStore from "expo-secure-store";
import { StatusBar } from "expo-status-bar";
import { StripeTerminalProvider, requestNeededAndroidPermissions, useStripeTerminal } from "@stripe/stripe-terminal-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Platform, Pressable, SafeAreaView, StyleSheet, Text, TextInput, View } from "react-native";

type Invoice = { id: string; number: number; clientName: string; balanceCents: number; draft: boolean };
type Auth = { server: string; session: string };
type Intent = { invoiceId: string; id: string; clientSecret: string; amountCents: number };
// The CRM this build talks to. Fixed at build time, never taken from a link: a crafted link must not be able to point
// the app (and its Stripe connection) at someone else's server.
const SERVER = (process.env.EXPO_PUBLIC_CRM_URL ?? "https://app.etccrew.ca").replace(/\/$/, "");
// ponytail: simulated reader only when built with EXPO_PUBLIC_TAP_SIMULATED=1 (test keys, no Apple entitlement needed).
const SIMULATED = process.env.EXPO_PUBLIC_TAP_SIMULATED === "1";
const money = (c: number) => `$${(c / 100).toFixed(2)}`;

class SignedOut extends Error {}
async function api<T>(auth: Auth, path: string, body?: object): Promise<T> {
  const res = await fetch(`${auth.server}${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${auth.session}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) throw new SignedOut(data.error ?? "Sign in again");
  if (!res.ok) throw new Error(data.error ?? `Something went wrong (${res.status})`);
  return data as T;
}

export default function App() {
  const [auth, setAuth] = useState<Auth | null | undefined>(undefined);
  const [error, setError] = useState("");

  useEffect(() => {
    (async () => {
      // The keychain can refuse (locked device, restored backup): show the connect screen without deleting anything,
      // so the next launch can still read a good session.
      const session = await SecureStore.getItemAsync("session").catch(() => null);
      setAuth(session ? { server: SERVER, session } : null);
    })();
  }, []);

  // The link from the CRM's Settings › Tap to Pay: etcpay://pair?t=<one-time>
  const pair = useCallback(async (url: string | null) => {
    const q = url ? Linking.parse(url).queryParams : null;
    const t = typeof q?.t === "string" ? q.t : null;
    if (!t) return;
    try {
      const res = await fetch(`${SERVER}/api/tap/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ t }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return setError(data.error ?? "That link didn't work. Make a new one.");
      await SecureStore.setItemAsync("session", data.session);
      setError("");
      setAuth({ server: SERVER, session: data.session });
    } catch {
      setError("Couldn't reach the CRM. Check your connection and try the link again.");
    }
  }, []);
  useEffect(() => {
    Linking.getInitialURL().then(pair);
    const sub = Linking.addEventListener("url", (e) => pair(e.url));
    return () => sub.remove();
  }, [pair]);

  const signOut = useCallback(async () => {
    await SecureStore.deleteItemAsync("session");
    setAuth(null);
  }, []);

  if (auth === undefined) return <Center><ActivityIndicator /></Center>;
  if (!auth) {
    return (
      <Center>
        <Text style={s.h1}>etc. Tap to Pay</Text>
        <Text style={s.p}>On this phone, sign in to the CRM, open Settings › Tap to Pay, and tap “Connect this phone”.</Text>
        {!!error && <Text style={s.err}>{error}</Text>}
      </Center>
    );
  }
  const tokenProvider = async () => (await api<{ secret: string }>(auth, "/api/tap/token", {})).secret;
  return (
    <StripeTerminalProvider tokenProvider={tokenProvider} logLevel="error" localeConfig={{ type: "hardcoded", locale: "en-CA" }}>
      <Payments auth={auth} onSignedOut={signOut} />
    </StripeTerminalProvider>
  );
}

function Payments({ auth, onSignedOut }: { auth: Auth; onSignedOut: () => void }) {
  const { initialize, easyConnect, retrievePaymentIntent, processPaymentIntent, connectedReader } = useStripeTerminal();
  const [status, setStatus] = useState("Getting ready…");
  const [q, setQ] = useState("");
  const [list, setList] = useState<Invoice[]>([]);
  const [picked, setPicked] = useState<Invoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [connecting, setConnecting] = useState(true);
  // The PaymentIntent of a charge that didn't finish. Kept so the next try reuses it: after an unclear outcome (a
  // timeout) the card may already be charged, and a second intent could charge it twice.
  const [open, setOpen] = useState<Intent | null>(null);
  const searchSeq = useRef(0);

  const fail = useCallback((e: unknown) => {
    if (e instanceof SignedOut) return onSignedOut();
    setResult({ ok: false, text: e instanceof Error ? e.message : String(e) });
  }, [onSignedOut]);

  // Initialize the SDK and connect this phone as the reader (first time: Apple's Tap to Pay terms are shown).
  const connect = useCallback(async () => {
    setConnecting(true);
    try {
      setStatus("Getting ready…");
      if (Platform.OS === "android") {
        const p = await requestNeededAndroidPermissions({ accessFineLocation: { title: "Location", message: "Stripe needs your location to take card payments.", buttonPositive: "OK" } });
        if (p.error) return setStatus("Location is needed to take payments. Allow it in Settings.");
      }
      const init = await initialize();
      if (init.error) return setStatus(init.error.message);
      const { location } = await api<{ location: string }>(auth, "/api/tap/token");
      const c = await easyConnect({ discoveryMethod: "tapToPay", locationId: location, simulated: SIMULATED, merchantDisplayName: "etc.", tosAcceptancePermitted: true, autoReconnectOnUnexpectedDisconnect: true });
      setStatus(c.error ? c.error.message : "");
    } catch (e) {
      if (e instanceof SignedOut) return onSignedOut();
      setStatus(e instanceof Error ? e.message : String(e));
    } finally {
      setConnecting(false);
    }
  }, [auth, initialize, easyConnect, onSignedOut]);
  useEffect(() => { connect(); }, [connect]);

  const load = useCallback(async (text: string) => {
    const seq = ++searchSeq.current;
    try {
      const r = await api<{ invoices: Invoice[] }>(auth, `/api/tap/invoices?q=${encodeURIComponent(text)}`);
      if (seq === searchSeq.current) setList(r.invoices); // an older search finishing late doesn't replace a newer one
    } catch (e) { fail(e); }
  }, [auth, fail]);
  useEffect(() => { const t = setTimeout(() => load(q), 250); return () => clearTimeout(t); }, [q, load]);

  const settle = (id: string) => api<{ number: number; recorded: boolean }>(auth, "/api/tap/settle", { paymentIntentId: id }).catch(() => null);
  const paid = (inv: Invoice, cents: number, settled: { recorded: boolean } | null) => {
    setOpen(null);
    setResult({ ok: true, text: settled?.recorded === false ? `${money(cents)} taken, but invoice #${inv.number} is void. The owners have been emailed to refund it.` : `Paid ${money(cents)} on invoice #${inv.number}. The receipt is on its way.` });
    setPicked(null);
    load(q);
  };

  const charge = async (inv: Invoice) => {
    setBusy(true);
    setResult(null);
    try {
      let pi = open?.invoiceId === inv.id ? open : null;
      if (pi) {
        const settled = await settle(pi.id); // the last try may have gone through after all
        if (settled) return paid(inv, pi.amountCents, settled);
      } else {
        pi = { invoiceId: inv.id, ...(await api<Omit<Intent, "invoiceId">>(auth, "/api/tap/intent", { invoiceId: inv.id })) };
        setOpen(pi);
        if (pi.amountCents !== inv.balanceCents) {
          // The invoice changed since the list loaded (a draft repriced): show the real amount and ask again.
          setPicked({ ...inv, balanceCents: pi.amountCents });
          return setResult({ ok: false, text: `The amount owing is now ${money(pi.amountCents)}. Check it with the client, then charge again.` });
        }
      }
      const got = await retrievePaymentIntent(pi.clientSecret);
      if (got.error) throw new Error(got.error.message);
      if (got.paymentIntent.status === "succeeded") return paid(inv, pi.amountCents, await settle(pi.id));
      const done = await processPaymentIntent({ paymentIntent: got.paymentIntent }); // shows the Tap to Pay screen
      if (done.error) throw new Error(`${done.error.message} Charge again to retry the same payment.`);
      // Record it now. If this fails (no signal), the webhook records it anyway: the money is taken either way.
      paid(inv, pi.amountCents, await settle(pi.id));
    } catch (e) { fail(e); }
    finally { setBusy(false); }
  };

  if (!connectedReader) {
    return (
      <Center>
        <Text style={s.p}>{status || "Connecting…"}</Text>
        {!connecting && <Btn label="Try again" onPress={connect} />}
        <Pressable onPress={onSignedOut}><Text style={s.link}>Sign out</Text></Pressable>
      </Center>
    );
  }

  if (picked) {
    return (
      <Center>
        <Text style={s.p}>Invoice #{picked.number} · {picked.clientName}</Text>
        <Text style={s.amount}>{money(picked.balanceCents)}</Text>
        {busy ? <ActivityIndicator /> : <Btn label={`Charge ${money(picked.balanceCents)}`} onPress={() => charge(picked)} />}
        {!!result && <Text style={result.ok ? s.ok : s.err}>{result.text}</Text>}
        {!busy && <Pressable onPress={() => { setPicked(null); setResult(null); }}><Text style={s.link}>{open?.invoiceId === picked.id ? "Back (this charge is kept for the next try)" : "Back"}</Text></Pressable>}
      </Center>
    );
  }

  return (
    <SafeAreaView style={s.screen}>
      <StatusBar style="dark" />
      <View style={s.pad}>
        <Text style={s.h1}>Take a payment{SIMULATED ? " (test)" : ""}</Text>
        {!!result && <Text style={result.ok ? s.ok : s.err}>{result.text}</Text>}
        <TextInput style={s.input} placeholder="Client name or invoice #" value={q} onChangeText={setQ} autoCorrect={false} clearButtonMode="while-editing" />
      </View>
      <FlatList
        data={list}
        keyExtractor={(i) => i.id}
        ListEmptyComponent={<Text style={[s.p, s.pad]}>Nothing owing{q ? " for that search" : ""}.</Text>}
        renderItem={({ item }) => (
          <Pressable style={s.row} onPress={() => { setResult(null); setPicked(item); }}>
            <View style={{ flex: 1 }}>
              <Text style={s.rowTitle}>{item.clientName}</Text>
              <Text style={s.sub}>Invoice #{item.number}{item.draft ? " · draft" : ""}</Text>
            </View>
            <Text style={s.rowAmount}>{money(item.balanceCents)}</Text>
          </Pressable>
        )}
      />
      <Pressable onPress={onSignedOut} style={s.pad}><Text style={s.link}>Sign out</Text></Pressable>
    </SafeAreaView>
  );
}

const Center = ({ children }: { children: React.ReactNode }) => <SafeAreaView style={[s.screen, s.center]}><StatusBar style="dark" />{children}</SafeAreaView>;
const Btn = ({ label, onPress }: { label: string; onPress: () => void }) => <Pressable style={s.btn} onPress={onPress}><Text style={s.btnText}>{label}</Text></Pressable>;

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#fff" },
  center: { alignItems: "center", justifyContent: "center", gap: 16, padding: 24 },
  pad: { padding: 16, gap: 12 },
  h1: { fontSize: 22, fontWeight: "700" },
  p: { fontSize: 16, color: "#444", textAlign: "center" },
  sub: { fontSize: 13, color: "#666" },
  amount: { fontSize: 44, fontWeight: "700", fontVariant: ["tabular-nums"] },
  input: { borderWidth: 1, borderColor: "#ccc", borderRadius: 10, padding: 12, fontSize: 16 },
  row: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: "#ddd", minHeight: 56 },
  rowTitle: { fontSize: 16, fontWeight: "600" },
  rowAmount: { fontSize: 16, fontWeight: "600", fontVariant: ["tabular-nums"] },
  btn: { backgroundColor: "#111", borderRadius: 12, paddingVertical: 16, paddingHorizontal: 28, minWidth: 240, alignItems: "center" },
  btnText: { color: "#fff", fontSize: 18, fontWeight: "700" },
  link: { color: "#0a58ca", fontSize: 15, padding: 8 },
  ok: { color: "#137333", fontSize: 15, textAlign: "center" },
  err: { color: "#b3261e", fontSize: 15, textAlign: "center" },
});
