const express = require('express');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const mongoose = require('mongoose');
const redis = require('redis');
const { v4: uuidv4 } = require('uuid');
const morgan = require('morgan');
const helmet = require('helmet');
const cors = require('cors');
const winston = require('winston');
const eventBus = require('../../../shared/libs/event-bus');

const app = express();
const PORT = process.env.PORT || 3003;

// Logger
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: 'payment-error.log', level: 'error' })
  ]
});

// Middleware
app.use(helmet());
app.use(cors());
app.use(express.json());
app.use(morgan('combined'));

// Database connection
mongoose.connect(process.env.MONGODB_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
  maxPoolSize: 10
}).then(() => logger.info('✅ MongoDB connected'));

// Redis connection
const redisClient = redis.createClient({ url: process.env.REDIS_URL });
redisClient.on('connect', () => logger.info('✅ Redis connected'));
redisClient.on('error', (err) => logger.error('❌ Redis error:', err));
redisClient.connect();

// Payment Schema
const paymentSchema = new mongoose.Schema({
  id: { type: String, default: uuidv4, unique: true },
  orderId: { type: String, required: true, index: true },
  userId: { type: String, required: true },
  amount: { type: Number, required: true },
  currency: { type: String, default: 'usd' },
  status: {
    type: String,
    enum: ['pending', 'processing', 'succeeded', 'failed', 'refunded'],
    default: 'pending'
  },
  paymentMethod: {
    type: String,
    enum: ['card', 'paypal', 'crypto', 'bank_transfer'],
    required: true
  },
  stripePaymentIntentId: String,
  metadata: Map,
  error: String,
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
  completedAt: Date,
  refundedAt: Date
});

const Payment = mongoose.model('Payment', paymentSchema);

// Payment Service
class PaymentService {
  constructor() {
    this.stripe = stripe;
    this.redis = redisClient;
  }

  async createPayment(order, paymentMethod) {
    try {
      // Create Stripe Payment Intent
      const paymentIntent = await this.stripe.paymentIntents.create({
        amount: Math.round(order.total * 100), // Convert to cents
        currency: order.currency || 'usd',
        payment_method_types: [paymentMethod],
        metadata: {
          orderId: order.id,
          userId: order.userId,
          items: JSON.stringify(order.items.slice(0, 5)) // Limit for metadata
        },
        receipt_email: order.email,
        automatic_payment_methods: {
          enabled: true,
          allow_redirects: 'always'
        }
      });

      // Save payment record
      const payment = new Payment({
        orderId: order.id,
        userId: order.userId,
        amount: order.total,
        currency: order.currency || 'usd',
        paymentMethod: paymentMethod,
        stripePaymentIntentId: paymentIntent.id,
        status: 'pending',
        metadata: {
          order: order,
          paymentIntent: paymentIntent
        }
      });

      await payment.save();

      // Cache payment
      await this.redis.setEx(
        `payment:${payment.id}`,
        3600,
        JSON.stringify(payment)
      );

      // Publish event
      await eventBus.publishEvent('payment.created', {
        paymentId: payment.id,
        orderId: order.id,
        amount: order.total,
        status: 'pending'
      });

      return {
        payment,
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id
      };
    } catch (error) {
      logger.error('Create payment error:', error);
      throw error;
    }
  }

  async handleWebhook(event) {
    try {
      switch (event.type) {
        case 'payment_intent.succeeded': {
          const paymentIntent = event.data.object;
          await this.handlePaymentSuccess(paymentIntent);
          break;
        }
        
        case 'payment_intent.payment_failed': {
          const paymentIntent = event.data.object;
          await this.handlePaymentFailure(paymentIntent);
          break;
        }
        
        case 'charge.refunded': {
          const charge = event.data.object;
          await this.handleRefund(charge);
          break;
        }
        
        default:
          logger.info(`Unhandled webhook event: ${event.type}`);
      }
    } catch (error) {
      logger.error('Webhook processing error:', error);
      throw error;
    }
  }

  async handlePaymentSuccess(paymentIntent) {
    const payment = await Payment.findOne({
      stripePaymentIntentId: paymentIntent.id
    });

    if (!payment) {
      logger.error(`Payment not found for intent: ${paymentIntent.id}`);
      return;
    }

    payment.status = 'succeeded';
    payment.completedAt = new Date();
    payment.updatedAt = new Date();
    await payment.save();

    // Invalidate cache
    await this.redis.del(`payment:${payment.id}`);

    // Publish success event
    await eventBus.publishEvent('payment.succeeded', {
      paymentId: payment.id,
      orderId: payment.orderId,
      amount: payment.amount,
      transactionId: paymentIntent.id,
      timestamp: new Date().toISOString()
    });

    logger.info(`✅ Payment succeeded: ${payment.id}`);
  }

