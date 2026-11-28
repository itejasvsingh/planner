import fs from 'fs';

const file = 'src/components/finance/CardsAccounts.tsx';
let code = fs.readFileSync(file, 'utf8');

const regex = /export function FinancialHealthCard[\s\S]*?\}\n\n/m;
code = code.replace(regex, "");

fs.writeFileSync(file, code);
