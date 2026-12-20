// shadcn's AlertDialog (ui.shadcn.com/docs/components/alert-dialog) on Dreamshift's tokens: a small dialog that asks
// before a step that cannot be undone. Focus starts on Cancel; Esc cancels; a click on the scrim does nothing. Built on
// Radix's Dialog, not modal for the browser (Radix's AlertDialog always is; web/surface.tsx says why that is slow):
// the scrim takes the clicks, Tab stays inside (focustrap.ts), `aria-modal` tells screen readers.
import { useRef, type ComponentProps } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { cn } from "../../lib/utils.ts";
import { buttonVariants } from "./button.tsx";
import { trapTab } from "../../focustrap.ts";

export const AlertDialog = (props: Omit<ComponentProps<typeof DialogPrimitive.Root>, "modal">) => <DialogPrimitive.Root data-slot="alert-dialog" modal={false} {...props} />;
export const AlertDialogPortal = (props: ComponentProps<typeof DialogPrimitive.Portal>) => <DialogPrimitive.Portal data-slot="alert-dialog-portal" {...props} />;

export function AlertDialogOverlay({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="alert-dialog-overlay" data-state="open" className={cn("fixed inset-0 z-float bg-(--scrim) data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0", className)} {...props} />;
}

export function AlertDialogContent({ className, onKeyDown, ...props }: ComponentProps<typeof DialogPrimitive.Content>) {
  const box = useRef<HTMLDivElement | null>(null);
  const keep = (e: Event) => e.preventDefault();
  return (
    <AlertDialogPortal>
      <AlertDialogOverlay />
      <DialogPrimitive.Content
        ref={box}
        data-slot="alert-dialog-content"
        role="alertdialog"
        aria-modal="true"
        onPointerDownOutside={keep}
        onInteractOutside={keep}
        onFocusOutside={keep}
        onOpenAutoFocus={(e) => {
          const cancel = box.current?.querySelector<HTMLElement>("[data-slot=alert-dialog-cancel]");
          if (!cancel) return;
          e.preventDefault();
          cancel.focus();
        }}
        onKeyDown={(e) => (onKeyDown?.(e), trapTab(e, box.current))}
        className={cn("fixed top-1/2 left-1/2 z-float flex w-[min(420px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-md border border-border bg-surface p-5 text-foreground shadow-lg outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-[0.98]", className)}
        {...props}
      />
    </AlertDialogPortal>
  );
}

export const AlertDialogHeader = ({ className, ...props }: ComponentProps<"div">) => <div data-slot="alert-dialog-header" className={cn("flex flex-col gap-1.5", className)} {...props} />;
export const AlertDialogFooter = ({ className, ...props }: ComponentProps<"div">) => <div data-slot="alert-dialog-footer" className={cn("flex items-center justify-end gap-2", className)} {...props} />;
export const AlertDialogTitle = ({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) => <DialogPrimitive.Title data-slot="alert-dialog-title" className={cn("m-0 text-base font-semibold", className)} {...props} />;
export const AlertDialogDescription = ({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) => <DialogPrimitive.Description data-slot="alert-dialog-description" className={cn("m-0 text-13 text-ink-muted", className)} {...props} />;

export function AlertDialogAction({ className, variant = "default", ...props }: ComponentProps<typeof DialogPrimitive.Close> & { variant?: "default" | "destructive" | "outline" }) {
  return <DialogPrimitive.Close data-slot="alert-dialog-action" className={cn(buttonVariants({ variant, size: "sm" }), className)} {...props} />;
}

export function AlertDialogCancel({ className, variant = "outline", ...props }: ComponentProps<typeof DialogPrimitive.Close> & { variant?: "outline" | "default" }) {
  return <DialogPrimitive.Close data-slot="alert-dialog-cancel" className={cn(buttonVariants({ variant, size: "sm" }), className)} {...props} />;
}
