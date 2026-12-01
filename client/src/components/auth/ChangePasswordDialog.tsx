import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Check, KeyRound, Loader2, X } from "lucide-react";
import {
  changePasswordSchema,
  PASSWORD_RULES,
  unmetPasswordRules,
  type ChangePasswordInput,
} from "@shared/password-policy";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";

/**
 * "Change password" for whoever is signed in.
 *
 * AI Agent Note: this is available to every role, and the request carries no user id - the
 * server only ever updates the session's own row (`POST /api/user/change-password`). That is
 * why it is not part of the Users screen, which needs the `users` permission a cashier does
 * not have.
 *
 * The operator types the new password twice (`newPassword` + `confirmPassword`); the shared
 * `changePasswordSchema` rejects a mismatch and applies the same policy (12+ chars, upper,
 * lower, number, special) the API validates with. The checklist under the field turns green
 * rule by rule as they type, so the rejection is never a surprise after submit.
 */
async function requestPasswordChange(values: ChangePasswordInput): Promise<void> {
  const response = await fetch("/api/user/change-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(values),
  });

  if (response.ok) return;

  const text = await response.text();
  let message = `Could not change the password (${response.status})`;

  if (text) {
    try {
      const payload = JSON.parse(text) as { message?: unknown; suggestion?: unknown };
      if (typeof payload.message === "string" && payload.message) {
        message = payload.message;
        if (typeof payload.suggestion === "string" && payload.suggestion) {
          message = `${message} ${payload.suggestion}`;
        }
      }
    } catch {
      // Not JSON (a proxy error page, say) - the raw text is still the best description.
      message = text;
    }
  }

  throw new Error(message);
}

export function ChangePasswordDialog() {
  const [open, setOpen] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const { toast } = useToast();

  const form = useForm<ChangePasswordInput>({
    resolver: zodResolver(changePasswordSchema),
    defaultValues: {
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    },
  });

  const newPassword = form.watch("newPassword");
  // Recomputed on every keystroke: the checklist is the live answer to "is this accepted?".
  const unmetRuleIds = useMemo(
    () => new Set(unmetPasswordRules(newPassword).map((rule) => rule.id)),
    [newPassword],
  );

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      // Never keep a typed password in a closed dialog.
      form.reset();
    }
  };

  const onSubmit = async (values: ChangePasswordInput) => {
    setIsPending(true);
    try {
      await requestPasswordChange(values);
      toast({
        title: "Password updated",
        description: "Use your new password the next time you sign in.",
        variant: "success",
      });
      form.reset();
      setOpen(false);
    } catch (error) {
      toast({
        title: "Could not change password",
        description: error instanceof Error ? error.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button variant="outline" className="w-full">
          <KeyRound className="mr-2 h-4 w-4" />
          Change password
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Change password</DialogTitle>
          <DialogDescription>
            Enter your current password, then choose a new one and type it again to confirm.
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
            <FormField
              control={form.control}
              name="currentPassword"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Current Password</FormLabel>
                  <FormControl>
                    <Input type="password" autoComplete="current-password" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="newPassword"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>New Password</FormLabel>
                  <FormControl>
                    <Input type="password" autoComplete="new-password" {...field} />
                  </FormControl>
                  <FormMessage />
                  <ul className="mt-1 space-y-1" aria-label="Password requirements">
                    {PASSWORD_RULES.map((rule) => {
                      const met = !unmetRuleIds.has(rule.id);
                      return (
                        <li
                          key={rule.id}
                          className={cn(
                            "flex items-center gap-2 text-xs",
                            met ? "text-success-strong" : "text-muted-foreground",
                          )}
                        >
                          {met ? (
                            <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          ) : (
                            <X className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          )}
                          <span>{rule.label}</span>
                          <span className="sr-only">{met ? "- met" : "- not met"}</span>
                        </li>
                      );
                    })}
                  </ul>
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="confirmPassword"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Confirm New Password</FormLabel>
                  <FormControl>
                    <Input type="password" autoComplete="new-password" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => handleOpenChange(false)}
                disabled={isPending}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={isPending}>
                {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Update password
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
