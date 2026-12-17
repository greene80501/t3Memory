import assert from 'node:assert/strict';
import test from 'node:test';
import { containsPotentialSecret, redactSecrets } from '../dist/lib.mjs';

test('redacts .env dumps without breaking placeholders or non-secret numeric vars', () => {
  const dump = [
    'DATABASE_URL=postgres://admin:S3cretPass99!@db.internal:5432/prod',
    'REDIS_PASSWORD=r3dis_prod_secret_val',
    'JWT_SECRET="ultra-secret-signing-value"',
    'STRIPE_WEBHOOK_SECRET=whsec_1234567890abcdefghijklmnop',
    'API_KEY=${MY_API_KEY}',
    'DB_PASS=placeholder',
    'MAX_TOKENS=4096',
    'PORT=8080',
  ].join('\n');

  const out = redactSecrets(dump);
  assert.ok(!out.includes('S3cretPass99!'));
  assert.ok(out.includes('postgres://admin:[REDACTED:connection-password]@db.internal:5432/prod'));
  assert.ok(!out.includes('r3dis_prod_secret_val'));
  assert.ok(out.includes('REDIS_PASSWORD=[REDACTED:env-secret]'));
  assert.ok(!out.includes('ultra-secret-signing-value'));
  assert.ok(out.includes('JWT_SECRET="[REDACTED:env-secret]"'));
  assert.ok(!out.includes('whsec_1234567890'));
  assert.ok(out.includes('API_KEY=${MY_API_KEY}'), 'env template preserved');
  assert.ok(out.includes('DB_PASS=placeholder'), 'placeholder preserved');
  assert.ok(out.includes('MAX_TOKENS=4096'), 'non-secret numeric var preserved');
  // Idempotent on second pass
  assert.equal(redactSecrets(out), out);
});

test('redacts database/broker connection strings while preserving host and placeholder examples', () => {
  const input = [
    'mongodb+srv://appuser:MyM0ngoP4ss@cluster0.example.net/orders?retryWrites=true',
    'redis://:topsecretrediskey@127.0.0.1:6379/0',
    'postgresql://user:password@localhost:5432/dev',
    'https://docs.example.com/guide',
  ].join('\n');

  const out = redactSecrets(input);
  assert.ok(out.includes('mongodb+srv://appuser:[REDACTED:connection-password]@cluster0.example.net/orders?retryWrites=true'));
  assert.ok(out.includes('redis://:[REDACTED:connection-password]@127.0.0.1:6379/0'));
  assert.ok(out.includes('postgresql://user:password@localhost:5432/dev'), 'literal example password preserved');
  assert.ok(out.includes('https://docs.example.com/guide'), 'regular URL untouched');
});

test('redacts Cookie, Set-Cookie, and Basic auth headers while keeping cookie flags', () => {
  const headers = [
    'Authorization: Basic dXNlcjpzdXBlcnNlY3JldA==',
    'Cookie: session_id=abc987654321xyz; csrftoken=tok_999888777',
    'Set-Cookie: sid=live_cookie_value_123; Path=/; HttpOnly; SameSite=Lax',
  ].join('\n');

  const out = redactSecrets(headers);
  assert.ok(out.includes('Authorization: Basic [REDACTED:bearer-token]'));
  assert.ok(!out.includes('abc987654321xyz'));
  assert.ok(!out.includes('tok_999888777'));
  assert.ok(out.includes('session_id=[REDACTED:cookie]'));
  assert.ok(!out.includes('live_cookie_value_123'));
  assert.ok(out.includes('Path=/; HttpOnly; SameSite=Lax'));
  assert.equal(redactSecrets(out), out);
});

test('redacts SSH passwords, PGP/PuTTY private keys, and Tailscale/npm/GitLab/HF tokens', () => {
  const input = [
    "sshpass -p 'MySshPass42!' ssh deploy@10.0.0.5",
    'SSHPASS=AnotherPass99',
    'tskey-auth-k1234567890CNTRL-abcdefghijklmnop',
    'npm_1234567890abcdefghijklmnopqrstuvwxyz',
    'glpat-1234567890abcdefghij',
    'hf_1234567890abcdefghijklmno',
    '-----BEGIN PGP PRIVATE KEY BLOCK-----\nsecretkeydatahere\n-----END PGP PRIVATE KEY BLOCK-----',
  ].join('\n');

  assert.equal(containsPotentialSecret(input), true);
  const out = redactSecrets(input);
  assert.ok(!out.includes('MySshPass42!'));
  assert.ok(!out.includes('AnotherPass99'));
  assert.ok(!out.includes('tskey-auth-'));
  assert.ok(!out.includes('npm_123456'));
  assert.ok(!out.includes('glpat-123456'));
  assert.ok(!out.includes('hf_123456'));
  assert.ok(!out.includes('secretkeydatahere'));
  assert.equal(redactSecrets(out), out);
});
