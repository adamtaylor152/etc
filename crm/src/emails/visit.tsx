import type { InvoiceEmailData } from "./invoice";
import { BigButton, BLUE, BODY_FONT, Button, EtcEmail, Eyebrow, FONT, Footer, H1, Header, INK_SOFT, Intro, LINE, NAVY, P, SKY, Table, TINT, Tips, firstName } from "./ui";

type Photo = { url: string; kind: "BEFORE" | "AFTER" };
export type VisitDoneProps = {
  name: string; address: string; when: string; what: string; snow: boolean; photos: Photo[]; reportUrl: string; art: string; // art: where the pictures are (".../email")
  video: { gif: string; upright: boolean; playable: boolean } | null; stats: { label: string; value: string }[];
  site: string; phone: string; d: InvoiceEmailData | null; paid?: boolean; // the visit's invoice: this email is sent in its place
};

/** Photos of each kind the email carries: more is a heavy email; the report has them all. */
const MAX_PHOTOS = 6;

function PhotoRow({ label, photos }: { label: string; photos: Photo[] }) {
  if (!photos.length) return null;
  return (
    <tr>
      <td className="px" style={{ padding: "0 32px 18px" }}>
        <div style={{ fontFamily: BODY_FONT, fontSize: 12, fontWeight: 600, letterSpacing: "1px", textTransform: "uppercase", color: INK_SOFT, marginBottom: 8 }}>{label}</div>
        {/* Two a row, up to MAX_PHOTOS of each (stairs, walk, driveway...); "See all the photos" has every one. */}
        {Array.from({ length: Math.ceil(Math.min(photos.length, MAX_PHOTOS) / 2) }, (_, r) => (
          <Table key={r} style={r ? { marginTop: 6 } : undefined}>
            <tr>
              {[photos[r * 2], photos[r * 2 + 1]].map((p, i) => (
                <td key={p?.url ?? i} width="50%" style={{ padding: i ? "0 0 0 3px" : "0 3px 0 0" }}>
                  {p && <img src={p.url} width={256} alt={label} style={{ display: "block", width: "100%", height: "auto", borderRadius: 10, border: 0 }} />}
                </td>
              ))}
            </tr>
          </Table>
        ))}
      </td>
    </tr>
  );
}

/** The invoice as a till slip: what was done, what it came to, and whether it's paid. */
function Receipt({ d, paid }: { d: InvoiceEmailData; paid: boolean }) {
  const dash = "2px dashed #c9d5e8", row = { fontFamily: BODY_FONT, fontSize: 15, color: NAVY, padding: "9px 0" };
  return (
    <Table style={{ border: `1px solid ${LINE}`, borderRadius: 16, background: TINT }}>
      <tr><td style={{ padding: "20px 24px 6px" }}>
        <Table>
          <tr>
            <td style={{ fontFamily: FONT, fontSize: 18, fontWeight: 700, color: NAVY }}>{paid ? "Your receipt" : "Your charges"}</td>
            <td align="right" style={{ fontFamily: BODY_FONT, fontSize: 13, color: INK_SOFT }}>Invoice #{d.number}</td>
          </tr>
        </Table>
      </td></tr>
      <tr><td style={{ padding: "8px 24px 4px" }}>
        <Table>
          {d.lines.map((l, i) => (
            <tr key={i}>
              <td style={{ ...row, borderTop: i ? undefined : dash, paddingTop: i ? 9 : 14 }}>{l.name}</td>
              <td align="right" style={{ ...row, borderTop: i ? undefined : dash, paddingTop: i ? 9 : 14, fontWeight: 600, whiteSpace: "nowrap" }}>{l.amount}</td>
            </tr>
          ))}
          {d.discount && <tr><td style={{ ...row, color: "#1a8752" }}>Discount</td><td align="right" style={{ ...row, color: "#1a8752", fontWeight: 600 }}>−{d.discount}</td></tr>}
          {d.paid && !paid && <tr><td style={{ ...row, color: INK_SOFT }}>Paid so far</td><td align="right" style={{ ...row, color: INK_SOFT }}>−{d.paid}</td></tr>}
        </Table>
      </td></tr>
      <tr><td style={{ padding: "6px 24px 20px" }}>
        <Table style={{ borderTop: dash }}>
          <tr>
            <td style={{ paddingTop: 16, fontFamily: BODY_FONT, fontSize: 14, color: INK_SOFT }}>
              <span style={{ display: "block", fontFamily: FONT, fontSize: 16, fontWeight: 700, color: NAVY }}>{paid ? "Total" : d.paid ? "Balance" : "Total"}</span>{d.taxNote ?? "Tax included."}
            </td>
            <td align="right" style={{ paddingTop: 16, fontFamily: FONT, fontSize: 38, lineHeight: "42px", fontWeight: 700, color: NAVY, whiteSpace: "nowrap" }}>{paid ? d.total : d.balance}</td>
          </tr>
          {paid && <tr><td colSpan={2} align="right" style={{ paddingTop: 8 }}><span style={{ display: "inline-block", border: "3px solid #1fa463", borderRadius: 10, padding: "4px 14px", fontFamily: FONT, fontSize: 18, fontWeight: 700, letterSpacing: "3px", color: "#1fa463" }}>PAID</span></td></tr>}
        </Table>
      </td></tr>
    </Table>
  );
}

