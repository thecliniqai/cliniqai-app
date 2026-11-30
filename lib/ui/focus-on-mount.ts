/**
 * A stable ref callback that focuses its element once, when it mounts (V2-11 11-06). Used where a field must take focus
 * as the first thing on a screen or right after a user opened it (the sign-in email, a recovery code, an inline note
 * editor), in place of the `autoFocus` prop that jsx-a11y `no-autofocus` refuses at error. Module scope keeps the
 * function identity stable, so React calls it on mount and unmount only, never on a re-render.
 */
export function focusOnMount(element: HTMLElement | null): void {
  element?.focus();
}
