const router = require('express').Router();
const { createLimiter } = require('../config/rateLimit');
const { authenticate } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const membership = require('../services/membershipService');
const aiController = require('../controllers/aiController');

const DAY_MS = 24 * 60 * 60 * 1000;
// Daily Limi messages per plan. Keeps the OpenRouter budget safe from heavy users.
const DAILY_CHAT = { free: 10, student: 30, member: 30, vip: 60 };
const isAdmin = (req) => ['admin', 'super_admin'].includes(req.profile?.role);
const userKey = (prefix) => (req) => `${prefix}:${req.user?.id || req.ip}`;

const burstLimiter = createLimiter('ai', {
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: userKey('ai'),
  message: { error: 'You’re chatting fast! Give Limi a few minutes and try again.' },
});

const dailyChatLimiter = createLimiter('ai-day', {
  windowMs: DAY_MS,
  max: (req) => DAILY_CHAT[membership.effectiveTier(req.profile)] ?? DAILY_CHAT.free,
  skip: isAdmin,
  keyGenerator: userKey('ai-day'),
  message: { error: 'You’ve reached today’s Limi limit. It resets in 24 hours. Paid plans get more Limi chats each day.' },
});

const dailyDraftLimiter = createLimiter('ai-draft-day', {
  windowMs: DAY_MS,
  max: 10,
  skip: isAdmin,
  keyGenerator: userKey('ai-draft-day'),
  message: { error: 'You’ve used today’s 10 Limi deal drafts. Try again tomorrow, or write the deal yourself.' },
});

router.post('/chat', authenticate, burstLimiter, dailyChatLimiter, asyncHandler(aiController.chat));
router.post('/deal-draft', authenticate, burstLimiter, dailyDraftLimiter, asyncHandler(aiController.draftDeal));

module.exports = router;