  async handlePaymentFailure(paymentIntent) {
    const payment = await Payment.findOne({
      stripePaymentIntentId: paymentIntent.id
    });

    if (!payment) return;

    payment.status = 'failed';
    payment.error = paymentIntent.last_payment_error?.message || 'Payment failed';
    payment.updatedAt = new Date();
    await payment.save();

    // Invalidate cache
    await this.redis.del(`payment:${payment.id}`);

    // Publish failure event
    await eventBus.publishEvent('payment.failed', {
      paymentId: payment.id,
      orderId: payment.orderId,
      error: payment.error,
      timestamp: new Date().toISOString()
    });

    logger.warn(`❌ Payment failed: ${payment.id}`);
  }

  async handleRefund(charge) {
    const paymentIntent = charge.payment_intent;
    const payment = await Payment.findOne({
      stripePaymentIntentId: paymentIntent
    });

    if (!payment) return;

    payment.status = 'refunded';
    payment.refundedAt = new Date();
    payment.updatedAt = new Date();
    await payment.save();

    // Invalidate cache
    await this.redis.del(`payment:${payment.id}`);

    // Publish refund event
    await eventBus.publishEvent('payment.refunded', {
      paymentId: payment.id,
      orderId: payment.orderId,
      amount: payment.amount,
      refundAmount: charge.amount_refunded / 100,
      timestamp: new Date().toISOString()
    });

    logger.info(`💳 Payment refunded: ${payment.id}`);
  }

  async getPayment(id) {
    // Check cache
    const cached = await this.redis.get(`payment:${id}`);
    if (cached) {
      return JSON.parse(cached);
    }

    const payment = await Payment.findOne({ id });
    if (!payment) throw new Error('Payment not found');

    // Cache result
    await this.redis.setEx(`payment:${id}`, 3600, JSON.stringify(payment));
    return payment;
  }

  async refundPayment(id, reason = 'Customer request') {
    const payment = await Payment.findOne({ id });
    if (!payment) throw new Error('Payment not found');

    if (payment.status !== 'succeeded') {
      throw new Error('Payment cannot be refunded');
    }

    try {
      const refund = await this.stripe.refunds.create({
        payment_intent: payment.stripePaymentIntentId,
        reason: reason
      });

      payment.status = 'refunded';
      payment.refundedAt = new Date();
      payment.updatedAt = new Date();
      await payment.save();

      // Invalidate cache
      await this.redis.del(`payment:${id}`);

      // Publish event
      await eventBus.publishEvent('payment.refunded', {
        paymentId: payment.id,
        orderId: payment.orderId,
        amount: payment.amount,
        refundId: refund.id,
        timestamp: new Date().toISOString()
      });

      return payment;
    } catch (error) {
      logger.error('Refund error:', error);
      throw error;
    }
  }
}

const paymentService = new PaymentService();

// Routes
app.post('/api/payments/create', async (req, res) => {
  try {
    const { order, paymentMethod } = req.body;
    
    if (!order || !paymentMethod) {
      return res.status(400).json({ error: 'Order and payment method required' });
    }

    const result = await paymentService.createPayment(order, paymentMethod);
    
    res.json({
      success: true,
      data: result
    });
  } catch (error) {
    logger.error('Create payment error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/payments/webhook', async (req, res) => {
  const sig = req.headers['stripe-signature'];
  
  try {
    const event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
    
    await paymentService.handleWebhook(event);
    res.json({ received: true });
  } catch (error) {
    logger.error('Webhook verification error:', error);
    res.status(400).json({ error: 'Webhook verification failed' });
  }
});

app.get('/api/payments/:id', async (req, res) => {
  try {
    const payment = await paymentService.getPayment(req.params.id);
    res.json({ success: true, data: payment });
  } catch (error) {
    if (error.message === 'Payment not found') {
      res.status(404).json({ error: 'Payment not found' });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

app.post('/api/payments/:id/refund', async (req, res) => {
  try {
    const { reason } = req.body;
    const payment = await paymentService.refundPayment(req.params.id, reason);
    res.json({ success: true, data: payment });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'payment-service',
    timestamp: new Date().toISOString()
  });
});

// Start server
app.listen(PORT, async () => {
  await eventBus.connect(process.env.RABBITMQ_URL);
  logger.info(`🚀 Payment service running on port ${PORT}`);
});