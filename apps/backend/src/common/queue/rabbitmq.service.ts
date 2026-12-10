import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as amqp from 'amqplib';

export const EXCHANGES = {
  DOMAIN_EVENTS: 'delivery.domain.events',
  DLX: 'delivery.dlx',
};

export const QUEUES = {
  ORDER_DISPATCH: 'queue.order.dispatch',
  NOTIFICATIONS: 'queue.notifications.push',
  LOCATION_FLUSH: 'queue.location.batch_flush',
  PAYMENT_RECONCILE: 'queue.payment.reconcile',
};

@Injectable()
export class RabbitMQService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RabbitMQService.name);
  private connection: amqp.Connection;
  private channel: amqp.ConfirmChannel;

  constructor(private readonly configService: ConfigService) {}

  async onModuleInit() {
    const url = this.configService.getOrThrow<string>('RABBITMQ_URL');
    this.connection = await amqp.connect(url);
    this.channel = await this.connection.createConfirmChannel();

    // Dead-Letter Exchange for failed message recovery
    await this.channel.assertExchange(EXCHANGES.DLX, 'direct', { durable: true });
    await this.channel.assertExchange(EXCHANGES.DOMAIN_EVENTS, 'topic', { durable: true });

    for (const queueName of Object.values(QUEUES)) {
      const dlqName = `${queueName}.dlq`;
      await this.channel.assertQueue(dlqName, { durable: true });
      await this.channel.bindQueue(dlqName, EXCHANGES.DLX, queueName);

      await this.channel.assertQueue(queueName, {
        durable: true,
        arguments: {
          'x-dead-letter-exchange': EXCHANGES.DLX,
          'x-dead-letter-routing-key': queueName,
        },
      });
    }

    // Bind routing keys
    await this.channel.bindQueue(QUEUES.ORDER_DISPATCH, EXCHANGES.DOMAIN_EVENTS, 'order.ready_for_dispatch');
    await this.channel.bindQueue(QUEUES.NOTIFICATIONS, EXCHANGES.DOMAIN_EVENTS, 'notification.#');
    await this.channel.bindQueue(QUEUES.PAYMENT_RECONCILE, EXCHANGES.DOMAIN_EVENTS, 'payment.#');

    this.logger.log('RabbitMQ exchanges, durable queues, and DLQs initialized');
  }

  async onModuleDestroy() {
    await this.channel?.close();
    await this.connection?.close();
  }

  async publish(routingKey: string, payload: Record<string, any>): Promise<void> {
    const buffer = Buffer.from(JSON.stringify({ ...payload, publishedAt: Date.now() }));
    this.channel.publish(EXCHANGES.DOMAIN_EVENTS, routingKey, buffer, {
      persistent: true,
      contentType: 'application/json',
    });
    await this.channel.waitForConfirms();
  }

  async consume(queue: string, handler: (msg: any) => Promise<void>) {
    await this.channel.prefetch(20);
    await this.channel.consume(queue, async (raw) => {
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw.content.toString());
        await handler(parsed);
        this.channel.ack(raw);
      } catch (err: any) {
        this.logger.error(`Queue [${queue}] processing failed: ${err.message}`);
        // Route to Dead Letter Queue instead of infinite poison-pill loop
        this.channel.nack(raw, false, false);
      }
    });
  }
}
