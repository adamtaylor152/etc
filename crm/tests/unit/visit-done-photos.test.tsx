// "All done" email: every before and after photo up to six of each (stairs, walk, driveway), not just the first two.
import { render } from "@react-email/render";
import { describe, expect, it } from "vitest";
import { VisitDone } from "@/emails/visit";

const photos = (kind: "BEFORE" | "AFTER", n: number) => Array.from({ length: n }, (_, i) => ({ kind, url: `https://x.test/${kind}/${i}` }));
const count = (html: string, alt: string) => html.split(`alt="${alt}"`).length - 1;

describe("all done photos", () => {
  it("shows up to six of each kind", async () => {
    const html = await render(<VisitDone name="Dana Fox" address="1 A St" when="Tue" what="Snow clearing" snow art="https://x.test/email" photos={[...photos("BEFORE", 3), ...photos("AFTER", 8)]}
      video={null} stats={[]} reportUrl="https://x.test/v/t" site="https://x.test" phone="403" d={null} />);
    expect(count(html, "Before")).toBe(3);
    expect(count(html, "After")).toBe(6);
  });
});