function Pay({ d }: { d: InvoiceEmailData }) {
  const soft = { margin: "16px 0 0", fontFamily: BODY_FONT, fontSize: 14, lineHeight: 1.6, color: INK_SOFT };
  const etransfer = d.etransferEmail && <>e-Transfer <b style={{ color: NAVY }}>{d.balance}</b> to <a href={`mailto:${d.etransferEmail}`} style={{ color: BLUE, fontWeight: 600 }}>{d.etransferEmail}</a> with <b style={{ color: NAVY }}>{d.etransferRef}</b> in the message</>;
  return (
    <tr><td className="px" style={{ padding: "18px 32px 0" }}>
      {d.autoPay
        ? <>
            <p style={{ margin: "0 0 14px", fontFamily: BODY_FONT, fontSize: 16, lineHeight: 1.5, fontWeight: 600, color: NAVY }}>{d.autoPay.retry ? `We'll try your ${d.autoPay.card} again on ${d.autoPay.on}.` : `We'll charge your ${d.autoPay.card} on ${d.autoPay.on}. There's nothing you need to do.`}</p>
            <BigButton href={d.payUrl} label="View invoice" />
            <p style={soft}>Rather pay another way{d.tips?.length ? ", or add a tip" : ""}? {etransfer ? <>{"Send an "}{etransfer}, or pay</> : "Pay"} on the invoice page before then and the card isn&apos;t charged.</p>
          </>
        : <>
            <BigButton href={`${d.payUrl}#pay`} label={d.cardEnabled ? `Pay ${d.balance}` : `See how to pay ${d.balance}`} />
            <p style={soft}>{d.cardEnabled ? "Pay by card in a minute." : ""} {etransfer && <>{d.cardEnabled ? "Or " : "Pay by "}{etransfer}. </>}Cash to the crew works too. Due {d.due}.</p>
          </>}
    </td></tr>
  );
}

/** Up to three figures side by side (a phone has no room for more); four go two and two. */
function rows<T>(all: T[]) {
  const n = all.length === 4 ? 2 : 3;
  return Array.from({ length: Math.ceil(all.length / n) }, (_, i) => all.slice(i * n, i * n + n));
}

