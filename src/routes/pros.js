const router = require('express').Router();
const { authenticate, optionalAuthenticate } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const { createLimiter } = require('../config/rateLimit');
const prosController = require('../controllers/prosController');
const connect = require('../controllers/proConnectController');

const perUser = (name, max, message) =>
  createLimiter(name, {
    windowMs: 60 * 60 * 1000,
    max,
    keyGenerator: (req) => `${name}:${req.user?.id || req.ip}`,
    message: { error: message },
  });
const connectLimiter = perUser('pro-connect', 10, 'You’ve sent a lot of requests. Try again in an hour.');
const reviewLimiter = perUser('pro-review', 20, 'Too many review changes. Try again in an hour.');
const reportLimiter = perUser('pro-review-report', 20, 'Too many reports. Try again in an hour.');

router.get('/', asyncHandler(prosController.list));
router.get('/categories', asyncHandler(connect.categories));
router.get('/founding-wall', asyncHandler(prosController.foundingWall));
router.get('/my', authenticate, asyncHandler(prosController.getMy));
router.post('/apply', authenticate, asyncHandler(prosController.apply));
router.get('/verifications', authenticate, asyncHandler(prosController.myVerifications));
router.post('/verifications', authenticate, asyncHandler(prosController.requestVerification));

// Connect requests
router.get('/connections/inbox', authenticate, asyncHandler(connect.inbox));
router.get('/connections/sent', authenticate, asyncHandler(connect.sent));
router.patch('/connections/:id/cancel', authenticate, asyncHandler(connect.cancel));
router.patch('/connections/:id', authenticate, asyncHandler(connect.respond));

// Reviews
router.post('/reviews/:id/report', authenticate, reportLimiter, asyncHandler(connect.reportReview));

router.get('/:id', optionalAuthenticate, asyncHandler(prosController.getById));
router.post('/:id/connect', authenticate, connectLimiter, asyncHandler(connect.connect));
router.get('/:id/reviews', asyncHandler(connect.listReviews));
router.post('/:id/reviews', authenticate, reviewLimiter, asyncHandler(connect.upsertReview));
router.delete('/:id/reviews/mine', authenticate, asyncHandler(connect.deleteMyReview));

module.exports = router;
