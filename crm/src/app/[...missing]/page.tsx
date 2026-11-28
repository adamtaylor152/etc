// Any address that isn't a page. The 404 beside this file picks the frame for whoever is asking.
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

export default function Missing() {
  notFound();
}
