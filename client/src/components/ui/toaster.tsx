import { useToast } from "@/hooks/use-toast"
import {
  Toast,
  ToastClose,
  ToastCopyButton,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from "@/components/ui/toast"

/**
 * Returns the text a toast node contributes to the clipboard, or `null` when it is not plain text.
 * Structured (JSX) content is deliberately not copied - only what the user can read as a message.
 */
function toastText(node: unknown): string | null {
  if (typeof node === "string") return node
  if (typeof node === "number") return String(node)
  return null
}

export function Toaster() {
  const { toasts } = useToast()

  return (
    <ToastProvider>
      {toasts.map(function ({ id, title, description, action, ...props }) {
        const titleText = toastText(title)
        const descriptionText = toastText(description)
        // The whole toast message - heading included - is what the copy button puts on the
        // clipboard, so a copied error keeps the context of what failed.
        const messageText =
          [titleText, descriptionText]
            .filter((part): part is string => part !== null)
            .join("\n") || null

        return (
          <Toast key={id} {...props}>
            <div className="grid min-w-0 gap-1">
              {title && (
                <div className="flex w-full min-w-0 items-start gap-2">
                  <ToastTitle className="min-w-0 flex-1">{title}</ToastTitle>
                  {/* A title-only toast has no description to host the button, so render it here. */}
                  {descriptionText === null && messageText !== null && (
                    <ToastCopyButton text={messageText} />
                  )}
                </div>
              )}
              {description &&
                (descriptionText !== null ? (
                  <ToastDescription showCopy copyText={messageText ?? undefined}>
                    {description}
                  </ToastDescription>
                ) : (
                  <ToastDescription>{description}</ToastDescription>
                ))}
            </div>
            {action}
            <ToastClose />
          </Toast>
        )
      })}
      <ToastViewport />
    </ToastProvider>
  )
}
