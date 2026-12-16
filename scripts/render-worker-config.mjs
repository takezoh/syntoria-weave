import { mkdir, readFile, writeFile } from 'node:fs/promises';

const inputPath = process.argv[2];
const output = new URL('../.local/cloudflare/wrangler.jsonc', import.meta.url);
const template = new URL('../infra/cloudflare/wrangler.example.jsonc', import.meta.url);
const fields = ['name', 'appOrigin', 'mcpOrigin', 'accessIssuer', 'authorizationServer', 'webAudience', 'mcpAudience',
  'ownerId', 'ownerEmail', 'databaseName', 'databaseId', 'queue', 'deadLetterQueue'];

function host(value, allowPath = false) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || (allowPath ? url.href !== value && url.origin !== value : url.origin !== value))
    throw new Error('Invalid HTTPS URL.');
  return url.hostname;
}

function name(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,62}$/u.test(value);
}

try {
  if (!inputPath || process.argv.length !== 3) throw new Error('Expected a private configuration file.');
  const config = JSON.parse(await readFile(inputPath, 'utf8'));
  if (Object.keys(config).length !== fields.length || !fields.every(key => typeof config[key] === 'string'))
    throw new Error('Invalid configuration fields.');
  const web = host(config.appOrigin);
  const mcp = host(config.mcpOrigin);
  host(config.accessIssuer);
  host(config.authorizationServer, true);
  if (web === mcp || config.appOrigin !== 'https://' + web || config.mcpOrigin !== 'https://' + mcp
      || config.webAudience === config.mcpAudience || !/^[\w-]+$/u.test(config.webAudience) || !/^[\w-]+$/u.test(config.mcpAudience)
      || !config.ownerId || config.ownerId.length > 512 || !/^[^@\s]+@[^@\s]+$/u.test(config.ownerEmail)
      || ![config.name, config.databaseName, config.queue, config.deadLetterQueue].every(name)
      || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(config.databaseId)
      || config.queue === config.deadLetterQueue) throw new Error('Invalid Worker names, identity or binding configuration.');
  const settings = JSON.parse(await readFile(template, 'utf8'));
  settings.name = config.name;
  settings.vars = {
    APP_ORIGIN: config.appOrigin, MCP_ORIGIN: config.mcpOrigin, MCP_AUTHORIZATION_SERVER: config.authorizationServer,
    ACCESS_ISSUER: config.accessIssuer, WEB_AUDIENCE: config.webAudience, MCP_AUDIENCE: config.mcpAudience, OWNER_ID: config.ownerId, OWNER_EMAIL: config.ownerEmail, ITEM_DLQ_NAME: config.deadLetterQueue,
  };
  settings.routes = [web, mcp].map(pattern => ({ pattern, custom_domain: true }));
  settings.d1_databases[0].database_name = config.databaseName;
  settings.d1_databases[0].database_id = config.databaseId;
  settings.queues.producers[0].queue = settings.queues.consumers[0].queue = config.queue;
  settings.queues.consumers[0].dead_letter_queue = config.deadLetterQueue;
  await mkdir(new URL('.', output), { recursive: true });
  await writeFile(output, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log('Created .local/cloudflare/wrangler.jsonc');
} catch {
  console.error('Worker configuration could not be created. Check the input fields and use an unused output path.');
  process.exitCode = 1;
}
