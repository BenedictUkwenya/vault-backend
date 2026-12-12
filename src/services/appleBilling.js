const fs = require('fs');
const {
  AppStoreServerAPIClient,
  SignedDataVerifier,
  Environment,
  Status,
} = require('@apple/app-store-server-library');
const logger = require('../config/logger');
const appleRootCerts = require('../config/appleRootCerts');
const storeBilling = require('./storeBilling');

const BUNDLE_ID = process.env.APPLE_BUNDLE_ID || 'com.blacklimitless.mobile';
const APP_APPLE_ID = Number(process.env.APPLE_APP_ID || 6802034054);

/** The In-App Purchase key (.p8). On Vercel the PEM text is in APPLE_IAP_PRIVATE_KEY; locally a file path also works. */
function signingKey() {
  if (process.env.APPLE_IAP_PRIVATE_KEY) return process.env.APPLE_IAP_PRIVATE_KEY.replace(/\\n/g, '\n');
  if (process.env.APPLE_IAP_KEY_PATH) return fs.readFileSync(process.env.APPLE_IAP_KEY_PATH, 'utf8');
  return null;
}

function apiConfigured() {
  return !!(process.env.APPLE_IAP_KEY_ID && process.env.APPLE_IAP_ISSUER_ID && signingKey());
}

const verifiers = {};
function verifierFor(environment) {
  const env = environment === Environment.SANDBOX ? Environment.SANDBOX : Environment.PRODUCTION;
  if (!verifiers[env]) {
    verifiers[env] = new SignedDataVerifier(
      appleRootCerts,
      true,
      env,
      BUNDLE_ID,
      env === Environment.PRODUCTION ? APP_APPLE_ID : undefined
    );
  }
  return verifiers[env];
}

const clients = {};
function clientFor(environment) {
  const env = environment === Environment.SANDBOX ? Environment.SANDBOX : Environment.PRODUCTION;
  if (!clients[env]) {
    clients[env] = new AppStoreServerAPIClient(
      signingKey(),
      process.env.APPLE_IAP_KEY_ID,
      process.env.APPLE_IAP_ISSUER_ID,
      BUNDLE_ID,
      env
    );
  }
  return clients[env];
}

/**
 * Reads the environment claim before verification so the matching verifier is used.
 * Sandbox is accepted on purpose: TestFlight and App Review purchase in the sandbox.
 * The signature is still checked against Apple's root certificate by the verifier.
 */
