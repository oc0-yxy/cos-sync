import { ConfigError, loadConfig } from './config.js';
import { buildApp } from './app.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const context = await buildApp({ config });
  const { app } = context;

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down COS local gateway');
    try {
      await app.close();
      process.exit(0);
    } catch (error) {
      console.error('关闭服务失败:', error);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  context.startBackground();
  const address = await app.listen({ host: config.host, port: config.port });
  const { registry, settingsStore } = context;
  app.log.info(
    {
      address,
      dataDir: config.dataDir,
      buckets: registry.list().map((bucket) => ({
        id: bucket.id,
        pathName: bucket.pathName,
        localDir: bucket.localDir,
        mock: bucket.config.mock,
        bucket: bucket.config.mock ? null : bucket.config.bucket,
      })),
      consoleUrl: `${address.replace(/\/$/, '')}/console`,
      settings: settingsStore.get(),
    },
    'version sync gateway is ready',
  );
}

main().catch((error) => {
  if (error instanceof ConfigError) {
    console.error(`配置错误: ${error.message}`);
  } else {
    console.error(error);
  }
  process.exit(1);
});
