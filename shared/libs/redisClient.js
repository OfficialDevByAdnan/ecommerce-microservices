const redis = require('redis');

class RedisClient {
  constructor() {
    this.client = null;
    this.isConnected = false;
  }

  async connect(url) {
    try {
      this.client = redis.createClient({
        url,
        socket: {
          reconnectStrategy: (retries) => {
            if (retries > 10) {
              console.error('Redis max reconnection attempts reached');
              return new Error('Max reconnection attempts');
            }
            return Math.min(retries * 100, 3000);
          }
        }
      });

      this.client.on('connect', () => {
        console.log('✅ Redis connected');
        this.isConnected = true;
      });

      this.client.on('error', (err) => {
        console.error('❌ Redis error:', err);
        this.isConnected = false;
      });

      await this.client.connect();
      return this.client;
    } catch (error) {
      console.error('❌ Failed to connect to Redis:', error);
      throw error;
    }
  }

  async get(key) {
    if (!this.isConnected) return null;
    try {
      const value = await this.client.get(key);
      return value ? JSON.parse(value) : null;
    } catch (error) {
      console.error('Redis get error:', error);
      return null;
    }
  }

  async set(key, value, ttl = 300) {
    if (!this.isConnected) return false;
    try {
      await this.client.setEx(key, ttl, JSON.stringify(value));
      return true;
    } catch (error) {
      console.error('Redis set error:', error);
      return false;
    }
  }

  async del(key) {
    if (!this.isConnected) return false;
    try {
      await this.client.del(key);
      return true;
    } catch (error) {
      console.error('Redis del error:', error);
      return false;
    }
  }

  async increment(key) {
    if (!this.isConnected) return null;
    try {
      return await this.client.incr(key);
    } catch (error) {
      console.error('Redis increment error:', error);
      return null;
    }
  }

  async setHash(key, field, value) {
    if (!this.isConnected) return false;
    try {
      await this.client.hSet(key, field, JSON.stringify(value));
      return true;
    } catch (error) {
      console.error('Redis hSet error:', error);
      return false;
    }
  }

  async getHash(key, field) {
    if (!this.isConnected) return null;
    try {
      const value = await this.client.hGet(key, field);
      return value ? JSON.parse(value) : null;
    } catch (error) {
      console.error('Redis hGet error:', error);
      return null;
    }
  }

  async getAllHash(key) {
    if (!this.isConnected) return null;
    try {
      const values = await this.client.hGetAll(key);
      const result = {};
      for (const [field, value] of Object.entries(values)) {
        result[field] = JSON.parse(value);
      }
      return result;
    } catch (error) {
      console.error('Redis hGetAll error:', error);
      return null;
    }
  }

  async getOrSet(key, fetchFn, ttl = 300) {
    const cached = await this.get(key);
    if (cached) return cached;

    const value = await fetchFn();
    await this.set(key, value, ttl);
    return value;
  }
}

module.exports = new RedisClient();