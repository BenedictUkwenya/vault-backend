const router = require('express').Router();
const { asyncHandler } = require('../middleware/errorHandler');
const paymentsController = require('../controllers/paymentsController');
const storeNotifications = require('../controllers/storeNotificationsController');

// Stripe webhook — raw body middleware applied in index.js
router.post('/webhook', asyncHandler(paymentsController.webhook));

// App Store Server Notifications V2 and Google Play real-time developer notifications
router.post('/apple/notifications', asyncHandler(storeNotifications.appleNotification));
router.post('/google/rtdn', asyncHandler(storeNotifications.googleNotification));

module.exports = router;
