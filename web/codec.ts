// Adapted from Oh My Pi v19.8.14 (MIT, see /omp-license.txt).
import {
  ENVELOPE_HEADER_LENGTH,
  ROOM_KEY_BYTES,
  type GuestFrame,
  type HostFrame,
} from "@oh-my-pi/pi-wire";

const IV_BYTES = 12;
const BODY_OFFSET = ENVELOPE_HEADER_LENGTH + IV_BYTES;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function importRoomKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.byteLength !== ROOM_KEY_BYTES) throw new Error("Invalid room key length");
  // parseCollabLink returns a view of just the key, not the adjacent write token.
  const key = new Uint8Array(raw.buffer as ArrayBuffer, raw.byteOffset, raw.byteLength);
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Guest envelope: zero peer ID, random IV, AES-256-GCM ciphertext and authentication tag. */
export async function seal(key: CryptoKey, frame: GuestFrame): Promise<Uint8Array<ArrayBuffer>> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = encoder.encode(JSON.stringify(frame));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  // Allocate the envelope and sealed payload together. The relay supplies the sender ID.
  const envelope = new Uint8Array(BODY_OFFSET + encrypted.byteLength);
  envelope.set(iv, ENVELOPE_HEADER_LENGTH);
  envelope.set(new Uint8Array(encrypted), BODY_OFFSET);
  return envelope;
}

export async function open(key: CryptoKey, envelope: ArrayBuffer): Promise<HostFrame> {
  const iv = new Uint8Array(envelope, ENVELOPE_HEADER_LENGTH, IV_BYTES);
  const ciphertext = new Uint8Array(envelope, BODY_OFFSET);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  return JSON.parse(decoder.decode(plaintext)) as HostFrame;
}
