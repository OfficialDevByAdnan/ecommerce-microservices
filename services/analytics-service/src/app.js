const express = require('express');
const { Client } = require('@elastic/elasticsearch');
const mongoose = require('mongoose');
const redis = require('redis');
const { v4: uuidv4 } = require('uuid');
const morgan = require('morgan');
const helmet = require('helmet');
const cors = require('cors');
const eventBus = require('../../../shared/libs/eventBus');
const Logger = require('../../../shared/libs/logger');

const app = express();
const PORT = process.env.PORT || 3007;
const logger = new Logger('analytics-service');

// Middleware
app.use(helmet());
app.use(cors());
app.use(express.json());
app.use(morgan('combined'));

// Elasticsearch connection
const esClient = new Client({
  node: process.env.ELASTICSEARCH_URL || 'http://elasticsearch:9200'
});

// Redis connection
const redisClient = redis.createClient({
  url: process.env.REDIS_URL || 'redis://redis:6379'
});
redisClient.on('error', (err) => logger.error('Redis error:', err));
redisClient.connect();

// MongoDB connection
mongoose.connect(process.env.MONGODB_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true
}).then(() => logger.info('✅ MongoDB connected'));

// Analytics Schema
const analyticsSchema = new mongoose.Schema({
  id: { type: String, default: uuidv4, unique: true },
  userId: String,
  eventType: { type: String, required: true },
  eventData: mongoose.Schema.Types.Mixed,
  timestamp: { type: Date, default: Date.now },
  sessionId: String,
  ip: String,
  userAgent: String,
  serviceName: String
});

analyticsSchema.index({ userId: 1, timestamp: -1 });
analyticsSchema.index({ eventType: 1, timestamp: -1 });
analyticsSchema.index({ timestamp: -1 });

const Analytics = mongoose.model('Analytics', analyticsSchema);

// Analytics Service
class AnalyticsService {
  constructor() {
    this.redis = redisClient;
    this.es = esClient;
  }

  async trackEvent(eventData) {
    try {
      // Save to MongoDB
      const analytic = new Analytics(eventData);
      await analytic.save();

      // Index in Elasticsearch for search
      await this.es.index({
        index: 'analytics',
        document: {
          ...eventData,
          timestamp: new Date().toISOString()
        }
      });

      // Update real-time stats in Redis
      await this.updateRealTimeStats(eventData);

      logger.info(`📊 Event tracked: ${eventData.eventType}`);
      return analytic;
    } catch (error) {
      logger.error('Track event error:', error);
    }
  }

  async updateRealTimeStats(eventData) {
    const today = new Date().toISOString().split('T')[0];
    const key = `stats:${today}`;

    // Increment counters
    await this.redis.hIncrBy(key, `events:${eventData.eventType}`, 1);
    await this.redis.hIncrBy(key, 'total_events', 1);

    if (eventData.userId) {
      await this.redis.hIncrBy(key, 'unique_users', 1);
      await this.redis.sAdd(`users:${today}`, eventData.userId);
    }

    // Store last events
    await this.redis.lPush('recent_events', JSON.stringify(eventData));
    await this.redis.lTrim('recent_events', 0, 99);
  }

  async getStats(period = 'today') {
    const today = new Date().toISOString().split('T')[0];
    const key = `stats:${today}`;

    const stats = await this.redis.hGetAll(key);
    const uniqueUsers = await this.redis.sCard(`users:${today}`);

    return {
      period: period,
      total_events: parseInt(stats.total_events) || 0,
      unique_users: uniqueUsers || 0,
      events: stats,
      timestamp: new Date().toISOString()
    };
  }

  async getEventTypes() {
    const events = await Analytics.aggregate([
      {
        $group: {
          _id: '$eventType',
          count: { $sum: 1 }
        }
      },
      { $sort: { count: -1 } }
    ]);

    return events;
  }

  async getUserActivity(userId, days = 7) {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const events = await Analytics.find({
      userId,
      timestamp: { $gte: since }
    }).sort({ timestamp: -1 });

    return events;
  }

  async getEventTrend(eventType, days = 7) {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const trends = await Analytics.aggregate([
      {
        $match: {
          eventType,
          timestamp: { $gte: since }
        }
      },
      {
        $group: {
          _id: {
            year: { $year: '$timestamp' },
            month: { $month: '$timestamp' },
            day: { $dayOfMonth: '$timestamp' }
          },
          count: { $sum: 1 }
        }
      },
      { $sort: { '_id.year': 1, '_id.month': 1, '_id.day': 1 } }
    ]);

    return trends.map(t => ({
      date: `${t._id.year}-${String(t._id.month).padStart(2, '0')}-${String(t._id.day).padStart(2, '0')}`,
      count: t.count
    }));
  }

  async getTopUsers(limit = 10) {
    const topUsers = await Analytics.aggregate([
      {
        $group: {
          _id: '$userId',
          eventCount: { $sum: 1 }
        }
      },
      { $sort: { eventCount: -1 } },
      { $limit: limit }
    ]);

    return topUsers;
  }
}

const analyticsService = new AnalyticsService();

// Routes
app.post('/api/analytics/track', async (req, res) => {
  try {
    const eventData = {
      ...req.body,
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      serviceName: 'analytics-service',
      timestamp: new Date()
    };

    const result = await analyticsService.trackEvent(eventData);
    res.json({ success: true, data: result });
  } catch (error) {
    logger.error('Track error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/analytics/stats', async (req, res) => {
  try {
    const { period } = req.query;
    const stats = await analyticsService.getStats(period);
    res.json({ success: true, data: stats });
  } catch (error) {
    logger.error('Get stats error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/analytics/event-types', async (req, res) => {
  try {
    const events = await analyticsService.getEventTypes();
    res.json({ success: true, data: events });
  } catch (error) {
    logger.error('Get event types error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/analytics/users/:userId/activity', async (req, res) => {
  try {
    const { days } = req.query;
    const events = await analyticsService.getUserActivity(
      req.params.userId,
      parseInt(days) || 7
    );
    res.json({ success: true, data: events });
  } catch (error) {
    logger.error('Get user activity error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/analytics/trends/:eventType', async (req, res) => {
  try {
    const { days } = req.query;
    const trends = await analyticsService.getEventTrend(
      req.params.eventType,
      parseInt(days) || 7
    );
    res.json({ success: true, data: trends });
  } catch (error) {
    logger.error('Get trends error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/analytics/top-users', async (req, res) => {
  try {
    const { limit } = req.query;
    const topUsers = await analyticsService.getTopUsers(parseInt(limit) || 10);
    res.json({ success: true, data: topUsers });
  } catch (error) {
    logger.error('Get top users error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'analytics-service',
    timestamp: new Date().toISOString()
  });
});

// Start server and subscribe to events
app.listen(PORT, async () => {
  await eventBus.connect(process.env.RABBITMQ_URL);
  
  // Subscribe to all events for analytics
  await eventBus.subscribe('*', async (event) => {
    logger.info(`📊 Analytics received event: ${event.type}`);
    
    await analyticsService.trackEvent({
      userId: event.payload.userId || event.payload.user_id || 'anonymous',
      eventType: event.type,
      eventData: event.payload,
      sessionId: event.payload.sessionId,
      serviceName: event.source
    });
  });

  logger.info(`🚀 Analytics service running on port ${PORT}`);
});