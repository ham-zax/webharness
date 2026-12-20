import {
  PASSKEY_CHALLENGE_COOKIE_NAME,
  POLL_COOKIE_NAME,
  parseCookies,
} from './constants.mjs';
import { promoteApprovedClientRecord } from './clients.mjs';
import {
  beginPasskeyAuthentication,
  beginPasskeyRegistration,
  finishPasskeyAuthentication,
  finishPasskeyRegistration,
  hasPasskeys,
  inspectPairingTicket,
  rpConfigFromExternalUrl,
} from './passkeys.mjs';
import {
  createPendingApproval,
  pollPendingApproval,
} from './pending-approvals.mjs';
import { renderPairingPage, renderUnifiedApprovalPage } from './ui.mjs';

function isSameOriginPost(req, expectedOrigin) {
  const origin = req.headers?.origin;
  if (!origin) return true;
  return origin === expectedOrigin;
}

function normalizeQueryString(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('?') || raw.length > 16384) return null;
  const params = new URLSearchParams(raw);
  if (new Set(params.keys()).size !== params.size) return null;
  if (params.get('response_type') !== 'code' || !params.get('client_id') || !params.get('redirect_uri')) {
    return null;
  }
  return { query: raw, params };
}

function buildCookieHeader(name, value, { path, maxAgeSeconds, sameSite = 'Lax', secure = false }) {
  const parts = [
    `${name}=${value}`,
    `Path=${path}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'HttpOnly',
    `SameSite=${sameSite}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function validateSelectedScopes(submittedScopes, validatedScopes) {
  if (!Array.isArray(submittedScopes) || submittedScopes.length === 0) return null;
  const validSet = new Set(validatedScopes);
  const unique = [...new Set(submittedScopes.map((s) => String(s).trim()).filter(Boolean))];
  if (unique.length === 0 || unique.some((scope) => !validSet.has(scope))) return null;
  return unique;
}

function dispatchThroughAuthRouter(req, res, next, authRouter, queryString, consentHandler) {
  const params = new URLSearchParams(queryString);
  res.locals.webHarnessConsentHandler = consentHandler;
  req.url = `/authorize${queryString}`;
  if (req.method === 'POST') {
    req.body = Object.fromEntries(params);
  }
  return authRouter(req, res, next);
}

function createMemoryRateLimiter({ windowMs = 15 * 60 * 1000, max = 40 } = {}) {
  const buckets = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
      if (buckets.size > 1000) {
        for (const [k, v] of buckets) {
          if (v.resetAt <= now) buckets.delete(k);
        }
      }
    }
    entry.count += 1;
    if (entry.count > max) {
      return res.status(429).json({ error: 'Too many requests, please try again later.' });
    }
    return next();
  };
}

/**
 * Installs WebHarness's passwordless pending-code approval and WebAuthn passkey routes
 * onto 1MCP's Express app via a single narrow hook.
 */
