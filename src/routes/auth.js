const router = require('express').Router();
const { createLimiter } = require('../config/rateLimit');
const { body } = require('express-validator');
const { authenticate } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const authController = require('../controllers/authController');

const otpLimiter = createLimiter('otp', {
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many attempts. Please try again later.' },
});

// Slow down password guessing: 10 tries per email+IP per 15 minutes.
const loginLimiter = createLimiter('login', {
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => `login:${String(req.body?.email || '').trim().toLowerCase()}:${req.ip}`,
  message: { error: 'Too many sign-in attempts. Wait 15 minutes or reset your password.' },
});

router.post(
  '/register',
  [
    body('email').isEmail().withMessage('Enter a valid email address.').normalizeEmail(),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters.'),
    body('full_name').trim().notEmpty().withMessage('Enter your first and last name.'),
  ],
  asyncHandler(authController.register)
);

router.post(
  '/verify-email',
  otpLimiter,
  [
    body('email').isEmail().withMessage('Enter a valid email address.').normalizeEmail(),
    body('code').trim().isLength({ min: 4, max: 8 }).withMessage('Enter the 6-digit code from your email.'),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters.'),
  ],
  asyncHandler(authController.verifyEmail)
);

router.post(
  '/resend-verify',
  otpLimiter,
  [body('email').isEmail().withMessage('Enter a valid email address.').normalizeEmail()],
  asyncHandler(authController.resendVerify)
);

router.post(
  '/login',
  loginLimiter,
  [
    body('email').isEmail().withMessage('Enter a valid email address.').normalizeEmail(),
    body('password').notEmpty().withMessage('Enter your password.'),
  ],
  asyncHandler(authController.login)
);

router.post('/logout', authenticate, asyncHandler(authController.logout));

router.post(
  '/forgot-password',
  otpLimiter,
  [body('email').isEmail().withMessage('Enter a valid email address.').normalizeEmail()],
  asyncHandler(authController.forgotPassword)
);

router.post(
  '/reset-password-with-code',
  otpLimiter,
  [
    body('email').isEmail().withMessage('Enter a valid email address.').normalizeEmail(),
    body('code').trim().isLength({ min: 4, max: 8 }).withMessage('Enter the 6-digit code from your email.'),
    body('new_password').optional().isLength({ min: 8 }).withMessage('Password must be at least 8 characters.'),
    body('password').optional().isLength({ min: 8 }).withMessage('Password must be at least 8 characters.'),
  ],
  asyncHandler(authController.resetPasswordWithCode)
);

router.post(
  '/reset-password',
  authenticate,
  [body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters.')],
  asyncHandler(authController.resetPassword)
);

router.post('/accept-agreements', authenticate, asyncHandler(authController.acceptAgreements));
router.get('/me', authenticate, asyncHandler(authController.getMe));

module.exports = router;
