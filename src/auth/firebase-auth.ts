import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getMergedConfig } from "../utils/config.js";

// Firebase CLI public OAuth credentials (from firebase-tools source code):
// https://github.com/firebase/firebase-tools/blob/master/src/api.ts#L10-L18
const FIREBASE_CLIENT_ID =
  "563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com";
const FIREBASE_CLIENT_SECRET = "j9iVZfS8kkCEFUPaAeJV0sAi";

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

// In-memory cache for the access token
let cachedAccessToken: string | null = null;
let tokenExpiresAt: number = 0;

// Account chosen with --account; undefined falls back to the `account` config
// key, then to the default account of `firebase login`.
let requestedAccount: string | undefined;

/** Hint appended to "access denied" errors. */
export const ACCOUNT_HINT =
  "If another account of the Firebase CLI owns this project, pass --account <email> (signed-in accounts: `firebase login:list`).";

interface FirebaseAccount {
  user?: { email?: string };
  tokens?: {
    refresh_token?: string;
    access_token?: string;
    expires_at?: number;
  };
}

/** `~/.config/configstore/firebase-tools.json`: the default account and the ones added with `firebase login:add`. */
interface FirebaseCliConfig extends FirebaseAccount {
  additionalAccounts?: FirebaseAccount[];
}

interface SelectedAccount {
  refreshToken: string;
  email: string;
  isDefault: boolean;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  token_type: string;
}

interface TokenErrorResponse {
  error: string;
  error_description?: string;
}

/**
 * Returns the path to the Firebase CLI config file.
 */
function getFirebaseConfigPath(): string {
  return join(homedir(), ".config", "configstore", "firebase-tools.json");
}

/**
 * Selects the account to use for the next API calls. Undefined keeps the
 * `account` config key, then the default account of `firebase login`.
 */
export function useAccount(email: string | undefined): void {
  requestedAccount = email;
  cachedAccessToken = null;
}

/**
 * Reads the Firebase CLI config file and returns the refresh token of the
 * requested account: the default account of `firebase login`, or one added
 * with `firebase login:add`. The default account of the Firebase CLI is never
 * changed. Throws a clear error if the file, the account or its token is missing.
 */
async function readAccount(email: string | undefined): Promise<SelectedAccount> {
  const configPath = getFirebaseConfigPath();

  let raw: string;
  try {
    raw = await readFile(configPath, "utf-8");
  } catch (err: unknown) {
    const error = err as NodeJS.ErrnoException;
    if (error.code === "ENOENT") {
      throw new Error(
        "Firebase CLI config not found. Run `firebase login` first to authenticate."
      );
    }
    throw new Error(
      `Failed to read Firebase CLI config at ${configPath}: ${error.message}`
    );
  }

  let config: FirebaseCliConfig;
  try {
    config = JSON.parse(raw) as FirebaseCliConfig;
  } catch {
    throw new Error(
      `Failed to parse Firebase CLI config at ${configPath}. The file may be corrupted. Try running \`firebase login\` again.`
    );
  }

  const defaultEmail = config?.user?.email ?? "";
  const isDefault = !email || email === defaultEmail;
  const account = isDefault
    ? config
    : config.additionalAccounts?.find((a) => a.user?.email === email);
  if (!account) {
    const signedIn = [defaultEmail, ...(config.additionalAccounts ?? []).map((a) => a.user?.email)]
      .filter(Boolean)
      .join(", ");
    throw new Error(
      `Account ${email} is not signed in to the Firebase CLI (signed in: ${signedIn || "none"}). Add it with \`firebase login:add\`.`
    );
  }

  const refreshToken = account.tokens?.refresh_token;
  if (!refreshToken) {
    throw new Error(
      isDefault
        ? "No refresh token found in Firebase CLI config. Run `firebase login` first to authenticate."
        : `No refresh token found for ${email}. Run \`firebase login:add\` and choose ${email}.`
    );
  }

  return { refreshToken, email: account.user?.email ?? defaultEmail, isDefault };
}

/**
 * Exchanges a refresh token for a fresh access token via Google's OAuth2 endpoint.
 */
async function refreshAccessToken(account: SelectedAccount): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: account.refreshToken,
    client_id: FIREBASE_CLIENT_ID,
    client_secret: FIREBASE_CLIENT_SECRET,
  });

  let response: Response;
  try {
    response = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  } catch (err: unknown) {
    const error = err as Error;
    throw new Error(
      `Network error while refreshing access token: ${error.message}`
    );
  }

  if (!response.ok) {
    let errorMessage = `Token refresh failed with status ${response.status}`;
    try {
      const errorBody = (await response.json()) as TokenErrorResponse;
      if (errorBody.error === "invalid_grant") {
        // Google Workspace accounts can be asked to sign in again on a fixed
        // schedule (Admin console > Security > Google Cloud session control).
        const reason = errorBody.error_description?.includes("invalid_rapt")
          ? "Google asks this account to sign in again (Google Workspace session length for Google Cloud services)"
          : "Its Firebase token is invalid or expired";
        const fix = account.isDefault
          ? "`firebase login --reauth`"
          : `\`firebase login:add\` and choose ${account.email}`;
        errorMessage = `${account.email}: ${reason}. Run ${fix} to sign in again.`;
      } else {
        errorMessage = `Token refresh failed: ${errorBody.error}${
          errorBody.error_description
            ? ` — ${errorBody.error_description}`
            : ""
        }`;
      }
    } catch {
      // Could not parse error body, use the generic message
    }
    throw new Error(errorMessage);
  }

  let tokenData: TokenResponse;
  try {
    tokenData = (await response.json()) as TokenResponse;
  } catch {
    throw new Error(
      "Failed to parse token response from Google OAuth2 endpoint."
    );
  }

  if (!tokenData.access_token) {
    throw new Error(
      "No access token returned from Google OAuth2 endpoint. Try running `firebase login` again."
    );
  }

  // Cache the token with a safety margin of 60 seconds before actual expiry
  cachedAccessToken = tokenData.access_token;
  tokenExpiresAt = Date.now() + (tokenData.expires_in - 60) * 1000;

  return tokenData.access_token;
}

/**
 * Returns a valid Firebase access token for the selected account.
 *
 * - Account: --account, else the `account` config key, else the default
 *   account of `firebase login`
 * - Uses the in-memory cached access token if it's still valid
 * - Otherwise refreshes the token via Google's OAuth2 endpoint
 *
 * @throws Error if the account is not signed in or the token cannot be refreshed
 */
export async function getAccessToken(): Promise<string> {
  // Return cached token if still valid
  if (cachedAccessToken && Date.now() < tokenExpiresAt) {
    return cachedAccessToken;
  }

  const email = requestedAccount ?? (await getMergedConfig()).account;
  return refreshAccessToken(await readAccount(email));
}
