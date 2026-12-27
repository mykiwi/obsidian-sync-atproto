/**
 * The wizard steps, in order.
 */
export const WIZARD_STEPS = [
  "connect",
  "create-or-join",
  "secret",
  "first-sync",
] as const;

/**
 * The possible wizard steps.
 */
export type WizardStep = (typeof WIZARD_STEPS)[number];

/**
 * The next wizard step.
 *
 * @param step The current step taken.
 * @returns The next step, or `null` at the end of the wizard.
 */
export function nextStep(step: WizardStep): WizardStep | null {
  const index = WIZARD_STEPS.indexOf(step);
  return index < WIZARD_STEPS.length - 1 ? WIZARD_STEPS[index + 1]! : null;
}

/**
 * The secret kind chosen.
 */
export type SecretKind = "passphrase" | "seed";

/**
 * The wizard state held.
 */
export interface WizardState {
  /**
   * The current step taken.
   */
  step: WizardStep;

  /**
   * The account handle.
   */
  handle: string;

  /**
   * The vault name chosen.
   */
  vaultName: string;

  /**
   * The secret kind chosen.
   */
  secretKind: SecretKind;
}
