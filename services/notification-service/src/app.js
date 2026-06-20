const jwt = require('jsonwebtoken');
const redis = require('redis');
const Logger = require('../../../shared/libs/logger');

const logger = new Logger('gateway');
const redisClient = redis.createClient({
  url: process.env.REDIS_URL || 'redis://redis:6379'
});
redisClient.on('error', (err) => logger.error('Redis error:', err));
redisClient.connect();

const authMiddleware = async (req, res, next) => {
  // Skip auth for public endpoints
  if (req.path.startsWith('/auth') || req.path.startsWith('/health')) {
    return next();
  }

  const token = req.headers.authorization?.split(' ')[1];
  
  if (!token) {
    return res.status(401).json({
      error: 'Authentication required',
      message: 'Please provide a valid token'
    });
  }

  try {
    // Check if token is revoked
    const isRevoked = await redisClient.get(`revoked:${token}`);
    if (isRevoked) {
      return res.status(401).json({
        error: 'Token revoked',
        message: 'Please login again'
      });
    }

    // Verify token
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    
    // Attach user to request
    req.user = decoded;
    req.userId = decoded.id || decoded.userId;

    // Add user to headers for downstream services
    req.headers['x-user-id'] = req.userId;
    req.headers['x-user-role'] = decoded.role || 'user';

    next();
  } catch (error) {
    logger.error('Auth error:', error);
    
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({
        error: 'Token expired',
        message: 'Please refresh your token'
      });
    }

    if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({
        error: 'Invalid token',
        message: 'Please provide a valid token'
      });
    }

    return res.status(500).json({
      error: 'Authentication failed',
      message: 'An error occurred during authentication'
    });
  }
};

module.exports = authMiddleware;