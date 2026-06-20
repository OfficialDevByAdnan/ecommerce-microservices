const amqp = require('amqplib');
const EventEmitter = require('events');

class EventBus extends EventEmitter {
  constructor() {
    super();
    this.connection = null;
    this.channel = null;
    this.isConnected = false;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 10;
  }

  async connect(rabbitmqUrl) {
    try {
      this.connection = await amqp.connect(rabbitmqUrl);
      this.channel = await this.connection.createChannel();
      
      // Setup exchanges
      await this.channel.assertExchange('events', 'topic', { durable: true });
      await this.channel.assertExchange('dead_letter', 'topic', { durable: true });
      
      this.isConnected = true;
      this.reconnectAttempts = 0;
      console.log('✅ Connected to RabbitMQ');
      
      this.connection.on('close', () => {
        console.log('⚠️ RabbitMQ connection closed');
        this.isConnected = false;
        this.reconnect();
      });

      this.connection.on('error', (err) => {
        console.error('❌ RabbitMQ error:', err);
        this.isConnected = false;
        this.reconnect();
      });

      return this;
    } catch (error) {
      console.error('❌ Failed to connect to RabbitMQ:', error);
      this.reconnect();
      throw error;
    }
  }

  async reconnect() {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      console.error('❌ Max reconnect attempts reached');
      return;
    }

    this.reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);
    
    console.log(`🔄 Reconnecting in ${delay}ms... (attempt ${this.reconnectAttempts})`);
    
    setTimeout(async () => {
      try {
        await this.connect(process.env.RABBITMQ_URL);
      } catch (error) {
        console.error('❌ Reconnection failed:', error);
      }
    }, delay);
  }

  async publishEvent(eventType, payload, options = {}) {
    if (!this.isConnected) {
      console.error('❌ Cannot publish: Not connected to RabbitMQ');
      return;
    }

    try {
      const message = {
        id: require('uuid').v4(),
        type: eventType,
        payload,
        timestamp: new Date().toISOString(),
        ...options
      };

      const buffer = Buffer.from(JSON.stringify(message));
      const routingKey = `event.${eventType}`;

      // Publish with retry logic
      const published = this.channel.publish(
        'events',
        routingKey,
        buffer,
        {
          persistent: true,
          expiration: options.ttl || 60000,
          headers: {
            'x-retry-count': options.retryCount || 0,
            'x-original-routing-key': routingKey
          }
        }
      );

      if (!published) {
        console.warn('⚠️ Message not published (channel may be closed)');
        return null;
      }

      console.log(`📤 Event published: ${eventType}`, { id: message.id });
      return message.id;
    } catch (error) {
      console.error('❌ Failed to publish event:', error);
      return null;
    }
  }

  async subscribe(eventType, handler, options = {}) {
    if (!this.isConnected) {
      console.error('❌ Cannot subscribe: Not connected');
      return;
    }

    try {
      const queueName = options.queueName || `service_${eventType}`;
      await this.channel.assertQueue(queueName, {
        durable: true,
        arguments: {
          'x-dead-letter-exchange': 'dead_letter',
          'x-dead-letter-routing-key': `dead.${eventType}`
        }
      });

      await this.channel.bindQueue(queueName, 'events', `event.${eventType}`);
      
      await this.channel.consume(queueName, async (msg) => {
        if (!msg) return;

        try {
          const content = JSON.parse(msg.content.toString());
          
          // Process with retry
          const result = await this.processWithRetry(handler, content);
          
          if (result.success) {
            this.channel.ack(msg);
          } else {
            // Move to dead letter after retries
            if (content.retryCount >= 3) {
              this.channel.nack(msg, false, false);
            } else {
              this.channel.nack(msg, false, true);
            }
          }
        } catch (error) {
          console.error('❌ Error processing message:', error);
          this.channel.nack(msg, false, true);
        }
      }, { noAck: false });

      console.log(`📥 Subscribed to: ${eventType}`);
      return queueName;
    } catch (error) {
      console.error('❌ Failed to subscribe:', error);
    }
  }

  async processWithRetry(handler, content, retryCount = 0) {
    try {
      const result = await handler(content);
      return { success: true, result };
    } catch (error) {
      if (retryCount < 3) {
        console.warn(`🔄 Retrying ${content.id} (attempt ${retryCount + 1})`);
        await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, retryCount)));
        return this.processWithRetry(handler, content, retryCount + 1);
      }
      throw error;
    }
  }

  async close() {
    if (this.channel) await this.channel.close();
    if (this.connection) await this.connection.close();
    this.isConnected = false;
  }
}

module.exports = new EventBus();