#!/bin/bash

echo "🚀 Starting deployment of E-commerce Microservices..."

# Load environment variables
source .env

# Build all services
echo "📦 Building services..."
docker-compose build

# Run database migrations
echo "🔄 Running migrations..."
docker-compose run product-service npm run migrate
docker-compose run order-service npm run migrate
docker-compose run payment-service npm run migrate
docker-compose run auth-service npm run migrate

# Start all services
echo "▶️ Starting services..."
docker-compose up -d

# Wait for services to be healthy
echo "⏳ Waiting for services to be healthy..."
sleep 30

# Check health status
echo "🏥 Checking health status..."
curl -s http://localhost:3000/health
curl -s http://localhost:3001/health
curl -s http://localhost:3002/health
curl -s http://localhost:3003/health
curl -s http://localhost:3004/health

echo "✅ Deployment complete!"
echo "📊 API Gateway: http://localhost:3000"
echo "📈 Grafana: http://localhost:3008 (admin/admin)"
echo "🐇 RabbitMQ: http://localhost:15672 (admin/password)"