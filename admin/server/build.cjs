const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const output = path.join(root, 'dist');

// Only browser assets are published. Supabase migrations, docs and environment files stay private.
const assets = [
  'index.html', 'css/styles.css', 'js/main.js', 'js/promotions.js', 'js/site-content.js', 'images',
  'admin/index.html', 'admin/admin.css', 'admin/admin.js'
];
for (const asset of assets) {
  const target = path.join(output, asset);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(path.join(root, asset), target, { recursive: true });
}