export function installWebHarnessAuthRoutes(app, { configDir, externalUrl, authRouter, oauthFlow, oauthProvider }) {
  const expectedOrigin = new URL(externalUrl).origin;
  const isHttps = expectedOrigin.startsWith('https:');
  const { rpID } = rpConfigFromExternalUrl(externalUrl);
  const authLimiter = createMemoryRateLimiter({ windowMs: 15 * 60 * 1000, max: 40 });
  const pollLimiter = createMemoryRateLimiter({ windowMs: 15 * 60 * 1000, max: 300 });

  const promoteClient = (clientId) => {
    try {
      if (oauthProvider?.oauthStorage?.clientDataRepository && oauthProvider?.clientsStore?.getClientKey) {
        promoteApprovedClientRecord(
          oauthProvider.oauthStorage.clientDataRepository,
          oauthProvider.clientsStore.getClientKey(clientId),
        );
      }
    } catch {
      // Promotion failure must not break an already approved redirect.
    }
  };

  // Expose unified approval page renderer to the unauthenticated /admin/oauth/authorize guard.
  app.locals.renderWebHarnessApprovalPage = (req, res, next, { hasAdminAccount = true } = {}) => {
    const queryStart = req.originalUrl.indexOf('?');
    const queryString = queryStart < 0 ? '' : req.originalUrl.slice(queryStart);
    const normalized = normalizeQueryString(queryString);
    if (!normalized) {
      return false;
    }
    dispatchThroughAuthRouter(req, res, next, authRouter, normalized.query, async (client, params, validatedScopes) => {
      const { html, csp } = renderUnifiedApprovalPage({
        client,
        callback: params.redirectUri,
        scopes: validatedScopes,
        externalUrl,
        hasPasskeys: hasPasskeys(configDir, rpID),
        hasAdminAccount,
        durable: process.env.WEBHARNESS_OAUTH_SINGLE_OWNER === '1',
        query: normalized.query,
      });
      res.set('Cache-Control', 'no-store');
      res.set('Referrer-Policy', 'no-referrer');
      res.set('Content-Security-Policy', csp);
      res.status(401).type('html').send(html);
    });
    return true;
  };

  // Phase 3: Create browser-bound pending approval request (explicit POST only).
  app.post('/admin/oauth/pending', authLimiter, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    if (!isSameOriginPost(req, expectedOrigin)) return res.status(403).json({ error: 'Forbidden origin' });
    const normalized = normalizeQueryString(req.body?.query);
    if (!normalized) return res.status(400).json({ error: 'Invalid OAuth authorization request' });
    const requestedSubset = req.body?.scopes;

    return dispatchThroughAuthRouter(req, res, next, authRouter, normalized.query, async (client, params, validatedScopes) => {
      const selectedScopes = requestedSubset === undefined
        ? validatedScopes
        : validateSelectedScopes(requestedSubset, validatedScopes);
      if (!selectedScopes) {
        return res.status(400).json({ error: 'Select at least one valid requested permission' });
      }
      try {
        const created = await createPendingApproval(configDir, externalUrl, {
          clientId: client.client_id,
          clientName: client.client_name ?? null,
          redirectUri: params.redirectUri,
          scopes: selectedScopes,
          query: normalized.query,
        });
        res.setHeader(
          'Set-Cookie',
          buildCookieHeader(POLL_COOKIE_NAME, created.pollToken, {
            path: '/admin/oauth/pending',
            maxAgeSeconds: created.expiresInSeconds,
            sameSite: 'Lax',
            secure: isHttps,
          }),
        );
        return res.status(201).json({
          userCode: created.userCode,
          expiresAt: created.expiresAt,
          expiresInSeconds: created.expiresInSeconds,
          command: `webharness approve ${created.userCode}`,
        });
      } catch (error) {
        const status = error.code === 'PENDING_LIMIT_EXCEEDED' ? 429 : 400;
        return res.status(status).json({ error: error.message });
      }
    });
  });

  // Phase 3: Poll pending approval using browser-bound HttpOnly cookie.
  app.post('/admin/oauth/pending/poll', pollLimiter, async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    if (!isSameOriginPost(req, expectedOrigin)) return res.status(403).json({ error: 'Forbidden origin' });
    const code = req.body?.code;
    const cookies = parseCookies(req.headers.cookie);
    const pollToken = cookies[POLL_COOKIE_NAME];

    try {
      const polled = await pollPendingApproval(configDir, code, pollToken);
      if (polled.status === 'forbidden') {
        return res.status(403).json({ error: 'This browser is not bound to that approval code' });
      }
      if (polled.status === 'not_found' || polled.status === 'expired' || polled.status === 'consumed') {
        return res.status(410).json({ status: 'expired', error: 'Approval code expired or already used' });
      }
      if (polled.status === 'pending') {
        return res.json({ status: 'pending', expiresAt: polled.expiresAt, remainingSeconds: polled.remainingSeconds });
      }

      const { record } = polled;
      const action = polled.status === 'approved' ? 'approve' : 'deny';
      return dispatchThroughAuthRouter(req, res, next, authRouter, record.query, async (client, _params, validatedScopes, createRequest) => {
        const selected = action === 'approve'
          ? validateSelectedScopes(record.selectedScopes, validatedScopes)
          : [];
        if (action === 'approve' && !selected) {
          return res.status(400).json({ error: 'Approved scopes are no longer valid' });
        }
        const result = await oauthFlow.submitConsent({
          authRequestId: createRequest(),
          action,
          scopes: selected,
        });
        if (!['approved_redirect', 'denied_redirect'].includes(result.status)) {
          return res.status(400).json({ error: result.errorDescription || 'Consent submission failed' });
        }
        if (result.status === 'approved_redirect') {
          promoteClient(client.client_id);
        }
        res.setHeader(
          'Set-Cookie',
          buildCookieHeader(POLL_COOKIE_NAME, '', {
            path: '/admin/oauth/pending',
            maxAgeSeconds: 0,
            sameSite: 'Lax',
            secure: isHttps,
          }),
        );
        return res.json({
          status: result.status === 'approved_redirect' ? 'approved' : 'denied',
          redirectUrl: result.redirectUrl,
        });
      });
    } catch (error) {
      return res.status(500).json({ error: error.message || 'Pending approval failed' });
    }
  });

  // Phase 4: Passkey authentication options for OAuth consent.
  app.post('/admin/oauth/passkey/options', authLimiter, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    if (!isSameOriginPost(req, expectedOrigin)) return res.status(403).json({ error: 'Forbidden origin' });
    const normalized = normalizeQueryString(req.body?.query);
    if (!normalized) return res.status(400).json({ error: 'Invalid OAuth authorization request' });
    const requestedSubset = req.body?.scopes;

    return dispatchThroughAuthRouter(req, res, next, authRouter, normalized.query, async (client, params, validatedScopes) => {
      const selectedScopes = requestedSubset === undefined
        ? validatedScopes
        : validateSelectedScopes(requestedSubset, validatedScopes);
      if (!selectedScopes) {
        return res.status(400).json({ error: 'Select at least one valid requested permission' });
      }
      try {
        const begun = await beginPasskeyAuthentication(configDir, externalUrl, {
          query: normalized.query,
          clientId: client.client_id,
          redirectUri: params.redirectUri,
          selectedScopes,
        });
        res.setHeader(
          'Set-Cookie',
          buildCookieHeader(PASSKEY_CHALLENGE_COOKIE_NAME, begun.browserToken, {
            path: '/admin/oauth/passkey',
            maxAgeSeconds: 300,
            sameSite: 'Strict',
            secure: isHttps,
          }),
        );
        return res.json({ challengeId: begun.challengeId, options: begun.options });
      } catch (error) {
        return res.status(error.statusCode || 400).json({ error: error.message });
      }
    });
  });

  // Phase 4: Verify passkey assertion and complete OAuth consent.
  app.post('/admin/oauth/passkey/verify', authLimiter, async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    if (!isSameOriginPost(req, expectedOrigin)) return res.status(403).json({ error: 'Forbidden origin' });
    const { challengeId, response, action = 'approve', scopes: submittedScopes } = req.body ?? {};
    if (!['approve', 'deny'].includes(action)) return res.status(400).json({ error: 'Invalid action' });
    const cookies = parseCookies(req.headers.cookie);
    const browserToken = cookies[PASSKEY_CHALLENGE_COOKIE_NAME];

    let verified;
    try {
      verified = await finishPasskeyAuthentication(configDir, externalUrl, challengeId, browserToken, { response });
    } catch (error) {
      return res.status(error.statusCode || 403).json({ error: error.message });
    }

    const { authPayload } = verified;
    return dispatchThroughAuthRouter(req, res, next, authRouter, authPayload.query, async (client, _params, validatedScopes, createRequest) => {
      const targetScopes = submittedScopes !== undefined ? submittedScopes : authPayload.selectedScopes;
      const selected = action === 'approve'
        ? validateSelectedScopes(targetScopes, validatedScopes)
        : [];
      if (action === 'approve' && !selected) {
        return res.status(400).json({ error: 'Select at least one valid requested permission' });
      }
      const result = await oauthFlow.submitConsent({
        authRequestId: createRequest(),
        action,
        scopes: selected,
      });
      if (!['approved_redirect', 'denied_redirect'].includes(result.status)) {
        return res.status(400).json({ error: result.errorDescription || 'Consent submission failed' });
      }
      if (result.status === 'approved_redirect') {
        promoteClient(client.client_id);
      }
      res.setHeader(
        'Set-Cookie',
        buildCookieHeader(PASSKEY_CHALLENGE_COOKIE_NAME, '', {
          path: '/admin/oauth/passkey',
          maxAgeSeconds: 0,
          sameSite: 'Strict',
          secure: isHttps,
        }),
      );
      return res.json({
        status: result.status === 'approved_redirect' ? 'approved' : 'denied',
        redirectUrl: result.redirectUrl,
      });
    });
  });

  // Phase 4: Passkey pairing routes.
  app.get('/admin/oauth/pair', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    const ticket = req.query?.ticket;
    const record = inspectPairingTicket(configDir, ticket);
    if (!record || record.origin !== expectedOrigin || record.status === 'denied' || record.status === 'confirmed') {
      return res.status(410).type('text/plain').send('Pairing link is invalid, expired, or already used.');
    }
    const { html, csp } = renderPairingPage({ ticket, record });
    res.set('Content-Security-Policy', csp);
    return res.type('html').send(html);
  });

  app.post('/admin/oauth/pair/options', authLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    if (!isSameOriginPost(req, expectedOrigin)) return res.status(403).json({ error: 'Forbidden origin' });
    try {
      const begun = await beginPasskeyRegistration(configDir, externalUrl, req.body?.ticket, { label: req.body?.label });
      return res.json(begun);
    } catch (error) {
      return res.status(error.statusCode || 400).json({ error: error.message });
    }
  });

  app.post('/admin/oauth/pair/verify', authLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    if (!isSameOriginPost(req, expectedOrigin)) return res.status(403).json({ error: 'Forbidden origin' });
    try {
      const done = await finishPasskeyRegistration(configDir, externalUrl, req.body?.ticket, {
        challengeId: req.body?.challengeId,
        response: req.body?.response,
        label: req.body?.label,
      });
      return res.json(done);
    } catch (error) {
      return res.status(error.statusCode || 400).json({ error: error.message });
    }
  });

  app.post('/admin/oauth/pair/status', pollLimiter, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    if (!isSameOriginPost(req, expectedOrigin)) return res.status(403).json({ error: 'Forbidden origin' });
    const record = inspectPairingTicket(configDir, req.body?.ticket);
    if (!record) return res.json({ status: 'expired' });
    return res.json({ status: record.status, confirmCode: record.confirmCode });
  });
}
