const router = require('express').Router();
const { body } = require('express-validator');
const { authenticate, optionalAuthenticate, requireBusiness } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const dealsController = require('../controllers/dealsController');
const eventsController = require('../controllers/eventsController');
const { discountError } = require('../services/eventRules');

// Public — specific routes before /:id
router.get('/', optionalAuthenticate, asyncHandler(dealsController.list));
router.get('/week', optionalAuthenticate, asyncHandler(dealsController.dealsOfWeek));
router.get('/month', optionalAuthenticate, asyncHandler(dealsController.dealsOfMonth));
router.get('/college', optionalAuthenticate, asyncHandler(dealsController.collegeDeals));
router.get('/recent', optionalAuthenticate, asyncHandler(dealsController.recentDeals));
router.get('/popular', optionalAuthenticate, asyncHandler(dealsController.popularDeals));
router.get('/events', optionalAuthenticate, asyncHandler(dealsController.eventDeals));
router.get(
  '/:id/my-redemption',
  authenticate,
  asyncHandler(dealsController.getMyRedemption)
);
router.get('/:id/mine', authenticate, requireBusiness, asyncHandler(dealsController.getMine));
// Event guest list for the business that runs the event (admins use /admin/deals/:id/guests).
router.get('/:id/guests', authenticate, requireBusiness, asyncHandler(eventsController.guests));
router.get('/:id', optionalAuthenticate, asyncHandler(dealsController.getById));

// Auth required
router.post(
  '/:id/redeem',
  authenticate,
  asyncHandler(dealsController.redeem)
);
router.post('/verify-redemption', authenticate, asyncHandler(dealsController.verifyRedemption));
router.post('/:id/rsvp', authenticate, asyncHandler(eventsController.rsvp));
router.post('/:id/checkin', authenticate, requireBusiness, asyncHandler(eventsController.checkIn));

// Business portal — create/update/delete
router.post(
  '/',
  authenticate,
  requireBusiness,
  [
    body('title').trim().notEmpty(),
    body('discount_percentage').custom((value, { req }) => {
      const isEvent = req.body.is_event === true || req.body.is_event === 'true';
      // A free event may leave the discount out; it is stored as 0.
      if (isEvent && (value === undefined || value === null || value === '')) return true;
      const error = discountError(value, isEvent);
      if (error) throw new Error(error);
      return true;
    }),
  ],
  asyncHandler(dealsController.create)
);
router.patch(
  '/:id',
  authenticate,
  requireBusiness,
  asyncHandler(dealsController.update)
);
router.delete('/:id', authenticate, requireBusiness, asyncHandler(dealsController.remove));

module.exports = router;
