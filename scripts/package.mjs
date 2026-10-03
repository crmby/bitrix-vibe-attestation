import { mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('..',import.meta.url));
await mkdir(new URL('../dist/',import.meta.url),{recursive:true});
execFileSync('tar',['-czf','dist/sales-dashboard.tar.gz','package.json','server.mjs','lib','public','test','scripts','README.md','REVIEW.md','.env.example','.gitignore','app-icon.svg'],{cwd:root});
console.log('dist/sales-dashboard.tar.gz — исходники без ключей и пользовательских данных');
