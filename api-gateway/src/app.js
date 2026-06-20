const express = require('express');
const httpProxy = require('http-proxy-middleware');
const helmet = require('helmet');
const compression = require('compression');
const cors = require('cors');
const authMiddleware = require('./middleware/auth');
const rateLimiters = require('./middleware/rateLimiter');
const { requestLogger } = require('./middleware/logger');
const errorHandler = require('./middleware/errorHandler');
const Logger = require('../../shared/libs/logger');

const app = express();
const PORT = process.env.PORT || 3000;
const logger = new Logger('gateway');

// Middleware
app.use(helmet());
app.use(compression());
app.use(cors());
app.use(express.json());
app.use(requestLogger);

// Global rate limiting
app.use(rateLimiters.global);

// Auth middleware
app.use(authMiddleware);

// Service proxies
const services = {
  auth: {
    target: process.env.AUTH_SERVICE_URL || 'http://auth-service:3004',
    routes: ['/auth'],
    rateLimiter: rateLimiters.auth
  },
  products: {
    target: process.env.PRODUCT_SERVICE_URL || 'http://product-service:3001',
    routes: ['/products'],
    rateLimiter: rateLimiters.api
  },
  cart: {
    target: process.env.CART_SERVICE_URL || 'http://cart-service:3002',
    routes: ['/cart'],
    rateLimiter: rateLimiters.api
  },
  orders: {
    target: process.env.ORDER_SERVICE_URL || 'http://order-service:3005',
    routes: ['/orders'],
    rateLimiter: rateLimiters.api
  },
  payments: {
    target: process.env.PAYMENT_SERVICE_URL || 'http://payment-service:3003',
    routes: ['/payments'],
    rateLimiter: rateLimiters.api
  },
  notifications: {
    target: process.env.NOTIFICATION_SERVICE_URL || 'http://notification-service:3006',
    routes: ['/notifications'],
    rateLimiter: rateLimiters.api
  },
  analytics: {
    target: process.env.ANALYTICS_SERVICE_URL || 'http://analytics-service:3007',
    routes: ['/analytics'],
    rateLimiter: rateLimiters.api
  }
};

// Setup proxies
Object.entries(services).forEach(([name, config]) => {
  const { target, routes, rateLimiter } = config;

  routes.forEach(route => {
    // Apply rate limiter
    if (rateLimiter) {
      app.use(`/api${route}`, rateLimiter);
    }

    // Create proxy
    const proxy = httpProxy.createProxyMiddleware({
      target,
      changeOrigin: true,
      pathRewrite: {
        [`^/api${route}`]: ''
      },
      onProxyReq: (proxyReq, req) => {
        // Forward user info
        if (req.userId) {
          proxyReq.setHeader('x-user-id', req.userId);
        }
        if (req.user) {
          proxyReq.setHeader('x-user-email', req.user.email);
          proxyReq.setHeader('x-user-role', req.user.role || 'user');
        }
      },
      onError: (err, req, res) => {
        logger.error(`Proxy error for ${name}:`, err);
        res.status(503).json({
          error: 'Service unavailable',
          message: `${name} service is not responding`,
          service: name
        });
      }
    });

    app.use(`/api${route}`, proxy);
  });

  logger.info(`✅ ${name} service proxied at /api${routes.join(', /api')}`);
});

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'api-gateway',
    timestamp: new Date().toISOString(),
    services: Object.keys(services)
  });
});

// API version
app.get('/api/version', (req, res) => {
  res.json({
    version: '2.0.0',
    services: Object.keys(services),
    environment: process.env.NODE_ENV || 'development'
  });
});

// Error handling
app.use(errorHandler);

// Start server
app.listen(PORT, () => {
  logger.info(`🚀 API Gateway running on port ${PORT}`);
  logger.info(`📋 Available services: ${Object.keys(services).join(', ')}`);
});

module.exports = app;