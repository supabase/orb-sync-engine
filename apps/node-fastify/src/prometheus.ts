import client from '@prometheus-io/client';

// Avoid duplicate metric registration across test runs or multiple app instances
function getOrCreateCounter<T extends string = string>(config: {
  name: string;
  help: string;
  labelNames?: T[];
}): client.Counter<T> {
  const existing = client.register.getSingleMetric(config.name);
  return (existing as client.Counter<T>) ?? new client.Counter<T>(config);
}

function getOrCreateHistogram<T extends string = string>(config: {
  name: string;
  help: string;
  labelNames?: T[];
  buckets?: number[];
}): client.Histogram<T> {
  const existing = client.register.getSingleMetric(config.name);
  return (existing as client.Histogram<T>) ?? new client.Histogram<T>(config);
}

function getOrCreateGauge(config: { name: string; help: string; labelNames?: string[] }) {
  const existing = client.register.getSingleMetric(config.name);
  return (existing as client.Gauge) ?? new client.Gauge(config);
}

const webhooksProcessedCounter = getOrCreateCounter({
  name: 'orb_sync_webhooks_processed_total',
  help: 'Total number of webhooks processed',
  labelNames: ['event'],
});

const webhookDelayMsHistogram = getOrCreateHistogram({
  name: 'orb_sync_webhook_delay_ms',
  help: 'Delay between when an event is emitted and when it is processed by the API in milliseconds',
  labelNames: ['event'],
  // default buckets are way too small for our use case
  buckets: [
    // 1s
    1000,
    // 5s
    5 * 1000,
    // 10s
    10 * 1000,
    // 30s
    30 * 1000,
    // 1m
    60 * 1000,
    // 5m
    5 * 60 * 1000,
    // 30m
    30 * 60 * 1000,
  ],
});

const internalServerErrorsCounter = getOrCreateCounter({
  name: 'orb_sync_internal_server_errors_total',
  help: 'Total number of errors encountered',
});

const pgPoolTotalGauge = getOrCreateGauge({
  name: 'orb_sync_pg_pool_total',
  help: 'Total number of clients in the Postgres pool',
});

const pgPoolIdleGauge = getOrCreateGauge({
  name: 'orb_sync_pg_pool_idle',
  help: 'Number of idle clients in the Postgres pool',
});

const pgPoolWaitingGauge = getOrCreateGauge({
  name: 'orb_sync_pg_pool_waiting',
  help: 'Number of waiting requests for a client from the Postgres pool',
});

export default {
  client,
  metrics: {
    webhooksProcessedCounter,
    webhookDelayMsHistogram,
    internalServerErrorsCounter,
    pgPoolTotalGauge,
    pgPoolIdleGauge,
    pgPoolWaitingGauge,
  },
};
