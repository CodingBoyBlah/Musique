import { invoke } from "@tauri-apps/api/core";
import type { AuthStatus } from "../types/ipc";

/** Opens Apple's sign-in page in a private window; resolves once the account is signed in. */
export const appleSignIn = (): Promise<AuthStatus> => invoke("apple_sign_in");

/** Signs in with a pasted media-user-token (or a whole Cookie header). */
export const appleSignInWithToken = (token: string): Promise<AuthStatus> =>
  invoke("apple_sign_in_with_token", { token });

/** Closes a sign-in window that is still open, which rejects the pending appleSignIn. */
export const appleCancelSignIn = (): Promise<void> => invoke("apple_cancel_sign_in");

/** A pin on the Apple Music account that Musique can show: an album or a playlist. */
export interface ApplePin {
  id:        string;
  name:      string;
  image_url: string | null;
  type:      "playlist" | "album";
}

/** The account's Apple Music pins (albums and playlists), in Apple's order. */
export const appleLibraryPins = (): Promise<ApplePin[]> => invoke("apple_library_pins");

/** Pins or unpins on the Apple Music account. A full pin list rejects with a
 *  message starting `pin-limit`. */
export const appleSetPin = (id: string, kind: ApplePin["type"], pinned: boolean): Promise<void> =>
  invoke("apple_set_pin", { id, kind, pinned });
