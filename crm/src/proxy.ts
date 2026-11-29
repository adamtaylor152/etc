// Tells requireUser (server/auth.ts) which page was asked for, so signing in comes back to it. It decides nothing.
import { NextResponse, type NextRequest } from "next/server";

export function proxy(req: NextRequest) {
  const headers = new Headers(req.headers);
  headers.set("x-page", req.nextUrl.pathname + req.nextUrl.search); // replaces whatever the caller sent
  return NextResponse.next({ request: { headers } });
}

// Pages only. Not a request with a body: a form that carries a file would be held here first.
export const config = { matcher: [{ source: "/((?!api/|_next/|.*\\.).*)", missing: [{ type: "header", key: "content-type" }] }] };
