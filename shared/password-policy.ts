/**
 * The password policy, shared by the change-password dialog and the API that enforces it.
 *
 * These two used to be able to disagree: the browser could show one rule while the server
 * accepted something weaker (or rejected something the form accepted). Keeping the rules in
 * one place means the checklist the operator sees is exactly what `POST
 * /api/user/change-password` checks, and a rule can never be tightened on one side only.
 *
 * Used the same way `shared/permissions.ts` and `shared/phone.ts` are shared: imported by the
 * client for live feedback and by `server/auth.ts` as the authoritative check.
 */
import { z } from "zod";

/** Minimum length. The owner's rule is 12, not the 8 that most defaults use. */
export const PASSWORD_MIN_LENGTH = 12;

export interface PasswordRule {
  /** Stable id, used as a React key in the checklist. */
  id: string;
  /** Short label the dialog lists, e.g. "At least 12 characters". */
  label: string;
  /** Full sentence a validation error shows for this rule. */
  message: string;
  /** Does this password satisfy the rule? */
  test: (password: string) => boolean;
}

/**
 * The five rules, in the order they are explained to the operator. The tests are applied
 * to the raw password - no trimming, because a space the operator typed is a character
 * they will also have to type at the login screen.
 */
export const PASSWORD_RULES: readonly PasswordRule[] = [
  {
    id: "length",
    label: `At least ${PASSWORD_MIN_LENGTH} characters`,
    message: `Password must be at least ${PASSWORD_MIN_LENGTH} characters long`,
    test: (password) => password.length >= PASSWORD_MIN_LENGTH,
  },
  {
    id: "uppercase",
    label: "At least one uppercase letter (A-Z)",
    message: "Password must include at least one uppercase letter",
    test: (password) => /[A-Z]/.test(password),
  },
  {
    id: "lowercase",
    label: "At least one lowercase letter (a-z)",
    message: "Password must include at least one lowercase letter",
    test: (password) => /[a-z]/.test(password),
  },
  {
    id: "number",
    label: "At least one number (0-9)",
    message: "Password must include at least one number",
    test: (password) => /[0-9]/.test(password),
  },
  {
    id: "special",
    label: "At least one special character (e.g. ! @ # $ %)",
    message: "Password must include at least one special character",
    test: (password) => /[^A-Za-z0-9]/.test(password),
  },
];

/** Rules a candidate password does not satisfy yet - empty means it is acceptable. */
export function unmetPasswordRules(password: string): PasswordRule[] {
  return PASSWORD_RULES.filter((rule) => !rule.test(password));
}

/** Convenience for callers that only need a yes/no answer. */
export function isStrongPassword(password: string): boolean {
  return unmetPasswordRules(password).length === 0;
}

/**
 * A new password on its own. Only the first unmet rule is reported, so the form shows one
 * actionable sentence instead of a wall of five; the dialog's checklist covers the rest.
 */
export const passwordSchema = z
  .string({
    required_error: "Enter the new password",
    invalid_type_error: "The new password must be text",
  })
  .min(1, "Enter the new password")
  .superRefine((password, ctx) => {
    const [firstUnmet] = unmetPasswordRules(password);
    if (firstUnmet) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: firstUnmet.message });
    }
  });

/**
 * Body of `POST /api/user/change-password`.
 *
 * `confirmPassword` is part of the contract rather than a browser-only check: it is the
 * "enter it twice" rule the owner asked for, so a direct API call must satisfy it too.
 */
export const changePasswordSchema = z
  .object({
    currentPassword: z
      .string({
        required_error: "Enter your current password",
        invalid_type_error: "Your current password must be text",
      })
      .min(1, "Enter your current password"),
    newPassword: passwordSchema,
    confirmPassword: z
      .string({
        required_error: "Re-enter the new password",
        invalid_type_error: "The confirmation must be text",
      })
      .min(1, "Re-enter the new password"),
  })
  .refine((values) => values.newPassword === values.confirmPassword, {
    message: "The two passwords do not match",
    path: ["confirmPassword"],
  })
  .refine((values) => values.newPassword !== values.currentPassword, {
    message: "The new password must be different from the current password",
    path: ["newPassword"],
  });

export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

/** One-line reminder shown under the new-password field and in API suggestions. */
export const PASSWORD_POLICY_SUMMARY =
  `Use at least ${PASSWORD_MIN_LENGTH} characters with an uppercase letter, a lowercase letter, a number and a special character.`;
