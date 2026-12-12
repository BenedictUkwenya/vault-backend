const { GoogleAuth } = require('google-auth-library');
const logger = require('../config/logger');
const storeBilling = require('./storeBilling');

const PACKAGE_NAME = process.env.GOOGLE_PLAY_PACKAGE_NAME || 'com.blacklimitless.mobile';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

let authClient = null;
/** A Google Cloud service account with "View financial data" + "Manage orders and subscriptions" in Play Console. */
function configured() {
  return !!process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
}

async function client() {
  if (!configured()) {
    const err = new Error('Google Play billing is not set up yet.');
    err.status = 503;
    throw err;
  }
  if (!authClient) {
    const auth = new GoogleAuth({
      credentials: JSON.parse(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON),
      scopes: ['https://www.googleapis.com/auth/androidpublisher'],
    });
    authClient = await auth.getClient();
  }
  return authClient;
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

async function getSubscription(purchaseToken) {
  const c = await client();
  const url = `${API}/${PACKAGE_NAME}/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`;
  const { data } = await c.request({ url, method: 'GET' });
  return data;
}

/** Google requires acknowledging within 3 days or it refunds. The app also does this; this is a backstop. */
async function acknowledge(productId, purchaseToken) {
  const c = await client();
  const url = `${API}/${PACKAGE_NAME}/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`;
  await c.request({ url, method: 'POST', data: {} });
}

/** subscriptionsv2 state → our subscription_status enum. */
function mapState(state, expiresMs) {
  const notExpired = expiresMs && expiresMs > Date.now();
  switch (state) {
    case 'SUBSCRIPTION_STATE_ACTIVE':
      return 'active';
    case 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD':
      return 'past_due';
    case 'SUBSCRIPTION_STATE_CANCELED': // auto-renew off; access continues until expiry
      return notExpired ? 'active' : 'canceled';
    case 'SUBSCRIPTION_STATE_ON_HOLD':
    case 'SUBSCRIPTION_STATE_PAUSED':
      return 'unpaid';
    case 'SUBSCRIPTION_STATE_PENDING':
      return 'incomplete';
    case 'SUBSCRIPTION_STATE_EXPIRED':
    default:
      return 'canceled';
  }
}

function normalize(purchaseToken, data) {
  const line = (data.lineItems || [])[0] || {};
  const expiresMs = line.expiryTime ? Date.parse(line.expiryTime) : null;
  const status = mapState(data.subscriptionState, expiresMs);
  return {
    provider: 'google',
    storeId: purchaseToken,
    productId: line.productId,
    status,
    periodStart: data.startTime || null,
    periodEnd: expiresMs ? new Date(expiresMs).toISOString() : null,
    cancelAtPeriodEnd: line.autoRenewingPlan ? line.autoRenewingPlan.autoRenewEnabled === false : true,
    environment: data.testPurchase ? 'Sandbox' : 'Production',
  };
}

/**
 * Reads the subscription from Google, ends the plan it replaced (upgrades issue a new token),
 * saves it, and acknowledges it. `expectedUserId` must match the account ID set at purchase.
 */
async function sync(purchaseToken, expectedUserId) {
  const data = await getSubscription(purchaseToken);
  const buyer = data.externalAccountIdentifiers?.obfuscatedExternalAccountId || null;
  const owner = await storeBilling.ownerOf('google', purchaseToken);
  const userId = expectedUserId || buyer || owner;
  if (!userId) {
    logger.warn('Google subscription without a known buyer');
    return null;
  }
  if (buyer && buyer !== userId) throw new storeBilling.StoreOwnershipError();

  if (data.linkedPurchaseToken && (await storeBilling.ownerOf('google', data.linkedPurchaseToken)) === userId) {
    await storeBilling.endStoreSubscription('google', data.linkedPurchaseToken);
  }
  const sub = normalize(purchaseToken, data);
  const result = await storeBilling.saveStoreSubscription(userId, sub);

  if (data.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING' && sub.productId) {
    try {
      await acknowledge(sub.productId, purchaseToken);
    } catch (err) {
      logger.warn('Google acknowledge failed', { message: err.message });
    }
  }
  return result;
}

/** Called by the app after a purchase or restore. */
async function verifyPurchase(userId, purchaseToken) {
  if (!purchaseToken || typeof purchaseToken !== 'string') throw badRequest('Missing purchase data.');
  try {
    return await sync(purchaseToken, userId);
  } catch (err) {
    if (err.status) throw err;
    logger.warn('Google purchase lookup failed', { message: err.message, code: err.response?.status });
    throw badRequest('This purchase could not be verified with Google Play.');
  }
}

async function refresh(userId, purchaseToken) {
  if (!configured()) return null;
  return sync(purchaseToken, userId);
}

/**
 * Real-time developer notifications, pushed by Google Cloud Pub/Sub.
 * The body is only a hint: the subscription is always re-read from Google, so a forged push can't grant anything.
 */
async function handleNotification(body) {
  const raw = body?.message?.data;
  if (!raw) return;
  const payload = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
  if (payload.testNotification) {
    logger.info('Google Play test notification received');
    return;
  }
  const token = payload.subscriptionNotification?.purchaseToken;
  if (!token) return;
  await sync(token, null);
}

module.exports = { verifyPurchase, refresh, handleNotification, configured };
