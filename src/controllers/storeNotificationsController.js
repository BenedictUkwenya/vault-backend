const crypto = require('crypto');
const logger = require('../config/logger');
const appleBilling = require('../services/appleBilling');
const googleBilling = require('../services/googleBilling');

/**
 * App Store Server Notifications V2. Set this URL in App Store Connect → App Information:
 *   https://<backend>/api/payments/apple/notifications
 * The payload is signed by Apple and checked against Apple's root certificate.
 */
async function appleNotification(req, res) {
  try {
    await appleBilling.handleNotification(req.body?.signedPayload);
  } catch (err) {
    logger.error('Apple notification failed', { message: err.message });
    // A bad signature will never succeed; anything else gets retried by Apple.
    return res.status(err.status === 400 ? 400 : 500).json({ error: 'Notification not processed' });
  }
  res.json({ received: true });
}

function sameSecret(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Google Play real-time developer notifications via a Pub/Sub push subscription:
 *   https://<backend>/api/payments/google/rtdn?token=<GOOGLE_RTDN_TOKEN>
 * The subscription is re-read from Google, so the message itself can't grant anything.
 */
async function googleNotification(req, res) {
  if (process.env.GOOGLE_RTDN_TOKEN && !sameSecret(req.query.token, process.env.GOOGLE_RTDN_TOKEN)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    await googleBilling.handleNotification(req.body);
  } catch (err) {
    logger.error('Google notification failed', { message: err.message });
    return res.status(500).json({ error: 'Notification not processed' });
  }
  res.json({ received: true });
}

module.exports = { appleNotification, googleNotification };
