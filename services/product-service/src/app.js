const express = require('express');
const mongoose = require('mongoose');
const redis = require('redis');
const { v4: uuidv4 } = require('uuid');
const circuitBreaker = require('opossum');
const morgan = require('morgan');
const helmet = require('helmet');
const compression = require('compression');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const winston = require('winston');
const eventBus = require('../../../shared/libs/event-bus');

const app = express();
const PORT = process.env.PORT || 3001;

// Logger setup
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [
    new winston.transports.File({ filename: 'error.log', level: 'error' }),
    new winston.transports.File({ filename: 'combined.log' }),
    new winston.transports.Console({
      format: winston.format.simple()
    })
  ]
});

// Middleware
app.use(helmet());
app.use(compression());
app.use(cors());
app.use(express.json());
app.use(morgan('combined'));

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100,
  message: 'Too many requests from this IP'
});
app.use('/api', limiter);

// MongoDB connection with retry
const connectDB = async () => {
  try {
    await mongoose.connect(process.env.MONGODB_URI, {
      useNewUrlParser: true,
      useUnifiedTopology: true,
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
      retryWrites: true
    });
    logger.info('✅ MongoDB connected');
  } catch (error) {
    logger.error('❌ MongoDB connection error:', error);
    setTimeout(connectDB, 5000);
  }
};

// Redis connection
const redisClient = redis.createClient({
  url: process.env.REDIS_URL,
  socket: {
    reconnectStrategy: (retries) => {
      if (retries > 10) {
        logger.error('Redis max reconnection attempts reached');
        return new Error('Max reconnection attempts');
      }
      return Math.min(retries * 50, 1000);
    }
  }
});

redisClient.on('connect', () => logger.info('✅ Redis connected'));
redisClient.on('error', (err) => logger.error('❌ Redis error:', err));
redisClient.connect();

// Product Schema
const productSchema = new mongoose.Schema({
  id: { type: String, default: uuidv4, unique: true },
  name: { type: String, required: true, index: true },
  description: String,
  price: { type: Number, required: true, min: 0 },
  category: { type: String, required: true, index: true },
  brand: String,
  sku: { type: String, unique: true },
  stock: { type: Number, required: true, min: 0 },
  images: [String],
  attributes: Map,
  rating: { type: Number, default: 0, min: 0, max: 5 },
  reviews: [{
    userId: String,
    rating: Number,
    comment: String,
    date: { type: Date, default: Date.now }
  }],
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});

productSchema.index({ name: 'text', description: 'text' });

// Product Model
const Product = mongoose.model('Product', productSchema);

// Product Service with Circuit Breaker
class ProductService {
  constructor() {
    this.redis = redisClient;
    this.cacheTTL = 300; // 5 minutes
  }

  async getProduct(id) {
    // Check cache first
    const cached = await this.redis.get(`product:${id}`);
    if (cached) {
      logger.info(`📦 Cache hit: product ${id}`);
      return JSON.parse(cached);
    }

    // Fetch from DB
    const product = await Product.findOne({ id });
    if (!product) {
      throw new Error('Product not found');
    }

    // Cache result
    await this.redis.setEx(`product:${id}`, this.cacheTTL, JSON.stringify(product));
    
    return product;
  }

  async searchProducts(query, filters = {}) {
    const searchCriteria = {
      $text: { $search: query }
    };

    // Add filters
    if (filters.category) {
      searchCriteria.category = filters.category;
    }

    if (filters.minPrice || filters.maxPrice) {
      searchCriteria.price = {};
      if (filters.minPrice) searchCriteria.price.$gte = filters.minPrice;
      if (filters.maxPrice) searchCriteria.price.$lte = filters.maxPrice;
    }

    const products = await Product.find(searchCriteria)
      .sort({ rating: -1 })
      .limit(filters.limit || 20)
      .skip(filters.offset || 0);

    return products;
  }

