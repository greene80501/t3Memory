import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getDbPath } from './config.js';

const VAULT_MAGIC = Buffer.from('T3MV1\0', 'ascii'); // 6 bytes
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;

export function getEncryptedDbPath(plainDbPath = getDbPath()): string {
  return `${plainDbPath}.enc`;
}

export function isVaultEncrypted(plainDbPath = getDbPath()): boolean {
  return fs.existsSync(getEncryptedDbPath(plainDbPath)) && !fs.existsSync(plainDbPath);
}

/**
 * Resolve the vault passphrase from explicit options or environment variables.
 * Priority: opts.key -> opts.keyFile -> T3MEMORY_KEY -> T3MEMORY_KEY_FILE.
 */
export function resolveVaultPassphrase(opts?: { key?: string; keyFile?: string }): string | null {
  const direct = opts?.key?.trim();
  if (direct) return direct;

  const keyFile = opts?.keyFile?.trim() || process.env.T3MEMORY_KEY_FILE?.trim();
  if (keyFile) {
    if (!fs.existsSync(keyFile)) {
      throw new Error(`Vault key file does not exist: ${keyFile}`);
    }
    const content = fs.readFileSync(keyFile, 'utf8').trim();
    if (!content) throw new Error(`Vault key file is empty: ${keyFile}`);
    return content;
  }

  const envKey = process.env.T3MEMORY_KEY?.trim();
  if (envKey) return envKey;

  return null;
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase, salt, 32, SCRYPT_PARAMS);
}

/** Encrypt arbitrary bytes into the versioned T3MV1 AES-256-GCM envelope. */
export function encryptBuffer(plain: Buffer, passphrase: string): Buffer {
  if (!passphrase) throw new Error('Passphrase must not be empty');
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([VAULT_MAGIC, salt, iv, tag, ciphertext]);
}

/** Decrypt a T3MV1 AES-256-GCM envelope. Throws on wrong passphrase or tampered ciphertext. */
export function decryptBuffer(blob: Buffer, passphrase: string): Buffer {
  const headerLen = VAULT_MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN;
  if (blob.length < headerLen || !blob.subarray(0, VAULT_MAGIC.length).equals(VAULT_MAGIC)) {
    throw new Error('Not a valid t3Memory encrypted database (missing T3MV1 header).');
  }
  let off = VAULT_MAGIC.length;
  const salt = blob.subarray(off, off + SALT_LEN);
  off += SALT_LEN;
  const iv = blob.subarray(off, off + IV_LEN);
  off += IV_LEN;
  const tag = blob.subarray(off, off + TAG_LEN);
  off += TAG_LEN;
  const ciphertext = blob.subarray(off);

  const key = deriveKey(passphrase, salt);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('Failed to decrypt database: invalid passphrase or corrupted file.');
  }
}

/** Best-effort overwrite with random bytes before unlinking a sensitive file (and SQLite WAL sidecars). */
export function secureWipeFile(filePath: string): void {
  for (const target of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    if (!fs.existsSync(target)) continue;
    try {
      const size = fs.statSync(target).size;
      if (size > 0) {
        const fd = fs.openSync(target, 'r+');
        try {
          const chunk = crypto.randomBytes(Math.min(size, 65536));
          let written = 0;
          while (written < size) {
            const len = Math.min(chunk.length, size - written);
            fs.writeSync(fd, chunk, 0, len, written);
            written += len;
          }
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      // ignore overwrite failure and still unlink
    }
    try {
      fs.unlinkSync(target);
    } catch {
      // best effort
    }
  }
}

function checkpointSqlite(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }
}

export function writeEncryptedAtomically(plainDbPath: string, encPath: string, passphrase: string): void {
  const plainBytes = fs.readFileSync(plainDbPath);
  if (plainBytes.length < SQLITE_HEADER.length || !plainBytes.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    throw new Error(`Refusing to encrypt non-SQLite file: ${plainDbPath}`);
  }
  const encrypted = encryptBuffer(plainBytes, passphrase);
  // Verify round-trip before replacing on disk
  const verify = decryptBuffer(encrypted, passphrase);
  if (!verify.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    throw new Error('Post-encrypt verification failed');
  }
  const tmpPath = `${encPath}.tmp-${process.pid}-${Date.now()}`;
  fs.mkdirSync(path.dirname(encPath), { recursive: true });
  fs.writeFileSync(tmpPath, encrypted, { mode: 0o600 });
  fs.renameSync(tmpPath, encPath);
}

/**
 * Encrypt an existing plaintext `memory.sqlite` to `memory.sqlite.enc` using AES-256-GCM,
 * verify decryption, then wipe the plaintext DB and WAL/SHM sidecars.
 */
export function encryptDatabaseFile(
  plainDbPath: string,
  passphrase: string,
): { encPath: string; bytes: number } {
  if (!fs.existsSync(plainDbPath)) {
    throw new Error(`Plaintext database not found: ${plainDbPath}`);
  }
  const encPath = getEncryptedDbPath(plainDbPath);
  checkpointSqlite(plainDbPath);
  writeEncryptedAtomically(plainDbPath, encPath, passphrase);
  const bytes = fs.statSync(encPath).size;
  secureWipeFile(plainDbPath);
  return { encPath, bytes };
}

/**
 * Decrypt `memory.sqlite.enc` back to plaintext `memory.sqlite` and remove the `.enc` file.
 */
export function decryptDatabaseFile(
  plainDbPath: string,
  passphrase: string,
): { plainPath: string; bytes: number } {
  const encPath = getEncryptedDbPath(plainDbPath);
  if (!fs.existsSync(encPath)) {
    throw new Error(`Encrypted database not found: ${encPath}`);
  }
  const blob = fs.readFileSync(encPath);
  const plain = decryptBuffer(blob, passphrase);
  if (plain.length < SQLITE_HEADER.length || !plain.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    throw new Error('Decrypted payload is not a valid SQLite database.');
  }
  const tmpPath = `${plainDbPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, plain, { mode: 0o600 });
  fs.renameSync(tmpPath, plainDbPath);
  fs.unlinkSync(encPath);
  return { plainPath: plainDbPath, bytes: plain.length };
}

export interface VaultSession {
  encPath: string;
  passphrase: string;
  tempDir: string;
  tempDbPath: string;
}

/** Decrypt `encPath` into an isolated temp SQLite file for runtime access. */
export function openVaultSession(encPath: string, passphrase: string): VaultSession {
  const blob = fs.readFileSync(encPath);
  const plain = decryptBuffer(blob, passphrase);
  if (plain.length < SQLITE_HEADER.length || !plain.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    throw new Error('Decrypted vault is not a valid SQLite database.');
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3mem-vault-'));
  try {
    fs.chmodSync(tempDir, 0o700);
  } catch {
    // Windows ignores POSIX chmod
  }
  const tempDbPath = path.join(tempDir, 'memory.sqlite');
  fs.writeFileSync(tempDbPath, plain, { mode: 0o600 });
  return { encPath, passphrase, tempDir, tempDbPath };
}

/** Re-encrypt the temp SQLite file atomically back to `encPath` and wipe the temp directory. */
export function closeVaultSession(session: VaultSession): void {
  try {
    writeEncryptedAtomically(session.tempDbPath, session.encPath, session.passphrase);
  } finally {
    secureWipeFile(session.tempDbPath);
    try {
      fs.rmSync(session.tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // best effort
    }
  }
}
