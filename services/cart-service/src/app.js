const express = require('express');
const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
const helmet = require('helmet');
const compression = require('compression');
const cors = require('cors');
const morgan = require('morgan');
const eventBus = require('../../../shared/libs/eventBus');
const redisClient = require('../../../shared/libs/redisClient');
const Logger = require('../../../shared/libs/logger');

const app = express();
const PORT = process.env.PORT || 3002;
const logger = new Logger('cart-service');

// Middleware
app.use(helmet());
app.use(compression());
app.use(cors());
app.use(express.json());
app.use(morgan('combined'));

// Database connection
mongoose.connect(process.env.MONGODB_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
  maxPoolSize: 10
}).then(() => logger.info('✅ MongoDB connected'));

// Cart Schema
const cartSchema = new mongoose.Schema({
  id: { type: String, default: uuidv4, unique: true },
  userId: { type: String, required: true, unique: true, index: true },
  items: [{
    productId: { type: String, required: true },
    productName: String,
    price: { type: Number, required: true },
    quantity: { type: Number, required: true, min: 1 },
    image: String,
    total: Number,
    addedAt: { type: Date, default: Date.now }
  }],
  subtotal: { type: Number, default: 0 },
  discount: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  couponCode: String,
  expiresAt: { type: Date, default: () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
  lastUpdated: { type: Date, default: Date.now },
  isActive: { type: Boolean, default: true }
});

cartSchema.pre('save', function(next) {
  this.subtotal = this.items.reduce((sum, item) => sum + (item.price * item.quantity), 0);
  this.total = this.subtotal - this.discount;
  this.lastUpdated = new Date();
  next();
});

const Cart = mongoose.model('Cart', cartSchema);

// Cart Service
class CartService {
  constructor() {
    this.redis = redisClient;
    this.cartTTL = 3600; // 1 hour
  }

  async getCart(userId) {
    // Check cache first
    const cached = await this.redis.get(`cart:${userId}`);
    if (cached) {
      logger.info(`📦 Cache hit for cart: ${userId}`);
      return cached;
    }

    // Fetch from DB
    let cart = await Cart.findOne({ userId, isActive: true });
    if (!cart) {
      cart = await this.createCart(userId);
    }

    // Cache result
    await this.redis.set(`cart:${userId}`, cart, this.cartTTL);
    return cart;
  }

  async createCart(userId) {
    const cart = new Cart({ userId });
    await cart.save();
    logger.info(`🛒 New cart created for user: ${userId}`);
    
    // Publish event
    await eventBus.publishEvent('cart.created', {
      userId,
      cartId: cart.id,
      timestamp: new Date().toISOString()
    });
    
    return cart;
  }

  async addItem(userId, product) {
    const cart = await this.getCart(userId);
    
    // Check if product already in cart
    const existingItem = cart.items.find(item => item.productId === product.productId);
    
    if (existingItem) {
      existingItem.quantity += product.quantity || 1;
      existingItem.total = existingItem.price * existingItem.quantity;
    } else {
      cart.items.push({
        productId: product.productId,
        productName: product.productName,
        price: product.price,
        quantity: product.quantity || 1,
        image: product.image,
        total: product.price * (product.quantity || 1)
      });
    }

    await cart.save();
    
    // Invalidate cache
    await this.redis.del(`cart:${userId}`);
    
    // Publish event
    await eventBus.publishEvent('cart.item_added', {
      userId,
      cartId: cart.id,
      productId: product.productId,
      quantity: product.quantity || 1,
      timestamp: new Date().toISOString()
    });

    logger.info(`📦 Item added to cart: ${product.productId} for user ${userId}`);
    return cart;
  }

  async removeItem(userId, productId) {
    const cart = await this.getCart(userId);
    
    const itemIndex = cart.items.findIndex(item => item.productId === productId);
    if (itemIndex === -1) {
      throw new Error('Item not found in cart');
    }

    cart.items.splice(itemIndex, 1);
    await cart.save();
    
    // Invalidate cache
    await this.redis.del(`cart:${userId}`);
    
    await eventBus.publishEvent('cart.item_removed', {
      userId,
      cartId: cart.id,
      productId,
      timestamp: new Date().toISOString()
    });

    logger.info(`🗑️ Item removed from cart: ${productId} for user ${userId}`);
    return cart;
  }

  async updateQuantity(userId, productId, quantity) {
    if (quantity < 1) {
      return this.removeItem(userId, productId);
    }

    const cart = await this.getCart(userId);
    
    const item = cart.items.find(item => item.productId === productId);
    if (!item) {
      throw new Error('Item not found in cart');
    }

    item.quantity = quantity;
    item.total = item.price * quantity;
    
    await cart.save();
    
    // Invalidate cache
    await this.redis.del(`cart:${userId}`);
    
    await eventBus.publishEvent('cart.quantity_updated', {
      userId,
      cartId: cart.id,
      productId,
      quantity,
      timestamp: new Date().toISOString()
    });

    logger.info(`📦 Quantity updated: ${productId} -> ${quantity} for user ${userId}`);
    return cart;
  }

  async applyCoupon(userId, couponCode) {
    const cart = await this.getCart(userId);
    
    // Validate coupon (mock implementation)
    if (!this.isValidCoupon(couponCode)) {
      throw new Error('Invalid coupon code');
    }

    const discount = this.calculateDiscount(cart.subtotal, couponCode);
    cart.discount = discount;
    cart.couponCode = couponCode;
    await cart.save();
    
    // Invalidate cache
    await this.redis.del(`cart:${userId}`);
    
    await eventBus.publishEvent('cart.coupon_applied', {
      userId,
      cartId: cart.id,
      couponCode,
      discount,
      timestamp: new Date().toISOString()
    });

    logger.info(`🎫 Coupon applied: ${couponCode} for user ${userId}`);
    return cart;
  }

  async clearCart(userId) {
    const cart = await this.getCart(userId);
    cart.items = [];
    cart.discount = 0;
    cart.couponCode = null;
    await cart.save();
    
    // Invalidate cache
    await this.redis.del(`cart:${userId}`);
    
    await eventBus.publishEvent('cart.cleared', {
      userId,
      cartId: cart.id,
      timestamp: new Date().toISOString()
    });

    logger.info(`🧹 Cart cleared for user: ${userId}`);
    return cart;
  }

  isValidCoupon(couponCode) {
    // Simple validation - in production check with coupon service
    const validCoupons = ['SAVE10', 'SAVE20', 'FREESHIP'];
    return validCoupons.includes(couponCode.toUpperCase());
  }

  calculateDiscount(subtotal, couponCode) {
    const discounts = {
      'SAVE10': subtotal * 0.1,
      'SAVE20': subtotal * 0.2,
      'FREESHIP': 5
    };
    return discounts[couponCode.toUpperCase()] || 0;
  }
}

const cartService = new CartService();

// Routes
app.get('/api/cart', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) {
      return res.status(401).json({ error: 'User ID required' });
    }

    const cart = await cartService.getCart(userId);
    res.json({ success: true, data: cart });
  } catch (error) {
    logger.error('Get cart error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/cart/items', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) {
      return res.status(401).json({ error: 'User ID required' });
    }

    const cart = await cartService.addItem(userId, req.body);
    res.json({ success: true, data: cart });
  } catch (error) {
    logger.error('Add item error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/cart/items/:productId', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) {
      return res.status(401).json({ error: 'User ID required' });
    }

    const cart = await cartService.removeItem(userId, req.params.productId);
    res.json({ success: true, data: cart });
  } catch (error) {
    logger.error('Remove item error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/cart/items/:productId', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) {
      return res.status(401).json({ error: 'User ID required' });
    }

    const { quantity } = req.body;
    if (!quantity) {
      return res.status(400).json({ error: 'Quantity required' });
    }

    const cart = await cartService.updateQuantity(userId, req.params.productId, quantity);
    res.json({ success: true, data: cart });
  } catch (error) {
    logger.error('Update quantity error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/cart/coupon', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) {
      return res.status(401).json({ error: 'User ID required' });
    }

    const { couponCode } = req.body;
    if (!couponCode) {
      return res.status(400).json({ error: 'Coupon code required' });
    }

    const cart = await cartService.applyCoupon(userId, couponCode);
    res.json({ success: true, data: cart });
  } catch (error) {
    logger.error('Apply coupon error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/cart', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) {
      return res.status(401).json({ error: 'User ID required' });
    }

    const cart = await cartService.clearCart(userId);
    res.json({ success: true, data: cart });
  } catch (error) {
    logger.error('Clear cart error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'cart-service',
    timestamp: new Date().toISOString(),
    dependencies: {
      mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
      redis: redisClient.isConnected ? 'connected' : 'disconnected',
      rabbitmq: eventBus.isConnected ? 'connected' : 'disconnected'
    }
  });
});

// Start server
app.listen(PORT, async () => {
  await eventBus.connect(process.env.RABBITMQ_URL);
  await redisClient.connect(process.env.REDIS_URL);
  
  // Subscribe to events
  await eventBus.subscribe('product.updated', async (event) => {
    logger.info('Received product.updated event:', event);
    // Update cart item prices if product price changes
    // Implementation...
  });

  await eventBus.subscribe('user.deleted', async (event) => {
    logger.info('Received user.deleted event:', event);
    // Clean up user's cart
    const { userId } = event.payload;
    await Cart.findOneAndUpdate(
      { userId },
      { isActive: false }
    );
  });

  logger.info(`🚀 Cart service running on port ${PORT}`);
});