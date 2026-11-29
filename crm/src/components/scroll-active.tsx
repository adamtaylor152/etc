"use client";
// Put inside a strip that scrolls sideways: brings its current item (aria-current) into view, without moving the page.
import { useEffect, useRef } from "react";

export function ScrollActive({ active }: { active: string }) {
  const here = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const strip = here.current?.parentElement, item = strip?.querySelector<HTMLElement>("[aria-current]");
    if (!strip || !item) return;
    const s = strip.getBoundingClientRect(), i = item.getBoundingClientRect();
    strip.scrollLeft += i.left + i.width / 2 - (s.left + s.width / 2);
  }, [active]);
  return <span ref={here} hidden />;
}
