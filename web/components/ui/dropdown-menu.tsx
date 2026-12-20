// shadcn's DropdownMenu on Dreamshift's tokens: Radix's menu (arrow keys, typeahead, Esc, focus back to the button,
// collision handling, a portal) with the app's look: a small card, 30 px rows, an icon first, the key at the right.
import type { ComponentProps } from "react";
import { DropdownMenu as MenuPrimitive } from "radix-ui";
import { cn } from "../../lib/utils.ts";
import { I } from "../../icons.tsx";

export const menuContent = "z-float min-w-[200px] max-w-[calc(100vw-16px)] max-h-(--radix-dropdown-menu-content-available-height) overflow-x-hidden overflow-y-auto rounded-sm border border-line bg-popover p-1 text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0";
export const menuItem = "relative flex h-[30px] w-full cursor-pointer items-center gap-2 rounded-xs px-2 text-13 whitespace-nowrap text-foreground outline-none select-none data-highlighted:bg-accent data-disabled:pointer-events-none data-disabled:opacity-45 data-[variant=destructive]:text-destructive data-[variant=destructive]:[&_svg]:text-destructive [&_svg]:size-[15px] [&_svg]:shrink-0 [&_svg]:text-ink-muted [&_kbd]:ml-auto [&_kbd]:text-ink-muted data-[state=open]:bg-accent";
export const menuLabel = "px-2 pt-1.5 pb-0.5 text-xs font-medium text-ink-muted";
export const menuSeparator = "mx-1.5 my-1 h-px bg-line";

// Not modal by default: a modal menu puts `pointer-events: none` on <body> and `aria-hidden` on the rest of the app,
// and the browser then works out the style of every node of the page again, on open and on close. With a long chat
// (100k nodes) that took about 1.5 s per click and froze the window. A click outside still closes the menu; Esc,
// arrow keys and typeahead work as before.
export const DropdownMenu = ({ modal = false, ...props }: ComponentProps<typeof MenuPrimitive.Root>) => <MenuPrimitive.Root data-slot="dropdown-menu" modal={modal} {...props} />;
export const DropdownMenuTrigger = (props: ComponentProps<typeof MenuPrimitive.Trigger>) => <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />;
export const DropdownMenuGroup = (props: ComponentProps<typeof MenuPrimitive.Group>) => <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
export const DropdownMenuSub = (props: ComponentProps<typeof MenuPrimitive.Sub>) => <MenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props} />;
export const DropdownMenuRadioGroup = (props: ComponentProps<typeof MenuPrimitive.RadioGroup>) => <MenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />;

export function DropdownMenuContent({ className, sideOffset = 4, align = "end", collisionPadding = 8, ...props }: ComponentProps<typeof MenuPrimitive.Content>) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Content data-slot="dropdown-menu-content" sideOffset={sideOffset} align={align} collisionPadding={collisionPadding} className={cn(menuContent, className)} {...props} />
    </MenuPrimitive.Portal>
  );
}

export function DropdownMenuItem({ className, variant, ...props }: ComponentProps<typeof MenuPrimitive.Item> & { variant?: "default" | "destructive" }) {
  return <MenuPrimitive.Item data-slot="dropdown-menu-item" data-variant={variant} className={cn(menuItem, className)} {...props} />;
}

export function DropdownMenuCheckboxItem({ className, children, ...props }: ComponentProps<typeof MenuPrimitive.CheckboxItem>) {
  return (
    <MenuPrimitive.CheckboxItem data-slot="dropdown-menu-checkbox-item" className={cn(menuItem, "pl-7", className)} {...props}>
      <span className="absolute left-2 grid size-4 place-items-center">
        <MenuPrimitive.ItemIndicator>
          <I.check />
        </MenuPrimitive.ItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  );
}

export function DropdownMenuRadioItem({ className, children, ...props }: ComponentProps<typeof MenuPrimitive.RadioItem>) {
  return (
    <MenuPrimitive.RadioItem data-slot="dropdown-menu-radio-item" className={cn(menuItem, "pl-7", className)} {...props}>
      <span className="absolute left-2 grid size-4 place-items-center">
        <MenuPrimitive.ItemIndicator>
          <I.check />
        </MenuPrimitive.ItemIndicator>
      </span>
      {children}
    </MenuPrimitive.RadioItem>
  );
}

export const DropdownMenuLabel = ({ className, ...props }: ComponentProps<typeof MenuPrimitive.Label>) => <MenuPrimitive.Label data-slot="dropdown-menu-label" className={cn(menuLabel, className)} {...props} />;
export const DropdownMenuSeparator = ({ className, ...props }: ComponentProps<typeof MenuPrimitive.Separator>) => <MenuPrimitive.Separator data-slot="dropdown-menu-separator" className={cn(menuSeparator, className)} {...props} />;
export const DropdownMenuShortcut = ({ className, ...props }: ComponentProps<"kbd">) => <kbd data-slot="dropdown-menu-shortcut" className={cn("ml-auto", className)} {...props} />;

export function DropdownMenuSubTrigger({ className, children, ...props }: ComponentProps<typeof MenuPrimitive.SubTrigger>) {
  return (
    <MenuPrimitive.SubTrigger data-slot="dropdown-menu-sub-trigger" className={cn(menuItem, className)} {...props}>
      {children}
      <span className="ml-auto grid place-items-center text-ink-faint">
        <I.chevron />
      </span>
    </MenuPrimitive.SubTrigger>
  );
}

export function DropdownMenuSubContent({ className, collisionPadding = 8, ...props }: ComponentProps<typeof MenuPrimitive.SubContent>) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.SubContent data-slot="dropdown-menu-sub-content" collisionPadding={collisionPadding} className={cn(menuContent, "min-w-[160px]", className)} {...props} />
    </MenuPrimitive.Portal>
  );
}
