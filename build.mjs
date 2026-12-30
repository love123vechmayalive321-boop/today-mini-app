import { mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
// The source files stay together to make uploading from a phone easier.
for (const folder of ['public','netlify/functions']) mkdirSync(folder,{recursive:true});
copyFileSync('setup.html','public/index.html');
copyFileSync('order.mjs','netlify/functions/order.mjs');
copyFileSync('button.mjs','netlify/functions/button.mjs');
// Netlify verifies its own deploy-succeeded event before running this function.
// No Telegram API requests, keys or settings are needed at build time.
writeFileSync('netlify/functions/deploy-succeeded.mjs', [
  "import { installButton } from './button.mjs';",
  "export default async request => {",
  "  const { payload } = await request.json();",
  "  const status = await installButton(payload);",
  "  console.log('Today button:', status);",
  "  return new Response(null, {status: 204});",
  "};",
  ""
].join('\n'));
