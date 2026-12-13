// One of a client's job emails as a web page: the link texted from the job screen (ops/job-messages.ts).
import { NextResponse } from "next/server";
import { env } from "@/server/env";
import { viewMessage } from "@/server/ops/job-messages";

export async function GET(_req: Request, { params }: RouteContext<"/e/[token]">) {
  const html = await viewMessage((await params).token);
  if (!html) return NextResponse.redirect(`${env.appUrl}/e/expired`);
  return new NextResponse(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } });
}
