import { aesGcmDecrypt, aesGcmEncrypt } from "./crypto.js";

export interface Crypt {
  encrypt(value: string, purpose?: string): Promise<string>;
  decrypt(token: string, purpose?: string): Promise<string | null>;
  encryptJson<T>(value: T, purpose?: string): Promise<string>;
  decryptJson<T = unknown>(token: string, purpose?: string): Promise<T | null>;
}

/**
 * Creates a symmetric authenticated encryption helper (AES-256-GCM) scoped to `appKey`.
 */
export function createCrypt(appKey: string): Crypt {
  return {
    encrypt(value: string, purpose = "app-crypt") {
      return aesGcmEncrypt(appKey, value, purpose);
    },
    decrypt(token: string, purpose = "app-crypt") {
      return aesGcmDecrypt(appKey, token, purpose);
    },
    async encryptJson<T>(value: T, purpose = "app-crypt"): Promise<string> {
      return aesGcmEncrypt(appKey, JSON.stringify(value), purpose);
    },
    async decryptJson<T = unknown>(token: string, purpose = "app-crypt"): Promise<T | null> {
      const plain = await aesGcmDecrypt(appKey, token, purpose);
      if (plain === null) return null;
      try {
        return JSON.parse(plain) as T;
      } catch {
        return null;
      }
    },
  };
}
