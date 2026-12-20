// shadcn's class helper: joins class names and lets a later Tailwind class win over an earlier one of the same kind
// (`cn("h-9", size === "sm" && "h-8")` gives "h-8"). The parts in web/components/ui/ build their classes with it.
import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Our own type steps (text-2xs, text-13) and utilities (z-dropdown, h-control) must merge like Tailwind's own.
const merge = extendTailwindMerge<"z-layer">({
  extend: {
    classGroups: {
      "font-size": [{ text: ["2xs", "13"] }],
      "z-layer": ["z-dropdown", "z-overlay", "z-float", "z-toast", "z-tooltip"],
      h: ["h-control", "h-control-sm"],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return merge(clsx(inputs));
}
