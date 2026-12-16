import { mkdir, open, readFile, unlink } from 'node:fs/promises';

const inputPath = process.argv[2];
const output = new URL('../.local/cloudflare/', import.meta.url);
const template = new URL('../infra/cloudflare/wrangler.example.jsonc', import.meta.url);
const fields = ['webName', 'botName', 'appOrigin', 'mcpOrigin', 'accessIssuer', 'authorizationServer', 'webAudience', 'mcpAudience',
  'ownerId', 'ownerEmail', 'databaseName', 'databaseId'];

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

const created = [];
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
      || ![config.webName, config.botName, config.databaseName].every(name) || config.webName === config.botName
      || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(config.databaseId))
    throw new Error('Invalid Worker names, identity or binding configuration.');
  const settings = JSON.parse(await readFile(template, 'utf8'));
  settings.vars = {
    APP_ORIGIN: config.appOrigin, MCP_ORIGIN: config.mcpOrigin, MCP_AUTHORIZATION_SERVER: config.authorizationServer,
    ACCESS_ISSUER: config.accessIssuer, WEB_AUDIENCE: config.webAudience, MCP_AUDIENCE: config.mcpAudience,
    OWNER_ID: config.ownerId, OWNER_EMAIL: config.ownerEmail,
  };
  settings.d1_databases[0].database_name = config.databaseName;
  settings.d1_databases[0].database_id = config.databaseId;
  const { assets, ...shared } = settings;
  await mkdir(output, { recursive: true });
  for (const [role, version] of [
    ['web', { ...shared, name: config.webName, assets }],
    ['bot', { ...shared, name: config.botName }],
  ]) {
    const path = new URL('wrangler-' + role + '.jsonc', output);
    const file = await open(path, 'wx', 0o600);
    created.push(path);
    try { await file.writeFile(JSON.stringify(version, null, 2) + '\n'); }
    finally { await file.close(); }
  }
  console.log('Created .local/cloudflare/wrangler-web.jsonc and wrangler-bot.jsonc');
} catch {
  await Promise.allSettled(created.map(path => unlink(path)));
  console.error('Worker configuration could not be created. Check the input fields and use an unused output path.');
  process.exitCode = 1;
}
