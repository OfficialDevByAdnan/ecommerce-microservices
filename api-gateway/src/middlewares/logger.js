const morgan = require('morgan');
const Logger = require('../../../shared/libs/logger');

const logger = new Logger('gateway');

// Custom token for logging
morgan.token('user', (req) => {
  return req.user ? req.user.id : 'anonymous';
});

morgan.token('response-time-ms', (req, res) => {
  return res.getHeader('X-Response-Time') || '0';
});

// Request logger middleware
const requestLogger = (req, res, next) => {
  const start = Date.now();
  
  // Log request
  logger.info(`↗️ ${req.method} ${req.url}`, {
    method: req.method,
    url: req.url,
    ip: req.ip,
    userAgent: req.headers['user-agent'],
    userId: req.user?.id
  });

  // Log response
  res.on('finish', () => {
    const duration = Date.now() - start;
    logger.info(`↘️ ${req.method} ${req.url} - ${res.statusCode}`, {
      method: req.method,
      url: req.url,
      statusCode: res.statusCode,
      duration: `${duration}ms`,
      userId: req.user?.id
    });
  });

  next();
};

module.exports = { requestLogger, morgan };