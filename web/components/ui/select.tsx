// The app's dropdown on Dreamshift's tokens: a 32 px trigger with the value and a chevron, a card below it with a check on
// the picked row. Built on Radix's menu (radio items: arrow keys, typeahead, focus, collision handling, a portal), not
// on Radix's Select: that one is always modal. A modal part puts `pointer-events: none` and a scroll lock (an
// inherited CSS variable) on <body>, and the browser then works out the style of every node of the page again, on open
// and on close: ~250 ms each with a long chat open (45,000 elements). A click outside still closes the list. Its keys
// never bubble to the page or a dialog around it (React passes events up through portals).
import { createContext, useContext, type ComponentProps, type KeyboardEvent, type ReactNode } from "react";
import { DropdownMenu as MenuPrimitive } from "radix-ui";
import { cn } from "../../lib/utils.ts";
import { I } from "../../icons.tsx";

type Ctx = { value?: string; onValueChange?: (v: string) => void; disabled?: boolean; setOpen?: (open: boolean) => void };
const SelectCtx = createContext<Ctx>({});

export function Select({ value, defaultValue, onValueChange, disabled, open, onOpenChange, children }: { value?: string; defaultValue?: string; onValueChange?: (v: string) => void; disabled?: boolean; open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) {
  return (
    <SelectCtx.Provider value={{ value: value ?? defaultValue, onValueChange, disabled, setOpen: onOpenChange }}>
      <MenuPrimitive.Root data-slot="select" modal={false} open={open} onOpenChange={onOpenChange}>
        {children}
      </MenuPrimitive.Root>
    </SelectCtx.Provider>
  );
}

/** The picked option's text (the caller gives it: the list's rows are not drawn while it is closed), or the placeholder. */
export function SelectValue({ placeholder, children }: { placeholder?: ReactNode; children?: ReactNode }) {
  return <span data-slot="select-value">{children ?? placeholder}</span>;
}

export function SelectTrigger({ className, children, onKeyDown, ...props }: ComponentProps<typeof MenuPrimitive.Trigger>) {
  const { value, disabled, setOpen } = useContext(SelectCtx);
  return (
    <MenuPrimitive.Trigger
      data-slot="select-trigger"
      disabled={disabled}
      data-placeholder={value ? undefined : ""}
      // ↑ opens it too, like a listbox (the menu's own trigger opens on Enter, Space and ↓).
      onKeyDown={(e: KeyboardEvent<HTMLButtonElement>) => {
        onKeyDown?.(e);
        if (e.key === "ArrowUp" && !disabled && !e.defaultPrevented) {
          e.preventDefault();
          setOpen?.(true);
        }
      }}
      className={cn("inline-flex h-control-sm min-w-0 max-w-full items-center gap-2 rounded-sm border border-input bg-surface pr-2.5 pl-3 text-13 text-foreground shadow-xs outline-none transition-[background-color,box-shadow] hover:enabled:bg-surface-hover focus-visible:border-ink-faint focus-visible:shadow-[0_0_0_3px_color-mix(in_srgb,var(--ink-faint)_22%,transparent)] data-[state=open]:border-ink-faint data-[state=open]:shadow-[0_0_0_3px_color-mix(in_srgb,var(--ink-faint)_22%,transparent)] disabled:cursor-default disabled:opacity-50 aria-invalid:border-destructive data-placeholder:text-ink-faint [&>svg]:shrink-0 [&>svg]:text-ink-faint", className)}
      {...props}
    >
      {children}
      <span className="grid shrink-0 place-items-center text-ink-faint" aria-hidden="true">
        <I.chevronDown />
      </span>
    </MenuPrimitive.Trigger>
  );
}

// A stable ref (an inline one would run on every render and pull the focus back while the person moves through the list).
const focusPicked = (el: HTMLDivElement | null) => {
  if (el) requestAnimationFrame(() => el.querySelector<HTMLElement>("[role=menuitemradio][data-state=checked]")?.focus());
};

export function SelectContent({ className, children, collisionPadding = 8, onKeyDown, ...props }: ComponentProps<typeof MenuPrimitive.Content>) {
  const { value, onValueChange } = useContext(SelectCtx);
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Content
        data-slot="select-content"
        align="start"
        sideOffset={4}
        collisionPadding={collisionPadding}
        loop
        onKeyDown={(e) => {
          onKeyDown?.(e);
          e.stopPropagation();
        }}
        // Opens on the picked row, like a listbox (after the menu's own first focus).
        ref={focusPicked}
        className={cn("relative z-float max-h-[min(300px,var(--radix-dropdown-menu-content-available-height))] min-w-[max(var(--radix-dropdown-menu-trigger-width),180px)] max-w-[min(360px,calc(100vw-16px))] overflow-y-auto rounded-sm border border-line-soft bg-popover p-1 text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0", className)}
        {...props}
      >
        <MenuPrimitive.RadioGroup value={value ?? ""} onValueChange={(v) => onValueChange?.(v)}>
          {children}
        </MenuPrimitive.RadioGroup>
      </MenuPrimitive.Content>
    </MenuPrimitive.Portal>
  );
}

export function SelectItem({ className, children, icon, ...props }: ComponentProps<typeof MenuPrimitive.RadioItem> & { icon?: ReactNode | false }) {
  return (
    <MenuPrimitive.RadioItem data-slot="select-item" className={cn("relative flex cursor-pointer items-center gap-1.5 rounded-sm py-1.5 pr-2.5 pl-1.5 text-13 whitespace-nowrap text-foreground outline-none select-none data-highlighted:bg-accent data-disabled:cursor-default data-disabled:text-ink-faint", className)} {...props}>
      <span className="grid w-4 shrink-0 place-items-center">
        <MenuPrimitive.ItemIndicator>
          <I.check />
        </MenuPrimitive.ItemIndicator>
      </span>
      {icon !== false && icon !== undefined && <span className="select-ico grid w-[18px] shrink-0 place-items-center text-ink-muted">{icon}</span>}
      <span className="min-w-0 truncate">{children}</span>
    </MenuPrimitive.RadioItem>
  );
}

export function SelectGroup(props: ComponentProps<typeof MenuPrimitive.Group>) {
  return <MenuPrimitive.Group data-slot="select-group" {...props} />;
}

export function SelectLabel({ className, ...props }: ComponentProps<typeof MenuPrimitive.Label>) {
  return <MenuPrimitive.Label data-slot="select-label" className={cn("px-2.5 pt-2 pb-1 text-xs text-ink-muted", className)} {...props} />;
}

export function SelectSeparator({ className, ...props }: ComponentProps<typeof MenuPrimitive.Separator>) {
  return <MenuPrimitive.Separator data-slot="select-separator" className={cn("-mx-1 my-1 h-px bg-border", className)} {...props} />;
}
