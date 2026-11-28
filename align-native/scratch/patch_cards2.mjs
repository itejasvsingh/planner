import fs from 'fs';

const file = 'src/components/finance/CardsAccounts.tsx';
let code = fs.readFileSync(file, 'utf8');

const regex = /<FinancialHealthCard phone=\{phone\} items=\{items\} \/>/g;
code = code.replace(regex, "");

fs.writeFileSync(file, code);
