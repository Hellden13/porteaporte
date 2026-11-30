// tests/handlers.test.js — Tests des handlers API avec fetch mocké
// Teste les validations, gardes d'auth et erreurs sans toucher Supabase/Stripe.
'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Readable } = require('node:stream');
const { PLATFORM_ALLOCATION_DEFAULTS } = require('../js/platform-settings-defaults');

// ─── Mock fetch global ────────────────────────────────────────────────────────
// On remplace fetch globalement par un mock contrôlable avant chaque test.

function makeFetchMock(responses) {
  // responses : Map<urlPattern, { ok, json }> ou fonction
  return async (url, opts) => {
    const entry = Object.entries(responses).find(([k]) => url.includes(k));
    if (entry) {
      const val = typeof entry[1] === 'function' ? entry[1](url, opts) : entry[1];
      return {
        ok:   val.ok !== false,
        status: val.status || (val.ok !== false ? 200 : 400),
        json: async () => val.data ?? val.json ?? {},
        text: async () => JSON.stringify(val.data ?? {}),
      };
    }
    // Défaut : 404
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }), text: async () => '' };
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function makeReq({ method = 'POST', body = {}, headers = {} } = {}) {
  return { method, body, headers: { 'content-type': 'application/json', ...headers }, url: '/api/platform' };
}

function makeRes() {
  const res = {
    _status: 200,
    _body:   null,
    _headers: {},
    status(code) { this._status = code; return this; },
    json(body)   { this._body = body; return this; },
    end()        { return this; },
    setHeader(k, v) { this._headers[k] = v; },
  };
  return res;
}

