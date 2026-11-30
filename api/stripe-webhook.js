/**
 * api/stripe-webhook.js
 * Vercel serverless — webhook Stripe (events Connect)
 * Variables requises : STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
 *                      SUPABASE_URL, SUPABASE_SERVICE_KEY
 */

const crypto = require('node:crypto');

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

function sbH(key) {
  return { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
}

async function sbPatch(url, key, table, filter, body) {
  return fetch(`${url}/rest/v1/${table}?${filter}`, { method: 'PATCH', headers: sbH(key), body: JSON.stringify(body) });
}
async function sbPost(url, key, table, body) {
  return fetch(`${url}/rest/v1/${table}`, { method: 'POST', headers: sbH(key), body: JSON.stringify(body) });
}
async function sbGet(url, key, path) {
  const r = await fetch(`${url}/rest/v1/${path}`, { headers: sbH(key) });
  return r.ok ? r.json() : [];
}

/* Verification signature Stripe (HMAC-SHA256) */
async function verifyStripeSignature(rawBody, sigHeader, secret) {
  if (!sigHeader) throw new Error('Signature manquante');
  const parts = sigHeader.split(',');
  const tsPart = parts.find(p => p.startsWith('t='));
  const signatures = parts.filter(p => p.startsWith('v1=')).map(p => p.slice(3)).filter(Boolean);
  if (!tsPart || !signatures.length) throw new Error('Signature Stripe mal formee');
  const ts = tsPart.slice(2);

  const computed = crypto
    .createHmac('sha256', secret)
    .update(`${ts}.${rawBody}`, 'utf8')
    .digest();
  const valid = signatures.some((sig) => {
    const incoming = Buffer.from(sig, 'hex');
    return incoming.length === computed.length && crypto.timingSafeEqual(incoming, computed);
  });
  if (!valid) throw new Error('Signature invalide');

  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(ts)) > 300) throw new Error('Webhook expire');
}