export function VisitDone(p: VisitDoneProps) {
  const first = firstName(p.name), d = p.d, paid = !!p.paid;
  const before = p.photos.filter((x) => x.kind === "BEFORE"), after = p.photos.filter((x) => x.kind === "AFTER");
  return (
    <EtcEmail title="All done!" preheader={`${p.what} at ${p.address} is done.${d && !paid ? ` ${d.balance} to pay.` : ""}${p.video ? " Watch the before & after." : ""}`}
      vars={{ first_name: first, service: p.what, visit_date: p.when, address: p.address, total: d?.total ?? "", balance: d?.balance ?? "", invoice_number: d ? String(d.number) : "", due_date: d?.due ?? "" }}>
      <Header right={d ? <>Invoice #{d.number}</> : "Job done"} />
      <tr><td style={{ background: NAVY, lineHeight: 0, fontSize: 0 }}><img src={`${p.art}/${p.snow ? "hero-snow" : "hero-yard"}.png`} width={600} alt="" style={{ display: "block", width: "100%", height: "auto", border: 0 }} /></td></tr>
      <tr>
        <td className="px" align="center" style={{ background: NAVY, padding: "14px 32px 30px" }}>
          <h1 className="big" style={{ margin: 0, fontFamily: FONT, fontSize: 44, lineHeight: 1.1, fontWeight: 700, letterSpacing: "-1px", color: "#ffffff" }}>All done, {first}<span style={{ color: SKY }}>.</span></h1>
          <p style={{ margin: "10px 0 0", fontFamily: BODY_FONT, fontSize: 16, lineHeight: 1.5, color: "#c9d5ee" }}>{p.what} · {p.address}<br />{p.when}</p>
        </td>
      </tr>
      {p.stats.length > 0 && (
        <tr><td style={{ background: "#1b2b4f", padding: "16px 12px" }}>
          {rows(p.stats).map((row, i) => <Table key={i} style={i ? { marginTop: 14 } : undefined}><tr>
            {row.map((s) => (
              <td key={s.label} align="center" width={`${Math.floor(100 / row.length)}%`} style={{ padding: "0 4px" }}>
                <span style={{ display: "block", fontFamily: FONT, fontSize: 22, fontWeight: 700, color: "#ffffff" }}>{s.value}</span>
                <span style={{ display: "block", fontFamily: BODY_FONT, fontSize: 12, color: "#9fb3d9" }}>{s.label}</span>
              </td>
            ))}
          </tr></Table>)}
        </td></tr>
      )}
      <tr><td className="px" style={{ padding: "28px 32px 4px" }}>
        <Intro><P style={{ margin: "0 0 18px" }}>{p.video ? "See the difference for yourself:" : before.length || after.length ? "Here's the before and after:" : "Everything on your list is finished. Thanks for having us."}</P></Intro>
      </td></tr>
      {p.video ? (
        <tr><td className="px" align="center" style={{ padding: "0 32px 24px" }}>
          <a href={`${p.reportUrl}#video`} style={{ textDecoration: "none" }}>
            <img src={p.video.gif} width={p.video.upright ? 420 : 536} alt="Before and after" style={{ display: "block", width: "100%", maxWidth: p.video.upright ? 420 : 536, height: "auto", border: 0, borderRadius: 16 }} />
          </a>
          <div style={{ height: 14, lineHeight: "14px" }}>&nbsp;</div>
          <Button href={`${p.reportUrl}#video`} label={p.video.playable ? "▶  Watch the before & after video" : "See all the photos"} bg={NAVY} />
        </td></tr>
      ) : (
        <>
          <PhotoRow label="Before" photos={before} />
          <PhotoRow label="After" photos={after} />
          <tr><td className="px" style={{ padding: "0 32px 24px" }}><Button href={p.reportUrl} label={p.photos.length ? "See all the photos" : "See your job report"} bg={NAVY} /></td></tr>
        </>
      )}
      {d && (
        <>
          {d.message && <tr><td className="px" style={{ padding: "0 32px" }}><P style={{ whiteSpace: "pre-line", color: NAVY }}>{d.message}</P></td></tr>}
          <tr><td className="px" style={{ padding: "0 32px" }}><Receipt d={d} paid={paid} /></td></tr>
          {paid
            ? <tr><td className="px" align="center" style={{ padding: "18px 32px 0" }}><P style={{ margin: 0 }}>You&apos;re all paid up. Thank you!</P></td></tr>
            : <>
                {!!d.tips?.length && <tr><td className="px" style={{ padding: "18px 32px 0" }}><Tips tips={d.tips} other={`${d.payUrl}#tip`} /></td></tr>}
                <Pay d={d} />
              </>}
        </>
      )}
      <tr><td className="px" align="center" style={{ padding: "26px 32px 0" }}><P style={{ margin: 0, fontSize: 14 }}>Every job helps Silas get to electrician school. ⚡</P></td></tr>
      <Footer site={p.site} phone={p.phone} reason={d ? "You're getting this because etc. just did a job for you. It's your invoice too." : "You're getting this because etc. just did a job for you."} />
    </EtcEmail>
  );
}

export function OwnerPhotosUploaded({ number, url }: { number: number; url: string }) {
  return (
    <EtcEmail title={`Photos for request #${number}`} preheader="A customer sent photos for a quote">
      <Header right={<>Request #{number}</>} />
      <tr>
        <td className="px" style={{ padding: "32px 40px 30px" }}>
          <Eyebrow>Photos arrived</Eyebrow>
          <H1>New photos on request #{number}</H1>
          <P>The customer added photos so you can price the job without a visit.</P>
          <Button href={url} label="Open the request" />
        </td>
      </tr>
    </EtcEmail>
  );
}

export function PhotoUploadRequest({ name, services, url, site, phone }: { name: string; services: string[]; url: string; site: string; phone: string }) {
  return (
    <EtcEmail title="Send us a few photos" preheader="Snap the job on your phone and we'll send a quote" vars={{ first_name: firstName(name), services: services.join(", ") }}>
      <Header right="Quick quote" />
      <tr>
        <td className="px" style={{ padding: "32px 40px 26px" }}>
          <Eyebrow>{services.join(", ")}</Eyebrow>
          <H1>Hi {name}, can you send a few photos?</H1>
          <Intro><P>Snap the job on your phone (no app needed) and we&apos;ll price it without a visit. A wide shot from the street plus a couple of close-ups is perfect.</P></Intro>
          <Button href={url} label="Add photos" />
        </td>
      </tr>
      <Footer site={site} phone={phone} reason="You're getting this because you asked etc. for a quote." />
    </EtcEmail>
  );
}