function makeStripeWebhookReq(event, secret = 'whsec_test') {
  const raw = JSON.stringify(event);
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`, 'utf8').digest('hex');
  const req = Readable.from([Buffer.from(raw)]);
  req.method = 'POST';
  req.headers = { 'stripe-signature': `t=${ts},v1=${sig}` };
  req.body = undefined;
  req.url = '/api/stripe-webhook';
  return req;
}

// ─── Tests _lib.js: insertWithSchemaFallback ──────────────────────────────────
describe('insertWithSchemaFallback', () => {
  const { insertWithSchemaFallback, sbHeaders } = require('../lib/_lib');

  test('succès au premier essai', async () => {
    global.fetch = makeFetchMock({
      '/rest/v1/livraisons': { ok: true, data: [{ id: 'abc' }] }
    });

    const result = await insertWithSchemaFallback(
      'https://sb.co/rest/v1/livraisons',
      sbHeaders('key'),
      { id: 'abc', titre: 'test' },
      []
    );
    assert.equal(result.ok, true);
  });

  test('retire la colonne manquante et réessaie', async () => {
    let callCount = 0;
    global.fetch = async (url, opts) => {
      callCount++;
      if (callCount === 1) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ message: "Could not find the 'mode_livraison' column" })
        };
      }
      return { ok: true, status: 201, json: async () => [{ id: 'ok' }] };
    };

    const result = await insertWithSchemaFallback(
      'https://sb.co/rest/v1/livraisons',
      sbHeaders('key'),
      { id: 'abc', mode_livraison: 'voiture', titre: 'test' },
      ['mode_livraison']
    );
    assert.equal(result.ok, true);
    assert.equal(callCount, 2, 'doit avoir fait 2 appels');
  });
});

// ─── Tests paiement-livraison.js ──────────────────────────────────────────────
describe('paiement-livraison handler', () => {
  const handler = require('../api/paiement-livraison');

  before(() => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_fake123';
    process.env.SUPABASE_URL = 'https://fake.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'service-key-fake';
  });

  test('OPTIONS → 200', async () => {
    const req = makeReq({ method: 'OPTIONS' });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
  });

  test('GET → 405 méthode non autorisée', async () => {
    const req = makeReq({ method: 'GET' });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 405);
  });

  test('POST sans token → 401', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: false, status: 401, data: { error: 'Unauthorized' } }
    });
    const req = makeReq({ body: { livraison_id: 'abc' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 401);
  });

  test('POST sans livraison_id → 400', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: 'user-123', email: 'test@test.com' } }
    });
    const req = makeReq({ body: {}, headers: { authorization: 'Bearer valid-token' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 400);
    assert.ok(res._body?.error?.includes('livraison_id'));
  });

  test('livraison introuvable → 404', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user':     { ok: true, data: { id: 'user-123', email: 'test@test.com' } },
      '/rest/v1/livraisons': { ok: true, data: [] }  // liste vide
    });
    const req = makeReq({
      body: { livraison_id: 'nonexistent-id' },
      headers: { authorization: 'Bearer valid-token' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 404);
  });

  test('payer une livraison d\'un autre utilisateur → 403', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: 'user-AAA', email: 'a@test.com' } },
      '/rest/v1/livraisons': {
        ok: true,
        data: [{
          id: 'liv-1',
          code: 'CODE1',
          expediteur_id: 'user-BBB',  // ← autre utilisateur
          livreur_id: null,
          prix_total: 25,
          statut: 'en_attente'
        }]
      }
    });
    const req = makeReq({
      body: { livraison_id: 'liv-1' },
      headers: { authorization: 'Bearer valid-token' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
  });

  test('livraison déjà payée → 409', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: 'user-123', email: 'test@test.com' } },
      '/rest/v1/livraisons': {
        ok: true,
        data: [{
          id: 'liv-1',
          code: 'CODE1',
          expediteur_id: 'user-123',
          prix_total: 25,
          statut: 'payee'  // ← déjà payée
        }]
      }
    });
    const req = makeReq({
      body: { livraison_id: 'liv-1' },
      headers: { authorization: 'Bearer valid-token' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 409);
  });

  test('montant invalide (0$) → 400', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: 'user-123', email: 'test@test.com' } },
      '/rest/v1/livraisons': {
        ok: true,
        data: [{
          id: 'liv-1',
          code: 'CODE1',
          expediteur_id: 'user-123',
          prix_total: 0,   // ← montant nul
          statut: 'en_attente'
        }]
      }
    });
    const req = makeReq({
      body: { livraison_id: 'liv-1' },
      headers: { authorization: 'Bearer valid-token' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 400);
  });

  test('nouveau PaymentIntent non confirme ne publie pas la livraison aux livreurs', async () => {
    const calls = [];
    global.fetch = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body || '' });
      if (url.includes('/auth/v1/user')) {
        return { ok: true, status: 200, json: async () => ({ id: 'user-123', email: 'e@test.com' }) };
      }
      if (url.includes('/rest/v1/livraisons') && (opts.method || 'GET') === 'GET') {
        return { ok: true, status: 200, json: async () => [{ id: 'liv-1', code: 'L1', expediteur_id: 'user-123', prix_total: 5.60, statut: 'en_attente' }] };
      }
      if (url.includes('/rest/v1/transactions?livraison_id=eq.liv-1')) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (url === 'https://api.stripe.com/v1/payment_intents' && opts.method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ id: 'pi_new', client_secret: 'cs_new', status: 'requires_payment_method', amount: 560, currency: 'cad' }) };
      }
      if (url.includes('/rest/v1/transactions') && opts.method === 'POST') {
        return { ok: true, status: 201, json: async () => ({}) };
      }
      if (url.includes('/rest/v1/transaction_audit_events') && opts.method === 'POST') {
        return { ok: true, status: 201, json: async () => ({}) };
      }
      if (url.includes('/rest/v1/livraisons') && opts.method === 'PATCH') {
        return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }), text: async () => '' };
    };

    const req = makeReq({ body: { livraison_id: 'liv-1' }, headers: { authorization: 'Bearer valid-token' } });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 200);
    const livraisonPatch = calls.find(c => c.url.includes('/rest/v1/livraisons') && c.method === 'PATCH');
    assert.ok(livraisonPatch, 'PaymentIntent id doit etre sauvegarde sur la livraison');
    const body = JSON.parse(livraisonPatch.body);
    assert.equal(body.stripe_payment_intent, 'pi_new');
    assert.equal(body.statut, undefined, 'statut paiement_autorise interdit avant confirmation carte');
  });

  test('PaymentIntent requires_capture synchronise la livraison en paiement_autorise', async () => {
    const calls = [];
    global.fetch = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body || '' });
      if (url.includes('/auth/v1/user')) {
        return { ok: true, status: 200, json: async () => ({ id: 'user-123', email: 'e@test.com' }) };
      }
      if (url.includes('/rest/v1/livraisons') && (opts.method || 'GET') === 'GET') {
        return { ok: true, status: 200, json: async () => [{ id: 'liv-1', code: 'L1', expediteur_id: 'user-123', prix_total: 5.60, statut: 'en_attente' }] };
      }
      if (url.includes('/rest/v1/transactions?livraison_id=eq.liv-1')) {
        return { ok: true, status: 200, json: async () => [{ id: 'tx-1', stripe_id: 'pi_ready', cree_le: '2026-01-01', meta: { statut: 'requires_payment_method' } }] }; // forme réelle de la table
      }
      if (url.includes('api.stripe.com/v1/payment_intents/pi_ready')) {
        return { ok: true, status: 200, json: async () => ({ id: 'pi_ready', client_secret: 'cs_ready', status: 'requires_capture', amount: 560, currency: 'cad' }) };
      }
      if (url.includes('/rest/v1/livraisons') && opts.method === 'PATCH') {
        return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
      }
      if (url.includes('/rest/v1/transactions?id=eq.tx-1') && opts.method === 'PATCH') {
        return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }), text: async () => '' };
    };

    const req = makeReq({ body: { livraison_id: 'liv-1' }, headers: { authorization: 'Bearer valid-token' } });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 200);
    assert.equal(res._body?.already_authorized, true);
    const livraisonPatch = calls.find(c => c.url.includes('/rest/v1/livraisons') && c.method === 'PATCH');
    assert.ok(livraisonPatch, 'livraison doit etre synchronisee');
    const body = JSON.parse(livraisonPatch.body);
    assert.equal(body.statut, 'paiement_autorise');
    assert.equal(body.stripe_payment_intent, 'pi_ready');
  });
});

// ─── Tests platform.js dispatcher ─────────────────────────────────────────────
describe('vercel routing guards', () => {
  test('plan Hobby: crons quotidiens servis par cron-cleanup, et tracking-public passe par platform', () => {
    const config = JSON.parse(fs.readFileSync('vercel.json', 'utf8'));
    const apiFunctions = fs.readdirSync('api').filter((name) => name.endsWith('.js'));
    assert.ok(apiFunctions.length <= 12, `le plan Hobby accepte au plus 12 fonctions, trouvé: ${apiFunctions.length}`);
    // Hobby (doc Vercel, lue le 26 nov. 2026) : plusieurs crons permis, mais au plus une fois par jour
    // (sinon le déploiement échoue). Chaque cron passe par la fonction cron-cleanup (aucune fonction de plus).
    for (const cron of config.crons || []) {
      assert.match(cron.schedule, /^\d{1,2} \d{1,2} \* \* \*$/, `${cron.path} : une fois par jour`);
      const cible = cron.path === '/api/cron-cleanup' ? cron.path : (config.rewrites || []).find((rw) => rw.source === cron.path)?.destination;
      assert.match(String(cible), /^\/api\/cron-cleanup(\?|$)/, cron.path);
    }
    const rideCron = (config.rewrites || []).find((rw) => rw.source === '/api/cron-ride-capture');
    assert.equal(rideCron?.destination, '/api/cron-cleanup');
    const tracking = (config.rewrites || []).filter((rw) => rw.source === '/api/tracking-public');
    assert.equal(tracking.length, 1);
    assert.equal(tracking[0].destination, '/api/platform?endpoint=tracking-public');
  });
});

describe('platform.js dispatcher', () => {
  const handler = require('../api/platform');

  before(() => {
    process.env.SUPABASE_URL = 'https://fake.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'service-key-fake';
    process.env.STRIPE_SECRET_KEY = 'sk_test_fake123';
  });

  test('OPTIONS → 200 (CORS preflight)', async () => {
    const req = makeReq({ method: 'OPTIONS' });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
  });

  test('turnstile-config expose seulement la clé publique et l’état', async () => {
    const previous = process.env.TURNSTILE_SITE_KEY;
    process.env.TURNSTILE_SITE_KEY = 'site-key-test';
    const req = makeReq({ method: 'GET' });
    req.url = '/api/platform?endpoint=turnstile-config';
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
    assert.deepEqual(res._body, {
      success: true,
      enabled: true,
      site_key: 'site-key-test'
    });
    assert.equal('secret' in res._body, false);
    if (previous === undefined) delete process.env.TURNSTILE_SITE_KEY;
    else process.env.TURNSTILE_SITE_KEY = previous;
  });

  test('endpoint inconnu → 400', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: 'u1', email: 'e@e.com' } },
      '/rest/v1/profiles': { ok: true, data: [{ id: 'u1', role: 'livreur', suspendu: false }] }
    });
    const req = makeReq({ body: { endpoint: 'endpoint-inexistant' }, headers: { authorization: 'Bearer tok' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 400);
    assert.ok(res._body?.error?.includes('inconnu'));
  });

  test('sans token → 401', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: false, status: 401 }
    });
    const req = makeReq({ body: { endpoint: 'my-livraisons' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 401);
  });

  test('profil suspendu → 403', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user':    { ok: true, data: { id: 'u1' } },
      '/rest/v1/profiles': { ok: true, data: [{ id: 'u1', role: 'livreur', suspendu: true }] }
    });
    const req = makeReq({ body: { endpoint: 'my-livraisons' }, headers: { authorization: 'Bearer tok' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
  });

  test('impact-public accessible sans auth', async () => {
    global.fetch = makeFetchMock({
      '/rest/v1/impact_settings': { ok: true, data: [{ total_co2_kg: 100, total_km: 500 }] },
      '/rest/v1/livraisons': { ok: true, data: [] },
      '/rest/v1/profiles': { ok: true, data: [] }
    });
    const req = makeReq({ method: 'GET', body: { endpoint: 'impact-public' } });
    const res = makeRes();
    await handler(req, res);
    // impact-public ne requiert pas de session
    assert.notEqual(res._status, 401);
  });

  test('platform-settings-get est public mais limite les champs exposes', async () => {
    let requestedUrl = '';
    global.fetch = async (url) => {
      requestedUrl = url;
      if (url.includes('/rest/v1/platform_settings')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ pct_livreur: PLATFORM_ALLOCATION_DEFAULTS.pct_livreur, pct_communaute: 5, ticket_moyen_cad: 15 }]
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }), text: async () => '' };
    };
    const req = makeReq({ method: 'GET', body: { endpoint: 'platform-settings-get' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
    assert.equal(res._body?.success, true);
    assert.equal(res._body?.settings?.pct_livreur, 60);
    assert.ok(requestedUrl.includes('select='));
    assert.ok(!requestedUrl.includes('select=*'));
  });

  test('member-count est public et ne selectionne aucune donnee personnelle', async () => {
    let requestedUrl = '';
    global.fetch = async (url) => {
      if (url.includes('/rest/v1/rpc/check_rate_limit')) {
        return { ok: true, status: 200, json: async () => ({ allowed: true, retryAfter: 0 }), headers: { get: () => null }, text: async () => '{}' };
      }
      if (url.includes('/rest/v1/profiles')) {
        requestedUrl = url;
        return { ok: true, status: 206, json: async () => [], headers: { get: () => '0-0/42' }, text: async () => '[]' };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }), headers: { get: () => null }, text: async () => '' };
    };
    const req = makeReq({ method: 'GET', body: { endpoint: 'member-count' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
    assert.equal(res._body?.success, true);
    assert.equal(res._body?.members, 42);
    assert.ok(requestedUrl.includes('select=id'));
    assert.ok(!requestedUrl.includes('email'));
    assert.ok(!requestedUrl.includes('prenom'));
    assert.ok(!requestedUrl.includes('nom'));
  });

  test('referral my-link cree un code et retourne les chances sans exposer les filleuls', async () => {
    global.fetch = async (url, opts = {}) => {
      if (url.includes('/rest/v1/rpc/check_rate_limit')) {
        return { ok: true, status: 200, json: async () => ({ allowed: true, retryAfter: 0 }), headers: { get: () => null }, text: async () => '{}' };
      }
      if (url.includes('/auth/v1/user')) {
        return { ok: true, status: 200, json: async () => ({ id: 'u1', email: 'u1@test.com' }), headers: { get: () => null }, text: async () => '{}' };
      }
      if (url.includes('/rest/v1/profiles')) {
        return { ok: true, status: 200, json: async () => [{ id: 'u1', role: 'expediteur', suspendu: false }], headers: { get: () => null }, text: async () => '[]' };
      }
      if (url.includes('/rest/v1/referral_codes') && !opts.method) {
        return { ok: true, status: 200, json: async () => [], headers: { get: () => null }, text: async () => '[]' };
      }
      if (url.includes('/rest/v1/referral_codes') && opts.method === 'POST') {
        return { ok: true, status: 201, json: async () => [{ user_id: 'u1', code: 'PAPABC123' }], headers: { get: () => null }, text: async () => '[]' };
      }
      if (url.includes('/rest/v1/referrals') && url.includes('referrer_id=eq.u1')) {
        return { ok: true, status: 206, json: async () => [], headers: { get: () => '0-0/3' }, text: async () => '[]' };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }), headers: { get: () => null }, text: async () => '' };
    };
    const req = makeReq({ body: { endpoint: 'referral', action: 'my-link' }, headers: { authorization: 'Bearer tok' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
    assert.equal(res._body?.success, true);
    assert.equal(res._body?.code, 'PAPABC123');
    assert.equal(res._body?.chances, 7);
    assert.ok(res._body?.link?.includes('/concours.html?ref=PAPABC123'));
    assert.equal(res._body?.email, undefined);
  });

  test('referral claim bloque auto-parrainage', async () => {
    global.fetch = async (url, opts = {}) => {
      if (url.includes('/rest/v1/rpc/check_rate_limit')) {
        return { ok: true, status: 200, json: async () => ({ allowed: true, retryAfter: 0 }), headers: { get: () => null }, text: async () => '{}' };
      }
      if (url.includes('/auth/v1/user')) {
        return { ok: true, status: 200, json: async () => ({ id: 'u1', email: 'u1@test.com' }), headers: { get: () => null }, text: async () => '{}' };
      }
      if (url.includes('/rest/v1/profiles')) {
        return { ok: true, status: 200, json: async () => [{ id: 'u1', role: 'expediteur', suspendu: false }], headers: { get: () => null }, text: async () => '[]' };
      }
      if (url.includes('/rest/v1/referral_codes') && url.includes('user_id=eq.u1')) {
        return { ok: true, status: 200, json: async () => [{ user_id: 'u1', code: 'PAPSELF', total_uses: 0 }], headers: { get: () => null }, text: async () => '[]' };
      }
      if (url.includes('/rest/v1/referrals') && url.includes('or=')) {
        return { ok: true, status: 200, json: async () => [], headers: { get: () => null }, text: async () => '[]' };
      }
      if (url.includes('/rest/v1/referral_codes') && url.includes('code=eq.PAPSELF')) {
        return { ok: true, status: 200, json: async () => [{ user_id: 'u1', code: 'PAPSELF', total_uses: 0 }], headers: { get: () => null }, text: async () => '[]' };
      }
      if (url.includes('/rest/v1/referrals') && url.includes('referrer_id=eq.u1')) {
        return { ok: true, status: 206, json: async () => [], headers: { get: () => '0-0/0' }, text: async () => '[]' };
      }
      if (url.includes('/rest/v1/referrals') && opts.method === 'POST') {
        assert.fail('auto-parrainage ne doit pas inserer de referral');
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }), headers: { get: () => null }, text: async () => '' };
    };
    const req = makeReq({ body: { endpoint: 'referral', action: 'claim', code: 'PAPSELF' }, headers: { authorization: 'Bearer tok' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
    assert.equal(res._body?.claim?.claimed, false);
    assert.equal(res._body?.claim?.reason, 'self_referral_blocked');
  });

  test('impact-admin refuse une politique annulation covoiturage invalide', async () => {
    const settingsWrites = [];
    global.fetch = async (url, opts = {}) => {
      if (url.includes('/rest/v1/impact_settings') && opts.method && opts.method !== 'GET') {
        settingsWrites.push({ url, method: opts.method, body: opts.body });
      }
      if (url.includes('/auth/v1/user')) {
        return { ok: true, status: 200, json: async () => ({ id: 'admin-1', email: 'admin@test.com' }), text: async () => '{}' };
      }
      if (url.includes('/rest/v1/profiles')) {
        return { ok: true, status: 200, json: async () => [{ id: 'admin-1', role: 'admin', suspendu: false }], text: async () => '[]' };
      }
      return { ok: true, status: 200, json: async () => [{}], text: async () => '{}' };
    };

    const req = makeReq({
      body: {
        endpoint: 'impact-admin',
        mode: 'settings',
        ride_cancel_partial_refund_pct: 90,
        ride_cancel_partial_driver_pct: 10,
        ride_cancel_partial_fund_pct: 10,
      },
      headers: { authorization: 'Bearer admin-token' }
    });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 400);
    assert.match(res._body.error, /100%/);
    assert.equal(settingsWrites.length, 0);
  });

  test('price-estimate est public et retourne un minimum livreur', async () => {
    global.fetch = makeFetchMock({});
    const req = makeReq({
      method: 'POST',
      body: {
        endpoint: 'price-estimate',
        ville_depart: 'Québec',
        ville_arrivee: 'Lévis',
        poids_kg: 0.1,
        taille_colis: 'lettre',
        type_colis: 'lettre'
      }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
    assert.equal(res._body?.success, true);
    assert.ok(res._body?.min_price_cad >= 6);
    assert.ok(res._body?.suggested_price_cad >= res._body?.min_price_cad);
  });

  test('create-livraison exige le rôle expediteur', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user':    { ok: true, data: { id: 'u1' } },
      '/rest/v1/profiles': { ok: true, data: [{ id: 'u1', role: 'livreur', suspendu: false }] }
    });
    const req = makeReq({
      body: { endpoint: 'create-livraison', ville_depart: 'Montréal', ville_arrivee: 'Québec' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
    assert.ok(/exp[ée]diteur|Role/i.test(res._body?.error || ''));
  });

  test('set-role accepte les capacites cumulables et derive le role legacy', async () => {
    let profilePatch = null;
    global.fetch = async (url, opts = {}) => {
      if (url.includes('/rest/v1/rpc/check_rate_limit')) {
        return { ok: true, status: 200, json: async () => ({ allowed: true }), text: async () => '{}' };
      }
      if (url.includes('/auth/v1/user')) {
        return { ok: true, status: 200, json: async () => ({ id: 'u1', email: 'u1@test.ca', email_confirmed_at: new Date().toISOString() }), text: async () => '{}' };
      }
      if (url.includes('/rest/v1/profiles') && opts.method === 'PATCH') {
        profilePatch = JSON.parse(opts.body);
        return { ok: true, status: 200, json: async () => [{ id: 'u1', suspendu: false, ...profilePatch }], text: async () => '[]' };
      }
      if (url.includes('/rest/v1/profiles')) {
        return { ok: true, status: 200, json: async () => [{ id: 'u1', role: 'expediteur', suspendu: false, est_livreur: false, est_expediteur: true, est_passager: true, est_conducteur: false }], text: async () => '[]' };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }), text: async () => '' };
    };

    const req = makeReq({
      body: {
        endpoint: 'set-role',
        capabilities: { est_livreur: true, est_expediteur: true, est_passager: true, est_conducteur: true }
      },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 200);
    assert.equal(profilePatch.role, 'les deux');
    assert.equal(profilePatch.est_livreur, true);
    assert.equal(profilePatch.est_expediteur, true);
    assert.equal(profilePatch.est_passager, true);
    assert.equal(profilePatch.est_conducteur, true);
    assert.deepEqual(res._body?.capabilities, {
      est_livreur: true,
      est_expediteur: true,
      est_passager: true,
      est_conducteur: true
    });
  });

  test('set-role garde la retrocompatibilite ancien format role', async () => {
    let profilePatch = null;
    global.fetch = async (url, opts = {}) => {
      if (url.includes('/rest/v1/rpc/check_rate_limit')) {
        return { ok: true, status: 200, json: async () => ({ allowed: true }), text: async () => '{}' };
      }
      if (url.includes('/auth/v1/user')) {
        return { ok: true, status: 200, json: async () => ({ id: 'u1', email: 'u1@test.ca', email_confirmed_at: new Date().toISOString() }), text: async () => '{}' };
      }
      if (url.includes('/rest/v1/profiles') && opts.method === 'PATCH') {
        profilePatch = JSON.parse(opts.body);
        return { ok: true, status: 200, json: async () => [{ id: 'u1', suspendu: false, ...profilePatch }], text: async () => '[]' };
      }
      if (url.includes('/rest/v1/profiles')) {
        return { ok: true, status: 200, json: async () => [{ id: 'u1', role: 'expediteur', suspendu: false, est_livreur: false, est_expediteur: true, est_passager: true, est_conducteur: false }], text: async () => '[]' };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }), text: async () => '' };
    };

    const req = makeReq({
      body: { endpoint: 'set-role', role: 'livreur' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 200);
    assert.equal(profilePatch.role, 'les deux');
    assert.equal(profilePatch.est_livreur, true);
    assert.equal(profilePatch.est_expediteur, true);
    assert.equal(profilePatch.est_passager, true);
    assert.equal(profilePatch.est_conducteur, false);
  });

  test('create-livraison refuse un role legacy expediteur sans capacite expediteur', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: 'u1' } },
      '/rest/v1/profiles': { ok: true, data: [{ id: 'u1', role: 'expediteur', suspendu: false, est_livreur: false, est_expediteur: false, est_passager: true, est_conducteur: true }] }
    });
    const req = makeReq({
      body: { endpoint: 'create-livraison', ville_depart: 'Montreal', ville_arrivee: 'Quebec' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
    assert.ok(/exp[ée]diteur|Role/i.test(res._body?.error || ''));
  });

  test('admin-dashboard exige le rôle admin', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user':    { ok: true, data: { id: 'u1' } },
      '/rest/v1/profiles': { ok: true, data: [{ id: 'u1', role: 'livreur', suspendu: false }] }
    });
    const req = makeReq({
      body: { endpoint: 'admin-dashboard' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
  });

  test('admin-pilotage exige le role admin', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user':    { ok: true, data: { id: 'u1' } },
      '/rest/v1/profiles': { ok: true, data: [{ id: 'u1', role: 'livreur', suspendu: false }] }
    });
    const req = makeReq({
      body: { endpoint: 'admin-pilotage' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
  });

  test('admin-pilotage agrege les indicateurs proprietaire', async () => {
    global.fetch = async (url) => {
      const response = (rows) => ({
        ok: true,
        status: 200,
        headers: { get: () => `0-${Math.max(0, rows.length - 1)}/${rows.length}` },
        json: async () => rows,
        text: async () => JSON.stringify(rows),
      });
      if (url.includes('/auth/v1/user')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => '0-0/1' },
          json: async () => ({ id: 'admin-1', email: 'admin@test.com' }),
          text: async () => JSON.stringify({ id: 'admin-1', email: 'admin@test.com' }),
        };
      }
      if (url.includes('/rest/v1/profiles') && url.includes('id=eq.admin-1')) {
        return response([{ id: 'admin-1', role: 'admin', suspendu: false }]);
      }
      if (url.includes('/rest/v1/profiles')) {
        return response([
          { id: 'admin-1', role: 'admin' },
          { id: 'driver-1', role: 'livreur', driver_status: 'verified' },
          { id: 'exp-1', role: 'expediteur' },
          { id: 'pax-1', role: 'passager' }
        ]);
      }
      if (url.includes('/rest/v1/rides')) {
        return response([{ id: 'r1', status: 'publie', available_seats: 3, total_distance_km: 120 }]);
      }
      if (url.includes('/rest/v1/ride_bookings')) {
        return response([{ id: 'b1', status: 'confirme', seats_reserved: 1, payment_status: 'requires_capture', total_passenger: 18 }]);
      }
      if (url.includes('/rest/v1/livraisons')) {
        return response([{ id: 'l1', statut: 'paiement_autorise', prix_total: 20 }]);
      }
      if (url.includes('/rest/v1/transactions')) {
        return response([{ id: 't1', amount_cents: 2000, commission_cents: 200, created_at: new Date().toISOString() }]);
      }
      if (url.includes('/rest/v1/impact_settings')) return response([{ total_km: 500, total_co2_kg: 60, repas_livres: 3, aides_effectuees: 2 }]);
      return response([]);
    };
    const req = makeReq({
      body: { endpoint: 'admin-pilotage' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
    assert.equal(res._body?.success, true);
    assert.equal(res._body?.growth?.users, 4);
    assert.equal(res._body?.rides?.published, 1);
    assert.equal(res._body?.finances?.revenue_month_cents, 2000);
  });

  test('available-livraisons bloque un livreur non verifie', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: 'u1', email: 'driver@test.com', email_confirmed_at: new Date().toISOString() } },
      '/rest/v1/profiles': {
        ok: true,
        data: [{ id: 'u1', role: 'livreur', suspendu: false, email_verified: true, driver_status: 'pending_review' }]
      }
    });
    const req = makeReq({
      body: { endpoint: 'available-livraisons' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
    assert.ok(String(res._body?.error || '').includes('verifie') || String(res._body?.error || '').includes('vérifié'));
  });

  test('livraison-withdraw remet une mission avant ramassage sur le mur sans Stripe', async () => {
    const calls = [];
    let patchBody = null;
    const response = (rows, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => rows,
      text: async () => JSON.stringify(rows)
    });
    global.fetch = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body || null });
      if (url.includes('/auth/v1/user')) {
        return response({ id: 'driver-1', email: 'driver@test.com', email_confirmed_at: new Date().toISOString() });
      }
      if (url.includes('/rest/v1/profiles?id=eq.driver-1')) {
        return response([{ id: 'driver-1', role: 'livreur', suspendu: false, email_verified: true, driver_status: 'verified' }]);
      }
      if (url.includes('/rest/v1/livraisons?id=eq.liv-1') && !opts.method) {
        return response([{
          id: 'liv-1',
          code: 'ABC123',
          statut: 'confirme',
          livreur_id: 'driver-1',
          expediteur_id: 'exp-1',
          stripe_payment_intent: 'pi_escrow_123',
          refus_history: [],
          refus_count: 0
        }]);
      }
      if (url.includes('/rest/v1/livraisons?id=eq.liv-1') && opts.method === 'PATCH') {
        patchBody = JSON.parse(opts.body);
        return response([{ id: 'liv-1', ...patchBody }]);
      }
      if (url.includes('/rest/v1/profiles?id=eq.exp-1')) {
        return response([{ id: 'exp-1', email: 'exp@test.com', prenom: 'Exp' }]);
      }
      return response([]);
    };

    const req = makeReq({
      body: { endpoint: 'livraison-withdraw', livraison_id: 'liv-1', raison: 'Test indisponible' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 200);
    assert.equal(res._body?.success, true);
    assert.equal(res._body?.relisted, true);
    assert.equal(res._body?.refunded, false);
    assert.equal(res._body?.transferred, false);
    assert.equal(patchBody.livreur_id, null);
    assert.equal(patchBody.statut, 'paiement_autorise');
    assert.equal(calls.some(c => c.url.includes('api.stripe.com')), false, 'aucun appel Stripe ne doit etre fait');
  });

  test('livraison-withdraw refuse apres ramassage', async () => {
    let patched = false;
    const response = (rows, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => rows,
      text: async () => JSON.stringify(rows)
    });
    global.fetch = async (url, opts = {}) => {
      if (url.includes('/auth/v1/user')) {
        return response({ id: 'driver-1', email: 'driver@test.com', email_confirmed_at: new Date().toISOString() });
      }
      if (url.includes('/rest/v1/profiles?id=eq.driver-1')) {
        return response([{ id: 'driver-1', role: 'livreur', suspendu: false, email_verified: true, driver_status: 'verified' }]);
      }
      if (url.includes('/rest/v1/livraisons?id=eq.liv-1') && !opts.method) {
        return response([{ id: 'liv-1', statut: 'ramasse', livreur_id: 'driver-1', expediteur_id: 'exp-1' }]);
      }
      if (opts.method === 'PATCH') patched = true;
      return response([]);
    };

    const req = makeReq({
      body: { endpoint: 'livraison-withdraw', livraison_id: 'liv-1' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 409);
    assert.equal(res._body?.requires_rescue, true);
    assert.equal(patched, false);
  });

  test('dashboard expediteur: my-livraisons refuse un compte livreur seulement', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: 'u1', email: 'driver@test.com', email_confirmed_at: new Date().toISOString() } },
      '/rest/v1/profiles': {
        ok: true,
        data: [{ id: 'u1', role: 'livreur', suspendu: false, email_verified: true, driver_status: 'verified' }]
      }
    });
    const req = makeReq({
      body: { endpoint: 'my-livraisons' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
    assert.match(res._body?.error || '', /exp[ée]diteur/i);
  });

  test('dashboard livreur: my-driver-livraisons bloque un livreur non verifie', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: 'u1', email: 'driver@test.com', email_confirmed_at: new Date().toISOString() } },
      '/rest/v1/profiles': {
        ok: true,
        data: [{ id: 'u1', role: 'livreur', suspendu: false, email_verified: true, driver_status: 'pending_review' }]
      }
    });
    const req = makeReq({
      body: { endpoint: 'my-driver-livraisons' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
    assert.match(res._body?.error || '', /Livreur verifie/i);
  });

  test('paiements livreur: stripe-connect-status bloque un livreur non verifie', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: 'u1', email: 'driver@test.com', email_confirmed_at: new Date().toISOString() } },
      '/rest/v1/profiles': {
        ok: true,
        data: [{ id: 'u1', role: 'livreur', suspendu: false, email_verified: true, driver_status: 'pending_review' }]
      }
    });
    const req = makeReq({
      body: { endpoint: 'stripe-connect-status' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
    assert.match(res._body?.error || '', /V[ée]rification livreur/i);
  });

  test('dashboard livreur: my-driver-livraisons retourne les livraisons assignees au livreur verifie', async () => {
    const driverId = '11111111-1111-4111-8111-111111111111';
    const expediteurId = '22222222-2222-4222-8222-222222222222';
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: driverId, email: 'driver@test.com', email_confirmed_at: new Date().toISOString() } },
      [`/rest/v1/profiles?id=eq.${driverId}`]: {
        ok: true,
        data: [{ id: driverId, role: 'livreur', suspendu: false, email_verified: true, driver_status: 'verified' }]
      },
      [`/rest/v1/livraisons?livreur_id=eq.${driverId}`]: {
        ok: true,
        data: [{
          id: 'liv-1',
          expediteur_id: expediteurId,
          livreur_id: driverId,
          statut: 'confirme',
          adresse_depart: '123 rue A',
          adresse_arrivee: '456 rue B',
          prix_total: 5.60
        }]
      },
      '/rest/v1/profiles?id=in.': {
        ok: true,
        data: [{ id: expediteurId, prenom: 'Alice', nom: 'Test' }]
      }
    });
    const req = makeReq({
      body: { endpoint: 'my-driver-livraisons' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
    assert.equal(res._body?.livraisons?.[0]?.id, 'liv-1');
    assert.equal(res._body?.livraisons?.[0]?.adresse_depart, '123 rue A');
    assert.equal(res._body?.livraisons?.[0]?.expediteur_profile?.prenom, 'Alice');
  });

  test('ride-search accessible sans auth', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user':    { ok: true, data: { id: 'u1' } },
      '/rest/v1/profiles': { ok: true, data: [{ id: 'u1', role: 'expediteur', suspendu: false }] },
      '/rest/v1/rides':   { ok: true, data: [] }
    });
    const req = makeReq({
      body: { endpoint: 'ride-search', start_city: 'Montréal', end_city: 'Québec' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    // ride-search retourne rides: [] si pas de résultats
    assert.ok([200, 401].includes(res._status));
  });
});

// ─── Tests turnstile-verify.js ────────────────────────────────────────────────
describe('platform ride-search public safeguards', () => {
  const handler = require('../api/platform');

  before(() => {
    process.env.SUPABASE_URL = 'https://fake.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'service-key-fake';
  });

  test('ride-search accepte les alias from/to sans auth', async () => {
    global.fetch = makeFetchMock({
      '/rest/v1/rides': {
        ok: true,
        data: [
          { id: 'ride-1', start_city: 'Levis', end_city: 'Quebec', departure_time: '2026-06-03T10:15:00Z', available_seats: 2, status: 'publie', driver_id: 'd1', is_recurring: true, recurrence_days: ['lun', 'mar', 'mer', 'jeu', 'ven'] },
          { id: 'ride-2', start_city: 'Montreal', end_city: 'Laval', departure_time: '2026-06-03T10:15:00Z', available_seats: 2, status: 'publie', driver_id: 'd2' }
        ]
      },
      '/rest/v1/profiles?id=in.': { ok: true, data: [] }
    });
    const req = makeReq({ body: { endpoint: 'ride-search', from: 'Levis', to: 'Quebec' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
    assert.equal(res._body?.rides?.length, 1);
    assert.equal(res._body?.rides?.[0]?.id, 'ride-1');
  });

  test('ride-search tolere une petite faute et les secteurs', async () => {
    global.fetch = makeFetchMock({
      '/rest/v1/rides': {
        ok: true,
        data: [
          { id: 'ride-1', start_city: 'Levis', start_sector: 'St-Nicolas', end_city: 'Quebec', end_sector: 'Vanier', departure_time: '2026-06-03T10:15:00Z', available_seats: 2, status: 'publie', driver_id: 'd1', is_recurring: true, recurrence_days: ['lun', 'mar', 'mer', 'jeu', 'ven'] }
        ]
      },
      '/rest/v1/profiles?id=in.': { ok: true, data: [] }
    });
    const typoReq = makeReq({ body: { endpoint: 'ride-search', from: 'Levis', to: 'Quevec' } });
    const typoRes = makeRes();
    await handler(typoReq, typoRes);
    assert.equal(typoRes._status, 200);
    assert.equal(typoRes._body?.rides?.[0]?.id, 'ride-1');

    const sectorReq = makeReq({ body: { endpoint: 'ride-search', from: 'Saint Nicolas', to: 'Vanier' } });
    const sectorRes = makeRes();
    await handler(sectorReq, sectorRes);
    assert.equal(sectorRes._status, 200);
    assert.equal(sectorRes._body?.rides?.[0]?.id, 'ride-1');
  });

  test('ride-search-log public ne retourne pas 401', async () => {
    global.fetch = makeFetchMock({
      '/rest/v1/ride_search_logs': { ok: true, data: [] }
    });
    const req = makeReq({ body: { endpoint: 'ride-search-log', from_city: 'Levis', to_city: 'Quebec', results_count: 1 } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
    assert.equal(res._body?.logged, true);
  });

  test('livreur-ratings-get refuse un id trafique avant Supabase', async () => {
    global.fetch = async () => {
      throw new Error('Supabase ne doit pas etre appele avec un ID invalide');
    };
    const req = makeReq({ body: { endpoint: 'livreur-ratings-get', livreur_id: 'livreur-1&select=*' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 400);
    assert.match(res._body?.error || '', /livreur_id requis/);
  });
});

describe('turnstile-verify handler', () => {
  const handler = require('../api/turnstile-verify');

  before(() => {
    // Le handler vérifie SECRET avant de router OPTIONS/GET → doit être défini
    process.env.TURNSTILE_SECRET = 'test-secret-key';
  });

  test('OPTIONS → 200', async () => {
    const req = makeReq({ method: 'OPTIONS' });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
  });

  test('GET → 405', async () => {
    const req = makeReq({ method: 'GET' });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 405);
  });

  test('sans token Turnstile → 400', async () => {
    const req = makeReq({ body: {} });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 400);
    assert.ok(res._body?.error?.toLowerCase().includes('token') || res._body?.success === false);
  });

  test('token invalide → Cloudflare renvoie success=false → 400', async () => {
    global.fetch = makeFetchMock({
      'challenges.cloudflare.com': { ok: true, data: { success: false, 'error-codes': ['invalid-input-response'] } }
    });
    const req = makeReq({ body: { token: 'bad-token' } });
    const res = makeRes();
    await handler(req, res);
    // Turnstile non configuré (pas de secret key) OU token invalide
    assert.ok([400, 503].includes(res._status));
  });
});

// ─── Tests cancel-livraison.js ────────────────────────────────────────────────
describe('cancel-livraison handler', () => {
  const handler = require('../api/cancel-livraison');
  const Module = require('node:module');
  const originalLoad = Module._load;

  before(() => {
    process.env.SUPABASE_URL = 'https://fake.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'service-key-fake';
    process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'stripe') {
        return () => ({ refunds: { create: async () => ({ id: 're_test_1' }) } });
      }
      return originalLoad.apply(this, arguments);
    };
  });

  after(() => {
    Module._load = originalLoad;
  });

  test('OPTIONS → 200', async () => {
    const req = makeReq({ method: 'OPTIONS' });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 200);
  });

  test('sans token → 401', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: false, status: 401 }
    });
    const req = makeReq({ body: { livraison_id: 'abc' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 401);
  });

  test('sans livraison_id → 400', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user': { ok: true, data: { id: 'u1' } }
    });
    const req = makeReq({ body: {}, headers: { authorization: 'Bearer tok' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 400);
  });

  test('livraison_id trafique refuse avant requete Supabase livraison', async () => {
    const calls = [];
    global.fetch = async (url) => {
      calls.push(url);
      if (url.includes('/auth/v1/user')) return { ok: true, status: 200, json: async () => ({ id: 'u1' }) };
      throw new Error('Aucune requete livraison ne doit etre faite avec un ID invalide');
    };
    const req = makeReq({
      body: { livraison_id: 'liv-1&select=*' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 400);
    assert.match(res._body?.error || '', /livraison_id/);
    assert.equal(calls.some(url => url.includes('/rest/v1/livraisons')), false);
  });

  test('annulation apres assignation inscrit la compensation livreur en revue manuelle', async () => {
    const calls = [];
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls.push({ url, method, body: opts.body || null });
      if (url.includes('/auth/v1/user')) return { ok: true, status: 200, json: async () => ({ id: 'exp-1' }) };
      if (url.includes('/rest/v1/livraisons') && method === 'GET') {
        return { ok: true, status: 200, json: async () => [{
          id: 'liv-1',
          expediteur_id: 'exp-1',
          livreur_id: 'drv-1',
          statut: 'confirme',
          prix_total: 10,
          stripe_payment_intent: 'pi_live_like_1234567890'
        }] };
      }
      if (url.includes('/rest/v1/profiles?id=eq.exp-1')) {
        return { ok: true, status: 200, json: async () => [{ role: 'expediteur' }] };
      }
      if (url.includes('/rest/v1/profiles?id=eq.drv-1')) {
        return { ok: true, status: 200, json: async () => [{ email: 'driver@test.ca', prenom: 'Driver' }] };
      }
      if (url.includes('/rest/v1/impact_settings')) {
        return { ok: true, status: 200, json: async () => [{ delivery_cancel_assigned_fund_pct: 2 }] };
      }
      if (url.includes('/rest/v1/transactions')) return { ok: true, status: 201, json: async () => ({ id: 'tx-1' }) };
      if (url.includes('/rest/v1/livreur_earnings')) return { ok: true, status: 201, json: async () => ({ id: 'earn-1' }) };
      if (url.includes('/rest/v1/livraisons') && method === 'PATCH') return { ok: true, status: 204, json: async () => ({}) };
      if (url.includes('/api/notifier')) return { ok: true, status: 200, json: async () => ({ success: true }) };
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    };

    const req = makeReq({
      body: { livraison_id: 'liv-1', raison: 'test' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 200);
    assert.equal(res._body.success, true);
    assert.equal(res._body.refund_cents, 900);
    assert.equal(res._body.security_fund_cents, 20);
    assert.equal(res._body.livreur_compensation_cents, 80);
    assert.equal(res._body.admin_review_required, false);

    const earningCall = calls.find(c => c.url.includes('/rest/v1/livreur_earnings'));
    assert.ok(earningCall, 'compensation livreur attendue');
    assert.equal(JSON.parse(earningCall.body).status, 'manual_review');
  });

  test('echec ecriture fonds ou compensation laisse une trace admin sans fausse disponibilite', async () => {
    const calls = [];
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls.push({ url, method, body: opts.body || null });
      if (url.includes('/auth/v1/user')) return { ok: true, status: 200, json: async () => ({ id: 'exp-1' }) };
      if (url.includes('/rest/v1/livraisons') && method === 'GET') {
        return { ok: true, status: 200, json: async () => [{
          id: 'liv-1',
          expediteur_id: 'exp-1',
          livreur_id: 'drv-1',
          statut: 'confirme',
          prix_total: 10,
          stripe_payment_intent: 'pi_live_like_1234567890'
        }] };
      }
      if (url.includes('/rest/v1/profiles?id=eq.exp-1')) {
        return { ok: true, status: 200, json: async () => [{ role: 'expediteur' }] };
      }
      if (url.includes('/rest/v1/profiles?id=eq.drv-1')) {
        return { ok: true, status: 200, json: async () => [{ email: 'driver@test.ca', prenom: 'Driver' }] };
      }
      if (url.includes('/rest/v1/impact_settings')) {
        return { ok: true, status: 200, json: async () => [{ delivery_cancel_assigned_fund_pct: 2 }] };
      }
      if (url.includes('/rest/v1/transactions')) {
        return { ok: false, status: 500, json: async () => ({ message: 'ledger down' }) };
      }
      if (url.includes('/rest/v1/livreur_earnings')) {
        return { ok: false, status: 500, json: async () => ({ message: 'earnings down' }) };
      }
      if (url.includes('/rest/v1/livraisons') && method === 'PATCH') return { ok: true, status: 204, json: async () => ({}) };
      if (url.includes('/api/notifier')) return { ok: true, status: 200, json: async () => ({ success: true }) };
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    };

    const req = makeReq({
      body: { livraison_id: 'liv-1', raison: 'test' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 200);
    assert.equal(res._body.success, true);
    assert.equal(res._body.admin_review_required, true);
    assert.deepEqual(res._body.review_flags.sort(), ['compensation_livreur', 'fond_securite_livraison'].sort());

    const earningCall = calls.find(c => c.url.includes('/rest/v1/livreur_earnings'));
    assert.ok(earningCall, 'tentative compensation attendue');
    assert.equal(JSON.parse(earningCall.body).status, 'manual_review');
  });
});

// ─── Tests capture-livraison.js ───────────────────────────────────────────────
describe('capture-livraison handler — confirmation destinataire + escrow', () => {
  const handler = require('../api/capture-livraison');

  before(() => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_fake123';
    process.env.SUPABASE_URL = 'https://fake.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'service-key-fake';
  });

  function receptionHash(code, livraisonId) {
    return require('crypto')
      .createHash('sha256')
      .update(`${String(code).trim()}|${String(livraisonId).trim()}`)
      .digest('hex');
  }

  test('sans session et sans code destinataire → 401', async () => {
    const req = makeReq({ body: { livraison_id: 'liv-1' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 401);
  });

  test('code destinataire valide mais livraison pas livrée → capture bloquée', async () => {
    const code = '123456';
    global.fetch = makeFetchMock({
      '/rest/v1/livraisons': {
        ok: true,
        data: [{
          id: 'liv-1',
          statut: 'confirme',
          expediteur_id: 'exp-1',
          recipient_confirmation_hash: receptionHash(code, 'liv-1')
        }]
      }
    });

    const req = makeReq({ body: { livraison_id: 'liv-1', recipient_code: code } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 409);
    assert.match(res._body?.error || '', /non livree|bloquee/i);
  });

  test('mauvais code destinataire → paiement reste protégé', async () => {
    global.fetch = makeFetchMock({
      '/rest/v1/livraisons': {
        ok: true,
        data: [{
          id: 'liv-1',
          statut: 'livre',
          expediteur_id: 'exp-1',
          recipient_confirmation_hash: receptionHash('123456', 'liv-1')
        }]
      },
      '/rest/v1/transaction_audit_events': { ok: true, data: [] }
    });

    const req = makeReq({ body: { livraison_id: 'liv-1', recipient_code: '654321' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
    assert.match(res._body?.error || '', /invalide|prot|requis|liberer/i);
  });

  test('code destinataire valide + Stripe requires_capture → capture et audit', async () => {
    const calls = [];
    const code = '123456';
    global.fetch = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body || '' });

      // Compteur des codes faux (journal d'audit) : aucun échec encore.
      if (url.includes('/rest/v1/transaction_audit_events') && (opts.method || 'GET') === 'GET') {
        return { ok: true, status: 200, json: async () => [] };
      }

      if (url.includes('/rest/v1/livraisons') && (opts.method || 'GET') === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => [{
            id: 'liv-1',
            statut: 'livre',
            expediteur_id: 'exp-1',
            recipient_confirmation_hash: receptionHash(code, 'liv-1')
          }]
        };
      }

      if (url.includes('/rest/v1/transactions?livraison_id=eq.liv-1')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{
            // forme réelle de la table transactions (production)
            id: 'tx-1',
            livraison_id: 'liv-1',
            stripe_id: 'pi_test_123',
            montant_cad: 5.60,
            meta: { statut: 'requires_capture' }
          }]
        };
      }

      if (url.includes('api.stripe.com/v1/payment_intents/pi_test_123/capture')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'pi_test_123',
            status: 'succeeded',
            amount_received: 560,
            currency: 'cad'
          })
        };
      }

      if (url.includes('api.stripe.com/v1/payment_intents/pi_test_123')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'pi_test_123',
            status: 'requires_capture',
            amount_capturable: 560,
            amount: 560,
            currency: 'cad',
            metadata: { livraison_id: 'liv-1', expediteur_id: 'exp-1' }
          })
        };
      }

      if (url.includes('/rest/v1/livraisons') && opts.method === 'PATCH') {
        return { ok: true, status: 204, text: async () => '', json: async () => ({}) };
      }

      if (url.includes('/rest/v1/transactions?id=eq.tx-1') && opts.method === 'PATCH') {
        return { ok: true, status: 204, text: async () => '', json: async () => ({}) };
      }

      if (url.includes('/rest/v1/transaction_audit_events') && opts.method === 'POST') {
        return { ok: true, status: 201, text: async () => '', json: async () => ({}) };
      }

      return { ok: false, status: 404, json: async () => ({ error: 'not found' }), text: async () => '' };
    };

    const req = makeReq({ body: { livraison_id: 'liv-1', recipient_code: code } });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 200);
    assert.equal(res._body?.success, true);
    assert.equal(res._body?.status, 'succeeded');
    assert.ok(calls.some(c => c.url.includes('/capture')), 'Stripe capture doit être appelée');
    assert.ok(calls.some(c => c.url.includes('/transaction_audit_events')), 'Audit transaction doit être enregistré');
  });
});

describe('stripe-webhook hardening', () => {
  const handler = require('../api/stripe-webhook');

  test('paiement de livraison refusé : statut accepté en base et raison Stripe au journal', async () => {
    process.env.SUPABASE_URL = 'https://fake.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = crypto.randomUUID();
    const secretTest = crypto.randomUUID();
    process.env.STRIPE_WEBHOOK_SECRET = secretTest;
    const db = require('./aide-fausse-base').creerBase({
      livraisons: [
        { id: 'livraison-en-attente', statut: 'publie', livreur_id: null },
        { id: 'livraison-autorisee', statut: 'paiement_autorise', livreur_id: null },
        { id: 'livraison-assignee', statut: 'confirme', livreur_id: 'livreur-test' }
      ]
    });
    global.fetch = db.fetch;
    for (const [index, livraison] of db.tables.livraisons.entries()) {
      const event = {
        id: `evt_echec_livraison_${index}`,
        type: 'payment_intent.payment_failed',
        data: { object: {
          id: `pi_echec_livraison_${index}`, status: 'requires_payment_method', amount: 1250, currency: 'cad',
          last_payment_error: { code: 'card_declined', message: 'Carte refusée' },
          metadata: { livraison_id: livraison.id }
        } }
      };
      const res = makeRes();
      await handler(makeStripeWebhookReq(event, secretTest), res);
      assert.equal(res._status, 200);
      const audit = db.tables.transaction_audit_events.find(row => row.livraison_id === livraison.id);
      assert.equal(audit.event_type, 'payment_intent_failed_webhook');
      assert.equal(audit.status, 'requires_payment_method');
      assert.equal(audit.evidence.event_id, event.id);
      assert.equal(audit.evidence.failure_code, 'card_declined');
    }
    assert.deepEqual(db.tables.livraisons.map(row => row.statut), ['en_attente', 'paiement_autorise', 'confirme']);
    assert.deepEqual(db.refus || [], []);
  });

  test('refuse de traiter sans SUPABASE_SERVICE_KEY', async () => {
    process.env.SUPABASE_URL = 'https://fake.supabase.co';
    delete process.env.SUPABASE_SERVICE_KEY;
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';

    const req = makeStripeWebhookReq({ id: 'evt_no_service', type: 'account.updated', data: { object: { id: 'acct_1' } } });
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 503);
    assert.match(res._body?.error || '', /service role/);
  });

  test('retourne 500 si un paiement Stripe critique ne peut pas etre persiste', async () => {
    process.env.SUPABASE_URL = 'https://fake.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'service-key-fake';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
    global.fetch = async (url, opts = {}) => {
      if (url.includes('/rest/v1/ride_bookings') && opts.method === 'PATCH') {
        return { ok: false, status: 500, text: async () => 'db down', json: async () => ({ message: 'db down' }) };
      }
      return { ok: true, status: 201, text: async () => '', json: async () => ({}) };
    };

    const event = {
      id: 'evt_auth_fail',
      type: 'payment_intent.amount_capturable_updated',
      data: {
        object: {
          id: 'pi_auth_fail',
          status: 'requires_capture',
          amount: 1250,
          amount_capturable: 1250,
          currency: 'cad',
          metadata: {
            type: 'ride_booking',
            booking_id: 'book-1',
            ride_id: 'ride-1',
            passenger_id: 'passenger-1'
          }
        }
      }
    };
    const req = makeStripeWebhookReq(event);
    const res = makeRes();
    await handler(req, res);

    assert.equal(res._status, 500);
    assert.match(res._body?.error || '', /Webhook Stripe/);
  });

  test('persiste et audite un paiement de covoiturage echoue', async () => {
    process.env.SUPABASE_URL = 'https://fake.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'service-key-fake';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
    const calls = [];
    global.fetch = async (url, opts = {}) => {
      calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body || null });
      return { ok: true, status: opts.method === 'PATCH' ? 204 : 201, text: async () => '', json: async () => ({}) };
    };

    const event = {
      id: 'evt_payment_failed',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_payment_failed',
          status: 'requires_payment_method',
          amount: 1250,
          currency: 'cad',
          last_payment_error: { code: 'card_declined', message: 'Carte refusee' },
          metadata: {
            type: 'ride_booking',
            booking_id: 'book-failed',
            ride_id: 'ride-1',
            passenger_id: 'passenger-1'
          }
        }
      }
    };
    const res = makeRes();
    await handler(makeStripeWebhookReq(event), res);

    assert.equal(res._status, 200);
    const bookingPatch = calls.find((c) => c.url.includes('/rest/v1/ride_bookings?id=eq.book-failed') && c.method === 'PATCH');
    assert.ok(bookingPatch);
    assert.equal(JSON.parse(bookingPatch.body).payment_status, 'failed');
    const audit = calls.find((c) => c.url.includes('/rest/v1/transaction_audit_events') && c.method === 'POST');
    assert.ok(audit);
    assert.equal(JSON.parse(audit.body).event_type, 'ride_payment_intent_failed_webhook');
  });
});

// ─── Tests webauthn.js ────────────────────────────────────────────────────────
describe('webauthn handler — rôle requis', () => {
  const handler = require('../api/webauthn');

  before(() => {
    process.env.SUPABASE_URL = 'https://fake.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'service-key-fake';
  });

  test('expediteur (non livreur) → 403', async () => {
    global.fetch = makeFetchMock({
      '/auth/v1/user':    { ok: true, data: { id: 'u1', email: 'e@e.com' } },
      '/rest/v1/profiles': { ok: true, data: [{ id: 'u1', role: 'expediteur', suspendu: false }] }
    });
    const req = makeReq({
      body: { action: 'register-options' },
      headers: { authorization: 'Bearer tok' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 403);
  });
});

// ─── Tests durcissement services internes ───────────────────────────────────
describe('services internes fail-closed', () => {
  test('cron-cleanup refuse de démarrer sans CRON_SECRET robuste', async () => {
    const handler = require('../api/cron-cleanup');
    delete process.env.CRON_SECRET;
    const req = makeReq({ method: 'GET', headers: {} });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 503);
    assert.match(res._body?.error || '', /CRON_SECRET/);
  });

  test('cron-ride-capture refuse un secret trop court', async () => {
    const handler = require('../lib/_cron-ride-capture');
    process.env.CRON_SECRET = 'trop-court';
    const req = makeReq({ method: 'GET', headers: { authorization: 'Bearer trop-court' } });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 503);
    assert.match(res._body?.error || '', /CRON_SECRET/);
  });

  test('notifier refuse un message transactionnel sans secret interne', async () => {
    const handler = require('../api/notifier');
    delete process.env.INTERNAL_API_SECRET;
    const req = makeReq({
      body: { type: 'sos_alert', data: { email: 'test@example.com' } },
      headers: { origin: 'https://porteaporte.site' }
    });
    const res = makeRes();
    await handler(req, res);
    assert.equal(res._status, 503);
    assert.match(res._body?.error || '', /INTERNAL_API_SECRET/);
  });
});

// Nettoyage après tous les tests
after(() => {
  delete global.fetch;
});
