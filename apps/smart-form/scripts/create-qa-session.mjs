#!/usr/bin/env node
// Prints a Playwright storage state holding a synthetic Smart Form session.
//
// The session is signed with the AUTH_SECRET given to this process. Only a
// Smart Form started with that same secret, and with the synthetic email in its
// allowlist, accepts it. No real person, account or cookie is involved.
//
// It lives here because the session format belongs to this app. The QA agent
// runs it as a separate process and never imports it.

import { encode } from 'next-auth/jwt';

const COOKIE_NAME = 'authjs.session-token';
const MAX_AGE_SECONDS = 60 * 60;

const secret = process.env.AUTH_SECRET;
const email = process.env.QA_SESSION_EMAIL;
if (!secret || !email) {
  process.stderr.write('create-qa-session: AUTH_SECRET and QA_SESSION_EMAIL are required.\n');
  process.exit(1);
}
if (!email.endsWith('.invalid')) {
  process.stderr.write('create-qa-session: QA_SESSION_EMAIL must end in .invalid, so it can never be a real person.\n');
  process.exit(1);
}

const value = await encode({
  secret,
  salt: COOKIE_NAME,
  maxAge: MAX_AGE_SECONDS,
  token: { name: 'QA Operator (synthetic)', email },
});

process.stdout.write(JSON.stringify({
  cookies: [{
    name: COOKIE_NAME,
    value,
    domain: 'localhost',
    path: '/',
    expires: Math.floor(Date.now() / 1000) + MAX_AGE_SECONDS,
    httpOnly: true,
    secure: false,
    sameSite: 'Lax',
  }],
  origins: [],
}));
