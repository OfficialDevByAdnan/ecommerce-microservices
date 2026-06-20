const rateLimit = require('express-rate-limit');
const redis = require('redis');
const Logger = require('../../../shared/libs/logger');

const logger = new Logger('rate-limiter');

// Redis store for rate limiting
class RedisStore {
  constructor(redisClient) {
    this.redis = redisClient;
    this.prefix = 'rate_limit:';
  }

  async increment(key) {
    const fullKey = `${this.prefix}${key}`;
    const count = await this.redis.incr(fullKey);
    if (count === 1) {
      await this.redis.expire(fullKey, 60);
    }
    return count;
  }

  async resetKey(key) {
    await this.redis.del(`${this.prefix}${key}`);
  }
}

const redisClient = redis.createClient({
  url: process.env.REDIS_URL || 'redis://redis:6379'
});
redisClient.on('error', (err) => logger.error('Redis error:', err));
redisClient.connect();

// Create rate limiters
const createLimiter = (options = {}) => {
  const store = new RedisStore(redisClient);

  return rateLimit({
    windowMs: options.windowMs || 60 * 1000,
    max: options.max || 100,
    message: options.message || 'Too many requests, please try again later',
    statusCode: 429,
    keyGenerator: (req) => {
      return req.userId || req.ip;
    },
    skip: (req) => {
      // Skip rate limiting for health checks
      return req.path === '/health';
    },
    handler: (req, res) => {
      logger.warn(`Rate limit exceeded for ${req.ip}`);
      res.status(429).json({
        error: 'Rate limit exceeded',
        message: 'Please try again later',
        retryAfter: Math.ceil(options.windowMs / 1000)
      });
    },
    store: store
  });
};

// Different limiters for different endpoints
const rateLimiters = {
  global: createLimiter({
    windowMs: 60 * 1000,
    max: 100,
    message: 'Global rate limit exceeded'
  }),
  auth: createLimiter({
    windowMs: 60 * 1000,
    max: 20,
    message: 'Too many authentication attempts'
  }),
  api: createLimiter({
    windowMs: 60 * 1000,
    max: 200,
    message: 'API rate limit exceeded'
  }),
  admin: createLimiter({
    windowMs: 60 * 1000,
    max: 50,
    message: 'Admin rate limit exceeded'
  })
};

module.exports = rateLimiters;