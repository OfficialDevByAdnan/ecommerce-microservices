const winston = require('winston');
const { ElasticsearchTransport } = require('winston-elasticsearch');

class Logger {
  constructor(serviceName) {
    this.serviceName = serviceName;
    this.logger = this.createLogger();
  }

  createLogger() {
    const transports = [
      new winston.transports.Console({
        format: winston.format.combine(
          winston.format.colorize(),
          winston.format.timestamp(),
          winston.format.printf(({ timestamp, level, message, ...meta }) => {
            return `[${timestamp}] ${level}: ${message} ${JSON.stringify(meta)}`;
          })
        )
      }),
      new winston.transports.File({
        filename: `logs/${this.serviceName}-error.log`,
        level: 'error'
      }),
      new winston.transports.File({
        filename: `logs/${this.serviceName}-combined.log`
      })
    ];

    // Add Elasticsearch if configured
    if (process.env.ELASTICSEARCH_URL) {
      transports.push(new ElasticsearchTransport({
        level: 'info',
        clientOpts: { node: process.env.ELASTICSEARCH_URL },
        index: `logs-${this.serviceName}`,
        transform: (log) => ({
          '@timestamp': new Date().toISOString(),
          service: this.serviceName,
          level: log.level,
          message: log.message,
          ...log.meta
        })
      }));
    }

    return winston.createLogger({
      level: process.env.LOG_LEVEL || 'info',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json(),
        winston.format.metadata()
      ),
      defaultMeta: { service: this.serviceName },
      transports
    });
  }

  info(message, meta = {}) {
    this.logger.info(message, meta);
  }

  error(message, meta = {}) {
    this.logger.error(message, meta);
  }

  warn(message, meta = {}) {
    this.logger.warn(message, meta);
  }

  debug(message, meta = {}) {
    this.logger.debug(message, meta);
  }
}

module.exports = Logger;