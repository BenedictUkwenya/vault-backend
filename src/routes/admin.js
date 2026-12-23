const router = require('express').Router();
const { createLimiter } = require('../config/rateLimit');
const { authenticate, requireAdmin, requireAdminStepUp } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const adminController = require('../controllers/adminController');
const locationsController = require('../controllers/locationsController');

router.use(authenticate, requireAdmin);

// Per-admin limits on the email-code step: each new challenge resets the attempt
// counter, so code requests themselves have to be capped.
const stepUpLimiter = createLimiter('admin-stepup', {
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => `stepup:${req.user?.id || req.ip}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many verification attempts. Wait 15 minutes and try again.' },
});

// Step-up unlock (no action-token required)
router.post('/security/challenge', stepUpLimiter, asyncHandler(adminController.securityChallenge));
router.post('/security/verify', stepUpLimiter, asyncHandler(adminController.securityVerify));
router.get('/security/status', asyncHandler(adminController.securityStatus));
router.post('/security/logout', asyncHandler(adminController.securityLogout));

// Read-only admin views (login as admin is enough)
router.get('/stats', asyncHandler(adminController.stats));
router.get('/analytics', asyncHandler(adminController.analyticsOverview));
router.get('/users', asyncHandler(adminController.listUsers));
router.get('/users/:id', asyncHandler(adminController.getUser));
router.get('/businesses', asyncHandler(adminController.listBusinesses));
router.get('/businesses/:id', asyncHandler(require('../controllers/adminBusinessController').getBusiness));
router.get('/category-rules', asyncHandler(adminController.listCategoryRules));
router.get('/deals', asyncHandler(adminController.listDeals));
router.get('/locations', asyncHandler(locationsController.list));
router.get('/subscriptions', asyncHandler(adminController.listSubscriptions));

const mediaController = require('../controllers/mediaController');
router.get('/media', asyncHandler(mediaController.listAdmin));

const prosController = require('../controllers/prosController');
router.get('/pros', asyncHandler(prosController.adminList));
router.get('/verifications', asyncHandler(prosController.adminListVerifications));
const supportController = require('../controllers/supportController');
router.get('/feedback', asyncHandler(supportController.adminListFeedback));
router.get('/giveaways', asyncHandler(supportController.adminGiveaway));
router.get('/qa-reviews', asyncHandler(prosController.adminQaReviews));

const eventsController = require('../controllers/eventsController');
const proConnect = require('../controllers/proConnectController');
router.get('/deals/:id/guests', asyncHandler(eventsController.guests));
router.get('/pro-connections', asyncHandler(proConnect.adminConnections));
router.get('/pro-reviews', asyncHandler(proConnect.adminReviews));

// Mutations require email verification token
router.use(requireAdminStepUp);

router.patch('/users/:id', asyncHandler(adminController.updateUser));
router.post('/users/:id/notify', asyncHandler(adminController.notifyUser));
router.delete('/users/:id', asyncHandler(adminController.deleteUser));
router.patch('/businesses/:id/approve', asyncHandler(adminController.approveBusiness));
router.patch('/businesses/:id/reject', asyncHandler(adminController.rejectBusiness));
router.patch('/businesses/:id/needs-info', asyncHandler(adminController.needsInfoBusiness));
router.post('/category-rules', asyncHandler(adminController.saveCategoryRule));
router.delete('/category-rules/:id', asyncHandler(adminController.deleteCategoryRule));
router.patch('/deals/:id/approve', asyncHandler(adminController.approveDeal));
router.patch('/deals/:id/reject', asyncHandler(adminController.rejectDeal));
router.delete('/deals/:id', asyncHandler(adminController.deleteDeal));
router.patch('/businesses/:id/featured', asyncHandler(adminController.toggleFeatured));
router.post('/locations', asyncHandler(locationsController.create));
router.patch('/locations/:id', asyncHandler(locationsController.update));
router.delete('/locations/:id', asyncHandler(locationsController.remove));
router.post('/notifications/broadcast', asyncHandler(adminController.broadcastNotification));
router.post('/media', asyncHandler(mediaController.create));
router.patch('/media/:id', asyncHandler(mediaController.update));
router.delete('/media/:id', asyncHandler(mediaController.remove));
router.patch('/pros/:id/approve', asyncHandler(prosController.adminApprove));
router.patch('/pros/:id/reject', asyncHandler(prosController.adminReject));
router.patch('/pros/:id/needs-info', asyncHandler(prosController.adminNeedsInfo));
router.patch('/verifications/:id', asyncHandler(prosController.adminUpdateVerification));
router.patch('/feedback/:id', asyncHandler(supportController.adminUpdateFeedback));
router.post('/giveaways/draw', asyncHandler(supportController.adminDrawGiveaway));

// Events (redesign B1)
router.patch('/deals/:id/event', asyncHandler(eventsController.adminSetEvent));
router.post('/deals/:id/invites', asyncHandler(eventsController.adminInvite));
router.delete('/deals/:id/invites/:userId', asyncHandler(eventsController.adminRemoveInvite));
router.post('/deals/:id/checkin', asyncHandler(eventsController.checkIn));

// BL Pro listing and reviews (redesign B2)
router.patch('/pros/:id/listing', asyncHandler(proConnect.adminSetListing));
router.patch('/pro-reviews/:id', asyncHandler(proConnect.adminModerateReview));

module.exports = router;
