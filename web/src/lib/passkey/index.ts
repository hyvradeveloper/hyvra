/**
 * Passkey ceremonies. The server owns every challenge; this file only turns WebAuthn JSON options into
 * navigator.credentials calls and the results back into the JSON the API verifies. Nothing is stored locally.
 */
import { api } from "@/lib/api/client";
import type { BuiltUserOp, Hex } from "@/lib/api/types";

const b64uToBytes = (s: string): Uint8Array<ArrayBuffer> => {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const hexToBytes = (h: string): Uint8Array<ArrayBuffer> => {
  const clean = h.slice(2);
  const out = new Uint8Array(new ArrayBuffer(clean.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const bytesToB64u = (b: ArrayBuffer): string => {
  let s = "";
  new Uint8Array(b).forEach((c) => (s += String.fromCharCode(c)));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
/** 09's challenge is either 0x-hex (UserOp hash) or base64url (login/registration). */
const challengeBytes = (c: string) => (c.startsWith("0x") ? hexToBytes(c) : b64uToBytes(c));

type CredDescriptor = { id: string; type: "public-key"; transports?: AuthenticatorTransport[] };
const descriptors = (list: unknown): PublicKeyCredentialDescriptor[] =>
  ((list as CredDescriptor[] | undefined) ?? []).map((d) => ({ ...d, id: b64uToBytes(d.id) }));

export function assertionJson(cred: PublicKeyCredential) {
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id, rawId: bytesToB64u(cred.rawId), type: "public-key" as const,
    response: {
      clientDataJSON: bytesToB64u(r.clientDataJSON), authenticatorData: bytesToB64u(r.authenticatorData),
      signature: bytesToB64u(r.signature), ...(r.userHandle ? { userHandle: bytesToB64u(r.userHandle) } : {}),
    },
    clientExtensionResults: cred.getClientExtensionResults() as Record<string, unknown>,
  };
}

async function get(challenge: string, rpId: string | undefined, allow: PublicKeyCredentialDescriptor[]) {
  const cred = (await navigator.credentials.get({
    publicKey: { challenge: challengeBytes(challenge), rpId, allowCredentials: allow, userVerification: "required", timeout: 60000 },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("PASSKEY_CANCELLED");
  return cred;
}

export async function register(): Promise<{ address: Hex }> {
  const o = (await api["account.registerOptions"]()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const cred = (await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: b64uToBytes(o.challenge),
      user: { ...o.user, id: b64uToBytes(o.user.id) },
      excludeCredentials: descriptors(o.excludeCredentials),
    } as unknown as PublicKeyCredentialCreationOptions,
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("PASSKEY_CANCELLED");
  const r = cred.response as AuthenticatorAttestationResponse;
  const reg = await api["account.register"]({
    id: cred.id, rawId: bytesToB64u(cred.rawId), type: "public-key",
    response: { clientDataJSON: bytesToB64u(r.clientDataJSON), attestationObject: bytesToB64u(r.attestationObject), transports: r.getTransports?.() },
    clientExtensionResults: cred.getClientExtensionResults(),
  });
  // a new account still needs its session: sign in with the passkey just made
  await signIn();
  return { address: reg.address };
}

export async function signIn(): Promise<{ address: Hex }> {
  const o = (await api["auth.loginOptions"]({})) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const cred = await get(o.challenge, o.rpId, descriptors(o.allowCredentials));
  const r = await api["auth.login"]({ assertion: assertionJson(cred) });
  return { address: r.address };
}

/** WebAuthn assertion over build.challenge, then submit via account.submit (09). */
export async function signUserOp(build: BuiltUserOp): Promise<{ opHash: Hex }> {
  const id = build.prepId ?? build.id;
  if (!id) throw new Error("NO_PREPARED_OP");
  const cred = await get(build.challenge ?? build.hash /* hyper.link/unlink send only the hash: it is the challenge */, undefined, []);
  const r = await api["account.submit"]({ id, assertion: assertionJson(cred) });
  return { opHash: r.userOpHash };
}