async function requireOk(response, label) {
  if (response && response.ok) return response;
  const status = response?.status || 0;
  const body = response ? await response.text().catch(() => '') : '';
  throw new Error(`${label} failed (${status}) ${body.slice(0, 200)}`.trim());
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST')    return res.status(405).json({ error: 'Methode non autorisee' });

  const _san = s => { let v = (s || '').trim(); while (v.length > 0 && v.charCodeAt(0) > 127) v = v.slice(1); return v.trim(); };
  const sbUrl    = _san(process.env.SUPABASE_URL);
  const sbKey    = _san(process.env.SUPABASE_SERVICE_KEY);
  const whSecret = _san(process.env.STRIPE_WEBHOOK_SECRET);

  if (!whSecret) return res.status(503).json({ error: 'STRIPE_WEBHOOK_SECRET non configure' });
  if (!sbUrl || !sbKey) return res.status(503).json({ error: 'Supabase service role non configure' });

  /* Lire le body brut */
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody  = Buffer.concat(chunks).toString('utf8');
  const sigHeader = req.headers['stripe-signature'];

  try {
    await verifyStripeSignature(rawBody, sigHeader, whSecret);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  let event;
  try { event = JSON.parse(rawBody); }
  catch { return res.status(400).json({ error: 'JSON invalide' }); }

  const type = event.type;
  const obj  = event.data?.object;

  /* ── account.updated ───────────────────────────────────── */
  if (type === 'account.updated') {
    const acctId = obj.id;
    const status =
      obj.payouts_enabled && obj.details_submitted ? 'active'
      : obj.details_submitted ? 'onboarding'
      : 'pending';

    await sbPatch(sbUrl, sbKey, 'stripe_connect_accounts',
      `stripe_account_id=eq.${acctId}`,
      // Statut seulement : la table n'a pas de colonnes payouts_enabled / charges_enabled / details_submitted.
      { status, updated_at: new Date().toISOString() });

    /* Notification in-app si compte activé */
    if (status === 'active') {
      const rows = await sbGet(sbUrl, sbKey, `stripe_connect_accounts?stripe_account_id=eq.${acctId}&select=user_id`);
      if (rows.length) {
        await sbPost(sbUrl, sbKey, 'notifications', {
          user_id: rows[0].user_id,
          notif_type: 'system',
          title: 'Paiements activés !',
          body: 'Ton compte Stripe est maintenant actif. Tu peux recevoir des virements.',
        }).catch(() => {});
      }
    }
  }

  /* ── identity.verification_session.verified ────────────── */
  /* KYC réussi : auto-promote driver_status à verified       */
  if (type === 'identity.verification_session.verified') {
    const userId = obj.metadata?.user_id;
    if (userId) {
      await sbPatch(sbUrl, sbKey, 'profiles',
        `id=eq.${encodeURIComponent(userId)}`,
        {
          driver_status: 'verified',
          verification_status: 'verified',
          stripe_identity_status: 'verified',
          email_verified: true
        });
      console.log('[stripe-webhook] KYC verified pour user', userId);
    }
  }

  /* ── identity.verification_session.requires_input ──────── */
  /* KYC échec ou doc invalide : repasse en rejected         */
  if (type === 'identity.verification_session.requires_input' || type === 'identity.verification_session.canceled') {
    const userId = obj.metadata?.user_id;
    if (userId) {
      await sbPatch(sbUrl, sbKey, 'profiles',
        `id=eq.${encodeURIComponent(userId)}`,
        { stripe_identity_status: obj.status });
    }
  }

  /* ── transfer.created ──────────────────────────────────── */
  /* Virement créé vers le compte connecté livreur            */
  if (type === 'transfer.created') {
    await sbPatch(sbUrl, sbKey, 'payout_requests',
      `stripe_transfer_id=eq.${obj.id}`,
      { status: 'paid', processed_at: new Date().toISOString() });
  }

  /* ── transfer.reversed ──────────────────────────────────── */
  /* Virement annulé / remboursé                              */
  if (type === 'transfer.reversed') {
    await sbPatch(sbUrl, sbKey, 'payout_requests',
      `stripe_transfer_id=eq.${obj.id}`,
      { status: 'failed', failure_reason: 'Virement inversé par Stripe', processed_at: new Date().toISOString() });

    /* Remettre les gains en available */
    await sbPatch(sbUrl, sbKey, 'livreur_earnings',
      `stripe_transfer_id=eq.${obj.id}`,
      { status: 'available', stripe_transfer_id: null });
  }

  try {
  /* ── payment_intent.amount_capturable_updated ──────────── */
  /* Carte confirmée, fonds autorisés, capture manuelle prête */
  if (type === 'payment_intent.amount_capturable_updated') {
    const bookingId = obj.metadata?.booking_id;
    if (bookingId && obj.metadata?.type === 'ride_booking' && obj.status === 'requires_capture') {
      await requireOk(await sbPatch(sbUrl, sbKey, 'ride_bookings',
        `id=eq.${encodeURIComponent(bookingId)}`,
        {
          status: 'confirme',
          confirmed_at: new Date().toISOString(),
          stripe_payment_intent: obj.id,
          payment_status: 'requires_capture',
          payment_currency: obj.currency || 'cad',
          payment_authorized_at: new Date().toISOString()
        }), 'ride booking authorize webhook patch');

      await requireOk(await sbPost(sbUrl, sbKey, 'transaction_audit_events', {
        user_id: obj.metadata?.passenger_id || null,
        actor_id: obj.metadata?.passenger_id || null,
        event_type: 'ride_payment_authorized_requires_capture_webhook',
        amount_cents: obj.amount_capturable || obj.amount || 0,
        currency: obj.currency || 'cad',
        stripe_payment_intent: obj.id,
        status: obj.status,
        evidence: { source: 'api/stripe-webhook', event_id: event.id, ride_id: obj.metadata?.ride_id || null, booking_id: bookingId }
      }), 'ride payment authorize audit insert');

      // Code de sécurité du trajet (créé dès l'autorisation) et confirmation au passager avec le code,
      // même si le passager a fermé la page avant la fin du paiement. Une seule fois (courriel dédoublonné).
      try {
        const R = require('../lib/_rides');
        const ctxR = { sbUrl, sbKey };
        const bRes = await fetch(`${sbUrl}/rest/v1/ride_bookings?id=eq.${encodeURIComponent(bookingId)}&select=*&limit=1`, { headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}` } });
        const booking = bRes.ok ? (await bRes.json())[0] : null;
        if (booking) {
          await R.assurerCodeTrajet(ctxR, booking);
          await R.sendBookingConfirmationEmails(ctxR, booking);
        }
      } catch (e) {
        console.warn('[stripe-webhook] code trajet / confirmation :', e.message);
      }
    }

    const livraisonId = obj.metadata?.livraison_id;
    if (livraisonId && obj.status === 'requires_capture') {
      await requireOk(await sbPatch(sbUrl, sbKey, 'livraisons',
        `id=eq.${encodeURIComponent(livraisonId)}`,
        {
          statut: 'paiement_autorise',
          stripe_payment_intent: obj.id,
          payment_intent_id: obj.id
        }), 'delivery authorize webhook patch');

      await requireOk(await sbPost(sbUrl, sbKey, 'transaction_audit_events', {
        livraison_id: livraisonId,
        user_id: obj.metadata?.expediteur_id || null,
        actor_id: obj.metadata?.expediteur_id || null,
        event_type: 'payment_authorized_requires_capture_webhook',
        amount_cents: obj.amount_capturable || obj.amount || 0,
        currency: obj.currency || 'cad',
        stripe_payment_intent: obj.id,
        status: obj.status,
        evidence: { source: 'api/stripe-webhook', event_id: event.id }
      }), 'delivery payment authorize audit insert');

      // Commande téléphonique (26 nov. 2026) : alerte [PP-ALERTE] Livraison et notification aux livreurs
      // permis AU PAIEMENT (pas à la création). Une seule fois, même si Stripe renvoie l'événement.
      if (obj.metadata?.source === 'telephone') {
        try {
          const { apresPaiementCommande } = require('../lib/_commande-telephone');
          const { deliverPush } = require('../lib/_push');
          await apresPaiementCommande({ sbUrl, sbKey }, livraisonId, { deliverPush });
        } catch (e) {
          console.warn('[stripe-webhook] commande téléphonique :', e.message);
        }
      }
    }
  }

  /* ── payment_intent.succeeded ───────────────────────────── */
  /* Capture complétée : garder Supabase aligné avec Stripe    */
  if (type === 'payment_intent.succeeded') {
    const bookingId = obj.metadata?.booking_id;
    if (bookingId && obj.metadata?.type === 'ride_booking') {
      await requireOk(await sbPatch(sbUrl, sbKey, 'ride_bookings',
        `id=eq.${encodeURIComponent(bookingId)}`,
        {
          payment_status: 'succeeded',
          paid_at: new Date().toISOString()
        }), 'ride booking succeeded webhook patch');

      await requireOk(await sbPost(sbUrl, sbKey, 'transaction_audit_events', {
        user_id: obj.metadata?.passenger_id || null,
        actor_id: null,
        event_type: 'ride_payment_intent_succeeded_webhook_reconciled',
        amount_cents: obj.amount_received || obj.amount || 0,
        currency: obj.currency || 'cad',
        stripe_payment_intent: obj.id,
        status: obj.status,
        evidence: { source: 'api/stripe-webhook', event_id: event.id, ride_id: obj.metadata?.ride_id || null, booking_id: bookingId }
      }), 'ride payment succeeded audit insert');
    }

    const livraisonId = obj.metadata?.livraison_id;
    if (livraisonId) {
      await requireOk(await sbPatch(sbUrl, sbKey, 'livraisons',
        `id=eq.${encodeURIComponent(livraisonId)}`,
        { statut: 'payee' }), 'delivery succeeded webhook patch');

      await requireOk(await sbPost(sbUrl, sbKey, 'transaction_audit_events', {
        livraison_id: livraisonId,
        user_id: obj.metadata?.expediteur_id || null,
        actor_id: null,
        event_type: 'payment_intent_succeeded_webhook_reconciled',
        amount_cents: obj.amount_received || obj.amount || 0,
        currency: obj.currency || 'cad',
        stripe_payment_intent: obj.id,
        status: obj.status,
        evidence: { source: 'api/stripe-webhook', event_id: event.id }
      }), 'delivery payment succeeded audit insert');
    }
  }

  /* ── payment_intent.payment_failed ─────────────────────── */
  /* Paiement refusé/échoué : libérer la réservation et tracer */
  if (type === 'payment_intent.payment_failed') {
    const failureMessage = obj.last_payment_error?.message || 'Paiement refusé ou échoué';
    const bookingId = obj.metadata?.booking_id;
    if (bookingId && obj.metadata?.type === 'ride_booking') {
      await requireOk(await sbPatch(sbUrl, sbKey, 'ride_bookings',
        `id=eq.${encodeURIComponent(bookingId)}`,
        { payment_status: 'failed' }), 'ride booking failed webhook patch');

      await requireOk(await sbPost(sbUrl, sbKey, 'transaction_audit_events', {
        user_id: obj.metadata?.passenger_id || null,
        actor_id: null,
        event_type: 'ride_payment_intent_failed_webhook',
        amount_cents: obj.amount || 0,
        currency: obj.currency || 'cad',
        stripe_payment_intent: obj.id,
        status: obj.status || 'failed',
        evidence: {
          source: 'api/stripe-webhook',
          event_id: event.id,
          ride_id: obj.metadata?.ride_id || null,
          booking_id: bookingId,
          failure_code: obj.last_payment_error?.code || null,
          failure_message: failureMessage
        }
      }), 'ride payment failed audit insert');
    }

    const livraisonId = obj.metadata?.livraison_id;
    if (livraisonId) {
      // Un échec ancien ne doit pas annuler une autorisation ou une assignation plus récente.
      await requireOk(await sbPatch(sbUrl, sbKey, 'livraisons',
        `id=eq.${encodeURIComponent(livraisonId)}&livreur_id=is.null&statut=in.(en_attente,publie,offre_recue)`,
        { statut: 'en_attente' }), 'delivery failed webhook patch');

      await requireOk(await sbPost(sbUrl, sbKey, 'transaction_audit_events', {
        livraison_id: livraisonId,
        user_id: obj.metadata?.expediteur_id || null,
        actor_id: null,
        event_type: 'payment_intent_failed_webhook',
        amount_cents: obj.amount || 0,
        currency: obj.currency || 'cad',
        stripe_payment_intent: obj.id,
        status: obj.status || 'failed',
        evidence: {
          source: 'api/stripe-webhook',
          event_id: event.id,
          failure_code: obj.last_payment_error?.code || null,
          failure_message: failureMessage
        }
      }), 'delivery payment failed audit insert');
    }
  }
  } catch (e) {
    console.error('[stripe-webhook] critical payment event failed', type, e.message);
    return res.status(500).json({ error: 'Webhook Stripe non traite', details: e.message });
  }

  /* ── payout.paid ────────────────────────────────────────── */
  /* Virement arrivé sur le compte bancaire du livreur        */
  if (type === 'payout.paid') {
    await sbPatch(sbUrl, sbKey, 'payout_requests',
      `stripe_transfer_id=eq.${obj.id}`,
      { status: 'paid', processed_at: new Date().toISOString() });
  }

  /* ── payout.failed ──────────────────────────────────────── */
  /* Échec du virement bancaire                               */
  if (type === 'payout.failed') {
    await sbPatch(sbUrl, sbKey, 'payout_requests',
      `stripe_transfer_id=eq.${obj.id}`,
      { status: 'failed', failure_reason: obj.failure_message || 'Echec virement bancaire', processed_at: new Date().toISOString() });

    await sbPatch(sbUrl, sbKey, 'livreur_earnings',
      `stripe_transfer_id=eq.${obj.id}`,
      { status: 'available', stripe_transfer_id: null });
  }

  /* ── customer.subscription.created / updated ───────────── */
  if (type === 'customer.subscription.created' || type === 'customer.subscription.updated') {
    const supabaseId = obj.metadata?.supabase_id;
    if (supabaseId) {
      const plan   = obj.metadata?.plan || null;
      const status = obj.status || 'active';
      const endAt  = obj.current_period_end
        ? new Date(obj.current_period_end * 1000).toISOString()
        : null;
      await sbPatch(sbUrl, sbKey, 'profiles', `id=eq.${supabaseId}`, {
        subscription_plan:   status === 'active' ? plan : null,
        subscription_status: status,
        subscription_end_at: endAt,
        stripe_customer_id:  obj.customer || null,
      }).catch(() => {});
    }
  }

  /* ── customer.subscription.deleted ─────────────────────── */
  if (type === 'customer.subscription.deleted') {
    const supabaseId = obj.metadata?.supabase_id;
    if (supabaseId) {
      await sbPatch(sbUrl, sbKey, 'profiles', `id=eq.${supabaseId}`, {
        subscription_plan:   null,
        subscription_status: 'canceled',
        subscription_end_at: obj.current_period_end
          ? new Date(obj.current_period_end * 1000).toISOString()
          : null,
      }).catch(() => {});
    }
  }

  return res.status(200).json({ received: true, type });
};

/* Vercel : désactiver le body parser pour conserver le body brut
   (indispensable à la vérification de signature Stripe). */
module.exports.config = { api: { bodyParser: false } };