  async updateStock(productId, quantity, operation = 'decrease') {
    const product = await Product.findOne({ id: productId });
    if (!product) {
      throw new Error('Product not found');
    }

    if (operation === 'decrease') {
      if (product.stock < quantity) {
        throw new Error('Insufficient stock');
      }
      product.stock -= quantity;
    } else {
      product.stock += quantity;
    }

    product.updatedAt = new Date();
    await product.save();

    // Invalidate cache
    await this.redis.del(`product:${productId}`);

    // Publish stock update event
    await eventBus.publishEvent('product.stock_updated', {
      productId: product.id,
      sku: product.sku,
      newStock: product.stock,
      change: operation === 'decrease' ? -quantity : quantity,
      timestamp: new Date().toISOString()
    });

    return product;
  }
}

const productService = new ProductService();

// Circuit Breaker for external services
const circuitBreakerOptions = {
  timeout: 3000,
  errorThresholdPercentage: 50,
  resetTimeout: 30000
};

// API Routes
app.get('/api/products/search', async (req, res) => {
  try {
    const { q, category, minPrice, maxPrice, limit, offset } = req.query;
    
    if (!q) {
      return res.status(400).json({ error: 'Search query required' });
    }

    const products = await productService.searchProducts(q, {
      category,
      minPrice: parseFloat(minPrice),
      maxPrice: parseFloat(maxPrice),
      limit: parseInt(limit) || 20,
      offset: parseInt(offset) || 0
    });

    res.json({
      success: true,
      data: products,
      count: products.length
    });
  } catch (error) {
    logger.error('Search error:', error);
    res.status(500).json({ error: 'Search failed' });
  }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    const product = await productService.getProduct(req.params.id);
    res.json({ success: true, data: product });
  } catch (error) {
    if (error.message === 'Product not found') {
      res.status(404).json({ error: 'Product not found' });
    } else {
      logger.error('Get product error:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  }
});

app.post('/api/products', async (req, res) => {
  try {
    const product = new Product({
      ...req.body,
      id: uuidv4()
    });

    await product.save();

    // Publish product created event
    await eventBus.publishEvent('product.created', {
      productId: product.id,
      name: product.name,
      price: product.price,
      stock: product.stock,
      category: product.category
    });

    res.status(201).json({ success: true, data: product });
  } catch (error) {
    logger.error('Create product error:', error);
    res.status(400).json({ error: error.message });
  }
});

app.put('/api/products/:id/stock', async (req, res) => {
  try {
    const { quantity, operation } = req.body;
    
    if (!quantity || !operation) {
      return res.status(400).json({ error: 'Quantity and operation required' });
    }

    const product = await productService.updateStock(
      req.params.id,
      parseInt(quantity),
      operation
    );

    res.json({ success: true, data: product });
  } catch (error) {
    if (error.message === 'Insufficient stock') {
      res.status(400).json({ error: error.message });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'product-service',
    timestamp: new Date().toISOString(),
    dependencies: {
      mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
      redis: redisClient.isOpen ? 'connected' : 'disconnected',
      rabbitmq: eventBus.isConnected ? 'connected' : 'disconnected'
    }
  });
});

// Error handling middleware
app.use((err, req, res, next) => {
  logger.error('Unhandled error:', err);
  res.status(500).json({
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : undefined
  });
});

// Start server with graceful shutdown
const server = app.listen(PORT, async () => {
  await connectDB();
  await eventBus.connect(process.env.RABBITMQ_URL);
  
  // Subscribe to events
  await eventBus.subscribe('order.cancelled', async (event) => {
    logger.info('Received order.cancelled event:', event);
    // Restore stock
    const { productId, quantity } = event.payload;
    await productService.updateStock(productId, quantity, 'increase');
  });

  await eventBus.subscribe('payment.failed', async (event) => {
    logger.info('Received payment.failed event:', event);
    // Restore stock for failed payment
    const { productId, quantity } = event.payload;
    await productService.updateStock(productId, quantity, 'increase');
  });

  logger.info(`🚀 Product service running on port ${PORT}`);
});

// Graceful shutdown
const shutdown = async () => {
  logger.info('🛑 Shutting down product service...');
  
  server.close(async () => {
    await mongoose.connection.close();
    await redisClient.quit();
    await eventBus.close();
    logger.info('✅ Service shutdown complete');
    process.exit(0);
  });

  setTimeout(() => {
    logger.error('❌ Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);