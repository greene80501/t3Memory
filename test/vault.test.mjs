import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  T3MemoryDatabase,
  decryptBuffer,
  decryptDatabaseFile,
  encryptBuffer,
  encryptDatabaseFile,
  getEncryptedDbPath,
  isVaultEncrypted,
} from '../dist/lib.mjs';
import { cleanupTempDir, hermeticEnv, makeConv, makeTempDir, runCli } from './helpers.mjs';

test('AES-256-GCM buffer envelope round-trips and rejects wrong passphrase or tampering', () => {
  const plain = Buffer.from('sensitive conversation transcript payload');
  const enc = encryptBuffer(plain, 'correct-horse-battery-staple');
  assert.ok(!enc.includes(plain));
  assert.deepEqual(decryptBuffer(enc, 'correct-horse-battery-staple'), plain);

  assert.throws(() => decryptBuffer(enc, 'wrong-passphrase'), /invalid passphrase/i);

  const tampered = Buffer.from(enc);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptBuffer(tampered, 'correct-horse-battery-staple'), /invalid passphrase/i);
});

test('encrypt/decrypt CLI + transparent T3MemoryDatabase open/write/close vault lifecycle', async () => {
  const tmp = makeTempDir();
  const dbPath = path.join(tmp, 'memory.sqlite');
  const keyFile = path.join(tmp, 'vault.key');
  fs.writeFileSync(keyFile, 'super-secret-vault-passphrase-2026\n', { mode: 0o600 });

  try {
    // 1. Seed a normal plaintext database
    const db1 = new T3MemoryDatabase(dbPath);
    db1.upsertConversations([makeConv('codex', 'enc-1', { title: 'Encrypted Secret Architecture' })]);
    db1.close();
    assert.equal(fs.existsSync(dbPath), true);

    // 2. Encrypt via CLI
    const encRes = await runCli(['encrypt', '--key-file', keyFile], hermeticEnv(tmp));
    assert.equal(encRes.code, 0, encRes.stderr);
    assert.equal(fs.existsSync(dbPath), false, 'plaintext DB removed');
    assert.equal(fs.existsSync(getEncryptedDbPath(dbPath)), true, 'encrypted vault exists');
    assert.equal(isVaultEncrypted(dbPath), true);

    // 3. Opening without a key fails clearly
    const prevKey = process.env.T3MEMORY_KEY;
    const prevKeyFile = process.env.T3MEMORY_KEY_FILE;
    delete process.env.T3MEMORY_KEY;
    delete process.env.T3MEMORY_KEY_FILE;
    assert.throws(() => new T3MemoryDatabase(dbPath), /Database is encrypted/i);

    // 4. Opening with T3MEMORY_KEY_FILE unlocks transparently and persists new writes on close()
    process.env.T3MEMORY_KEY_FILE = keyFile;
    try {
      const db2 = new T3MemoryDatabase(dbPath);
      assert.equal(db2.encrypted, true);
      assert.equal(db2.searchConversations({ query: 'Encrypted Secret Architecture' }).length, 1);
      db2.upsertConversations([makeConv('claude-code', 'enc-2', { title: 'Added While Encrypted' })]);
      db2.close();
      assert.equal(fs.existsSync(dbPath), false, 'plaintext DB never left in data dir');

      // Re-open to verify write persisted inside the encrypted vault
      const db3 = new T3MemoryDatabase(dbPath);
      const hits = db3.searchConversations({ query: 'Added While Encrypted' });
      assert.ok(hits.length >= 1);
      assert.equal(hits[0].conversation.id, 'claude-code:enc-2');
      db3.close();
    } finally {
      if (prevKey === undefined) delete process.env.T3MEMORY_KEY;
      else process.env.T3MEMORY_KEY = prevKey;
      if (prevKeyFile === undefined) delete process.env.T3MEMORY_KEY_FILE;
      else process.env.T3MEMORY_KEY_FILE = prevKeyFile;
    }

    // 5. Decrypt back to plaintext via CLI
    const decRes = await runCli(['decrypt', '--key-file', keyFile], hermeticEnv(tmp));
    assert.equal(decRes.code, 0, decRes.stderr);
    assert.equal(fs.existsSync(dbPath), true);
    assert.equal(fs.existsSync(getEncryptedDbPath(dbPath)), false);

    // 6. Verify direct helper round-trip too
    encryptDatabaseFile(dbPath, 'direct-key');
    assert.equal(isVaultEncrypted(dbPath), true);
    decryptDatabaseFile(dbPath, 'direct-key');
    assert.equal(isVaultEncrypted(dbPath), false);
  } finally {
    cleanupTempDir(tmp);
  }
});
