import test from 'node:test';
import assert from 'node:assert/strict';
import { assertEphemeralTarget, EPHEMERAL_OPT_IN_VALUE, EPHEMERAL_OPT_IN_VAR } from './target.js';

const optIn = { [EPHEMERAL_OPT_IN_VAR]: EPHEMERAL_OPT_IN_VALUE };

test('ephemeral target: loopback with opt-in is accepted', () => {
  assert.equal(assertEphemeralTarget({ ...optIn, SUPABASE_URL: 'http://127.0.0.1:54321' }).ok, true);
  assert.equal(assertEphemeralTarget({ ...optIn, SUPABASE_URL: 'http://localhost:54321' }).ok, true);
});

test('ephemeral target: staging, production and unidentified hosts are refused', () => {
  for (const url of [
    'https://xskgrzbteyqdufktjrjx.supabase.co',
    'https://zfzdnfwdarxucxtaojxm.supabase.co',
    'https://127.0.0.1.evil.example',
    'http://10.0.0.5:54321',
    undefined,
  ]) {
    assert.equal(assertEphemeralTarget({ ...optIn, SUPABASE_URL: url }).ok, false, String(url));
  }
});

test('ephemeral target: loopback without the explicit opt-in is refused', () => {
  assert.equal(assertEphemeralTarget({ SUPABASE_URL: 'http://127.0.0.1:54321' }).ok, false);
});

test('ephemeral target: a non-loopback direct Postgres URL alongside is refused', () => {
  const r = assertEphemeralTarget({
    ...optIn,
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_DB_URL: 'postgresql://postgres:x@db.zfzdnfwdarxucxtaojxm.supabase.co:5432/postgres',
  });
  assert.equal(r.ok, false);
});