function claimedEnvironment(jws, pick) {
  try {
    const payload = JSON.parse(Buffer.from(String(jws).split('.')[1], 'base64url').toString('utf8'));
    const env = pick(payload);
    return env === Environment.SANDBOX ? Environment.SANDBOX : Environment.PRODUCTION;
  } catch {
    return Environment.PRODUCTION;
  }
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

const msToIso = (ms) => (ms ? new Date(Number(ms)).toISOString() : null);

/** Apple subscription status → our subscription_status enum. */
function mapStatus(appleStatus, tx, renewal) {
  if (tx?.revocationDate) return 'canceled';
  switch (Number(appleStatus)) {
    case Status.ACTIVE:
      return tx?.offerDiscountType === 'FREE_TRIAL' ? 'trialing' : 'active';
    case Status.BILLING_GRACE_PERIOD:
      return 'past_due'; // keeps access while Apple retries the card
    case Status.BILLING_RETRY:
      return 'unpaid';
    case Status.EXPIRED:
    case Status.REVOKED:
    default:
      return 'canceled';
  }
}

function normalize(tx, renewal, appleStatus, environment) {
  const status = mapStatus(appleStatus, tx, renewal);
  const graceEnd = status === 'past_due' ? renewal?.gracePeriodExpiresDate : null;
  return {
    provider: 'apple',
    storeId: tx.originalTransactionId,
    productId: tx.productId,
    status,
    periodStart: msToIso(tx.purchaseDate),
    periodEnd: msToIso(graceEnd || tx.expiresDate),
    cancelAtPeriodEnd: renewal ? Number(renewal.autoRenewStatus) === 0 : false,
    environment,
  };
}

/** Without API access: decide from the signed transaction alone. */
function fromTransactionOnly(tx, environment) {
  const live = !tx.revocationDate && tx.expiresDate && Number(tx.expiresDate) > Date.now();
  return normalize(tx, null, live ? Status.ACTIVE : Status.EXPIRED, environment);
}

/** Asks Apple for the subscription's current state (renewals, plan changes, refunds). */
async function currentState(originalTransactionId, environment) {
  const response = await clientFor(environment).getAllSubscriptionStatuses(originalTransactionId);
  const verifier = verifierFor(environment);
  for (const group of response.data || []) {
    for (const item of group.lastTransactions || []) {
      if (item.originalTransactionId !== originalTransactionId) continue;
      const tx = await verifier.verifyAndDecodeTransaction(item.signedTransactionInfo);
      const renewal = item.signedRenewalInfo ? await verifier.verifyAndDecodeRenewalInfo(item.signedRenewalInfo) : null;
      return { tx, sub: normalize(tx, renewal, item.status, environment) };
    }
  }
  return null;
}

/**
 * Called by the app right after a purchase or restore, with StoreKit 2's signed transaction (JWS).
 * The purchase carries appAccountToken = the buyer's user ID, so one Apple ID can't unlock two accounts.
 */
async function verifyPurchase(userId, signedTransaction) {
  if (!signedTransaction || typeof signedTransaction !== 'string') throw badRequest('Missing purchase data.');
  const environment = claimedEnvironment(signedTransaction, (p) => p.environment);
  let tx;
  try {
    tx = await verifierFor(environment).verifyAndDecodeTransaction(signedTransaction);
  } catch (err) {
    logger.warn('Apple transaction failed verification', { message: err.message });
    throw badRequest('This purchase could not be verified with Apple.');
  }
  if (tx.appAccountToken && tx.appAccountToken.toLowerCase() !== String(userId).toLowerCase()) {
    throw new storeBilling.StoreOwnershipError();
  }

  let sub = fromTransactionOnly(tx, environment);
  if (apiConfigured()) {
    try {
      const state = await currentState(tx.originalTransactionId, environment);
      if (state) sub = state.sub;
    } catch (err) {
      logger.warn('Apple status lookup failed; using the signed transaction', { message: err.message });
    }
  }
  return storeBilling.saveStoreSubscription(userId, sub);
}

/** Re-reads one subscription from Apple (used when a saved period has ended without a renewal notice). */
async function refresh(userId, originalTransactionId, environment) {
  if (!apiConfigured()) return null;
  const state = await currentState(originalTransactionId, environment || Environment.PRODUCTION);
  if (!state) return null;
  return storeBilling.saveStoreSubscription(userId, state.sub);
}

/**
 * App Store Server Notifications V2 (renewals, expiry, refunds, plan changes).
 * Always re-reads the subscription so notifications arriving out of order can't roll it back.
 */
async function handleNotification(signedPayload) {
  if (!signedPayload) throw badRequest('Missing signedPayload.');
  const environment = claimedEnvironment(signedPayload, (p) => p.data?.environment);
  const verifier = verifierFor(environment);
  let notification;
  try {
    notification = await verifier.verifyAndDecodeNotification(signedPayload);
  } catch (err) {
    logger.warn('Apple notification failed verification', { message: err.message });
    throw badRequest('Notification could not be verified.');
  }
  const data = notification.data;
  if (!data?.signedTransactionInfo) {
    logger.info('Apple notification without a transaction', { type: notification.notificationType });
    return;
  }
  const tx = await verifier.verifyAndDecodeTransaction(data.signedTransactionInfo);
  const userId = tx.appAccountToken || (await storeBilling.ownerOf('apple', tx.originalTransactionId));
  if (!userId) {
    logger.warn('Apple notification for an unknown subscriber', {
      type: notification.notificationType,
      originalTransactionId: tx.originalTransactionId,
    });
    return;
  }

  let sub = null;
  if (apiConfigured()) {
    const state = await currentState(tx.originalTransactionId, environment);
    sub = state?.sub || null;
  }
  if (!sub) {
    const renewal = data.signedRenewalInfo ? await verifier.verifyAndDecodeRenewalInfo(data.signedRenewalInfo) : null;
    sub = data.status ? normalize(tx, renewal, data.status, environment) : fromTransactionOnly(tx, environment);
  }
  await storeBilling.saveStoreSubscription(userId, sub);
  logger.info('Apple notification applied', {
    type: notification.notificationType,
    subtype: notification.subtype,
    status: sub.status,
  });
}

module.exports = { verifyPurchase, refresh, handleNotification, apiConfigured };
