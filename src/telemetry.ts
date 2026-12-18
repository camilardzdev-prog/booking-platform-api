/**
 * OpenTelemetry tracing, loaded before the app with `node --import ./dist/telemetry.js dist/server.js`.
 * Disabled unless OTEL_EXPORTER_OTLP_ENDPOINT is set, so local runs and tests have no tracing overhead.
 */
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  const sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? 'booking-platform-api',
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-fs': { enabled: false },
      // Never record SQL parameters (they can contain personal data).
      '@opentelemetry/instrumentation-pg': { enhancedDatabaseReporting: false },
    })],
  });
  sdk.start();
  process.on('SIGTERM', () => { void sdk.shutdown(); });
}
